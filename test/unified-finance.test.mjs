import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {makeServer} from '../support/http-fixture.mjs';
import {collectFinancialSources,registryPreview} from '../src/business-financial-sources.mjs';
import {confirmBusiness} from '../src/business-agent.mjs';
import {analyzeFinancialTurn} from '../src/chat-finance.mjs';
import {resolveFinancialLinks} from '../src/financial-event-links.mjs';
import {normalizeFinancialData,forecastCashflow,detectCashGaps} from '../src/analytics/index.mjs';

test('Explicit event links reconcile, matching data without links stays separate',()=>{
  const base={date:'2026-12-10',amount:120000,currency:'BYN',direction:'out',counterparty:'Тест',status:'scheduled'};
  const a={...base,id:'a',sourceType:'registry',externalId:'invoice',externalNamespace:'erp'};
  const b={...base,id:'b',sourceType:'erp',externalId:'invoice',externalNamespace:'erp',status:'paid'};
  const c={...base,id:'c',sourceType:'calendar'};
  const d={...base,id:'d',sourceType:'calendar'};
  const usd={...a,id:'e',currency:'USD'};
  const result=resolveFinancialLinks([a,b,c,d,usd]);
  assert.deepEqual(result.events.map(x=>x.id),['b','c','d','e']);
  assert.ok(result.warnings.some(w=>w.code==='UNLINKED_PROBABLE_DUPLICATE'));
});

test('Transitive links honor settlement while mismatched amounts and accounts require reconciliation',()=>{
  const record={currency:'BYN',direction:'out',date:'2026-12-10',amount:15700};
  const manual={...record,id:'manual',status:'scheduled',sourceType:'registry',externalId:'x',externalNamespace:'erp'};
  const erp={...manual,id:'erp',sourceType:'erp',linkId:'bank:133'};
  const bank={...record,id:'bank',status:'reserved',sourceType:'bank',linkId:'bank:133',accountId:'checking'};
  assert.deepEqual(resolveFinancialLinks([bank,manual,erp]).events.map(e=>e.id),['bank']);
  const conflicting=resolveFinancialLinks([manual,erp,{...bank,amount:15000}]);
  assert.ok(conflicting.events.some(row=>row.status==='scheduled'));
  assert.ok(conflicting.warnings.some(row=>row.code==='LINKED_VALUE_MISMATCH'));
  const accounts=resolveFinancialLinks([{...erp,accountId:'different'},bank]);
  assert.equal(accounts.events.length,2);
  assert.ok(accounts.warnings.some(row=>row.code==='LINKED_ACCOUNT_MISMATCH'));
});

test('Registry confirmation binds mapping to revision and forecast includes only confirmed receipts',()=>{
  const columns=['Сумма','Валюта','Дата оплаты','Статус','Направление'];
  const view={id:'register',source:'custom',columns,revision:0,rows:[
    {id:'confirmed',cells:['350','BYN','2026-12-05','Подтверждено','Поступление']},
    {id:'potential',cells:['100','BYN','2026-12-05','К оплате','Поступление']},
    {id:'overdue',cells:['200','BYN','2026-11-30','Подтверждено','Поступление']},
  ]};
  const profile={accounts:[]};
  assert.throws(()=>registryPreview(view,profile),/paymentStatus/u);
  const preview=registryPreview(view,profile,{paymentStatus:'Статус'});
  assert.equal(preview.eligible,1);
  const state={views:[view],audit:[]};
  const proposal={kind:'financialRegistry',id:'proposal',viewId:view.id,...preview};
  confirmBusiness(state,{pending:proposal},'test',proposal);
  assert.throws(()=>confirmBusiness(state,{pending:proposal},'other',proposal),{status:409});
  const result=collectFinancialSources(state,profile);
  assert.deepEqual(result.events.map(row=>[row.direction,row.amount]),[['in',35000]]);
  assert.deepEqual(result.excluded.map(row=>row.reason),['unconfirmed-status','overdue-receipt']);
});

test('A missing bank account suppresses the aggregate forecast and registry data stays outside spending limits',()=>{
  const state={views:[{id:'erp',title:'ERP',source:'onec',
    columns:['Документ','Контрагент','Сумма, BYN','Срок','Статус'],
    rows:[{id:'x',cells:['TEST-X','Тест','800','2026-12-07','К оплате']}]}]};
  const get=path=>{
    if(path==='/client')return {id:123,accounts:['A','B']};
    if(path.includes('/A/balance'))return {accountNumber:'A',clientId:123,currency:{alphaCode:'BYN'},
      balance:'900.00',availableBalance:'900.00',bookBalance:'900.00'};
    if(path.includes('/documents?'))return {documents:[],total:0};
    throw Object.assign(new Error('Missing account'),{status:404});
  };
  const scenario={currency:'BYN',date:'2026-12-01',endDate:'2026-12-31',query:'compare'};
  const partial=analyzeFinancialTurn(get,'/client',scenario,state);
  assert.equal(partial.aggregate,undefined);
  assert.equal(partial.workspaceSources.accountsWithoutAllocation,1);
  assert.deepEqual(partial.unavailableAccounts,['B']);
  const limit={...scenario,query:'maximum'};
  assert.deepEqual(analyzeFinancialTurn(get,'/client',limit,state),analyzeFinancialTurn(get,'/client',limit));
});

test('Confirmed streams include 1C unpaid amounts and reject missing dates or currencies',()=>{
  const columns=['Сумма','Валюта','Дата оплаты','Статус','Счёт'];
  const state={
    views:[{id:'p',title:'Закупки',source:'custom',columns,rows:[
      {id:'a',cells:['100','BYN','','К оплате','']},{id:'b',cells:['100','','2026-12-07','К оплате','']},
      {id:'c',cells:['100','USD','2026-12-07','К оплате','']},{id:'d',cells:['100','BYN','2026-12-07','Оплачен','']},
    ]},{id:'erp',title:'1С',source:'onec',columns:['Документ','Контрагент','Сумма, BYN','Срок','Статус'],rows:[
      {id:'e',cells:['1','Тест','800','2026-12-07','К оплате']},
      {id:'f',cells:['2','Тест','800','2026-12-07','Оплачен']},
    ]}],
    financialRegistries:{p:{amount:'Сумма',currency:'Валюта',dueDate:'Дата оплаты',paymentStatus:'Статус',accountId:'Счёт'}},
  };
  const result=collectFinancialSources(state,{accounts:[]});
  assert.deepEqual(result.events.map(e=>[e.currency,e.amount,e.accountId]),[['USD',10000,null],['BYN',80000,null]]);
  assert.deepEqual(result.excluded.map(row=>row.reason),['missing-date','missing-currency']);
});

test('Aggregate cash gap includes unassigned obligations without moving them to accounts',()=>{
  const data=normalizeFinancialData({clientId:'demo',asOf:'2026-12-01',
    accounts:[{id:'a',clientId:'demo',currency:'BYN',balance:10000}],
    obligations:[{id:'bill',clientId:'demo',accountId:null,currency:'BYN',direction:'out',date:'2026-12-06',amount:20000,status:'scheduled'}]});
  const overall=forecastCashflow(data,{includeUnassigned:true,currency:'BYN',endDate:'2026-12-10'});
  assert.equal(detectCashGaps(overall).firstNegativeDate,'2026-12-06');
  assert.equal(overall.finalBalance,-10000);
  assert.equal(forecastCashflow(data,{includeUnassigned:true,accountId:'a',endDate:'2026-12-10'}).finalBalance,10000);
});

test('Demo dialogue connects a registry by explicit confirmation and computes What-if',async t=>{
  process.env.SALDO_ALLOW_REMOTE_MODEL='0';
  const server=makeServer(':memory:');
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
  t.after(()=>new Promise(resolve=>server.close(resolve)));
  const base='http://127.0.0.1:'+server.address().port+'/api/';
  const api=async(path,body,client='2000000020')=>{
    const res=await fetch(base+path,body?{method:'POST',headers:{'content-type':'application/json','x-client-id':client},body:JSON.stringify(body)}:{headers:{'x-client-id':client}});
    assert.equal(res.status,200);
    return res.json();
  };
  let s;
  const chat=async text=>{
    s=await api('chat',{text,sessionId:s?.id,requestId:randomUUID()});
    return s.messages.at(-1);
  };
  const original=await api('workspace');
  await chat('Создай таблицу закупок с суммой, датой оплаты, валютой и статусом');
  assert.deepEqual(s.pending.columns,['Товар','Сумма','Дата оплаты','Валюта','Статус оплаты']);
  await chat('Да');
  await chat('Добавь закупку оборудования на 8000 BYN, оплатить через неделю');
  assert.deepEqual(s.pending.cells,['оборудования','8000','2026-12-08','BYN','К оплате']);
  await chat('Да');
  await chat('Учитывай эту таблицу при финансовом прогнозировании');
  assert.equal(s.pending.kind,'financialRegistry');
  assert.equal(s.pending.eligible,1);
  assert.equal(s.pending.unallocated,1);
  await chat('Да');
  const first=(await chat('Хватит ли мне денег до конца месяца?')).card.comparison;
  assert.equal(first.aggregate.scheduledOut,800000);
  assert.equal(first.aggregate.final,first.aggregate.initial-800000);
  const hypothetical=(await chat('А если я дополнительно куплю товар на 12000 BYN?')).card.comparison;
  assert.equal(hypothetical.aggregate.final,first.aggregate.final-1200000);
  assert.equal(hypothetical.workspaceSources.accountsWithoutAllocation,1);
  const explanation=await chat('Почему возник кассовый разрыв?');
  assert.deepEqual(explanation.trace,[]);
  assert.match(explanation.content,/Закупки/);
  const latest=await api('workspace');
  assert.deepEqual(latest.accounts,original.accounts);
  assert.deepEqual(latest.documents,original.documents);
  await chat('Подключи Bitrix24');
  await chat('Да');
  const crm=(await chat('Сценарий с выручкой CRM 10 декабря')).card.comparison;
  assert.ok(crm.aggregate.crmScenarioIn>0);
  assert.equal(crm.aggregate.scheduledIn,0);
  assert.equal(crm.aggregate.crmScenarioDate,'2026-12-10');
  assert.equal(crm.aggregate.baselineFinal,first.aggregate.final);
  assert.equal(crm.aggregate.final,first.aggregate.final+crm.aggregate.crmScenarioIn);
  assert.ok(crm.accountComparisons.every(row=>row.finalBalance>=0));
  await chat('Подключи 1С');
  await chat('Да');
  const aggregate=(await chat('Хватит ли денег до конца месяца?')).card.comparison;
  assert.equal(aggregate.aggregate.scheduledOut,1265000);
  assert.equal(aggregate.aggregate.crmScenarioIn,undefined);
  const brief=(await chat('Сводка бизнеса')).card;
  assert.deepEqual(new Set(brief.sources.map(row=>row.title)),new Set(['Закупки','Счета из 1С','Сделки Bitrix24']));
  assert.match(brief.metrics.find(([label])=>label.includes('CRM'))[1],/7\D150,00/u);
  const other=await api('chat',{text:'Хватит ли мне денег до конца месяца?',requestId:randomUUID()},'2000000030');
  assert.equal(other.messages.at(-1).card.comparison.aggregate,undefined);
});
