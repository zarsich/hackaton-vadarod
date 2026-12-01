import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { createApp } from '../server.mjs';
import { bankFor, DOC, fields, loadFixtures, minor, STATUS } from '../src/mock-bank.mjs';
import { newSession } from '../src/session.mjs';
import { prompts } from '../public/shared.js';

const dataset = loadFixtures();
const find = prompts.repeat.text;
const repeat = 'Подготовь повтор этого платежа';

async function fixture(t, data = dataset) {
  const directory = await mkdtemp(join(tmpdir(), 'finpilot-bank-api-'));
  let time = Date.parse(`${dataset.today}T10:00:00Z`);
  const server = createApp({ directory, dataset: data, now: () => time });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const origin = `http://127.0.0.1:${server.address().port}`;
  t.after(async () => {
    await new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
    await rm(directory, { recursive: true, force: true });
  });
  const client = () => {
    let cookie;
    return async (path, body) => {
      const response = await fetch(`${origin}${path}`, {
        method: body === undefined ? 'GET' : 'POST',
        headers: { ...(cookie && { Cookie: cookie }), ...(body !== undefined && { 'Content-Type': 'application/json' }) },
        body: body === undefined ? undefined : JSON.stringify(body),
      });
      if (response.headers.has('set-cookie')) cookie = response.headers.get('set-cookie').split(';')[0];
      return { status: response.status, body: await response.json() };
    };
  };
  return { client, origin, advance: delta => { time += delta; } };
}

const chat = (client, content) => client('/api/chat', { content });
const payment = (client, action, id, code) => client('/api/payment', { action, id, code });
const getEvents = async client => (await client('/api/audit')).body.events;

async function draft(client) {
  const search = await chat(client, find);
  assert.equal(search.body.reply.cards?.[0]?.type, 'transactions');
  const original = search.body.reply.cards[0].rows[0];
  assert.ok(original.day && original.amount > 0 && original.purpose);
  assert.match(search.body.reply.cards[0].source, /GET.*documents/u);
  const prepared = (await chat(client, repeat)).body;
  assert.equal(prepared.reply.cards?.[0]?.type, 'payment');
  const id = prepared.reply.cards[0].id;
  const row = prepared.payments[id];
  assert.equal(row.status, 'draft');
  assert.equal(row.bankStatus.id, STATUS.ready);
  assert.equal(row.sourceId, original.id);
  assert.ok(row.amount === original.amount && row.memo === original.purpose && row.party === original.party);
  return { id, original };
}

test('supplied DOCX history is served as a bank array, with enforced status and filters', () => {
  const state = newSession(dataset);
  const bank = bankFor(dataset, state, Date.now);
  const docs = bank.documents({ docType: 'PAYDOCBY', statusId: STATUS.executed });
  assert.ok(Array.isArray(docs) && docs.length > 1);
  assert.ok(docs.every(doc => doc.status.id === STATUS.executed && fields(doc)[DOC.currency] === '933'));
  assert.equal(bank.documents({ dateFrom: '1900-01-01', dateTo: '1900-01-01' }).length, 0);
  assert.ok(state.audit.every(event => event.type === 'bank.api' && event.requestId));
});

test('balance, numerical history forecast, and why use the same local facts', async t => {
  const { client } = await fixture(t);
  const call = client();
  const { body: balance } = await chat(call, prompts.balance.text);
  const confirmed = balance.reply.cards[0];
  assert.equal(confirmed.type, 'balance');
  assert.equal(confirmed.currency, 'BYN');
  const profile = dataset.profiles[0];
  const total = dataset.balances.filter(row => row.clientId === profile.id && profile.accounts.includes(row.accountNumber))
    .reduce((sum, row) => sum + minor(row.balance), 0);
  assert.equal(confirmed.available, total);
  const { body: result } = await chat(call, prompts.cash.text);
  const forecast = result.reply.cards[0];
  assert.equal(forecast.type, 'cash');
  assert.equal(forecast.horizon, 7);
  assert.equal(forecast.projected, Math.round(forecast.spent * 7 / 30));
  assert.equal(forecast.remaining, total - forecast.projected);
  const { body: why } = await chat(call, 'Почему ты так решил?');
  assert.deepEqual(why.reply.assumptions, result.reply.assumptions);
  assert.deepEqual(why.reply.facts, result.reply.facts);
  assert.match(why.reply.facts.at(-1), /÷ 30 × 7/u);
  assert.ok(why.reply.trace.some(step => step.detail.includes('GET /api/v1/clients/{id}/documents')));
});

test('search → POST → PATCH → explicit confirmation → sign accepts, without executing', async t => {
  const { client } = await fixture(t);
  const call = client();
  const outsider = client();
  const { id } = await draft(call);
  const { body: before } = await chat(call, prompts.balance.text);
  assert.equal((await payment(outsider, 'approve', id)).status, 404);
  assert.equal((await payment(call, 'verify', id, '000000')).status, 409);
  await chat(call, 'Да');
  assert.equal((await getEvents(call)).filter(event => event.operation === 'sign').length, 0);
  const { body: challenge } = await payment(call, 'approve', id);
  assert.equal(challenge.payments[id].status, 'draft');
  assert.equal((await getEvents(call)).filter(event => event.operation === 'sign').length, 0);
  assert.equal((await payment(call, 'verify', id, '000000')).status, 422);
  await chat(call, `Код из СМС: ${challenge.demoSms.code}`);
  const checks = await Promise.all([payment(call, 'verify', id, challenge.demoSms.code), payment(call, 'verify', id, challenge.demoSms.code)]);
  assert.ok(checks.every(result => result.status === 200 && result.body.payments[id].bankStatus.id === STATUS.accepted));
  const { body: status } = await chat(call, 'Покажи статус документа');
  assert.equal(status.reply.cards[0].rows[0].status.id, STATUS.accepted);
  assert.equal(status.reply.cards[0].rows[0].execution, undefined);
  const { body: after } = await chat(call, prompts.balance.text);
  assert.equal(after.reply.cards[0].available, before.reply.cards[0].available);
  const events = await getEvents(call);
  const chain = events.filter(event => ['create', 'update', 'sign'].includes(event.operation) ||
    ['payment.presented', 'payment.approved', 'payment.confirmed'].includes(event.type));
  assert.deepEqual(chain.map(event => event.operation ?? event.type), [
    'create', 'update', 'payment.presented', 'payment.approved', 'payment.confirmed', 'sign',
  ]);
  assert.deepEqual(chain.filter(event => event.http).map(event => [event.method, event.http]), [['POST', 201], ['PATCH', 200], ['POST', 200]]);
  assert.ok(!JSON.stringify(after.messages).includes(`Код из СМС: ${challenge.demoSms.code}`));
  assert.ok(events.every(event => !Object.hasOwn(event, 'signature') && !Object.hasOwn(event, 'code') && !Object.hasOwn(event, 'attributes')));
});

test('refusal and expiry never call sign; six-digit code is not leaked on failure', async t => {
  const { client, advance } = await fixture(t);
  const call = client();
  const { id } = await draft(call);
  const { body: first } = await payment(call, 'approve', id);
  const wrong = await payment(call, 'verify', id, '000000');
  assert.equal(wrong.status, 422);
  assert.equal(wrong.body.demoSms, undefined);
  assert.equal(wrong.body.verification.attempts, 2);
  assert.equal((await payment(call, 'resend', id)).status, 429);
  advance(120_000);
  assert.equal((await payment(call, 'verify', id, first.demoSms.code)).status, 409);
  const { body: resent } = await payment(call, 'resend', id);
  assert.ok(resent.demoSms.code !== first.demoSms.code);
  const decline = await chat(call, 'Нет');
  assert.equal(decline.body.payments[id].status, 'cancelled');
  assert.equal((await payment(call, 'verify', id, resent.demoSms.code)).status, 409);
  const events = await getEvents(call);
  assert.equal(events.filter(event => event.operation === 'sign').length, 0);
  assert.equal(events.filter(event => event.type === 'payment.declined').length, 1);
});

test('GET, PATCH and sign failures stay explainable; retries reuse the existing draft', async t => {
  const { client } = await fixture(t);
  const call = client();
  const fault = operation => call('/api/demo/fault', { operation });
  await fault('documents');
  assert.match((await chat(call, find)).body.reply.text, /HTTP 500/u);
  assert.match((await chat(call, 'Почему?')).body.reply.trace[0].detail, /HTTP 500/u);
  assert.equal((await chat(call, find)).body.reply.cards[0].type, 'transactions');
  await fault('update');
  assert.match((await chat(call, repeat)).body.reply.text, /HTTP 500/u);
  const id = (await chat(call, 'Повтори подготовку')).body.reply.cards[0].id;
  const { body: challenge } = await payment(call, 'approve', id);
  await fault('sign');
  const rejected = await payment(call, 'verify', id, challenge.demoSms.code);
  assert.equal(rejected.status, 500);
  assert.equal(rejected.body.payments[id].status, 'draft');
  const accepted = await payment(call, 'verify', id, challenge.demoSms.code);
  assert.equal(accepted.body.payments[id].bankStatus.id, STATUS.accepted);
  const events = await getEvents(call);
  assert.deepEqual(events.filter(e => e.type === 'bank.api' && ['create', 'update', 'sign'].includes(e.operation)).map(e => `${e.operation}:${e.http}`), [
    'create:201', 'update:500', 'update:200', 'sign:500', 'sign:200',
  ]);
});

test('empty, ambiguous, negative and inconsistent source data do not initiate a payment', async t => {
  const { client } = await fixture(t);
  const call = client();
  assert.match((await chat(call, 'Найди платёж за 1900-01-01')).body.reply.text, /не нашёл/u);
  const ambiguous = await chat(call, 'Найди платёж');
  assert.ok(ambiguous.body.reply.cards[0].rows.length > 1);
  assert.equal((await chat(call, 'Выбрать документ №1')).body.reply.cards[0].rows.length, 1);
  assert.match((await chat(call, 'Переведи денег')).body.reply.text, /Кому и сколько/u);
  assert.match((await chat(call, '-150 BYN')).body.reply.text, /положительную/u);
  assert.match((await chat(call, '150 BYN')).body.reply.text, /Кому/u);
  assert.equal((await getEvents(call)).some(event => event.operation === 'create' || event.operation === 'sign'), false);

  const absentRecipient = client();
  const missing = dataset.profiles.flatMap((profile, profileIndex) => (dataset.documents[profile.id] ?? []).map(doc => ({ doc, profileIndex })))
    .find(({ doc }) => {
      const row = fields(doc);
      return !dataset.counterparties.some(party => party.unp === row[DOC.unp] || party.name.toLowerCase() === row[DOC.recipient].toLowerCase());
    });
  assert.ok(missing);
  await absentRecipient('/api/session', { profileIndex: missing.profileIndex });
  await chat(absentRecipient, `Найди платёж №${missing.doc.id}`);
  assert.match((await chat(absentRecipient, repeat)).body.reply.text, /не найден в справочнике/u);
  assert.equal((await getEvents(absentRecipient)).some(event => event.operation === 'create'), false);

  const inconsistent = client();
  await inconsistent('/api/session', { profileIndex: 2 });
  const result = await chat(inconsistent, prompts.cash.text);
  assert.match(result.body.reply.text, /не посчитан/u);
  assert.ok(result.body.reply.facts.some(fact => fact.includes('исключены')));
});

test('conflicting recipient and payer require two explicit choices before drafting', async t => {
  const data = structuredClone(dataset);
  const documents = data.documents[data.profiles[0].id];
  const original = documents.find(doc => {
    const row = fields(doc);
    return data.counterparties.some(party => party.account === row[DOC.account] && party.unp === row[DOC.unp] &&
      party.name.toLowerCase() === row[DOC.recipient].toLowerCase());
  });
  assert.ok(original);
  const row = fields(original);
  const correct = data.counterparties.find(party => party.account === row[DOC.account] && party.unp === row[DOC.unp]);
  const alternate = data.counterparties.find(party => party.account !== correct.account && party.unp !== correct.unp);
  data.counterparties.push({ ...correct, counterparty_id: 'test-conflict', account: alternate.account });
  original.attributes.find(entry => entry.enumName === DOC.payer).value = data.profiles[1].accounts[0];
  const { client } = await fixture(t, data);
  const call = client();
  await chat(call, `Найди платёж №${original.id}`);
  const disputed = (await chat(call, repeat)).body.reply;
  assert.match(disputed.text, /неоднозначны/u);
  assert.ok(disputed.suggestions.length >= 2);
  assert.equal((await getEvents(call)).some(e => e.operation === 'create'), false);

  const payer = (await chat(call, disputed.suggestions[0].text)).body.reply;
  assert.match(payer.text, /Счёт списания нельзя выбрать/u);
  assert.equal((await getEvents(call)).some(e => e.operation === 'create'), false);
  const ready = (await chat(call, payer.suggestions[0].text)).body.reply;
  assert.equal(ready.cards[0].type, 'payment');
  assert.ok(ready.facts.some(fact => fact.includes('Счёт списания заменён')));
});

test('public HTTP serves the demo but does not expose fixtures or bank transport', async t => {
  const { origin } = await fixture(t);
  const page = await fetch(origin);
  assert.match(await page.text(), /Банковский агент/u);
  assert.equal((await fetch(`${origin}/api/v1/clients/1/documents`)).status, 404);
  assert.equal((await fetch(`${origin}/src/import-fixtures.py`)).status, 404);
});
