import {cents,normalized,validDay} from './business-sources.mjs';

const outStatuses=new Set(['к оплате','не оплачен','не оплачено','запланирован','scheduled']);
const inStatuses=new Set(['подтверждено','подтвержденное поступление','confirmed']);
const terminal=new Map([['оплачен','paid'],['оплачено','paid'],['получено','paid'],['paid','paid'],
  ['отменен','cancelled'],['отменено','cancelled'],['cancelled','cancelled']]);
const directions=new Map([['расход','out'],['списание','out'],['out','out'],['поступление','in'],['доход','in'],['in','in']]);

export function inspectObligationRegistry(view,mapping,accounts,{sourceType='registry',defaultCurrency}={}){
  const events=[],excluded=[];
  const indexes=Object.fromEntries(Object.entries(mapping).map(([field,column])=>[field,view.columns.indexOf(column)]));
  const value=(row,name)=>String(row.cells[indexes[name]]??'').trim();
  for(const row of view.rows){
    const amount=cents(value(row,'amount'));
    const currency=(value(row,'currency')||defaultCurrency||'').toUpperCase();
    const date=value(row,'dueDate'),label=normalized(value(row,'paymentStatus'));
    const flow=value(row,'direction'),direction=flow?directions.get(normalized(flow)):'out';
    const accountId=value(row,'accountId')||null;
    const scheduled=(direction==='in'?inStatuses:outStatuses).has(label);
    const status=terminal.get(label)??(scheduled?'scheduled':null);
    const reason=amount==null||amount<=0?'invalid-amount':!currency?'missing-currency':
      !['BYN','USD','EUR','RUB','PLN'].includes(currency)?'invalid-currency':!date?'missing-date':
      !validDay(date)?'invalid-date':!status?'unconfirmed-status':!direction?'invalid-direction':
      accountId&&!accounts.includes(accountId)?'unknown-account':null;
    if(reason){excluded.push({rowId:row.id,reason});continue;}
    const externalId=value(row,'externalId')||(sourceType==='erp'?row.id:undefined);
    const bankId=value(row,'bankDocument');
    events.push({id:view.id+':'+row.id,rowId:row.id,sourceId:view.id,sourceTitle:view.title,
      sourceType,status,amount,currency,date,direction,accountId,reference:sourceType==='erp'?row.cells[0]:value(row,'counterparty'),
      counterparty:value(row,'counterparty'),
      ...(externalId&&{externalId,externalNamespace:sourceType==='erp'||mapping.externalId==='ID 1С'?'erp':view.id}),
      ...(/^\d{1,20}$/u.test(bankId)&&{linkId:'bank:'+bankId})});
  }
  return {events,excluded};
}
