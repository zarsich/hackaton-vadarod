import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync,mkdtempSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import {randomUUID} from 'node:crypto';
import {makeServer} from '../support/http-fixture.mjs';
import {openAPIContract,providers} from '../src/instruments/contracts.mjs';
import {validatePlan,localPlan} from '../src/instruments/planner.mjs';
import {clockDay} from '../src/instruments/providers.mjs';

process.env.SALDO_INSTRUMENT_MODEL='off';
const stock=JSON.parse(readFileSync(new URL('../public/examples/stock-api.json',import.meta.url)));
async function setup(t,db=':memory:'){
  const server=makeServer(db);await new Promise(r=>server.listen(0,'127.0.0.1',r));
  t.after(()=>server.listening?new Promise(r=>server.close(r)):undefined);
  const localFetch=globalThis.fetch;
  function browser(startCookie=''){
    let cookie=startCookie;
    async function send(path,body,client='2000000020'){
      const res=await localFetch('http://127.0.0.1:'+server.address().port+'/api/'+path,{method:body?'POST':'GET',headers:{cookie,'content-type':'application/json','x-client-id':client},body:body?JSON.stringify(body):undefined});
      cookie=res.headers.get('set-cookie')?.split(';')[0]??cookie;
      return {...await res.json(),code:res.status};
    }
    const api=(path,body={},client)=>send('instruments/'+path,body,client);
    return {api,send,cookie:()=>cookie};
  }
  return {server,browser};
}
async function install(b,config){
  const preview=await b.api('preview',config);assert.equal(preview.code,200,preview.error);
  const saved=await b.api('save',{proposalId:preview.proposalId});assert.equal(saved.code,200,saved.error);
  return {...preview,view:saved.id};
}

test('Chat discovers YCLIENTS; generated screens share booking operations and reject stale moves',async t=>{
  const {browser}=await setup(t),b=browser();
  const chat=await b.send('chat',{text:'Мы используем YCLIENTS, покажи записи на сегодня по мастерам с переносом',requestId:randomUUID()});
  assert.equal(chat.messages.at(-1).card.kind,'installedInstrument');
  const current=await install(b,{provider:'yclients',mode:'demo',brief:chat.messages[0].content});
  const panel=current.result.panels[0];assert.equal(panel.group,'staff');assert.equal(panel.count,3);assert.ok(panel.control);
  const tomorrow=await install(b,{connectionId:current.connectionId,brief:'Покажи расписание на завтра'});
  assert.equal(tomorrow.result.panels[0].layout,'agenda');assert.equal(tomorrow.result.panels[0].count,1);assert.equal(tomorrow.result.panels[0].control,null);
  const row=panel.rows[0],args={viewId:current.view,resource:'bookings',rowId:row.id,stamp:row.stamp};
  assert.equal((await b.api('action-preview',{...args,to:'2026-12-01T13:15'})).code,409);
  const preview=await b.api('action-preview',{...args,to:'2026-12-02T09:00'});
  const stale=await b.api('action-preview',{...args,to:'2026-12-02T09:30'});
  assert.equal((await b.api('read',{id:current.view})).panels[0].count,3);
  assert.equal((await b.api('action-confirm',{proposalId:preview.id})).ok,true);
  assert.equal((await b.api('action-confirm',{proposalId:preview.id})).ok,true);
  assert.equal((await b.api('action-confirm',{proposalId:stale.id})).code,409);
  assert.equal((await b.api('read',{id:current.view})).panels[0].count,2);
  assert.equal((await b.api('read',{id:tomorrow.view})).panels[0].count,2);
  assert.equal((await browser().api('read',{id:current.view})).code,404);
  assert.equal((await b.api('read',{id:current.view},'2000000030')).code,404);
});

test('A previously unknown OpenAPI becomes a grouped view, with a different projection after editing',async t=>{
  const {browser}=await setup(t),b=browser();
  const v=await install(b,{provider:'custom',spec:stock,mode:'demo',brief:'Материалы по зонам и общее количество'});
  let p=v.result.panels[0];assert.equal(p.path,'/stock');assert.equal(p.group,'zone');assert.deepEqual(p.totals,[{unit:'',value:'57'}]);
  const edit={viewId:v.view,brief:'Только склад: поля: Материал, Количество; где Зона = Офис'};
  const a=await b.api('preview',edit),stale=await b.api('preview',edit);assert.equal(a.result.panels[0].count,1);
  assert.equal((await b.api('read',{id:v.view})).panels[0].count,3);
  assert.equal((await b.api('save',{proposalId:a.proposalId})).id,v.view);
  assert.equal((await b.api('save',{proposalId:stale.proposalId})).code,409);
  p=(await b.api('read',{id:v.view})).panels[0];assert.deepEqual(p.fields.map(f=>f.key),['name','quantity']);assert.equal(p.rows[0].cells.name,'Бумага');
  const bad=structuredClone(stock);bad.paths['/stock'].get.parameters=[{in:'query',name:'tenant',required:true}];
  assert.throws(()=>openAPIContract(bad),/GET-списка/);
  const forged=localPlan(providers.yookassa,'Покажи платежи','read');forged.panels[0].control='reschedule';
  assert.throws(()=>validatePlan(providers.yookassa,forged,'read'));
});

test('Bank widgets call the selected mock API and distinguish accounts from transaction analytics',async t=>{
  const b=(await setup(t)).browser();
  const v=await install(b,{provider:'bank',mode:'demo',brief:'Счета, доступный остаток и сумма по валютам'});
  assert.equal(v.result.panels[0].resource,'accounts');assert.equal(v.result.panels[0].totals[0].value,'44780.00');
  const ledger=await install(b,{connectionId:v.connectionId,brief:'Покажи операции по контрагентам'});
  assert.equal(ledger.result.panels[0].resource,'ledger');assert.equal(ledger.result.panels[0].group,'party');
  await b.send('demo/failure',{enabled:true});
  assert.equal((await b.api('read',{id:v.view})).code,500);
  assert.equal((await b.api('read',{id:v.view})).code,200);
});

test('Test-store keys stay private, reads are fresh, currency totals separate, restart requires reconnect',async t=>{
  const path=join(mkdtempSync(join(tmpdir(),'saldo-tools-')),'db.sqlite');
  const a=await setup(t,path),b=a.browser(),original=globalThis.fetch;let value='30.40';
  const key='test_saldo_test_secret_12345',today=clockDay({mode:'live'}),calls=[];
  t.after(()=>{globalThis.fetch=original;});
  globalThis.fetch=async(url,opt)=>{
    if(!String(url).startsWith('https://api.yookassa.ru/'))return original(url,opt);
    calls.push({url:String(url),auth:opt.headers.Authorization,method:opt.method??'GET'});
    return Response.json({items:[{id:'p1',amount:{value,currency:'RUB'},status:'succeeded',test:true,created_at:today+'T10:00:00Z'},{id:'p2',amount:{value:'4.50',currency:'BYN'},status:'succeeded',test:true,created_at:today+'T12:00:00Z'}]});
  };
  const secretBody={provider:'yookassa',mode:'live',credentials:{account:'1234',key},brief:'Успешные платежи сегодня и общая сумма'};
  const v=await install(b,secretBody);
  assert.equal(v.result.panels[0].totals.length,2);
  value='42.55';assert.equal((await b.api('read',{id:v.view})).panels[0].totals[0].value,value);
  assert.ok(calls.every(c=>c.method==='GET'&&c.auth==='Basic '+Buffer.from('1234:'+key).toString('base64')));
  assert.equal((await b.send('chat',{text:'Юкасса api key: '+key,requestId:randomUUID()})).code,400);
  const disk=new DatabaseSync(path);for(const row of disk.prepare('SELECT body FROM instruments').all())assert.ok(!row.body.includes(key));disk.close();
  assert.ok(!JSON.stringify(await b.api('list')).includes(key));
  const cookie=b.cookie();await new Promise(r=>a.server.close(r));const two=await setup(t,path),resumed=two.browser(cookie);
  assert.equal((await resumed.api('read',{id:v.view})).code,401);
  assert.equal((await resumed.api('reconnect',{connectionId:v.connectionId,credentials:{account:'999',key}})).code,409);
  await resumed.api('reconnect',{connectionId:v.connectionId,credentials:secretBody.credentials});
  assert.equal((await resumed.api('read',{id:v.view})).code,200);
});

test('YCLIENTS adapter verifies a provider slot and issues a single confirmed PUT, including ambiguous responses',async t=>{
  const b=(await setup(t)).browser(),original=globalThis.fetch,day=clockDay({mode:'live'}),writes=[];
  let time=day+'T09:00:00+03:00',dropReply=false;
  t.after(()=>{globalThis.fetch=original;});
  globalThis.fetch=async(url,opt)=>{
    if(!String(url).startsWith('https://api.yclients.ru/'))return original(url,opt);
    const u=new URL(url);
    if(u.pathname==='/api/v1/records/11'){
      assert.equal(opt.headers.Authorization,'Bearer PARTNER, User USER');
      return Response.json({success:true,data:[{id:15,datetime:time,staff:{id:5,name:'А'},services:[{id:1,title:'Услуга'}],attendance:2,length:3600}],meta:{total_count:1}});
    }
    if(u.pathname.startsWith('/api/v1/book_times/11/5/')){
      assert.equal(u.searchParams.get('service_ids[]'),'1');
      return Response.json({success:true,data:[{datetime:day+'T12:00:00+03:00'},{datetime:day+'T14:00:00+03:00'}]});
    }
    assert.equal(u.pathname,'/api/v1/book_record/11/15');assert.equal(opt.method,'PUT');assert.equal(opt.headers.Authorization,'Bearer PARTNER');
    writes.push(JSON.parse(opt.body));time=writes.at(-1).datetime;
    if(dropReply)throw Error('interrupted');return Response.json({success:true});
  };
  const v=await install(b,{provider:'yclients',mode:'live',credentials:{account:'11',partner:'PARTNER',key:'USER'},allowMoves:true,brief:'Записи сегодня по мастерам с переносом'});
  async function proposal(to){
    const row=(await b.api('read',{id:v.view})).panels[0].rows[0];
    return b.api('action-preview',{viewId:v.view,resource:'bookings',rowId:row.id,stamp:row.stamp,to:day+'T'+to});
  }
  assert.equal((await proposal('20:00')).code,409);
  const p=await proposal('12:00');assert.equal(writes.length,0);
  assert.equal((await b.api('action-confirm',{proposalId:p.id})).code,200);
  assert.equal((await b.api('action-confirm',{proposalId:p.id})).code,200);
  assert.deepEqual(writes,[{datetime:day+'T12:00:00+03:00'}]);
  const next=await proposal('14:00');dropReply=true;
  assert.equal((await b.api('action-confirm',{proposalId:next.id})).code,502);
  assert.equal((await b.api('action-confirm',{proposalId:next.id})).code,409);
  assert.equal(writes.length,2);
});
test('Unfamiliar bank API is rendered from its contract and rereads the configured read-only endpoint',async t=>{
  const b=(await setup(t)).browser(),original=globalThis.fetch;
  const old=process.env.SALDO_INSTRUMENT_ORIGINS;
  t.after(()=>{globalThis.fetch=original;if(old===undefined)delete process.env.SALDO_INSTRUMENT_ORIGINS;else process.env.SALDO_INSTRUMENT_ORIGINS=old;});
  const schema={openapi:'3.1.0',info:{title:'Тестовый банк'},servers:[{url:'https://test-bank.invalid/business'}],paths:{
    '/accounts':{get:{summary:'Мои счета',responses:{200:{content:{'application/json':{schema:{type:'object',properties:{items:{type:'array',items:{type:'object',properties:{
      name:{type:'string',title:'Счёт'},balance:{type:'number',title:'Баланс'},currency:{type:'string',title:'Валюта'}
    }}}}}}}}}}}
  }};
  schema.components={securitySchemes:{clientKey:{type:'apiKey',in:'header',name:'X-API-Key'}}};
  schema.security=[{clientKey:[]}];
  let amount=150,reads=0;
  globalThis.fetch=async(url,opt)=>{
    if(!String(url).startsWith('https://test-bank.invalid/'))return original(url,opt);
    assert.equal(String(url),'https://test-bank.invalid/business/accounts');assert.equal(opt.headers['X-API-Key'],'READ_KEY');assert.equal(opt.headers.Authorization,undefined);
    reads++;return Response.json({items:[{name:'Демо счёт',balance:amount,currency:'EUR'}]});
  };
  const config={provider:'custom',spec:schema,mode:'live',credentials:{key:'READ_KEY'},brief:'Счета по валютам и общий баланс'};
  process.env.SALDO_INSTRUMENT_ORIGINS='';
  assert.equal((await b.api('preview',config)).code,403);assert.equal(reads,0);
  process.env.SALDO_INSTRUMENT_ORIGINS='https://test-bank.invalid';
  const v=await install(b,config);assert.deepEqual(v.result.panels[0].totals,[{unit:'EUR',value:'150.00'}]);
  amount=234;assert.equal((await b.api('read',{id:v.view})).panels[0].totals[0].value,'234.00');assert.equal(reads,2);
});

test('Installed tools become chat data sources; a temporal follow-up can become a private saved screen',async t=>{
  const {browser}=await setup(t),b=browser();
  await install(b,{provider:'yclients',mode:'demo',brief:'Покажи записи на сегодня по мастерам с переносом'});
  const chat=(text,sessionId)=>b.send('chat',{text,sessionId,requestId:randomUUID()});
  let s=await chat('Сколько записей сегодня в YCLIENTS по мастерам?');
  let card=s.messages.at(-1).card;assert.equal(card.kind,'instrumentAnswer');
  assert.equal((await b.api('answer',{id:card.id})).panels[0].count,3);
  assert.equal((await browser().api('answer',{id:card.id})).code,404);
  s=await chat('А завтра?',s.id);card=s.messages.at(-1).card;
  const answer=await b.api('answer',{id:card.id});
  assert.equal(answer.panels[0].count,1);assert.equal(answer.panels[0].group,'staff');
  s=await chat('Почему?',s.id);assert.equal(s.messages.at(-1).card.id,card.id);
  assert.equal(s.messages.at(-1).card.explain,true);
  const preview=await b.api('preview-answer',{id:card.id});
  const view=await b.api('save',{proposalId:preview.proposalId});
  assert.equal((await b.api('read',{id:view.id})).panels[0].count,1);
});

test('Local model plans use only supported operations and an invalid proposal falls back to schema planning',async t=>{
  const {makePlan}=await import('../src/instruments/planner.mjs');
  const {publicIPv4}=await import('../src/instruments/public-feed.mjs');
  assert.equal(publicIPv4('127.0.0.1'),false);assert.equal(publicIPv4('169.254.1.1'),false);assert.equal(publicIPv4('1.1.1.1'),true);
  const old=process.env.SALDO_INSTRUMENT_MODEL,original=globalThis.fetch;
  t.after(()=>{globalThis.fetch=original;if(old===undefined)delete process.env.SALDO_INSTRUMENT_MODEL;else process.env.SALDO_INSTRUMENT_MODEL=old;});
  process.env.SALDO_INSTRUMENT_MODEL='test';
  const fallback=localPlan(providers.yookassa,'Успешные платежи и сумма','read');let request;
  let plan={...fallback,title:'Панель продаж'};
  globalThis.fetch=async(url,opt)=>{assert.equal(url,'http://127.0.0.1:11434/api/chat');request=opt.body;return Response.json({message:{content:JSON.stringify(plan)}});};
  assert.equal((await makePlan(providers.yookassa,'Успешные платежи и сумма','read')).title,'Панель продаж');
  assert.ok(!request.includes('P-101'));
  plan={title:'Неизвестный метод',panels:[{resource:'other'}]};
  assert.equal((await makePlan(providers.yookassa,'Успешные платежи и сумма','read')).planner,'Локальный планировщик');
});

test('Payment view averages by currency and day, using a trailing period for historical revenue',async t=>{
  const b=(await setup(t)).browser();
  const v=await install(b,{provider:'yookassa',mode:'demo',brief:'Покажи успешные платежи за неделю по дням и средний чек'});
  const p=v.result.panels[0];
  assert.equal(p.metricOp,'mean');assert.equal(p.period,'last7');
  assert.equal(p.count,2);assert.equal(p.groupTotals[0].group,'2026-12-01');assert.equal(p.groupTotals[0].totals[0].value,'2850.00');
});

test('Agent installs from a single chat turn, revises the same screen, and replay leaves one revision',async t=>{
  const {browser}=await setup(t),b=browser();
  const requestId=randomUUID(),text='Создай экран YCLIENTS на сегодня по мастерам с переносом. Назови «Смена»';
  const chat=await b.send('chat',{text,requestId});
  const first=chat.messages.at(-1).card;
  assert.equal(first.kind,'installedInstrument');assert.equal(first.title,'Смена');assert.equal(first.revision,1);
  assert.equal((await b.api('read',{id:first.id})).panels[0].count,3);
  assert.equal((await b.send('chat',{text,requestId})).messages.at(-1).card.id,first.id);
  const edit={text:'Сделай диаграмму на завтра по статусу',sessionId:chat.id,requestId:randomUUID()};
  const reply=await b.send('chat',edit);const second=reply.messages.at(-1).card;
  assert.equal(second.id,first.id);assert.equal(second.revision,2);
  const screen=await b.api('read',{id:first.id});
  assert.equal(screen.panels[0].period,'tomorrow');assert.equal(screen.panels[0].count,1);
  assert.equal(screen.panels[0].layout,'bars');assert.equal(screen.panels[0].group,'status');
  assert.equal((await b.send('chat',edit)).messages.at(-1).card.revision,2);
  assert.equal((await b.api('list')).views.length,1);assert.equal((await browser().api('list')).views.length,0);
});

test('Chat agent discovers an imported API by name, publishes from its schema and asks on ambiguity',async t=>{
  const b=(await setup(t)).browser();
  await b.api('preview',{provider:'custom',spec:stock,mode:'demo',brief:'Материалы'});
  const s=await b.send('chat',{text:'Построй график «Склад мастерской» по зонам и общее количество',requestId:randomUUID()});
  const v=s.messages.at(-1).card;assert.equal(v.kind,'installedInstrument');
  const p=(await b.api('read',{id:v.id})).panels[0];assert.equal(p.path,'/stock');assert.equal(p.layout,'bars');assert.equal(p.totals[0].value,'57');
  const req={text:'Создай экран ЮKassa из моего реального аккаунта',requestId:randomUUID()};
  assert.equal((await b.send('chat',req)).messages.at(-1).card.kind,'instrumentSetup');
  assert.equal((await b.api('list')).views.length,1);
});

test('Agent uses the configured model to inspect a contract then publish its own field projection',async t=>{
  const b=(await setup(t)).browser(),model=process.env.SALDO_INSTRUMENT_MODEL,original=globalThis.fetch;
  process.env.SALDO_INSTRUMENT_MODEL='test';
  const actions=[];
  t.after(()=>{globalThis.fetch=original;if(model===undefined)delete process.env.SALDO_INSTRUMENT_MODEL;else process.env.SALDO_INSTRUMENT_MODEL=model;});
  globalThis.fetch=async(url,opt)=>{
    if(!String(url).startsWith('http://127.0.0.1:11434'))return original(url,opt);
    const payload=JSON.parse(opt.body);assert.ok(!opt.body.includes('B-101'));
    if(payload.format.properties.tool){
      actions.push('describe_operations');
      return Response.json({message:{content:JSON.stringify({tool:'describe_operations',operations:['bookings']})}});
    }
    actions.push('design');
    return Response.json({message:{content:JSON.stringify({title:'Дежурный администратор',panels:[{resource:'bookings',columns:['service','staff'],groupBy:null,period:'today',layout:'table',sum:null,filter:null}]})}});
  };
  const chat=await b.send('chat',{text:'Собери мне экран YCLIENTS для администратора',requestId:randomUUID()});
  const card=chat.messages.at(-1).card;
  assert.equal(card.title,'Дежурный администратор');assert.match(card.planner,/модель/);
  assert.deepEqual(actions,['describe_operations','design']);
  const screen=await b.api('read',{id:card.id});
  assert.deepEqual(screen.panels[0].fields.map(f=>f.key),['service','staff']);
});

test('Configured cloud designer only receives opaque field handles and UI concepts',async t=>{
  const b=(await setup(t)).browser(),original=globalThis.fetch;
  const keys=['SALDO_INSTRUMENT_MODEL','DEEPSEEK_API_KEY','SALDO_ALLOW_REMOTE_MODEL','SALDO_PROVIDER'];
  const old=keys.map(k=>process.env[k]);delete process.env.SALDO_INSTRUMENT_MODEL;
  Object.assign(process.env,{SALDO_PROVIDER:'deepseek',SALDO_ALLOW_REMOTE_MODEL:'1',DEEPSEEK_API_KEY:'synthetic-test'});
  t.after(()=>{globalThis.fetch=original;keys.forEach((k,i)=>{if(old[i]===undefined)delete process.env[k];else process.env[k]=old[i];});});
  globalThis.fetch=async(url,opt)=>{
    if(!String(url).startsWith('https://api.deepseek.com'))return original(url,opt);
    assert.ok(!/секретная студия|Мастер А|B-101|\/records\/|YCLIENTS/i.test(opt.body));
    const input=JSON.parse(opt.body);
    const inspect=input.messages[0].content.includes('describe_operations');
    return Response.json({choices:[{message:{content:JSON.stringify(inspect?{tool:'describe_operations',operations:['R0']}:
      {title:'Read',panels:[{resource:'R0',columns:['F0_0','F0_1'],groupBy:'F0_1',period:'today',layout:'groups',sum:null,filter:null}]})}}]});
  };
  const s=await b.send('chat',{text:'Собери экран YCLIENTS на сегодня по мастерам. Назови «Секретная студия»',requestId:randomUUID()});
  const card=s.messages.at(-1).card;assert.match(card.planner,/DeepSeek/);assert.equal(card.title,'Секретная студия');
});

test('Agent asks for the missing source and carries the original brief across the reply',async t=>{
  const b=(await setup(t)).browser();
  let s=await b.send('chat',{text:'Собери график на сегодня',requestId:randomUUID()});
  assert.equal(s.messages.at(-1).card.kind,'chooseInstrument');
  s=await b.send('chat',{sessionId:s.id,text:'Юкасса',requestId:randomUUID()});
  assert.equal(s.messages.at(-1).card.kind,'installedInstrument');
  const v=await b.api('read',{id:s.messages.at(-1).card.id});assert.equal(v.provider,'ЮKassa');assert.equal(v.panels[0].period,'today');
  let fresh=await b.send('chat',{text:'Мы пользуемся YCLIENTS',requestId:randomUUID()});
  assert.equal(fresh.messages.at(-1).card.kind,'awaitViewBrief');
  fresh=await b.send('chat',{sessionId:fresh.id,text:'Расписание по мастерам на завтра',requestId:randomUUID()});
  assert.equal(fresh.messages.at(-1).card.kind,'installedInstrument');
});

test('A requested composite screen can show a breakdown and the underlying ledger in the same view',async t=>{
  const b=(await setup(t)).browser();
  const s=await b.send('chat',{text:'Создай экран Юкасса: график оплат по статусам и ниже список платежей',requestId:randomUUID()});
  const v=await b.api('read',{id:s.messages.at(-1).card.id});
  assert.deepEqual(v.panels.map(p=>p.layout),['bars','table']);assert.equal(v.panels[0].resource,v.panels[1].resource);
});

test('PR18: YCLIENTS chart creation is routed before banking and appears in navigation',async t=>{
  const b=(await setup(t)).browser();
  const response=await b.send('chat',{text:'Создай график записей YCLIENTS на сегодня по мастерам. Назови «Моя смена».',requestId:randomUUID()});
  const reply=response.messages.at(-1);
  assert.equal(reply.card?.kind,'installedInstrument',reply.content);
  const screens=await b.api('list');
  assert.ok(screens.views.some(v=>v.id===reply.card.id&&v.title==='Моя смена'));
  const screen=await b.api('read',{id:reply.card.id});
  const chart=screen.panels.find(p=>p.resource==='bookings'&&p.layout==='bars');
  assert.equal(chart?.period,'today');
  assert.equal(chart?.group,'staff');
  assert.equal(chart?.count,3);
  assert.doesNotMatch(reply.content,/BYN|обязательств/iu);
});

test('Removing one saved API view preserves its connection and sibling views, and cannot be replayed into existence',async t=>{
  const {browser}=await setup(t),b=browser(),other=browser();
  const first=await install(b,{provider:'yclients',mode:'demo',brief:'Записи сегодня по мастерам'});
  const sibling=await install(b,{connectionId:first.connectionId,brief:'Все записи'});
  const stale=await b.api('delete-view',{id:first.view,revision:0});
  assert.equal(stale.code,400);
  const updated=await install(b,{viewId:first.view,brief:'Записи на завтра'});
  assert.equal(updated.view,first.view);
  assert.equal((await b.api('delete-view',{id:first.view,revision:1})).code,409);
  assert.equal((await other.api('delete-view',{id:first.view,revision:2})).code,404);
  assert.equal((await b.api('delete-view',{id:first.view,revision:2},'2000000030')).code,404);
  const confirm=()=>b.api('delete-view',{id:first.view,revision:2});
  assert.equal((await confirm()).deleted,true);assert.equal((await confirm()).deleted,true);
  assert.equal((await b.api('save',{proposalId:first.proposalId})).code,409);
  const list=await b.api('list');assert.deepEqual(list.views.map(v=>v.id),[sibling.view]);
  assert.equal(list.connections[0].id,first.connectionId);assert.equal((await b.api('read',{id:first.view})).code,404);
  assert.equal((await b.api('read',{id:sibling.view})).panels[0].count,4);
});
