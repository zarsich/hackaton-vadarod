import assert from 'node:assert/strict';
import test from 'node:test';
import { assessPaymentRisk, normalizeFinancialData } from '../src/analytics/index.mjs';

const today = '2024-06-01';
const account = { id: 'checking', clientId: 'company', currency: 'BYN', balance: 500000, availableBalance: 480000 };
const target = { accountId: account.id, currency: account.currency };
const payment = { ...target, amount: 350000, date: today };
const out = (id, date, amount) => ({ id, date, amount, ...target, direction: 'out', clientId: account.clientId, status: 'scheduled' });
function data(options = {}) {
  return normalizeFinancialData({
    asOf: today, clientId: account.clientId, accounts: [account], obligations: [],
    coverage: { obligationsComplete: true, incomeComplete: true }, ...options,
  });
}
function freeze(value) {
  if (value && typeof value === 'object') {
    Object.values(value).forEach(freeze);
    Object.freeze(value);
  }
  return value;
}

test('risk distinguishes a safe proposal, a reserve breach and insufficient available funds', () => {
  const snapshot = data();
  const safe = assessPaymentRisk(snapshot, payment, { reserve: 100000 });
  assert.equal(safe.riskLevel, 'low');
  assert.equal(safe.availableBalance, 480000);
  assert.equal(safe.safeSpending.amount, 400000);
  assert.equal(safe.delta.minimumBalance, -350000);
  assert.equal(safe.delta.finalBalance, -350000);
  const medium = assessPaymentRisk(snapshot, payment, { reserve: 175000 });
  assert.equal(medium.riskLevel, 'medium');
  assert.equal(medium.safeSpending.amount, 325000);
  assert.ok(medium.recommendations.some(item => item.type === 'build-reserve' && item.expectedEffect === 25000));
  const high = assessPaymentRisk(snapshot, { ...payment, amount: 490000 });
  assert.equal(high.riskLevel, 'high');
  assert.equal(high.availableNow, false);
  assert.equal(high.cashGap.after.hasGap, false);
  assert.ok(high.warnings.some(item => item.code === 'INSUFFICIENT_AVAILABLE_NOW'));
});

test('flags a new temporary gap despite a positive ending balance and compares alternative dates and amounts', () => {
  const snapshot = freeze(data({ obligations: [
    out('rent', '2024-06-04', 250000),
    { ...out('receipt', '2024-06-07', 150000), direction: 'in' },
  ] }));
  const original = JSON.stringify(snapshot);
  const result = assessPaymentRisk(snapshot, freeze(payment), { horizon: 10, alternatives: [
    { amount: 220000 }, { date: '2024-06-08' },
  ] });
  assert.equal(JSON.stringify(snapshot), original);
  assert.equal(result.riskLevel, 'high');
  assert.equal(result.cashGap.newGap, true);
  assert.equal(result.cashGap.after.firstNegativeDate, '2024-06-04');
  assert.equal(result.cashGap.after.recoveryDate, '2024-06-07');
  assert.equal(result.cashGap.after.maxDeficit, 100000);
  assert.equal(result.paymentForecast.finalBalance, 50000);
  assert.equal(result.safeSpending.amount, 250000);
  assert.deepEqual(result.alternatives.map(a => [a.riskLevel, a.minimumBalance, a.finalBalance]), [
    ['low', 30000, 180000], ['low', 50000, 50000],
  ]);
  assert.ok(result.recommendations.some(item => item.type === 'cover-cash-gap' && item.expectedEffect === 100000));
  assert.deepEqual(result.warnings.find(item => item.code === 'NEW_CASH_GAP'), {
    code: 'NEW_CASH_GAP', message: 'The payment scenario has a projected cash deficit.',
    firstNegativeDate: '2024-06-04', maxDeficit: 100000,
  });
});

test('identifies a larger existing deficit and a projected availability shortfall', () => {
  const snapshot = data({ obligations: [out('rent', '2024-06-04', 550000)] });
  const result = assessPaymentRisk(snapshot, payment);
  assert.equal(result.riskLevel, 'high');
  assert.equal(result.cashGap.newGap, false);
  assert.equal(result.cashGap.worsened, true);
  assert.equal(result.delta.maxDeficit, 350000);
  assert.equal(result.safeSpending.amount, 0);
  const scheduled = assessPaymentRisk(data({ obligations: [out('rent', '2024-06-04', 140000)] }),
    { ...payment, date: '2024-06-05' });
  assert.equal(scheduled.riskLevel, 'medium');
  assert.ok(scheduled.warnings.some(item => item.code === 'PAYMENT_EXCEEDS_PROJECTED_AVAILABILITY'));
});

test('insufficient data keeps unavailable values explicit and never masks a known deficit', () => {
  const incomplete = assessPaymentRisk(data({ coverage: {} }), payment);
  assert.equal(incomplete.riskLevel, 'insufficient_data');
  assert.equal(incomplete.safeSpending.amount, null);
  const missing = assessPaymentRisk(data({ accounts: [{ ...account, availableBalance: null }] }), payment);
  assert.equal(missing.riskLevel, 'insufficient_data');
  assert.equal(missing.availableBalance, null);
  assert.ok(missing.missingData.includes('availableBalance'));
  assert.ok(missing.recommendations.some(item => item.type === 'refresh-balances'));
  const noLedger = assessPaymentRisk(data({ accounts: [{ ...account, balance: null }] }), payment);
  assert.equal(noLedger.riskLevel, 'insufficient_data');
  assert.equal(noLedger.paymentForecast, null);
  const knownGap = assessPaymentRisk(data({
    accounts: [{ ...account, availableBalance: null }], obligations: [out('rent', '2024-06-04', 250000)],
  }), payment);
  assert.equal(knownGap.riskLevel, 'high');
});

test('uses only one selected account and rejects incompatible currency or invalid edits', () => {
  const snapshot = data({ accounts: [
    account, { ...account, id: 'foreign', currency: 'USD', balance: 9000000, availableBalance: 9000000 },
    { ...account, id: 'savings', balance: 9000000, availableBalance: 9000000 },
  ] });
  assert.equal(assessPaymentRisk(snapshot, { ...payment, amount: 490000 }).availableNow, false);
  assert.throws(() => assessPaymentRisk(snapshot, { ...payment, currency: 'USD' }), { code: 'CURRENCY_MISMATCH' });
  assert.throws(() => assessPaymentRisk(snapshot, { ...payment, date: '2024-05-30' }), { code: 'INVALID_DATE' });
  assert.throws(() => assessPaymentRisk(snapshot, payment, { horizon: 1, alternatives: [{ date: '2024-06-03' }] }), { code: 'OUTSIDE_HORIZON' });
  assert.throws(() => assessPaymentRisk(snapshot, { ...payment, amount: 0 }), { code: 'INVALID_AMOUNT' });
});

test('detects an aggravated deficit even when the horizon-wide maximum stays unchanged', () => {
  const snapshot = data({ obligations: [
    out('first-rent', '2024-06-02', 600000),
    { ...out('receipt', '2024-06-03', 200000), direction: 'in' },
    out('second-rent', '2024-06-04', 150000),
  ] });
  const result = assessPaymentRisk(snapshot, { ...payment, date: '2024-06-04', amount: 25000 });
  assert.equal(result.delta.maxDeficit, 0);
  assert.equal(result.cashGap.worsened, true);
  assert.equal(result.paymentForecast.finalBalance, -75000);
});
