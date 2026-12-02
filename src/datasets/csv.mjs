// RFC 4180-style CSV reader for owner-uploaded files. It is a data reader only:
// nothing here evaluates content, and no cell text leaves the process.
import {datasetLimits} from './limits.mjs';
import {requireThat} from '../errors.mjs';

const utf8=new TextDecoder('utf-8',{fatal:true});
const cp1251=new TextDecoder('windows-1251',{fatal:false});
const additionalCyrillic=new Set([0xa1,0xa2,0xa3,0xa5,0xa8,0xaa,0xaf,0xb2,0xb3,0xb4,0xb8,0xba,0xbc,0xbd,0xbe,0xbf]);

// Windows-1251 is recognised from its high-byte structure. Only decoded text is used:
// raw bytes are never sent anywhere, and the UTF-8 decoder above is tried first.
export function looksCp1251(bytes){
  let high=0,cyrillic=0,control=0;
  for(const byte of bytes){
    if(byte<0x80)continue;
    high++;
    if(byte>=0xc0||additionalCyrillic.has(byte))cyrillic++;
    else if(byte===0x98||byte===0xa0||(byte>=0x80&&byte<=0x9f))control++;
  }
  return high>0&&cyrillic/high>=0.75&&control/high<=0.05;
}

export function decodeText(bytes){
  const body=bytes[0]===0xef&&bytes[1]===0xbb&&bytes[2]===0xbf?bytes.subarray(3):bytes;
  requireThat(!body.subarray(0,Math.min(body.length,4096)).includes(0),'Файл содержит двоичные данные. Загрузите CSV или XLSX.',422);
  requireThat(body.length<=datasetLimits.maxCsvChars,'Текстовый файл слишком большой. Разделите его на части.',413);
  try{return {text:utf8.decode(body),encoding:'utf-8'};}
  catch(error){
    requireThat(looksCp1251(body),'Файл не в кодировке UTF-8. Сохраните CSV в UTF-8.',422);
    return {text:cp1251.decode(body),encoding:'windows-1251'};
  }
}

// The decoded text is what SQLite will store, so it is bounded independently of the
// compressed or multibyte upload size.
export function checkDecodedText(text){
  requireThat(text.length<=datasetLimits.maxTextChars,'Файл раскрывается в слишком много текста. Разделите данные на несколько файлов.',413);
}

const candidates=[',',';','\t','|'];
function sniffLine(text){
  let quoted=false;
  const counts=new Map(candidates.map(c=>[c,0]));
  let quotes=0;
  for(let i=0;i<text.length;i++){
    const ch=text[i];
    if(ch==='"'){if(quoted&&text[i+1]==='"'){i++;continue;}quoted=!quoted;quotes++;continue;}
    if(ch==='\n'||ch==='\r')break;
    if(!quoted&&counts.has(ch))counts.set(ch,counts.get(ch)+1);
  }
  const ranked=[...counts].sort((a,b)=>b[1]-a[1]);
  return {delimiter:ranked[0][1]>0||quotes>0?ranked[0][0]:',',consistent:quotes%2===0&&ranked[0][1]>0};
}

export function readCsv(input){
  const text=String(input).replace(/^\uFEFF/u,'');
  const {delimiter}=sniffLine(text);
  const rows=[];
  let row=[],cell='',quoted=false,closedQuote=false,lineChars=0;
  const endCell=()=>{row.push(cell);cell='';closedQuote=false;};
  const endRow=()=>{
    endCell();rows.push(row);row=[];lineChars=0;
    requireThat(rows.length<=datasetLimits.maxRows+1,'В файле больше '+datasetLimits.maxRows+' строк. Разделите его на части.',413);
  };
  for(let i=0;i<text.length;i++){
    const ch=text[i];
    if(quoted){
      if(ch==='"'){
        if(text[i+1]==='"'){cell+='"';i++;}
        else {quoted=false;closedQuote=true;}
      }else cell+=ch;
    }else if(closedQuote&&ch!==delimiter&&ch!=='\r'&&ch!=='\n')
      requireThat(false,'Лишние символы после закрывающей кавычки в CSV.',422);
    else if(ch==='"'&&cell==='')quoted=true;
    else if(ch===delimiter)endCell();
    else if(ch==='\n')endRow();
    else if(ch==='\r'){if(text[i+1]==='\n')i++;endRow();}
    else cell+=ch;
    requireThat(++lineChars<=datasetLimits.maxCsvLineChars,'Слишком длинная строка CSV.',413);
    requireThat(cell.length<=datasetLimits.maxCellChars*4,'Слишком длинная ячейка CSV.',413);
  }
  requireThat(!quoted,'Незакрытые кавычки в CSV. Проверьте файл.',422);
  if(cell!==''||row.length||closedQuote)endRow();
  // A trailing line break does not create a record.
  if(rows.length&&rows.at(-1).length===1&&rows.at(-1)[0]===''&&/[\r\n]$/u.test(text))rows.pop();
  return {delimiter,rows};
}

// Raw scanner output keeps text exactly as written. Dedupe/limits are applied by
// the caller so that a rejected file reports a precise reason instead of truncation.
const controls=/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/u;
export function cleanCell(value){
  const text=String(value??'');
  requireThat(!controls.test(text),'Ячейка содержит недопустимые управляющие символы.',422);
  return text;
}
