export const MAX_ATTACHMENT_BYTES=5*1024*1024;
export const MAX_DOCUMENT_FILES=3;
export const isDatasetFile=file=>/\.(csv|xlsx)$/i.test(file?.name??'');
export const isDocumentFile=file=>/\.(pdf|docx|txt|md)$/i.test(file?.name??'');

export function attachmentError(input){
  const files=Array.isArray(input)?input:[input];
  if(!files.length||files.some(file=>!file))return 'Выберите файл.';
  const datasets=files.filter(isDatasetFile).length;
  if(datasets&&(datasets!==1||files.length!==1))
    return 'Таблицу CSV или XLSX нужно выбирать отдельно, без документов.';
  if(!datasets&&files.length>MAX_DOCUMENT_FILES)
    return 'Можно выбрать не более 3 документов за один раз.';
  if(files.some(file=>!isDatasetFile(file)&&!isDocumentFile(file)))
    return 'Выберите PDF, DOCX, TXT, MD, CSV или XLSX размером до 5 МБ.';
  if(files.some(file=>!file.size))return 'Выберите непустой файл.';
  if(files.some(file=>file.size>MAX_ATTACHMENT_BYTES))return 'Размер файла не должен превышать 5 МБ.';
  return '';
}

const typeNames={string:'Текст',number:'Число',date:'Дата',boolean:'Логический'};
const viewNames={table:'Таблица',calendar:'Календарь',group:'Группировка'};
const previewCell=value=>value==null||typeof value==='string'&&!value.trim()?'—':String(value);

const documentStatuses={
  ok:{label:'Документ загружен, текст извлечён.',icon:'check',tone:'mint'},
  partial:{label:'Документ загружен, текст извлечён частично.',icon:'info',tone:'peach'},
  error:{label:'Документ загружен, но текст не извлечён.',icon:'info',tone:'rose'},
};
export function documentImportCard(c,{escape:e,badge}){
  const status=Object.hasOwn(documentStatuses,c.status)?c.status:'error';
  const view=documentStatuses[status];
  const format=String(c.format??'').replace(/^\./,'').toUpperCase()||'—';
  const issues=(title,items)=>{
    if(!Array.isArray(items)||!items.length)return '';
    return `<div class="formNote"><b>${title}</b><ul>${items.map(item=>
      `<li>${item?.code?`<small>${e(item.code)}</small> — `:''}${e(item?.message||'Без описания')}</li>`).join('')}</ul></div>`;
  };
  return `<section class="result documentImportResult" data-status="${status}">
    <div class="resultTitle">${badge(view.icon,view.tone)}<div><small>Импорт документа · ${e(format)}</small><b>${e(c.name||'Документ')}</b></div></div>
    <p><span class="status">${e(view.label)}</span></p>
    ${issues('Предупреждения',c.warnings)}${issues('Ошибки извлечения',c.errors)}
  </section>`;
}

// Group equivalent date representations without changing the saved cell value.
export function calendarDay(value){
  const text=String(value??'').trim();
  const iso=/^(\d{4})-(\d{2})-(\d{2})(?:T\d{2}:\d{2}.*)?$/u.exec(text);
  const local=/^(\d{1,2})[./](\d{1,2})[./](\d{4})(?:\s+\d{1,2}:\d{2}(?::\d{2})?)?$/u.exec(text);
  if(!iso&&!local)return null;
  const [year,month,day]=iso?iso.slice(1):[local[3],local[2],local[1]];
  const key=`${year}-${month.padStart(2,'0')}-${day.padStart(2,'0')}`;
  const date=new Date(key+'T12:00:00Z');
  return Number.isFinite(date.getTime())&&date.toISOString().slice(0,10)===key?key:null;
}

export function datasetPreviewCard(c,{escape:e,button,badge,table,active,busy=false}){
  const columns=Array.isArray(c.columns)?c.columns:[];
  const rows=Array.isArray(c.rows)?c.rows:[];
  const sheets=Array.isArray(c.sheets)?c.sheets:[];
  const selectedSheet=sheets.find(sheet=>sheet.id===c.sheetId);
  const preview=columns.length?table(columns.map(column=>column.name),
    rows.map(row=>columns.map((_,index)=>e(previewCell(Array.isArray(row)?row[index]:null))))):
    `<p class="emptyTable">${sheets.length>1&&!c.sheetId?'Выберите лист для предпросмотра.':'Нет данных для предпросмотра.'}</p>`;
  const sheetForm=active&&sheets.length>1?`<form class="datasetSheetForm" data-draft-id="${e(c.id)}">
    <label class="formNote">Лист книги
      <select class="btn" name="sheetId" required ${busy?'disabled':''} aria-label="Лист книги">
        <option value="" ${c.sheetId==null?'selected':''} disabled>Выберите лист</option>
        ${sheets.map(sheet=>`<option value="${e(sheet.id)}" ${sheet.id===c.sheetId?'selected':''}>${e(sheet.name)}</option>`).join('')}
      </select>
    </label>
    <button class="btn" type="submit" ${busy?'disabled':''}>Показать лист</button>
  </form>`:'';
  const controls=active?`${sheetForm}<div class="actions">
    <button type="button" class="primary" data-action="datasetConfirm" data-value="${e(c.id)}" ${c.ready===true&&!busy?'':'disabled'}>Создать представление</button>
  </div>`:'<small class="muted">Этот предпросмотр больше не активен.</small>';
  return `<section class="result datasetResult" data-draft-id="${e(c.id)}" data-ready="${c.ready===true}" ${busy?'aria-busy="true"':''}>
    <div class="resultTitle">${badge('grid','mint')}<div><small>Предпросмотр данных</small><b>${e(c.title)}</b></div></div>
    <p class="formNote">Файл: ${e(c.name)}${selectedSheet?' · лист: '+e(selectedSheet.name):''}</p>
    <dl><div><dt>Записей</dt><dd>${e(c.rowCount)}</dd></div><div><dt>Колонок</dt><dd>${e(columns.length)}</dd></div>
      ${c.viewType?`<div><dt>Представление</dt><dd>${e(viewNames[c.viewType]??c.viewType)}</dd></div>`:''}
      ${c.groupColumn?`<div><dt>Группировка</dt><dd>${e(c.groupColumn)}</dd></div>`:''}</dl>
    ${columns.length?`<div class="chips" aria-label="Колонки и определённые типы">${columns.map(column=>`<span data-type="${e(column.type)}">${e(column.name)} · ${e(typeNames[column.type]??column.type)}</span>`).join('')}</div>`:''}
    ${preview}${controls}<p class="formIssue" data-dataset-status role="status" aria-live="polite"></p>
  </section>`;
}

export function datasetImportedCard(c,{escape:e,button,badge}){
  return `<section class="result datasetResult"><div class="resultTitle">${badge('check','mint')}<div><small>Данные импортированы</small><b>${e(c.title)}</b></div></div>
    <dl><div><dt>Записей</dt><dd>${e(c.rowCount)}</dd></div><div><dt>Представление</dt><dd>${e(viewNames[c.viewType]??c.viewType)}</dd></div></dl>
    <div class="actions">${button('openDataset','Открыть представление','grid','primary',c.id)}</div>
  </section>`;
}
