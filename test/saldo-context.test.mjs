import test from 'node:test';
import assert from 'node:assert/strict';
import { resolveFinancialTurn } from '../src/chat-context.mjs';

const asOf = '2026-12-01';
const turn = (args = {}) => resolveFinancialTurn({ asOf, ...args });

const purchase = {
  goal: 'хочу купить ноут', intent: 'purchase', amountMinor: 200000, currency: 'BYN',
  date: '2026-12-01', endDate: '2026-12-31', accountStrategy: 'any',
  accountHint: null, accountOrdinal: null, query: 'compare',
};
const liquidity = {
  goal: 'хватит ли до конца месяца', intent: 'liquidity', amountMinor: null, currency: 'BYN',
  date: '2026-12-01', endDate: '2026-12-31', accountStrategy: 'any',
  accountHint: null, accountOrdinal: null, query: 'compare',
};

test('fresh hypothetical purchase runs with defaults', () => {
  const result = turn({ text: 'хочу купить ноут за 3000', patch: { amountMinor: 300000, currency: 'BYN', date: '2026-12-05' } });
  assert.equal(result.action, 'run');
  assert.deepEqual(result.scenario, {
    goal: 'хочу купить ноут за 3000', intent: 'purchase', amountMinor: 300000, currency: 'BYN',
    date: '2026-12-05', endDate: '2026-12-31', accountStrategy: 'any',
    accountHint: null, accountOrdinal: null, query: 'compare',
  });
});

test('partial input asks only for the still-missing amount', () => {
  const result = turn({ text: 'хочу купить ноут', patch: {} });
  assert.equal(result.action, 'ask');
  assert.deepEqual(result.scenario.missing, ['amountMinor']);
  assert.ok(result.scenario.question.includes('сумму'));
  assert.equal(result.scenario.currency, 'BYN');
  assert.equal(result.scenario.date, asOf);
});

test('ambiguous amount patch (null) still asks', () => {
  const result = turn({ text: 'куплю что-нибудь', patch: { amountMinor: null } });
  assert.equal(result.action, 'ask');
  assert.deepEqual(result.scenario.missing, ['amountMinor']);
});

test('what-if edit changes only the patched slot', () => {
  const result = turn({ text: 'а если 30 тысяч', previous: purchase, patch: { amountMinor: 300000 } });
  assert.equal(result.action, 'run');
  assert.equal(result.scenario.amountMinor, 300000);
  assert.equal(result.scenario.date, purchase.date);
  assert.equal(result.scenario.currency, 'BYN');
  assert.equal(result.scenario.query, 'compare');
  assert.equal('result' in result.scenario, false);
});

test('account strategy change clears incompatible selector', () => {
  const specific = { ...purchase, accountStrategy: 'specific', accountHint: '1234', accountOrdinal: 1 };
  const result = turn({ text: 'а если на любом счёте', previous: specific, patch: { accountStrategy: 'any' } });
  assert.equal(result.action, 'run');
  assert.equal(result.scenario.accountStrategy, 'any');
  assert.equal(result.scenario.accountHint, null);
  assert.equal(result.scenario.accountOrdinal, null);
});

test('new explicit hint is kept when strategy is set to specific', () => {
  const result = turn({ text: 'а если на счёте 5678', previous: purchase, patch: { accountStrategy: 'specific', accountHint: '5678' } });
  assert.equal(result.action, 'run');
  assert.equal(result.scenario.accountStrategy, 'specific');
  assert.equal(result.scenario.accountHint, '5678');
});

test('short да reruns completed scenario without stale result', () => {
  const done = { ...purchase, result: { recommendedAccount: 'a1' }, answer: 'Хватит.' };
  const result = turn({ text: 'да', previous: done });
  assert.equal(result.action, 'run');
  assert.deepEqual(result.scenario, purchase);
});

test('short да with a missing field repeats only the necessary question', () => {
  const pending = { ...purchase, amountMinor: null, missing: ['amountMinor', 'date'], question: 'Сколько и когда?' };
  const result = turn({ text: 'да', previous: pending });
  assert.equal(result.action, 'ask');
  assert.deepEqual(result.scenario.missing, ['amountMinor']);
  assert.ok(result.scenario.question.includes('сумму'));
});

test('short нет and cancel words cancel', () => {
  assert.deepEqual(turn({ text: 'нет', previous: purchase }), { action: 'cancel' });
  assert.deepEqual(turn({ text: 'не надо', previous: purchase }), { action: 'cancel' });
  assert.deepEqual(turn({ text: 'отмени', previous: purchase }), { action: 'cancel' });
});

test('почему explains the existing scenario', () => {
  const done = { ...purchase, result: { recommendedAccount: 'a1' }, answer: 'Хватит.' };
  const result = turn({ text: 'а почему?', previous: done });
  assert.equal(result.action, 'explain');
  assert.equal(result.scenario, done);
});

test('imperative payment command is a reset, not a continuation', () => {
  const result = turn({ text: 'переведи 100 рублей маме', previous: purchase, patch: { amountMinor: 10000, currency: 'BYN' } });
  assert.deepEqual(result, { action: 'clear' });
  assert.equal(turn({ text: 'оплати интернет' }), null);
});

test('unrelated search resets, analytical gap query continues', () => {
  assert.deepEqual(turn({ text: 'найди договор аренды', previous: purchase }), { action: 'clear' });
  assert.equal(turn({ text: 'найди где будет дефицит', previous: purchase }).action, 'run');
  assert.equal(turn({ text: 'найди где будет дефицит', previous: purchase }).scenario.query, 'gap');
});

test('model intent is advisory: local task wins and model injects no data', () => {
  const result = turn({
    text: 'хочу купить ноут', localIntent: 'payment', modelIntent: { kind: 'purchase', amountMinor: 999999, currency: 'USD' },
  });
  assert.equal(result, null);
  assert.equal(turn({ text: 'привет', modelIntent: 'purchase' }), null);
});

test('model may classify month-end liquidity', () => {
  const result = turn({ text: 'хватит ли денег до конца месяца', modelIntent: 'liquidity', patch: { endDate: '2026-12-31' } });
  assert.equal(result.action, 'run');
  assert.equal(result.scenario.intent, 'liquidity');
  assert.equal(result.scenario.amountMinor, null);
  assert.equal(result.scenario.endDate, '2026-12-31');
});

test('gap and maximum queries are follow-ups, not resets', () => {
  assert.equal(turn({ text: 'где будет дефицит', previous: purchase }).scenario.query, 'gap');
  assert.equal(turn({ text: 'сколько максимум могу потратить', previous: purchase }).scenario.query, 'maximum');
  const fresh = turn({ text: 'покажи дефицит', patch: {} });
  assert.equal(fresh.action, 'run');
  assert.equal(fresh.scenario.query, 'gap');
  assert.equal(fresh.scenario.intent, 'liquidity');
});

test('horizon extends to a later purchase date', () => {
  const result = turn({ text: 'хочу купить кресло', patch: { amountMinor: 100000, date: '2027-01-10' } });
  assert.equal(result.scenario.date, '2027-01-10');
  assert.equal(result.scenario.endDate, '2027-01-10');
});

test('new explicit analytical task replaces the old scenario', () => {
  const result = turn({ text: 'хочу купить телефон за 1500', previous: liquidity, patch: { amountMinor: 150000 } });
  assert.equal(result.action, 'run');
  assert.equal(result.scenario.intent, 'purchase');
  assert.equal(result.scenario.amountMinor, 150000);
});

test('unrelated chatter and explicit currency', () => {
  assert.equal(turn({ text: 'как дела', previous: purchase }), null);
  assert.equal(turn({ text: 'смогу купить курс за 100 долларов', patch: { amountMinor: 10000, currency: 'USD' } }).scenario.currency, 'USD');
});
