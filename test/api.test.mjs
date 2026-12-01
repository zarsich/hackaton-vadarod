import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { createApp } from '../server.mjs';
import { prompts } from '../public/shared.js';

async function fixture(t) {
  const directory = await mkdtemp(join(tmpdir(), 'finpilot-api-'));
  let time = 1_779_062_400_000;
  const server = createApp({ directory, now: () => time });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = `http://127.0.0.1:${server.address().port}/api`;
  t.after(async () => {
    await new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
    await rm(directory, { recursive: true, force: true });
  });

  function client() {
    let cookie;
    return async (path, payload) => {
      const response = await fetch(`${address}/${path}`, {
        method: payload === undefined ? 'GET' : 'POST',
        headers: {
          ...(cookie ? { Cookie: cookie } : {}),
          ...(payload !== undefined ? { 'Content-Type': 'application/json' } : {}),
        },
        body: payload === undefined ? undefined : JSON.stringify(payload),
      });
      if (response.headers.has('set-cookie')) cookie = response.headers.get('set-cookie').split(';')[0];
      return { status: response.status, body: await response.json() };
    };
  }
  return { client, advance: delta => { time += delta; } };
}

const draft = async (call, content = prompts.rent.text) => {
  const { status, body } = await call('chat', { content });
  assert.equal(status, 200);
  assert.equal(body.reply.cards[0].type, 'payment');
  const { id } = body.reply.cards[0];
  assert.equal(body.payments[id].status, 'draft');
  return id;
};

test('agent computes balances, filters operations and reconciles invoices with the bank', async t => {
  const { client } = await fixture(t);
  const call = client();
  const start = await call('session');
  assert.deepEqual(start.body.messages, []);

  const balance = await call('chat', { content: prompts.balance.text });
  assert.equal(balance.body.reply.cards[0].available, 18_560_000);
  assert.deepEqual(balance.body.workspace.order, ['finance']);
  const transactions = await call('chat', { content: prompts.transactions.text });
  const [statement] = transactions.body.reply.cards;
  assert.equal(statement.type, 'transactions');
  assert.equal(statement.rows.length, 1);
  assert.equal(statement.rows[0].amount, -860_000);
  assert.equal(statement.start, '2026-05-11');
  const followup = await call('chat', { content: 'А сегодня?' });
  assert.equal(followup.body.reply.cards[0].rows[0].amount, -1_240_000);
  assert.equal(followup.body.reply.cards[0].rows.length, 1);

  const forecast = await call('chat', { content: prompts.cash.text });
  const [cash, invoices] = forecast.body.reply.cards;
  assert.equal(cash.committed, 19_500_000);
  assert.equal(cash.remaining, -940_000);
  assert.equal(cash.expected, 12_600_000);
  assert.equal(invoices.rows[0].paid, 4_000_000);
  assert.equal(invoices.rows[0].remaining, 7_200_000);
  assert.deepEqual(forecast.body.reply.trace.map(step => step.source), ['Банк', 'CRM', 'Учёт']);

  const funds = await call('chat', { content: 'Хватит 45 000 ₽ на резервном счёте?' });
  assert.equal(funds.body.reply.cards[0].available, 4_280_000);
  assert.equal(funds.body.reply.cards[0].amount, 4_500_000);
});

test('a payment requires approval and a separate valid code; concurrent repeats debit once', async t => {
  const { client } = await fixture(t);
  const call = client();
  const outsider = client();
  const id = await draft(call);
  assert.equal((await outsider('payment', { action: 'approve', id })).status, 404);
  assert.equal((await call('payment', { action: 'verify', id, code: '000000' })).status, 409);
  assert.equal((await call('payment', { action: 'confirm', id })).status, 400);

  const approval = await call('payment', { action: 'approve', id });
  const { code } = approval.body.demoSms;
  assert.match(code, /^[0-9]{6}$/u);
  assert.equal(approval.body.view.balance.accounts[0].balance, 14_280_000);
  assert.equal(approval.body.verification.attempts, 3);
  const premature = await call('chat', { content: 'Подтверждаю платёж' });
  assert.equal(premature.body.payments[id].status, 'draft');
  const pasted = await call('chat', { content: `Код из СМС: ${code.slice(0, 3)} ${code.slice(3)}` });
  assert.equal(pasted.body.messages.some(message => message.text.includes('Код из СМС:')), false);
  assert.equal(pasted.body.demoSms, undefined);
  const wrong = await call('payment', { action: 'verify', id, code: '000000' });
  assert.equal(wrong.status, 422);
  assert.equal(wrong.body.verification.attempts, 2);
  assert.equal(wrong.body.demoSms, undefined);
  const request = { action: 'verify', id, code };
  const done = await Promise.all([call('payment', request), call('payment', request)]);
  for (const { status, body } of done) {
    assert.equal(status, 200);
    assert.equal(body.payments[id].status, 'paid');
    assert.equal(body.view.balance.accounts[0].balance, 9_430_000);
    assert.equal(body.view.cash.due.some(row => row.id === 'rent-may'), false);
    assert.equal(body.view.transactions.rows.filter(row => row.id === body.payments[id].transactionId).length, 1);
    assert.equal(body.messages.filter(message => message.text.startsWith('Демо-платёж проведён')).length, 1);
  }
  const statement = await call('chat', { content: 'Покажи операцию по последнему платежу' });
  assert.equal(statement.body.reply.cards[0].rows[0].amount, -4_850_000);
});

test('codes expire, attempts are retained, and resend invalidates the previous code', async t => {
  const { client, advance } = await fixture(t);
  const call = client();
  const id = await draft(call);
  const first = await call('payment', { action: 'approve', id });
  assert.equal((await call('payment', { action: 'resend', id })).status, 429);
  for (let remaining = 2; remaining >= 0; remaining--) {
    const wrong = await call('payment', { action: 'verify', id, code: '000000' });
    assert.equal(wrong.status, 422);
    assert.equal(wrong.body.verification.attempts, remaining);
  }
  const reopened = await call('payment', { action: 'approve', id });
  assert.equal(reopened.body.verification.attempts, 0);
  assert.equal(reopened.body.demoSms, undefined);
  assert.equal((await call('payment', { action: 'verify', id, code: first.body.demoSms.code })).status, 429);

  advance(120_000);
  assert.equal((await call('payment', { action: 'verify', id, code: first.body.demoSms.code })).status, 409);
  const resent = await call('payment', { action: 'resend', id });
  assert.notEqual(resent.body.demoSms.code, first.body.demoSms.code);
  assert.equal(resent.body.verification.attempts, 3);
  assert.equal((await call('payment', { action: 'verify', id, code: first.body.demoSms.code })).status, 422);
  assert.equal((await call('payment', { action: 'cancel', id })).body.payments[id].status, 'cancelled');
  assert.equal((await call('payment', { action: 'verify', id, code: resent.body.demoSms.code })).status, 409);
});

test('funds are checked again after approval', async t => {
  const { client } = await fixture(t);
  const call = client();
  const late = await draft(call, 'Подготовь платёж Пикселю на 110 000 ₽');
  const first = await draft(call);
  const { body: lateApproval } = await call('payment', { action: 'approve', id: late });
  const { body: firstApproval } = await call('payment', { action: 'approve', id: first });
  assert.equal((await call('payment', { action: 'verify', id: first, code: firstApproval.demoSms.code })).status, 200);
  const blocked = await call('payment', { action: 'verify', id: late, code: lateApproval.demoSms.code });
  assert.equal(blocked.status, 409);
  assert.match(blocked.body.error, /недостаточно/u);
  const state = await call('session');
  assert.equal(state.body.payments[late].status, 'draft');
  assert.equal(state.body.view.balance.accounts[0].balance, 9_430_000);
});

test('reset restores the demo dataset without affecting a different session', async t => {
  const { client } = await fixture(t);
  const call = client();
  const other = client();
  await other('chat', { content: prompts.balance.text });
  const id = await draft(call);
  const { body: approval } = await call('payment', { action: 'approve', id });
  await call('payment', { action: 'verify', id, code: approval.demoSms.code });
  const reset = await call('session', {});
  assert.deepEqual(reset.body.messages, []);
  assert.deepEqual(reset.body.payments, {});
  assert.equal((await call('chat', { content: prompts.balance.text })).body.reply.cards[0].available, 18_560_000);
  assert.equal((await other('session')).body.messages.length, 2);
});
