import {randomUUID} from 'node:crypto';
import {asOf,bank,event,money,amounts} from '../bank.mjs';
import {catalog,cents,demoSource,materialize,normalized,templateFor,validateCells,matchesFilter,ensureNewTitle} from './business-sources.mjs';
import {add,shiftDay} from './analytics/shared.mjs';
import {normalizeMockBankSnapshot} from './analytics/mock-bank-adapter.mjs';
import {readExecutedHistory} from './chat-finance.mjs';
import {extractCells,resolveTitle,splitWorkspaceClauses,stripQuotes} from './workspace-language.mjs';
import {orderRows,selectionEdit} from './workspace-query.mjs';
import {changeView} from '../workspace.mjs';
import {applyViewOperation,prepareViewOperation} from './workspace-view-operations.mjs';
import {registryPreview,collectFinancialSources,potentialCrmReceipts} from './business-financial-sources.mjs';

const aliases={bitrix:/битрикс|bitrix|\bcrm\b|сделк/iu,onec:/1[сc]|\berp\b/iu,bi:/\bbi\b|план.факт/iu};
const quoted=text=>text.match(/[«“"]([^»”"]+)[»”"]/)?.[1];
const format=n=>money(n/100)+' BYN';
const sourceKey=text=>Object.keys(aliases).find(k=>aliases[k].test(text));
const create=/созда[йть]|создай|заведи|хочу (?:вести|видеть|управлять|учитывать|отслеживать)|начать вести|настро[йи]|create|manage/iu;
const read=/^(?:(?:можешь|можно|пожалуйста)\s+)?(?:покаж|показать|сколько|суммируй|сумма по|посчитай|список|найди|выборк|открой|какие|что (?:у (?:нас|меня) |есть )?в |проанализируй|show|count|list)/iu;
const refine=/^(?:оставь только|добавь (?:еще )?условие|отсортируй|сортируй|покажи обновленную выборку)/u;
const rowCommand=/^(?:добавь|запиши|внеси|add)\s/iu;
const rowCorrection=/^(?:поставщик тот же|(?:поменяй|измени|исправь)\s|ответственн\S*\s+оставь|добавь срок)/u;
const listViews=/^(?:покажи|открой|перечисли|какие|список)\s+(?:(?:мои|все|есть|доступные)\s+)*(?:таблиц\p{L}*|представлен\p{L}*)[.!?]*$/u;
const nameReply=/^(?:назови(?: его| ее)?|название)\s+/u;
const manageView=/^(?:переименуй\s|удали\s+(?:(?:эту|это)\s+)?(?:таблиц|представлен)|измени фильтр|убери условие|добавь сортировку)/u;
export function businessCommand(text,state,session){
  const s=normalized(text);
  if(/^(?:почему|объясни|why|explain)/u.test(s))return null;
  if(/^(?:учитывай|учти|подключи)\s+.*(?:таблиц|реестр|представлен|[«“"]).*(?:финансов|прогноз)/iu.test(s))return 'financialRegistry';
  if(session?.lastQuery&&/^(?:учти|учитывай|включи)\s+.*обязательств.*прогноз/u.test(s))return 'financialRegistry';
  if(session?.lastQuery&&/^(?:вернись|вернемся)\s+к\s+(?:таблиц|реестр)/u.test(s))return 'refine';
  if(session?.lastQuery&&/^(?:покажи|открой)\s+все\s+(?:записи|строки)/u.test(s))return 'read';
  if(session?.lastQuery&&/^(?:какая|каков|сколько|посчитай|суммируй).{0,25}(?:общая|итого|всего).{0,15}сумм/u.test(s))return 'refine';
  if(/сводк\S*\s+(?:по\s+)?бизнес|обзор бизнес|business brief|хватит.*(?:по счетам из|из 1[сc]|по календарю)/iu.test(s))return 'brief';
  if(/^(?:подключи|подключить|connect)\s/iu.test(s))return 'connect';
  if(/^(?:сохрани|сохранить|закрепи|save)\s+(?:как\s+|.*(?:выборк|представлен|фильтр|view))/iu.test(s)||session?.businessNaming&&nameReply.test(s))return 'save';
  if(manageView.test(s))return 'viewChange';
  if(listViews.test(s))return 'list';
  if(session?.lastQuery&&refine.test(s))return 'refine';
  if(/^(?:добавь|добавить|add)\s+(?:новую?\s+)?(?:колонк|поле|столбец|column)/iu.test(s))return 'extend';
  if(/^(?:удали|убери)\s+(?:запись|строку)/u.test(s))return 'removeRow';
  if(/^(?:измени|исправь|обнови)\s+(?:запись|строку)/u.test(s))return 'updateRow';
  const named=resolveTitle(text,state?.views??[]);
  if(rowCommand.test(s)&&(/запись|строк|сотрудник|обязательств|заказ|закуп|\sв\s|row/iu.test(s)||named.length))return 'row';
  if(session?.pending?.kind!=='payment'&&!session?.financialScenario&&rowCorrection.test(s)){
    if(session?.pending?.kind==='entry'||session?.businessDraft)return 'row';
    if(session?.lastQuery?.selectedRowId&&/^(?:поменяй|измени|исправь)\s/u.test(s))return 'updateRow';
    if(session?.lastEntry)return 'row';
  }
  const subject=sourceKey(text)||templateFor(text)||/таблиц|представлен|доск|календар|view|board/i.test(text)||named.length;
  if(create.test(s)&&subject)return 'create';
  if(read.test(s)&&subject&&!/(?:найди|покажи) (?:последний )?платеж/iu.test(s))return 'read';
  if(/^(?:покажи|найди|какие|сколько|что у меня)(?!\p{L})/u.test(s) &&
      !/платеж|остаток|прогноз|кассовый разрыв/u.test(s) && resolveCellViews(text,state).length)return 'read';
  if((session?.businessEntry||session?.businessDraft) && !/^(?:перев|повтори|оплати|баланс|прогноз|почему|хватит|могу ли)/iu.test(s)){
    const pendingView=state?.views.find(v=>v.id===(session.businessDraft?.viewId??session.businessEntry));
    if(/[|;]/.test(s)||Object.keys(extractCells(text,pendingView?.columns??[],asOf).values).length)return 'row';
  }
  return null;
}
function findViews(state,text,session,readValues=false){
  const template=templateFor(text),key=sourceKey(text);
  const named=resolveTitle(text,state.views);
  if(named.length)return named;
  const explicitTitle=text.match(/(?:^|\s)(?:в таблицу|в таблице|в представление|таблицу|представление|в)\s+[«“"]([^»”"]+)[»”"]/iu);
  if(explicitTitle)return [];
  if(template||key)return state.views.filter(v=>(key&&v.source===key)||(template&&(v.template===template.key||v.title===template.title)));
  if(readValues){
    const matches=resolveCellViews(text,state);
    if(matches.length)return matches;
  }
  const source=session.businessDraft?.viewId??session.businessEntry??session.lastQuery?.viewId??session.lastQuery?.sourceId??
    session.workspaceViewId??session.lastEntry?.viewId;
  const contextual=state.views.filter(v=>v.id===source);
  return contextual;
}
function resolveCellViews(text,state){
  if(!state)return [];
  return state.views.filter(raw=>{
    const view=materialize(state,raw);
    const result=selectionEdit(text,view);
    return !result.error&&result.filters.length>0&&view.rows.some(row=>result.filters.every(filter=>matchesFilter(view,row,filter)));
  });
}
function viewChange(state,session,text,answer,replacePending){
  const s=normalized(text);
  const rename=text.match(/^переименуй\s+(.+?)\s+в\s+(.+)$/iu);
  const filter=text.match(/^измени фильтр\s+(.+?)\s+на\s+(.+)$/iu);
  const remove=text.match(/^удали\s+(?:таблицу|представление)\s+(.+)$/iu);
  const operation=rename?'rename':/^удали\s/u.test(s)?'delete':'filters';
  const name=rename?.[1]??filter?.[1]??remove?.[1];
  const views=name?resolveTitle(name,state.views):state.views.filter(v=>v.id===(session.workspaceViewId??session.lastQuery?.viewId));
  if(views.length!==1)return answer('Укажите точное название таблицы или представления.','Цель изменения должна быть однозначной.');
  const view=views[0],input={operation,id:view.id};
  if(rename)input.title=rename[2].trim().replace(/^[«“"]|[»”"]$/gu,'');
  if(operation==='filters'){
    if(!view.query)return answer('Фильтры можно менять у сохранённого представления.','Сначала сохраните выборку из таблицы.');
    const displayed=materialize(state,view);
    let query={filters:view.query.filters,sort:view.query.sort};
    if(filter){
      const parsed=selectionEdit('Добавь условие '+filter[2],displayed,{continuation:true});
      if(parsed.error||!parsed.filters.length)return answer(parsed.error??'Уточните условие.','Фильтры сохранены.');
      query={...query,filters:parsed.filters};
    }else if(/^добавь сортировку/u.test(s)){
      const sort=selectionEdit(text.replace(/^добавь сортировку/iu,'Отсортируй'),displayed).sort;
      if(!sort)return answer('Укажите существующую колонку для сортировки.','Фильтры сохранены.');
      query={...query,sort};
    }else{
      const term=s.match(/^убери условие по\s+(.+)$/u)?.[1];
      const pattern=term?.replace(/[ауея]$/u,'');
      const matching=query.filters.filter(item=>normalized(item.column).replace(/[ауея]$/u,'')===pattern||
        pattern?.startsWith('ответственн')&&normalized(item.column).startsWith('ответственн'));
      if(matching.length!==1)return answer('Укажите колонку с одним действующим условием.','Фильтры сохранены.');
      query={...query,filters:query.filters.filter(item=>item!==matching[0])};
    }
    input.query=query;
  }
  const proposal=prepareViewOperation(state,input);
  if(proposal.blocked)return answer('Таблица «'+view.title+'» содержит '+proposal.rowCount+' записей. Сначала удалите зависимые представления.',
    'Зависимые представления: '+proposal.dependents.join(', ')+'.',proposal);
  replacePending();session.pending=proposal;
  const verb={rename:'Переименовать',delete:'Удалить',filters:'Изменить фильтры для'}[operation];
  return answer(verb+' «'+view.title+'»?',
    operation==='delete'?(view.query?'Исходная таблица сохранится.':'Будут удалены строки этой таблицы. Банковские данные сохранятся.')
      :'Изменение вступит в силу после подтверждения.',proposal);
}
function accessed(ctx,view){
  const details={method:'GET',path:'/workspace/views/'+view.id,status:200,source:view.title,count:view.rows.length,revision:view.revision??0};
  ctx.trace.push(details);event(ctx.state,ctx.sid,'workspace.read',details);
}
function report(ctx,answer){
  const {client,state}=ctx;
  const profile=bank(ctx,'GET','/api/v1/clients/'+client.profile.id);
  const balances=[],missing=[];
  for(const a of profile.accounts){
    try{balances.push(bank(ctx,'GET','/api/v1/accounts/'+a+'/balance'));}
    catch(err){if(err.status!==404)throw err;missing.push(a);}
  }
  const bankTotal=add(...balances.map(a=>amounts(a.balance)));
  const metrics=[['Доступно по известным счетам',balances.length?format(bankTotal):'Нет данных']];
  const facts=['Банк: '+(balances.map(a=>'••'+a.accountNumber.slice(-4)+' '+money(a.balance)+' BYN').join(', ')||'нет остатков')+'.'];
  let conclusion='Сводка бизнеса на семь дней';
  const links=[],available=new Set(state.views.map(v=>v.source));
  const until=shiftDay(asOf,6);
  const hasRegistry=state.views.some(view=>view.source==='onec'||view.template==='calendar'||
    Object.hasOwn(state.financialRegistries??{},view.id));
  if(hasRegistry){
    const root='/api/v1/clients/'+profile.id;
    const history=readExecutedHistory(path=>bank(ctx,'GET',path),root);
    const transactions=balances.length?
      normalizeMockBankSnapshot({asOf,profile,balances,documents:history.documents}).transactions:[];
    const combined=collectFinancialSources(state,profile,transactions);
    const due=combined.events.filter(e=>e.currency==='BYN'&&e.date<=until);
    const out=add(...due.filter(e=>e.direction==='out').map(e=>e.amount));
    const incoming=add(...due.filter(e=>e.direction==='in').map(e=>e.amount));
    const sources=new Set(combined.sources.map(source=>source.id));
    for(const view of state.views.filter(item=>sources.has(item.id))){
      accessed(ctx,view);links.push(view);
    }
    const incomplete=missing.length||!history.complete||combined.excluded.length||combined.warnings.length;
    const remaining=add(bankTotal,-out,incoming);
    metrics.push(['К оплате до '+until+(incomplete?' · известно':''),format(out)],
      ['Остаток после учтённых потоков',balances.length&&!missing.length?format(remaining):'Недостаточно данных']);
    if(incoming)metrics.push(['Подтверждённые в реестре поступления',format(incoming)]);
    if(balances.length&&!missing.length)conclusion='По учтённым операциям к концу недели '+(remaining>=0?
      'останется '+format(remaining)+'.':'не хватает '+format(-remaining)+'.');
    facts.push('Операции до '+until+' включают просроченные обязательства: '+(due.slice(0,10)
      .map(row=>row.sourceTitle+' · '+(row.reference||row.date)+' ('+format(row.amount)+')').join(', ')||'нет')+'.');
    const unallocated=due.filter(e=>!e.accountId).length;
    if(unallocated)facts.push('В общем расчёте без привязки к счёту: '+unallocated+'.');
    if(!history.complete)facts.push('Банковская история получена частично. Не все связи можно проверить.');
    if(combined.warnings.length)facts.push('Совпадения или расхождения требуют сверки: '+combined.warnings.length+'.');
    if(combined.excluded.length)facts.push('Исключено строк с неполными или неподтверждёнными данными: '+combined.excluded.length+'.');
  }else{
    metrics.push(['К оплате до '+until,'Нет единого реестра']);
    facts.push('Добавьте платёжный календарь, сопоставьте пользовательский реестр или подключите счета 1С.');
    if(state.views.some(v=>v.source==='custom'&&v.template!=='calendar')){
      facts.push('Пользовательские таблицы без финансовой схемы не учтены. Для расчёта нужна явная привязка суммы, валюты, даты и статуса оплаты. Статус работы сам по себе ничего не говорит об оплате.');
    }
  }
  const pipeline=potentialCrmReceipts(state);
  if(pipeline){
    const crm=state.views.find(view=>view.id===pipeline.source.id);
    accessed(ctx,crm);links.push(crm);
    metrics.push(['Открытые сделки CRM · потенциал',pipeline.excluded?'Недостаточно данных':format(add(...pipeline.rows.map(row=>row.amount)))]);
    facts.push(crm.title+': '+pipeline.rows.length+' открытых сделок с суммой. Их можно включить в отдельный сценарий с датой.');
  }
  const bi=state.views.find(v=>v.source==='bi');
  if(bi){
    accessed(ctx,bi);links.push(bi);
    const month=asOf.slice(0,7),r=bi.rows.find(r=>r.cells[0]===month);
    metrics.push(['Продажи за '+month+' · факт / план',r?format(cents(r.cells[2]))+' / '+format(cents(r.cells[1])):'Нет периода']);
    facts.push(bi.title+': отчёт о продажах за '+month+' показан отдельно от банковских денег.');
  }
  if(missing.length)facts.push('Нет подтверждённых остатков по '+missing.length+' счетам.');
  facts.push('Расчёт на '+asOf+'. Учтены известные остатки и операции из подключённых реестров. По записям без явной связи с банком резерв проверить нельзя.');
  return answer(conclusion,facts.join(' '),{kind:'businessReport',metrics,
    sources:links.map(v=>({id:v.id,title:v.title,stamp:v.updatedAt??null,origin:v.origin??'manual'})),missing:catalog.filter(x=>!available.has(x.id)).map(x=>x.label)});
}
function proposeRow(state,session,text,command,raw,answer,replacePending){
  const source=raw.query?state.views.find(v=>v.id===raw.query.sourceId):raw;
  if(!source||source.readOnly||source.source!=='custom'){
    return answer('Это представление обновляется из источника.','Измените локальный реестр или обновите файл подключения.');
  }
  const s=normalized(text);
  const correction=rowCorrection.test(s);
  const previous=session.businessDraft?.viewId===source.id?session.businessDraft
    :session.pending?.kind==='entry'&&session.pending.viewId===source.id?session.pending:undefined;
  const carriesPrevious=correction||!rowCommand.test(s)&&command==='row';
  const draft=carriesPrevious?previous:undefined;
  const selected=session.lastQuery?.sourceId===source.id?session.lastQuery.selectedRowId:undefined;
  const ordinal=s.match(/(?:запись|строку)\s+(?:номер\s+|№\s*)?(\d+)(?!\d)/u);
  const results=session.lastQuery?.sourceId===source.id?session.lastQuery.rowIds??[]:[];
  const row=command==='row'?undefined:source.rows.find(r=>r.id===(ordinal?results[Number(ordinal[1])-1]:selected));
  if(command!=='row'&&!row)return answer('Сначала найдите одну запись или укажите её номер в последней выборке.','Для изменения нужна однозначно выбранная запись.');
  const before=row&&[...row.cells];
  const values=extractCells(text,source.columns,asOf);
  const payload=text.includes(':')?text.slice(text.indexOf(':')+1).trim():text;
  const positional=/[|;]/u.test(payload)&&!Object.keys(values.values).length?payload.split(/[|;]/u).map(x=>x.trim()):null;
  if(positional&&positional.length!==source.columns.length){
    return answer('Получено '+positional.length+' значений. Укажите поля по именам или заполните все '+source.columns.length+' колонок.','Порядок колонок: '+source.columns.join(', ')+'.');
  }
  const carriesSupplier=/поставщик тот же/u.test(s)&&session.lastEntry?.viewId===source.id;
  const supplied=carriesSupplier?source.columns.find(column=>normalized(column)==='поставщик'):undefined;
  const current=source.columns.map((column,index)=>{
    if(command==='removeRow')return before[index];
    if(positional)return positional[index];
    if(Object.hasOwn(values.values,column))return values.values[column];
    const columnIndex=draft?.columns.indexOf(column);
    if(column===supplied){
      const lastIndex=session.lastEntry.columns.indexOf(column);
      return draft?.cells[columnIndex]||session.lastEntry.cells[lastIndex]||'';
    }
    if(columnIndex>=0)return draft.cells[columnIndex]??'';
    return before?.[index]??'';
  });
  if(command==='updateRow'&&!Object.keys(values.values).length&&!positional){
    return answer('Укажите новое значение поля, например «Статус = Готово».','Запись не изменена.');
  }
  if(command==='row'&&previous?.id&&correction)replacePending();
  const schema=[...source.columns];
  const defer=(content,reason)=>{
    if(command==='row'){
      session.businessEntry=source.id;
      session.businessDraft={viewId:source.id,columns:schema,cells:current};
    }
    return answer(content,reason);
  };
  if(values.unknown.length&&command!=='removeRow'){
    return defer('Поля не найдены: '+values.unknown.join(', ')+'. Доступны '+schema.join(', ')+'.','Строка ещё не подготовлена.');
  }
  if(command!=='removeRow'){
    if(!current.some(Boolean))return defer('Что записать в «'+source.title+'»? Укажите поля по именам: '+schema.join(', ')+'. Введите через |, если так удобнее.',
      'Достаточно заполнить обязательные поля.');
    try { validateCells(source,current); } catch(error) {
      return defer('Уточните данные для «'+source.title+'». '+error.message,'Уже введённые поля сохранены в черновике разговора.');
    }
  }
  replacePending();
  session.businessEntry=null;session.businessDraft=null;
  session.pending={kind:'entry',id:randomUUID(),viewId:source.id,title:source.title,columns:schema,cells:current,
    ...(row&&{rowId:row.id,before,operation:command})};
  const prompt=command==='removeRow'?'Удалить запись из':command==='updateRow'?'Изменить запись в':'Добавить запись в';
  const reason=raw.id!==source.id
    ? 'Запись относится к исходному реестру. Она появится в представлении «'+raw.title+'», если подойдёт под его условия.'
    : 'Поля проверены по текущей схеме. Изменение вступит в силу после подтверждения.';
  return answer(prompt+' «'+source.title+'»?',reason,session.pending);
}
export function runBusiness(ctx,session,text,command,answer,replacePending){
  const {state}=ctx;
  if(command==='brief')return report(ctx,answer);
  if(command==='viewChange')return viewChange(state,session,text,answer,replacePending);
  if(command==='financialRegistry'){
    const found=findViews(state,text,session);
    if(found.length!==1)return answer('Укажите исходную таблицу для финансового прогноза.','Для подключения нужен один пользовательский реестр.');
    const view=state.views.find(v=>v.id===(found[0].query?.sourceId??found[0].id));
    if(!view)return answer('Исходная таблица недоступна.','Сопоставление не изменено.');
    const overrides=Object.create(null);
    const explicit=text.match(/(?:^|\s)с полями\s+(.+)$/iu)?.[1];
    if(explicit)for(const clause of splitWorkspaceClauses(explicit)){
      const pair=clause.match(/^(\w+)\s*=\s*(.+)$/u);
      if(!pair)return answer('Укажите сопоставление так: amount = Сумма, currency = Валюта.','Сопоставление не изменено.');
      overrides[pair[1]]=stripQuotes(pair[2]);
    }
    const preview=registryPreview(view,ctx.client.profile,overrides);
    replacePending();session.pending={kind:'financialRegistry',id:randomUUID(),viewId:view.id,title:view.title,...preview};
    return answer('Учитывать «'+view.title+'» в финансовом прогнозе?',
      'Весь исходный реестр будет проверяться при расчёте. Запланированных записей: '+preview.eligible+
        '. Без счёта: '+preview.unallocated+'. Исключено: '+preview.excluded.length+'.',session.pending);
  }
  if(command==='list'){
    const views=state.views.map(v=>[v.title,v.source==='linked'?'Живая выборка':v.readOnly?'Из интеграции':'Пользовательская таблица']);
    return answer(views.length?'Таблиц и представлений: '+views.length+'.':'У вас пока нет таблиц.',
      'Доступные представления текущей компании.',{kind:'analysis',title:'Таблицы и представления',rows:views,explanation:''});
  }
  if(command==='connect'){
    const key=sourceKey(text),src=catalog.find(c=>c.id===key);
    if(!src)return answer('Какой источник подключить: Bitrix24, 1С или BI?','Поддерживаются локальные снимки этих трёх форматов.');
    const existing=state.views.find(v=>v.source===key);
    if(existing)return answer(src.label+' уже подключён.','Используется сохранённый снимок этой компании.',{kind:'openView',id:existing.id});
    replacePending();session.pending={kind:'source',id:randomUUID(),source:key,title:src.title,columns:src.columns};
    return answer('Подключить демо-набор '+src.label+' ('+src.sample.length+' записи)?','Будет создан локальный снимок. Свою выгрузку можно загрузить в разделе «Интеграции».',session.pending);
  }
  if(command==='save'){
    const q=session.lastQuery,base=q&&state.views.find(v=>v.id===q.sourceId);
    if(!base)return answer('Сначала покажите строки таблицы, которые нужно сохранить.','Для живой выборки нужен источник из предыдущего ответа.');
    const afterAs=text.match(/(?:^|\s)как\s+(.+?)\s*[.!?]*$/iu)?.[1];
    const unnamed=afterAs&&/^(?:новое|отдельное)\s+представление$/iu.test(afterAs);
    if(unnamed&&!quoted(text)){
      session.businessNaming=true;
      return answer('Как назвать отдельное представление?','Условия текущей выборки будут сохранены.');
    }
    const title=quoted(text)||text.match(/^(?:назови(?: его| её| ее)?|название)\s+(.+?)\s*[.!?]*$/iu)?.[1]||afterAs||'Выборка · '+base.title;
    if(title.length>70)return answer('Сократите название до 70 символов.','Предложение не создано.');
    if(state.views.some(v=>normalized(v.title)===normalized(title)))return answer('Такое представление уже существует. Выберите другое название.','Названия пользовательских представлений уникальны в компании.');
    replacePending();session.businessNaming=false;
    session.pending={id:randomUUID(),kind:'linked',title,columns:base.columns,layout:base.layout,
      query:{sourceId:base.id,filters:q.filters,...(q.sort&&{sort:q.sort})}};
    return answer('Сохранить «'+title+'» как живое представление?',base.title+' · '+q.filters.length+' условий. Строки будут перечитываться из источника.',session.pending);
  }
  let subject=text,newField;
  if(command==='extend'){
    const parts=text.match(/(?:колонку|поле|столбец|column)\s+[«“"]?(.+?)[»”"]?\s+(?:в|to)\s+(?:таблиц[уе]\s+|представление\s+)?(.+)$/iu);
    if(!parts)return answer('Напишите: добавь поле «Ответственный» в таблицу «Заказы».','Нужны название колонки и реестр.');
    [,newField,subject]=parts;
  }
  const found=command==='refine'?state.views.filter(v=>v.id===(session.lastQuery.viewId??session.lastQuery.sourceId))
    :findViews(state,subject,session,command==='read');
  if(found.length!==1){
    const reason=found.length?'Совпало несколько таблиц.':'Подходящая таблица не найдена.';
    return answer(reason+' '+(found.length?'Выберите: '+found.map(v=>'«'+v.title+'»').join(', ')+'.':'Уточните название существующей таблицы.'),reason);
  }
  const raw=found[0],view=materialize(state,raw);
  accessed(ctx,view);
  if(command==='extend'){
    if(raw.source!=='custom')return answer('Схема этого представления определяется источником.','Новые поля можно добавить в свой реестр.');
    const field=newField.trim();
    if(!field||field.length>48||view.columns.length>=10||view.columns.some(c=>normalized(c)===normalized(field))){
      return answer('Укажите новое название до 48 символов. В реестре может быть до 10 колонок.','Схема не изменена.');
    }
    replacePending();session.pending={kind:'extend',id:randomUUID(),viewId:raw.id,title:raw.title,columns:[...raw.columns,field],field};
    return answer('Добавить поле «'+field+'» в «'+raw.title+'»?','Существующие строки сохранятся. В новой колонке они получат пустое значение.',session.pending);
  }
  if(['row','updateRow','removeRow'].includes(command))return proposeRow(state,session,text,command,raw,answer,replacePending);
  const source=state.views.find(v=>v.id===(raw.query?.sourceId??raw.id));
  if(!source)return answer('Источник таблицы недоступен.','У сохранённой выборки отсутствует исходный реестр.');
  const contextualTotal=command==='refine'&&/общая.{0,8}сумма|итого.{0,8}сумма/u.test(normalized(text));
  const totalColumns=contextualTotal?source.columns.filter(c=>/сумм|стоимост|цен/u.test(normalized(c))):[];
  if(contextualTotal&&totalColumns.length!==1)return answer('Укажите колонку, которую нужно суммировать.','Фильтры выборки сохранены.');
  const refinements=contextualTotal?{filters:[],totalColumn:totalColumns[0]}:
    selectionEdit(text,command==='refine'?source:view,{continuation:command==='refine'});
  if(refinements.error)return answer(refinements.error,'Прежние условия выборки сохранены.');
  const prior=command==='refine'?session.lastQuery:raw.query;
  const filters=[...(prior?.filters??[]),...refinements.filters];
  const uniqueFilters=[...new Map(filters.map(f=>[JSON.stringify(f),f])).values()];
  if(uniqueFilters.length>12)return answer('В выборке уже 12 условий. Начните новый поиск по таблице.','Условия сохранены без изменений.');
  const sort=refinements.sort??prior?.sort;
  const rows=orderRows(source,source.rows.filter(r=>uniqueFilters.every(f=>matchesFilter(source,r,f))),sort);
  const query={sourceId:source.id,viewId:raw.id,filters:uniqueFilters,...(sort&&{sort}),
    rowIds:rows.slice(0,5).map(r=>r.id),...(rows.length===1&&{selectedRowId:rows[0].id})};
  session.lastQuery=query;
  const cashColumns=view.columns.map((c,i)=>/(?:\bbyn\b|белорусск\S* руб)/iu.test(c)||c===refinements.totalColumn?i:-1).filter(i=>i>=0);
  const metrics=[['Записей',String(rows.length)]];
  for(const index of cashColumns){
    const values=rows.map(r=>cents(r.cells[index]));
    const total=values.reduce((a,b)=>a+b,0);
    const value=values.includes(null)||!Number.isSafeInteger(total)?'Есть строки без корректной суммы':
      /byn|руб/iu.test(view.columns[index])?format(total):money(total/100);
    metrics.push([view.columns[index],value]);
  }
  const descriptions=uniqueFilters.map(f=>f.column+' '+({gt:'>',gte:'≥',lt:'<',lte:'≤'}[f.op]??'=')+' '+f.values.join(' / '));
  const reason='Источник: '+source.title+'. '+(descriptions.length?'Условия: '+descriptions.join('; ')+'. ':'Все строки. ')+
    'Выбрано '+rows.length+' из '+source.rows.length+'. Показаны первые '+Math.min(rows.length,5)+' строк.';
  return answer(rows.length?view.title+' · записей '+rows.length:'В «'+view.title+'» подходящих записей нет.',
    reason,{kind:'businessQuery',title:view.title,metrics,columns:view.columns,rows:rows.slice(0,5).map(r=>r.cells),viewId:view.id});

}
export function confirmBusiness(state,session,sid,pending){
  let view;
  if(pending.kind==='viewChange'){
    view=applyViewOperation(state,pending,sid);
    session.pending=null;return view;
  }
  if(pending.kind==='financialRegistry'){
    view=state.views.find(v=>v.id===pending.viewId);
    if(!view||view.source!=='custom'||view.readOnly||(view.revision??0)!==pending.revision||
      Object.values(pending.mapping).some(column=>!view.columns.includes(column))){
      session.pending=null;throw Object.assign(Error('Реестр изменился. Подготовьте предпросмотр заново.'),{status:409});
    }
    (state.financialRegistries??={})[view.id]=pending.mapping;
    view.revision=(view.revision??0)+1;
    session.pending=null;
    event(state,sid,'workspace.confirmed',{operation:pending.kind,target:view.id,proposal:pending.id});
    return view;
  }
  if(pending.kind==='source')view=demoSource(state,pending.source);
  else if(pending.kind==='extend'){
    view=state.views.find(v=>v.id===pending.viewId);
    if(!view||view.source!=='custom'||JSON.stringify(view.columns)!==JSON.stringify(pending.columns.slice(0,-1))){
      session.pending=null;throw Object.assign(new Error('Схема изменилась. Подготовьте добавление поля заново.'),{status:409});
    }
    view.columns=[...pending.columns];for(const row of view.rows)row.cells.push('');
    view.revision=(view.revision??0)+1;
  }else if(pending.kind==='entry'){
    view=state.views.find(v=>v.id===pending.viewId);
    if(!view||view.source!=='custom'||view.readOnly||JSON.stringify(view.columns)!==JSON.stringify(pending.columns)){
      session.pending=null;
      throw Object.assign(new Error('Схема изменилась. Подготовьте запись заново.'),{status:409});
    }
    if(pending.rowId){
      const current=view.rows.find(r=>r.id===pending.rowId);
      if(!current||JSON.stringify(current.cells)!==JSON.stringify(pending.before)){
        session.pending=null;
        throw Object.assign(new Error('Запись уже изменилась. Подготовьте правку заново.'),{status:409});
      }
    }
    const action=pending.operation==='removeRow'?'removeRow':'row';
    changeView(state,{action,id:view.id,rowId:pending.rowId,cells:pending.cells});
    if(action==='row'){
      session.lastEntry={viewId:view.id,columns:[...view.columns],cells:[...pending.cells]};
      session.workspaceViewId=view.id;
    }
  }else {
    ensureNewTitle(state,pending.title);
    view={id:pending.id,title:pending.title,columns:pending.columns,layout:pending.layout,rows:[],source:'linked',query:pending.query,readOnly:true};
    state.views.push(view);
  }
  event(state,sid,'workspace.confirmed',{operation:pending.kind,target:view.id,proposal:pending.id});
  session.pending=null;return view;
}
