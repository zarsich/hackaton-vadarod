import assert from 'node:assert/strict';
import test from 'node:test';
import { forecastCashflow } from '../src/analytics/forecast.mjs';
import { normalizeFinancialData } from '../src/analytics/normalize.mjs';
import { detectRecurringTransactions } from '../src/analytics/recurring.mjs';

const asOf = '2024-04-20';
const account = { id: 'a', clientId: 'c', currency: 'BYN', balance: 1000, availableBalance: 950 };
const row = { clientId: 'c', accountId: 'a', currency: 'BYN', direction: 'out', amount: 100 };
const tx = (id, date, other = {}) => ({ ...row, id, date, executionDate: date, status: 'executed', ...other });
const due = (id, date, other = {}) => ({ ...row, id, date, status: 'scheduled', ...other });
const snapshot = (other = {}) => normalizeFinancialData({ asOf, clientId: 'c', accounts: [account], ...other });

test('normalization excludes drafts, accepted documents, foreign ownership and invalid rows', () => {
  const first = tx('first', '2024-04-09', { sourceId: 'source' });
  const data = snapshot({
    coverage: { historyFrom: '2024-02-01', historyTo: asOf, expensesComplete: true, obligationsComplete: true },
    transactions: [
      first, structuredClone(first), { ...first, id: 'alias' },
      tx('draft', '2024-04-09', { status: 17000 }), tx('accepted', '2024-04-09', { status: 17020 }),
      tx('outside', '2024-04-09', { clientId: 'elsewhere' }),
      tx('impossible', '2024-02-30'), tx('future', '2024-04-21'),
      tx('invalid', '2024-04-09', { amount: 6.25 }), tx('usd', '2024-04-09', { currency: 'USD' }),
    ],
    obligations: [due('first', '2024-04-25'), due('source', '2024-04-22'), due('known', '2024-04-26')],
  });
  assert.equal(data.transactions.length, 1);
  assert.deepEqual(data.obligations.map(item => item.id), ['known']);
  assert.equal(data.coverage.expensesComplete, false);
  for (const code of ['FOREIGN_OPERATION', 'INVALID_DATE', 'INVALID_EXECUTION_DATE', 'INVALID_AMOUNT', 'CURRENCY_MISMATCH', 'OBLIGATION_ALREADY_EXECUTED']) {
    assert.ok(data.warnings.some(warning => warning.code === code));
  }
  assert.deepEqual(normalizeFinancialData(data), data);
});

test('conflicting snapshots and duplicated operation identities cannot fabricate a balance or outflow', () => {
  const data = snapshot({
    accounts: [account, { ...account, balance: 901 }],
    transactions: [tx('same', '2024-04-01'), tx('same', '2024-04-01', { amount: 200 })],
  });
  assert.equal(data.accounts[0].balance, null);
  assert.deepEqual(data.transactions, []);
  assert.throws(() => forecastCashflow(data), { code: 'MISSING_BALANCE' });
  assert.throws(() => snapshot({ asOf: '2023-02-29' }), { code: 'INVALID_DATE' });
});

test('invalid availability does not erase the independently confirmed balance', () => {
  const data = snapshot({ accounts: [{ ...account, availableBalance: '950' }] });
  assert.equal(data.accounts[0].balance, 1000);
  assert.equal(data.accounts[0].availableBalance, null);
  assert.equal(forecastCashflow(data, { horizon: 0 }).initialBalance, 1000);
  assert.ok(data.warnings.some(warning => warning.code === 'INVALID_AMOUNT'));
});

test('currencies stay separate and same-currency aggregation reports its accounts', () => {
  const data = snapshot({
    accounts: [account, { ...account, id: 'b', balance: 400 }, { ...account, id: 'us', balance: 123, currency: 'USD' }],
  });
  assert.throws(() => forecastCashflow(data), { code: 'CURRENCY_REQUIRED' });
  assert.throws(() => forecastCashflow(data, { accountId: 'a', currency: 'USD' }), { code: 'CURRENCY_MISMATCH' });
  const forecast = forecastCashflow(data, { currency: 'BYN', horizon: 0 });
  assert.equal(forecast.initialBalance, 1400);
  assert.deepEqual(forecast.accountIds, ['a', 'b']);
  assert.equal(forecastCashflow(data, { accountId: 'us', horizon: 0 }).initialBalance, 123);
});

test('weak and strong recurrence are distinct and monthly anchors survive February', () => {
  const same = (name, dates, amount = 100) => dates.map((date, n) =>
    tx(`${name}-${n}`, date, { counterparty: name, purpose: 'Invoice', amount }));
  const data = snapshot({ transactions: [
    ...same('rent', ['2024-01-31', '2024-02-29', '2024-03-31'], 400),
    ...same('weekly', ['2024-03-30', '2024-04-06', '2024-04-13', '2024-04-20']),
    ...same('biweekly', ['2024-03-16', '2024-03-30', '2024-04-13']),
    ...same('weak', ['2024-04-06', '2024-04-13']),
    ...same('single', ['2024-04-13']),
    ...same('ad hoc', ['2024-04-01', '2024-04-04', '2024-04-18']),
  ] });
  const patterns = detectRecurringTransactions(data);
  const byParty = new Map(patterns.map(series => [series.counterparty, series]));
  assert.equal(byParty.get('rent').nextDate, '2024-04-30');
  assert.equal(byParty.get('weekly').periodicity, 'weekly');
  assert.equal(byParty.get('weekly').confidence, 'high');
  assert.equal(byParty.get('biweekly').periodicity, 'biweekly');
  assert.equal(byParty.get('weak').confidence, 'weak');
  assert.equal(byParty.has('single'), false);
  assert.equal(byParty.has('ad hoc'), false);
});

test('recurring expense is excluded from historical run rate and a matching obligation replaces it', () => {
  const data = snapshot({
    coverage: { historyFrom: '2024-03-01', historyTo: asOf, expensesComplete: true },
    transactions: [
      ...['2024-04-03', '2024-04-10', '2024-04-17'].map((date, n) => tx(`week-${n}`, date, { counterparty: 'Supplier', purpose: 'Weekly' })),
      tx('ad-hoc', '2024-04-09', { amount: 30 }),
    ],
    obligations: [due('covered', '2024-04-25', { counterparty: ' supplier ', purpose: 'WEEKLY' })],
  });
  const result = forecastCashflow(data, { horizon: 7 });
  assert.equal(result.expectedExpenses, 107);
  assert.equal(result.finalBalance, 893);
  assert.equal(result.operations.filter(row => row.kind === 'known').length, 1);
  assert.equal(result.operations.filter(row => row.kind === 'recurring').length, 0);
  assert.ok(result.calculations.some(row => row.code === 'KNOWN_REPLACES_RECURRENCE'));
  assert.deepEqual(result, forecastCashflow(data, { horizon: 7 }));
  const shorter = forecastCashflow(data, { horizon: 4 });
  assert.equal(shorter.expectedExpenses, 4);
  const partial = normalizeFinancialData({
    ...data, obligations: [due('covered', '2024-04-25', { counterparty: 'supplier' })],
  });
  const partialMatch = forecastCashflow(partial, { horizon: 7 });
  assert.equal(partialMatch.expectedExpenses, 107);
  assert.ok(partialMatch.warnings.some(warning => warning.code === 'PARTIAL_RECURRENCE_MATCH'));
});

test('daily values reconcile negative, temporary and positive closing balances with incomplete income', () => {
  const data = snapshot({ obligations: [
    due('rent', '2024-04-21', { amount: 1500 }),
    due('known-income', '2024-04-24', { direction: 'in', amount: 900 }),
  ] });
  const early = forecastCashflow(data, { horizon: 2 });
  assert.equal(early.finalBalance, -500);
  const late = forecastCashflow(data, { endDate: '2024-04-25' });
  assert.equal(late.finalBalance, 400);
  assert.equal(late.minimumBalance, -500);
  assert.equal(late.minimumDate, '2024-04-21');
  assert.equal(late.quality.incomeComplete, false);
  assert.ok(late.warnings.some(warning => warning.code === 'FUTURE_INCOME_UNKNOWN'));
  let running = late.initialBalance;
  for (const point of late.daily) {
    running += point.income - point.expenses;
    assert.equal(point.balance, running);
  }
  assert.deepEqual(late.calculations.find(row => row.code === 'BALANCE_EQUATION'), {
    code: 'BALANCE_EQUATION', initialBalance: 1000, expectedIncome: 900, expectedExpenses: 1500, result: 400,
  });
});

test('an obligation matches the nearest recurrence even when both fall outside the forecast window', () => {
  const labels = { counterparty: 'Supplier', purpose: 'Stock' };
  const data = snapshot({
    asOf: '2024-06-01',
    transactions: ['2024-05-20', '2024-05-23', '2024-05-26', '2024-05-29']
      .map((date, index) => tx(`stock-${index}`, date, labels)),
    obligations: [due('confirmed-stock', '2024-06-04', labels)],
  });
  const today = forecastCashflow(data, { horizon: 0 });
  assert.deepEqual(today.operations.map(row => [row.date, row.kind]), [['2024-06-01', 'recurring']]);
  const withObligation = forecastCashflow(data, { horizon: 3 });
  assert.deepEqual(withObligation.operations.map(row => [row.date, row.kind]), [
    ['2024-06-01', 'recurring'], ['2024-06-04', 'known'],
  ]);
  assert.equal(withObligation.expectedExpenses, 200);
});

test('zero opening and horizon, leap month, overflow and out-of-scope hypothetical events', () => {
  const data = snapshot({ asOf: '2024-02-28', accounts: [{ ...account, balance: 0 }] });
  const zero = forecastCashflow(data, { horizon: 0 });
  assert.deepEqual(zero.daily, [{ date: '2024-02-28', income: 0, expenses: 0, balance: 0, operations: [] }]);
  assert.equal(forecastCashflow(data, { horizon: 'month-end' }).endDate, '2024-02-29');
  assert.equal(forecastCashflow(data, { horizon: 366 }).daily.length, 367);
  assert.throws(() => forecastCashflow(data, { horizon: 367 }), { code: 'INVALID_HORIZON' });
  assert.throws(() => forecastCashflow(data, { horizon: 0, endDate: '2024-02-28' }), { code: 'INVALID_HORIZON' });
  assert.throws(() => forecastCashflow(data, { operations: [
    { ...row, id: 'unknown-acc', date: '2024-02-28', accountId: 'other' },
  ] }), { code: 'OPERATION_OUT_OF_SCOPE' });
  const large = snapshot({ accounts: [{ ...account, balance: Number.MAX_SAFE_INTEGER }], obligations: [
    due('increases-max', asOf, { amount: 1, direction: 'in' }),
  ] });
  assert.throws(() => forecastCashflow(large), { code: 'AMOUNT_OVERFLOW' });
});
