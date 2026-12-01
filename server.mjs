import { createServer } from 'node:http';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { resolve } from 'node:path';
import { answer } from './src/agent.mjs';
import { InputError } from './src/connectors.mjs';
import { changePayment, changeWorkspace, newSession, sessionStore, snapshot } from './src/session.mjs';

const paths = new Set(['/api/session', '/api/chat', '/api/payment', '/api/workspace']);
const webFiles = new Map([
  ['/', ['index.html', 'text/html']],
  ['/app.js', ['app.js', 'text/javascript']],
  ['/cards.js', ['cards.js', 'text/javascript']],
  ['/payment.js', ['payment.js', 'text/javascript']],
  ['/shared.js', ['shared.js', 'text/javascript']],
  ['/ui.js', ['ui.js', 'text/javascript']],
  ['/voice.js', ['voice.js', 'text/javascript']],
  ['/style.css', ['style.css', 'text/css']],
  ['/favicon.svg', ['favicon.svg', 'image/svg+xml']],
]);
const cookieName = 'finpilot_demo';

function json(response, status, value) {
  response.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  response.end(JSON.stringify(value));
}

async function readBody(request) {
  if (!/^application\/json(?:\s*;|$)/iu.test(request.headers['content-type'] ?? '')) {
    throw new InputError('Ожидается запрос в формате JSON.', 415);
  }
  let size = 0;
  const chunks = [];
  for await (const chunk of request) {
    size += chunk.length;
    if (size <= 12_000) chunks.push(chunk);
  }
  if (size > 12_000) throw new InputError('Сообщение слишком большое.', 413);
  try {
    const payload = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    if (payload && typeof payload === 'object' && !Array.isArray(payload)) return payload;
  } catch {
    // The client receives the same validation message for invalid JSON and invalid body shape.
  }
  throw new InputError('Не удалось прочитать запрос.');
}

function handleMutation(path, state, body, now) {
  if (path === '/api/chat') {
    const content = typeof body.content === 'string' ? body.content.trim() : '';
    if (!content || content.length > 2000) throw new InputError('Введите сообщение длиной от 1 до 2 000 символов.');
    return { reply: answer(state, content) };
  }
  if (path === '/api/workspace') changeWorkspace(state, body.action, body.target);
  if (path === '/api/payment') return changePayment(state, body.action, body.id, body.code, now());
  return {};
}

export function createApp({
  directory = process.env.FINPILOT_DATA_DIR ?? fileURLToPath(new URL('./.finpilot/', import.meta.url)),
  now = Date.now,
  serveWeb = true,
} = {}) {
  const store = sessionStore(directory);
  return createServer(async (request, response) => {
    response.setHeader('X-Content-Type-Options', 'nosniff');
    response.setHeader('Referrer-Policy', 'same-origin');
    response.setHeader('Content-Security-Policy', "default-src 'self'; base-uri 'none'; frame-ancestors 'none'; object-src 'none'; form-action 'self'");
    try {
      const path = new URL(request.url, 'http://localhost').pathname;
      if (request.method === 'GET' || request.method === 'HEAD') {
        const asset = serveWeb && webFiles.get(path);
        if (asset) {
          const [name, contentType] = asset;
          const content = readFileSync(new URL(`./public/${name}`, import.meta.url));
          response.writeHead(200, {
            'Content-Type': `${contentType}; charset=utf-8`, 'Cache-Control': 'no-cache', 'Content-Length': content.length,
          });
          return response.end(request.method === 'HEAD' ? undefined : content);
        }
        if (path === '/') {
          return json(response, 200, { service: 'FinPilot', mode: 'demo', session: '/api/session', chat: '/api/chat', payment: '/api/payment' });
        }
      }
      if (!paths.has(path)) return json(response, 404, { error: 'Адрес не найден.' });
      const reading = request.method === 'GET' && path === '/api/session';
      if (!reading && request.method !== 'POST') {
        response.setHeader('Allow', path === '/api/session' ? 'GET, POST' : 'POST');
        return json(response, 405, { error: 'Метод не поддерживается.' });
      }
      const origin = request.headers.origin ? URL.parse(request.headers.origin) : null;
      if (!reading && (request.headers['sec-fetch-site'] === 'cross-site' ||
          (request.headers.origin && (!origin || origin.host !== request.headers.host)))) {
        throw new InputError('Запрос отклонён.', 403);
      }
      const body = reading ? null : await readBody(request);
      const id = request.headers.cookie?.split(/;\s*/u).find(part => part.startsWith(`${cookieName}=`))?.slice(cookieName.length + 1);
      const session = store.open(id);
      // All operations after reading the body are synchronous: two requests cannot interleave their commits.
      const state = !reading && path === '/api/session' ? newSession() : session.state;
      const result = reading ? {} : handleMutation(path, state, body, now);
      if (!reading || session.fresh) store.save(session.id, state);
      if (session.fresh) {
        response.setHeader('Set-Cookie', `${cookieName}=${session.id}; Path=/; HttpOnly; SameSite=Strict; Max-Age=2592000`);
      }
      return json(response, result.error ? 422 : 200, { ...snapshot(state), ...result });
    } catch (error) {
      if (error instanceof InputError) return json(response, error.status, { error: error.message });
      console.error(error);
      return json(response, 500, { error: 'Не удалось сохранить результат. Попробуйте ещё раз.' });
    }
  });
}

if (process.argv[1] && fileURLToPath(import.meta.url) === resolve(process.argv[1])) {
  const host = process.env.HOST ?? '127.0.0.1';
  const port = Number(process.env.PORT ?? 3000);
  createApp({ serveWeb: !process.argv.includes('--api-only') }).listen(port, host, function () {
    console.log(`FinPilot: http://${host}:${this.address().port}`);
  });
}
