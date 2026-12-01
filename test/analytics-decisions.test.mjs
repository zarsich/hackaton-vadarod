import assert from 'node:assert/strict';
import test from 'node:test';
import {
  calculateSafeSpending, compareFinancialScenarios, detectCashGaps, detectFinancialRisks,
  explainFinancialResult, forecastCashflow, generateRecommendations, normalizeFinancialData, simulateFinancialDecision,
} from '../src/analytics/index.mjs';

const asOf = '2024-06-01';
const account = { id: 'checking', clientId: 'company', currency: 'BYN', balance: 5000, availableBalance: 4200 };
const identity = { accountId: account.id, currency: account.currency };
const out = (id, date, amount) => ({ id, date, amount, ...identity, direction: 'out' });
const incoming = (id, date, amount) => ({ ...out(id, date, amount), direction: 'in' });
const obligation = operation => ({ ...operation, status: 'scheduled', clientId: account.clientId });
const history = operation => ({ ...operation, status: 'executed', clientId: account.clientId, executionDate: operation.date });
const data = (options = {}) => normalizeFinancialData({
  asOf, clientId: account.clientId, accounts: [account], obligations: [], ...options,
});
const forecastOptions = { accountId: account.id, horizon: 10 };

function freeze(value) {
  if (value && typeof value === 'object') {
    Object.values(value).forEach(freeze);
    Object.freeze(value);
  }
  return value;
}

test('expense and income simulation have reconciled effects and re-explain after serialization', () => {
  const source = freeze(data({ obligations: [obligation(out('rent', '2024-06-04', 2500))] }));
  const changes = freeze([
    { type: 'add', operation: out('materials', asOf, 3000) },
    { type: 'add', operation: incoming('buyer', '2024-06-07', 1500) },
  ]);
  const subject = simulateFinancialDecision(source, { forecastOptions, changes });
  assert.equal(subject.baseline.finalBalance, 2500);
  assert.equal(subject.modified.finalBalance, 1000);
  assert.equal(subject.delta.finalBalance, -1500);
  assert.equal(subject.delta.minimumBalance, -3000);
  assert.deepEqual(subject.delta.firstNegativeDate, { before: null, after: '2024-06-04' });
  assert.equal(subject.modifiedGaps.recoveryDate, '2024-06-07');
  assert.equal(subject.modifiedGaps.maxDeficit, 500);
  const recommendation = subject.recommendations.find(item => item.type === 'review-scenario');
  assert.equal(recommendation.expectedEffect, 3000);
  assert.match(recommendation.limitations.join(' '), /contractual/u);
  const explanation = explainFinancialResult(JSON.parse(JSON.stringify(subject)));
  assert.deepEqual(explanation.summary, explainFinancialResult(subject).summary);
  assert.match(explanation.summary.at(-1), /−15,00 BYN/u);
  assert.equal(subject.operations.length, changes.length);
  assert.deepEqual(source.obligations.map(item => item.id), ['rent']);
});

test('an obligation is rescheduled and resized exactly once across schedule alternatives', () => {
  const source = data({ obligations: [obligation(out('invoice', '2024-06-06', 1100))] });
  const result = compareFinancialScenarios(source, [
    { id: 'delay', changes: [{ type: 'move', id: 'invoice', date: '2024-06-08' }] },
    { id: 'resize', changes: [{ type: 'resize', id: 'invoice', amount: 350 }] },
    { id: 'later', changes: [{ type: 'move', id: 'invoice', date: '2024-06-12' }] },
  ], forecastOptions);
  assert.deepEqual(result.scenarios.map(alternative => [
    alternative.forecast.minimumBalance, alternative.forecast.finalBalance, alternative.cashGaps.maxDeficit,
  ]), [[3900, 3900, 0], [4650, 4650, 0], [5000, 5000, 0]]);
  const shifted = result.scenarios[0].forecast;
  assert.equal(shifted.operations.length, 1);
  assert.equal(shifted.operations[0].date, '2024-06-08');
  assert.equal(shifted.operations[0].originalKind, 'known');
  assert.throws(() => simulateFinancialDecision(source, { forecastOptions, changes: [
    { type: 'move', id: 'missing', date: '2024-06-02' },
  ] }), { code: 'UNKNOWN_OPERATION' });
});

test('base, optimistic and pessimistic scenarios use separate explicit expense assumptions', () => {
  const source = data({
    coverage: { historyFrom: '2024-05-01', historyTo: asOf, expensesComplete: true, obligationsComplete: true },
    transactions: [history(out('stock', '2024-05-20', 3000))],
    obligations: [obligation(out('invoice', '2024-06-03', 500))],
  });
  const result = compareFinancialScenarios(source, undefined, forecastOptions);
  assert.deepEqual(result.scenarios.map(item => [item.id, item.forecast.finalBalance]), [
    ['base', 3500], ['optimistic', 3700], ['pessimistic', 3250],
  ]);
  assert.ok(result.scenarios.every(item => item.forecast.daily.length === 11));
  assert.ok(compareFinancialScenarios(data()).warnings.some(warning => warning.code === 'INSUFFICIENT_HISTORY'));
});

test('safe spending uses the selected account balance, limits by reserve and reports missing availability', () => {
  const source = data({
    accounts: [account, { ...account, id: 'reserve-account', balance: 99_000, availableBalance: 99_000 }],
    coverage: { obligationsComplete: true },
    obligations: [obligation(out('invoice', '2024-06-06', 1100))],
  });
  assert.throws(() => calculateSafeSpending(source), { code: 'ACCOUNT_REQUIRED' });
  const today = calculateSafeSpending(source, { ...forecastOptions, reserve: 1000 });
  assert.equal(today.amount, 2900);
  assert.equal(today.availableCap, 4200);
  assert.equal(today.minimumFromDate, 3900);
  assert.equal(today.minimumDate, '2024-06-06');
  const future = calculateSafeSpending(source, { ...forecastOptions, date: '2024-06-07', reserve: 100 });
  assert.equal(future.availableCap, 3100);
  assert.equal(future.amount, 3100);
  const noAvailability = data({ accounts: [{ ...account, availableBalance: null }] });
  const missing = calculateSafeSpending(noAvailability);
  assert.equal(missing.status, 'insufficient-data');
  assert.equal(missing.amount, null);
  assert.ok(missing.missingData.includes('availableBalance'));
  const deficit = calculateSafeSpending(data({ obligations: [obligation(out('overdraw', '2024-06-04', 6000))] }));
  assert.equal(deficit.status, 'already-deficit');
  assert.equal(deficit.amount, 0);
});

test('proactive risk evidence matches comparable history, forecast reserve and simulation impact', () => {
  const source = data({
    coverage: { historyFrom: '2024-05-01', historyTo: asOf, expensesComplete: true },
    transactions: [
      ...['2024-05-11', '2024-05-18', '2024-05-25'].map((date, n) =>
        history({ ...out(`regular-${n}`, date, 1500), counterparty: 'Recurring supplier' })),
      history(out('older', '2024-05-09', 600)),
      history(out('recent', '2024-05-28', 1300)),
    ],
  });
  const sim = simulateFinancialDecision(source, {
    forecastOptions, changes: [{ type: 'add', operation: out('purchase', asOf, 5000) }],
  });
  const riskList = detectFinancialRisks(source, { ...forecastOptions, reserve: 4000, simulation: sim });
  const risks = new Map(riskList.map(item => [item.type, item]));
  assert.equal(risks.get('recurring-payment').amount, 1500);
  assert.equal(risks.get('expense-growth').amount, 2200);
  assert.equal(risks.get('expense-growth').evidence[0].daysPerWindow, 14);
  assert.equal(risks.get('simulation-impact').severity, 'high');
  assert.equal(risks.get('reserve').amount, 2633);
  assert.equal(risks.get('incomplete-data').amount, null);
  assert.deepEqual(riskList, detectFinancialRisks(source, { ...forecastOptions, reserve: 4000, simulation: sim }));
  const negative = data({ obligations: [obligation(out('cash-out', asOf, 6500))] });
  const forecast = forecastCashflow(negative, forecastOptions);
  assert.equal(detectCashGaps(forecast).maxDeficit, 1500);
  assert.equal(detectFinancialRisks(negative, forecastOptions)[0].type, 'cash-gap');
  assert.equal(generateRecommendations(forecast)[0].expectedEffect, 1500);
});
