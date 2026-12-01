import {randomUUID} from 'node:crypto';
import {fixtures,unpack,accountBalance,requireThat,event} from './bank.mjs';
export const newState=()=>({sessions:[],views:[],documents:[],audit:[],nextDoc:21000000,failNext:false});
export function snapshot(client,state){
  const profile=client.profile;
  const documents=[...client.documents,...state.documents].filter(d=>d.attributes.length).map(unpack).sort((a,b)=>b.date.localeCompare(a.date)||b.id-a.id);
  return {client:profile,companies:Object.values(fixtures).map(x=>({id:x.profile.id,name:x.profile.name})),
    accounts:profile.accounts.map(account=>({account,balance:accountBalance(client,state,account)})),
    documents,parties:client.counterparties,sessions:state.sessions.map(({id,title,messages})=>({id,title,count:messages.length})),
    views:state.views,audit:state.audit.slice(-180).reverse(),failNext:state.failNext};
}
const safeText=(s,max=150)=>typeof s==='string' && s.trim().length>0 && s.length<=max;
export function validateView(title,columns){
  requireThat(safeText(title,70)&&Array.isArray(columns)&&columns.length>0&&columns.length<=10&&columns.every(x=>safeText(x,48))&&new Set(columns.map(s=>s.trim())).size===columns.length,'Введите название и от 1 до 10 разных колонок.');
}
const samples={
  bitrix:{title:'Сделки Bitrix24',columns:['Сделка','Стадия','Сумма, BYN'],rows:[['Поставка упаковки','Переговоры','4 800'],['Декабрьский заказ','Согласование','2 350'],['Доставка материалов','Новая','1 200']]},
  onec:{title:'Счета из 1С',columns:['Документ','Контрагент','Сумма, BYN'],rows:[['СЧ-001','ООО Альфа','1 250'],['СЧ-002','ООО Бета','3 400'],['СЧ-003','ООО Гамма','4 200']]}
};
export function changeView(state,body){
  const {action,id}=body;
  if(action==='import'){
    const sample=samples[body.source];
    requireThat(sample,'Выберите источник.');
    const existing=state.views.find(v=>v.source===body.source);
    if(existing)return existing;
    const v={id:randomUUID(),title:sample.title,columns:sample.columns,source:body.source,rows:sample.rows.map(cells=>({id:randomUUID(),cells}))};
    state.views.push(v);event(state,null,'integration.demo.imported',{target:v.id,source:body.source,count:v.rows.length});return v;
  }
  if(action==='create'){
    validateView(body.title,body.columns);
    const v={id:randomUUID(),title:body.title.trim(),columns:body.columns.map(x=>x.trim()),rows:[],source:'custom'};
    state.views.push(v);event(state,null,'view.created',{target:v.id});return v;
  }
  const v=state.views.find(x=>x.id===id);
  requireThat(v,'Представление не найдено.',404);
  if(action==='row'){
    requireThat(Array.isArray(body.cells)&&body.cells.length===v.columns.length&&body.cells.every(x=>typeof x==='string'&&x.length<=400)&&body.cells.some(x=>x.trim()),'Заполните хотя бы одну ячейку.');
    if(body.rowId){
      const row=v.rows.find(r=>r.id===body.rowId);requireThat(row,'Строка не найдена.',404);row.cells=body.cells;
    }else v.rows.push({id:randomUUID(),cells:body.cells});
  }else if(action==='removeRow'){
    requireThat(v.rows.some(r=>r.id===body.rowId),'Строка не найдена.',404);
    v.rows=v.rows.filter(r=>r.id!==body.rowId);
  }else requireThat(false,'Неизвестное действие.');
  event(state,null,'view.'+action,{target:v.id});return v;
}
