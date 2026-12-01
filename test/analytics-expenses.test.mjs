import assert from 'node:assert/strict';
import test from 'node:test';
import { analyzeExpenses, normalizeFinancialData } from '../src/analytics/index.mjs';

const clientId = 'expense-demo';
const asOf = '2024-06-01';
const accounts = [
  { id: 'checking', clientId, currency: 'BYN', balance: 5000 },
  { id: 'usd', clientId, currency: 'USD', balance: 8000 },
];
const entry = (id, date, amount, options = {}) => ({
  id, sourceId: `source-${id}`, date, executionDate: date, amount, status: 'executed',
  direction: 'out', currency: 'BYN', clientId, accountId: 'checking', ...options,
});
const transactions = [
  ...[100, 100, 100, 110, 120].map((amount, index) => entry(`previous-${index}`, `2024-05-0${4 + index}`, amount)),
  ...[10, 17, 24].map(date => entry(`rent-${date}`, `2024-05-${date}`, 300, { counterparty: 'Landlord', category: 'Rent' })),
  entry('stock', '2024-05-25', 1000, { counterparty: 'Supplier', category: 'Materials' }),
  entry('uncategorized', '2024-05-27', 120),
  entry('usd-stock', '2024-05-28', 4000, { currency: 'USD', accountId: 'usd' }),
  entry('income', '2024-05-29', 7000, { direction: 'in' }),
];
const coverage = { historyFrom: '2024-05-01', historyTo: asOf, expensesComplete: true };
const snapshot = optional => normalizeFinancialData({ asOf, clientId, accounts, transactions, coverage, ...optional });
const options = { accountId: 'checking', days: 14 };

test('expense groups, comparable windows, robust outliers and recurring share reconcile', () => {
  const result = analyzeExpenses(snapshot(), options);
  assert.deepEqual(result.current, { startDate: '2024-05-18', endDate: '2024-05-31', total: 1420, count: 3, complete: true });
  assert.deepEqual(result.previous, { startDate: '2024-05-04', endDate: '2024-05-17', total: 1130, count: 7, complete: true });
  assert.equal(result.delta, 290);
  assert.deepEqual(result.byCounterparty.map(item => [item.counterparty, item.amount]), [
    ['Supplier', 1000], ['Landlord', 300], [null, 120],
  ]);
  assert.deepEqual(result.byCategory.map(item => [item.category, item.amount]), [
    ['Materials', 1000], ['Rent', 300], [null, 120],
  ]);
  assert.equal(result.largest[0].sourceId, 'source-stock');
  assert.deepEqual(result.recurring, { amount: 300, otherAmount: 1120, shareBps: 2113 });
  assert.deepEqual(result.outliers.map(item => [item.id, item.threshold]), [['stock', 220]]);
});

test('incomplete expense history exposes observed sums without asserting a period delta', () => {
  const result = analyzeExpenses(snapshot({ coverage: { ...coverage, historyFrom: '2024-05-10' } }), options);
  assert.equal(result.current.complete, true);
  assert.equal(result.previous.complete, false);
  assert.equal(result.current.total, 1420);
  assert.equal(result.delta, null);
  assert.deepEqual(result.outliers, []);
  assert.ok(result.warnings.some(item => item.code === 'INCOMPLETE_COMPARISON'));
});

test('expense analysis validates period bounds, currency scope and aggregate overflow', () => {
  const data = snapshot();
  assert.throws(() => analyzeExpenses(data), { code: 'CURRENCY_REQUIRED' });
  assert.throws(() => analyzeExpenses(data, { ...options, endDate: '2024-06-02' }), { code: 'INVALID_PERIOD' });
  assert.throws(() => analyzeExpenses(data, { ...options, days: 0 }), { code: 'INVALID_PERIOD' });
  assert.throws(() => analyzeExpenses(snapshot({ transactions: [
    entry('big', '2024-05-22', Number.MAX_SAFE_INTEGER),
    entry('extra', '2024-05-22', 1),
  ] }), options), { code: 'AMOUNT_OVERFLOW' });
});
