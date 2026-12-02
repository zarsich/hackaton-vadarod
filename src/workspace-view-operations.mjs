import {randomUUID} from 'node:crypto';
import {event,requireThat} from '../bank.mjs';
import {materialize,matchesFilter,normalized} from './business-sources.mjs';
import {orderRows} from './workspace-query.mjs';
import {validateViewQuery} from './workspace-view-validation.mjs';

const find=(state,id)=>state.views.find(v=>v.id===id);
const dependents=(state,id)=>state.views.filter(v=>v.query?.sourceId===id);
const manageable=view=>['custom','linked','dataset'].includes(view.source);
const titleValue=(state,title,except)=>{
  requireThat(typeof title==='string'&&title.trim()&&title.trim().length<=70,'Введите название от 1 до 70 символов.');
  const clean=title.trim();
  requireThat(!state.views.some(v=>v.id!==except&&normalized(v.title)===normalized(clean)),'Такое название уже занято.',409);
  return clean;
};
function checkedQuery(view,input){
  try{return validateViewQuery(view.columns,input);}
  catch{requireThat(false,'Проверьте колонки, значения и сортировку выборки.');}
}
export function queryWorkspace(state,{id,query}){
  const view=find(state,id);
  requireThat(view,'Представление не найдено.',404);
  const local=materialize(state,view),clean=checkedQuery(local,query);
  return {...clean,rows:orderRows(local,local.rows.filter(row=>clean.filters.every(f=>matchesFilter(local,row,f))),clean.sort)};
}

export function prepareViewOperation(state,input){
  const {operation,id,query,title,field}=input;
  const view=find(state,id);
  requireThat(view,'Представление не найдено.',404);
  const depend=dependents(state,id);
  const source=view.query?find(state,view.query.sourceId):view;
  const proposal={kind:'viewChange',id:randomUUID(),viewId:id,operation,title:view.title,revision:view.revision??0,
    rowCount:materialize(state,view).rows.length,dependents:depend.map(v=>v.title)};
  if(operation==='rename'){
    requireThat(manageable(view),'Источник интеграции доступен только для чтения.',409);
    proposal.nextTitle=titleValue(state,title,id);
  }else if(operation==='delete'){
    requireThat(manageable(view),'Источники интеграций удаляются отдельно.',409);
    if(depend.length)proposal.blocked=true;
  }else if(operation==='filters'||operation==='save'){
    requireThat(source&&(operation==='save'||view.source==='linked'),'Изменять фильтры можно у сохранённой выборки.',409);
    if(operation==='save')proposal.nextTitle=titleValue(state,title);
    const inputQuery=checkedQuery(source,query);
    const clean=operation==='save'&&view.query?checkedQuery(source,{
      filters:[...view.query.filters,...inputQuery.filters],sort:inputQuery.sort??view.query.sort,
    }):inputQuery;
    proposal.inputQuery=inputQuery;
    proposal.query={sourceId:source.id,...clean};
    proposal.columns=[...source.columns];
    proposal.matchCount=source.rows.filter(row=>clean.filters.every(f=>matchesFilter(source,row,f))).length;
  }else if(operation==='extend'){
    requireThat(view.source==='custom'&&!view.readOnly,'Схема определяется источником.',409);
    const clean=typeof field==='string'?field.trim():'';
    requireThat(clean&&clean.length<=48&&view.columns.length<10&&!view.columns.some(c=>normalized(c)===normalized(clean)),
      'Введите уникальное название поля до 48 символов. В таблице может быть до 10 колонок.');
    proposal.field=clean;
  }else requireThat(false,'Неизвестная операция рабочего пространства.');
  return proposal;
}

export function applyViewOperation(state,proposal,sid=null){
  const view=find(state,proposal.viewId);
  requireThat(view&&(view.revision??0)===proposal.revision,'Представление изменилось. Подготовьте новый предпросмотр.',409);
  const fresh=prepareViewOperation(state,{operation:proposal.operation,id:view.id,query:proposal.inputQuery,title:proposal.nextTitle,field:proposal.field});
  requireThat(!fresh.blocked,'Сначала удалите зависимые представления: '+fresh.dependents.join(', ')+'.',409);
  if(proposal.columns)requireThat(JSON.stringify(proposal.columns)===JSON.stringify(fresh.columns),'Схема источника изменилась. Подготовьте новый предпросмотр.',409);
  let result=view;
  if(proposal.operation==='delete'){
    state.views=state.views.filter(item=>item.id!==view.id);
    (state.deletedViewIds??=[]).push(view.id);
    result={id:view.id,deleted:true};
    for(const session of state.sessions??[]){
      if(session.lastQuery?.viewId===view.id||session.lastQuery?.sourceId===view.id)delete session.lastQuery;
      if(session.workspaceViewId===view.id)delete session.workspaceViewId;
    }
  }else if(proposal.operation==='save'){
    result={id:proposal.id,title:fresh.nextTitle,source:'linked',query:fresh.query,rows:[],
      columns:fresh.columns,layout:view.layout,readOnly:true};
    state.views.push(result);
  }else{
    if(proposal.operation==='rename')view.title=fresh.nextTitle;
    if(proposal.operation==='filters')view.query=fresh.query;
    if(proposal.operation==='extend'){
      view.columns.push(fresh.field);
      for(const row of view.rows)row.cells.push('');
    }
    view.revision=(view.revision??0)+1;
  }
  event(state,sid,'workspace.confirmed',{operation:proposal.operation,target:result.id,proposal:proposal.id});
  return result;
}
