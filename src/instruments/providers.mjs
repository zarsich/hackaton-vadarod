import {bank,unpack,asOf,requireThat} from '../../bank.mjs';
import {readPublicFeed} from './public-feed.mjs';
import {periodBounds} from './planner.mjs';
import {project} from './contracts.mjs';

const YC='https://api.yclients.ru/api/v1/', YK='https://api.yookassa.ru/v3/';
const addDays=(d,n)=>new Date(Date.parse(d+'T12:00Z')+n*86400000).toISOString().slice(0,10);
export function clockDay(conn){return conn.mode==='demo'?asOf:new Date().toISOString().slice(0,10);}
async function json(url,options={}){
  let res;
  try{
    res=await fetch(url,{...options,redirect:'error',signal:AbortSignal.timeout(6000)});
    requireThat(res.ok,'Сервис вернул HTTP '+res.status+'. Проверьте доступ и обновите данные.',502);
    const chunks=[];let size=0;
    for await(const part of res.body){size+=part.byteLength;requireThat(size<=1500000,'Ответ API слишком велик.',413);chunks.push(part);}
    return JSON.parse(Buffer.concat(chunks).toString('utf8'));
  }catch(err){if(err.status)throw err;requireThat(false,'Нет корректного ответа от API. Проверьте соединение.',502);}
}
const secret=s=>typeof s==='string'&&s.length>0&&s.length<=512&&!/[\s\x00-\x1f]/.test(s);
export function credentials(provider,body={}){
  requireThat(body&&typeof body==='object','Введите данные тестового подключения.');
  if(provider==='bank')requireThat(false,'Для другого банка загрузите его описание OpenAPI.');
  if(provider==='yclients'){
    requireThat(/^\d{1,15}$/.test(body.account)&&secret(body.partner)&&secret(body.key),'Укажите ID филиала, партнёрский и пользовательский токены.');
    return {account:body.account,partner:body.partner,key:body.key};
  }
  if(provider==='yookassa'){
    requireThat(/^\d{1,15}$/.test(body.account)&&secret(body.key)&&body.key.startsWith('test_'),'Используйте идентификатор тестового магазина и его test_ ключ.');
    return {account:body.account,key:body.key};
  }
  requireThat(body.key==null||body.key===''||secret(body.key),'Проверьте ключ доступа.');return {key:body.key||''};
}
function ycHeaders(c){return {Accept:'application/vnd.yclients.v2+json',Authorization:'Bearer '+c.partner+', User '+c.key};}
export function customOriginAllowed(contract){
  return !!contract.origin&&(process.env.SALDO_INSTRUMENT_ORIGINS||'').split(',').map(s=>s.trim()).includes(contract.origin);
}
export function bankRows(r,ctx){
  const root='/api/v1/clients/'+ctx.client.profile.id;
  const profile=bank(ctx,'GET',root);
  if(r.id==='accounts')return profile.accounts.map(account=>{
    try{const a=bank(ctx,'GET','/api/v1/accounts/'+account+'/balance');return {id:account,account,balance:a.balance,currency:a.currency.alphaCode};}
    catch(e){if(e.status!==404)throw e;return {id:account,account,balance:'',currency:'BYN'};}
  });
  const result=bank(ctx,'GET',root+'/documents?limit=100');
  requireThat(result.total<=100,'Для этого обзора доступно до 100 операций. Уточните источник.',413);
  return result.documents.map(d=>{const x=unpack(d);return {id:String(x.id),party:x.name,date:x.date,status:x.status,amount:x.amount,purpose:x.purpose,currency:'BYN'};});
}
export async function readResource(conn,r,p,auth,ctx){
  if(conn.provider==='bank')return ctx.readBank(r);
  if(conn.mode==='demo')return conn.demoRows[r.id];
  requireThat(auth,'Введите ключи подключения повторно: сессия доступа завершилась.',401);
  const rows=[],{from,to}=periodBounds(p.period,clockDay(conn));
  if(conn.provider==='yclients'){
    for(let page=1;page<=11;page++){
      const u=new URL('records/'+auth.account,YC);
      u.search=new URLSearchParams({page:String(page),count:'50',...(p.period==='all'?{}:{start_date:from,end_date:to})});
      const v=await json(u,{headers:ycHeaders(auth)});
      requireThat(v.success!==false&&Array.isArray(v.data),'Формат записей YCLIENTS изменился.',502);
      for(const row of v.data){
        if(row.deleted)continue;
        rows.push({id:String(row.id),time:String(row.datetime||row.date||'').replace(' ','T'),
          staff:row.staff?.name||String(row.staff_id??''),service:(row.services||[]).map(s=>s.title).join(', '),
          status:({'0':'Ожидание','1':'Пришёл','2':'Подтверждена','-1':'Не пришёл'})[row.attendance]||'Неизвестно',
          minutes:row.length==null?'':String(Number(row.length)/60),staffId:row.staff_id??row.staff?.id,serviceIds:(row.services||[]).map(s=>s.id)});
      }
      requireThat(rows.length<=500,'Более 500 записей. Сузьте период.',413);
      if(v.data.length<50||Number(v.meta?.total_count)<=page*50)return rows;
    }
  }else if(conn.provider==='yookassa'){
    let cursor='';
    for(let page=0;page<6;page++){
      const u=new URL('payments',YK);
      u.search=new URLSearchParams({limit:'100',...(cursor?{cursor}:{}),...(p.period==='all'?{}:{'created_at.gte':from+'T00:00:00Z','created_at.lt':addDays(to,1)+'T00:00:00Z'})});
      const v=await json(u,{headers:{Authorization:'Basic '+Buffer.from(auth.account+':'+auth.key).toString('base64')}});
      requireThat(Array.isArray(v.items),'Формат платежей ЮKassa изменился.',502);
      for(const x of v.items){
        requireThat(x.test===true,'Поддерживаются только платежи тестового магазина.');
        rows.push({id:x.id,time:x.created_at,status:({succeeded:'Успешно',pending:'Ожидает оплаты',waiting_for_capture:'Ожидает списания',canceled:'Отменён'})[x.status]||x.status,description:x.description||'',amount:x.amount?.value,currency:x.amount?.currency});
      }
      requireThat(rows.length<=500,'Более 500 платежей. Сузьте период.',413);
      if(!v.next_cursor)return rows;cursor=v.next_cursor;
    }
  }else{
    const managed=customOriginAllowed(conn.contract);
    requireThat(managed||(conn.contract.origin&&conn.approvedOrigin===conn.contract.origin),'Подтвердите адрес API, которому разрешено передать ключ.',403);
    const url=new URL(conn.contract.origin+conn.contract.basePath+r.path);
    requireThat(url.origin===conn.contract.origin,'Адрес операции не соответствует подключению.',400);
    const scheme=r.auth??{type:'optionalBearer'};
    requireThat(!['bearer','header'].includes(scheme.type)||auth.key,'Описание API требует ключ доступа.');
    const headers=scheme.type==='header'?{[scheme.name]:auth.key}:scheme.type!=='none'&&auth.key?{Authorization:'Bearer '+auth.key}:{};
    const v=managed?await json(url,{headers}):await readPublicFeed(url,headers);
    const items=r.listKey===null?v:v?.[r.listKey];
    requireThat(Array.isArray(items)&&items.length<=500&&!v?.next_cursor&&!v?.next,'Ожидается полный список до 500 записей; разбивка на страницы для своего API не поддерживается.');
    return items.map((record,i)=>project(record,r.fields,i));
  }
  requireThat(false,'Выборка слишком велика. Уточните период.',413);
}
export async function availableSlot(auth,row,to){
  requireThat(/^\d+$/.test(row.id)&&/^\d+$/.test(row.staffId)&&row.serviceIds?.length&&row.serviceIds.every(id=>/^\d+$/.test(id)),'В записи нет идентификаторов для проверки свободного времени.');
  const url=new URL('book_times/'+auth.account+'/'+row.staffId+'/'+to.slice(0,10),YC);
  for(const id of row.serviceIds)url.searchParams.append('service_ids[]',id);
  const result=await json(url,{headers:ycHeaders(auth)});
  const slot=Array.isArray(result.data)&&result.data.find(s=>String(s.datetime).slice(0,16)===to);
  requireThat(slot,'Этот слот недоступен у выбранного мастера.',409);
  return slot.datetime;
}
export async function moveBooking(auth,row,to){
  const v=await json(new URL('book_record/'+auth.account+'/'+row.id,YC),{method:'PUT',headers:{Accept:'application/vnd.yclients.v2+json','Content-Type':'application/json',Authorization:'Bearer '+auth.partner},body:JSON.stringify({datetime:to})});
  requireThat(v.success===true,'Сервис не подтвердил перенос. Обновите записи.',502);
}
