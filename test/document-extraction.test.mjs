import test from 'node:test';
import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {mkdtempSync,readFileSync,rmSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {DOC_TEXT_LIMIT,extractDocument} from '../src/attachments.mjs';
import {zip} from './dataset-fixtures.mjs';
import {invoice,markdown,pdf,word} from './document-fixtures.mjs';

const extract=(name,bytes)=>extractDocument({name,bytes:Buffer.isBuffer(bytes)?bytes:Buffer.from(bytes)});

test('all four formats preserve Cyrillic, Word table cells and Markdown syntax',async()=>{
  assert.equal((await extract('test.TXT',invoice)).text,invoice.trim());
  assert.equal((await extract('test.md',markdown)).text,markdown.trim());
  const doc=await extract('test.docx',word('Поставка & обслуживание','doc'));
  assert.equal(doc.status,'ok');
  assert.equal(doc.text,'Поставка & обслуживание\nТовар\tКоличество\nБумага\t2');
  const rendered=await extract('test.pdf',pdf());
  assert.equal(rendered.status,'ok');
  assert.equal(rendered.text,'Срок оплаты');
});

test('BOM encodings, Windows-1251, bad encoding and bounded text',async()=>{
  const phrase='Срок оплаты: пятница.';
  const le=Buffer.from(phrase,'utf16le');
  assert.equal((await extract('le.txt',Buffer.concat([Buffer.from([255,254]),le]))).text,phrase);
  assert.equal((await extract('be.txt',Buffer.concat([Buffer.from([254,255]),Buffer.from(le).swap16()]))).text,phrase);
  const cp=await extract('cp.txt',Buffer.from('d1f0eeea20eee1faffe2ebe5ede8e5','hex'));
  assert.equal(cp.text,'Срок объявление');
  assert.equal(cp.warnings[0].code,'encoding');
  assert.equal((await extract('broken.txt',[255,254,1])).errors[0].code,'encoding');
  const truncated=await extract('long.txt','я'.repeat(DOC_TEXT_LIMIT-1)+'😀tail');
  assert.equal(truncated.status,'partial');
  assert.equal(truncated.text.length,DOC_TEXT_LIMIT-1);
});

test('document errors are classified; image-only and mixed PDFs are not silently complete',async()=>{
  for(const [name,bytes,code] of [
    ['broken.pdf','%PDF-1.4\nnot a document','unreadable'],
    ['wrong.pdf',invoice,'mismatch'],
    ['wrong.txt',pdf(),'mismatch'],
    ['wrong.docx',zip([['arbitrary.txt','not a Word file']]),'mismatch'],
    ['broken.docx','PK\x03\x04','unreadable'],
    ['empty.txt','','empty'],['empty.md',' \t\n','empty'],['empty.pdf',pdf({blank:true}),'no_text'],
    ['other.rtf','data','unsupported'],['too-big.md',Buffer.alloc(5*1024*1024+1),'too_large']
  ]){
    const r=await extract(name,bytes);
    assert.equal(r.status,'error',name);
    assert.equal(r.errors[0].code,code,name);
    assert.equal(r.text,'');
  }
  const scan=await extract('scan.pdf',pdf({scan:true}));
  assert.equal(scan.status,'partial');
  assert.equal(scan.text,'');
  assert.equal(scan.warnings[0].code,'scan');
  const mixed=await extract('mix.pdf',pdf({pages:2,scanLast:true}));
  assert.equal(mixed.status,'partial');
  assert.match(mixed.text,/Срок оплаты/);
  assert.equal(mixed.warnings[0].code,'scan');
});

test('an encrypted PDF reports that a password is required',async t=>{
  try{execFileSync('qpdf',['--version']);}catch{t.skip('qpdf not installed (only required to generate the test file)');return;}
  const dir=mkdtempSync(join(tmpdir(),'saldo-protected-test-'));
  t.after(()=>rmSync(dir,{recursive:true,force:true}));
  const input=join(dir,'plain.pdf'),locked=join(dir,'locked.pdf');
  writeFileSync(input,pdf());
  execFileSync('qpdf',['--encrypt','fixture-password','fixture-owner','256','--',input,locked]);
  const r=await extract('protected.pdf',readFileSync(locked));
  assert.equal(r.errors[0].code,'password');
});
