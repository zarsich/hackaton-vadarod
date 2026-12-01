import {randomUUID} from 'node:crypto';
import {asOf,bank,event,money,amounts} from '../bank.mjs';
import {catalog,cents,demoSource,materialize,normalized,templateFor,validateCells,validDay,matchesFilter,ensureNewTitle} from './business-sources.mjs';
import {shiftDay} from './analytics/shared.mjs';

const aliases={bitrix:/битрикс|bitrix|\bcrm\b|сделк/iu,onec:/1[сc]|\berp\b/iu,bi:/\bbi\b|план.факт/iu};
const quoted=text=>text.match(/[«“"]([^»”"]+)[»”"]/)?.[1];
const format=n=>money(n/100)+' BYN';
const sourceKey=text=>Object.keys(aliases).find(k=>aliases[k].test(text));
const create=/созда[йть]|создай|заведи|хочу (?:вести|видеть|управлять|учитывать|отслеживать)|начать вести|настро[йи]|create|manage/iu;
const read=/покаж|сколько|сумм|посчитай|список|найди|выборк|открой|какие|что (?:у нас |есть )?в |проанализируй|show|count|list/iu;
export function businessCommand(text,state,session){
  const s=normalized(text);
  if(/^(?:почему|объясни|why|explain)/u.test(s))return null;
  if(/сводк\S*\s+(?:по\s+)?бизнес|обзор бизнес|business brief|хватит.*(?:по счетам из|из 1[сc]|по календарю)/iu.test(s))return 'brief';
  if(/^(?:подключи|подключить|connect)\s/iu.test(s))return 'connect';
  if(/^(?:сохрани|сохранить|закрепи|save)\s.*(?:выборк|представлен|фильтр|view)/iu.test(s))return 'save';
  if(/^(?:добавь|добавить|add)\s+(?:новую?\s+)?(?:колонк|поле|столбец|column)/iu.test(s))return 'extend';
  if(/^(?:добавь|запиши|внеси|add)\s/iu.test(s)&&(/запись|строк|сотрудник|обязательств|заказ|\sв\s|row/iu.test(s)))return 'row';
  const subject=sourceKey(text)||templateFor(text)||/таблиц|представлен|доск|календар|view|board/i.test(text)||
    state?.views.some(v=>s.includes(normalized(v.title)));
  if(create.test(s)&&subject)return 'create';
  if(read.test(s)&&subject&&!/(?:найди|покажи) (?:последний )?платеж/iu.test(s))return 'read';
  if(session?.businessEntry && !/^(?:перев|повтори|оплати|баланс|прогноз|почему)/iu.test(s)&&/[|;]/.test(s))return 'row';
  return null;
}
function findViews(state,text,session){
  const s=normalized(text),name=quoted(text),template=templateFor(text),key=sourceKey(text);
  if(name)return state.views.filter(v=>normalized(v.title)===normalized(name));
  const named=state.views.filter(v=>s.includes(normalized(v.title)));
  if(named.length)return named;
  if(template||key)return state.views.filter(v=>(key&&v.source===key)||(template&&(v.template===template.key||v.title===template.title)));
  return state.views.filter(v=>v.id===(session.businessEntry??session.lastQuery?.sourceId));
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
  const bankTotal=balances.reduce((n,a)=>n+amounts(a.balance),0);
  const metrics=[['Доступно по известным счетам',balances.length?format(bankTotal):'Нет данных']];
  const facts=['Банк: '+(balances.map(a=>'••'+a.accountNumber.slice(-4)+' '+money(a.balance)+' BYN').join(', ')||'нет остатков')+'.'];
  let conclusion='Сводка бизнеса на семь дней';
  const links=[],available=new Set(state.views.map(v=>v.source));
  const until=shiftDay(asOf,6);
  const erp=state.views.find(v=>v.source==='onec');
  const calendars=state.views.filter(v=>v.template==='calendar');
  // Use one register to avoid counting the same obligation in ERP and a manual calendar.
  const obligations=erp??(calendars.length===1?calendars[0]:null);
  if(obligations){
    accessed(ctx,obligations);links.push(obligations);
    const col=label=>obligations.columns.indexOf(label);
    const due=col('Срок'),status=col('Статус'),amount=col('Сумма, BYN');
    let subtotal=0,unknown=0;const dueRows=[];
    for(const r of obligations.rows){
      const d=r.cells[due],st=normalized(r.cells[status]),n=cents(r.cells[amount]);
      if(st==='оплачен')continue;
      if(st!=='к оплате'||!validDay(d)||n===null){unknown++;continue;}
      if(d<=until){subtotal+=n;dueRows.push(r.cells[0]+' ('+format(n)+')');}
    }
    const incomplete=[due,status,amount].includes(-1)||unknown>0;
    metrics.push(['К оплате до '+until+(incomplete?' · известно':''),format(subtotal)]);
    metrics.push(['Остаток после обязательств',balances.length&&!missing.length&&!incomplete?format(bankTotal-subtotal):'Недостаточно данных']);
    facts.push(obligations.title+': взяты неоплаченные строки со сроком до '+until+' включительно, в том числе просроченные. Найдено '+dueRows.length+': '+(dueRows.slice(0,10).join(', ')||'нет')+'.');
    if(balances.length&&!missing.length&&!incomplete){
      const net=bankTotal-subtotal;
      conclusion=net>=0?'После учтённых обязательств останется '+format(net)+'.':'До конца недели по реестру не хватает '+format(-net)+'.';
      facts.push('Расчёт: '+format(bankTotal)+' − '+format(subtotal)+' = '+format(net)+'.');
    }
    if(incomplete)facts.push('Не хватает полей или корректных значений срока, статуса либо суммы; пропущено строк: '+unknown+'.');
    if(erp&&calendars.length)facts.push('Ручной календарь отдельно не прибавлен, чтобы избежать дублей с 1С.');
  }else{
    metrics.push(['К оплате до '+until,'Нет единого реестра']);
    facts.push(calendars.length>1?'Найдено несколько календарей. Для сводки нужен один реестр обязательств.':'Добавьте платёжный календарь или подключите счета 1С.');
  }
  const crm=state.views.find(v=>v.source==='bitrix');
  if(crm){
    accessed(ctx,crm);links.push(crm);
    const open=crm.rows.filter(r=>['новая','в работе','переговоры','согласование'].includes(normalized(r.cells[1])));
    const valid=open.map(r=>cents(r.cells[2]));
    const other=crm.rows.filter(r=>!['новая','в работе','переговоры','согласование','закрыта','проиграна'].includes(normalized(r.cells[1])));
    metrics.push(['Открытые сделки CRM',valid.includes(null)||other.length?'Недостаточно данных':format(valid.reduce((a,b)=>a+b,0))]);
    facts.push(crm.title+': '+open.length+' открытых сделок. Воронка не является поступлением на счёт.');
  }
  const bi=state.views.find(v=>v.source==='bi');
  if(bi){
    accessed(ctx,bi);links.push(bi);
    const month=asOf.slice(0,7),r=bi.rows.find(r=>r.cells[0]===month);
    metrics.push(['Продажи за '+month+' · факт / план',r?format(cents(r.cells[2]))+' / '+format(cents(r.cells[1])):'Нет периода']);
    facts.push(bi.title+': отчёт о продажах за '+month+' показан отдельно от банковских денег.');
  }
  if(missing.length)facts.push('Нет подтверждённых остатков по '+missing.length+' счетам.');
  facts.push('Расчёт на '+asOf+'. Предполагается, что указанные обязательства ещё не зарезервированы банком. Будущие поступления и прочие расходы не учтены.');
  return answer(conclusion,facts.join(' '),{kind:'businessReport',metrics,
    sources:links.map(v=>({id:v.id,title:v.title,stamp:v.updatedAt??null,origin:v.origin??'manual'})),missing:catalog.filter(x=>!available.has(x.id)).map(x=>x.label)});
}
export function runBusiness(ctx,session,text,command,answer,replacePending){
  const {state}=ctx;
  if(command==='brief')return report(ctx,answer);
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
    const title=quoted(text)||'Выборка · '+base.title;
    if(title.length>70)return answer('Сократите название до 70 символов.','Предложение не создано.');
    if(state.views.some(v=>normalized(v.title)===normalized(title)))return answer('Такое представление уже существует. Выберите другое название.','Названия пользовательских представлений уникальны в компании.');
    replacePending();session.pending={id:randomUUID(),kind:'linked',title,columns:base.columns,layout:base.layout,query:{...q}};
    return answer('Сохранить «'+title+'» как живое представление?',base.title+(q.filters.length?' · '+q.filters.map(f=>f.column+' = '+f.values.join(' / ')).join(', '):' · все записи')+'. Строки будут перечитываться из источника.',session.pending);
  }
  let subject=text,newField;
  if(command==='extend'){
    const parts=text.match(/(?:колонку|поле|столбец|column)\s+[«“"]?(.+?)[»”"]?\s+(?:в|to)\s+(?:таблиц[уе]\s+|представление\s+)?(.+)$/iu);
    if(!parts)return answer('Напишите: добавь поле «Ответственный» в таблицу «Заказы».','Нужны название колонки и реестр.');
    [,newField,subject]=parts;
  }
  const found=findViews(state,subject,session);
  if(found.length!==1){
    const reason=found.length?'Совпало несколько таблиц.':'Подходящая таблица не найдена.';
    return answer(reason+' '+(found.length?'Укажите точное название в кавычках.':'Создайте представление или подключите источник в «Интеграциях».'),reason);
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
  if(command==='row'){
    if(view.readOnly)return answer('Это представление обновляется из источника.','Измените локальный реестр или обновите файл подключения.');
    const payload=text.includes(':')?text.slice(text.indexOf(':')+1).trim():session.businessEntry?text:'';
    const cells=payload.split(/[|;]/).map(x=>x.trim());
    try{validateCells(raw,cells);}catch(err){
      session.businessEntry=raw.id;
      return answer('Введите через |: '+view.columns.join(' | ')+'.',err.message);
    }
    replacePending();session.businessEntry=null;
    session.pending={kind:'entry',id:randomUUID(),viewId:raw.id,title:raw.title,columns:raw.columns,cells};
    return answer('Добавить запись в «'+raw.title+'»?', 'Поля проверены по текущей схеме. Запись появится после подтверждения.',session.pending);
  }
  const clause=text.match(/(?:\sгде\s+|\swhere\s+)(.+)$/iu)?.[1];
  const condition=clause?.match(/^([^=]+?)\s*=\s*(.+?)\s*$/u);
  if(clause&&!condition)return answer('Укажите фильтр в виде «где Статус = К оплате».','Фильтр требует названия колонки и точного значения.');
  const column=condition&&view.columns.find(c=>normalized(c)===normalized(condition[1]));
  if(condition&&!column)return answer('Такой колонки нет. Доступны: '+view.columns.join(', ')+'.','Выборка не выполнена.');
  let filter=column?{column,values:[condition[2].trim()]}:null;
  if(!filter){
    const status=view.columns.find(c=>normalized(c)==='статус');
    const stage=view.columns.find(c=>normalized(c)==='стадия');
    const team=view.columns.find(c=>normalized(c)==='команда');
    const teamValue=text.match(/(?:в команде|из команды|в отделе)\s+(.+?)[?.!]?$/iu)?.[1];
    const value=text.match(/(?:со статусом|на стадии)\s+(.+?)[?.!]?$/iu)?.[1];
    if(team&&teamValue)filter={column:team,values:[teamValue]};
    else if((status||stage)&&value)filter={column:status??stage,values:[value]};
    else if(stage&&/открыт|активн/iu.test(text))filter={column:stage,values:['В работе','Новая','Переговоры','Согласование']};
    else if(status&&/неоплачен|к оплате/iu.test(text))filter={column:status,values:['К оплате']};
    else if(status&&/оплачен/iu.test(text))filter={column:status,values:['Оплачен']};
    else if(/за (?:месяц|неделю|декабрь|ноябрь)|за период|по дате|просрочен/iu.test(text)){
      return answer('Для этой выборки укажите точное значение: «где Колонка = Значение». Для обязательств на неделю запросите сводку бизнеса.','Запрошенный период или условие не были применены.');
    }
  }
  const query={sourceId:raw.query?.sourceId??raw.id,filters:[...(raw.query?.filters??[]),...(filter?[filter]:[])]};
  const rows=filter?view.rows.filter(r=>matchesFilter(view,r,filter)):view.rows;
  session.lastQuery=query;
  const cashColumns=view.columns.map((c,i)=>/(?:\bbyn\b|белорусск\S* руб)/iu.test(c)?i:-1).filter(i=>i>=0);
  const metrics=[['Записей',String(rows.length)]];
  for(const index of cashColumns){
    const values=rows.map(r=>cents(r.cells[index]));
    metrics.push([view.columns[index],values.includes(null)?'Есть строки без корректной суммы':format(values.reduce((a,b)=>a+b,0))]);
  }
  const reason='Источник: '+view.title+'. '+(filter?'Фильтр: '+filter.column+' = '+filter.values.join(' / ')+'. ':'Все строки. ')+
    'Выбрано '+rows.length+' из '+view.rows.length+'. Денежные колонки суммируются в копейках. Показаны первые '+Math.min(rows.length,5)+' строк.';
  return answer(view.title+' · результат запроса',reason,{kind:'businessQuery',title:view.title,metrics,columns:view.columns,rows:rows.slice(0,5).map(r=>r.cells),viewId:view.id});
}
export function confirmBusiness(state,session,sid,pending){
  let view;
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
    if(!view||view.readOnly||JSON.stringify(view.columns)!==JSON.stringify(pending.columns))throw Object.assign(new Error('Схема изменилась. Подготовьте запись заново.'),{status:409});
    validateCells(view,pending.cells);
    view.rows.push({id:randomUUID(),cells:pending.cells});view.revision=(view.revision??0)+1;
  }else {
    ensureNewTitle(state,pending.title);
    view={id:pending.id,title:pending.title,columns:pending.columns,layout:pending.layout,rows:[],source:'linked',query:pending.query,readOnly:true};
    state.views.push(view);
  }
  event(state,sid,'workspace.confirmed',{operation:pending.kind,target:view.id,proposal:pending.id});
  session.pending=null;return view;
}
