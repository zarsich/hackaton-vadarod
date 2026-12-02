// Shared text helpers for the document extractors. Every helper here is pure: it
// normalises line endings and control characters, decodes XML entities, and bounds
// the text it returns. Nothing touches the filesystem, the network or a model.

// Line endings are normalised so that a PDF, a DOCX paragraph or a plain text file
// produce the same text for the caller. Bare carriage returns become newlines too.
export function normalizeText(value){
  return String(value ?? '')
    .replace(/\r\n?/gu, '\n')
    .replace(/\u0000/gu, '');
}

// Remove C0/C1 controls except tab and newline. Some PDF and DOCX layers carry
// form-feed, vertical-tab or DEL characters that are not readable text.
export function cleanControls(value){
  return String(value ?? '').replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]/gu, '');
}

const namedEntities = Object.freeze({amp: '&', lt: '<', gt: '>', quot: '"', apos: "'"});
const entityPattern = /&(?:#(\d{1,7})|#x([\da-f]{1,6})|(amp|lt|gt|quot|apos));/giu;
export function decodeEntities(value){
  return String(value ?? '').replace(entityPattern, (all, dec, hex, name) => {
    if (name) return namedEntities[name.toLowerCase()];
    const code = dec ? Number(dec) : Number.parseInt(hex, 16);
    // Surrogate code points are never valid text; keep the original escape instead.
    return code > 0 && code <= 0x10ffff && !(code >= 0xd800 && code <= 0xdfff) ? String.fromCodePoint(code) : all;
  });
}

// Collapse runs of blank lines but keep every non-empty line in place, so tables and
// headings stay visually distinct when the caller shows the text to a person.
export function tidyLines(value,{keepTabs=false}={}){
  const lines=normalizeText(value).split('\n').map(line=>{
    if(!keepTabs)return line.trimEnd();
    let end=line.length;
    while(line[end-1]===' ')end--;
    return line.slice(0,end);
  });
  const normalized=lines.join('\n').replace(/\n{3,}/gu,'\n\n');
  if(!keepTabs)return normalized.trim();
  let start=0,end=normalized.length;
  while(start<end&&(normalized[start]===' '||normalized[start]==='\n'))start++;
  while(end>start&&(normalized[end-1]===' '||normalized[end-1]==='\n'))end--;
  return normalized.slice(start,end);
}

// Bound the returned text without splitting a surrogate pair. The caller learns that
// the text was shortened from the `truncated` flag and turns it into a warning.
export function boundText(value, limit){
  const text = String(value ?? '');
  if (text.length <= limit) return {text, truncated: false};
  let cut = limit;
  const code = text.charCodeAt(cut - 1);
  if (code >= 0xd800 && code <= 0xdbff) cut -= 1;
  return {text: text.slice(0, cut), truncated: true};
}

export function textResult({name, format, status, text, warnings = [], errors = [], limit}) {
  const bounded = boundText(text, limit);
  const items = bounded.truncated
    ? [...warnings, {code: 'truncated', message: `Текст документа сокращён до ${limit} символов.`}]
    : warnings;
  return {name, format, status: bounded.truncated && status === 'ok' ? 'partial' : status, text: bounded.text, warnings: items, errors};
}
