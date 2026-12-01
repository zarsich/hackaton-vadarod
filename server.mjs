import http from 'node:http';
import {DatabaseSync} from 'node:sqlite';
import {randomUUID} from 'node:crypto';
import {mkdirSync,readFileSync,existsSync,statSync} from 'node:fs';
import {dirname,extname,resolve,sep} from 'node:path';
import {fileURLToPath,pathToFileURL} from 'node:url';
import {fixtures,bank,event,requireThat} from './bank.mjs';
import {runAgent,interpretIntent} from './agent.mjs';
import {modelStatus} from './src/chat-model.mjs';
import {localModelClient} from './src/local-model-fixtures.mjs';
import {compareDraftRisk} from './src/saldo-analysis.mjs';
import {fetchSource} from './src/business-connectors.mjs';
import {syncSource} from './src/business-sources.mjs';
import {speechService} from './src/speech.mjs';
import {newState,snapshot,changeView} from './workspace.mjs';

const base=dirname(fileURLToPath(import.meta.url)),publicDir=resolve(base,'public');
const isLocalModelTest=()=>process.env.SALDO_PROVIDER==='openai-compatible' && process.env.SALDO_LOCAL_MODEL_TEST==='1';
export function makeServer(dbPath=process.env.SALDO_DB||resolve(base,'.runtime/saldo.sqlite')){
  const localModelTest=isLocalModelTest();
  if(process.env.SALDO_SYNTHETIC_AGENT==='1'&&!localModelTest)throw Error('Synthetic Agent requires the isolated local model workspace');
  const clients=localModelTest?{[localModelClient.profile.id]:localModelClient}:fixtures;
  if(localModelTest)dbPath=':memory:';
  if(dbPath!==':memory:')mkdirSync(dirname(dbPath),{recursive:true});
  const db=new DatabaseSync(dbPath);
  db.exec('PRAGMA journal_mode=WAL; CREATE TABLE IF NOT EXISTS workspaces(client TEXT PRIMARY KEY, payload TEXT NOT NULL)');
  const read=id=>JSON.parse(db.prepare('SELECT payload FROM workspaces WHERE client=?').get(id)?.payload||'null')||newState();
  const write=(id,state)=>db.prepare('INSERT OR REPLACE INTO workspaces VALUES(?,?)').run(id,JSON.stringify(state));
  const speech=speechService(localModelTest?undefined:process.env.SALDO_STT_URL);
  const modelRequests=new Map();
  const types={'.html':'text/html; charset=utf-8','.css':'text/css','.js':'text/javascript','.webmanifest':'application/manifest+json','.png':'image/png','.webp':'image/webp','.svg':'image/svg+xml'};
  return http.createServer(async(req,res)=>{
    const started=performance.now(),timing={};
    const timed=req.method==='POST'&&req.url?.split('?')[0]==='/api/chat';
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
      if(!url.pathname.startsWith('/api/')){
        requireThat(req.method==='GET'||req.method==='HEAD','Метод недоступен.',405);
        const file=resolve(publicDir,'.'+(url.pathname==='/'?'/index.html':decodeURIComponent(url.pathname)));
        requireThat(file.startsWith(publicDir+sep)&&existsSync(file)&&statSync(file).isFile(),'Страница не найдена.',404);
        res.writeHead(200,{'Content-Type':types[extname(file)]||'application/octet-stream','Cache-Control':'no-cache','X-Content-Type-Options':'nosniff',
          'Content-Security-Policy':"default-src 'self'; img-src 'self' data:; style-src 'self' 'unsafe-inline'; script-src 'self'; connect-src 'self'; frame-ancestors 'none'"});res.end(req.method==='HEAD'?undefined:readFileSync(file));return;
      }
      if(localModelTest)requireThat(['127.0.0.1','::1','::ffff:127.0.0.1'].includes(req.socket.remoteAddress),'Тестовый режим доступен локально.',403);
      const id=String(localModelTest?localModelClient.profile.id:req.headers['x-client-id']||'2000000020');
      const client=Object.hasOwn(clients,id)?clients[id]:null;requireThat(client,'Компания не найдена.',404);
      if(url.pathname==='/api/stt'){
        if(req.method==='GET')return send(200,{enabled:speech.enabled});
        requireThat(req.method==='POST','Метод недоступен.',405);
        if(req.headers.origin)requireThat(new URL(req.headers.origin).host===req.headers.host,'Источник запроса недоступен.',403);
        return send(200,await speech.transcribe(req));
      }
      if(req.method==='GET'){
        const state=read(id);
         if(url.pathname==='/api/workspace')return send(200,{...snapshot(client,state,clients),serverVoice:speech.enabled});
         if(url.pathname==='/api/ai/status'){
           const last=state.audit.findLast(entry=>entry.kind==='model.request');
            return send(200,{...modelStatus(localModelTest),last:last?{status:last.status,time:last.time,intent:last.intent,outcome:last.outcome}:null});
         }
        if(url.pathname.startsWith('/api/sessions/')){
          const session=state.sessions.find(s=>s.id===url.pathname.split('/').pop());requireThat(session,'Чат не найден.',404);return send(200,session);
        }
        if(url.pathname.startsWith('/api/v1/')){
          db.exec('BEGIN IMMEDIATE');
          const current=read(id);
          let result, failure;
          try { result=bank({client,state:current,sid:null},'GET',url.pathname+url.search); }
          catch(e){failure=e;}
          try {write(id,current);db.exec('COMMIT');}catch(e){db.exec('ROLLBACK');throw e;}
          if(failure)throw failure;
          return send(200,result);
        }
        requireThat(false,'Метод не найден.',404);
      }
      requireThat(req.method==='POST' && req.headers['content-type']?.startsWith('application/json'),'Требуется JSON-запрос.',415);
      if(req.headers.origin)requireThat(new URL(req.headers.origin).host===req.headers.host,'Источник запроса недоступен.',403);
      const chunks=[];let size=0;
      for await(const chunk of req){size+=chunk.length;requireThat(size<65000,'Слишком большой запрос.',413);chunks.push(chunk);}
      const raw=Buffer.concat(chunks).toString('utf8');
      let body;try{body=JSON.parse(raw);}catch{requireThat(false,'Проверьте формат запроса.');}
      requireThat(body && typeof body==='object','Некорректный запрос.');
      if(url.pathname==='/api/sources/preview'&&body.mode==='api'){
        requireThat(!localModelTest||process.env.SALDO_SYNTHETIC_AGENT!=='1','В Synthetic Agent доступны только локальные демо-источники.',403);
        body.records=await fetchSource(body.source,client.profile.id);
      }
      const chat=url.pathname==='/api/chat';
      if(chat)requireThat(typeof body.text==='string'&&body.text.trim()&&body.text.length<=2000&&typeof body.requestId==='string'&&body.requestId.length<=80,'Введите сообщение длиной до 2000 символов.');
      let model=null;
      let expected=body.expected;
      if(chat){
        const workspace=read(id);
        const existing=workspace.sessions.find(s=>body.sessionId?s.id===body.sessionId:s.firstRequest===body.requestId);
        requireThat(!body.sessionId||existing,'Чат не найден.',404);
        const draft=existing?.pending?.id;
        expected=draft!=null&&(expected==null||String(expected)===String(draft))?draft:'';
        if(!existing?.messages.some(m=>m.requestId===body.requestId)){
          const key=JSON.stringify([id,body.sessionId??null,body.requestId]);
          let request=modelRequests.get(key);
          if(!request){
            request=interpretIntent(body.text,client,existing,workspace,localModelTest);
            modelRequests.set(key,request);
          }
          const waiting=performance.now();
          try{model=await request;timing[model?'model':'local']=performance.now()-waiting;}
          finally{modelRequests.delete(key);}
        }
      }
      db.exec('BEGIN IMMEDIATE');
      try {
         const state=read(id);let result,status=200;
        if(chat){
          let session=state.sessions.find(s=>s.id===body.sessionId);
          if(!session){
            requireThat(!body.sessionId,'Чат не найден.',404);
            session=state.sessions.find(s=>s.firstRequest===body.requestId);
            if(!session){session={id:randomUUID(),title:body.text.trim().slice(0,55),firstRequest:body.requestId,messages:[],pending:null};state.sessions.unshift(session);}
          }
          if(!session.messages.some(m=>m.requestId===body.requestId)){
             if(typeof body.workspaceViewId==='string'&&state.views.some(view=>view.id===body.workspaceViewId)){
               session.workspaceViewId=body.workspaceViewId;
             }
             session.messages.push({role:'user',content:body.text.trim(),requestId:body.requestId});
             const ctx={client,state,sid:session.id,trace:[],confirmationTarget:body.expected,timing};
             if(model){
               const request={method:'POST',path:model.path,status:model.status};
                event(state,session.id,'model.request',{...request,intent:model.intent,outcome:model.outcome,chatRequestId:body.requestId});
               ctx.trace.push(request);
             }
            const previousSlots=session.slots;
            let reply;
            const processing=performance.now();
             try{reply=runAgent(ctx,session,body.text,expected,model);}
            catch(e){
              if(e.status===500)session.slots=previousSlots;
              const reason=(e.status===500?'Банковский API вернул ошибку 500. ': '')+(e.status?e.message:'Сервис временно недоступен.');
              session.reason=reason+' Шаг остановлен. Отправка не завершена.';
              reply={role:'assistant',content:reason+' '+(session.pending?.kind==='payment'?'Проверьте черновик и подтвердите ещё раз.':'Попробуйте повторить запрос или уточнить данные.'),reason:session.reason,trace:ctx.trace,
                ...(ctx.confirmed===session.pending?.id&&session.pending?.kind==='payment'&&{card:session.pending})};
            }
            timing.agent=performance.now()-processing;
            session.messages.push({...reply,time:new Date().toISOString()});
          }
          result=session;
         }else if(url.pathname==='/api/sources/preview'||url.pathname==='/api/sources/confirm'){
           result=syncSource(state,body,url.pathname.endsWith('/confirm'));
         }else if(url.pathname==='/api/views')result=changeView(state,body);
         else if(url.pathname==='/api/payment-risk'){
           try{result=compareDraftRisk(client,state,body);}
           catch(error){
             if(error.status!==500)throw error;
             status=500;result={error:error.message};
           }
         }
        else if(url.pathname==='/api/demo/failure'){state.failNext=body.enabled===true;result={enabled:state.failNext};event(state,null,'demo.failure.configured',result);}
        else requireThat(false,'Метод не найден.',404);
         const persisting=performance.now();
         write(id,state);db.exec('COMMIT');
         if(chat)timing.persist=performance.now()-persisting;
         return send(status,result);
      }catch(e){db.exec('ROLLBACK');throw e;}
    }catch(e){send(e.status||500,{error:e.status?e.message:'Не удалось обработать запрос.'});}
  }).on('close',()=>db.close());
}
if(process.argv[1] && import.meta.url===pathToFileURL(resolve(process.argv[1])).href){
  const host=isLocalModelTest()?'127.0.0.1':process.env.HOST||'127.0.0.1',port=Number(process.env.PORT||4317);
  makeServer().listen(port,host,()=>console.log('Saldo · http://'+host+':'+port));
}
