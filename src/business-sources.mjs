import {randomUUID} from 'node:crypto';
import {event,requireThat} from '../bank.mjs';
import {compareCell,orderRows} from './workspace-query.mjs';

export const templates=[
  {key:'staff',layout:{type:'board',column:'Команда'},title:'Сотрудники',icon:'users',description:'Команда, роли и доступность',columns:['Имя','Должность','Команда','Статус']},
  {key:'calendar',layout:{type:'agenda',column:'Срок'},title:'Платёжный календарь',icon:'calendar',description:'Сроки оплат и обязательства в BYN',columns:['Обязательство','Срок','Сумма, BYN','Статус']},
  {key:'orders',layout:{type:'board',column:'Статус'},title:'Заказы',icon:'doc',description:'Заказчики, сроки и суммы заказов',columns:['Заказ','Клиент','Срок','Сумма, BYN','Статус']}
];
const sources={
  bitrix:{label:'Bitrix24',type:'CRM',title:'Сделки Bitrix24',columns:['Сделка','Стадия','Сумма, BYN'],keys:['name','stage','amount'],description:'Открытые сделки и потенциальная выручка.',
    sample:[{id:'D-101',name:'Поставка упаковки',stage:'Переговоры',amount:4800},{id:'D-102',name:'Декабрьский заказ',stage:'Согласование',amount:2350},{id:'D-103',name:'Доставка материалов',stage:'Закрыта',amount:1200}]},
  onec:{label:'1С',type:'ERP',title:'Счета из 1С',columns:['Документ','Контрагент','Сумма, BYN','Срок','Статус'],keys:['number','party','amount','due','status'],description:'Счета поставщиков, сроки и статус оплаты.',
    sample:[{id:'I-01',number:'СЧ-001',party:'ООО Альфа',amount:1250,due:'2026-12-03',status:'К оплате'},{id:'I-02',number:'СЧ-002',party:'ООО Бета',amount:3400,due:'2026-12-07',status:'К оплате'},{id:'I-03',number:'СЧ-003',party:'ООО Гамма',amount:4200,due:'2026-12-02',status:'Оплачен'}]},
  bi:{label:'BI',type:'BI',title:'План продаж BI',columns:['Месяц','План, BYN','Факт, BYN'],keys:['month','plan','actual'],description:'Месячный план и фактические продажи в BYN.',
    sample:[{id:'M-11',month:'2026-11',plan:48000,actual:46200},{id:'M-12',month:'2026-12',plan:52000,actual:7250}]}
};
export const catalog=Object.entries(sources).map(([id,{label,type,title,description,columns,keys,sample}])=>({id,label,type,title,description,columns,keys,sample}));
export const templateFor=text=>templates.find(t=>({staff:/сотрудник|персонал|команд|staff|employee/i,calendar:/плат[её]жн\S*\s+календар|календар\S*\s+(?:оплат|платеж)|payment calendar/i,orders:/заказ|order/i})[t.key].test(text));
export const normalized=s=>String(s??'').trim().toLocaleLowerCase('ru').replace(/ё/g,'е');
export function cents(value){
  if(typeof value!=='number'&&typeof value!=='string')return null;
  const str=String(value??'').replace(/[ \u00a0\u202f]/g,'').replace(',','.');
  if(!/^\d{1,10}(?:\.\d{1,2})?$/.test(str))return null;
  const [whole,fraction='']=str.split('.');
  return Number(whole)*100+Number(fraction.padEnd(2,'0'));
}
export function validDay(value){
  return /^\d{4}-\d{2}-\d{2}$/.test(value)&&new Date(value+'T12:00Z').toJSON()?.slice(0,10)===value;
}
export function ensureNewTitle(state,title){
  requireThat(!state.views.some(v=>normalized(v.title)===normalized(title)),'Представление с таким названием уже есть. Укажите другое название.',409);
}
export function layoutFor(type,column,columns){
  if(type==null||type==='table')return {type:'table'};
  requireThat(['agenda','board'].includes(type)&&columns.includes(column),'Для доски или календаря укажите существующую колонку группировки.');
  return {type,column};
}
export function validateCells(view,cells){
  requireThat(Array.isArray(cells)&&cells.length===view.columns.length&&cells.every(c=>typeof c==='string'&&c.length<=400)&&cells.some(c=>c.trim()),'Заполните хотя бы одну ячейку.');
  if(view.layout?.type==='agenda'){
    const index=view.columns.indexOf(view.layout.column);
    requireThat(validDay(cells[index]),'Укажите существующую дату в формате ГГГГ-ММ-ДД.');
  }
  if(!view.template)return;
  requireThat(cells[0].trim(),'Укажите название или имя.');
  const date=view.columns.indexOf('Срок'),amount=view.columns.indexOf('Сумма, BYN');
  if(date>=0)requireThat(validDay(cells[date]),'Укажите существующую дату в формате ГГГГ-ММ-ДД.');
  if(amount>=0)requireThat(cents(cells[amount])!==null,'Укажите неотрицательную сумму BYN с точностью до копейки.');
  if(view.template==='calendar')requireThat(['к оплате','оплачен'].includes(normalized(cells[view.columns.indexOf('Статус')])),'Статус календаря: «К оплате» или «Оплачен».');
}
function sourceRows(source,records){
  requireThat(Array.isArray(records)&&records.length<=300,'Ожидается массив JSON до 300 записей.');
  const ids=new Set(), months=new Set();
  return records.map((r,i)=>{
    const at='Строка '+(i+1)+'. ';
    requireThat(r&&typeof r==='object'&&!Array.isArray(r),at+'Ожидается объект.');
    requireThat(typeof r.id==='string'||Number.isSafeInteger(r.id),at+'Требуется id.');
    const id=String(r.id).trim();
    requireThat(/^[\p{L}\d_.:-]{1,80}$/u.test(id)&&!ids.has(id),at+'Требуется уникальный id.');
    ids.add(id);
    requireThat(r.currency===undefined||r.currency==='BYN',at+'Поддерживаются только суммы в BYN.');
    const cells=source.keys.map(key=>{
      const v=r[key];
      if(['amount','plan','actual'].includes(key)){
        const n=cents(v);requireThat(n!==null,at+'Проверьте поле '+key+' (BYN).');return (n/100).toFixed(2);
      }
      requireThat(typeof v==='string'&&v.trim()&&v.length<=200,at+'Заполните поле '+key+'.');
      const value=v.trim();
      if(key==='due')requireThat(validDay(value),at+'Неверная дата due.');
      if(key==='status')requireThat(['к оплате','оплачен'].includes(normalized(value)),at+'status: К оплате / Оплачен.');
      if(key==='stage')requireThat(['новая','в работе','переговоры','согласование','закрыта','проиграна'].includes(normalized(value)),at+'stage: Новая / В работе / Переговоры / Согласование / Закрыта / Проиграна.');
      if(key==='month'){requireThat(/^\d{4}-(0[1-9]|1[0-2])$/.test(value)&&!months.has(value),at+'Укажите уникальный месяц ГГГГ-ММ.');months.add(value);}
      return value;
    });
    return {id,cells};
  });
}
function applySource(state,key,rows,origin,revision){
  const src=sources[key];
  const old=state.views.find(v=>v.source===key);
  if(!old)ensureNewTitle(state,src.title);
  const v=old??{id:randomUUID(),title:src.title,source:key};
  Object.assign(v,{columns:src.columns,rows,origin,revision,updatedAt:new Date().toISOString(),readOnly:true});
  if(!old)state.views.push(v);
  event(state,null,'integration.synced',{target:v.id,source:key,count:rows.length,revision,origin});return v;
}
export function demoSource(state,key){
  requireThat(Object.hasOwn(sources,key),'Источник не найден.');
  return state.views.find(v=>v.source===key)??applySource(state,key,sourceRows(sources[key],sources[key].sample),'demo',1);
}
export function syncSource(state,body,commit){
  const key=body.source;
  requireThat(Object.hasOwn(sources,key),'Источник не найден.');
  const current=state.views.find(v=>v.source===key);
  if(!commit){
    const demo=body.mode==='demo',source=sources[key];
    requireThat(demo||['api','file'].includes(body.mode),'Выберите демо или файл.');
    const rows=sourceRows(source,demo?source.sample:body.records);
    const proposal={id:randomUUID(),baseRevision:current?.revision??0,rows,origin:body.mode};
    (state.sourceProposals??={})[key]=proposal;
    return {id:proposal.id,count:rows.length,previous:current?.rows.length??0,columns:source.columns,preview:rows.slice(0,4)};
  }
  requireThat(typeof body.id==='string'&&body.id.length>0,'Нужен подтверждённый предпросмотр.');
  if(current?.lastSync===body.id)return current;
  const preview=state.sourceProposals?.[key];
  requireThat(preview?.id===body.id && (current?.revision??0)===preview.baseRevision,'Предпросмотр устарел. Откройте свежий.',409);
  const view=applySource(state,key,preview.rows,preview.origin,preview.baseRevision+1);
  view.lastSync=body.id;delete state.sourceProposals[key];return view;
}
export function matchesFilter(view,row,filter){
  const index=view.columns.indexOf(filter.column);
  return index>=0&&compareCell(row.cells[index],filter);
}
export function materialize(state,view){
  if(!view.query)return view;
  const source=state.views.find(v=>v.id===view.query.sourceId);
  if(!source)return {...view,rows:[],columns:[],readOnly:true};
  const filtered=source.rows.filter(r=>view.query.filters.every(f=>matchesFilter(source,r,f)));
  return {...view,columns:source.columns,rows:orderRows(source,filtered,view.query.sort),readOnly:true,sourceTitle:source.title};
}
