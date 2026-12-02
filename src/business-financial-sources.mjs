import {asOf,amounts,requireThat,unpack} from '../bank.mjs';
import {cents,normalized} from './business-sources.mjs';
import {inspectObligationRegistry} from './workspace-obligation-mapping.mjs';
import {resolveFinancialLinks} from './financial-event-links.mjs';
import {normalizeFinancialData} from './analytics/index.mjs';

const aliases={
  amount:['сумма','сумма, byn'],currency:['валюта'],dueDate:['дата оплаты','срок оплаты','срок'],
  paymentStatus:['статус оплаты','оплачен'],direction:['направление'],
  accountId:['счёт','счет списания','банковский счет'],externalId:['id 1с','внешний id'],
  counterparty:['контрагент','поставщик','обязательство'],bankDocument:['документ банка'],
};
const required=['amount','currency','dueDate','paymentStatus'];
function scheduledEvents(events,excluded){
  return events.filter(event=>{
    if(event.status!=='scheduled')return false;
    if(event.direction!=='in'||event.date>=asOf)return true;
    excluded.push({rowId:event.rowId,sourceId:event.sourceId,sourceTitle:event.sourceTitle,reason:'overdue-receipt'});
    return false;
  });
}

export function registryPreview(view,profile,overrides={}){
  requireThat(view.source==='custom'&&!view.readOnly,'Выберите исходную пользовательскую таблицу.');
  const mapping=Object.fromEntries(Object.entries(aliases)
    .map(([field,labels])=>[field,view.columns.find(column=>labels.map(normalized).includes(normalized(column)))])
    .filter(([,column])=>column));
  for(const [field,column] of Object.entries(overrides)){
    requireThat(Object.hasOwn(aliases,field)&&view.columns.includes(column),'Неизвестное поле сопоставления: '+field+'.');
    mapping[field]=column;
  }
  requireThat(new Set(Object.values(mapping)).size===Object.values(mapping).length,'Выберите разные колонки для финансовых полей.');
  const missing=required.filter(field=>!mapping[field]);
  requireThat(!missing.length,'Нужны явные поля суммы, валюты, даты и статуса оплаты. Не сопоставлены: '+missing.join(', ')+'.');
  const {events,excluded}=inspectObligationRegistry(view,mapping,profile.accounts);
  const scheduled=scheduledEvents(events,excluded);
  return {mapping,revision:view.revision??0,eligible:scheduled.length,excluded,
    entries:scheduled.slice(0,6).map(({amount,currency,date,accountId})=>({amount,currency,date,allocated:Boolean(accountId)})),
    unallocated:scheduled.filter(e=>!e.accountId).length};
}
export function collectFinancialSources(state,profile,transactions=[]){
  const events=[],errors=[],sources=[];
  for(const view of state.views){
    let config,defaults;
    if(view.source==='onec'){
      config={amount:'Сумма, BYN',dueDate:'Срок',paymentStatus:'Статус',counterparty:'Контрагент'};
      defaults={sourceType:'erp',defaultCurrency:'BYN'};
    }else if(view.template==='calendar'&&view.source==='custom'&&!Object.hasOwn(state.financialRegistries??{},view.id)){
      config={amount:'Сумма, BYN',dueDate:'Срок',paymentStatus:'Статус',counterparty:'Обязательство'};
      defaults={sourceType:'calendar',defaultCurrency:'BYN'};
    }else if(view.source==='custom'&&Object.hasOwn(state.financialRegistries??{},view.id)){
      config=state.financialRegistries[view.id];
      if(Object.values(config).some(column=>!view.columns.includes(column))){
        sources.push(sourceInfo(view));
        errors.push({sourceId:view.id,sourceTitle:view.title,reason:'schema-changed'});continue;
      }
    }
    if(!config)continue;
    sources.push(sourceInfo(view));
    const extracted=inspectObligationRegistry(view,config,profile.accounts,defaults);
    events.push(...extracted.events);
    errors.push(...extracted.excluded.map(row=>({...row,sourceId:view.id,sourceTitle:view.title})));
  }
  const bank=transactions.map(row=>({...row,sourceType:'bank',status:'paid',linkId:'bank:'+(row.sourceId??row.id)}));
  const reserved=(state.documents??[]).filter(doc=>doc.status?.name==='Принят банком'&&doc.attributes?.length)
    .map(unpack).filter(row=>profile.accounts.includes(row.from))
    .map(row=>({id:'reserved:'+row.id,sourceType:'bank',status:'reserved',amount:amounts(row.amount),
      currency:'BYN',direction:'out',date:row.date,accountId:row.from,linkId:'bank:'+row.id}));
  const resolved=resolveFinancialLinks([...events,...bank,...reserved]);
  const scheduled=scheduledEvents(resolved.events,errors);
  return {events:scheduled,excluded:errors,warnings:resolved.warnings,sources};
}

const sourceInfo=view=>({id:view.id,title:view.title,stamp:view.updatedAt??null,origin:view.origin??'manual'});

export function potentialCrmReceipts(state){
  const view=state.views.find(v=>v.source==='bitrix');
  if(!view)return null;
  const stage=view.columns.indexOf('Стадия'),sum=view.columns.indexOf('Сумма, BYN');
  const opened=new Set(['новая','в работе','переговоры','согласование']);
  let excluded=0;
  const rows=view.rows.flatMap(row=>{
    const amount=cents(row.cells[sum]);
    const status=normalized(row.cells[stage]);
    if(['закрыта','проиграна'].includes(status))return [];
    if(!opened.has(status)||amount===null){excluded++;return [];}
    return amount>0?[{id:'crm-scenario:'+view.id+':'+row.id,amount,currency:'BYN',direction:'in',accountId:null}]:[];
  });
  return {source:sourceInfo(view),rows,excluded};
}

export function appendWorkspaceObligations(data,state,profile){
  const collected=collectFinancialSources(state,profile,data.transactions);
  if(!collected.events.length)return {...collected,data};
  const known=new Map(data.accounts.map(account=>[account.id,account]));
  const usable=[],excluded=[...collected.excluded];
  for(const event of collected.events){
    if(event.accountId==null||known.get(event.accountId)?.currency===event.currency)usable.push(event);
    else excluded.push({sourceId:event.sourceId,rowId:event.rowId,reason:'account-not-verified'});
  }
  const obligations=[...data.obligations,...usable.map(event=>({
      ...event,sourceId:event.id,clientId:data.clientId,date:event.date<data.asOf?data.asOf:event.date,
    }))];
  return {...collected,events:usable,excluded,data:normalizeFinancialData({...data,obligations})};
}
