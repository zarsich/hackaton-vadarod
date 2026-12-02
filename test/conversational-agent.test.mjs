import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { makeServer } from '../support/http-fixture.mjs';
import { asOf } from '../bank.mjs';
import { parseDateRange } from '../src/chat-dates.mjs';
import { validatePlan } from '../src/plan.mjs';
import { readTools, runReadPlan } from '../src/conversation-tools.mjs';
import { describeAnalysisContent } from '../src/conversation.mjs';
import { consultModel } from '../src/chat-model.mjs';

async function listen(t,server){
  server.listen(0,'127.0.0.1');
  await once(server,'listening');
  t.after(()=>new Promise(resolve=>server.close(resolve)));
  return 'http://127.0.0.1:'+server.address().port;
}

function configure(t,options={}){
  const config={SALDO_PROVIDER:'openai-compatible',SALDO_LOCAL_MODEL_TEST:'1',SALDO_ALLOW_REMOTE_MODEL:'0',
    SALDO_SYNTHETIC_AGENT:'0',...options};
  const previous=Object.fromEntries(Object.keys(config).map(key=>[key,process.env[key]]));
  Object.assign(process.env,config);
  t.after(()=>Object.entries(previous).forEach(([key,value])=>{
    if(value===undefined)delete process.env[key];
    else process.env[key]=value;
  }));
}

async function setup(t,options={}){
  configure(t,options);
  const url=await listen(t,makeServer(':memory:'));
  const api=async(path,body,headers={},expected=200)=>{
    const response=await fetch(url+'/api/'+path,body?{
      method:'POST',headers:{'Content-Type':'application/json',...headers},body:JSON.stringify(body),
    }:{headers});
    assert.equal(response.status,expected);
    return response.json();
  };
  let session;
  const chat=async(text,extra={})=>{
    session=await api('chat',{text,sessionId:session?.id,requestId:randomUUID(),...extra});
    return {...session.messages.at(-1),session};
  };
  return {api,chat};
}

test('Purchase refinements, alternate account, saved evidence and a like-for-like forecast',async t=>{
  const {chat}=await setup(t);
  let m=await chat('Могу ли я купить оборудование за 7,5к бунов послезавтра?');
  assert.equal(m.card.comparison.requestedDate,'2026-12-03');
  assert.equal(m.card.comparison.requestedAmount,750000);
  m=await chat('А если оно будет стоить 9 тысяч?');
  assert.equal(m.card.comparison.requestedAmount,900000);
  m=await chat('Перенеси это ещё на неделю');
  assert.equal(m.card.comparison.requestedDate,'2026-12-10');
  m=await chat('Почему именно этот счёт?');
  assert.deepEqual(m.trace,[]);
  m=await chat('А если воспользуюсь другим счётом?');
  assert.match(m.content,/••0002.*не хватало 1\D000,00/u);
  assert.deepEqual(m.trace,[]);
  assert.equal(m.session.financialScenario.amountMinor,900000);
  assert.equal(m.session.financialScenario.date,'2026-12-10');
  assert.equal(m.session.financialScenario.currency,'BYN');
  m=await chat('Сколько денег у меня останется до конца месяца?');
  assert.equal(m.card.projection.variant,'active');
  assert.equal(m.card.projection.baseline-m.card.projection.active,900000);
  m=await chat('А без покупки?');
  assert.equal(m.card.projection.variant,'baseline');
  assert.match(m.content,/без покупки/u);
  assert.match((await chat('На чём основан прогноз?')).content,/без дополнительной покупки/u);
  m=await chat('Сравни оба варианта');
  assert.equal(m.card.projection.variant,'both');
  assert.equal(m.card.projection.baseline-m.card.projection.active,900000);
  m=await chat('Откуда эти цифры?');
  assert.deepEqual(m.trace,[]);
  assert.match(m.content,/дневной.*Бизнес-дата.*сценарный расход/u);
  assert.doesNotMatch(m.content,/1С|Bitrix/u);
  m=await chat('Верни первоначальный вариант');
  assert.equal(m.card.comparison.requestedAmount,750000);
  assert.equal(m.card.comparison.requestedDate,'2026-12-03');
  assert.match((await chat('А если дороже?')).content,/На сколько/u);
});

test('Overview, expense period follow-up, capabilities and business-source questions',async t=>{
  const {chat}=await setup(t);
  let m=await chat('Что происходит с моими финансами?');
  assert.deepEqual(m.toolEvidence.steps.map(x=>x.tool),['balances','obligations','cashflow_risk']);
  m=await chat('Какие расходы были самыми крупными?');
  assert.equal(m.toolEvidence.type,'expenses');
  m=await chat('А за предыдущий месяц?');
  assert.match(m.toolEvidence.text,/2026-11-01 — 2026-11-30/u);
  assert.match((await chat('Есть ли у меня финансовые риски?')).content,/данным|рисков/u);
  assert.match((await chat('Почему?')).content,/источник|остатк|исполненн/u);
  assert.match((await chat('Какую информацию мне необходимо добавить для более точного прогноза?')).content,/статус оплаты/u);
  assert.match((await chat('Что ты вообще умеешь делать?')).content,/реестрами/u);
  assert.match((await chat('Как мне начать?')).content,/Начните/u);
  m=await chat('Какие источники у меня подключены?');
  assert.deepEqual(m.toolEvidence.steps.map(x=>x.tool),['sources']);
  assert.match((await chat('Как подключить мои закупки к прогнозу?')).content,/сопоставление/u);
});

test('Registry negotiation uses the current table and stops at confirmation',async t=>{
  const {api,chat}=await setup(t);
  const view=await api('views',{action:'create',title:'Закупки',columns:['Товар','Сумма','Дата оплаты','Валюта','Статус оплаты']});
  await api('views',{action:'row',id:view.id,cells:['Стенд','100','2026-12-07','BYN','К оплате']});
  await api('views',{action:'row',id:view.id,cells:['Экран','400','2026-12-07','BYN','Оплачен']});
  await chat('Покажи мои закупки');
  assert.equal((await chat('Оставь только неоплаченные')).card.rows.length,1);
  assert.equal((await chat('Какая их общая сумма?')).card.metrics[1][1],'100,00');
  const preview=await chat('Учти эти обязательства в финансовом прогнозе');
  assert.equal(preview.session.pending.kind,'financialRegistry');
  await chat('Да',{expected:preview.session.pending.id});
  const pending=(await chat('Хватит ли мне денег на покупку оборудования?')).session.financialScenario;
  assert.deepEqual(pending.missing,['amountMinor']);
  await chat('Вернись к таблице');
  assert.equal((await chat('Покажи все записи')).card.rows.length,2);
});

test('Read-only plan shares bank reads, tolerates failures, and refuses arbitrary tools and arguments',async t=>{
  const {api,chat}=await setup(t);
  const prompt='Проанализируй мои остатки, расходы прошлого месяца и предстоящие обязательства. Скажи, какие риски есть у бизнеса до конца месяца';
  const first=await chat(prompt);
  assert.deepEqual(first.toolEvidence.steps.map(x=>x.tool),['balances','expenses','obligations','cashflow_risk']);
  const paths=first.trace.map(row=>row.path);
  assert.equal(paths.length,new Set(paths).size);
  assert.ok(paths.some(path=>path.includes('/documents?')));
  assert.match(first.content,/Минимальный дневной/u);
  assert.deepEqual((await chat('Какие данные ты использовал?')).trace,[]);
  await api('demo/failure',{enabled:true});
  const degraded=await chat(prompt);
  assert.ok(degraded.toolEvidence.steps.some(row=>row.error==='SOURCE_UNAVAILABLE'));
  assert.match(degraded.content,/недоступна/u);
  const tool=(name,args={})=>({tool:name,args});
  assert.equal(validatePlan([tool('pay')],readTools),null);
  assert.equal(validatePlan([tool('balances',{accountId:'other'})],readTools),null);
  assert.equal(validatePlan([tool('balances'),tool('balances')],readTools),null);
  assert.equal(validatePlan([...readTools.keys()].slice(0,5).map(name=>tool(name)),readTools),null);
  assert.ok(validatePlan([tool('expenses',{period:'previous-month'})],readTools));
});

test('An outdated account comparison is refreshed before suggesting an alternative',async t=>{
  const {chat,api}=await setup(t);
  await chat('Могу купить стенд за 9 000 BYN завтра?');
  await api('views',{action:'create',title:'Новый реестр',columns:['Запись']});
  const next=await chat('Используй другой');
  assert.ok(next.trace.some(step=>step.path.endsWith('/balance')));
  assert.match(next.content,/••0002/u);
});

test('Plan timeout stops before the next tool',t=>{
  let now=0;
  t.mock.method(performance,'now',()=>now);
  const steps=runReadPlan([{tool:'balances',args:{}},{tool:'sources',args:{}}],
    {ctx:{state:{views:[]}},text:'',root:'/api/v1/clients/test',get:()=>{
      now=1600;
      return {id:'test',accounts:[]};
    }});
  assert.equal(steps[0].tool,'balances');
  assert.deepEqual(steps[1],{tool:'sources',error:'TIME_BUDGET',partial:true});
});

test('Synthetic agent sends only masked request and status enums, validates style and fails closed outside isolation',async t=>{
  const captured=[];
  let bogus=false;
  const stub=await listen(t,createServer(async(req,res)=>{
    const text=await Array.fromAsync(req);
    const payload=JSON.parse(Buffer.concat(text).toString('utf8'));
    const message=JSON.parse(payload.messages[1].content);
    captured.push(message);
    const output=Array.isArray(message)?{style:'next',order:['cashflow_risk','balances']}:
      {intent:'unknown',plan:[{tool:bogus?'sign_payment':'balances',args:{}},{tool:'cashflow_risk',args:{}}]};
    res.setHeader('content-type','application/json');
    res.end(JSON.stringify({choices:[{message:{content:JSON.stringify(output)}}]}));
  }));
  const {api,chat}=await setup(t,{SALDO_SYNTHETIC_AGENT:'1',SALDO_ALLOW_REMOTE_MODEL:'1',
    SALDO_OPENAI_BASE_URL:stub+'/v1',SALDO_OPENAI_API_KEY:'synthetic-key',SALDO_MODEL:'synthetic-model'});
  const answer=await chat('Сделай обзор: СекретноеИмя BY12PRIVATE903834 12345,67');
  assert.equal(captured.length,2);
  assert.doesNotMatch(JSON.stringify(captured),/СекретноеИмя|BY12PRIVATE903834|12345|TEST0001|12500/u);
  assert.deepEqual(captured[1].map(({tool})=>tool),['balances','cashflow_risk']);
  assert.match(answer.content,/^К .*Можно уточнить источники/u);
  assert.equal((await api('workspace',null,{'X-Client-Id':'2000000020'})).client.id,9900000001);
  await api('sources/preview',{mode:'api',source:'bitrix'},{},403);
  bogus=true;
  assert.equal((await chat('И ещё проверка')).toolEvidence,undefined);
  process.env.SALDO_LOCAL_MODEL_TEST='0';
  assert.throws(()=>makeServer(':memory:'),/isolated/u);
});

test('DeepSeek native tool envelope is decoded through the same bounded allowlist',async t=>{
  configure(t,{SALDO_PROVIDER:'deepseek',DEEPSEEK_API_KEY:'synthetic-test',SALDO_ALLOW_REMOTE_MODEL:'1'});
  const tool=(name,args='{}')=>({type:'function',function:{name,arguments:args}});
  let native=[tool('balances'),tool('obligations')];
  t.mock.method(globalThis,'fetch',async(_url,init)=>{
    const body=JSON.parse(init.body);
    assert.ok(body.tools.every(item=>readTools.has(item.function.name)));
    return Response.json({choices:[{message:{tool_calls:native}}]});
  });
  assert.deepEqual((await consultModel({message:'остатки и обязательства'},{})).plan,
    [{tool:'balances',args:{}},{tool:'obligations',args:{}}]);
  for(const plan of [[tool('sign_payment')],[tool('balances','{"accountId":"other"}')],[tool('balances','?')]]){
    native=plan;
    assert.equal((await consultModel({message:'остатки'},{})).outcome,'invalid');
  }
});

test('Analytical answers never confirm a payment, draft revisions and company isolation stay in effect',async t=>{
  const {chat,api}=await setup(t,{SALDO_PROVIDER:'deepseek'});
  const first=(await chat('Переведи 125 BYN Альфе за услуги')).session.pending;
  assert.equal(first.kind,'payment');
  await chat('Оцени остатки и риски до конца месяца, да',{expected:first.id});
  assert.equal((await api('workspace')).audit.filter(entry=>entry.path?.endsWith('/sign')).length,0);
  const revision=(await chat('Измени сумму на 500 рублей')).session;
  assert.equal(revision.pending.row.amount,500);
  assert.notEqual(revision.pending.id,first.id);
  await chat('Да',{expected:first.id});
  assert.equal((await api('workspace')).audit.filter(entry=>entry.path?.endsWith('/sign')).length,0);
  await api('chat',{text:'Покажи остаток',sessionId:revision.id,requestId:randomUUID()},{'X-Client-Id':'2000000030'},404);
  await chat('Отмена',{expected:revision.pending.id});
  assert.equal((await chat('Да',{expected:revision.pending.id})).session.pending,null);
  assert.equal((await api('workspace')).audit.filter(entry=>entry.path?.endsWith('/sign')).length,0);
});

test('The fixed bank date stays visible across Minsk midnight and ISO periods cross month and year',()=>{
  const minsk=new Intl.DateTimeFormat('sv-SE',{timeZone:'Europe/Minsk',year:'numeric',month:'2-digit',day:'2-digit'});
  assert.equal(minsk.format(new Date('2026-12-01T21:01:00Z')),'2026-12-02');
  assert.equal(parseDateRange('послезавтра',asOf).dateTo,'2026-12-03');
  assert.equal(parseDateRange('послезавтра','2026-01-30').dateTo,'2026-02-01');
  assert.equal(parseDateRange('послезавтра','2026-12-30').dateTo,'2027-01-01');
  assert.deepEqual(parseDateRange('за предыдущий месяц','2027-01-01'),{dateFrom:'2026-12-01',dateTo:'2026-12-31'});
  assert.match(describeAnalysisContent('analyze_expenses',{currency:'BYN',current:{count:2,total:3750},
    byCounterparty:[{counterparty:'Демо',amount:2500}],delta:null}),/37,50.*Демо.*25,00.*недостаточно/u);
});
