import {foldWorkspace as fold,splitWorkspaceClauses,stripQuotes} from './workspace-language.mjs';

const minor=value=>{
  const str=String(value??'').trim().replace(/\s(?=\d{3}(?:[ .,\u00a0]|$))/gu,'')
    .replace(/\s+(?:byn|руб(?:лей|ля)?)$/iu,'').replace(',','.');
  if(!/^-?\d{1,12}(?:\.\d{1,2})?$/u.test(str))return null;
  const [whole,fraction='']=str.replace(/^-/u,'').split('.');
  return (str.startsWith('-')?-1:1)*(Number(whole)*100+Number(fraction.padEnd(2,'0')));
};
const tokens=value=>fold(value).match(/[\p{L}\d]+/gu)??[];
const stem=word=>word.replace(/^(\p{L}{4,}?)(?:иями|ами|ями|ова|ева|ия|иям|ий|ия|ом|а|я|ы|и|у|е)$/u,'$1');
const sameWord=(a,b)=>a===b||stem(a)===stem(b);
const samePhrase=(a,b)=>{
  const left=tokens(a),right=tokens(b);
  return left.length>0&&left.length===right.length&&left.every((word,i)=>sameWord(word,right[i]));
};
export function compareCell(value,filter){
  if(!Array.isArray(filter.values))return false;
  if(filter.op==='empty')return value==null||String(value).trim()==='';
  if(filter.op==='ne')return filter.values.every(expected=>fold(value)!==fold(expected));
  if(filter.op==='contains')return filter.values.some(expected=>fold(value).includes(fold(expected)));
  if(!filter.op)return filter.values.some(expected=>fold(value)===fold(expected));
  const a=minor(value),b=minor(filter.values[0]);
  if(a==null||b==null)return false;
  return {gt:a>b,gte:a>=b,lt:a<b,lte:a<=b,number:a===b}[filter.op]===true;
}

export function orderRows(view,rows,sort){
  const column=view.columns.indexOf(sort?.column);
  if(column<0)return rows;
  const direction=sort.direction==='desc'?-1:1;
  return [...rows].sort((a,b)=>{
    const x=a.cells[column],y=b.cells[column];
    if(fold(x)===''||fold(y)==='')return Number(fold(x)==='')-Number(fold(y)==='');
    const nx=minor(x),ny=minor(y);
    return direction*(nx!=null&&ny!=null?nx-ny:String(x).localeCompare(String(y),'ru'));
  });
}

const symbols={'>':'gt','>=':'gte','<':'lt','<=':'lte','больше':'gt','не меньше':'gte','меньше':'lt','не больше':'lte','от':'gte','до':'lte'};
const condition=/^(.+?)\s*(>=|<=|>|<|=|\s+(?:не\s+меньше|не\s+больше|больше|меньше|от|до)\s+)\s*(.*)$/iu;
const tidy=value=>stripQuotes(value.trim().replace(/[.!?]$/u,''));
const refinePrefix=/^(?:оставь\s+только|добавь\s+(?:ещ[её]\s+)?условие)\s*:?\s*/iu;

export function selectionEdit(text,view,{continuation=false}={}){
  const {columns,rows}=view;
  const value=fold(text);
  const filters=[];
  const fail=error=>({filters:[],error});
  const columnNamed=name=>columns.find(column=>fold(column)===fold(name))??
    columns.find(column=>samePhrase(column,name)||
      /^сумм[аеуы]$/iu.test(name)&&/^сумма[, ]+byn$/iu.test(column));
  const paymentCol=columns.find(x=>/^(?:оплачен[оа]?|оплата|статус оплаты|признак оплаты)$/iu.test(x));
  const paySchema=view.template==='calendar'||view.source==='onec'||view.origin?.source==='onec';
  const status=columns.find(c=>fold(c)==='статус');
  const stage=columns.find(c=>fold(c)==='стадия');
  const team=columns.find(c=>fold(c)==='команда');
  const assignee=columns.find(c=>/^(?:ответственн|исполнитель)/iu.test(c));
  const fieldValues=column=>[...new Set(rows.map(row=>row.cells[columns.indexOf(column)]).filter(Boolean))];
  const knownValue=(column,input)=>fieldValues(column).filter(item=>samePhrase(item,input));
  const add=(column,input,op)=>{
    const cleaned=tidy(input);
    if(!cleaned)return 'Укажите значение для «'+column+'».';
    if(op){
      if(minor(cleaned)==null)return 'Для «'+column+'» укажите число для сравнения.';
      filters.push({column,values:[cleaned],op});
    }else{
      const matches=knownValue(column,cleaned);
      const numeric=/сумм|цен[аыу]|стоимост|количеств/iu.test(column)&&minor(cleaned)!=null;
      filters.push({column,values:matches.length===1?matches:[cleaned],...(numeric&&{op:'number'})});
    }
    return null;
  };

  const sortMatch=text.match(/^(?:отсортируй|сортируй)\s+по\s+(.+?)(?:\s+по\s+(убыванию|возрастанию))?[.!?]*$/iu);
  if(sortMatch){
    const column=columnNamed(tidy(sortMatch[1]));
    return column?{filters,sort:{column,direction:fold(sortMatch[2])==='убыванию'?'desc':'asc'}}:fail('Колонка для сортировки не найдена.');
  }
  const total=/посчитай|суммируй|какая сумма|сумма по|сколько всего/iu.test(text)
    ?columns.find(c=>/сумм|цен|стоимост|количество/iu.test(c)&&tokens(value).some(word=>sameWord(word,tokens(c)[0]))):undefined;
  const explicit=text.match(/\s(?:где|where)(?:\s+(.*))?$/iu)?.[1]??(refinePrefix.test(text)?text.replace(refinePrefix,''):null);
  if(explicit===''||/\s(?:где|where)\s*$/iu.test(text))return fail('Уточните условие, например «Сумма больше 1000».');
  if(explicit){
    const parts=splitWorkspaceClauses(explicit).flatMap(part=>part.split(/\s+и\s+(?=[\p{L}\d ,]{1,48}\s*(?:[=<>]|\s(?:не )?(?:больше|меньше)\s))/iu));
    for(const part of parts){
      const parsed=part.match(condition);
      if(!parsed){
        if(!/^оставь\s+только/iu.test(text))return fail('Уточните условие, например «Сумма больше 1000».');
        break;
      }
      const column=columnNamed(tidy(parsed[1]));
      if(!column)return fail('Колонка «'+tidy(parsed[1])+'» не найдена.');
      const error=add(column,parsed[3],symbols[fold(parsed[2])]);
      if(error)return fail(error);
    }
    if(filters.length)return {filters,totalColumn:total};
  }
  if(/за (?:месяц|неделю|декабрь|ноябрь)|за период|по дате|просрочен/iu.test(text)){
    return fail('Укажите точную дату в условии по колонке. Для обязательств на неделю запросите сводку бизнеса.');
  }
  if(/неоплачен|не оплат|к оплате|оплачен/u.test(value)){
    const col=paymentCol??(paySchema?status:null);
    if(!col)return fail('В этой таблице нет признака оплаты. Добавьте поле «Статус оплаты» или используйте платёжный календарь.');
    const unpaid=/неоплачен|не оплат|к оплате/u.test(value);
    return {filters:[{column:col,values:unpaid?['К оплате','Не оплачен','Не оплачено','Нет']:['Оплачен','Оплачено','Да']}],totalColumn:total};
  }
  if(stage&&/открыт|активн/u.test(value))return {filters:[{column:stage,values:['В работе','Новая','Переговоры','Согласование']}],totalColumn:total};
  const labelled=[
    [text.match(/(?:со статусом|на стадии)\s+(.+)$/iu),status??stage],
    [text.match(/(?:в команде|из команды|в отделе)\s+(.+)$/iu),team],
    [text.match(/(?:за котор\p{L}*\s+)?отвечает\s+(.+)$/iu),assignee],
  ].find(([match])=>match);
  if(labelled){
    if(!labelled[1])return fail('В таблице нет нужного поля для условия.');
    const error=add(labelled[1],labelled[0][1]);
    return error?fail(error):{filters,totalColumn:total};
  }

  const utterance=tokens(explicit??value);
  const candidates=[];
  if(!/обновленную выборку/u.test(value))for(const column of columns){
    for(const cell of fieldValues(column)){
      const term=tokens(cell);
      if(!term.length||!term.some(word=>/^\p{L}{4,}$/u.test(word))||fold(cell)===fold(view.title))continue;
      if(utterance.some((_,i)=>term.every((word,j)=>utterance[i+j]&&sameWord(utterance[i+j],word)))){
        candidates.push({column,cell,length:term.length});
      }
    }
  }
  const longest=Math.max(0,...candidates.map(x=>x.length));
  const best=candidates.filter(x=>x.length===longest);
  if(best.length===1)filters.push({column:best[0].column,values:[best[0].cell]});
  else if(best.length>1)return fail('Найдено несколько подходящих значений. Укажите колонку и значение.');
  else if(continuation&&explicit)return fail('Уточните колонку и значение. Подходящих строк для этого условия не найдено.');
  else if(/\bwhere\b|[=<>]/iu.test(text))return fail('Укажите колонку и значение условия.');
  return {filters,totalColumn:total};
}
