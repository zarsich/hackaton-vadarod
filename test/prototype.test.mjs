import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {mkdtempSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {makeServer} from '../server.mjs';

// Do not inherit model settings from a configured Saldo instance.
delete process.env.SALDO_MODEL;
delete process.env.SALDO_ALLOW_REMOTE_MODEL;

async function setup(t,path=':memory:'){
  const server=makeServer(path);
  await new Promise((ok,fail)=>server.once('error',fail).listen(0,'127.0.0.1',ok));
  t.after(()=>server.listening?new Promise(r=>server.close(r)):undefined);
  const api=async(route,body,client='2000000020')=>{
    const res=await fetch('http://127.0.0.1:'+server.address().port+'/api/'+route,{
      method:body===undefined?'GET':'POST',headers:{'Content-Type':'application/json','X-Client-Id':client},body:body===undefined?undefined:JSON.stringify(body)});
    return {code:res.status,...await res.json()};
  };
  const chat=(text,sessionId,extra={})=>api('chat',{text,sessionId,requestId:randomUUID(),...extra});
  return {api,chat,server};
}
const last=s=>s.messages.at(-1);
test('Find, explain, repeat the selected historical document, confirm once, reserve funds',async t=>{
  const {chat,api}=await setup(t);
  let s=await chat('Найди платёж Альфе за 11.11.2026');assert.equal(last(s).card.row.id,20095192);
  s=await chat('Почему?',s.id);assert.match(last(s).content,/20095192/);
  s=await chat('Повтори его',s.id);assert.equal(s.pending.row.amount,1250);
  assert.deepEqual(last(s).trace.map(x=>x.method),['GET','GET','GET','GET','GET','POST','PATCH']);
  assert.equal(s.pending.risk.revision,s.pending.id);
  assert.equal(s.pending.risk.available,2495000);
  assert.equal(s.pending.risk.alternatives.length,2);
  const before=await api('workspace');assert.equal(before.accounts[0].balance,24950);
  const id=s.pending.id,key=randomUUID();
  await Promise.all([chat('Да',s.id,{requestId:key,expected:id}),chat('Да',s.id,{requestId:key,expected:id})]);
  s=await chat('Да',s.id,{expected:id});assert.equal(s.pending,null);
  const after=await api('workspace');assert.equal(after.accounts[0].balance,23700);
  assert.equal(after.audit.filter(x=>x.kind==='payment.confirmed').length,1);
  assert.equal(after.documents.filter(x=>x.status==='Принят банком').length,1);
});
test('Reject stale confirmation, cancel an active payment and retry failed signing',async t=>{
  const {chat,api}=await setup(t);
  let s=await chat('Повтори последний платёж ООО Альфа');const first=s.pending.id;
  s=await chat('Повтори последний платёж Бета',s.id);const second=s.pending.id;
  s=await chat('Да',s.id,{expected:first});assert.equal(s.pending.id,second);
  s=await chat('Нет',s.id);assert.equal(s.pending,null);
  assert.equal((await api('workspace')).audit.filter(x=>x.path?.endsWith('/sign')).length,0);
  s=await chat('Повтори платёж Гамме',s.id);assert.match(last(s).content,/отличается/);
  await api('demo/failure',{enabled:true});
  s=await chat('Да',s.id);assert.match(last(s).content,/500/);assert.ok(s.pending);
  s=await chat('Подтверждаю',s.id);assert.equal(last(s).card.kind,'receipt');
});
test('Payment risk compares a custom scenario on the active draft without changing what is signed',async t=>{
  const {chat,api}=await setup(t);
  const draft=await chat('Повтори платёж Альфе за 11.11.2026');
  const revision=draft.pending.id;
  const request={sessionId:draft.id,revision,amount:'30 000,75',date:'2026-12-01',reserve:'500,25'};
  const before=await api('workspace');
  const comparison=await api('payment-risk',request);
  assert.equal(comparison.code,200);
  assert.equal(comparison.revision,revision);
  assert.equal(comparison.reserve,50025);
  assert.equal(comparison.draft.amount,125000);
  assert.equal(comparison.alternative.amount,3000075);
  assert.equal(comparison.alternative.level,'high');
  assert.equal((await api('payment-risk',{...request,date:'2026-12-08'})).alternative.date,'2026-12-08');
  for(const invalid of [{amount:'0'},{amount:'1 2'},{reserve:'-1'},{date:'2026-12-32'},{date:'2027-01-01'}]){
    assert.equal((await api('payment-risk',{...request,...invalid})).code,400);
  }
  assert.equal((await api('payment-risk',{...request,revision:revision+1})).code,409);
  assert.equal((await api('payment-risk',request,'2000000030')).code,404);
  await api('demo/failure',{enabled:true});
  assert.equal((await api('payment-risk',request)).code,500);
  assert.equal((await api('payment-risk',request)).code,200);

  const after=await api('workspace');
  assert.deepEqual(after.accounts,before.accounts);
  assert.deepEqual(after.documents,before.documents);
  assert.equal(after.audit.filter(entry=>entry.path?.endsWith('/sign')).length,0);
  const confirmed=await chat('Да',draft.id,{expected:revision});
  assert.equal(last(confirmed).card.row.amount,1250);
  assert.equal((await api('payment-risk',request)).code,409);
});
test('Clarify incomplete and invalid payments, preserve amount while receiving purpose',async t=>{
  const {chat}=await setup(t);
  let s=await chat('Переведи денег');assert.match(last(s).content,/сумму и получателя/);
  s=await chat('ООО Альфа',s.id);assert.match(last(s).content,/Какую сумму/);
  s=await chat('-12 BYN',s.id);assert.match(last(s).content,/положительную/);
  s=await chat('123,45 BYN',s.id);assert.match(last(s).content,/назначение/);
  s=await chat('За услуги по договору 2026',s.id);assert.equal(s.pending.row.amount,123.45);assert.equal(s.pending.row.purpose,'За услуги по договору 2026');
  s=await chat('Переведи 5000000 BYN Альфе',s.id);assert.match(last(s).content,/недостаточно/);assert.equal(s.pending,null);
});
test('Explain numeric forecast, missing data, empty search and injected outage',async t=>{
  const {chat,api}=await setup(t);
  let s=await chat('Хватит ли денег до конца декабря?');assert.deepEqual(last(s).card,{kind:'forecast',total:44780,spend:18391.3,left:26388.7});
  s=await chat('Почему?',s.id);assert.match(last(s).content,/Допущение/);
  s=await chat('Найди платёж Бета за декабрь',s.id);assert.match(last(s).content,/не найдено/);
  s=await chat('за ноябрь',s.id);assert.equal(last(s).card.row.id,20095195);
  await api('demo/failure',{enabled:true});
  s=await chat('Баланс',s.id);assert.match(last(s).content,/500/);
  s=await chat('Повтори запрос',s.id);assert.equal(last(s).card.kind,'balance');
  const poor=await api('chat',{text:'Прогноз',requestId:randomUUID()},'2000000024');assert.match(last(poor).content,/нет доступных остатков/);
  const unknown=await chat('Найди платёж Несуществующему');assert.equal(unknown.pending,null);assert.match(last(unknown).content,/Уточните контрагента/);
});
test('Create suggested and custom views, edit rows, deduplicate demo imports, isolate companies',async t=>{
  const {chat,api}=await setup(t);
  let s=await chat('Создай представление для сотрудников');assert.equal(s.pending.kind,'view');
  assert.equal((await api('workspace')).views.length,0);
  s=await chat('Да',s.id);const id=last(s).card.id;
  let v=await api('views',{action:'row',id,cells:['Сотрудник А','Менеджер','Продажи','Активен']});
  v=await api('views',{action:'row',id,rowId:v.rows[0].id,cells:['Сотрудник А','Менеджер','Продажи','Отпуск']});assert.equal(v.rows[0].cells[3],'Отпуск');
  s=await chat('Создай представление «Закупки» с колонками: Товар, Поставщик, Цена');assert.deepEqual(s.pending.columns,['Товар','Поставщик','Цена']);
  v=await api('views',{action:'create',title:'Проекты',columns:['Название','Владелец']});assert.equal(v.title,'Проекты');
  for(const source of ['bitrix','onec']){
    const a=await api('views',{action:'import',source}),b=await api('views',{action:'import',source});assert.equal(a.id,b.id);assert.equal(a.rows.length,3);
  }
  assert.equal((await api('workspace',undefined,'2000000030')).views.length,0);
  assert.equal((await api('sessions/'+s.id,undefined,'2000000030')).code,404);
});
test('Session and draft survive server restart, idempotent first message and protected mock mutation',async t=>{
  const path=join(mkdtempSync(join(tmpdir(),'saldo-test-')),'db.sqlite');
  const a=await setup(t,path);const key=randomUUID();
  const s=await a.chat('Повтори платёж Альфе',null,{requestId:key});
  assert.equal((await a.chat('Повтори платёж Альфе',null,{requestId:key})).id,s.id);
  await new Promise(r=>a.server.close(r));
  const b=await setup(t,path);
  assert.equal((await b.api('sessions/'+s.id)).pending.id,s.pending.id);
  assert.equal((await b.api('v1/clients/2000000020/documents/'+s.pending.id+'/sign',{signature:'demo'})).code,404);
  assert.equal((await b.api('v1/accounts/'+s.pending.row.from+'/balance')).balance,'19830.00');
});

test('DeepSeek handles all chat turns without authorizing payments or seeing bank parameters',async t=>{
  const {api,chat,server}=await setup(t);
  const config={
    SALDO_ALLOW_REMOTE_MODEL:'0', DEEPSEEK_API_KEY:'fake-deepseek-key'
  };
  const keys=[...Object.keys(config),'SALDO_MODEL','SALDO_PROVIDER'];
  const original=keys.map(key=>process.env[key]);
  t.after(()=>keys.forEach((key,i)=>{
    if(original[i]===undefined)delete process.env[key];
    else process.env[key]=original[i];
  }));
  Object.assign(process.env,config);
  delete process.env.SALDO_MODEL;
  delete process.env.SALDO_PROVIDER;

  const fetch=globalThis.fetch;
  const requests=[];
  let content='{"intent":"forecast"}',status=200;
  t.mock.method(globalThis,'fetch',(url,options)=>{
    if(url.startsWith('http://127.0.0.1:'+server.address().port+'/'))return fetch(url,options);
    requests.push({url,headers:options.headers,body:JSON.parse(options.body)});
    if(status===null)return Promise.reject(new Error('Network unavailable'));
    const message={content};
    return Promise.resolve(Response.json({choices:[{message}]},{status}));
  });
  const text='Оценишь финансовый запас?';
  assert.match(last(await chat(text)).content,/Могу найти/);
  assert.equal(requests.length,0);

  process.env.SALDO_ALLOW_REMOTE_MODEL='1';
  const s=await chat(text);
  assert.equal(last(s).card.kind,'forecast');
  const [deepseek]=requests;
  assert.equal(deepseek.url,'https://api.deepseek.com/chat/completions');
  assert.equal(deepseek.headers.Authorization,'Bearer fake-deepseek-key');
  assert.equal(deepseek.body.model,'deepseek-flash');
  const payload=index=>JSON.parse(requests[index].body.messages[1].content);
  assert.deepEqual(payload(0),{message:text,asOf:'2026-12-01',context:{}});
  assert.deepEqual(last(s).trace[0],{method:'POST',path:'DeepSeek /chat/completions',status:200});

  process.env.SALDO_MODEL='custom-model';
  content='```json\n{"intent":"why"}\n```';
  assert.equal(last(await chat('Обоснуй вывод',s.id)).content,last(s).reason);
  assert.equal(requests[1].url,deepseek.url);
  assert.equal(requests[1].headers.Authorization,deepseek.headers.Authorization);
  assert.equal(requests[1].body.model,'custom-model');
  content='{"intent":"search","party":"PARTY_1","dateFrom":"2026-10-01","dateTo":"2026-10-31"}';
  const found=await chat('Найди платёж Альфе за 11.11.2026');
  assert.equal(last(found).card.row.id,20095192);
  assert.match(payload(2).message,/PARTY_1.*DATE_1/);
  assert.doesNotMatch(payload(2).message,/Альф|11\.11\.2026/u);

  content='{"intent":"unknown","reply":"Здравствуйте! Могу помочь проверить финансы."}';
  assert.match(last(await chat('Привет')).content,/Здравствуйте/);
  assert.equal(last(await chat('Баланс')).card.kind,'balance');
  assert.equal(payload(4).message,'Баланс');

  content='{"intent":"financial_forecast","days":9}';
  const selected=await chat('Как будет меняться запас ликвидности?');
  assert.equal(last(selected).card.daily.length,10);
  const statusResponse=await api('ai/status');
  assert.equal(statusResponse.last.intent,'financial_forecast');
  assert.equal(statusResponse.configured,true);
  content='{"intent":"simulate_expense"}';
  assert.equal(last(await chat('Что будет, если я потрачу 4500 BYN со счёта 0010?')).card.title,'Сценарий расхода');
  assert.doesNotMatch(payload(6).message,/4500|0010/u);

  content='{"intent":"pay"}';
  let draft=await chat('Перекинь Альфе 125,50 BYN');
  assert.match(last(draft).content,/назначение/);
  content='{"intent":"followup"}';
  draft=await chat('За услуги по договору 2026',draft.id);
  assert.equal(payload(8).message,'PURPOSE');
  assert.equal(draft.pending.row.amount,125.5);
  assert.equal(draft.pending.row.purpose,'За услуги по договору 2026');
  const before=await api('workspace');
  assert.equal(before.accounts[0].balance,24950);
  content='{"intent":"confirm"}';
  draft=await chat('Наверное, можно отправить',draft.id);
  assert.ok(draft.pending);
  assert.equal((await api('workspace')).audit.some(entry=>entry.path?.endsWith('/sign')),false);
  const id=draft.pending.id,key=randomUUID();
  const [approved,duplicate]=await Promise.all([
    chat('Да, подтверждаю',draft.id,{expected:id,requestId:key}),
    chat('Да, подтверждаю',draft.id,{expected:id,requestId:key}),
  ]);
  assert.equal(last(approved).card.kind,'receipt');
  assert.equal(last(duplicate).card.kind,'receipt');
  assert.equal(requests.filter(({body})=>JSON.parse(body.messages[1].content).message==='Да, подтверждаю').length,1);
  assert.equal((await api('workspace')).audit.filter(entry=>entry.path?.endsWith('/sign')).length,1);

  content='not JSON';
  assert.equal(last(await chat('Баланс')).card.kind,'balance');
  assert.equal((await api('ai/status')).last.outcome,'invalid');
  status=null;
  assert.equal(last(await chat('Покажи платёж за 12/11')).card.row.id,20095193);
  assert.equal((await api('ai/status')).last.outcome,'unavailable');

  status=503;
  assert.match(last(await chat(text)).content,/Могу найти/);
  assert.equal(last(await chat('Баланс')).card.kind,'balance');
  assert.equal((await api('ai/status')).last.outcome,'http_error');

  status=200;
  content='{"intent":"balance"}';
  const callCount=requests.length;
  for(const provider of ['cheapvibecode','ollama']){
    process.env.SALDO_PROVIDER=provider;
    assert.match(last(await chat(text)).content,/Могу найти/);
  }
  process.env.SALDO_PROVIDER='deepseek';
  delete process.env.DEEPSEEK_API_KEY;
  assert.match(last(await chat(text)).content,/Могу найти/);
  assert.equal(requests.length,callCount);
});

test('Payment history uses the selected calendar period and remembers the counterparty on a date correction',async t=>{
  const {chat,api}=await setup(t);
  let result=await chat('Найди платёж Альфе за 11.11.2026');
  assert.equal(last(result).card.row.id,20095192);
  result=await chat('А за 2026-11-12?',result.id);
  assert.equal(last(result).card.row.id,20095193);
  assert.match(last(result).content,/2026-11-12/);
  const history=await chat('Все операции с 11 по 12 ноября 2026');
  assert.equal(last(history).card.rows.length,2);
  assert.match(last(history).content,/2026-11-11.*2026-11-12/);
  for(const [prompt,expected] of [
    ['Покажи расходы за прошлую неделю',/2026-11-23.*2026-11-29/],
    ['Найди операции за октябрь 2026',/2026-10-01.*не найдено/],
    ['Покажи платежи за 31.02.2026',/нет в календаре/],
    ['Найди платежи с 2026-11-20 по 2026-11-05',/Начало периода позже/],
  ])assert.match(last(await chat(prompt)).content,expected);
  assert.equal(last(await chat('Найди платёж №20095192')).card.row.id,20095192);
  assert.equal((await chat('Переведи 50 BYN Альфе завтра')).pending,null);
  assert.equal((await api('workspace')).audit.some(entry=>entry.path?.endsWith('/sign')),false);
});

test('Financial tools run from chat, keep a scenario, and never write payment documents',async t=>{
  const {chat,api}=await setup(t);
  const initial=await api('workspace');
  const forecast=await chat('Дневной прогноз на неделю');
  assert.equal(last(forecast).card.daily.length,8);
  const comparison=last(await chat('Сравни сценарии')).card;
  assert.ok(comparison.rows.some(([label])=>label==='Оптимистичный'));
  for(const prompt of ['Покажи регулярные платежи','Покажи анализ расходов','Покажи финансовые риски']){
    assert.equal(last(await chat(prompt)).card.kind,'analysis');
  }
  let scenario=await chat('Что будет, если я потрачу 4500 BYN?');
  assert.match(last(scenario).content,/цифры счёта/);
  scenario=await chat(initial.accounts[0].account.slice(-4),scenario.id);
  assert.equal(last(scenario).card.title,'Сценарий расхода');
  assert.deepEqual(scenario.lastScenario.operation.amount,450000);
  scenario=await chat('Какой безопасный лимит расходов?',scenario.id);
  assert.equal(last(scenario).card.title,'Безопасный лимит расходов');
  assert.equal(scenario.lastScenario.operation.amount,450000);
  const income=await chat(`Смоделируй поступление 400 BYN со счёта ${initial.accounts[0].account.slice(-4)}`);
  assert.equal(income.lastScenario.operation.direction,'in');
  const hypothetical=await chat('Что будет, если я подготовлю платёж?');
  assert.match(last(hypothetical).content,/расход или поступление/);
  assert.equal(hypothetical.pending,null);
  const after=await api('workspace');
  assert.deepEqual(after.accounts,initial.accounts);
  assert.deepEqual(after.documents,initial.documents);
});

test('A small business builds a calendar, confirms rows, asks about them and saves a live selection',async t=>{
  const {chat,api}=await setup(t);
  let s=await chat('Хочу вести платёжный календарь');
  assert.equal(s.pending.layout.type,'agenda');
  assert.equal((await api('workspace')).views.length,0);
  s=await chat('Да',s.id);const calendar=last(s).card.id;
  s=await chat('Добавь запись в «Платёжный календарь»',s.id);
  assert.match(last(s).content,/Введите через/);
  s=await chat('Аренда | 2026-02-31 | 1200 | К оплате',s.id);
  assert.equal(s.pending,null);
  s=await chat('Аренда | 2026-12-03 | 1200 | К оплате',s.id);assert.equal(s.pending.kind,'entry');
  const draft=s.pending.id;
  s=await chat('Да',s.id,{expected:'outdated'});assert.equal(s.pending.id,draft);
  assert.equal((await api('workspace')).views[0].rows.length,0);
  s=await chat('Да',s.id,{expected:draft});
  s=await chat('Покажи таблицу «Платёжный календарь» где Статус = К оплате',s.id);
  assert.equal(last(s).card.rows.length,1);
  s=await chat('Сохрани выборку как «Ближайшие оплаты»',s.id);assert.equal(s.pending.kind,'linked');
  s=await chat('Да',s.id);const linked=last(s).card.id;
  s=await chat('Сводка бизнеса',s.id);let result=last(s);
  assert.match(result.card.metrics[2][1],/43\D580,00/);
  assert.ok(result.trace.some(x=>x.path.includes('/balance')));
  assert.ok(result.trace.some(x=>x.path.includes('/workspace/views/')));
  s=await chat('Почему?',s.id);assert.match(last(s).content,/Аренда/);
  const ws=await api('workspace'),row=ws.views.find(v=>v.id===calendar).rows[0];
  await api('views',{action:'row',id:calendar,rowId:row.id,cells:['Аренда','2026-12-03','1200','Оплачен']});
  assert.equal((await api('workspace')).views.find(v=>v.id===linked).rows.length,0);
  assert.equal((await api('views',{action:'row',id:linked,cells:row.cells})).code,409);
  assert.equal(ws.documents.length,6);
});

test('Company brief combines bank, supplier invoices, pipeline and BI without treating sales as cash',async t=>{
  const {chat,api}=await setup(t);
  for(const name of ['Bitrix24','1С','BI']){
    let s=await chat('Подключи '+name);assert.equal(s.pending.kind,'source');
    s=await chat('Да',s.id);assert.equal(last(s).card.kind,'openView');
  }
  let s=await chat('Хватит ли денег по счетам из 1С?');
  const {metrics,sources}=last(s).card;
  assert.equal(sources.length,3);
  assert.match(metrics[1][1],/4\D650,00/);
  assert.match(metrics[2][1],/40\D130,00/);
  assert.match(metrics[3][1],/7\D150,00/);
  assert.match(metrics[4][1],/7\D250,00.*52\D000,00/);
  s=await chat('Почему?',s.id);assert.match(last(s).content,/СЧ-001/);
  const other=await api('chat',{text:'Сводка бизнеса',requestId:randomUUID()},'2000000024');
  assert.equal(last(other).card.sources.length,0);
  assert.equal(last(other).card.metrics[0][1],'Нет данных');
  assert.deepEqual((await api('workspace')).accounts.map(a=>a.balance),[24950,19830]);
});

test('External snapshots preview before replacement, reject obsolete revisions and isolate tenants',async t=>{
  const {api,chat}=await setup(t);
  const preview=records=>api('sources/preview',{source:'onec',mode:'file',records});
  const confirm=(p,client)=>api('sources/confirm',{source:'onec',id:p.id},client);
  const invoice={id:'a',number:'Д-1',party:'Поставщик',amount:'111.11',due:'2026-12-07',status:'К оплате'};
  assert.equal((await preview([invoice,invoice])).code,400);
  assert.equal((await preview([{...invoice,currency:'EUR'}])).code,400);
  const p1=await preview([invoice]),p2=await preview([invoice]);
  assert.equal((await confirm(p1)).code,409);
  assert.equal((await confirm(p2,'2000000030')).code,409);
  assert.equal((await api('workspace')).views.length,0);
  const v=await confirm(p2);assert.equal(v.origin,'file');assert.equal(v.revision,1);
  assert.equal((await confirm(p2)).revision,1);
  let s=await chat('Покажи таблицу «Счета из 1С» где Статус = К оплате');assert.equal(last(s).card.rows.length,1);
  s=await chat('Сохрани выборку как «Счета к оплате»',s.id);s=await chat('Да',s.id);const id=last(s).card.id;
  const p3=await preview([{...invoice,status:'Оплачен'}]);assert.equal((await confirm(p3)).id,v.id);
  assert.equal((await api('workspace')).views.find(x=>x.id===id).rows.length,0);
  assert.equal((await api('sources/preview',{mode:'api',source:'onec',url:'http://example.invalid'})).code,409);
});

test('Workspace questions leave bank payment confirmation bound to its own displayed proposal',async t=>{
  const {chat,api}=await setup(t);
  let s=await chat('Повтори платёж Альфе');const payment=s.pending.id;
  s=await chat('Сводка бизнеса',s.id);assert.equal(s.pending.id,payment);
  s=await chat('Да',s.id);assert.equal(s.pending.id,payment);
  assert.equal((await api('workspace')).audit.filter(x=>x.path?.endsWith('/sign')).length,0);
  s=await chat('Да',s.id,{expected:payment});assert.equal(last(s).card.kind,'receipt');
});

test('Extending an existing schema keeps its rows, rejects stale proposals and updates linked views',async t=>{
  const {chat,api}=await setup(t);
  const v=await api('views',{action:'create',title:'Проекты',columns:['Название','Статус'],layout:{type:'board',column:'Статус'}});
  await api('views',{action:'row',id:v.id,cells:['Сайт','Активен']});
  let s=await chat('Покажи таблицу «Проекты» где Статус = Активен');
  s=await chat('Сохрани выборку как «В работе»',s.id);s=await chat('Да',s.id);const link=last(s).card.id;
  const a=await chat('Добавь поле «Ответственный» в таблицу «Проекты»');
  const b=await chat('Добавь колонку «Срок» в таблицу «Проекты»');
  assert.equal(a.pending.field,'Ответственный');
  assert.deepEqual((await api('workspace')).views[0].columns,['Название','Статус']);
  await chat('Да',a.id);
  const stale=await chat('Да',b.id);assert.match(last(stale).content,/Схема изменилась/);
  const ws=await api('workspace');
  for(const id of [v.id,link]){
    const view=ws.views.find(x=>x.id===id);
    assert.deepEqual(view.columns,['Название','Статус','Ответственный']);assert.deepEqual(view.rows[0].cells,['Сайт','Активен','']);
  }
});

test('Open deal selection applies its stage filter to saved views and follows later API snapshots',async t=>{
  const {chat,api}=await setup(t);
  await api('views',{action:'import',source:'bitrix'});
  let s=await chat('Сколько открытых сделок в Bitrix24?');
  assert.equal(last(s).card.metrics[0][1],'2');
  s=await chat('Сохрани выборку как «Воронка»',s.id);s=await chat('Да',s.id);
  const view=(await api('workspace')).views.find(v=>v.title==='Воронка');
  assert.equal(view.rows.length,2);
  assert.equal((await api('workspace')).views.find(v=>v.source==='bitrix').rows.length,3);
});
