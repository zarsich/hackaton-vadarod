import http from 'node:http';
import {DatabaseSync} from 'node:sqlite';
import {randomUUID} from 'node:crypto';
import {mkdirSync,readFileSync} from 'node:fs';
import {dirname,resolve} from 'node:path';
import {fileURLToPath,pathToFileURL} from 'node:url';
import {fixtures,bank,event,requireThat,failedBankStep} from './bank.mjs';
import {runAgent,interpretIntent} from './agent.mjs';
import {instrumentRuntime} from './src/instruments/runtime.mjs';
import {bankRows} from './src/instruments/providers.mjs';
import {looksSecret} from './src/instruments/planner.mjs';
import {modelStatus} from './src/chat-model.mjs';
import {localModelClient} from './src/local-model-fixtures.mjs';
import {compareDraftRisk} from './src/saldo-analysis.mjs';
import {fetchSource} from './src/business-connectors.mjs';
import {syncSource} from './src/business-sources.mjs';
import {serviceToken,hostDirectory,identifyHost} from './src/service/access.mjs';
import {documentExtension,extractDocument} from './src/attachments.mjs';
import {documentUploadReply,runDocumentTurn} from './src/documents/agent.mjs';
import {datasetExtension,storeDataset,datasetChat,datasetAction,isDatasetTurn,datasetState,uploadReply} from './src/datasets/service.mjs';
import {applyPaymentForm,verifyPaymentCode} from './src/payments.mjs';
import {newState,snapshot,changeView,publicWorkspaceView} from './workspace.mjs';

const base=dirname(fileURLToPath(import.meta.url));
const isLocalModelTest=()=>process.env.SALDO_PROVIDER==='openai-compatible' && process.env.SALDO_LOCAL_MODEL_TEST==='1';
const validRequestId=id=>typeof id==='string'&&id.length>0&&id.length<=80;
const maxUploadBytes=5*1024*1024;
const maxSessionDocuments=12;
const maxWorkspaceDocuments=240;
const maxWorkspaceDocumentChars=2*1024*1024;
function decodeFileName(header){
  if(typeof header!=='string')return undefined;
  let name;
  try{name=decodeURIComponent(header).normalize('NFC');}
  catch{requireThat(false,'Недопустимое имя файла.');}
  // Mirror the document-upload rule: bounded length, no path separators or control chars.
  requireThat(name.length>0&&name.length<=140&&!/[\u0000-\u001f\u007f/\\]/u.test(name),'Недопустимое имя файла.');
  return name;
}
async function readUploadedBytes(req){
  requireThat(Number(req.headers['content-length']||0)<=maxUploadBytes,'Файл должен быть не больше 5 МБ.',413);
  const chunks=[];let size=0;
  for await(const chunk of req){
    size+=chunk.length;
    requireThat(size<=maxUploadBytes,'Файл должен быть не больше 5 МБ.',413);
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}
function publicSession({paymentCode,actor,datasetOwner,datasets,documentOwner,documents,documentFocus,attachmentKind,...session},verification){
  return verification?{...session,paymentVerification:verification}:session;
}
function appendAction(session,ctx,content,reply,meta={}){
  session.messages.push({role:'user',content,...meta});
  session.reason=reply.reason;
  session.messages.push({role:'assistant',...reply,trace:[...ctx.trace],time:new Date().toISOString()});
}
export function makeAgentServer({dbPath=process.env.SALDO_DB||resolve(base,'.runtime/saldo.sqlite'),token,hosts=[]}){
  const trusted=hostDirectory(token,hosts);
  const localModelTest=isLocalModelTest();
  if(process.env.SALDO_SYNTHETIC_AGENT==='1'&&!localModelTest)throw Error('Synthetic Agent requires the isolated local model workspace');
  const clients=localModelTest?{[localModelClient.profile.id]:localModelClient}:fixtures;
  if(localModelTest)dbPath=':memory:';
  if(dbPath!==':memory:')mkdirSync(dirname(dbPath),{recursive:true});
  const db=new DatabaseSync(dbPath);
  db.exec('PRAGMA journal_mode=WAL; CREATE TABLE IF NOT EXISTS workspaces(client TEXT PRIMARY KEY, payload TEXT NOT NULL)');
  const read=id=>JSON.parse(db.prepare('SELECT payload FROM workspaces WHERE client=?').get(id)?.payload||'null')||newState();
  const write=(id,state)=>db.prepare('INSERT OR REPLACE INTO workspaces VALUES(?,?)').run(id,JSON.stringify(state));
  const instruments=instrumentRuntime(db);
  const modelRequests=new Map();
  return http.createServer(async(req,res)=>{
    const started=performance.now(),timing={};
    const timed=req.method==='POST'&&req.url?.split('?')[0]==='/v1/chat';
    const send=(code,result)=>{
      const beforeJson=performance.now(),response=JSON.stringify(result);
      const headers={'Content-Type':'application/json; charset=utf-8','Cache-Control':'no-store'};
      if(timed){
        timing.json=performance.now()-beforeJson;timing.total=performance.now()-started;
        headers['Server-Timing']=Object.entries(timing).map(([name,value])=>name+';dur='+value.toFixed(2)).join(', ');
      }
      res.writeHead(code,headers);res.end(response);
    };
    try {
      const url=new URL(req.url,'http://local');
      if(req.method==='GET'&&url.pathname==='/healthz')return send(200,{service:'agent',ready:true});
      requireThat(url.pathname.startsWith('/v1/'),'Метод не найден.',404);
      const identity=identifyHost(req,trusted);
      if(req.method==='GET'&&url.pathname==='/v1/ready')return send(200,{ready:true});
      if(localModelTest)requireThat(identity.local,'Тестовый режим доступен локально.',403);
      const id=localModelTest?String(localModelClient.profile.id):identity.company;
      requireThat(!identity.host.companies||identity.host.companies.includes(id),'Нет доступа к компании.',403);
      const client=Object.hasOwn(clients,id)?clients[id]:null;requireThat(client,'Компания не найдена.',404);
      // Keep the original Saldo keys for existing SQLite databases and browser-owned screens.
      const namespace=identity.host.id==='saldo'?id:JSON.stringify([identity.host.id,id]);
      const owner=identity.host.id==='saldo'?identity.user+':'+id:JSON.stringify([identity.host.id,id,identity.user]);
      const sourceScope=identity.host.id==='saldo'?id:identity.host.id+'_'+id;
      const allowedClients=identity.host.companies?Object.fromEntries(Object.entries(clients).filter(([key])=>identity.host.companies.includes(key))):clients;
      const visible=session=>(identity.host.id==='saldo'||session.actor===identity.user)&&
        (session.datasetOwner==null||session.datasetOwner===owner)&&
        (session.documentOwner==null||session.documentOwner===owner);
      const findSession=(state,sessionId,requestId)=>state.sessions.find(s=>visible(s)&&(sessionId?s.id===sessionId:requestId&&s.firstRequest===requestId));
      if(req.method==='GET'){
        const state=read(namespace);
         if(url.pathname==='/v1/workspace'){
           // Dataset sessions are listed only for their owner, whatever the host shares.
           const sessions=state.sessions.filter(visible),ids=new Set(sessions.map(s=>s.id));
           const audit=state.audit.filter(entry=>!entry.session||ids.has(entry.session));
           return send(200,snapshot(client,{...state,sessions,audit},allowedClients,sourceScope));
         }
         if(url.pathname==='/v1/ai/status'){
           const last=state.audit.findLast(entry=>entry.kind==='model.request');
            return send(200,{...modelStatus(localModelTest),last:last?{status:last.status,time:last.time,intent:last.intent,outcome:last.outcome}:null});
         }
         if(url.pathname.startsWith('/v1/sessions/')){
           const session=findSession(state,url.pathname.split('/').pop());requireThat(session,'Чат не найден.',404);
           return send(200,publicSession(session));
        }
        if(url.pathname.startsWith('/v1/bank/')){
          db.exec('BEGIN IMMEDIATE');
          const current=read(namespace);
          let result, failure;
          try { result=bank({client,state:current,sid:null},'GET',url.pathname.replace('/v1/bank/','/api/v1/')+url.search); }
          catch(e){failure=e;}
          try {write(namespace,current);db.exec('COMMIT');}catch(e){db.exec('ROLLBACK');throw e;}
          if(failure)throw failure;
          return send(200,result);
        }
        requireThat(false,'Метод не найден.',404);
      }

       const upload=url.pathname==='/v1/chat/attachment';
       let body;
       if(upload){
         requireThat(req.method==='POST'&&req.headers['content-type']==='application/octet-stream','Требуется файл.',415);
         const requestId=req.headers['x-request-id'],sessionId=req.headers['x-session-id'];
         requireThat(validRequestId(requestId),'Некорректный идентификатор загрузки.');
         const existing=findSession(read(namespace),sessionId,requestId);
         requireThat(!sessionId||existing,'Чат не найден.',404);
         requireThat(!existing||existing.actor===identity.user,'Чат не найден.',404);
         if(existing?.messages.some(m=>m.requestId===requestId))return send(200,publicSession(existing));
         const name=decodeFileName(req.headers['x-file-name']);
         requireThat(name,'Недопустимое имя файла.');
         const dataset=Boolean(datasetExtension(name));
         requireThat(dataset||documentExtension(name),'Прикрепите PDF, DOCX, TXT, MD, CSV или XLSX.',415);
         const bytes=await readUploadedBytes(req);
         if(dataset)requireThat(bytes.length>0,'Файл пуст.',422);
         body={requestId,sessionId,dataset,name,size:bytes.length,
           ...(dataset?{bytes}:{document:await extractDocument({name,bytes})})};
         }else{
         requireThat(req.method==='POST' && req.headers['content-type']?.startsWith('application/json'),'Требуется JSON-запрос.',415);
         const chunks=[];let size=0;
         for await(const chunk of req){size+=chunk.length;requireThat(size<65000,'Слишком большой запрос.',413);chunks.push(chunk);}
         const raw=Buffer.concat(chunks).toString('utf8');
         try{body=JSON.parse(raw);}catch{requireThat(false,'Проверьте формат запроса.');}
         requireThat(body && typeof body==='object'&&!Array.isArray(body),'Некорректный запрос.');
       }
      if(url.pathname==='/v1/sources/preview'&&body.mode==='api'){
        requireThat(identity.host.id==='saldo'||identity.allowLive,'Для этого хоста внешние источники отключены.',403);
        requireThat(!localModelTest||process.env.SALDO_SYNTHETIC_AGENT!=='1','В Synthetic Agent доступны только локальные демо-источники.',403);
        body.records=await fetchSource(body.source,sourceScope);
      }
      const toolContext={readBank(resource){
        db.exec('BEGIN IMMEDIATE');
        const state=read(namespace);let result,failure;
        try{result=bankRows(resource,{client,state,sid:null,trace:[]});}catch(err){failure=err;}
        try{write(namespace,state);db.exec('COMMIT');}catch(err){db.exec('ROLLBACK');throw err;}
        if(failure)throw failure;return result;
      }};
      if(url.pathname.startsWith('/v1/instruments/')){
        const op=url.pathname.slice('/v1/instruments/'.length);
        if(localModelTest&&op==='list')return send(200,{views:[],connections:[]});
        requireThat(!localModelTest,'Инструменты недоступны в изолированном тесте модели.',403);
        requireThat(!['chat-read','agent-turn'].includes(op),'Используйте чат.',404);
        return send(200,await instruments(op,body,owner,toolContext,identity.allowLive&&!localModelTest));
      }
      if(url.pathname==='/v1/chat'&&typeof body.text==='string')requireThat(!looksSecret(body.text),'Похоже на ключ доступа. Введите его через форму подключения инструмента.');
      const chat=url.pathname==='/v1/chat';
      const datasetRequest=url.pathname==='/v1/chat/dataset';
       if(chat)requireThat(typeof body.text==='string'&&body.text.trim()&&body.text.length<=2000&&validRequestId(body.requestId),'Введите сообщение длиной до 2000 символов.');
      if(chat&&body.documentIds!==undefined)requireThat(typeof body.sessionId==='string'&&Array.isArray(body.documentIds)&&
        body.documentIds.length>=1&&body.documentIds.length<=3&&body.documentIds.every(validRequestId)&&
        new Set(body.documentIds).size===body.documentIds.length,'Проверьте выбранные документы.');
      if(datasetRequest)requireThat(typeof body.sessionId==='string'&&validRequestId(body.requestId)&&typeof body.draftId==='string'&&body.draftId.length<=160&&
        ['selectSheet','confirm'].includes(body.action),'Проверьте параметры импорта.');
      let model=null;
      if(chat){
        const workspace=read(namespace);
        const existing=findSession(workspace,body.sessionId,body.requestId);
        requireThat(!body.sessionId||existing,'Чат не найден.',404);
        // Dataset-relevant turns are answered locally: neither the remote model nor the
        // instrument router can see uploaded data, and neither is invoked for these turns.
        // Datasets are scoped by the same owner used for every write, session or not.
        const datasetTurn=isDatasetTurn(workspace,{owner,sessionId:existing?.id??null,
          text:body.text,draftId:body.dataset?.draftId,workspaceViewId:body.workspaceViewId,
          datasetSession:existing?.datasetOwner!=null,contextViewId:existing?.workspaceViewId});
        if(datasetTurn&&existing)requireThat(existing.actor===identity.user,'Чат не найден.',404);
        if(!existing?.messages.some(m=>m.requestId===body.requestId)&&!datasetTurn&&!existing?.documentOwner&&!body.documentIds){
          const key=JSON.stringify([owner,body.sessionId??null,body.requestId]);
          let request=modelRequests.get(key);
          if(!request){
            const previous=existing?.messages.findLast(m=>m.role==='assistant')?.card;
            request=(localModelTest?Promise.resolve(null):instruments('agent-turn',{text:body.text,previous,screenId:body.screenId,requestKey:JSON.stringify([body.sessionId??null,body.requestId])},owner,toolContext,identity.allowLive&&!localModelTest))
              .then(reply=>reply?{instrumentReply:reply}:interpretIntent(body.text,client,existing,workspace,localModelTest));
            modelRequests.set(key,request);
          }
          const waiting=performance.now();
          try{model=await request;timing[model?'model':'local']=performance.now()-waiting;}
          finally{modelRequests.delete(key);}
        }
        if(datasetTurn)timing.dataset=0;
      }
       let result,status=200;
       db.exec('BEGIN IMMEDIATE');
       try {
          const state=read(namespace);
          datasetState(state);
         if(upload&&body.dataset){
           let session=findSession(state,body.sessionId,body.requestId);
           // Do not turn another user's otherwise shared demo chat into a private import.
           requireThat(!session||session.actor===identity.user,'Чат не найден.',404);
           requireThat(!body.sessionId||session,'Чат не найден.',404);
           if(!session){
             session={id:randomUUID(),actor:identity.user,title:body.name.slice(0,55),firstRequest:body.requestId,messages:[],pending:null};
             state.sessions.unshift(session);
           }
           // The marker survives draft cleanup so privacy checks keep working after confirm.
           session.datasetOwner=owner;
           if(!session.messages.some(m=>m.requestId===body.requestId)){
             const {draft}=storeDataset(state,{owner,sessionId:session.id,name:body.name,bytes:body.bytes,requestId:body.requestId});
             session.attachmentKind='dataset';
             const ctx={client,state,sid:session.id,trace:[]};
             appendAction(session,ctx,'Прикреплён файл',uploadReply(state,draft),{requestId:body.requestId,attachment:{name:draft.name,size:body.bytes.length}});
           }
           result=publicSession(session);
         }else if(upload){
           let session=findSession(state,body.sessionId,body.requestId);
           requireThat(!session||session.actor===identity.user,'Чат не найден.',404);
           requireThat(!body.sessionId||session,'Чат не найден.',404);
           if(!session){
             session={id:randomUUID(),actor:identity.user,title:body.name.slice(0,55),firstRequest:body.requestId,messages:[],pending:null};
             state.sessions.unshift(session);
           }
           if(!session.messages.some(m=>m.requestId===body.requestId)){
             const stored=state.sessions.flatMap(item=>item.documents??[]);
             requireThat((session.documents?.length??0)<maxSessionDocuments,'В этом чате уже 12 документов. Начните новый чат.',429);
             requireThat(stored.length<maxWorkspaceDocuments&&stored.reduce((sum,doc)=>sum+doc.text.length,body.document.text.length)
               <=maxWorkspaceDocumentChars,'Достигнут лимит хранения документов в рабочем пространстве.',429);
             session.documentOwner=owner;
             session.attachmentKind='document';
             (session.documents??=[]).push({...body.document,id:body.requestId});
             const lastUpload=session.messages.at(-1)?.card?.kind==='documentImport';
             session.documentFocus=[...(lastUpload?session.documentFocus??[]:[]),body.requestId].slice(-3);
             const ctx={client,state,sid:session.id,trace:[]};
             if(session.pending?.kind==='payment')session.confirmFromCard=session.pending.id;
             const {format,status,text,warnings,errors}=body.document;
             event(state,session.id,'document.received',{size:body.size});
             event(state,session.id,'document.format',{format});
             event(state,session.id,'document.extract',{tool:'extractDocument',format});
             event(state,session.id,'document.extracted',{format,status,characters:text.length,
               warnings:warnings.map(x=>x.code),errors:errors.map(x=>x.code)});
             appendAction(session,ctx,'Прикреплён документ',documentUploadReply(body.document),
               {requestId:body.requestId,attachment:{name:body.name,size:body.size}});
           }
           result=publicSession(session);
         }else if(chat){
           let session=findSession(state,body.sessionId);
          if(!session){
            requireThat(!body.sessionId,'Чат не найден.',404);
            session=findSession(state,null,body.requestId);
            if(!session){session={id:randomUUID(),actor:identity.user,title:body.text.trim().slice(0,55),firstRequest:body.requestId,messages:[],pending:null};state.sessions.unshift(session);}
          }
           let verification;
           if(!session.messages.some(m=>m.requestId===body.requestId)){
              const draft=session.pending?.id;
              const expected=draft!=null&&(body.expected==null||String(body.expected)===String(draft))?draft:'';
             if(typeof body.workspaceViewId==='string'&&state.views.some(view=>view.id===body.workspaceViewId)){
               session.workspaceViewId=body.workspaceViewId;
             }
             session.messages.push({role:'user',content:body.text.trim(),requestId:body.requestId});
             const ctx={client,state,sid:session.id,trace:[],timing,
               confirmationTarget:body.expected==null?undefined:expected,requestId:body.requestId};
             if(session.documentOwner)model=null;
             if(model&&!model.instrumentReply){
               const request={method:'POST',path:model.path,status:model.status};
                event(state,session.id,'model.request',{...request,intent:model.intent,outcome:model.outcome,chatRequestId:body.requestId});
               ctx.trace.push(request);
             }
            const previousSlots=session.slots;
            let reply;
            const processing=performance.now();
            // Drafts and internal inference stay owner-scoped. An explicitly supplied
            // workspaceViewId may also resolve a company-shared saved dataset view, but that
            // lookup never exposes a private draft preview or reopens its chat.
            const datasetTurn=isDatasetTurn(state,{owner,sessionId:session.id,text:body.text,
              draftId:body.dataset?.draftId,workspaceViewId:body.workspaceViewId,
              datasetSession:session.datasetOwner!=null,contextViewId:session.workspaceViewId});
            // Any dataset-classified turn marks the session so its privacy survives the draft.
            if(datasetTurn){
              requireThat(session.actor===identity.user,'Чат не найден.',404);
              session.datasetOwner=owner;
            }
            const datasetArgs={owner,sessionId:session.id,text:body.text,requestId:body.requestId,
              draftId:body.dataset?.draftId,workspaceViewId:body.workspaceViewId,contextViewId:session.workspaceViewId,
              expected:body.expected};
            try{
              const fromDocuments=session.documentOwner&&runDocumentTurn(ctx,session,body.text,
                {owner,requestId:body.requestId,documentIds:body.documentIds,
                  preferDataset:session.attachmentKind==='dataset'&&datasetTurn});
              reply=fromDocuments?{...fromDocuments,trace:[...ctx.trace]}
                :body.documentIds?{role:'assistant',content:'Выбранные документы не найдены в этом чате.'}
                :datasetTurn&&!(session.pending?.kind==='payment'&&String(body.expected)===String(session.pending.id))
                  ?{role:'assistant',...datasetChat(state,datasetArgs).reply}
                :runAgent(ctx,session,body.text,expected,model);
            }
            catch(e){
              if(e.status===500)session.slots=previousSlots;
              const reason=(e.status===500?'Банковский API вернул ошибку 500. ': '')+(e.status?e.message:'Сервис временно недоступен.');
              session.reason=failedBankStep(ctx.trace)||reason;
              reply={role:'assistant',content:reason+' '+(session.pending?.kind==='payment'?'Проверьте черновик и подтвердите ещё раз.':'Попробуйте повторить запрос или уточнить данные.'),reason:session.reason,trace:ctx.trace};
            }
            timing.agent=performance.now()-processing;
            session.messages.push({...reply,time:new Date().toISOString()});
            verification=ctx.paymentVerification;
           }else if(session.paymentCode?.requestId===body.requestId&&session.paymentCode.revision===session.pending?.id&&
            session.paymentCode.remaining>0&&session.paymentCode.expiresAt>Date.now()){
            const {revision,code,expiresAt}=session.paymentCode;
            verification={revision,code,expiresAt};
          }
           result=publicSession(session,verification);
        }else if(datasetRequest){
          datasetState(state);
          const session=findSession(state,body.sessionId);
          // Drafts are bound to the session's owner, so a foreign browser cannot act on them.
          requireThat(session?.datasetOwner===owner,'Чат не найден.',404);
          const ctx={client,state,sid:session.id,trace:[]};
          const replay=session.messages.some(message=>message.action==='dataset'&&message.requestId===body.requestId);
          if(!replay){
            // Check the preview only for a new action. A retry of sheet selection must
            // succeed even though the original selection rotated its token.
            const outcome=datasetAction(state,{owner,sessionId:session.id,draftId:body.draftId,requestId:body.requestId,action:body.action,sheetId:body.sheetId});
            appendAction(session,ctx,'Импорт данных',outcome.reply,{action:'dataset',requestId:body.requestId});
          }
          result=publicSession(session);
        }else if(url.pathname==='/v1/payment/form'||url.pathname==='/v1/payment/verify'){
          requireThat(validRequestId(body.requestId),'Некорректный идентификатор операции.');
          const session=findSession(state,body.sessionId);
          requireThat(session,'Чат не найден.',404);
          const form=url.pathname.endsWith('/form'),action=form?'paymentForm':'paymentVerify';
          if(!session.messages.some(message=>message.action===action&&message.requestId===body.requestId)){
            const ctx={client,state,sid:session.id,trace:[]};
            let reply;
            try{
              reply=form?applyPaymentForm(ctx,session,body.revision,body.fields):verifyPaymentCode(ctx,session,body.revision,body.code);
            }catch(error){
              if(error.status!==500)throw error;
              reply={status:503,error:'Банк временно недоступен. Повторите ещё раз.'};
            }
            if(reply.error){status=reply.status;result={error:reply.error};}
            else{
              if(form){session.financialScenario=null;session.analysisRequest=null;}
              appendAction(session,ctx,form?'Проверить реквизиты платежа':'Подтвердить кодом',reply,{action,requestId:body.requestId});
            }
          }
          result??=publicSession(session);
         }else if(url.pathname==='/v1/sources/preview'||url.pathname==='/v1/sources/confirm'){
           result=syncSource(state,body,url.pathname.endsWith('/confirm'));
         }else if(url.pathname==='/v1/views')result=publicWorkspaceView(changeView(state,body));
         else if(url.pathname==='/v1/payment-risk'){
           const risk=findSession(state,body.sessionId);
           requireThat(risk,'Чат не найден.',404);
           try{result=compareDraftRisk(client,state,body);}
           catch(error){
             if(error.status!==500)throw error;
             status=500;result={error:error.message};
           }
         }
        else if(url.pathname==='/v1/demo/failure'){state.failNext=body.enabled===true;result={enabled:state.failNext};event(state,null,'demo.failure.configured',result);}
        else requireThat(false,'Метод не найден.',404);
         const persisting=performance.now();
         if(state.datasets)datasetState(state);
         write(namespace,state);db.exec('COMMIT');
         if(chat)timing.persist=performance.now()-persisting;
      }catch(e){db.exec('ROLLBACK');throw e;}
       return send(status,result);
    }catch(e){
      if(res.headersSent){res.destroy();return;}
      send(e.status||500,{error:e.status?e.message:'Не удалось обработать запрос.'});
    }
  }).on('close',()=>db.close());
}
if(process.argv[1] && import.meta.url===pathToFileURL(resolve(process.argv[1])).href){
  const host=process.env.AGENT_HOST||'127.0.0.1',port=Number(process.env.AGENT_PORT||4318);
  const hosts=process.env.AGENT_CLIENTS_FILE?JSON.parse(readFileSync(process.env.AGENT_CLIENTS_FILE,'utf8')):[];
  const server=makeAgentServer({token:serviceToken(process.env,true),hosts});
  server.listen(port,host,()=>{
    console.log('Saldo agent · http://'+host+':'+server.address().port);
    process.send?.({port:server.address().port});
  });
}
