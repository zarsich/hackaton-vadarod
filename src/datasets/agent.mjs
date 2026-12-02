// Deterministic, allowlisted internal tools for dataset turns. The message text is the
// only free-form input; cells, headers and sheet names are handled solely as opaque,
// owner-scoped data and are never sent to a model or treated as commands.
import {foldWorkspace as fold} from '../workspace-language.mjs';

const P={
  // Typed confirmation is matched as a leading word: only these stems may confirm.
  // A bare "да/ок" is never a confirmation: it must not accept an unrelated pending
  // payment or another draft. Only an explicit verb followed by nothing else confirms a
  // dataset from chat; the UI action confirms by preview token.
  confirmStart:/^(?:(?:да|так|ок|окей|yes|ok)[,.!]?\s*)?(?:подтверд[\p{L}]*|сохран[\p{L}]*|импорт[\p{L}]*|confirm|save|import)(?:[,.!]?\s+(?:это|данные|импорт[\p{L}]*|таблиц[\p{L}]*|итог[\p{L}]*))?[.!]?$/iu,
  cancel:/^(?:отмен\w*|не\s+(?:надо|создава\w*)|cancel|never\s+mind)/iu,
  create:/импорт|загруз|загруж|загрузи|созда|сдела|собер|созд|перенес|перевести|import|create|build|upload|load|сохран/iu,
  layout:/таблиц|calendar|календар|доск|канбан|board|kanban|группир|group(?:ed|ing)?\s+by|по\s+колонке/iu,
  tableOnly:/без\s+(?:групп|календар|доск)|только\s+таблиц|table\s+only/iu,
  report:/отч[её]т|report|дашборд|dashboard|аналитик|analytic|\bchart\b|график|диаграмм/iu,
  table:/таблиц/iu,
  calendar:/календар|calendar/iu,
  group:/доск|канбан|board|kanban|группир|group/iu,
  question:/^(?:как|где|что|почему|можно\s+ли|how|where|what|why|explain|объясни)(?!\p{L})/iu,
  describe:/сколько|число|количеств|строк|какие\s+(?:колонки|поля|столбцы)|колонки|поля|столбцы|какие\s+дат|даты|тип\w*|пример|sample|покажи\s+(?:строк|данн)/i,
  title:/назов\p{L}*|название|name\s+it|call\s+it/iu,
  sheetWord:/лист|sheet/iu
};
const sheetNumber=text=>/лист\w*\s*(?:№\s*)?(\d{1,3})/iu.exec(text)?.[1]??/^(?:лист\s*)?(\d{1,3})$/u.exec(text.trim())?.[1]??null;
const quoted=/[«"']([^»"']{1,120})[»"']/u;

export function parseSheetLabel(text){
  const number=sheetNumber(text);
  if(number)return number;
  const quotedValue=quoted.exec(text)?.[1]?.trim();
  if(quotedValue)return quotedValue;
  const named=/^(?:лист|sheet|выбер\w*)\s+(.+)$/iu.exec(text.trim());
  return named?.[1]?.trim()??null;
}

function parseGroup(text){
  // A quoted name is always an explicit column reference: «Категория».
  const explicit=quoted.exec(text)?.[1]?.trim();
  if(explicit)return explicit;
  // "по колонке Статус" / "по Статус" name the same column; \b is unreliable next to
  // Cyrillic letters, so the prefix is matched explicitly.
  const match=/(?:^|[^\p{L}])(?:по|by)\s+(?:(?:колонке|колонки|столбцу|полю|column)\s+)?([^\s,.«»"']+(?:\s+[^\s,.«»"']+){0,3})/iu.exec(text);
  const value=match?.[1]?.trim()??null;
  // "по датам"/"по этим данным"/"по строкам" describe the kind of data, not a column name.
  // A generic phrase may span two words ("эти данные", "все строки"): reject if every word is generic.
  return value&&!value.split(/\s+/u).every(word=>GENERIC.test(word))?value:null;
}
// Pronouns and quantity words that reference the file rather than naming a column.
const GENERIC=/^(?:этим|эти|этому|этого|него|них|все|всех|данн\p{L}*|дат\p{L}*|строк\p{L}*|числ\p{L}*|значени\p{L}*|всем\p{L}*|файл\p{L}*|табл\p{L}*|dates?|rows?|values?|data|this|it|them)$/iu;

function titleFrom(text){
  const match=/(?:назов\p{L}*|название|name\s+it|call\s+it)\s*(?:(?:это|таблицу|её|ее)(?!\p{L}))?\s*[:—-]?\s*(?:«([^»]+)»|"([^"]+)"|([^\s].{0,69}?))$/iu.exec(text.trim());
  const value=match?.[1]??match?.[2]??match?.[3];
  return value?value.replace(/[.,;!?]+$/u,'').trim()||null:null;
}

const NOUN=/^(?:оба|обе|both|их|them|эти|этот|эту|все|всех|весь|наш|наши|ваш|ваши|для|ними|number|строка|строки|столбц\w*|колонк\w*|лист|sheet)$/iu;
export function columnFromText(draft,text){
  if(!draft?.table||!text)return null;
  const columns=draft.table.columns.map(column=>column.name);
  const exact=columns.find(name=>fold(name)===fold(text));
  if(exact)return exact;
  const words=fold(text).match(/[\p{L}\d]+/gu)??[];
  const scored=columns.map(name=>{
    const tokens=fold(name).match(/[\p{L}\d]+/gu)??[];
    return {name,hit:tokens.filter(token=>token.length>=3&&!NOUN.test(token)&&words.includes(token)).length};
  }).filter(item=>item.hit>0);
  const best=Math.max(0,...scored.map(item=>item.hit));
  const winners=scored.filter(item=>item.hit===best);
  return winners.length===1?winners[0].name:null;
}

function layoutIntent(text,draft){
  const type=P.tableOnly.test(text)?'table':P.calendar.test(text)?'calendar':P.group.test(text)?'group':'table';
  const title=P.title.test(text)?titleFrom(text):null;
  if(type==='table')return {kind:'layout',viewType:'table',groupColumn:null,title};
  const mentioned=parseGroup(text);
  const found=mentioned?columnFromText(draft,mentioned):null;
  const column=found&&(type!=='calendar'||draft.table.columns.some(item=>item.name===found&&item.type==='date'))?found:null;
  if(column)return {kind:'layout',viewType:type,groupColumn:column,title};
  if(!draft?.table)return {kind:'layout',viewType:type,groupColumn:mentioned,title};
  // Named words that match no column are only accepted when the column really exists.
  if(draft?.table&&mentioned&&!column){
    const available=type==='calendar'?draft.table.columns.filter(item=>item.type==='date'):draft.table.columns.filter(item=>['string','boolean'].includes(item.type));
    return {kind:'clarify',viewType:type,title,message:(found?'В колонке «'+found+'» не распознаны даты. ':'Колонки «'+mentioned+'» в файле нет. ')+
      (available.length?'Доступны: '+available.map(item=>item.name).join(', ')+'.':'Доступных колонок для этого вида нет.')};
  }
  const candidates=draft?.table?draft.table.columns.filter(item=>type==='calendar'?item.type==='date':['string','boolean'].includes(item.type)):[];
  if(type==='calendar'&&candidates.length===0)
    return {kind:'clarify',viewType:type,title,message:'В файле нет колонки с датами, поэтому календарь собрать нельзя. Создать таблицу или доску по колонке?'};
  if(candidates.length===1)return {kind:'layout',viewType:type,groupColumn:candidates[0].name,title};
  return {kind:'clarify',viewType:type,title,message:'По какой колонке '+(type==='calendar'?'собрать календарь':'сгруппировать доску')+
    '? Доступны: '+candidates.map(item=>item.name).join(', ')+'.'};
}

export function interpretDatasetTurn({text,draft}){
  const message=String(text??'').trim();
  // "Импортируй … как таблицу" mixes a save verb with a layout request; the layout wins so
  // nothing is saved before the owner sees the preview and confirms.
  const layoutWords=P.layout.test(message)&&!P.question.test(message);
  if(!layoutWords&&P.confirmStart.test(message))return {kind:'confirm'};
  if(P.cancel.test(message))return {kind:'cancel'};
  if(P.report.test(message))return {kind:'answer',answer:'unsupported'};
  if(P.sheetWord.test(message)&&draft&&!draft.table&&(draft.sheets?.length??0)>1)return {kind:'selectSheet',label:parseSheetLabel(message)};
  if(draft&&!draft.table&&(draft.sheets?.length??0)>1){
    const label=sheetNumber(message);
    if(label)return {kind:'selectSheet',label};
  }
  // "Создай календарь"/"импортируй как таблицу": layout words drive the tool choice even
  // when the verb is a question-like form, but explicit how/why questions stay answers.
  const wantsLayout=layoutWords&&!/^(?:объясни|почему)/iu.test(message);
  if(wantsLayout)return layoutIntent(message,draft);
  if(draft?.pending?.state==='needsColumn'){
    const type=draft.pending.viewType;
    const column=columnFromText(draft,parseGroup(message)??message.replace(/[.!?]+$/u,''));
    if(column)return layoutIntent((type==='calendar'?'календарь':'группировка')+' по «'+column+'»',draft);
  }
  if(draft?.pending?.ready&&P.title.test(message)){
    const title=titleFrom(message);
    if(title)return {kind:'layout',viewType:draft.pending.viewType,groupColumn:draft.pending.groupColumn,title};
  }
  if(draft?.table&&P.describe.test(message)&&!P.create.test(message))return {kind:'answer',answer:'describe'};
  if(P.create.test(message)&&!P.question.test(message)){
    if(!draft||!draft.table)return {kind:'clarify',message:'Прикрепите файл CSV или XLSX к сообщению, и я подготовлю данные к сохранению.'};
    if(draft.pending?.ready)return {kind:'select'};
    return layoutIntent(message,draft);
  }
  if(draft&&!draft.table)return {kind:'clarify',message:'Выберите лист файла: '+
    draft.sheets.filter(sheet=>!sheet.hidden).map((sheet,index)=>(index+1)+'. '+sheet.name).join(', ')+'.'};
  if(draft?.table)return {kind:'answer',answer:'describe'};
  return {kind:'clarify',message:'Прикрепите файл CSV или XLSX к сообщению, и я подготовлю данные к сохранению.'};
}

const word=(count,kind='rows')=>{
  const singular=count%10===1&&count%100!==11,plural=count%10>=2&&count%10<=4&&!(count%100>=12&&count%100<=14);
  const forms=kind==='columns'?['колонка','колонки','колонок']:['строка','строки','строк'];
  return singular?forms[0]:plural?forms[1]:forms[2];
};

// Local answers describe typed metadata and counts. Sample values are repeated only
// because the owner already sees the same cells in the preview card.
export function datasetChatAnswer(intent,{draft,views=[]}){
  if(intent.answer==='unsupported')
    return {content:'Отчёты и дашборды по загруженным файлам не поддерживаются. Могу сохранить данные как таблицу, календарь или доску — по ним работают выборки в рабочем пространстве.',
      reason:'Импорт ограничен сохранением данных в рабочее пространство.'};
  // A saved dataset view answers the same question from its stored rows.
  if(!draft?.table){
    const view=views[0];
    if(!view)return {content:'Сначала прикрепите файл CSV или XLSX.',reason:'Нет загруженных данных.'};
    return {content:'В «'+view.title+'»: '+view.rows.length+' '+word(view.rows.length)+' и '+view.columns.length+' '+word(view.columns.length,'columns')+'.\n'+
      'Колонки: '+view.columns.map((name,index)=>name+' ('+(view.columnTypes?.[index]??'string')+')').join(', ')+'.',
    reason:'Сведения составлены локально по сохранённому представлению.'};
  }
  const table=draft.table;
  const dates=table.columns.filter(column=>column.type==='date').map(column=>column.name);
  const lines=['В «'+draft.name+'»: '+table.rows.length+' '+word(table.rows.length)+' и '+table.columns.length+' '+word(table.columns.length,'columns')+'.',
    'Колонки: '+table.columns.map(column=>column.name+' ('+column.type+')').join(', ')+'.'];
  if(dates.length)lines.push('Колонки с датами: '+dates.join(', ')+'.');
  lines.push('Пример строк:');
  for(const [index,cells] of table.rows.slice(0,3).entries()){
    lines.push((index+1)+'. '+cells.slice(0,4).map(value=>value.length>40?value.slice(0,40)+'…':value).join(' | '));
  }
  if(draft.pending?.ready)lines.push('Вид: '+(draft.pending.viewType==='table'?'таблица':
    draft.pending.viewType==='calendar'?'календарь по «'+draft.pending.groupColumn+'»':'доска по «'+draft.pending.groupColumn+'»')+
    '. Подтвердите сохранение, когда будете готовы.');
  else lines.push('Выберите вид: таблица, календарь по датам или доска по колонке.');
  if(views.length)lines.push('Сохранено представлений из файлов: '+views.length+'.');
  return {content:lines.join('\n'),reason:'Сведения составлены локально по метаданным файла.'};
}
