import test from 'node:test';
import assert from 'node:assert/strict';
import {attachmentError,documentImportCard,MAX_ATTACHMENT_BYTES} from '../public/dataset-import.js';

const file=(name,size=10)=>({name,size});
const escape=value=>String(value).replace(/[&<>"]/gu,char=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;'}[char]));
test('one picker accepts three documents or one dataset and enforces extension and byte limits',()=>{
  assert.equal(attachmentError(['first.pdf','second.docx','third.txt'].map(name=>file(name))),'');
  assert.equal(attachmentError(file('report.MD',MAX_ATTACHMENT_BYTES)),'');
  assert.match(attachmentError([file('one.pdf'),file('two.docx'),file('three.txt'),file('four.md')]),/не более 3/);
  assert.match(attachmentError([file('one.pdf'),file('two.xlsx')]),/отдельно/);
  assert.match(attachmentError(file('empty.md',0)),/непустой/);
  assert.match(attachmentError(file('large.pdf',MAX_ATTACHMENT_BYTES+1)),/5 МБ/);
  assert.match(attachmentError(file('other.rtf')),/DOCX/);
});

test('document cards escape every uploaded/server string and show three statuses',()=>{
  for(const status of ['ok','partial','error']){
    const unsafe='<script>alert(1)</script>';
    const html=documentImportCard({name:unsafe,format:'pdf',status,warnings:[{code:unsafe,message:unsafe}],
      errors:[{code:'unreadable',message:'Не удалось прочитать файл.'}]},{escape,badge:()=>''});
    assert.match(html,new RegExp(`data-status="${status}"`));
    assert.match(html,/&lt;script&gt;/);
    assert.match(html,/Не удалось прочитать файл/);
    assert.doesNotMatch(html,/<script>/);
  }
});
