// Plain-text extractor for TXT and MD. The decoder tries, in order: BOM-declared
// UTF-8/UTF-16LE/UTF-16BE, strict UTF-8, then a Windows-1251 fallback only when the
// high-byte structure looks Cyrillic (mirrors src/datasets/csv.mjs). Binary uploads are
// rejected instead of being shown as mojibake; the checks run on decoded text only.
import {normalizeText, cleanControls, tidyLines, textResult} from './text-utils.mjs';
import {looksCp1251} from '../../datasets/csv.mjs';

const utf8Strict = new TextDecoder('utf-8', {fatal: true});
const cp1251Loose = new TextDecoder('windows-1251', {fatal: false});
const utf16le = new TextDecoder('utf-16le', {fatal: true});
const utf16be = new TextDecoder('utf-16be', {fatal: true});

function hasBinaryControls(bytes){
  for (const byte of bytes) if (byte < 0x20 && byte!==0x09 && byte!==0x0a && byte!==0x0d || byte===0x7f) return true;
  return false;
}

export function extractPlainText({name, format, bytes, limit}){
  const warnings = [];
  const fail=(code,message)=>({name,format,status:'error',text:'',warnings,errors:[{code,message}]});
  if (!bytes.length)return fail('empty','Файл пуст.');
  if(bytes.subarray(0,5).toString()==='%PDF-'||bytes.subarray(0,4).equals(Buffer.from('PK\x03\x04')))
    return fail('mismatch','Содержимое файла не соответствует расширению текстового документа.');
  let text;
  if (bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf) {
    try { text = utf8Strict.decode(bytes.subarray(3)); }
    catch {
      return {name, format, status: 'error', text: '', warnings, errors: [{code: 'encoding', message: 'Файл начинается с BOM UTF-8, но содержит недопустимые байты.'}]};
    }
  } else if (bytes[0] === 0xff && bytes[1] === 0xfe || bytes[0] === 0xfe && bytes[1] === 0xff) {
    try {text=(bytes[0]===0xff?utf16le:utf16be).decode(bytes.subarray(2));}
    catch{return fail('encoding','Файл содержит некорректный UTF-16. Сохраните его в UTF-8.');}
  } else if (hasBinaryControls(bytes)) {
    return {name, format, status: 'error', text: '', warnings, errors: [{code: 'binary', message: 'Файл содержит двоичные данные. Загрузите текстовый документ.'}]};
  } else {
    try {
      text = utf8Strict.decode(bytes);
    } catch {
      if (!looksCp1251(bytes)) {
        return {name, format, status: 'error', text: '', warnings, errors: [{code: 'encoding', message: 'Файл не в кодировке UTF-8. Сохраните его в UTF-8.'}]};
      }
      text = cp1251Loose.decode(bytes);
      warnings.push({code: 'encoding', message: 'Файл прочитан как Windows-1251. Для надёжности сохраните его в UTF-8.'});
    }
  }
  // A stray NUL means the "text" is actually a binary payload that slipped past the
  // control check (e.g. a UTF-16 stream that lacked its BOM and decoded as UTF-8).
  if (text.includes('\u0000')) {
    return {name, format, status: 'error', text: '', warnings, errors: [{code: 'binary', message: 'Файл содержит двоичные данные. Загрузите текстовый документ.'}]};
  }
  const cleaned = tidyLines(cleanControls(normalizeText(text)));
  if(!cleaned)return fail('empty','В документе нет текста.');
  return textResult({name,format,status:'ok',text:cleaned,warnings,limit});
}
