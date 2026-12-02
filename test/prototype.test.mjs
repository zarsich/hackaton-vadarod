import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {mkdtempSync,readFileSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {createServer} from 'node:http';
import {makeServer} from '../support/http-fixture.mjs';
import {extractInvoiceFields} from '../src/invoice-fields.mjs';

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
const verify=(api,session,code=session.paymentVerification.code,requestId=randomUUID())=>api('payment/verify',{
  sessionId:session.id,revision:session.paymentVerification.revision,code,requestId,
});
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
  assert.equal((await chat('Да',s.id)).paymentVerification,undefined);
  const [issued,duplicate]=await Promise.all([chat('Да',s.id,{requestId:key,expected:id}),chat('Да',s.id,{requestId:key,expected:id})]);
  assert.equal(issued.pending.id,id);
  assert.deepEqual(duplicate.paymentVerification,issued.paymentVerification);
  assert.equal((await api('workspace')).accounts[0].balance,24950);
  assert.equal((await api(`sessions/${s.id}`)).paymentCode,undefined);
  assert.equal((await api(`sessions/${s.id}`)).paymentVerification,undefined);
  const wrong=issued.paymentVerification.code==='100000'?'100001':'100000';
  assert.equal((await verify(api,issued,wrong)).code,400);
  const signId=randomUUID();
  const attempts=await Promise.all([verify(api,issued,undefined,signId),verify(api,issued,undefined,signId),verify(api,issued)]);
  assert.deepEqual(attempts.map(result=>result.code).sort(),[200,200,409]);
  s=attempts.find(result=>result.code===200);assert.equal(s.pending,null);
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
  s=await chat('Да',s.id,{expected:s.pending.id});
  await api('demo/failure',{enabled:true});
  assert.equal((await verify(api,s)).code,503);
  assert.ok((await api(`sessions/${s.id}`)).pending);
  s=await verify(api,s);assert.equal(last(s).card.kind,'receipt');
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
  const confirmed=await verify(api,await chat('Да',draft.id,{expected:revision}));
  assert.equal(last(confirmed).card.row.amount,1250);
  assert.equal((await api('payment-risk',request)).code,409);
});
test('Clarify incomplete and invalid payments, preserve amount while receiving purpose',async t=>{
  const {chat}=await setup(t);
  let s=await chat('Переведи денег');assert.match(last(s).content,/сумму и получателя/);
  assert.equal(last(s).card.kind,'paymentForm');
  s=await chat('ООО Альфа',s.id);assert.match(last(s).content,/Какую сумму/);
  s=await chat('-12 BYN',s.id);assert.match(last(s).content,/положительную/);
  s=await chat('123,45 BYN',s.id);assert.match(last(s).content,/назначение/);
  s=await chat('За услуги по договору 2026',s.id);assert.equal(s.pending.row.amount,123.45);assert.equal(s.pending.row.purpose,'За услуги по договору 2026');
  s=await chat('Переведи 5000000 BYN Альфе',s.id);assert.match(last(s).content,/недостаточно/);assert.equal(s.pending.kind,'paymentForm');
});
test('An attached invoice pre-fills a form, and editing its draft revokes the old code',async t=>{
  const {chat,api,server}=await setup(t);
  const requestId=randomUUID();
  const document=readFileSync(new URL('../public/demo-invoice.txt',import.meta.url));
  const response=await fetch(`http://127.0.0.1:${server.address().port}/api/chat/attachment`,{
    method:'POST',headers:{'Content-Type':'application/octet-stream',
      'X-File-Name':encodeURIComponent('Счёт DEMO-104.txt'),'X-Request-Id':requestId},body:document,
  });
  assert.equal(response.status,200);
  const form=await response.json();
  assert.equal(form.messages[0].attachment.name,'Счёт DEMO-104.txt');
  assert.equal(form.pending.kind,'paymentForm');
  const fields=form.pending.fields;
  assert.equal(fields.recipientName,'ООО ДемоФлекс');
  assert.equal(fields.recipientUnp,'999888777');
  assert.equal(fields.recipientBic,'TESTBY2X');
  assert.equal(fields.amount,'1540.00');
  assert.equal((await api('workspace')).documents.some(row=>row.status==='Черновик'),false);

  const toForm=(revision,newFields)=>api('payment/form',{sessionId:form.id,revision,fields:newFields,requestId:randomUUID()});
  const insufficient=await toForm(form.pending.id,{...fields,recipientAccount:''});
  assert.equal(insufficient.code,400);
  let draft=await toForm(form.pending.id,fields);
  assert.equal(draft.code,200);
  assert.equal(draft.pending.row.to,'BY90TEST00000000000000000000');
  assert.equal(draft.pending.row.amount,1540);
  assert.equal((await toForm(form.pending.id,fields)).code,409);

  const old=await chat('Подтверждаю',draft.id,{expected:draft.pending.id});
  assert.equal((await api('workspace')).accounts[0].balance,24950);
  draft=await toForm(draft.pending.id,{...fields,amount:'1 340,50'});
  assert.equal(draft.pending.row.amount,1340.5);
  assert.equal((await verify(api,old)).code,409);
  const challenge=await chat('Подтверждаю',draft.id,{expected:draft.pending.id});
  assert.equal(last(await verify(api,challenge)).card.kind,'receipt');
  assert.equal((await api('workspace')).accounts[0].balance,23609.5);
});

test('Invoice extraction keeps payer and recipient separate and does not guess an ambiguous or foreign total',()=>{
  const text=`Договор № DEMO-12
Плательщик: ООО ДемоПокупатель
УНП: 999111222
Исполнитель: ООО ДемоПоставщик
УНП: 999888777
Заказчик обязуется перечислить платёж после приёмки.
БИК: TESTBY2X
НДС: 20 BYN`;
  const fields={recipientName:'ООО ДемоПоставщик',recipientUnp:'999888777',
    recipientBic:'TESTBY2X',purpose:'Оплата по договору № DEMO-12'};
  assert.deepEqual(extractInvoiceFields(text+'\nСумма к оплате: 1 540,00 BYN'),{...fields,amount:'1540.00'});
  for(const total of ['Итого: 500 EUR','К оплате: -1540 BYN','К оплате: 1540 BYN\nК оплате: 1560 BYN']){
    assert.deepEqual(extractInvoiceFields(text+'\n'+total),fields);
  }
  assert.deepEqual(extractInvoiceFields('УНП плательщика: 999111222\nУНП: 999111222'),{});
});

test('Expanded demo history supports paginated lookup, per-account limits, and incomplete balances',async t=>{
  const {api}=await setup(t);
  const client='2099000001';
  const rich=await api('workspace',undefined,client);
  assert.ok(rich.documents.filter(row=>row.status==='Исполнен').length>100);
  assert.ok(new Set(rich.documents.map(row=>row.id)).size===rich.documents.length);
  const request=(text,sessionId)=>api('chat',{text,sessionId,requestId:randomUUID()},client);
  const result=await request('Оцени безопасный лимит до конца месяца с резервом 1000 BYN');
  assert.equal(last(result).card.title,'Безопасный лимит расходов');
  assert.equal(result.financialScenario.reserveMinor,100000);
  assert.equal(result.financialScenario.endDate,'2026-12-31');
  assert.ok(last(result).trace.some(step=>step.path.includes('offset=100')));
  assert.ok(last(result).card.comparison.accountComparisons.some(row=>row.maximumSpend>0));
  const updated=await request('резерв 2000 BYN',result.id);
  const prior=last(result).card.comparison.accountComparisons;
  const next=last(updated).card.comparison.accountComparisons;
  assert.equal(updated.financialScenario.reserveMinor,200000);
  assert.ok(next.every(row=>row.maximumSpend<=prior.find(old=>old.accountId===row.accountId).maximumSpend));
  const empty=await api('chat',{text:'Оцени безопасный лимит',requestId:randomUUID()},'2099000005');
  assert.match(last(empty).content,/не рассчитан/);
  assert.equal(empty.pending,null);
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
   assert.deepEqual(approved.paymentVerification,duplicate.paymentVerification);
   assert.equal(last(await verify(api,approved)).card.kind,'receipt');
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
  assert.equal(last(scenario).card.comparison.accountComparisons.length,2);
  scenario=await chat(initial.accounts[0].account.slice(-4),scenario.id);
  assert.equal(last(scenario).card.title,'Сценарий расхода');
  assert.equal(scenario.financialScenario.amountMinor,450000);
  assert.equal(last(scenario).card.comparison.accountComparisons.length,1);
  scenario=await chat('Какой безопасный лимит расходов?',scenario.id);
  assert.equal(last(scenario).card.title,'Безопасный лимит расходов');
  assert.equal(scenario.financialScenario.amountMinor,450000);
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
  s=await verify(api,await chat('Да',s.id,{expected:payment}));assert.equal(last(s).card.kind,'receipt');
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

test('Purchase context survives clarification, account selection and independent what-if edits',async t=>{
  const {chat,api}=await setup(t);
  const before=await api('workspace');
  let s=await chat('Я могу купить оборудование послезавтра?');
  assert.ok(s.financialScenario.missing.includes('amountMinor'));
  s=await chat('Неважно с какого счёта',s.id);
  assert.equal(s.financialScenario.date,'2026-12-03');
  s=await chat('12к бунов',s.id);
  const original=last(s).card.comparison;
  assert.equal(original.requestedAmount,1200000);
  assert.equal(original.currency,'BYN');
  assert.equal(original.requestedDate,'2026-12-03');
  assert.equal(original.accountComparisons.length,2);
  assert.ok(original.recommendedAccount);
  assert.ok(last(s).trace.every(step=>step.method==='GET'));
  s=await chat('А если оборудование будет стоить 15000?',s.id);
  assert.equal(last(s).card.comparison.requestedAmount,1500000);
  assert.equal(last(s).card.comparison.requestedDate,original.requestedDate);
  s=await chat('А если перенесу покупку на неделю?',s.id);
  assert.equal(last(s).card.comparison.requestedDate,'2026-12-10');
  assert.equal(last(s).card.comparison.requestedAmount,1500000);
  s=await chat('Почему именно этот счёт?',s.id);
  assert.match(last(s).content,/Источники/);
  assert.deepEqual(last(s).trace,[]);
  s=await chat('Со второго',s.id);
  assert.equal(last(s).card.comparison.accountComparisons[0].accountId,before.accounts[1].account);
  const isolated=await chat('Неважно с какого счёта');
  assert.equal(isolated.financialScenario,undefined);
  s=await chat('Найди последнюю операцию',s.id);
  assert.equal(s.financialScenario,null);
  s=await chat('Я могу купить оборудование за 12к бунов послезавтра? Не важно с какого счета',s.id);
  assert.equal(last(s).card.comparison.accountComparisons.length,2);
  s=await chat('Отмени',s.id);
  assert.equal(s.financialScenario,null);
  const after=await api('workspace');
  assert.deepEqual(after.documents,before.documents);
  assert.deepEqual(after.accounts,before.accounts);
});

test('Month-end liquidity supports a hypothetical expense, gap, spend limit and explanation',async t=>{
  const {chat}=await setup(t);
  let s=await chat('Хватит ли денег до конца месяца?');
  assert.equal(last(s).card.comparison.endDate,'2026-12-31');
  s=await chat('А если я потрачу ещё 3500 рублей?',s.id);
  assert.equal(s.financialScenario.amountMinor,350000);
  assert.equal(s.financialScenario.endDate,'2026-12-31');
  s=await chat('Когда возникнет кассовый разрыв?',s.id);
  assert.equal(last(s).card.title,'Прогноз кассового разрыва');
  s=await chat('Сколько максимум я могу потратить?',s.id);
  assert.equal(last(s).card.title,'Безопасный лимит расходов');
  s=await chat('Почему?',s.id);
  assert.match(last(s).content,/дополнительный лимит/i);
  assert.deepEqual(last(s).trace,[]);
});

test('Payment edits invalidate the displayed revision and an analytical yes cannot sign',async t=>{
  const {chat,api}=await setup(t);
  let s=await chat('Найди мой последний платёж поставщику');
  s=await chat('Повтори его',s.id);
  const old=s.pending.id;
  s=await chat('Измени сумму на 500 рублей',s.id);
  const revision=s.pending.id;
  assert.notEqual(old,revision);
  assert.equal(s.pending.row.amount,500);
  s=await chat('Да',s.id,{expected:old});
  assert.equal(s.pending.id,revision);
  s=await chat('Покажи реквизиты',s.id);
  assert.equal(last(s).card.row.amount,500);
  s=await chat('Нет, отмени',s.id);
  assert.equal(s.pending,null);
  s=await chat('Повтори платёж Альфе',s.id);
  assert.ok(s.pending);
  s=await chat('Я могу купить оборудование за 12к бунов послезавтра?',s.id);
  s=await chat('Да',s.id);
  assert.ok(s.pending);
  assert.equal((await api('workspace')).audit.some(entry=>entry.path?.endsWith('/sign')),false);
});

test('Model receives only allowlisted text and cannot turn a purchase question into a payment',async t=>{
  const {chat,api,server}=await setup(t);
  const requests=[];
  const modelStub=createServer(async (req,res)=>{
    const chunks=[];
    for await(const chunk of req)chunks.push(chunk);
    requests.push(JSON.parse(Buffer.concat(chunks).toString('utf8')));
    res.setHeader('content-type','application/json');
    res.end(JSON.stringify({choices:[{message:{content:'{"intent":"pay"}'}}]}));
  });
  await new Promise((ok,fail)=>modelStub.once('error',fail).listen(0,'127.0.0.1',ok));
  t.after(()=>new Promise(r=>modelStub.close(r)));
  const options={SALDO_ALLOW_REMOTE_MODEL:'1',DEEPSEEK_API_KEY:'synthetic-local-test',SALDO_PROVIDER:'deepseek'};
  const previous=Object.fromEntries(Object.keys(options).map(key=>[key,process.env[key]]));
  t.after(()=>Object.entries(previous).forEach(([key,value])=>{
    if(value===undefined)delete process.env[key];
    else process.env[key]=value;
  }));
  Object.assign(process.env,options);
  const fetch=globalThis.fetch;
  t.mock.method(globalThis,'fetch',(url,init)=>fetch(
    url==='https://api.deepseek.com/chat/completions'?'http://127.0.0.1:'+modelStub.address().port+'/chat/completions':url,
    init,
  ));
  const s=await chat('Могу купить оборудование за 12000 BYN послезавтра? ИвановТест contract-XZ912');
  assert.equal(last(s).card.comparison.requestedAmount,1200000);
  assert.equal(s.pending,null);
  assert.equal(requests.length,1);
  const remoteInput=JSON.parse(requests[0].messages[1].content);
  assert.doesNotMatch(remoteInput.message,/ИвановТест|contract|XZ912|12000/u);
  assert.match(remoteInput.message,/UNKNOWN/u);
  assert.equal((await api('workspace')).audit.some(entry=>entry.method==='POST'&&entry.kind==='bank.request'),false);

  const marker='PRIVATE_INVOICE_TEST_MARKER';
  const response=await fetch(`http://127.0.0.1:${server.address().port}/api/chat/attachment`,{
    method:'POST',headers:{'Content-Type':'application/octet-stream',
      'X-File-Name':`${marker}.txt`,'X-Request-Id':randomUUID()},body:`Назначение платежа: ${marker}`,
  });
  assert.equal(response.status,200);
  const attached=await response.json();
  assert.equal(attached.pending.fields.purpose,marker);
  assert.equal(requests.length,1);
  const explanation=await chat('Почему?',attached.id);
  assert.deepEqual(last(explanation).trace,[]);
  assert.equal(requests.length,1);
  assert.doesNotMatch(JSON.stringify(requests),new RegExp(marker));
});

test('Show transfers is a read: empty day, date correction, recipient refinement and a fresh list',async t=>{
  const {chat,api}=await setup(t);
  const first=await chat('покажи переводы за сегодня');
  assert.match(last(first).content,/2026-12-01.*не найдено/u);
  assert.equal(first.pending,null);
  assert.ok(last(first).trace.some(x=>x.method==='GET'&&x.path.includes('dateFrom=2026-12-01')));
  let s=await chat('а за вчера?',first.id);
  assert.match(last(s).content,/2026-11-30.*не найдено/u);
  s=await chat('а за ноябрь?',s.id);
  assert.equal(last(s).card.title,'История операций');assert.equal(last(s).card.rows.length,6);
  s=await chat('а по Альфе?',s.id);
  assert.equal(last(s).card.rows.length,2);
  assert.match(last(s).content,/2026-11-01.*2026-11-30/u);
  assert.ok(last(s).card.rows.every(([label])=>label.includes('ООО Альфа')));
  s=await chat('Покажи все платежи за ноябрь',s.id);
  assert.equal(last(s).card.rows.length,6);
  const w=await api('workspace');
  assert.equal(w.documents.length,6);
  assert.ok(w.audit.filter(x=>x.kind==='bank.request').every(x=>x.method==='GET'));
});

test('Read commands switch away from payment intake; a genuine transfer still opens intake',async t=>{
  const {chat}=await setup(t);
  let s=await chat('Переведи 50 BYN Альфе');
  assert.equal(last(s).card.kind,'paymentForm');
  s=await chat('Покажи список переводов за ноябрь',s.id);
  assert.equal(last(s).card.title,'История операций');assert.equal(last(s).card.rows.length,6);
  s=await chat('Найди последний перевод Альфе',s.id);
  assert.equal(last(s).card.kind,'found');assert.equal(last(s).card.row.id,20095193);
  s=await chat('Сделай перевод',s.id);
  assert.equal(last(s).card.kind,'paymentForm');
});

test('History refinements are scoped to the chat and an erroneous model pay intent cannot open a transfer form',async t=>{
  const {chat,api,server}=await setup(t);
  const nativeFetch=globalThis.fetch;
  const config={SALDO_PROVIDER:'deepseek',SALDO_ALLOW_REMOTE_MODEL:'1',DEEPSEEK_API_KEY:'fake-for-test'};
  for(const [key,value] of Object.entries(config)){
    const old=process.env[key];process.env[key]=value;
    t.after(()=>{if(old===undefined)delete process.env[key];else process.env[key]=old;});
  }
  t.mock.method(globalThis,'fetch',(url,options)=>{
    if(url.startsWith('http://127.0.0.1:'+server.address().port+'/'))return nativeFetch(url,options);
    return Response.json({choices:[{message:{content:'{"intent":"pay"}'}}]});
  });
  let s=await chat('Можешь показать переводы за ноябрь по счёту 0010?');
  assert.equal(last(s).card.rows.length,3);assert.equal(s.pending,null);
  s=await chat('только Альфе',s.id);assert.equal(last(s).card.rows.length,1);
  assert.match(last(s).card.rows[0][0],/2026-11-11.*Альфа/u);
  s=await chat('а по счёту 0020?',s.id);assert.equal(last(s).card.rows.length,1);
  assert.match(last(s).card.rows[0][0],/2026-11-12.*Альфа/u);
  assert.equal(last(await chat('История переводов за ноябрь')).card.rows.length,6);
  assert.equal((await api('workspace')).documents.length,6);
});

test('Daily spending through month end uses every calendar day plus known unpaid bills',async t=>{
  const {chat,api}=await setup(t);
  const text='если я буду ежедневно тратить по 2000 рублей и платить обязательные платежи, хватит ли у меня денег до конца месяца';
  const base=await chat(text);
  let reply=last(base);
  assert.equal(reply.card.title,'Прогноз ежедневных расходов');
  assert.equal(reply.card.daily.length,31);
  assert.deepEqual(reply.card.daily[0],{date:'2026-12-01',balance:42780});
  assert.equal(reply.card.daily.at(-1).balance,-17220);
  assert.equal(reply.card.daily.find(p=>p.balance<0).date,'2026-12-23');
  assert.match(reply.content,/23 декабря/);
  assert.match(reply.reason,/Реестр обязательств не подключён/);
  assert.equal(base.pending,null);
  await api('views',{action:'import',source:'onec'});
  let s=await chat(text);
  reply=last(s);
  assert.equal(reply.card.daily.at(-1).balance,-21870);
  assert.match(reply.reason,/4\D650,00/);
  assert.match(reply.reason,/1С/);
  const why=await chat('Почему?',s.id);assert.match(last(why).content,/31 ×/);
  s=await chat('А если по 1000 рублей?',why.id);
  assert.equal(last(s).card.daily.at(-1).balance,9130);
  assert.equal((await api('workspace')).documents.length,6);
});

test('Daily expense validates missing amounts and handles a shorter period and selected account',async t=>{
  const {chat}=await setup(t);
  let s=await chat('Хочу тратить каждый день до конца месяца');
  assert.match(last(s).content,/сколько.*в день/iu);
  s=await chat('2000 рублей',s.id);assert.equal(last(s).card.daily.length,31);
  s=await chat('С завтрашнего дня ежедневно тратить по 100 рублей на 3 дня по счёту 0010');
  // Explicit three-day duration is inclusive; the selected account funds every debit.
  assert.deepEqual(last(s).card.daily[0],{date:'2026-12-01',balance:24950});
  assert.deepEqual(last(s).card.daily.at(-1),{date:'2026-12-04',balance:24650});
});

test('A standalone reply supplies the requested forecast end without moving the planned purchase',async t=>{
  const {chat}=await setup(t);
  let s=await chat('Могу ли купить оборудование за 2000 рублей 15 декабря?');
  assert.equal(s.financialScenario.date,'2026-12-15');
  s=await chat('А если до 10 декабря?',s.id);
  assert.equal(s.financialScenario.missing[0],'endDate');
  for(const invalid of ['17.11.2026','31.02.2027','14.03.2029']){
    s=await chat(invalid,s.id);
    assert.equal(s.financialScenario.missing[0],'endDate',invalid);
    assert.equal(s.financialScenario.date,'2026-12-15',invalid);
  }
  s=await chat('14.03.2027',s.id);
  assert.equal(s.financialScenario.endDate,'2027-03-14');
  assert.equal(s.financialScenario.date,'2026-12-15');
  assert.equal(s.financialScenario.amountMinor,200000);
  assert.ok(last(s).card);
});

test('Repeat from an accepted payment card copies its exact document into a new unsigned draft',async t=>{
  const {chat,api}=await setup(t);
  let s=await chat('Переведи 1 BYN Альфе назначение: тест');
  const id=s.pending.id;
  s=await chat('Да',s.id,{expected:id});s=await verify(api,s);
  const original=last(s).card.row;
  assert.equal(original.status,'Принят банком');
  const before=await api('workspace');
  s=await chat('Найди платёж № '+id);assert.deepEqual(last(s).card.row,original);
  s=await chat('Повтори последний платёж ООО Альфа № '+id,s.id);
  assert.equal(s.pending?.kind,'payment',last(s).content);
  assert.notEqual(s.pending.id,id);
  for(const key of ['name','from','to','bic','unp','purpose','amount'])assert.equal(s.pending.row[key],original[key],key);
  assert.equal(s.pending.row.status,'Черновик');assert.equal(s.paymentVerification,undefined);
  const w=await api('workspace');assert.deepEqual(w.accounts,before.accounts);
  assert.equal(w.audit.filter(x=>x.path?.endsWith('/sign')).length,1);
});

test('Daily forecast remembers which date it asked for, and accepts a Russian calendar reply',async t=>{
  const {chat}=await setup(t);
  let s=await chat('Ежедневно тратить по 2000 рублей до 17.11.2026');
  assert.equal(s.financialScenario.missing[0],'endDate');
  s=await chat('17 декабря 2026',s.id);
  assert.equal(s.financialScenario.intent,'dailyExpense');
  assert.equal(s.financialScenario.date,'2026-12-01');
  assert.equal(s.financialScenario.endDate,'2026-12-17');
  assert.equal(last(s).card.daily.length,17);
});

test('Latest repeat skips cancelled and draft records; explicit IDs never fall back to another payment',async t=>{
  const {chat,api}=await setup(t);
  let s=await chat('Переведи 1 BYN Альфе назначение: тест');
  const accepted=s.pending.id;
  s=await verify(api,await chat('Да',s.id,{expected:accepted}));
  s=await chat('Повтори платёж № '+accepted,s.id);
  assert.equal(s.pending.row.amount,1);
  const cancelled=s.pending.id;
  s=await chat('Нет',s.id);
  const found=await chat('Найди платёж № '+cancelled);
  assert.equal(last(found).card.canRepeat,false);
  const refused=await chat('Повтори платёж № '+cancelled,found.id);
  assert.equal(refused.pending,null);assert.match(last(refused).content,/Отменён/);
  const latest=await chat('Повтори последний платёж Альфе');
  assert.equal(latest.pending.row.amount,1);assert.match(last(latest).reason,new RegExp('№ '+accepted));
  const unknown=await chat('Повтори платёж № 99999999');assert.equal(unknown.pending,null);
  assert.equal((await api('workspace')).audit.filter(x=>x.path?.endsWith('/sign')).length,1);
});

test('Past spending reads executed documents; missing-data questions explain the same total locally',async t=>{
  const {chat,api}=await setup(t);
  let s=await chat('сколько я потратил');
  assert.equal(last(s).card.title,'Фактические расходы');
  assert.match(last(s).content,/18\D391,30 BYN/);
  assert.match(last(s).content,/доступн.*истори/iu);
  assert.ok(last(s).trace.every(step=>!step.path.endsWith('/balance')));
  const before=(await api('workspace')).audit.length;
  for(const prompt of ['каких данных не хватает','почему ты так решил?']){
    s=await chat(prompt,s.id);assert.deepEqual(last(s).trace,[]);
    assert.match(last(s).content,/исполненн/iu);
  }
  assert.equal((await api('workspace')).audit.length,before);
  s=await chat('а за вчера?',s.id);assert.match(last(s).content,/2026-11-30/);
});

test('Explain the actual missing limit inputs even when balances were available',async t=>{
  const {chat,api}=await setup(t);
  let s=await chat('Сколько я могу потратить?');
  assert.equal(last(s).card.title,'Безопасный лимит расходов');
  const before=(await api('workspace')).audit.length;
  s=await chat('каких данных не хватает',s.id);
  assert.match(last(s).content,/истори.*14|14.*истори/iu);assert.match(last(s).content,/обязательств/iu);
  assert.match(last(s).content,/остатк.*известн|остатк.*получен/iu);
  assert.deepEqual(last(s).trace,[]);assert.equal((await api('workspace')).audit.length,before);
});

test('The latest empty lookup, incomplete request and bank outage get different explanations without a reread',async t=>{
  const {chat,api}=await setup(t);
  let s=await chat('Баланс');
  for(const [text,pattern] of [['Найди платёж Бета за декабрь',/0 совпадений/iu],['Переведи денег',/сумм.*получател/iu]]){
    s=await chat(text,s.id);const before=(await api('workspace')).audit.length;
    s=await chat('Каких именно данных не хватает?',s.id);assert.match(last(s).content,pattern);assert.deepEqual(last(s).trace,[]);
    assert.equal((await api('workspace')).audit.length,before);
  }
  await api('demo/failure',{enabled:true});
  s=await chat('Баланс');
  s=await chat('Почему?',s.id);assert.match(last(s).content,/500/);assert.deepEqual(last(s).trace,[]);
});

test('A missing-input follow-up never invokes the remote planner, including in an older saved limit conversation',async t=>{
  const {chat,api}=await setup(t);
  const old=await chat('Оцени безопасный лимит до конца месяца');
  const before=(await api('workspace')).audit.length;
  const call=globalThis.fetch;
  let external=0;
  for(const [key,value] of Object.entries({SALDO_ALLOW_REMOTE_MODEL:'1',SALDO_PROVIDER:'deepseek',DEEPSEEK_API_KEY:'synthetic-test'})){
    const prior=process.env[key];process.env[key]=value;t.after(()=>{if(prior===undefined)delete process.env[key];else process.env[key]=prior;});
  }
  t.mock.method(globalThis,'fetch',(url,options)=>{
    if(String(url).startsWith('http://127.0.0.1:'))return call(url,options);
    external++;throw Error('Unexpected external request');
  });
  const result=await chat('Каких данных не хватает для расчёта?',old.id);
  assert.match(last(result).content,/14 дней/);assert.deepEqual(last(result).trace,[]);
  assert.equal((await api('workspace')).audit.length,before);
  assert.equal(external,0);
});

test('A source presentation can be removed from the list and restored without dropping its records',async t=>{
  const {api}=await setup(t);
  const v=await api('views',{action:'import',source:'onec'});
  const visibility=visible=>api('views',{action:'sourceVisibility',id:v.id,visible});
  assert.equal((await visibility(false)).visible,false);
  const saved=(await api('workspace')).views.find(x=>x.id===v.id);
  assert.equal(saved.hiddenFromViews,true);assert.deepEqual(saved.rows,v.rows);
  assert.equal((await visibility(true)).visible,true);
  assert.equal((await api('workspace')).views.find(x=>x.id===v.id).hiddenFromViews,false);
});

test('Unknown commands never default to financial reads, including after a balance response',async t=>{
  const {chat,api,server}=await setup(t);
  const vars={SALDO_ALLOW_REMOTE_MODEL:'1',SALDO_PROVIDER:'deepseek',DEEPSEEK_API_KEY:'synthetic'};
  for(const [k,v] of Object.entries(vars)){
    const old=process.env[k];process.env[k]=v;t.after(()=>{if(old===undefined)delete process.env[k];else process.env[k]=old;});
  }
  const real=globalThis.fetch;let modelCalls=0;
  t.mock.method(globalThis,'fetch',(url,opts)=>{
    if(!String(url).startsWith('https://api.deepseek.com'))return real(url,opts);
    modelCalls++;
    // Reproduce the provider response seen on v2 regardless of what the user asked.
    return Promise.resolve(Response.json({choices:[{message:{tool_calls:[{type:'function',function:{name:'balances',arguments:'{}'}}]}}]}));
  });
  const unrelated=['фывапролдж','Покрась луну в горошек','покажи что-нибудь','какая погода завтра?','найди кота','прогноз погоды на неделю','объясни цвет неба','нарисуй балансир','/abracadabra'];
  let session;
  for(const established of [false,true]){
    if(established){
      session=await chat('Сколько денег на счёте?');
      assert.match(last(session).content,/BYN/u);assert.ok(last(session).trace.some(x=>x.path.endsWith('/balance')));
    }
    const before=(await api('workspace')).audit.length,previousCalls=modelCalls;
    for(const text of unrelated){
      const response=last(await chat(text,session?.id));
      assert.match(response.content,/Не понял запрос/);assert.doesNotMatch(response.content,/BYN|доступн.*сумм/iu);
      assert.equal(response.card,undefined);assert.equal(response.toolEvidence,undefined);assert.deepEqual(response.trace,[]);
    }
    assert.equal(modelCalls,previousCalls);assert.equal((await api('workspace')).audit.length,before);
  }
  const pending=await chat('Повтори платёж Альфе');
  const next=await chat('фывапролдж',pending.id);
  assert.equal(next.pending.id,pending.pending.id);assert.deepEqual(last(next).trace,[]);
});

test('Explain how the last payment was found from its saved bank response, without repeating the search',async t=>{
  const {chat,api}=await setup(t);
  let s=await chat('Повтори платёж Альфе');
  const id=s.pending.id;
  await chat('Нет',s.id);
  s=await chat('покажи последний платёж');
  const found=last(s).card.row;
  assert.equal(found.id,id);assert.equal(found.status,'Отменён');
  const audit=(await api('workspace')).audit.length;
  for(const prompt of ['как ты узнал какой последний платёж','Откуда ты взял эти данные?','Почему именно этот платёж последний?']){
    s=await chat(prompt,s.id);const reply=last(s);
    assert.equal(reply.card,undefined);assert.deepEqual(reply.trace,[]);
    assert.match(reply.content,/API демо-банка.*справочник контрагентов.*историю платёжных документов/u);
    assert.match(reply.content,/по дате.*большим ID/u);assert.match(reply.content,/Отменён/u);
    assert.ok(reply.content.includes(String(id)));assert.ok(reply.content.includes(found.name));
  }
  assert.equal((await api('workspace')).audit.length,audit);
  s=await chat('Покажи последний платёж Беты',s.id);
  assert.equal(last(s).card.kind,'found');assert.ok(last(s).trace.length);
});

test('A source question about an exact document explains the ID filter instead of calling it the latest',async t=>{
  const {chat}=await setup(t);
  let s=await chat('Найди платёж № 20095192');
  assert.equal(last(s).card.row.id,20095192);
  s=await chat('Как ты его нашёл?',s.id);
  const reply=last(s);
  assert.match(reply.content,/по номеру документа/iu);
  assert.doesNotMatch(reply.content,/Первым в ответе/iu);
  assert.deepEqual(reply.trace,[]);assert.equal(reply.card,undefined);
});
