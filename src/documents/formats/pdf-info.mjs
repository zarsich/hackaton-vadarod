// Tiny parser for Poppler `pdfinfo -enc UTF-8` output. Only two facts are needed:
// the page count and whether the document is encrypted. The raw output is never
// logged or forwarded: this function returns numbers/booleans only.
export function parsePdfInfo(stdout){
  const text = Buffer.isBuffer(stdout) ? stdout.toString('utf8') : String(stdout ?? '');
  const pagesField = /^Pages:\s*(\d+)\s*$/mu.exec(text);
  const pages = pagesField ? Number(pagesField[1]) : null;
  // pdfinfo prints "Encrypted: yes" (optionally "yes (print:no copy:no ...)").
  const encrypted = /^Encrypted:\s*yes/mu.test(text);
  return {pages, encrypted};
}
