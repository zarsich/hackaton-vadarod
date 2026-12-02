// Owner-uploaded dataset imports: private drafts, a revisioned preview token, and an
// explicit confirmation that materialises a read-only workspace view. Every decision is
// local and derived from typed metadata; uploaded cells, headers and sheet names never
// leave the process and are never interpreted as instructions.
import {createHash,randomUUID} from 'node:crypto';
import {requireThat} from '../errors.mjs';
import {event} from '../../bank.mjs';
import {foldWorkspace as fold} from '../workspace-language.mjs';
import {datasetLimits} from './limits.mjs';
import {readCsv,decodeText,checkDecodedText} from './csv.mjs';
import {readXlsx} from './xlsx.mjs';
import {buildTable,validateCells} from './table.mjs';
import {toIsoDate} from './types.mjs';
import {columnFromText,interpretDatasetTurn,datasetChatAnswer} from './agent.mjs';

const digest=value=>createHash('sha256').update(value).digest('hex');
const now=()=>Date.now();
const tokenId=seed=>'pv_'+digest(seed).slice(0,24);
const isoNow=()=>new Date().toISOString();
const visibleSheets=draft=>draft.sheets.filter(sheet=>!sheet.hidden);
// Request receipts are keyed by requestId alone within an owner/session scope, so a
// retry after commit can replay without needing the (now deleted) draft.
const receiptKey=(kind,owner,sessionId,requestId)=>JSON.stringify([kind,owner,sessionId??null,requestId]);

// ---------------------------------------------------------------- recognition
export function datasetExtension(name){
  return /\.(csv|xlsx)$/iu.exec(String(name??''))?.[1]?.toLowerCase()??null;
}

export function itemWord(count,kind='rows'){
  const singular=count%10===1&&count%100!==11,plural=count%10>=2&&count%10<=4&&!(count%100>=12&&count%100<=14);
  const forms={rows:['строка','строки','строк'],columns:['колонка','колонки','колонок'],sheets:['лист','листа','листов']}[kind]??['столбец','столбца','столбцов'];
  return singular?forms[0]:plural?forms[1]:forms[2];
}
export const previewLine=draft=>draft.table.rows.length+' '+itemWord(draft.table.rows.length)+' и '+
  draft.table.columns.length+' '+itemWord(draft.table.columns.length,'columns');

// ---------------------------------------------------------------- private state
export function datasetState(state){
  const datasets=state.datasets??={};
  datasets.drafts??={};datasets.requests??={};
  for(const [id,draft] of Object.entries(datasets.drafts))if(draft.expires<=now())delete datasets.drafts[id];
  for(const [key,receipt] of Object.entries(datasets.requests))if(receipt.createdAt+datasetLimits.pendingTtlMs<now())delete datasets.requests[key];
  return datasets;
}
// Decoded cell text that a parsed upload would store, across every sheet.
function bufferTextChars(buffer){
  let count=0;
  for(const rows of Object.values(buffer.sheetRows??{}))
    for(const row of rows)for(const cell of row)
      count+=String(cell&&typeof cell==='object'&&'value' in cell?cell.value:cell??'').length;
  return count;
}
// Text already held by an owner's drafts (all parsed sheets, not only the loaded one), so a
// draft that is waiting for a sheet choice still counts fully.
const draftTextChars=drafts=>drafts.reduce((sum,item)=>sum+bufferTextChars(item.buffer??{}),0);

// Removing a draft also drops its upload receipt so a retried upload is not treated as a
// still-pending import; confirm receipts and saved views are never touched here.
function discardDraft(datasets,draft){
  if(!draft)return 0;
  delete datasets.drafts[draft.id];
  for(const [key,receipt] of Object.entries(datasets.requests))
    if(receipt.draftId===draft.id)delete datasets.requests[key];
  return 1;
}
const draftsOf=(datasets,{owner,sessionId})=>Object.values(datasets.drafts)
  .filter(draft=>draft.owner===owner&&draft.sessionId===sessionId)
  .sort((a,b)=>a.createdAt-b.createdAt);

export function datasetDraft(state,{owner,sessionId,draftId,tokenOnly}={}){
  const datasets=datasetState(state);
  // The client echoes only the current preview token from the card. Draft ids are private
  // bookkeeping and are accepted only by internal callers (tokenOnly is false for those).
  const byId=tokenOnly?null:datasets.drafts[draftId];
  const draft=typeof draftId!=='string'?null
    :byId??Object.values(datasets.drafts).find(item=>item.token===draftId&&item.owner===owner&&item.sessionId===sessionId)??null;
  if(draft&&draft.owner===owner&&draft.sessionId===sessionId)return draft;
  // An unknown preview token for a session that still has drafts is a stale card, not a
  // missing draft: the client should refresh the preview instead of re-uploading.
  requireThat(!draftsOf(datasets,{owner,sessionId}).length,'Предпросмотр устарел. Откройте свежий и подтвердите ещё раз.',409);
  requireThat(false,'Черновик импорта не найден или истёк. Загрузите файл ещё раз.',404);
}

// ---------------------------------------------------------------- parsing
function parseUpload(name,bytes){
  const extension=datasetExtension(name);
  requireThat(extension,'Прикрепите файл CSV или XLSX.',415);
  requireThat(bytes.length>0,'Файл пуст.',422);
  requireThat(bytes.length<=datasetLimits.maxBytes,'Файл должен быть не больше 5 МБ.',413);
  if(extension==='csv'){
    const {text,encoding}=decodeText(bytes);
    checkDecodedText(text);
    const {rows,delimiter}=readCsv(text);
    // Parse strictly now: a broken file is rejected on upload, not at confirmation.
    buildTable(rows,{textChars:{count:0}});
    const id='1';
    return {kind:'csv',encoding,delimiter,sheets:[{id,name:name.replace(/\.[^.]+$/u,'')||'CSV',hidden:false}],sheetRows:{[id]:rows}};
  }
  const book=readXlsx(bytes);
  requireThat(book.sheets.some(sheet=>!sheet.hidden),'В книге нет видимых листов.',422);
  // Rows are resolved for every visible sheet up front so the draft stays serialisable.
  // All sheets share one decoded-text budget, so a book cannot multiply the stored text
  // by repeating shared strings or duplicating values across many sheets.
  const sheets=book.sheets.map(({id,name:sheetName,hidden})=>({id,name:sheetName,hidden}));
  const sheetRows={};
  const textChars={count:0};
  for(const sheet of sheets)if(!sheet.hidden)sheetRows[sheet.id]=book.rowsFor(sheet,textChars).map(row=>row.map(cell=>cell.value));
  return {kind:'xlsx',sheets,sheetRows};
}

function loadSheet(draft,sheetId){
  const sheet=draft.buffer.sheets.find(item=>item.id===sheetId);
  requireThat(sheet,'Лист не найден в этом файле.',404);
  // Hidden sheets are never offered and never loadable.
  requireThat(!sheet.hidden,'Этот лист скрыт в файле и не может быть выбран.',422);
  const rows=draft.buffer.sheetRows?.[sheetId];
  requireThat(Array.isArray(rows),'Не удалось прочитать лист. Загрузите файл ещё раз.',422);
  return {sheet,table:buildTable(rows,{textChars:{count:0}})};
}

// ---------------------------------------------------------------- presentation
function presentationFor(draft){
  const {viewType,groupColumn,title}=draft;
  if(viewType===undefined)return {viewType:null,groupColumn:null,title,ready:false,state:'needsLayout'};
  if(viewType===null)return {viewType:null,groupColumn:null,title,ready:false,state:'needsLayout'};
  if(viewType==='table')return {viewType:'table',groupColumn:null,title,ready:true,state:'ready'};
  const column=draft.table?.columns.find(item=>fold(item.name)===fold(groupColumn??'')&&(viewType!=='calendar'||item.type==='date'));
  if(!column)return {viewType,groupColumn:null,title,ready:false,state:'needsColumn'};
  return {viewType,groupColumn:column.name,title,ready:true,state:'ready'};
}
function rerender(draft){
  draft.pending=presentationFor(draft);
  draft.updatedAt=isoNow();
  return draft.pending;
}
function rotate(draft){
  draft.revision=(draft.revision??0)+1;
  draft.token=tokenId(JSON.stringify([draft.id,draft.sheetId??'',draft.revision]));
  return draft.token;
}

export function previewCard(draft){
  const pending=draft.pending??{};
  return {kind:'datasetPreview',id:draft.token,name:draft.name,
    // Hidden sheets are never offered: they cannot be selected or confirmed.
    sheets:visibleSheets(draft).map(sheet=>({id:sheet.id,name:sheet.name})),
    sheetId:draft.sheetId,
    columns:draft.table?draft.table.columns.map(column=>({name:column.name,type:column.type})):[],
    rows:draft.table?draft.table.rows.slice(0,datasetLimits.previewRows).map(cells=>cells.slice()):[],
    rowCount:draft.table?draft.table.rows.length:0,
    viewType:pending.viewType??null,groupColumn:pending.groupColumn??null,
    title:pending.title??draft.title,ready:Boolean(pending.ready),state:pending.state??'needsSheet'};
}
const previewReply=(draft,content)=>({content,card:previewCard(draft)});

function sheetPrompt(draft){
  const choices=visibleSheets(draft).map((sheet,index)=>(index+1)+'. '+sheet.name);
  const card=previewCard(draft);
  return {content:'В файле '+itemWord(visibleSheets(draft).length,'sheets')+' '+visibleSheets(draft).length+': '+choices.join(', ')+
    '. Выберите лист, чтобы увидеть данные.',
  card:{...card,ready:false,state:'needsSheet',choices:visibleSheets(draft).map(sheet=>({id:sheet.id,name:sheet.name}))}};
}

function askLayout(draft){
  const columns=draft.table.columns;
  const dates=columns.filter(column=>column.type==='date').map(column=>column.name);
  const groups=columns.filter(column=>['string','boolean'].includes(column.type)).map(column=>column.name);
  if(draft.pending?.state==='needsColumn'){
    const agenda=draft.pending.viewType==='calendar';
    const names=agenda?dates:columns.map(column=>column.name);
    return previewReply(draft,names.length?'Укажите колонку для '+(agenda?'календаря':'группировки')+': '+names.join(', ')+'.':
      'В листе нет распознаваемой колонки с датами. Можно создать таблицу или доску.');
  }
  const options=['таблица'];
  if(dates.length)options.push('календарь'+(dates.length===1?' по «'+dates[0]+'»':' по датам'));
  if(groups.length)options.push('доска по колонке');
  return previewReply(draft,'Данные прочитаны: '+previewLine(draft)+'. Выберите вид: '+options.join(', ')+'.');
}

// First reply after an upload: either a sheet prompt or a layout question. The card is
// always a preview so the client can render the dataset card immediately.
export function uploadReply(state,draft){
  if(draft.table)return rerender(draft).ready
    ?previewReply(draft,'Данные прочитаны: '+previewLine(draft)+'. Подтвердите сохранение или выберите другой вид.')
    :askLayout(draft);
  return previewReply(draft,'Файл «'+draft.name+'» прочитан. Выберите лист, чтобы увидеть данные.');
}

// ---------------------------------------------------------------- upload
export function storeDataset(state,{owner,sessionId,name,bytes,requestId}){
  const datasets=datasetState(state);
  name=String(name??'');
  const body=Buffer.isBuffer(bytes)?bytes:Buffer.from(bytes);
  const hash=digest(Buffer.concat([Buffer.from(name,'utf8'),Buffer.from([0]),body]));
  // Replay is scoped to this session and file, so unrelated uploads never collide.
  const replayKey=receiptKey('upload',owner,sessionId,requestId);
  const prior=datasets.requests[replayKey];
  if(prior){
    requireThat(prior.hash===hash,'Этот идентификатор уже использован для другого файла.',409);
    const previous=datasets.drafts[prior.draftId];
    if(previous)return {draft:previous,replayed:true};
    // The draft was already saved or expired; a retried upload never creates a second one.
    requireThat(false,'Этот файл уже сохранён или ожидает подтверждения в другом запросе.',409);
  }
  const allDrafts=Object.values(datasets.drafts);
  let draft=allDrafts.find(item=>item.owner===owner&&item.sessionId===sessionId&&item.hash===hash);
  const buffer=draft?.buffer??parseUpload(name,body);
  // Keep the total stored text per owner bounded, so parallel uploads cannot grow SQLite.
  if(!draft){
    const ownText=bufferTextChars(buffer);
    requireThat(draftTextChars(allDrafts.filter(item=>item.owner===owner))+ownText<=datasetLimits.maxTextCharsPerOwner,
      'Слишком много текста в импортированных файлах. Сохраните или удалите черновики.',429);
    requireThat(allDrafts.length<datasetLimits.maxWorkspaceDrafts&&draftTextChars(allDrafts)+ownText<=datasetLimits.maxWorkspaceDraftChars,
      'В рабочем пространстве слишком много черновиков импорта. Сохраните или отмените старые черновики.',429);
    requireThat(draftsOf(datasets,{owner,sessionId}).length<datasetLimits.maxDraftsPerSession,'В этом чате уже много черновиков. Сохраните данные или повторите позже.',429);
    // The per-owner quota spans every session that owner has used.
    requireThat(allDrafts.filter(item=>item.owner===owner).length<datasetLimits.draftsPerOwner,
      'Слишком много черновиков импорта.',429);
    draft={id:randomUUID(),owner,sessionId,name,hash,createdAt:now(),expires:0,revision:0,token:null,
      sheets:[],sheetId:null,table:null,buffer:null,
      title:name.replace(/\.[^.]+$/u,'').trim().slice(0,datasetLimits.maxTitleChars)||'Импорт данных',
      viewType:undefined,groupColumn:null,pending:null,uploadRequestId:requestId};
    datasets.drafts[draft.id]=draft;
  }
  draft.expires=now()+datasetLimits.draftTtlMs;
  draft.buffer=buffer;
  draft.sheets=buffer.sheets.map(({id,name:sheetName,hidden})=>({id,name:sheetName,hidden}));
  const visible=visibleSheets(draft);
  const keep=draft.sheetId&&visible.some(sheet=>sheet.id===draft.sheetId)?draft.sheetId:null;
  if(keep&&draft.table){
    const {table}=loadSheet(draft,keep);
    draft.table=table;rerender(draft);
  }else if(visible.length>1){
    // Several sheets: never pick one silently, even on the first upload.
    draft.sheetId=null;draft.table=null;
    draft.pending={viewType:null,groupColumn:null,title:draft.title,ready:false,state:'needsSheet'};
  }else{
    draft.sheetId=visible[0].id;
    const {table}=loadSheet(draft,draft.sheetId);
    draft.table=table;rerender(draft);
  }
  rotate(draft);
  Object.defineProperty(datasets.requests,replayKey,{value:{createdAt:now(),draftId:draft.id,hash},enumerable:true,configurable:true,writable:true});
  return {draft,replayed:false};
}

function selectSheet(draft,sheetId){
  const {sheet,table}=loadSheet(draft,sheetId);
  draft.sheetId=sheet.id;draft.table=table;
  // A layout requested before the sheet was chosen applies now that columns are known.
  if(draft.requestedLayout){
    draft.viewType=draft.requestedLayout.viewType;
    const mentioned=draft.requestedLayout.groupColumn;
    const dateColumns=table.columns.filter(column=>column.type==='date');
    draft.groupColumn=mentioned?columnFromText(draft,mentioned):draft.viewType==='calendar'&&dateColumns.length===1?dateColumns[0].name:null;
    if(draft.requestedLayout.title)draft.title=draft.requestedLayout.title;
    draft.requestedLayout=null;
    const pending=rerender(draft);
    if(!pending.ready)return {sheet,pending};
    return {sheet,pending};
  }
  rerender(draft);
  return {sheet,pending:draft.pending};
}

// ---------------------------------------------------------------- actions
export function datasetAction(state,{owner,sessionId,draftId,requestId,action,sheetId}){
  // A retried confirmation replays the committed view even though its draft is gone.
  const committed=datasetState(state).requests[receiptKey('confirm',owner,sessionId,requestId)];
  if(action==='confirm'&&committed)return {reply:confirmDataset(state,{owner,sessionId,draft:null,requestId,expected:null})};
  // Actions act only on the current preview token: the draft id is never accepted here.
  const draft=datasetDraft(state,{owner,sessionId,draftId,tokenOnly:true});
  if(action==='selectSheet'){
    requireThat(typeof sheetId==='string'&&sheetId,'Выберите лист файла.',400);
    const {sheet}=selectSheet(draft,sheetId);
    rotate(draft);
    return {reply:previewReply(draft,'Лист «'+sheet.name+'»: '+previewLine(draft)+'. '+
      (draft.pending.ready?'Проверьте данные и подтвердите сохранение.':'Выберите вид перед сохранением.'))};
  }
  requireThat(action==='confirm','Неизвестное действие импорта.',400);
  // The client must present the current preview token; any other value is a stale card.
  requireThat(draftId===draft.token,'Предпросмотр устарел. Откройте свежий и подтвердите ещё раз.',409);
  return {reply:confirmDataset(state,{owner,sessionId,draft,requestId,expected:draft.token})};
}

export function confirmDataset(state,{owner,sessionId,draft,requestId,expected}){
  const datasets=datasetState(state);
  const key=receiptKey('confirm',owner,sessionId,requestId);
  const done=datasets.requests[key];
  // A committed requestId always replays, even after its draft was deleted.
  if(done){
    const view=state.views.find(item=>item.id===done.viewId);
    requireThat(view,'Импортированное представление удалено.',409);
    requireThat(!draft?.hash||done.hash===draft.hash,'Идентификатор уже использован для другого импорта.',409);
    return confirmReply(view);
  }
  requireThat(draft,'Черновик импорта не найден или истёк. Загрузите файл ещё раз.',404);
  requireThat(draft.owner===owner&&draft.sessionId===sessionId,'Черновик импорта не найден или истёк. Загрузите файл ещё раз.',404);
  // The preview token rotates on every new preview; an older token can never confirm.
  requireThat(expected===draft.token,'Предпросмотр устарел. Откройте свежий и подтвердите ещё раз.',409);
  requireThat(draft.table&&draft.pending?.ready,'Выберите лист и вид таблицы, затем подтвердите сохранение.',409);
  const {viewType,groupColumn,title:preparedTitle}=draft.pending;
  let dateIndex=-1;
  if(viewType==='calendar'||viewType==='group'){
    const index=draft.table.columns.findIndex(column=>fold(column.name)===fold(groupColumn??''));
    requireThat(index>=0,viewType==='calendar'?'Выберите колонку с датами.':'Выберите колонку группировки из файла.',409);
    if(viewType==='calendar'){
      requireThat(draft.table.rows.some(row=>toIsoDate(row[index])),'В выбранной колонке нет распознаваемых дат. Календарь можно собрать только по датам.',409);
      dateIndex=index;
    }
  }
  requireThat(draft.table.rows.length<=datasetLimits.maxRowsPerView,'В файле слишком много строк для одного представления.',413);
  const own=state.views.filter(view=>view.source==='dataset'&&view.owner===owner);
  const all=state.views.filter(view=>view.source==='dataset');
  const usedRows=all.reduce((sum,view)=>sum+view.rows.length,0);
  const usedCells=all.reduce((sum,view)=>sum+view.rows.length*view.columns.length,0);
  const lengthOf=cells=>cells.reduce((sum,value)=>sum+value.length,0);
  const savedText=all.reduce((sum,view)=>sum+view.rows.reduce((total,row)=>total+lengthOf(row.cells),0),0);
  const addedText=draft.table.rows.reduce((sum,cells)=>sum+lengthOf(cells),0);
  requireThat(own.length<datasetLimits.maxViewsPerOwner,'Достигнут лимит импортированных представлений.',429);
  requireThat(usedRows+draft.table.rows.length<=datasetLimits.maxRowsPerOwner,'Превышен общий лимит строк импортированных данных.',429);
  requireThat(usedCells+draft.table.rows.length*draft.table.columns.length<=datasetLimits.maxCellsPerOwner,'Превышен общий объём импортированных данных.',429);
  requireThat(savedText+addedText<=datasetLimits.maxWorkspaceTextChars,'Превышен лимит текста сохранённых импортов в рабочем пространстве.',429);
  // A session may own several views, so a used title gets a numbered suffix instead of failing.
  const title=newTitle(preparedTitle.trim(),state.views);
  const layout=viewType==='calendar'?{type:'agenda',column:groupColumn}
    :viewType==='group'?{type:'board',column:groupColumn}:{type:'table'};
  const view={id:randomUUID(),title,source:'dataset',origin:'file',
    owner,importedBy:{session:sessionId},
    columns:draft.table.columns.map(column=>column.name),
    columnTypes:draft.table.columns.map(column=>column.type),
    rows:draft.table.rows.map(cells=>({id:randomUUID(),cells:validateCells(cells)})),
    layout,readOnly:true,revision:1,importedAt:isoNow(),updatedAt:isoNow()};
  if(dateIndex>=0)view.dateColumn=groupColumn;
  state.views.push(view);
  datasets.requests[key]={createdAt:now(),viewId:view.id,hash:draft.hash};
  delete datasets.drafts[draft.id];
  event(state,null,'dataset.imported',{target:view.id,count:view.rows.length,layout:view.layout.type});
  return confirmReply(view);
}

function newTitle(title,views){
  const base=title.slice(0,datasetLimits.maxTitleChars);
  if(!views.some(view=>fold(view.title)===fold(base)))return base;
  for(let index=2;index<100;index++){
    const candidate=(base.slice(0,datasetLimits.maxTitleChars-4)+' '+index).trim();
    if(!views.some(view=>fold(view.title)===fold(candidate)))return candidate;
  }
  requireThat(false,'Слишком много представлений с названием «'+base+'». Переименуйте существующие.',409);
}

function confirmReply(view){
  return {content:'Сохранил «'+view.title+'»: '+view.rows.length+' '+itemWord(view.rows.length)+'. Данные открываются в рабочем пространстве.',
    reason:'Сохранение выполнено после подтверждения предпросмотра. Представление только для чтения.',
    card:{kind:'datasetImported',id:view.id,title:view.title,rowCount:view.rows.length,
      viewType:view.layout.type==='agenda'?'calendar':view.layout.type==='board'?'group':'table'}};
}

// ---------------------------------------------------------------- chat
// Words that only make sense next to a spreadsheet: file formats, sheet/column terms and
// explicit import verbs. Generic words like "файл", "таблица" or "представление" belong to
// ordinary workspace chats and must not be captured here.
const RELATED=/(?:^|[^\p{L}\d])(?:csv|xlsx|spreadsheet|tab-delimited)(?=$|[^\p{L}\d])|(?:импортируй|загрузи|прикрепи)\s+(?:этот\s+)?файл/iu;
// Views that came from a dataset import by this owner, newest first.
const importedViews=(state,owner)=>state.views.filter(view=>view.source==='dataset'&&view.owner===owner);
// A saved dataset view is company-shared through the workspace, but only an explicitly
// referenced id may reach another company user; inference stays limited to `owner`.
function findImportedView(state,workspaceViewId){
  if(typeof workspaceViewId!=='string'||!workspaceViewId)return null;
  return state.views.find(item=>item.id===workspaceViewId&&item.source==='dataset')??null;
}

export function isDatasetTurn(state,{owner,sessionId,text,draftId,workspaceViewId,contextViewId,datasetSession}){
  // The workspace initialises private dataset state lazily, so classify even before that.
  const datasets=datasetState(state);
  if(draftId&&draftsOf(datasets,{owner,sessionId}).some(draft=>draft.id===draftId))return true;
  // An explicitly supplied view may be company-shared; inference never looks past this owner.
  if(findImportedView(state,workspaceViewId))return true;
  const mine=draftsOf(datasets,{owner,sessionId});
  // Any pending upload in this session continues the import conversation, even before a
  // sheet is chosen.
  if(mine.length)return true;
  // After saving, the same chat keeps answering questions about its imported data.
  // A session that already imported a file answers follow-ups locally, even after its draft
  // is gone (the browser identity may differ per request, so the session marker decides).
  if(relatedQuestion(text)&&(datasetSession||findImportedView(state,contextViewId)))return true;
  return RELATED.test(String(text??'').toLowerCase());
}

// Question forms that a saved dataset view can answer locally (counts, columns).
const relatedQuestion=text=>/сколько\s+(?:строк|запис|значен)|какие\s+(?:колонки|поля|столбцы)|(?:число|количеств)\w*\s+(?:строк|запис)|what\s+columns|how\s+many\s+rows/iu.test(String(text??''));

function chatDraft(state,{owner,sessionId,text,draftId}){
  const datasets=datasetState(state);
  const mine=draftsOf(datasets,{owner,sessionId});
  if(draftId){const found=mine.find(draft=>draft.id===draftId);if(found)return found;}
  // Sheet selection needs the multi-sheet draft even before any table is loaded.
  const unselected=mine.filter(draft=>!draft.table);
  if(!draftId&&unselected.length===1&&/лист|sheet/iu.test(String(text??'')))return unselected[0];
  const byName=mine.filter(draft=>fold(text??'').includes(fold(draft.name)));
  if(byName.length===1)return byName[0];
  return mine.at(-1)??null;
}

function matchSheet(draft,label){
  if(label==null||label==='')return null;
  const visible=visibleSheets(draft);
  if(/^\d{1,3}$/u.test(String(label))&&visible[Number(label)-1])return visible[Number(label)-1];
  const target=fold(String(label));
  const exact=visible.find(sheet=>fold(sheet.name)===target);
  if(exact)return exact;
  const partial=visible.filter(sheet=>fold(sheet.name).startsWith(target)||target.startsWith(fold(sheet.name)));
  return partial.length===1?partial[0]:null;
}

export function datasetChat(state,{owner,sessionId,text,requestId,draftId,workspaceViewId,contextViewId,expected}){
  const datasets=datasetState(state);
  const draft=chatDraft(state,{owner,sessionId,text,draftId});
  if(!draft&&(relatedQuestion(text)||/^(?:покажи|открой|опиши|show)\s/iu.test(text))){
    const view=findImportedView(state,workspaceViewId??contextViewId)??importedViews(state,owner).findLast(item=>item.importedBy?.session===sessionId);
    if(view)return {reply:datasetChatAnswer({kind:'answer',answer:'describe'},{draft:null,views:[view]})};
  }
  const intent=interpretDatasetTurn({text,draft});
  try{
    if(intent.kind==='clarify'){
      if(draft?.table&&intent.viewType){
        draft.viewType=intent.viewType;draft.groupColumn=null;
        if(intent.title)draft.title=intent.title;
        rerender(draft);rotate(draft);
        return {reply:previewReply(draft,intent.message)};
      }
      return {reply:{content:intent.message,reason:'Уточнение перед импортом.'}};
    }
    if(intent.kind==='answer')
      return {reply:datasetChatAnswer(intent,{draft,views:state.views.filter(view=>view.source==='dataset'&&view.owner===owner)})};
    if(intent.kind==='cancel'){
      // Delete the pending draft outright so nothing can be confirmed afterwards.
      const removed=draft?discardDraft(datasets,draft):0;
      return {reply:{content:removed?'Отменил подготовку. Файл не сохранён.':'Нечего отменять: активного импорта нет.',
        reason:'Подтверждение не выполнялось.',...(removed&&{card:{kind:'datasetCancelled',id:draft.token}})}};
    }
    if(!draft)return {reply:{content:'Прикрепите файл CSV или XLSX к сообщению, и я подготовлю данные к сохранению.',reason:'Импорт начинается с файла.'}};
    if(intent.kind==='selectSheet'){
      const target=matchSheet(draft,intent.label);
      requireThat(target,'Такого листа нет в файле. Выберите один из показанных.',409);
      const {sheet}=selectSheet(draft,target.id);
      rotate(draft);
      return {reply:previewReply(draft,'Лист «'+sheet.name+'»: '+previewLine(draft)+'. '+
        (draft.pending.ready?'Проверьте данные и подтвердите сохранение.':'Выберите вид перед сохранением.'))};
    }
    if(!draft.table){
      // Record the requested layout so "Создай таблицу" + sheet choice can finish in one go.
      const wanted=interpretDatasetTurn({text,draft:null});
      if(wanted.kind==='layout')draft.requestedLayout=wanted;
      return {reply:sheetPrompt(draft)};
    }
    if(intent.kind==='layout'){
      if(intent.viewType===null)return {reply:previewReply(draft,'Данные готовы: '+previewLine(draft)+'. Подтвердите сохранение или выберите другой вид.')};
      draft.viewType=intent.viewType;
      draft.groupColumn=intent.groupColumn;
      if(intent.title)draft.title=intent.title;
      const pending=rerender(draft);
      if(!pending.ready)return {reply:askLayout(draft)};
      rotate(draft);
      const what=pending.viewType==='calendar'?'календарь по «'+pending.groupColumn+'»':pending.viewType==='group'?'доску по «'+pending.groupColumn+'»':'таблицу';
      return {reply:previewReply(draft,'Подготовил '+what+': '+previewLine(draft)+'. Подтвердите сохранение.')};
    }
    if(intent.kind==='confirm'){
      if(expected==null)return {reply:previewReply(draft,'Сверьте актуальный предпросмотр и нажмите «Создать представление».')};
      return {reply:confirmDataset(state,{owner,sessionId,draft,requestId,expected})};
    }
    if(intent.kind==='select')return {reply:previewReply(draft,'Данные готовы: '+previewLine(draft)+'. Нажмите «Создать представление» для сохранения.')};
    return {reply:draft.pending?.ready?previewReply(draft,'Данные готовы: '+previewLine(draft)+'. Подтвердите сохранение или выберите другой вид.'):askLayout(draft)};
  }catch(error){
    // A failed chat step leaves the draft untouched so it can be retried or confirmed again.
    if(!Number.isInteger(error.status)||error.status<400||error.status>=500)throw error;
    return {reply:{content:error.message,reason:'Шаг остановлен, данные не сохранены.'}};
  }
}
