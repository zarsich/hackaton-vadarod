import test from 'node:test';
import assert from 'node:assert/strict';
import {attachmentError,calendarDay,datasetImportedCard,datasetPreviewCard,isDatasetFile,MAX_ATTACHMENT_BYTES} from '../public/dataset-import.js';

const escape=value=>String(value??'').replace(/[<>&"']/g,c=>({'<':'&lt;','>':'&gt;','&':'&amp;','"':'&quot;',"'":'&#39;'}[c]));
const ui={escape,badge:()=>'',button:(_action,label,_icon,_type,id)=>escape(label)+escape(id),
  table:(columns,rows)=>columns.map(escape).join(' ')+rows.flat().join(' ')};

test('CSV/XLSX are accepted alongside document attachments with the same upload boundary',()=>{
  assert.equal(isDatasetFile({name:'Данные.XLSX'}),true);
  assert.equal(isDatasetFile({name:'Счёт.pdf'}),false);
  for(const name of ['report.csv','report.xlsx','invoice.pdf','invoice.docx','invoice.txt']){
    assert.equal(attachmentError({name,size:MAX_ATTACHMENT_BYTES}),'');
  }
  assert.match(attachmentError({name:'report.xls',size:10}),/CSV.*XLSX/);
  assert.notEqual(attachmentError({name:'report.csv',size:0}),'');
  assert.notEqual(attachmentError({name:'report.csv',size:MAX_ATTACHMENT_BYTES+1}),'');
});

test('dataset cards escape untrusted names, cells and sheet options and only enable a current ready preview',()=>{
  const c={id:'bad"><script>',name:'<img onerror=alert(1)>',title:'<script>title',sheetId:'x',
    sheets:[{id:'x',name:'<script>sheet'},{id:'"><script>',name:'Лист 2'}],
    columns:[{name:'<script>column',type:'string'}],rows:[['<script>cell']],rowCount:1,
    viewType:'table',groupColumn:null,ready:false};
  const pending=datasetPreviewCard(c,{...ui,active:true});
  assert.doesNotMatch(pending,/<script>|<img/);
  assert.match(pending,/&lt;script&gt;cell/);
  assert.match(pending,/data-action="datasetConfirm"[^>]+disabled/);
  const ready={...c,ready:true};
  assert.doesNotMatch(datasetPreviewCard(ready,{...ui,active:true}),/data-action="datasetConfirm"[^>]+disabled/);
  assert.doesNotMatch(datasetPreviewCard(ready,{...ui,active:false}),/data-action="datasetConfirm"/);
  assert.doesNotMatch(datasetImportedCard(c,ui),/<script>/);
});

test('calendar summaries group equivalent typed dates without changing original cells',()=>{
  assert.equal(calendarDay('03.12.2026 15:10'),'2026-12-03');
  assert.equal(calendarDay('2026-12-03T08:30:01Z'),'2026-12-03');
  assert.equal(calendarDay('29/02/2024'),'2024-02-29');
  assert.equal(calendarDay('29/02/2025'),null);
  assert.equal(calendarDay(''),null);
});
