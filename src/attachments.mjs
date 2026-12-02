// Reusable, bounded document extraction for the AI assistant. The HTTP layer (agent
// service) validates upload metadata and hands in a Buffer of at most 5 MiB. This
// module only turns bytes plus a file name into plain text, and reports *why* it could
// not be read as structured warnings/errors instead of throwing. It never logs, never
// forwards raw bytes to a model, and never interprets document text as instructions.
//
import {extractPlainText} from './documents/formats/text.mjs';
import {extractPdf} from './documents/formats/pdf.mjs';
import {extractDocx} from './documents/formats/docx.mjs';

// ------------------------------------------------------------------ public limits

// The bounded amount of text the caller will receive. This is intentionally far below
// any transport or tool buffer size, so a huge file can never flood a model prompt or a
// SQLite row. Everything longer is truncated and reported as `partial`.
export const DOC_TEXT_LIMIT = 12_000;

// The largest upload the extractor will accept. The service enforces the same value at
// the HTTP boundary; repeating it here makes the module safe to call on its own.
const DOC_MAX_BYTES = 5 * 1024 * 1024;

// A hard concurrency cap for tool-backed formats (PDF/DOCX). Two at a time matches the
// existing invoice path and keeps memory/CPU bounded; TXT/MD are pure and uncapped.
const TOOL_CONCURRENCY = 2;

// ------------------------------------------------------------------ recognition

// Return the lower-case extension (without the dot) for the supported formats, or null.
// The name is only inspected as an extension; no path or directory component is used.
export function documentExtension(name){
  if (typeof name !== 'string') return null;
  const match = /\.([a-z0-9]{1,8})$/iu.exec(name.trim());
  if (!match) return null;
  const extension = match[1].toLowerCase();
  return Object.hasOwn(handlers, extension) ? extension : null;
}

// ------------------------------------------------------------------ dispatch

// The HTTP service validates upload names; handlers never use them as paths.
function normalizeName(name){
  return String(name ?? '').trim();
}

function bufferOf(bytes){
  if (Buffer.isBuffer(bytes)) return bytes;
  if (bytes instanceof Uint8Array) return Buffer.from(bytes);
  return null;
}

// Fail fast instead of keeping an unbounded queue of uploaded buffers in memory.
let activeTools = 0;
async function withToolSlot(task){
  if(activeTools>=TOOL_CONCURRENCY)return {status:'error',text:'',warnings:[],
    errors:[{code:'busy',message:'Обработчик документов занят. Повторите загрузку чуть позже.'}]};
  activeTools++;
  try {
    return await task();
  } finally {
    activeTools--;
  }
}

const handlers = {
  pdf: async context => withToolSlot(() => extractPdf(context)),
  docx: async context => withToolSlot(() => extractDocx(context)),
  txt: async context => extractPlainText(context),
  md: async context => extractPlainText(context)
};

// Normalise any unexpected error into an `error` result. The error message itself is
// never surfaced: only a stable code and a calm, user-facing sentence are returned.
function errorResult(name, format, code){
  const messages = {
    too_large: 'Документ больше 5 МБ. Загрузите файл меньшего размера.',
    unsupported: 'Поддерживаются документы PDF, DOCX, TXT и MD.',
    invalid: 'Не удалось обработать документ.',
    internal: 'Не удалось обработать документ. Попробуйте другой файл.'
  };
  return {name, format, status: 'error', text: '', warnings: [], errors: [{code, message: messages[code] ?? messages.internal}]};
}

/**
 * Extract plain text from an uploaded document.
 *
 * @param {{name: string, bytes: Buffer|Uint8Array}} input
 * @returns {Promise<{name: string, format: string, status: 'ok'|'partial'|'error',
 *   text: string, warnings: Array<{code: string, message: string}>,
 *   errors: Array<{code: string, message: string}>}>}
 */
export async function extractDocument({name, bytes} = {}){
  const safeName = normalizeName(name);
  const format = documentExtension(safeName);
  if (!format) return errorResult(safeName, null, 'unsupported');

  const buffer = bufferOf(bytes);
  if (buffer === null) return errorResult(safeName, format, 'invalid');
  if (buffer.length > DOC_MAX_BYTES) return errorResult(safeName, format, 'too_large');

  try {
    const outcome = await handlers[format]({name: safeName, format, bytes: buffer, limit: DOC_TEXT_LIMIT});
    return {
      name: safeName,
      format,
      status: outcome.status,
      text: typeof outcome.text === 'string' ? outcome.text : '',
      warnings: Array.isArray(outcome.warnings) ? outcome.warnings : [],
      errors: Array.isArray(outcome.errors) ? outcome.errors : []
    };
  } catch {
    return errorResult(safeName, format, 'internal');
  }
}
