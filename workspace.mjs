import {createHash,randomUUID} from 'node:crypto';
import {fixtures,unpack,accountBalance,requireThat,event} from './bank.mjs';
import {configuredSource} from './src/business-connectors.mjs';
import {catalog,templates,demoSource,materialize,validateCells,layoutFor,ensureNewTitle} from './src/business-sources.mjs';
import {applyViewOperation,prepareViewOperation,queryWorkspace} from './src/workspace-view-operations.mjs';
export const newState=()=>({sessions:[],views:[],documents:[],audit:[],nextDoc:21000000,failNext:false});
export function publicWorkspaceView(view){
  if(view?.source!=='dataset')return view;
  const {owner,datasetOwner,importedBy,...publicView}=view;
  return publicView;
}
export function snapshot(client,state,clients=fixtures,sourceScope=client.profile.id){
  const profile=client.profile;
  const documents=[...client.documents,...state.documents].filter(d=>d.attributes.length).map(unpack).sort((a,b)=>b.date.localeCompare(a.date)||b.id-a.id);
  return {client:profile,companies:Object.values(clients).map(x=>({id:x.profile.id,name:x.profile.name})),
    accounts:profile.accounts.map(account=>({account,balance:accountBalance(client,state,account)})),
    documents,parties:client.counterparties,sessions:state.sessions.map(({id,title,messages})=>({id,title,count:messages.length})),
    views:state.views.map(v=>publicWorkspaceView(materialize(state,v))),deletedViewIds:state.deletedViewIds??[],
    sources:catalog.map(s=>({...s,configured:configuredSource(s.id,sourceScope)})),templates,audit:state.audit.slice(-180).reverse(),failNext:state.failNext};
}
const safeText=(s,max=150)=>typeof s==='string' && s.trim().length>0 && s.length<=max;
export function validateView(title,columns){
  requireThat(safeText(title,70)&&Array.isArray(columns)&&columns.length>0&&columns.length<=10&&columns.every(x=>safeText(x,48))&&new Set(columns.map(s=>s.trim())).size===columns.length,'Введите название и от 1 до 10 разных колонок.');
}
export function changeView(state,body){
  const {action,id}=body;
  if(action==='query')return queryWorkspace(state,body);
  if(action==='previewChange'){
    const operation=prepareViewOperation(state,body);
    const proposals=(state.viewChanges??={});
    proposals[operation.id]=operation;
    for(const old of Object.keys(proposals).slice(0,-128))delete proposals[old];
    return operation;
  }
  if(action==='confirmChange'){
    const proposals=state.viewChanges??{};
    requireThat(typeof id==='string'&&Object.hasOwn(proposals,id),'Предпросмотр уже закрыт или недоступен.',409);
    const proposal=proposals[id];
    if(proposal.completed){
      if(proposal.deleted)return {id:proposal.resultId,deleted:true};
      const previous=state.views.find(view=>view.id===proposal.resultId);
      requireThat(previous,'Изменённое представление уже удалено.',409);return previous;
    }
    const result=applyViewOperation(state,proposal);
    proposals[id]={completed:true,resultId:result.id,deleted:Boolean(result.deleted)};return result;
  }
  if(action==='sourceVisibility'){
    const view=state.views.find(v=>v.id===id);
    requireThat(view&&catalog.some(s=>s.id===view.source),'Источник не найден.',404);
    requireThat(typeof body.visible==='boolean','Укажите видимость.');
    view.hiddenFromViews=!body.visible;
    return {id,visible:body.visible};
  }
  if(action==='import')return demoSource(state,body.source);
  if(action==='create'){
    validateView(body.title,body.columns);ensureNewTitle(state,body.title);
    const v={id:randomUUID(),title:body.title.trim(),columns:body.columns.map(x=>x.trim()),rows:[],source:'custom'};
    v.layout=layoutFor(body.layout?.type,body.layout?.column,v.columns);
    state.views.push(v);event(state,null,'view.created',{target:v.id});return v;
  }
  const v=state.views.find(x=>x.id===id);
  requireThat(v,'Представление не найдено.',404);
  requireThat(!v.readOnly,'Это представление обновляется из источника.',409);
  let ledger,digest;
  if(action==='row'){
    if(body.requestId!==undefined){
      requireThat(typeof body.requestId==='string'&&/^[\w-]{1,80}$/u.test(body.requestId),'Неверный идентификатор изменения.');
      ledger=(state.viewRowRequests??={});
      digest=createHash('sha256').update(JSON.stringify([id,body.rowId||null,body.cells])).digest('hex');
      if(Object.hasOwn(ledger,body.requestId)){
        requireThat(ledger[body.requestId]===digest,'Этот идентификатор уже использован для другой записи.',409);
        return v;
      }
    }
    validateCells(v,body.cells);
    if(body.rowId){
      const row=v.rows.find(r=>r.id===body.rowId);requireThat(row,'Строка не найдена.',404);row.cells=body.cells;
    }else v.rows.push({id:randomUUID(),cells:body.cells});
    if(ledger)Object.defineProperty(ledger,body.requestId,{value:digest,enumerable:true,configurable:true});
  }else if(action==='removeRow'){
    requireThat(v.rows.some(r=>r.id===body.rowId),'Строка не найдена.',404);
    v.rows=v.rows.filter(r=>r.id!==body.rowId);
  }else requireThat(false,'Неизвестное действие.');
  v.revision=(v.revision??0)+1;
  event(state,null,'view.'+action,{target:v.id});return v;
}
