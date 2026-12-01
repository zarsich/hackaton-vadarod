import {parseScenarioLanguage} from './scenario-language.mjs';

export const foldWorkspace = value => String(value??'').trim().toLowerCase().replace(/ё/gu,'е');
const tokens = value => foldWorkspace(value).match(/[\p{L}\d]+/gu)??[];
const base = word => word.replace(/^закуп(?:ка|ки|ок|ках|ку|ке|ками)$/u,'закупк')
  .replace(/^(\p{L}{4,}?)(?:ого|его|ами|ями|ых|их|ые|ие|ах|ях|ов|ев|ой|ый|ая|ия|ом|а|я|и|ы|у|е)$/u,'$1');

function oneEdit(a,b){
  if(Math.abs(a.length-b.length)>1)return false;
  const [short,long]=a.length<=b.length?[a,b]:[b,a];
  let i=0,j=0,errors=0;
  while(i<short.length){
    if(short[i]===long[j]){i++;j++;continue;}
    if(++errors>1)return false;
    if(short.length===long.length)i++;
    j++;
  }
  return errors+long.length-j<=1;
}

export function resolveTitle(text,views){
  const subject=String(text).split(/\sгде\s|[,;]\s|\s(?:поставщик|товар|сумма|ответственный)\s*=/iu)[0];
  const quoted=subject.match(/(?:^|(?:в|таблиц\p{L}*|представлен\p{L}*|покажи|показать|открой|найди)\s+)[«“"]([^»”"]+)[»”"]/iu)?.[1];
  if(quoted)return views.filter(view=>foldWorkspace(view.title)===foldWorkspace(quoted));
  const utterance=tokens(subject.replace(/[«“"][^»”"]+[»”"]/gu,''));
  let score=0,matches=[];
  for(const view of views){
    const title=tokens(view.title);
    if(!title.length)continue;
    for(let i=0;i+title.length<=utterance.length;i++){
      const segment=utterance.slice(i,i+title.length);
      const differences=title.filter((word,index)=>word!==segment[index]);
      const rank=!differences.length?3:title.every((word,index)=>base(word)===base(segment[index]))?2:
        differences.length===1&&title.every((word,index)=>word===segment[index]||
          word.length>=5&&segment[index].length>=4&&oneEdit(word,segment[index]))?1:0;
      if(!rank)continue;
      const weight=rank*100+title.length;
      if(weight>score){matches=[];score=weight;}
      if(weight===score&&!matches.includes(view))matches.push(view);
    }
  }
  return matches;
}

export function splitWorkspaceClauses(text){
  const parts=[];
  let start=0,closing;
  const quote={'«':'»','“':'”','„':'”','"':'"'};
  for(let i=0;i<text.length;i++){
    const ch=text[i];
    if(closing){if(ch===closing)closing=undefined;continue;}
    if(quote[ch]){closing=quote[ch];continue;}
    if(ch===','&&!(/\d/u.test(text[i-1]??'')&&/\d/u.test(text[i+1]??''))||ch===';'){
      parts.push(text.slice(start,i).trim());start=i+1;
    }
  }
  return [...parts,text.slice(start).trim()].filter(Boolean);
}
export const stripQuotes = value => value.trim().replace(/^[«“"]|[»”"]$/gu,'').trim();

export function extractCells(text,columns,asOf){
  const values=Object.create(null),unknown=[];
  const normalizedLabel=label=>tokens(label).map(base).join(' ');
  const matchColumn=name=>{
    const normalized=normalizedLabel(name);
    return columns.find(label=>foldWorkspace(label)===foldWorkspace(name))??
      columns.find(label=>normalizedLabel(label)===normalized||
        /^сумм(?:а|у|ы)?$/u.test(normalized)&&/^сумм\p{L}*[, ]+byn$/u.test(foldWorkspace(label)));
  };
  const set=(column,value)=>{
    const raw=stripQuotes(value.trim().replace(/[.!?]$/u,''));
    if(/^(?:оставь\s+)?(?:пустым|пустой|пусто|без значения|—)$/iu.test(raw)){values[column]='';return;}
    if(/(?:срок|дата|дедлайн)/iu.test(column)){
      const date=parseScenarioLanguage(raw,{asOf}).date;
      const relative=date??parseScenarioLanguage('через '+raw,{asOf}).date;
      if(relative){values[column]=relative;return;}
    }
    const number=raw.replace(/\s+/gu,'').replace(/(?:руб(?:лей|ля|ль)?|byn)$/iu,'').replace(',','.');
    if(/сумм|цен[аыу]|стоимост|количество/iu.test(column)&&/^-?\d+(?:\.\d{1,2})?$/u.test(number)){
      values[column]=number;return;
    }
    values[column]=raw;
  };
  const where=text.search(/\sгде\s/iu);
  const fragments=splitWorkspaceClauses(where>=0?text.slice(where).replace(/^\sгде\s+/iu,''):text);
  for(const fragment of fragments){
    if(/[|]/u.test(fragment))continue;
    const clause=fragment.replace(/^(?:(?:а\s+)?(?:и\s+)?(?:добавь|поменяй|измени|исправь)\s+)?/iu,'');
    const named=clause.match(/^([\p{L}\d][\p{L}\d ()_.-]{0,48}?)\s*=\s*(.*)$/u);
    if(named){
      const column=matchColumn(named[1]);
      if(column)set(column,named[2]);else unknown.push(named[1].trim());
      continue;
    }
    const implicit=clause.match(/^([\p{L}-]+)\s+(?:(?:на|это)\s+)?(.+)$/u);
    const column=implicit&&matchColumn(implicit[1]);
    if(column&&!/^(?:тот же|та же)$/iu.test(implicit[2]))set(column,implicit[2]);
  }
  const supplier=columns.find(label=>/^поставщик$/iu.test(label));
  const amount=columns.find(label=>/^сумма(?:[, ]+byn)?$/iu.test(label));
  const prefix=fragments[0]??'';
  const lead=prefix.match(/(?:^|\s)у\s+(.+?)(?=\s+на\s+\d|$)/iu);
  const price=prefix.match(/(?:^|\s)на\s+(\d+(?:[ \u00a0]\d{3})*(?:[.,]\d+)?(?:\s*(?:byn|руб(?:лей|ля)?))?)(?![\d.,])/iu);
  if(supplier&&lead&&!Object.hasOwn(values,supplier))set(supplier,lead[1]);
  if(amount&&price&&!Object.hasOwn(values,amount))set(amount,price[1]);
  const scheduled=text.match(/оплатить\s+(.+?)\s*[.!?]*$/iu);
  if(scheduled&&/^добавь\s+закупк/iu.test(prefix)){
    const patch=parseScenarioLanguage(text,{asOf});
    const due=columns.find(column=>/^дата оплаты$/iu.test(column));
    const currency=columns.find(column=>/^валюта$/iu.test(column));
    const status=columns.find(column=>/^статус(?: оплаты)?$/iu.test(column));
    const product=columns.find(column=>/^товар$/iu.test(column));
    const description=prefix.match(/^добавь\s+закупк\p{L}*\s+(.+?)\s+на\s+\d/iu)?.[1];
    if(due&&patch.date&&!Object.hasOwn(values,due))values[due]=patch.date;
    if(currency&&patch.currency&&!Object.hasOwn(values,currency))values[currency]=patch.currency;
    if(status&&patch.date&&!Object.hasOwn(values,status))values[status]='К оплате';
    if(product&&description&&!Object.hasOwn(values,product))values[product]=description;
  }
  return {values,unknown};
}
