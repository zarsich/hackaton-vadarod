// Turns scanned rows into a validated dataset table. Nothing is trimmed or truncated:
// a value that cannot be stored faithfully rejects the upload with an explicit reason.
import {datasetLimits} from './limits.mjs';
import {requireThat} from '../errors.mjs';
import {cleanCell} from './csv.mjs';
import {columnType,headerNames,sameName} from './types.mjs';

const rawCell=cell=>cleanCell(typeof cell==='string'?cell:String(cell??''));
const foldKey=text=>text.toLocaleLowerCase('ru').replace(/ё/gu,'е');

export function validateCells(cells){
  requireThat(Array.isArray(cells),'Проверьте данные ячеек.');
  requireThat(cells.length<=datasetLimits.maxColumns,'В строке больше '+datasetLimits.maxColumns+' колонок.',413);
  const out=[];
  for(const cell of cells){
    const value=rawCell(cell);
    requireThat(value.length<=datasetLimits.maxCellChars,'Ячейка длиннее '+datasetLimits.maxCellChars+' символов. Сократите текст или разделите данные.',422);
    out.push(value);
  }
  return out;
}

function validateName(name){
  requireThat(name.length<=datasetLimits.maxHeaderChars,'Колонка «'+name.slice(0,24)+'…»: заголовок длиннее '+datasetLimits.maxHeaderChars+' символов. Переименуйте колонку.',422);
  requireThat(!/[\u0000-\u001f\u007f]/u.test(name),'Заголовок колонки содержит управляющие символы.',422);
  requireThat(name.trim()!=='','У колонки нет названия. Заполните заголовок.',422);
  return name;
}

// rows: raw string matrices. The first row is a header row when every cell is filled
// and unique after trimming; otherwise stable "Колонка N" names are used and every
// row is data. Blank rows are ignored; a blank cell inside a row is an empty value.
// Effective budget: the decoded text that will be stored, not the (possibly tiny or
// highly compressed) upload. `textChars` is charged by the caller so several sheets of
// one workbook share a single allowance.
export function buildTable(rawRows,{textChars}={}){
  requireThat(Array.isArray(rawRows)&&rawRows.length,'В файле нет данных.',422);
  // XLSX rows arrive as {value,type} records; CSV rows arrive as plain strings.
  const rows=rawRows.map(cells=>cells.map(cell=>rawCell(cell&&typeof cell==='object'&&'value' in cell?cell.value:cell)));
  const width=Math.max(...rows.map(cells=>cells.length));
  requireThat(width>0,'В файле нет колонок.',422);
  requireThat(width<=datasetLimits.maxColumns,'В файле '+width+' колонок, допустимо до '+datasetLimits.maxColumns+'.',413);
  const sized=rows.map(cells=>{
    const padded=Array.from({length:width},(_,index)=>cells[index]??'');
    requireThat(padded.every(cell=>cell.length<=datasetLimits.maxCellChars),'Ячейка длиннее '+datasetLimits.maxCellChars+' символов. Сократите текст.',422);
    if(textChars){
      for(const cell of padded){
        textChars.count+=cell.length;
        requireThat(textChars.count<=datasetLimits.maxTextChars,
          'Файл раскрывается в слишком много текста. Разделите данные на несколько файлов.',413);
      }
    }
    return padded;
  });
  const used=sized.filter(cells=>cells.some(cell=>cell.trim()!==''));
  requireThat(used.length>=1,'В файле нет данных.',422);
  requireThat(used.length-1<=datasetLimits.maxRows,'В файле больше '+datasetLimits.maxRows+' строк данных. Разделите его на части.',413);
  const first=used[0];
  const header=first.every(cell=>cell.trim()!=='')&&new Set(first.map(cell=>foldKey(cell.trim()))).size===width;
  const names=[];
  for(const [index,fallback] of headerNames(first).entries()){
    const name=validateName(header?first[index]:fallback.name);
    requireThat(!names.some(previous=>foldKey(previous.trim())===foldKey(name.trim())),'Колонки «'+name+'» дублируются. Переименуйте одну из них.',422);
    names.push(name);
  }
  const body=header?used.slice(1):used;
  requireThat(body.length>0,'В листе есть только строка заголовков. Добавьте записи или выберите другой лист.',422);
  const columns=names.map((name,index)=>({name,type:columnType(body.map(cells=>cells[index]))}));
  return {columns,rows:body,headerRow:header};
}
