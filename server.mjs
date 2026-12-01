import { createServer } from 'node:http';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { join, resolve } from 'node:path';
import { answerModelQuery } from './src/agent.mjs';
import { prepareAgentChat } from './src/agent-tools.mjs';
import { bankFor, InputError, loadFixtures, record } from './src/mock-bank.mjs';
import { createModelApi } from './src/model-api.mjs';
import { changePayment, changeWorkspace, newSession, paymentFailure, sessionStore, snapshot } from './src/session.mjs';

const paths = new Set(['/api/session', '/api/chat', '/api/payment', '/api/workspace', '/api/audit', '/api/demo/fault']);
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
const cookieName = 'finpilot_bank_demo';
const failureOperations = new Set(['profile', 'balance', 'documents', 'counterparties', 'create', 'update', 'sign']);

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

function handleMutation(path, state, body, now, dataset, chat) {
  if (path === '/api/chat') {
    const bank = bankFor(dataset, state, now);
    return { reply: answerModelQuery(state, bank, dataset, now, chat) };
  }
  if (path === '/api/workspace') changeWorkspace(state, body.action, body.target);
  if (path === '/api/payment') {
    const start = state.audit.length;
    try {
      return changePayment(state, bankFor(dataset, state, now), now, body);
    } catch (error) {
      if (!(error instanceof InputError)) throw error;
      return paymentFailure(state, error, start);
    }
  }
  if (path === '/api/demo/fault') {
    if (body.operation !== null && !failureOperations.has(body.operation)) throw new InputError('Выберите известный этап банковского API.');
    state.fault = body.operation;
    record(state, now, 'demo.fault', { operation: state.fault });
  }
  return {};
}

export function createApp({
  directory = process.env.FINPILOT_DATA_DIR ?? join(fileURLToPath(new URL('./.finpilot/', import.meta.url)), 'bank-v2'),
  now = Date.now,
  serveWeb = true,
  dataset = loadFixtures(process.env.FINPILOT_FIXTURES_DIR),
  modelApi = createModelApi({}),
} = {}) {
  const store = sessionStore(directory, dataset);
  return createServer(async (request, response) => {
    response.setHeader('X-Content-Type-Options', 'nosniff');
    response.setHeader('Referrer-Policy', 'same-origin');
    response.setHeader('Content-Security-Policy', "default-src 'self'; base-uri 'none'; frame-ancestors 'none'; object-src 'none'; form-action 'self'");
    try {
      const path = new URL(request.url, 'http://localhost').pathname;
      if (request.method === 'GET' && path === '/api/ai/status') {
        return json(response, 200, modelApi.status());
      }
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
          return json(response, 200, { service: 'FinPilot', mode: 'demo', session: '/api/session', chat: '/api/chat', payment: '/api/payment', audit: '/api/audit' });
        }
      }
      if (!paths.has(path)) return json(response, 404, { error: 'Адрес не найден.' });
      const reading = request.method === 'GET' && (path === '/api/session' || path === '/api/audit');
      if (!reading && (request.method !== 'POST' || path === '/api/audit')) {
        response.setHeader('Allow', path === '/api/session' ? 'GET, POST' : path === '/api/audit' ? 'GET' : 'POST');
        return json(response, 405, { error: 'Метод не поддерживается.' });
      }
      const origin = request.headers.origin ? URL.parse(request.headers.origin) : null;
      if (!reading && (request.headers['sec-fetch-site'] === 'cross-site' ||
          (request.headers.origin && (!origin || origin.host !== request.headers.host)))) {
        throw new InputError('Запрос отклонён.', 403);
      }
      const body = reading ? null : await readBody(request);
      let chat;
      if (path === '/api/chat') {
        const content = typeof body.content === 'string' ? body.content.trim() : '';
        if (!content || content.length > 2000) throw new InputError('Введите сообщение длиной от 1 до 2 000 символов.');
        const cancellation = new AbortController();
        const cancel = () => cancellation.abort();
        response.once('close', cancel);
        try {
          chat = await prepareAgentChat(content, modelApi, cancellation.signal);
        } finally {
          response.removeListener('close', cancel);
        }
        if (cancellation.signal.aborted) return;
      }
      const id = request.headers.cookie?.split(/;\s*/u).find(part => part.startsWith(`${cookieName}=`))?.slice(cookieName.length + 1);
      const session = store.open(id);
      // Model I/O finishes before opening the session. Session commits remain synchronous.
      let state = session.state;
      if (!reading && path === '/api/session') {
        const index = body.profileIndex ?? state.profileIndex;
        if (!Number.isInteger(index) || index < 0 || index >= dataset.profiles.length) throw new InputError('Такого демо-профиля нет.');
        state = newSession(dataset, index);
      }
      const { http = 200, ...result } = reading ? {} : handleMutation(path, state, body, now, dataset, chat);
      if (!reading || session.fresh) store.save(session.id, state);
      if (session.fresh) {
        response.setHeader('Set-Cookie', `${cookieName}=${session.id}; Path=/; HttpOnly; SameSite=Strict; Max-Age=2592000`);
      }
      if (path === '/api/audit') return json(response, 200, { events: state.audit });
      return json(response, http, { ...snapshot(state, dataset), ...result });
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
  createApp({ serveWeb: !process.argv.includes('--api-only'), modelApi: createModelApi() }).listen(port, host, function () {
    console.log(`FinPilot: http://${host}:${this.address().port}`);
  });
}
