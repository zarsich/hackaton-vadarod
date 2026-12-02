// DOCX extractor. The archive is unpacked read-only via `unzip -p` (stdout only, never
// to disk) and only `word/document.xml` is read. Paragraphs become lines, table rows
// become tab-separated lines, runs are joined, and explicit breaks/tabs are preserved.
// This is a plain-text reader: heading/list hints are retained; field instructions,
// deleted runs and embedded objects are not processed.
import {mkdtemp, rm, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {decodeEntities, normalizeText, cleanControls, tidyLines, textResult} from './text-utils.mjs';
import {runTool, ToolUnavailableError, ToolLimitError, ToolFailureError} from './execute.mjs';

const ZIP_MAGIC = Buffer.from('PK\u0003\u0004', 'binary');
const DOCUMENT_ENTRY = 'word/document.xml';
const wml=/\bxmlns(?::([\w.-]+))?\s*=\s*["'](?:http:\/\/schemas\.openxmlformats\.org\/wordprocessingml\/2006\/main|http:\/\/purl\.oclc\.org\/ooxml\/wordprocessingml\/main)["']/u;
const cfb=Buffer.from('D0CF11E0A1B11AE1','hex');

const result = (name, status, text, warnings, errors) => ({name, format: 'docx', status, text, warnings, errors});

// One left-to-right pass with a depth cap. It never resolves entities or links.
// Validate XML tag balance so stray values in damaged files are not used in payments.
function docxDocumentText(xml,prefix){
  const lines=[],stack=[];
  let inBody=false,sawBody=false,skipped=0,embedded=false,paragraph,row,cell,last=0;
  const tokens=/<!--[\s\S]*?-->|<\?[^<>]*\?>|<\/?[A-Za-z_](?:[^<>"']|"[^"]*"|'[^']*')*>|[^<]+/guy;
  for(const [token] of xml.matchAll(tokens)){
    last+=token.length;
    if(token.startsWith('<!--')||token.startsWith('<?'))continue;
    if(!token.startsWith('<')){
      if(!skipped&&paragraph&&stack.at(-1)?.kind==='t')paragraph.parts.push(decodeEntities(token));
      else if(!stack.length&&token.trim())return null;
      continue;
    }
    const name=token.match(/^<\/?([\w.:-]+)/u)[1];
    const kind=prefix?(name.startsWith(prefix+':')?name.slice(prefix.length+1):null):name;
    const end=token.startsWith('</'),single=token.endsWith('/>');
    if(end){
      if(!/^<\/[\w.:-]+\s*>$/u.test(token))return null;
      const frame=stack.pop();
      if(frame?.name!==name)return null;
      if(frame.ignore){skipped--;continue;}
      if(skipped)continue;
      if(frame.body){inBody=false;continue;}
      if(!inBody)continue;
      if(kind==='p'&&paragraph){
        const out=paragraph.parts.join('');
        if(cell)cell.push(out);
        else lines.push(out&&paragraph.heading?'#'.repeat(Number(paragraph.heading))+' '+out:
          out&&paragraph.list?'- '+out:out);
        paragraph=null;
      }
      if(kind==='tc'&&cell&&row){row.push(cell.join(' ').replace(/[\t\n]+/gu,' ').trim());cell=null;}
      if(kind==='tr'&&row){lines.push(row.join('\t'));row=null;}
      continue;
    }
    if(stack.length>=256||!stack.length&&(kind!=='document'||sawBody))return null;
    const body=kind==='body'&&stack.length===1;
    const ignores=!skipped&&inBody&&(['del','moveFrom','drawing','pict','altChunk','txbxContent'].includes(kind)||
      kind==='tbl'&&Boolean(row));
    if(ignores&&kind!=='del'&&kind!=='moveFrom')embedded=true;
    if(!single){
      stack.push({name,kind,ignore:ignores,body});
      if(ignores)skipped++;
    }
    if(body){if(sawBody)return null;sawBody=true;inBody=!single;}
    if(!inBody||skipped||ignores)continue;
    if(kind==='p'&&!single)paragraph={parts:[]};
    else if(kind==='tr'&&!single)row=[];
    else if(kind==='tc'){
      if(single)row?.push('');
      else cell=[];
    }
    else if(paragraph){
      if(kind==='tab')paragraph.parts.push('\t');
      if(kind==='br'||kind==='cr')paragraph.parts.push('\n');
      if(kind==='numPr')paragraph.list=true;
      if(kind==='pStyle')paragraph.heading=/\bval=["']Heading([1-6])["']/iu.exec(token)?.[1];
    }
  }
  return last===xml.length&&sawBody&&!stack.length?{lines,embedded}:null;
}

export async function extractDocx({name, bytes, limit}){
  const warnings = [];
  const errors = [];
  const fail = (code, message) => result(name, 'error', '', warnings, [...errors, {code, message}]);
  if (!bytes.length) return fail('empty', 'Файл пуст.');
  if (bytes.subarray(0,8).equals(cfb)) {
    const stream=name=>bytes.includes(Buffer.from(name+'\0','utf16le'));
    if(stream('EncryptedPackage')&&stream('EncryptionInfo'))
      return fail('password','Документ защищён паролем. Загрузите его незашифрованную версию.');
    return stream('WordDocument')?fail('mismatch','Это файл DOC, а не DOCX. Сохраните его как DOCX и загрузите снова.')
      :fail('unreadable','Этот контейнер Word не удалось прочитать. Пересохраните документ как незашифрованный DOCX.');
  }
  if (!bytes.subarray(0, 4).equals(ZIP_MAGIC)) return fail('mismatch', 'Содержимое файла не соответствует расширению DOCX.');
  const dir = await mkdtemp(join(tmpdir(), 'saldo-doc-docx-'));
  const file = join(dir, 'document.docx');
  try {
    await writeFile(file, bytes, {mode: 0o600});
    let xml;
    try {
      // -p sends the entry to stdout; -q keeps diagnostics out of stdout.
      const data=await runTool('unzip', ['-p', '-qq', file, DOCUMENT_ENTRY],{captureStderr:true,maxStdout:4*1024*1024});
      try{
        const encoding=data[0]===0xff&&data[1]===0xfe?'utf-16le':data[0]===0xfe&&data[1]===0xff?'utf-16be':'utf-8';
        xml=new TextDecoder(encoding,{fatal:true}).decode(data);
      }catch{return fail('encoding','Текст внутри Word имеет некорректную кодировку. Пересохраните файл в Word.');}
    } catch (error) {
      if (error instanceof ToolUnavailableError) return fail('tool_unavailable', 'На сервере недоступна обработка DOCX. Загрузите TXT.');
      if (error instanceof ToolLimitError) return fail('too_complex', 'Документ слишком сложный для обработки.');
      if (error instanceof ToolFailureError) {
        const diagnostic=error.stderrLower??'';
        if(/password/u.test(diagnostic))return fail('password','Документ защищён паролем. Загрузите его незашифрованную версию.');
        if(/filename not matched/u.test(diagnostic))return fail('mismatch','В архиве отсутствует основной текст DOCX. Проверьте формат файла.');
        return fail('unreadable','Не удалось открыть DOCX. Проверьте, открывается ли файл, или пересохраните его.');
      }
      throw error;
    }
    const namespace=wml.exec(xml);
    if(!namespace||/<!DOCTYPE\b/iu.test(xml))return fail('unreadable','Не удалось прочитать XML документа Word.');
    const parsed=docxDocumentText(xml,namespace[1]??'');
    if(!parsed)return fail('unreadable','Не удалось прочитать основной текст Word. Пересохраните файл.');
    const text=tidyLines(parsed.lines.map(line=>cleanControls(normalizeText(line))).join('\n'),{keepTabs:true});
    if(!text.trim()&&!parsed.embedded)return fail('empty','В документе Word нет текста.');
    if(!text.trim())return {name,format:'docx',status:'partial',text:'',warnings:[{code:'no_text',
      message:'В Word нет читаемого текста. OCR для встроенных изображений не поддерживается.'}],errors:[]};
    if(parsed.embedded)warnings.push({code:'embedded',message:'Встроенные изображения и вложенные фрагменты Word не прочитаны.'});
    return textResult({name,format:'docx',status:warnings.length?'partial':'ok',text,warnings,limit});
  } finally {
    await rm(dir, {recursive: true, force: true}).catch(() => {});
  }
}
