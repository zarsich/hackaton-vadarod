// Minimal, bounded XLSX reader. The archive is parsed in memory: no entry is ever
// written to disk and no XML is interpreted beyond values, shared strings, inline
// strings and serial date number formats. Formulas, macros and external links are
// ignored by construction rather than executed.
import {crc32,inflateRawSync} from 'node:zlib';
import {datasetLimits} from './limits.mjs';
import {requireThat} from '../errors.mjs';
import {cleanCell} from './csv.mjs';

function decodeEntities(text){
  return text.replace(/&(?:#(\d{1,7})|#x([\da-f]{1,6})|(amp|lt|gt|quot|apos));/gi,(all,dec,hex,named)=>{
    if(named)return {amp:'&',lt:'<',gt:'>',quot:'"',apos:"'"}[named.toLowerCase()];
    const code=dec?Number(dec):Number.parseInt(hex,16);
    return code>0&&code<=0x10ffff&&!(code>=0xd800&&code<=0xdfff)?String.fromCodePoint(code):all;
  });
}
function attribute(source,name){
  const key=name.replace(/[.*+?^${}()|[\]\\]/g,'\\$&');
  const quoted=new RegExp('(?:^|\\s)'+key+'\\s*=\\s*"([^"]*)"','u').exec(source);
  if(quoted)return decodeEntities(quoted[1]);
  const single=new RegExp('(?:^|\\s)'+key+"\\s*=\\s*'([^']*)'",'u').exec(source);
  return single?decodeEntities(single[1]):null;
}
function textOf(xml){
  let out='';
  for(const [,run] of xml.matchAll(/<t(?:\s[^>]*)?>([\s\S]*?)<\/t>/g))out+=decodeEntities(run);
  return out;
}
function pathOf(name){return name.replace(/^\/+/,'');}
function resolveTarget(base,name){
  if(name.startsWith('/'))return pathOf(name);
  const parts=base.split('/').slice(0,-1);
  for(const part of name.split('/')){
    if(part==='..')parts.pop();
    else if(part!=='.'&&part!=='')parts.push(part);
  }
  return parts.join('/');
}

function readZip(bytes){
  const buf=Buffer.isBuffer(bytes)?bytes:Buffer.from(bytes);
  requireThat(buf.subarray(0,4).equals(Buffer.from('PK\u0003\u0004')),'Содержимое файла не соответствует расширению XLSX.',422);
  let eocd=-1;
  for(let i=buf.length-22;i>=Math.max(0,buf.length-22-0xffff);i--){
    if(buf.readUInt32LE(i)===0x06054b50&&i+22+buf.readUInt16LE(i+20)===buf.length){eocd=i;break;}
  }
  requireThat(eocd>=0,'Архив XLSX повреждён.',422);
  requireThat(buf.readUInt16LE(eocd+4)===0&&buf.readUInt16LE(eocd+6)===0,'Многотомные архивы не поддерживаются.',415);
  const count=buf.readUInt16LE(eocd+10),directory=buf.readUInt32LE(eocd+16);
  requireThat(directory+buf.readUInt32LE(eocd+12)===eocd&&buf.readUInt16LE(eocd+8)===count,'Каталог XLSX повреждён.',422);
  requireThat(count>0&&count<=datasetLimits.maxZipEntries,'В XLSX слишком много файлов.',413);
  const entries=new Map();
  let offset=directory,total=0;
  for(let i=0;i<count;i++){
    requireThat(offset+46<=eocd&&buf.readUInt32LE(offset)===0x02014b50,'Таблица каталога XLSX повреждена.',422);
    const flags=buf.readUInt16LE(offset+8),method=buf.readUInt16LE(offset+10);
    const checksum=buf.readUInt32LE(offset+16);
    const compressed=buf.readUInt32LE(offset+20),size=buf.readUInt32LE(offset+24);
    const nameLength=buf.readUInt16LE(offset+28),extra=buf.readUInt16LE(offset+30),comment=buf.readUInt16LE(offset+32);
    const local=buf.readUInt32LE(offset+42);
    const fileName=buf.subarray(offset+46,offset+46+nameLength),name=fileName.toString('utf8');
    offset+=46+nameLength+extra+comment;
    requireThat(offset<=eocd&&nameLength>0&&!entries.has(name),'Таблица каталога XLSX повреждена.',422);
    requireThat(!(flags&0x41),'XLSX защищён паролем.',422);
    requireThat([0,8].includes(method),'Неподдерживаемый метод сжатия в XLSX.',422);
    requireThat(size<=datasetLimits.maxZipBytes,'Файл внутри XLSX слишком большой.',413);
    requireThat(method!==0||compressed===size,'Размер файла в каталоге XLSX не совпадает с данными.',422);
    requireThat(size<=compressed*datasetLimits.maxZipRatio,'Возможная zip-бомба: файл внутри XLSX несоразмерно сжат.',413);
    total+=size;
    requireThat(total<=datasetLimits.maxZipBytes,'Распакованный XLSX слишком большой.',413);
    requireThat(local+30<=directory&&buf.readUInt32LE(local)===0x04034b50,'Данные XLSX повреждены.',422);
    const dataStart=local+30+buf.readUInt16LE(local+26)+buf.readUInt16LE(local+28);
    requireThat(dataStart+compressed<=directory&&buf.readUInt16LE(local+6)===flags&&buf.readUInt16LE(local+8)===method&&
      buf.readUInt16LE(local+26)===nameLength&&buf.subarray(local+30,local+30+nameLength).equals(fileName),
      'Данные XLSX не соответствуют каталогу.',422);
    if(!(flags&8))requireThat(buf.readUInt32LE(local+14)===checksum&&buf.readUInt32LE(local+18)===compressed&&buf.readUInt32LE(local+22)===size,
      'Размер или контрольная сумма файла XLSX не совпадает с каталогом.',422);
    entries.set(name,{method,compressed,size,checksum,local,dataStart});
  }
  requireThat(offset===eocd,'Таблица каталога XLSX повреждена.',422);
  let end=0;
  for(const entry of [...entries.values()].sort((a,b)=>a.local-b.local)){
    requireThat(entry.local>=end,'Записи архива XLSX перекрываются.',422);
    end=entry.dataStart+entry.compressed;
  }
  function read(name){
    const entry=entries.get(name);
    if(!entry)return null;
    const raw=buf.subarray(entry.dataStart,entry.dataStart+entry.compressed);
    let out=raw;
    if(entry.method===8){
      try{out=inflateRawSync(raw,{maxOutputLength:Math.max(1,entry.size)});}
      catch{requireThat(false,'Не удалось распаковать XLSX. Проверьте файл или пересохраните его.',422);}
    }
    requireThat(out.length===entry.size&&crc32(out)===entry.checksum,'Данные XLSX повреждены: не совпадает контрольная сумма или размер.',422);
    const text=out.toString('utf8');
    requireThat(!/<!DOCTYPE\b/iu.test(text),'XML с внешними декларациями в XLSX не поддерживается.',422);
    return text;
  }
  return {names:[...entries.keys()],read};
}

const dateFormats=new Set([14,15,16,17,22,27,28,29,30,31,32,33,34,35,36,50,51,52,53,54,55,56,57,58]);
function isDateFormat(code){
  const cleaned=String(code??'').replace(/"[^"]*"|\[[^\]]*\]|\\./g,'');
  return /[ymdhs]/i.test(cleaned)&&/d|y/i.test(cleaned);
}
function styleDates(stylesXml){
  const dates=new Set();
  if(!stylesXml)return dates;
  const custom=new Map();
  for(const [,tag] of stylesXml.matchAll(/<numFmt\b([^>]*?)\/?>/g)){
    const numId=Number(attribute(tag,'numFmtId'));
    if(Number.isSafeInteger(numId))custom.set(numId,isDateFormat(attribute(tag,'formatCode')));
  }
  const cellXfs=/<cellXfs\b[^>]*>([\s\S]*?)<\/cellXfs>/u.exec(stylesXml)?.[1]??'';
  let index=0;
  for(const [tag] of cellXfs.matchAll(/<xf\b([^>]*?)\/?>/g)){
    const id=Number(attribute(tag,'numFmtId')??0);
    if(dateFormats.has(id)||custom.get(id)===true)dates.add(index);
    index++;
  }
  return dates;
}
function serialToIso(value,date1904){
  const serial=Number(value);
  if(!Number.isFinite(serial)||serial<(date1904?0:1)||serial>=(date1904?2957004:2958466))return null;
  const days=Math.floor(serial),ms=Math.round((serial-days)*86400000);
  if(!date1904&&days===60)return null; // Excel's fictitious 29 February 1900.
  const epoch=date1904?Date.UTC(1904,0,1):Date.UTC(1899,11,days<60?31:30);
  const date=new Date(epoch+days*86400000+ms);
  if(Number.isNaN(date.getTime())||date.getUTCFullYear()>9999)return null;
  const iso=date.toISOString();
  return ms>0?iso:iso.slice(0,10);
}
function columnIndex(reference){
  const letters=/^\$?([A-Z]{1,3})\$?\d*$/u.exec(reference)?.[1]??'';
  let value=0;
  for(const ch of letters)value=value*26+(ch.charCodeAt(0)-64);
  return value-1;
}

// Parse one worksheet into dense rows of {value,type}; empty cells keep their place.
function readSheet(xml,shared,dateStyles,date1904,textChars){
  const rows=[];
  let row=null,cells=0;
  const pattern=/<row\b([^>]*?)(\/?)>|<c\b([^>]*?)(?:\/>|>([\s\S]*?)<\/c>)|<\/row>/g;
  let match;
  while((match=pattern.exec(xml))){
    if(match[1]!=null){
      requireThat(rows.length<=datasetLimits.maxRows,'В листе больше '+datasetLimits.maxRows+' записей и строки заголовков.',413);
      rows.push(new Map());row=match[2]==='/'?null:rows.at(-1);
      continue;
    }
    if(match[0]==='</row>'){row=null;continue;}
    if(!row)continue;
    const reference=attribute(match[3],'r');
    const type=attribute(match[3],'t')??'n';
    const style=Number(attribute(match[3],'s')??0);
    const body=match[4]??'';
    // Cells without an r="A1" reference carry no position we can trust; they are dropped.
    if(!reference)continue;
    const column=columnIndex(reference);
    requireThat(column>=0&&column<datasetLimits.maxColumns,'В листе больше '+datasetLimits.maxColumns+' колонок.',413);
    const v=/<v(?:\s[^>]*)?>([\s\S]*?)<\/v>/u.exec(body)?.[1];
    const put=(value,kind)=>{
      requireThat(!row.has(column),'Координата ячейки повторяется в листе XLSX.',422);
      requireThat(value.length<=datasetLimits.maxCellChars,'Ячейка XLSX длиннее '+datasetLimits.maxCellChars+' символов.',422);
      textChars.count+=value.length;
      requireThat(textChars.count<=datasetLimits.maxTextChars,'Слишком много текста на листах XLSX.',413);
      row.set(column,{value,type:kind});
    };
    if(type==='inlineStr')put(cleanCell(textOf(body)),'s');
    else if(type==='s'){
      const index=Number(v);
      requireThat(Number.isSafeInteger(index)&&index>=0&&index<shared.length,'Повреждённый индекс строк в XLSX.',422);
      put(cleanCell(shared[index]),'s');
    }else if(type==='str'||type==='e'||type==='d')put(cleanCell(decodeEntities(v??'')),type==='d'?'d':'s');
    else if(type==='b')put(v==='1'?'TRUE':'FALSE','b');
    else if(v!=null){
      const iso=dateStyles.has(style)?serialToIso(v,date1904):null;
      if(iso)put(iso,'d');else put(cleanCell(v),'n');
    }
    requireThat(++cells<=(datasetLimits.maxRows+1)*datasetLimits.maxColumns,'Лист слишком большой.',413);
  }
  return rows.map(record=>{
    const width=record.size?Math.max(...record.keys())+1:0;
    const values=[];
    for(let i=0;i<width;i++)values.push(record.get(i)??{value:'',type:null});
    return values;
  });
}
function readSharedStrings(xml){
  const values=[];
  if(!xml)return values;
  for(const [,item] of xml.matchAll(/<si(?:\s[^>]*)?>([\s\S]*?)<\/si>/g)){
    values.push(textOf(item));
    requireThat(values.length<=datasetLimits.maxRows*datasetLimits.maxColumns,'Слишком много строк в XLSX.',413);
  }
  return values;
}

export function readXlsx(bytes){
  const zip=readZip(bytes);
  const workbook=zip.read('xl/workbook.xml');
  requireThat(workbook,'Это не книга Excel.',415);
  requireThat(!zip.names.some(name=>/^xl\/vbaProject\.bin$/iu.test(name)),'Книги с макросами не поддерживаются. Пересохраните файл как XLSX без макросов.',415);
  requireThat(!zip.names.some(name=>/^xl\/externalLinks\//iu.test(name)),'Внешние связи в книге не поддерживаются. Удалите их и повторите загрузку.',415);
  const date1904=/^(?:true|1)$/u.test(attribute(/<workbookPr\b([^>]*?)\/?>/u.exec(workbook)?.[1]??'','date1904')??'');
  const rels=new Map();
  for(const [,tag] of (zip.read('xl/_rels/workbook.xml.rels')??'').matchAll(/<Relationship\b([^>]*?)\/?>/g)){
    const id=attribute(tag,'Id'),target=attribute(tag,'Target');
    if(id&&target&&attribute(tag,'TargetMode')?.toLowerCase()!=='external')rels.set(id,resolveTarget('xl/workbook.xml',target));
  }
  const sheets=[];
  const list=/<sheets\b[^>]*>([\s\S]*?)<\/sheets>/u.exec(workbook)?.[1]??'';
  for(const [,tag] of list.matchAll(/<sheet\b([^>]*?)\/?>/g)){
    requireThat(sheets.length<datasetLimits.maxSheets,'В книге больше '+datasetLimits.maxSheets+' листов.',413);
    const target=attribute(tag,'r:id');
    const path=target?rels.get(target):null;
    requireThat(path&&/^xl\/worksheets\/[^/]+\.xml$/u.test(path),'Книга XLSX не содержит ссылки на лист.',422);
    sheets.push({id:String(sheets.length+1),name:cleanCell(attribute(tag,'name')||'Лист '+(sheets.length+1)),
      hidden:(attribute(tag,'state')??'visible')!=='visible',path});
  }
  requireThat(sheets.length>0,'В книге нет листов.',422);
  requireThat(sheets.some(sheet=>!sheet.hidden),'В книге нет видимых листов.',422);
  const shared=readSharedStrings(zip.read('xl/sharedStrings.xml'));
  const dates=styleDates(zip.read('xl/styles.xml'));
  // Sheet objects are copied by callers, so the path is resolved from the sheet id.
  const paths=new Map(sheets.map(sheet=>[sheet.id,sheet.path]));
  return {sheets,rowsFor:(sheet,textChars={count:0})=>readSheet(zip.read(paths.get(sheet.id))??'',shared,dates,date1904,textChars)};
}
