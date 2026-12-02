// PDF extractor. Uses Poppler's `pdfinfo` for a cheap preflight (page count, encryption)
// and `pdftotext` for the text layer. A PDF that has pages but almost no words is a scan
// without an OCR layer: that is reported as `partial` with a warning rather than an
// error, so the caller can tell the person to upload an OCR'd copy. A truly empty or
// encrypted document is an error. No filename or content ever reaches tool stdout.
import {mkdtemp, rm, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {normalizeText, cleanControls, tidyLines, textResult} from './text-utils.mjs';
import {runTool, ToolUnavailableError, ToolLimitError, ToolFailureError} from './execute.mjs';
import {parsePdfInfo} from './pdf-info.mjs';

const PDF_MAGIC = Buffer.from('%PDF-', 'ascii');

// Cap the pages handed to pdftotext. The format limit is 12000 chars, so a few dozen
// pages is plenty; this also keeps hostile 10 000-page files from running for minutes.
const MAX_PAGES = 200;

export async function extractPdf({name, bytes, limit}){
  const warnings = [];
  const errors = [];
  const fail = (code, message) => ({name, format: 'pdf', status: 'error', text: '', warnings, errors: [...errors, {code, message}]});
  if (!bytes.length) return fail('empty', 'Файл пуст.');
  if (!bytes.subarray(0, 5).equals(PDF_MAGIC)) return fail('mismatch', 'Содержимое файла не соответствует расширению PDF.');
  const dir = await mkdtemp(join(tmpdir(), 'saldo-doc-pdf-'));
  const file = join(dir, 'document.pdf');
  try {
    await writeFile(file, bytes, {mode: 0o600});
    // ---- preflight -------------------------------------------------------
    let info;
    try {
      info = parsePdfInfo(await runTool('pdfinfo', ['-enc', 'UTF-8', file], {captureStderr:true,maxStdout:128*1024}));
    } catch (error) {
      if (error instanceof ToolUnavailableError) return fail('tool_unavailable', 'На сервере недоступна обработка PDF. Загрузите TXT.');
      if (error instanceof ToolLimitError) return fail('too_complex', 'Документ слишком сложный для обработки.');
      // pdfinfo writes "Incorrect password" to stderr for encrypted files. That text
      // stays in-process; only the decision is surfaced to the caller.
      if (error instanceof ToolFailureError && /incorrect password/iu.test(error.stderrLower ?? '')) {
        return fail('password', 'PDF защищён паролем. Снимите пароль и загрузите файл снова.');
      }
      // Any other pdfinfo failure usually means the PDF is corrupt; pdftotext confirms.
      info = null;
    }
    if (info?.encrypted) return fail('password', 'PDF защищён паролем. Снимите пароль и загрузите файл снова.');
    if (info && info.pages === 0) return fail('empty', 'В PDF нет страниц.');
    if (info?.pages > MAX_PAGES) {
      warnings.push({code: 'pages_limited', message: `Документ длиннее ${MAX_PAGES} страниц. Прочитаны первые ${MAX_PAGES}.`});
    }
    // ---- text layer ------------------------------------------------------
    const lastPage = info?.pages ? Math.min(info.pages, MAX_PAGES) : MAX_PAGES;
    let stdout,diagnostic;
    try {
      ({stdout,diagnostic}=await runTool('pdftotext',['-f','1','-l',String(lastPage),'-layout','-enc','UTF-8',file,'-'],
        {maxStdout:2*1024*1024,withDiagnostics:true}));
    } catch (error) {
      if (error instanceof ToolUnavailableError) return fail('tool_unavailable', 'На сервере недоступна обработка PDF. Загрузите TXT.');
      if (error instanceof ToolLimitError) return fail('too_complex', 'Документ слишком сложный для обработки.');
      if (error instanceof ToolFailureError) return fail('unreadable', 'Не удалось прочитать PDF. Проверьте, открывается ли он, или пересохраните файл.');
      throw error;
    }
    const raw=stdout.toString('utf8').split('\f');
    if(raw.length>1&&raw.at(-1)==='')raw.pop();
    const pages=raw.map(page=>tidyLines(cleanControls(normalizeText(page))));
    const text=pages.filter(Boolean).join('\n\n');
    if(text&&/syntax error/u.test(diagnostic))
      warnings.push({code:'partial_content',message:'При чтении PDF возникли ошибки. Некоторые фрагменты могли быть пропущены.'});
    if(pages.some(page=>!page)){
      try{
        const images=await runTool('pdfimages',['-f','1','-l',String(lastPage),'-list',file],{maxStdout:256*1024});
        if([...images.toString('utf8').matchAll(/^\s*(\d+)\s+\d+\s+(?:image|mask|smask)\s/gmu)]
          .some(([,page])=>pages[Number(page)-1]==='')){
          warnings.push({code:'scan',message:'В PDF есть страницы с изображениями без текстового слоя. OCR не поддерживается.'});
        }
      }catch{
        warnings.push({code:'no_text_pages',message:'На некоторых страницах не найден текстовый слой.'});
      }
    }
    if(!text&&!warnings.some(({code})=>code==='scan'))return fail('no_text','В PDF нет читаемого текста.');
    return textResult({name,format:'pdf',status:warnings.length?'partial':'ok',text,warnings,limit});
  } finally {
    await rm(dir, {recursive: true, force: true}).catch(() => {});
  }
}
