// Column typing for dataset previews and saved views. Types are advisory (the saved
// view stores text either way) and are derived from values alone, never from headers.
import {foldWorkspace as fold} from '../workspace-language.mjs';

const isoDay=/^(\d{4})-(\d{2})-(\d{2})$/u;
const isoDateTime=/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d{1,6})?)?(?:Z|[+-]\d{2}:?\d{2})?$/u;
const ruDay=/^(\d{1,2})[./](\d{1,2})[./](\d{4})$/u;
const ruDayTime=/^(\d{1,2})[./](\d{1,2})[./](\d{4})\s+(\d{1,2}):(\d{2})(?::(\d{2}))?$/u;
const number=/^(?:[+-]?\d+(?:[.,]\d+)?|[+-]?\d{1,3}(?:[ \u00a0\u202f]\d{3})+(?:[.,]\d+)?)$/u;
const suffixedNumber=/^((?:[+-]?\d+(?:[.,]\d+)?|[+-]?\d{1,3}(?:[ \u00a0\u202f]\d{3})+(?:[.,]\d+)?))(?:\u00a0|[ \u00a0\u202f])?(?:%|₽|\p{Sc}|byn|usd|eur|rub|руб\.?)$/iu;
const boolean=/^(?:true|false|да|нет|yes|no|истина|ложь)$/iu;

export function validIsoDay(value){
  const match=isoDay.exec(value);
  if(!match)return false;
  const [,y,m,d]=match.map(Number);
  if(m<1||m>12||d<1)return false;
  const date=new Date(Date.UTC(y,m-1,d));
  return date.getUTCFullYear()===y&&date.getUTCMonth()===m-1&&date.getUTCDate()===d;
}
const isoDayFromParts=(y,m,d)=>String(y).padStart(4,'0')+'-'+String(m).padStart(2,'0')+'-'+String(d).padStart(2,'0');
export function toIsoDate(value){
  const text=String(value??'').trim();
  if(validIsoDay(text))return text;
  if(isoDateTime.test(text)&&validIsoDay(text.slice(0,10)))return text.slice(0,10);
  const ru=ruDay.exec(text);
  if(ru){const iso=isoDayFromParts(ru[3],ru[2],ru[1]);return validIsoDay(iso.slice(0,10))&&Number(ru[1])<=31&&Number(ru[2])<=12?iso:null;}
  const stamp=ruDayTime.exec(text);
  if(stamp){
    const iso=isoDayFromParts(stamp[3],stamp[2],stamp[1]);
    if(validIsoDay(iso)&&Number(stamp[4])<24&&Number(stamp[5])<60&&Number(stamp[6]??0)<60)return iso;
  }
  return null;
}
export const hasTime=value=>{
  const text=String(value??'').trim();
  return Boolean((isoDateTime.test(text)||ruDayTime.test(text))&&toIsoDate(text));
};
const hasDigits=value=>/\d/u.test(value);
export const isNumber=value=>{const text=String(value??'').trim();return hasDigits(text)&&(number.test(text)||suffixedNumber.test(text));};
export const isBoolean=value=>boolean.test(String(value??'').trim());

export function cellType(value){
  const text=String(value??'').trim();
  if(text==='')return null;
  if(hasTime(text))return 'date';
  if(toIsoDate(text))return 'date';
  if(isNumber(text))return 'number';
  if(isBoolean(text))return 'boolean';
  return 'string';
}

// A date-looking column whose values mix formats keeps the textual form unless they
// all identify a real date; one stray value keeps the column textual so nothing is
// silently reinterpreted. An empty column is textual as well.
export function columnType(values){
  const types=new Set();
  for(const value of values){
    const type=cellType(value);
    if(type)types.add(type);
  }
  if(!types.size)return 'string';
  if(types.size===1)return [...types][0];
  if(types.size===2&&types.has('date')&&types.has('number')){
    const dates=values.filter(value=>cellType(value)==='date');
    const rest=values.filter(value=>cellType(value)==='number');
    if(rest.every(value=>/^\d{4}$/u.test(String(value).trim())))return 'date';
    if(dates.length===rest.length)return 'string';
  }
  return 'string';
}

// Loose day matcher used only for deciding whether a header names a date column.
export function isDayName(name){
  return /\bдат|\bсрок|день|дата|date|deadline|due|\bstart\b|\bend\b|начал|окончан|период/iu.test(fold(name));
}

// Column names keep their exact text; a worksheet without headers gets stable names.
export function headerNames(cells){
  return cells.map((cell,index)=>{
    const name=String(cell??'');
    return {name:name.trim()===''?'Колонка '+(index+1):name, empty:name.trim()===''};
  });
}
export const sameName=(a,b)=>fold(a)===fold(b);
