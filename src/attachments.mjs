import {execFile} from 'node:child_process';
import {mkdtemp, rm, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {promisify, TextDecoder} from 'node:util';
import {requireThat} from '../bank.mjs';
import {extractInvoiceFields} from './invoice-fields.mjs';

const exec = promisify(execFile);
const maxBytes = 5 * 1024 * 1024;
const maxText = 1024 * 1024;
const toolOptions = {encoding:'utf8',timeout:8000,killSignal:'SIGKILL',maxBuffer:maxText};
const xmlEntities = {amp:'&',lt:'<',gt:'>',quot:'"',apos:"'"};
let inFlight = 0;

function docxText(xml) {
  const paragraphs = [];
  for (const paragraph of xml.matchAll(/<w:p(?:\s[^>]*)?>([\s\S]*?)<\/w:p>/g)) {
    const text = [...paragraph[1].matchAll(/<w:t(?:\s[^>]*)?>([^<]*)<\/w:t>|<w:(tab|br)\b[^>]*\/>/g)]
      .map(([, run, separator]) => separator ? ' ' : run.replace(/&(amp|lt|gt|quot|apos|#\d{1,7}|#x[\da-f]{1,6});/gi, (original, entity) => {
        if (Object.hasOwn(xmlEntities, entity)) return xmlEntities[entity];
        const code = /^#x/i.test(entity) ? Number.parseInt(entity.slice(2),16) : Number(entity.slice(1));
        return code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : original;
      })).join('');
    paragraphs.push(text);
  }
  return paragraphs.join('\n');
}

async function extractText(bytes, extension) {
  if (extension === 'txt') {
    requireThat(bytes.length <= maxText, 'Текстовый документ должен быть не больше 1 МБ.', 413);
    try { return new TextDecoder('utf-8',{fatal:true}).decode(bytes); }
    catch { requireThat(false, 'Сохраните текстовый документ в UTF-8.'); }
  }
  const isPdf = extension === 'pdf';
  requireThat(bytes.subarray(0,isPdf?5:4).equals(Buffer.from(isPdf?'%PDF-':'PK\x03\x04')),
    'Содержимое файла не соответствует его расширению.',415);
  const dir = await mkdtemp(join(tmpdir(),'saldo-invoice-'));
  try {
    const path = join(dir, `document.${extension}`);
    await writeFile(path,bytes,{mode:0o600});
    const {stdout} = isPdf
      ? await exec('pdftotext',['-f','1','-l','20','-layout','-enc','UTF-8',path,'-'],toolOptions)
      : await exec('unzip',['-p',path,'word/document.xml'],toolOptions);
    return isPdf ? stdout : docxText(stdout);
  } catch (error) {
    if (error.code === 'ENOENT') requireThat(false, `На сервере недоступна обработка ${extension.toUpperCase()}.`,503);
    if (error.killed || error.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER') {
      requireThat(false,'Документ слишком сложный. Загрузите отдельный счёт или текстовый файл.',422);
    }
    requireThat(false, 'Не удалось прочитать документ. Проверьте формат и отсутствие пароля.',422);
  } finally {
    await rm(dir,{recursive:true,force:true});
  }
}

export async function readAttachment(req) {
  let name;
  try { name = decodeURIComponent(req.headers['x-file-name'] ?? '').normalize('NFC'); }
  catch { requireThat(false, 'Недопустимое имя файла.'); }
  requireThat(name.length > 0 && name.length <= 140 && !/[\u0000-\u001f\u007f/\\]/u.test(name), 'Недопустимое имя файла.');
  const extension = name.match(/\.(pdf|docx|txt)$/i)?.[1].toLowerCase();
  requireThat(extension,'Прикрепите PDF, DOCX или TXT.',415);
  requireThat(Number(req.headers['content-length'] || 0) <= maxBytes,'Документ должен быть не больше 5 МБ.',413);
  requireThat(inFlight < 2,'Другой документ обрабатывается. Попробуйте чуть позже.',429);
  inFlight++;
  try {
    const chunks = [];
    let size = 0;
    for await (const chunk of req) {
      size += chunk.length;
      requireThat(size <= maxBytes,'Документ должен быть не больше 5 МБ.',413);
      chunks.push(chunk);
    }
    requireThat(size > 0,'Файл пуст.');
    const text = (await extractText(Buffer.concat(chunks),extension)).replace(/\u0000/g,'').trim();
    requireThat(text,'В документе нет читаемого текста. Для скана загрузите версию с текстовым слоем или TXT.',422);
    return {attachment:{name,size},fields:extractInvoiceFields(text)};
  } finally {
    inFlight--;
  }
}
