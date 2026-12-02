import { readFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { demoFixtures } from './data/demo-fixtures.mjs';

const originalFixtures = JSON.parse(readFileSync(new URL('./data/bank.json', import.meta.url)));
export const fixtures = { ...originalFixtures, ...demoFixtures };
export const asOf = '2026-12-01';
export const money = n => new Intl.NumberFormat('ru-RU', {minimumFractionDigits:2,maximumFractionDigits:2}).format(n);
export const requireThat = (condition, message, status = 400) => {
  if (!condition) throw Object.assign(new Error(message), { status });
};
export const amounts = value => Math.round(Number(value) * 100);
export const repeatableStatus = status => status === 'Исполнен' || status === 'Принят банком';
export function unpack(doc) {
  const values = Object.fromEntries(doc.attributes.map(a => [a.enumName, a.value]));
  const field = key => values['COMMON_COLUMNS_' + key];
  return {id:doc.id, name:field('CONTRAGENT'), unp:field('CONTRAGENT_IDENTIFICATION_NUMBER'), to:field('CONTRAGENT_ACCOUNT'),
    from:field('CUSTOMER_ACCOUNT'), bic:field('CONTRAGENT_BANK_BIC'), amount:Number(field('AMOUNT')),
    date:field('DOC_DATE')?.split('.').reverse().join('-'), purpose:values.PAYMENT_PURPOSE, status:doc.status.name};
}
export function failedBankStep(trace){
  const failed=trace.findLast(s=>s.path?.startsWith('/api/v1/')&&s.status>=400);
  if(!failed)return '';
  const path=failed.path.split('?')[0];
  const step=path.endsWith('/balance')?'получение остатка по счёту ••'+path.split('/').at(-2).slice(-4):
    path.endsWith('/sign')?'подписание черновика':
    path.endsWith('/counterparties')?'получение справочника контрагентов':
    path.endsWith('/documents')?(failed.method==='GET'?'поиск банковских документов':'создание черновика'):
    failed.method==='PATCH'?'сохранение реквизитов':'получение профиля компании';
  return 'Шаг «'+step+'» не завершён: банковский API вернул '+failed.status+'.';
}
export function event(state, sid, kind, details) {
  state.audit.push({id:randomUUID(),time:new Date().toISOString(),session:sid,kind,...details});
}
export function accountBalance(client, state, account) {
  if (!client.profile.accounts.includes(account) || !Object.hasOwn(client.balances,account)) return null;
  const reserved = state.documents.filter(d=>d.status.name==='Принят банком').map(unpack)
    .filter(x=>x.from===account).reduce((sum,x)=>sum+amounts(x.amount),0);
  return (amounts(client.balances[account]) - reserved) / 100;
}
// The local mock API is used by both the HTTP read routes and the agent's tool dispatcher.
export function bank(ctx, method, path, body={}) {
  const {client,state,sid,trace} = ctx;
  const started=ctx.timing&&performance.now();
  const url = new URL(path,'http://local');
  const root = '/api/v1/clients/'+client.profile.id;
  const p = url.pathname;
  const q = url.searchParams;
  const requestId = randomUUID();
  let result;
  let status = 200;
  try {
    if (state.failNext) {state.failNext=false; requireThat(false,'Банковский сервис временно недоступен.',500);}
    if (p===root && method==='GET') result=client.profile;
    else if (p===root+'/counterparties' && method==='GET') result={counterparties:client.counterparties};
    else if (p.startsWith('/api/v1/accounts/') && p.endsWith('/balance') && method==='GET') {
      const account=p.split('/')[4];
      const balance=accountBalance(client,state,account);
      requireThat(balance!==null,'Для этого счёта нет подтверждённого остатка.',404);
      result={accountNumber:account,clientId:client.profile.id,currency:{code:'933',alphaCode:'BYN'},
        balance:balance.toFixed(2),availableBalance:balance.toFixed(2),bookBalance:Number(client.balances[account]).toFixed(2)};
    } else if (p===root+'/documents' && method==='GET') {
      let docs=[...client.documents,...state.documents].filter(d=>d.attributes.length);
      docs=docs.filter(d=>{
        const row=unpack(d);
        return (!q.has('id')||String(d.id)===q.get('id')) &&
          (!q.has('account')||row.from===q.get('account')) &&
          (!q.has('repeatable')||repeatableStatus(d.status.name)) &&
          (!q.has('statusId')||String(d.status.id)===q.get('statusId')) &&
          (!q.has('docType')||d.docType===q.get('docType')) && (!q.has('isFavorite')||String(d.isFavorite)===q.get('isFavorite')) &&
          (!q.has('dateFrom')||row.date>=q.get('dateFrom')) && (!q.has('dateTo')||row.date<=q.get('dateTo')) &&
          (!q.has('unp')||row.unp===q.get('unp'));
      }).sort((a,b)=>unpack(b).date.localeCompare(unpack(a).date)||b.id-a.id);
      const offset=Number(q.get('offset')||0),limit=Number(q.get('limit')||20);
      requireThat(Number.isInteger(offset)&&offset>=0&&Number.isInteger(limit)&&limit>0&&limit<=100,'Проверьте параметры страницы.');
      result={documents:docs.slice(offset,offset+limit),total:docs.length};
    } else if (p===root+'/documents' && method==='POST') {
      const id=++state.nextDoc;
      state.documents.push({id,docType:'PAYDOCBY',attributes:[],status:{id:0,name:'Черновик'},isFavorite:false,serviceType:'MOBILE_CLIENT',session:sid});
      result={id}; status=201;
    } else {
      const match=p.match(/\/documents\/(\d+)(\/sign)?$/);
      requireThat(match && p.startsWith(root+'/documents/'),'Метод не найден.',404);
      const doc=state.documents.find(d=>d.id===Number(match[1])&&d.session===sid);
      requireThat(doc && doc.status.name==='Черновик','Этот черновик уже закрыт или недоступен.',409);
      if (method==='PATCH' && !match[2]) {
        doc.attributes=body.attributes;
        result=doc;
      } else {
        requireThat(method==='POST' && match[2] && ctx.confirmed===doc.id,'Требуется подтверждение показанного черновика.',403);
        const row=unpack(doc),available=accountBalance(client,state,row.from);
        requireThat(available!==null && amounts(row.amount)>0 && amounts(available)>=amounts(row.amount),'На выбранном счёте недостаточно доступных средств.',409);
        doc.status={id:1,name:'Принят банком'}; result=doc;
      }
    }
    const details={method,path,status,requestId,...(result.documents?{count:result.documents.length,ids:result.documents.map(d=>d.id)}:{}),
      ...(result.id?{resultId:result.id}:{}),...(result.balance?{balance:result.balance}:{}),...(result.counterparties?{count:result.counterparties.length}:{})};
    event(state,sid,'bank.request',details); trace?.push(details); return result;
  } catch(e) {
    const details={method,path,status:e.status||500,requestId,error:e.message};
    event(state,sid,'bank.request',details);trace?.push(details);throw e;
  } finally {
    if(ctx.timing)ctx.timing.bank=(ctx.timing.bank??0)+performance.now()-started;
  }
}
