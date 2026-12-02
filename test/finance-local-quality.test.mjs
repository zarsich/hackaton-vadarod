import test from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { bank } from '../bank.mjs';
import { makeServer } from '../support/http-fixture.mjs';
import { modelStatus } from '../src/chat-model.mjs';
import { localModelClient } from '../src/local-model-fixtures.mjs';
import { describeFinancialTurn } from '../src/chat-finance.mjs';
import { newState } from '../workspace.mjs';
import { renderComparison } from '../public/finance-comparison.js';

async function listen(t, server) {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise(resolve => server.close(resolve)));
  return 'http://127.0.0.1:' + server.address().port;
}

test('compatible API uses the isolated workspace and restricted payload, with local fallback on failure', async t => {
  let upstream, payload, failure = false;
  const endpoint = await listen(t, createServer(async (req, res) => {
    upstream = { url: req.url, authorization: req.headers.authorization };
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    payload = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    res.writeHead(failure ? 503 : 200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ choices: [{ message: { content: '{"intent":"balance"}' } }] }));
  }));
  const config = {
    SALDO_PROVIDER: 'openai-compatible', SALDO_ALLOW_REMOTE_MODEL: '1', SALDO_LOCAL_MODEL_TEST: '1',
    SALDO_OPENAI_BASE_URL: endpoint + '/v1/', SALDO_OPENAI_API_KEY: 'synthetic-key', SALDO_MODEL: 'synthetic-model',
  };
  const previous = Object.fromEntries(Object.keys(config).map(key => [key, process.env[key]]));
  t.after(() => {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });
  Object.assign(process.env, config);
  assert.equal(modelStatus().configured, false);
  process.env.SALDO_ALLOW_REMOTE_MODEL = '0';
  assert.equal(modelStatus(true).configured, false);
  process.env.SALDO_ALLOW_REMOTE_MODEL = '1';
  process.env.SALDO_OPENAI_BASE_URL = 'http://example.invalid/v1';
  assert.equal(modelStatus(true).configured, false);
  process.env.SALDO_OPENAI_BASE_URL = config.SALDO_OPENAI_BASE_URL;

  const directory = mkdtempSync(join(tmpdir(), 'saldo-local-model-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const path = join(directory, 'protected.sqlite');
  const url = await listen(t, makeServer(path));
  const workspace = await (await fetch(url + '/api/workspace')).json();
  assert.deepEqual(workspace.companies.map(({ id }) => id), [localModelClient.profile.id]);
  assert.equal(existsSync(path), false);
  const status = await (await fetch(url + '/api/ai/status')).json();
  assert.deepEqual(status, { provider: 'openai-compatible', model: 'synthetic-model', configured: true,
    dataPolicy: 'restricted', last: null });
  const chat = async (text, requestId) => {
    const res = await fetch(url + '/api/chat', { method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ text, requestId }) });
    assert.equal(res.status, 200);
    return (await res.json()).messages.at(-1);
  };
  const intent = await chat('Сколько денег доступно? ПриватноеИмя 4321,23', 'parse');
  assert.equal(intent.card.kind, 'balance');
  assert.equal(intent.trace[0].path, 'OpenAI-compatible /chat/completions');
  assert.deepEqual(upstream, { url: '/v1/chat/completions', authorization: 'Bearer synthetic-key' });
  assert.equal(payload.model, 'synthetic-model');
  assert.equal(Object.hasOwn(payload, 'thinking'), false);
  assert.doesNotMatch(JSON.stringify(payload.messages), /ПриватноеИмя|4321|TEST0001|9900000001|12500/);
  assert.match(JSON.parse(payload.messages[1].content).message, /UNKNOWN NUMBER/u);

  failure = true;
  const local = await chat('Сколько денег доступно?', 'fallback');
  assert.equal(local.trace[0].status, 503);
  assert.equal(local.card.kind, 'balance');
  const unknown = await chat('Привет!', 'greeting');
  assert.match(unknown.content, /Здравствуйте.*Сколько денег доступно/u);
  process.env.SALDO_ALLOW_REMOTE_MODEL = '0';
  upstream = null;
  const offline = await chat('Сколько сейчас средств?', 'disabled');
  assert.equal(upstream, null);
  assert.equal(offline.card.kind, 'balance');
});

test('account comparison meters share one scale and preserve zero, negative and missing amounts', () => {
  const card = { title: 'Сценарий', comparison: {
    requestedAmount: 15000, currency: 'BYN',
    accountComparisons: [40000, 20000, 0, -10000, null].map((availableBalance, index) => ({
      accountId: 'TEST000' + index, availableBalance, minimumBalance: 1234567890,
    })),
  } };
  const escape = value => String(value).replaceAll('<', '&lt;');
  const money = new Intl.NumberFormat('ru-RU', { minimumFractionDigits: 2 }).format;
  const html = renderComparison(card, { escape, money, formatDate: () => '2 декабря' });
  const meters = [...html.matchAll(/<meter min="0" max="(\d+)" value="(\d+)"/gu)];
  assert.deepEqual(meters.map(([, max, value]) => [Number(max), Number(value)]),
    [[40000, 40000], [40000, 20000], [40000, 0], [40000, 0]]);
  assert.match(html, /--purchase-threshold:37\.5%/u);
  assert.match(html, /<span class="financeAmount">12\u00a0345\u00a0678,90\u00a0BYN<\/span>/u);
  assert.match(html, /<dd>—<\/dd>/u);
});

test('partial history is reported once across the visible response, and available balance changes with reserved documents', () => {
  const state = newState();
  const account = localModelClient.profile.accounts[0];
  const read = () => bank({ client: localModelClient, state }, 'GET', '/api/v1/accounts/' + account + '/balance');
  const book = read();
  const accepted = { status: { name: 'Принят банком' }, attributes: [
    { enumName: 'COMMON_COLUMNS_CUSTOMER_ACCOUNT', value: account },
    { enumName: 'COMMON_COLUMNS_AMOUNT', value: '240.25' },
  ] };
  state.documents.push(accepted, { ...accepted, status: { name: 'Черновик' } });
  const reserved = read();
  assert.equal(reserved.bookBalance, book.bookBalance);
  assert.equal(reserved.availableBalance, '12259.75');
  assert.equal(reserved.availableBalance, reserved.balance);

  const response = describeFinancialTurn({ intent: 'purchase' }, {
    currency: 'BYN', accountComparisons: [], unavailableAccounts: [],
    missingData: ['bankDocumentHistory', 'futureObligations'],
  });
  assert.doesNotMatch(response.content + response.reason, /Данные для прогноза неполные|История операций получена/u);
  assert.equal((response.card.explanation.match(/Данные для прогноза неполные/gu) ?? []).length, 1);
  assert.match(response.card.explanation, /История операций получена частично или недоступна/u);
});
