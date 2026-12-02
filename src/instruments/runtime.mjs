import {explanationRequest} from '../conversation.mjs';
import {interpretViewTask,amendBrief} from './view-agent.mjs';
import {randomUUID,createHash} from 'node:crypto';
import {requireThat} from '../../bank.mjs';
import {openAPIContract,providers} from './contracts.mjs';
import {makePlan,selectRows,aggregate,instrumentIntent} from './planner.mjs';
import {availableSlot,clockDay,credentials,moveBooking,readResource} from './providers.mjs';

const ttl=10*60*1000;
const fingerprint=r=>createHash('sha256').update(JSON.stringify(r)).digest('hex');
const validTime=s=>typeof s==='string'&&/^\d{4}-\d\d-\d\dT\d\d:\d\d$/.test(s)&&new Date(s+'Z').toJSON()?.slice(0,16)===s;
export function instrumentRuntime(db){
  db.exec('CREATE TABLE IF NOT EXISTS instruments(owner TEXT,kind TEXT,id TEXT,body TEXT NOT NULL,PRIMARY KEY(owner,kind,id))');
  const get=db.prepare('SELECT body FROM instruments WHERE owner=? AND kind=? AND id=?');
  const set=db.prepare('INSERT OR REPLACE INTO instruments VALUES(?,?,?,?)');
  const all=db.prepare('SELECT body FROM instruments WHERE owner=? AND kind=? ORDER BY rowid');
  const vault=new Map();
  const read=(owner,kind,id)=>{
    requireThat(typeof id==='string','Требуется идентификатор.');
    const item=get.get(owner,kind,id);
    requireThat(item,'Объект не найден в этом браузере и компании.',404);return JSON.parse(item.body);
  };
  const write=(o,k,obj)=>{set.run(o,k,obj.id,JSON.stringify(obj));return obj;};
  const list=(owner,kind)=>all.all(owner,kind).map(x=>JSON.parse(x.body));
  const summary=view=>({id:view.id,title:view.plan.title,providerName:view.providerName,mode:view.mode,revision:view.revision});
  const scope=(conn)=>conn.mode==='demo'?'demo':conn.allowMoves?'write':'read';
  const authFor=(owner,c)=>vault.get(owner+'/'+c.id);
  function putTimed(o,k,obj){
    db.prepare("DELETE FROM instruments WHERE owner=? AND kind=? AND json_extract(body,'$.expires') < ?").run(o,k,Date.now());
    return write(o,k,{...obj,expires:Date.now()+ttl});
  }
  function timely(o,k,id){const x=read(o,k,id);requireThat(x.expires>Date.now(),'Предпросмотр истёк. Подготовьте новый.',409);return x;}
  function connection(o,id,local){
    const c=read(o,'connection',id);
    requireThat(c.mode==='demo'||local,'Доступ с ключами разрешён только на этом Mac.',403);return c;
  }
  async function render(owner,c,plan,ctx){
    const day=clockDay(c),panels=[];
    for(const p of plan.panels){
      const r=c.contract.resources.find(x=>x.id===p.resource);
      const rows=selectRows(await readResource(c,r,p,authFor(owner,c),ctx),r,p,day);
      const key=r.fields.find(f=>['date','datetime'].includes(f.type))?.key;
      if(p.layout!=='table'&&key)rows.sort((a,b)=>String(a[key]).localeCompare(String(b[key])));
      const groupKey=row=>p.groupDay?String(row[p.groupBy]??'').slice(0,10):String(row[p.groupBy]??'');
      const groups=new Map();
      if(p.groupBy)for(const row of rows){const key=groupKey(row);if(!groups.has(key))groups.set(key,[]);groups.get(key).push(row);}
      const groupTotals=[...groups].map(([group,items])=>({group,count:items.length,totals:aggregate(items,r,p)}));
      panels.push({panelIndex:panels.length,metricOp:p.metricOp??'sum',groupTotals,resource:r.id,title:r.title,path:r.path,fields:p.columns.map(k=>r.fields.find(f=>f.key===k)),group:p.groupBy,
        groupLabel:r.fields.find(f=>f.key===p.groupBy)?.label,layout:p.layout,period:p.period,filter:p.filter,count:rows.length,
        metric:r.fields.find(f=>f.key===p.sum)?.label,totals:aggregate(rows,r,p),control:p.control?r.control.label:null,
        rows:rows.map(row=>({id:String(row.id),group:p.groupBy?groupKey(row):null,
          stamp:p.control?fingerprint(row):null,cells:Object.fromEntries(p.columns.map(k=>[k,String(row[k]??'')]))}))});
    }
    return {title:plan.title,provider:c.contract.name,mode:c.mode,day,brief:plan.brief,planner:plan.planner,notes:plan.notes,panels,at:new Date().toISOString()};
  }
  async function prepare(owner,b,ctx,local,agent=false){
    requireThat(['demo','live'].includes(b.mode)||b.connectionId||b.viewId,'Выберите режим.');
    const old=b.viewId?read(owner,'view',b.viewId):null;
    let c;
    if(old||b.connectionId)c=connection(owner,old?.connectionId||b.connectionId,local);
    else{
      requireThat(b.provider==='custom'||Object.hasOwn(providers,b.provider),'Выберите API.');
      const contract=b.provider==='custom'?openAPIContract(b.spec):providers[b.provider];
      requireThat(b.mode==='demo'||local,'Ввод ключей доступен только на этом Mac.',403);
      const auth=b.mode==='live'?credentials(b.provider,b.credentials):null;
      if(auth&&b.provider==='custom')for(const r of contract.resources)delete r.examples;
      // Sandbox state is shared by screens for the same installed connector.
      c=b.mode==='demo'&&b.provider!=='custom'?list(owner,'connection').find(x=>x.provider===b.provider&&x.mode==='demo'):null;
      if(!c){
        c={id:b.mode==='demo'&&b.provider!=='custom'?'demo-'+b.provider:randomUUID(),provider:b.provider,mode:b.mode,contract,approvedOrigin:b.provider==='custom'&&b.approvedOrigin===contract.origin?contract.origin:null,account:auth?.account??null,allowMoves:b.mode==='live'&&b.provider==='yclients'&&b.allowMoves===true};
        c.demoRows=Object.fromEntries(contract.resources.map(r=>[r.id,c.mode==='demo'?(r.examples??[]):[]]));
      }

    }
    const plan=await makePlan(c.contract,b.brief,scope(c),{agent,previousPlan:old?.plan,instruction:b.instruction});
    plan.brief=b.brief;
    if(!old&&!b.connectionId&&c.mode==='live')vault.set(owner+'/'+c.id,credentials(c.provider,b.credentials));
    let result;
    try{result=await render(owner,c,plan,ctx);}catch(e){if(!old&&!b.connectionId)vault.delete(owner+'/'+c.id);throw e;}
    if(!get.get(owner,'connection',c.id))write(owner,'connection',c);
    const proposal=putTimed(owner,'plan',{id:randomUUID(),connectionId:c.id,viewId:old?.id??randomUUID(),baseRevision:old?.revision??0,plan});
    return {proposalId:proposal.id,connectionId:c.id,result};
  }
  async function actionRow(owner,c,v,b,ctx){
    const p=b.panelIndex==null?v.plan.panels.find(p=>p.resource===b.resource&&p.control==='reschedule'):v.plan.panels[b.panelIndex];
    requireThat(p&&p.resource===b.resource&&p.control==='reschedule'&&c.provider==='yclients'&&(c.mode==='demo'||c.allowMoves),'В этом представлении перенос недоступен.',403);
    const r=c.contract.resources.find(x=>x.id===p.resource);
    const rows=await readResource(c,r,p,authFor(owner,c),ctx);
    const row=selectRows(rows,r,p,clockDay(c)).find(x=>String(x.id)===b.rowId);
    requireThat(row&&fingerprint(row)===b.stamp,'Запись изменилась. Обновите представление.',409);
    requireThat(validTime(b.to)&&b.to.slice(0,10)>=clockDay(c)&&b.to!==row.time.slice(0,16),'Выберите новую дату и время.');
    if(c.mode==='demo'){
      const ms=s=>Date.parse(s.slice(0,16)+'Z'),start=ms(b.to),end=start+row.minutes*60000;
      requireThat(!rows.some(x=>x.id!==row.id&&x.staff===row.staff&&ms(x.time)<end&&ms(x.time)+x.minutes*60000>start),'Мастер занят в это время.',409);
    }
    return row;
  }
  function publish(owner,proposalId,local){
      const p=timely(owner,'plan',proposalId);
      const c=connection(owner,p.connectionId,local);
      requireThat(!get.get(owner,'deleted-view',p.viewId),'Представление удалено.',409);
      const prior=get.get(owner,'view',p.viewId);
      const current=prior?JSON.parse(prior.body):null;
      if(current?.proposalId===p.id)return summary(current);
      requireThat((current?.revision??0)===p.baseRevision,'Представление уже изменилось. Подготовьте новую версию.',409);
      return summary(write(owner,'view',{id:p.viewId,connectionId:c.id,providerName:c.contract.name,mode:c.mode,proposalId:p.id,revision:p.baseRevision+1,plan:p.plan}));
  }
  function installForChat(owner,id,preview,local,prior){
    db.exec('BEGIN IMMEDIATE');
    try{
      const cached=get.get(owner,'chat-install',id);
      if(cached){db.exec('COMMIT');return JSON.parse(cached.body).reply;}
      const saved=publish(owner,preview.proposalId,local);
      const reply={content:(prior?'Обновил представление':'Создал представление')+' «'+saved.title+'».',
        card:{kind:'installedInstrument',id:saved.id,revision:saved.revision,title:saved.title,mode:saved.mode,
          planner:preview.result.planner,steps:['Нашёл источник '+saved.providerName,...(read(owner,'plan',preview.proposalId).plan.inspected??preview.result.panels.map(p=>p.path)).map(path=>'Прочитал схему '+path),'Составил описание представления',...preview.result.panels.map(p=>'Проверил GET '+p.path+' · '+p.count+' зап.'),'Сохранил версию '+saved.revision]}};
      write(owner,'chat-install',{id,reply});db.exec('COMMIT');return reply;
    }catch(err){db.exec('ROLLBACK');throw err;}
  }
  async function route(path,b,owner,ctx,local){
    if(path==='agent-turn'){
      if(explanationRequest(b.text))return null;
      const id=b.requestKey;
      const receipt=get.get(owner,'chat-install',id);
      if(receipt)return JSON.parse(receipt.body).reply;
      const previousId=b.previous?.kind==='installedInstrument'?b.previous.id:null;
      const previousRow=previousId&&get.get(owner,'view',previousId);
      const focused=b.screenId?read(owner,'view',b.screenId):null;
      const discovery={connections:list(owner,'connection'),views:list(owner,'view'),previous:previousRow?JSON.parse(previousRow.body):null,focused};
      const follow=b.previous?.kind==='chooseInstrument'&&b.text.length<=140;
      const matches=follow?b.previous.choices.filter(x=>x.label.toLowerCase()===b.text.trim().toLowerCase()||(x.provider&&x.provider===instrumentIntent(b.text))):[];
      const picked=matches.length===1?matches[0]:null;
      const responseToSource=b.previous?.kind==='awaitViewBrief'&&!/^(?:почему|объясни|отмена|переведи|оплати|повтори платёж)/iu.test(b.text);
      const brief=picked?b.previous.brief:responseToSource?'Создай экран '+(providers[b.previous.provider]?.name??'Свой API')+' · '+b.text:b.text;
      const intro=instrumentIntent(b.text);
      if(!focused&&!responseToSource&&intro&&!/экран|дашборд|график|покаж|расписани|по мастерам|по дням|сводк|screen|show|view|dashboard|schedule|chart|see /iu.test(b.text)&&/подключ|использу|пользу|у нас|we use|connect/i.test(b.text))
        return {content:'Что должно показывать представление '+(providers[intro]?.name??'API')+'? Опишите своими словами период, показатели и нужные действия.',card:{kind:'awaitViewBrief',provider:intro}};
      const task=picked?(picked.connectionId?{op:'create',connectionId:picked.connectionId}:picked.provider==='custom'?{setup:'custom'}:{op:'create',provider:picked.provider,mode:'demo'}):await interpretViewTask(brief,discovery);
      if(!task&&focused)return {content:'Уточните, как изменить это представление, например: «Сгруппируй по статусу».',card:{kind:'instrumentList'}};
      if(!task)return route('chat-read',{text:b.text,previous:b.previous?.kind==='instrumentAnswer'?b.previous.id:null},owner,ctx,local);
      if(task.setup)return {content:'Для нового API нужны описание или данные доступа. После подключения я соберу представление по вашему запросу.',card:{kind:'instrumentSetup',provider:task.setup,brief,agent:true}};
      if(task.question){
        const choices=task.choices.map(c=>({label:c.contract.name+(c.account?' · '+c.account:'')+' · '+(c.mode==='demo'?'демо':'API'),connectionId:c.id}));
        if(!choices.length)for(const [provider,c] of Object.entries(providers))choices.push({label:c.name,provider});
        choices.push({label:'Свой API',provider:'custom'});
        return {content:task.question,card:{kind:'chooseInstrument',brief,choices}};
      }
      try{
        const prior=task.viewId?read(owner,'view',task.viewId):null;
        const request=prior?amendBrief(prior.plan.brief,brief):brief;
        const preview=await prepare(owner,{...task,brief:request,instruction:brief},ctx,local,true);
        const plan=read(owner,'plan',preview.proposalId);
        if(prior&&prior.revision!==plan.baseRevision)throw Object.assign(new Error('Представление уже изменилось. Повторите уточнение.'),{status:409});
        return installForChat(owner,id,preview,local,prior);
      }catch(err){
        return {content:err.status?err.message:'Не удалось создать представление. Попробуйте уточнить источник и задачу.',card:{kind:'instrumentList'}};
      }
    }
    if(path==='chat-read'){
      const text=b.text,lower=text.toLowerCase();
      if(!/(?:сколько|какие|покажи|какая|кто|когда|что|how many|show|total|завтра|сегодня|итог)/iu.test(text)||
         /(?:подключ|заведи|создай|построй|собери|экран|дашборд|настро|build|dashboard)/iu.test(text))return null;
      const mentioned=instrumentIntent(text);
      const views=list(owner,'view');
      const namedView=views.find(v=>lower.includes(v.plan.title.toLowerCase()));
      let linked=list(owner,'connection').filter(c=>c.provider===mentioned||lower.includes(c.contract.name.toLowerCase()));
      if(namedView)linked=[connection(owner,namedView.connectionId,local)];
      const follow=/^(?:а |тогда |теперь |и |а если |что насчёт|what about|and )/iu.test(text);
      let prior;
      if(follow&&!linked.length&&b.previous){
        const item=get.get(owner,'answer',b.previous);
        if(item){prior=JSON.parse(item.body);linked=[connection(owner,prior.connectionId,local)];}
      }
      if(!linked.length)return null;
      if(linked.length!==1)return {content:'Есть несколько подключений. Откройте нужный инструмент и уточните запрос.',card:{kind:'instrumentList'}};
      const c=connection(owner,linked[0].id,local);
      try{
        const seed=namedView?.plan.brief??prior?.plan.brief??'';
        // Replace the previous time window when the owner asks a temporal follow-up.
        const context=/сегодня|завтра|вчера|недел|месяц|today|tomorrow|yesterday|week/iu.test(text)?seed.replace(/сегодня|завтра|вчера|today|tomorrow|yesterday|(?:на |за )?недел[а-я]*|(?:last |past )?week|за месяц/giu,''):seed;
        const brief=(context?context+'; ':'')+text;
        const plan=await makePlan(c.contract,brief.slice(-1200),scope(c));plan.brief=text;
        for(const p of plan.panels)p.control=null;
        const result=await render(owner,c,plan,ctx);
        const answer=putTimed(owner,'answer',{id:randomUUID(),connectionId:c.id,result,plan});
        return {content:'Получил данные из API. В расчёте используются записи, подходящие под запрос.',card:{kind:'instrumentAnswer',id:answer.id}};
      }catch(err){
        return {content:err.status?err.message:'Не удалось прочитать подключение.',card:{kind:'instrumentList'}};
      }
    }
    if(path==='answer'){
      const a=timely(owner,'answer',b.id);connection(owner,a.connectionId,local);
      return a.result;
    }
    if(path==='list')return {views:list(owner,'view').map(summary),connections:list(owner,'connection').map(c=>({id:c.id,name:c.contract.name,provider:c.provider,mode:c.mode,account:c.account,origin:c.contract.origin,connected:c.mode==='demo'||!!authFor(owner,c)}))};
    if(path==='connect-and-create'){const p=await prepare(owner,b,ctx,local,true);return publish(owner,p.proposalId,local);}
    if(path==='preview')return prepare(owner,b,ctx,local);
    if(path==='preview-answer'){
      const a=timely(owner,'answer',b.id);
      connection(owner,a.connectionId,local);
      const proposal=putTimed(owner,'plan',{id:randomUUID(),connectionId:a.connectionId,viewId:randomUUID(),baseRevision:0,plan:a.plan});
      return {proposalId:proposal.id,result:a.result};
    }
    if(path==='delete-view'){
      requireThat(typeof b.id==='string'&&Number.isSafeInteger(b.revision)&&b.revision>0,'Нужна версия удаляемого представления.');
      db.exec('BEGIN IMMEDIATE');
      try{
        const deleted=get.get(owner,'deleted-view',b.id);
        if(!deleted){
          const view=read(owner,'view',b.id);
          requireThat(view.revision===b.revision,'Представление изменилось. Обновите список перед удалением.',409);
          db.prepare("DELETE FROM instruments WHERE owner=? AND kind='view' AND id=?").run(owner,b.id);
          write(owner,'deleted-view',{id:view.id,revision:view.revision});
        }
        db.exec('COMMIT');
      }catch(err){db.exec('ROLLBACK');throw err;}
      return {id:b.id,deleted:true};
    }
    if(path==='save'){
      return publish(owner,b.proposalId,local);
    }
    if(path==='reconnect'){
      const c=connection(owner,b.connectionId,local);
      requireThat(c.mode==='live','Это демо-подключение.');
      const auth=credentials(c.provider,b.credentials);
      requireThat(!c.account||c.account===auth.account,'Укажите тот же магазин или филиал.',409);
      vault.set(owner+'/'+c.id,auth);return {ok:true};
    }
    if(path==='forget-key'){const c=connection(owner,b.connectionId,local);vault.delete(owner+'/'+c.id);return {ok:true};}
    if(path==='read'){
      const v=read(owner,'view',b.id),c=connection(owner,v.connectionId,local);
      return {...await render(owner,c,v.plan,ctx),id:v.id,connectionId:c.id,revision:v.revision};
    }
    if(path==='action-preview'){
      const v=read(owner,'view',b.viewId),c=connection(owner,v.connectionId,local);
      const row=await actionRow(owner,c,v,b,ctx);
      if(c.mode==='live')await availableSlot(authFor(owner,c),row,b.to);
      const p=putTimed(owner,'move',{id:randomUUID(),viewId:v.id,version:v.revision,resource:b.resource,panelIndex:b.panelIndex,rowId:b.rowId,stamp:b.stamp,to:b.to,from:row.time,status:'ready'});
      return {id:p.id,from:p.from,to:p.to,staff:row.staff,service:row.service,mode:c.mode};
    }
    if(path==='action-confirm'){
      const p=timely(owner,'move',b.proposalId),v=read(owner,'view',p.viewId),c=connection(owner,v.connectionId,local);
      if(p.status==='done')return {ok:true,to:p.to};
      requireThat(p.status==='ready'&&p.version===v.revision,'Этот перенос устарел или уже выполнялся. Обновите представление.',409);
      const row=await actionRow(owner,c,v,p,ctx);
      const auth=authFor(owner,c);
      const slot=c.mode==='live'?await availableSlot(auth,row,p.to):p.to;
      db.exec('BEGIN IMMEDIATE');
      try{
        const latest=timely(owner,'move',p.id);
        requireThat(latest.status==='ready'&&read(owner,'view',v.id).revision===v.revision,'Предложение уже использовано.',409);
        if(c.mode==='demo'){
          const fresh=connection(owner,c.id,local),rows=fresh.demoRows[p.resource],record=rows.find(x=>String(x.id)===p.rowId);
          requireThat(record&&fingerprint(record)===p.stamp&&JSON.stringify(rows)===JSON.stringify(c.demoRows[p.resource]),'Расписание изменилось. Обновите представление.',409);
          record.time=p.to;write(owner,'connection',fresh);
        }
        p.status=c.mode==='demo'?'done':'sending';write(owner,'move',p);db.exec('COMMIT');
      }catch(e){db.exec('ROLLBACK');throw e;}
      if(c.mode==='live'){
        try{await moveBooking(auth,row,slot);p.status='done';write(owner,'move',p);}
        catch{p.status='unknown';write(owner,'move',p);requireThat(false,'Результат переноса не подтверждён. Обновите данные сервиса перед новой попыткой.',502);}
      }
      return {ok:true,to:p.to};
    }
    requireThat(false,'Операция инструмента не найдена.',404);
  }
  return route;
}
