import {requireThat,asOf} from '../../bank.mjs';

const f=(key,label,type='text',terms='')=>({key,label,type,terms});
const bookings={id:'bookings',title:'Записи',path:'/records/{company_id}',fields:[
  f('time','Начало','datetime','время дата расписание start time appointment'),f('staff','Мастер','text','мастер сотрудник specialist staff stylist'),
  f('service','Услуга','text','услуг service treatment'),f('status','Статус','text','статус attendance status'),
  f('minutes','Минуты','number','длительность минут duration minutes')],
  control:{id:'reschedule',field:'time',label:'Перенести запись',terms:'перенос перенести передвиг изменять время reschedule move'},
  examples:[
    {id:'B-101',time:asOf+'T09:00',staff:'Мастер А',service:'Стрижка',status:'Подтверждена',minutes:60},
    {id:'B-102',time:asOf+'T10:30',staff:'Мастер Б',service:'Окрашивание',status:'Ожидание',minutes:90},
    {id:'B-103',time:asOf+'T13:00',staff:'Мастер А',service:'Укладка',status:'Ожидание',minutes:45},
    {id:'B-104',time:'2026-12-02T11:00',staff:'Мастер Б',service:'Укладка',status:'Подтверждена',minutes:45}]};
const payments={id:'payments',title:'Платежи',path:'/v3/payments',currency:'currency',fields:[
  f('description','Описание','text','описание заказ description'),f('time','Создан','datetime','дата время date created'),
  f('status','Статус','text','статус status'),f('amount','Сумма','money','сумм оборот оплат выручк amount revenue total'),f('currency','Валюта','text','валют currency')],
  examples:[
    {id:'P-101',description:'Стрижка',time:asOf+'T09:55',status:'Успешно',amount:'3200.00',currency:'RUB'},
    {id:'P-102',description:'Абонемент',time:asOf+'T10:15',status:'Ожидает оплаты',amount:'6400.00',currency:'RUB'},
    {id:'P-103',description:'Укладка',time:asOf+'T14:00',status:'Успешно',amount:'2500.00',currency:'RUB'}]};
const accounts={id:'accounts',title:'Счета',path:'/accounts/{accountNumber}/balance',currency:'currency',fields:[
  f('account','Счёт','text','счет iban account'),f('balance','Доступно','money','остат баланс доступ balance'),f('currency','Валюта','text','валют currency')]};
const ledger={id:'ledger',title:'Операции',path:'/clients/{id}/documents',currency:'currency',fields:[
  f('party','Контрагент','text','получател контрагент поставщик recipient supplier'),f('date','Дата','date','дата date'),f('status','Статус','text','статус status'),
  f('amount','Сумма','money','сумм расход amount'),f('purpose','Назначение','text','назнач purpose'),f('currency','Валюта','text','валют currency')]};
export const providers={
  yclients:{name:'YCLIENTS',resources:[bookings],example:'Покажи записи на сегодня по мастерам с переносом записи'},
  yookassa:{name:'ЮKassa',resources:[payments],example:'Покажи успешные платежи за сегодня и общую сумму'},
  bank:{name:'Банковский API',resources:[accounts,ledger],example:'Покажи счета, доступный остаток и сумму по валютам'}
};
const safeKey=s=>typeof s==='string'&&/^[a-zA-Z_][\w-]{0,62}$/.test(s)&&!['constructor','prototype','__proto__'].includes(s);
const own=(o,k)=>o&&Object.hasOwn(o,k)?o[k]:undefined;
const short=s=>String(s??'').trim().slice(0,90);

function authentication(spec,op){
  const security=op.security??spec.security;
  if(security===undefined)return {type:'optionalBearer'};
  if(!Array.isArray(security))return null;
  if(!security.length)return {type:'none'};
  for(const entry of security){
    const names=Object.keys(entry??{});
    if(!names.length)return {type:'none'};
    if(names.length!==1)continue;
    const scheme=own(spec.components?.securitySchemes,names[0]);
    if(scheme?.type==='http'&&scheme.scheme?.toLowerCase()==='bearer')return {type:'bearer'};
    if(scheme?.type==='apiKey'&&scheme.in==='header'&&/^(?:x-api-key|api-key|x-auth-token|ocp-apim-subscription-key)$/i.test(scheme.name))return {type:'header',name:scheme.name};
  }
  return null;
}
export function openAPIContract(spec){
  requireThat(spec&&/^3\.[01]\./.test(spec.openapi)&&spec.paths,'Нужна спецификация OpenAPI 3.0 или 3.1 в JSON.');
  function resolve(s){
    if(!s?.$ref)return s;
    const match=/^#\/components\/schemas\/([\w.-]+)$/.exec(s.$ref);
    return match?own(spec.components?.schemas,match[1]):null;
  }
  const resources=[];
  for(const [path,pathItem] of Object.entries(spec.paths)){
    if(!/^\/(?:[A-Za-z0-9_-]+\/?)+$/.test(path))continue;
    const op=pathItem?.get;
    if(!op||op.requestBody||[...(pathItem.parameters??[]),...(op.parameters??[])].some(p=>p.required||p.$ref))continue;
    const auth=authentication(spec,op);
    if(!auth)continue;
    const media=op.responses?.['200']?.content?.['application/json'];
    const schema=resolve(media?.schema);
    const listKey=schema?.type==='array'?null:['items','data','results','accounts','transactions'].find(k=>resolve(own(schema?.properties,k))?.type==='array');
    if(listKey===undefined)continue;
    const array=listKey===null?schema:resolve(schema.properties[listKey]);
    const item=resolve(array.items),props=item?.properties;
    if(!props)continue;
    const fields=[];
    for(const [key,field] of Object.entries(props)){
      const v=resolve(field);
      if(!safeKey(key)||!v||!['string','number','integer','boolean'].includes(v.type)||v.writeOnly||v.format==='password'||/token|secret|password|credential|card_number/i.test(key))continue;
      const type=['date','date-time'].includes(v.format)?(v.format==='date'?'date':'datetime'):
        ['integer','number'].includes(v.type)?'number':'text';
      fields.push(f(key,short(v.title)||key,type,short(v.description)));
    }
    if(!fields.length)continue;
    const currency=fields.find(x=>/^(currency|currency_code)$/i.test(x.key))?.key;
    if(currency)for(const x of fields)if(/^(balance|amount|total|available)$/i.test(x.key))x.type='money';
    const sample=media.example??schema.example;
    const examples=listKey===null?sample:own(sample,listKey);
    resources.push({id:'get'+resources.length,title:short(op.summary||op.operationId||path),path,listKey,auth,fields:fields.slice(0,24),currency,
      examples:Array.isArray(examples)?examples.slice(0,30).map((r,i)=>project(r,fields.slice(0,24),i)):[]});
    if(resources.length===12)break;
  }
  requireThat(resources.length,'В описании нет поддерживаемого GET-списка с полями. Поддерживаются JSON-массивы и обёртки items, data, results, accounts, transactions.');
  let origin=null,basePath='';
  try{
    const url=new URL(spec.servers?.[0]?.url);
    if(url.protocol==='https:'&&!url.username&&!url.password&&!url.search&&!url.hash&&!/[{}]/.test(url.pathname)){origin=url.origin;basePath=url.pathname.replace(/\/$/,'');}
  }catch{}
  return {name:short(spec.info?.title)||'Свой API',resources,origin,basePath};
}

export function project(record,fields,index){
  requireThat(record&&typeof record==='object'&&!Array.isArray(record),'В ответе API ожидались объекты.');
  const result={id:String(index+1)};
  for(const {key} of fields){
    const value=own(record,key);
    requireThat(value==null||['string','number','boolean'].includes(typeof value),'Тип поля API изменился.');
    result[key]=value==null?'':String(value).slice(0,500);
  }
  if(!result.id)result.id=String(index+1);
  return result;
}
