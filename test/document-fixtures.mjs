import {zip} from './dataset-fixtures.mjs';

export const invoice=`Счёт № SYN-41
Поставщик: ООО Пример
УНП: 999777555
IBAN: BY90TEST00000000000000000000
БИК: TESTBY2X
К оплате: 125,50 BYN
Срок оплаты: не позднее 15 декабря 2026 года.
Покупатель обязуется оплатить услуги в указанный срок.
`;
export const markdown=`# Материалы

| Товар | Сумма |
| --- | ---: |
| Бумага | 12 |
| Карандаши | 21 |
`;
const ns='http://schemas.openxmlformats.org/wordprocessingml/2006/main';
const xmlEscape=s=>s.replace(/&/gu,'&amp;').replace(/</gu,'&lt;').replace(/>/gu,'&gt;');
export function word(text='Поставка & обслуживание',prefix='w'){
  const p=prefix;
  const para=s=>`<${p}:p><${p}:r><${p}:t>${xmlEscape(s)}</${p}:t></${p}:r></${p}:p>`;
  const row=values=>`<${p}:tr>`+values.map(s=>`<${p}:tc>${para(s)}</${p}:tc>`).join('')+`</${p}:tr>`;
  return zip([
    ['[Content_Types].xml','<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/></Types>'],
    ['_rels/.rels','<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/></Relationships>'],
    ['word/document.xml',`<?xml version="1.0" encoding="UTF-8"?><${p}:document xmlns:${p}="${ns}"><${p}:body>${para(text)}<${p}:tbl>${row(['Товар','Количество'])}${row(['Бумага','2'])}</${p}:tbl></${p}:body></${p}:document>`],
  ]);
}

// A deliberately small self-contained PDF. The ToUnicode map provides Cyrillic
// without relying on system fonts; the scan has a real independent image XObject.
export function pdf({text='Срок оплаты',scan=false,blank=false,pages=1,scanLast=false}={}){
  const hex=(n,w)=>n.toString(16).padStart(w,'0').toUpperCase();
  const chars=[...new Set(text)];
  const cmap=`/CIDInit /ProcSet findresource begin
12 dict begin begincmap
/CIDSystemInfo << /Registry (Adobe) /Ordering (UCS) /Supplement 0 >> def
/CMapName /SyntheticUnicode def /CMapType 2 def
1 begincodespacerange <00> <FF> endcodespacerange
${chars.length} beginbfchar
${chars.map((s,i)=>`<${hex(65+i,2)}> <${hex(s.charCodeAt(0),4)}>`).join('\n')}
endbfchar endcmap CMapName currentdict /CMap defineresource pop end end`;
  const stream=(s,extra='')=>`<< /Length ${s.length} ${extra} >>\nstream\n${s}\nendstream`;
  const objects=[
    '<< /Type /Catalog /Pages 2 0 R >>',
    `<< /Type /Pages /Count ${pages} /Kids [${Array.from({length:pages},(_,i)=>`${8+i} 0 R`).join(' ')}] >>`,
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /ToUnicode 4 0 R >>',
    stream(cmap),
    stream(blank?'':`BT /F1 14 Tf 40 170 Td <${[...text].map(s=>hex(65+chars.indexOf(s),2)).join('')}> Tj ET`),
    stream('q 80 0 0 80 30 30 cm /Im Do Q'),
    stream('007fff>','/Type /XObject /Subtype /Image /Width 3 /Height 1 /ColorSpace /DeviceGray /BitsPerComponent 8 /Filter /ASCIIHexDecode'),
    ...Array.from({length:pages},(_,i)=>`<< /Type /Page /Parent 2 0 R /MediaBox [0 0 240 240] /Resources << /Font << /F1 3 0 R >> /XObject << /Im 7 0 R >> >> /Contents ${scan||(scanLast&&i===pages-1)?6:5} 0 R >>`),
  ];
  let out='%PDF-1.4\n';
  const offsets=objects.map((obj,i)=>{
    const offset=out.length;
    out+=`${i+1} 0 obj\n${obj}\nendobj\n`;return offset;
  });
  const start=out.length;
  out+=`xref\n0 ${objects.length+1}\n0000000000 65535 f \n${offsets.map(n=>`${String(n).padStart(10,'0')} 00000 n \n`).join('')}trailer\n<< /Size ${objects.length+1} /Root 1 0 R >>\nstartxref\n${start}\n%%EOF\n`;
  return Buffer.from(out,'ascii');
}
