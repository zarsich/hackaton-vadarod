// Test fixtures are generated locally with node:zlib only; no external service or file is read.
import {deflateRawSync} from 'node:zlib';

const crcTable=new Uint32Array(256).map((_,n)=>{
  let c=n;
  for(let k=0;k<8;k++)c=c&1?0xedb88320^(c>>>1):c>>>1;
  return c>>>0;
});
function crc32(buffer){
  let value=0xffffffff;
  for(const byte of buffer)value=crcTable[(value^byte)&0xff]^(value>>>8);
  return (value^0xffffffff)>>>0;
}

export function zip(entries,{deflate=true}={}){
  const locals=[],centrals=[];
  let offset=0;
  for(const [name,content] of entries){
    const data=Buffer.isBuffer(content)?content:Buffer.from(content);
    const compressed=deflate?deflateRawSync(data):data;
    const method=deflate?8:0;
    const header=Buffer.alloc(30);
    header.writeUInt32LE(0x04034b50,0);header.writeUInt16LE(20,4);header.writeUInt16LE(0x0800,6);
    header.writeUInt16LE(method,8);header.writeUInt32LE(crc32(data),14);
    header.writeUInt32LE(compressed.length,18);header.writeUInt32LE(data.length,22);
    header.writeUInt16LE(Buffer.byteLength(name),26);
    const local=Buffer.concat([header,Buffer.from(name),compressed]);
    const central=Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50,0);central.writeUInt16LE(20,4);central.writeUInt16LE(20,6);
    central.writeUInt16LE(0x0800,8);central.writeUInt16LE(method,10);central.writeUInt32LE(crc32(data),16);
    central.writeUInt32LE(compressed.length,20);central.writeUInt32LE(data.length,24);
    central.writeUInt16LE(Buffer.byteLength(name),28);central.writeUInt32LE(offset,42);
    centrals.push(Buffer.concat([central,Buffer.from(name)]));
    locals.push(local);
    offset+=local.length;
  }
  const directory=Buffer.concat(centrals);
  const end=Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50,0);end.writeUInt16LE(entries.length,8);end.writeUInt16LE(entries.length,10);
  end.writeUInt32LE(directory.length,12);end.writeUInt32LE(offset,16);
  return Buffer.concat([...locals,directory,end]);
}

const esc=value=>String(value).replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;').replace(/"/g,'&quot;');
export const columnName=index=>{
  let name='';
  for(let n=index+1;n>0;n=Math.floor((n-1)/26))name=String.fromCharCode(65+((n-1)%26))+name;
  return name;
};

// cells: arrays of values per row. Strings become shared strings; {n} numbers; {d} ISO dates
// are written as Excel serial numbers with a date style (numFmtId 14).
export function sheetXml(rows,{shared=[],styles=false}={}){
  const body=rows.map((cells,rowIndex)=>{
    const items=cells.map((cell,col)=>{
      const ref=columnName(col)+(rowIndex+1);
      if(cell&&typeof cell==='object'&&cell.d){
        const serial=(Date.parse(cell.d+'T00:00:00Z')-Date.UTC(1899,11,30))/86400000;
        return `<c r="${ref}" s="${styles?1:0}"><v>${serial}</v></c>`;
      }
      if(cell&&typeof cell==='object'&&'n' in cell)return `<c r="${ref}"><v>${cell.n}</v></c>`;
      // An empty cell is omitted entirely, as Excel writes it.
      if(cell===null||cell===undefined||cell==='')return '';
      const index=shared.includes(String(cell))?shared.indexOf(String(cell)):shared.push(String(cell))-1;
      return `<c r="${ref}" t="s"><v>${index}</v></c>`;
    }).join('');
    return `<row r="${rowIndex+1}">${items}</row>`;
  }).join('');
  return '<?xml version="1.0" encoding="UTF-8"?><worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData>'+body+'</sheetData></worksheet>';
}

export function workbook({sheets,shared=[],dateStyles=false}){
  const names=sheets.map(sheet=>esc(sheet.name));
  const entries=[
    ['[Content_Types].xml','<?xml version="1.0" encoding="UTF-8"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/></Types>'],
    ['xl/workbook.xml','<?xml version="1.0" encoding="UTF-8"?><workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets>'+
      sheets.map((sheet,index)=>`<sheet name="${names[index]}" sheetId="${index+1}" r:id="rId${index+1}"${
        sheet.hidden?' state="hidden"':''}/>`).join('')+'</sheets></workbook>'],
    ['xl/_rels/workbook.xml.rels','<?xml version="1.0" encoding="UTF-8"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">'+
      sheets.map((_,index)=>`<Relationship Id="rId${index+1}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet${index+1}.xml"/>`).join('')+
      `<Relationship Id="rId${sheets.length+1}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/sharedStrings" Target="sharedStrings.xml"/>`+
      `<Relationship Id="rId${sheets.length+2}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/></Relationships>`],
    ['xl/sharedStrings.xml','<?xml version="1.0" encoding="UTF-8"?><sst xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">'+
      shared.map(value=>'<si><t xml:space="preserve">'+esc(value)+'</t></si>').join('')+'</sst>'],
    ['xl/styles.xml','<?xml version="1.0" encoding="UTF-8"?><styleSheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">'+
      '<cellXfs count="2"><xf numFmtId="0"/><xf numFmtId="'+(dateStyles?14:0)+'"/></cellXfs></styleSheet>'],
    ...sheets.map((sheet,index)=>['xl/worksheets/sheet'+(index+1)+'.xml',sheet.xml])
  ];
  return zip(entries);
}
