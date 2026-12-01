import assert from 'node:assert/strict';
import test from 'node:test';
import { asOf, bank, fixtures } from '../bank.mjs';
import { normalizeMockBankSnapshot } from '../src/analytics/mock-bank-adapter.mjs';
import { newState } from '../workspace.mjs';
import {
  calculateSafeSpending, detectCashGaps, detectRecurringTransactions, forecastCashflow,
  simulateFinancialDecision,
} from '../src/analytics/index.mjs';

const profile = { id: 42, accounts: ['demo-checking'] };

function document(id, date, { status = 17041, owner = profile.id, amount = '4500.00' } = {}) {
  return {
    id, docType: 'PAYDOCBY', clientId: owner, customerCreatorId: 123, status: { id: status },
    attributes: Object.entries({
      COMMON_COLUMNS_DOC_DATE: date,
      COMMON_COLUMNS_DATE_EXECUTION: date,
      COMMON_COLUMNS_AMOUNT: amount,
      COMMON_COLUMNS_CUSTOMER_CURRENCY_CODE: '933',
      COMMON_COLUMNS_CUSTOMER_ACCOUNT: profile.accounts[0],
      COMMON_COLUMNS_CONTRAGENT_ACCOUNT: 'demo-supplier',
      COMMON_COLUMNS_CONTRAGENT: 'Synthetic landlord',
      PAYMENT_PURPOSE: 'Rent',
    }).map(([enumName, value]) => ({ enumName, value })),
  };
}

test('bank snapshot → month-end forecast → what-if and spending limit', () => {
  const asOf = '2024-04-20';
  const options = { accountId: profile.accounts[0], horizon: 'month-end' };
  const march = document('mar', '28.03.2024');
  const data = normalizeMockBankSnapshot({
    asOf, profile,
    balances: [
      { clientId: profile.id, accountNumber: profile.accounts[0], currency: { alphaCode: 'BYN' },
        balance: '8000.00', availableBalance: '7000.00' },
      { clientId: 99, accountNumber: profile.accounts[0], currency: { alphaCode: 'BYN' }, balance: '9000.00' },
    ],
    documents: [
      document('jan', '28.01.2024'), document('feb', '28.02.2024'), march, structuredClone(march),
      document('other-client', '18.04.2024', { owner: 99 }),
      document('draft', '18.04.2024', { status: 0 }),
      document('accepted', '18.04.2024', { status: 1 }),
    ],
    historyFrom: '2024-01-01', historyTo: asOf, outgoingComplete: true,
  });
  assert.equal(data.transactions.length, 3);
  assert.equal(data.coverage.incomeComplete, false);
  const recurring = detectRecurringTransactions(data, options);
  assert.equal(recurring.length, 1);
  assert.equal(recurring[0].nextDate, '2024-04-28');

  const forecast = forecastCashflow(data, options);
  assert.equal(forecast.daily.length, 11);
  assert.equal(forecast.initialBalance, 800_000);
  assert.equal(forecast.expectedExpenses, 450_000);
  assert.equal(forecast.finalBalance, 350_000);
  assert.equal(detectCashGaps(forecast).hasGap, false);
  assert.ok(forecast.missingData.length > 0);

  const snapshot = structuredClone(data);
  const scenario = simulateFinancialDecision(data, {
    forecastOptions: options,
    changes: [{
      type: 'add',
      operation: { id: 'inventory', date: asOf, accountId: profile.accounts[0],
        direction: 'out', currency: 'BYN', amount: 350_000 },
    }],
  });
  assert.equal(scenario.modified.finalBalance, 0);
  assert.equal(scenario.delta.finalBalance, -350_000);
  assert.equal(scenario.modifiedGaps.hasGap, false);
  assert.deepEqual(data, snapshot);

  const spending = calculateSafeSpending(data, { ...options, reserve: 100_000 });
  assert.equal(spending.amount, 250_000);
});

test('local mock-bank responses produce an explainable forecast without additional bank calls', () => {
  const state = newState();
  const client = fixtures['2000000020'];
  const get = path => bank({ client, state }, 'GET', path);
  const profile = get('/api/v1/clients/2000000020');
  const balances = profile.accounts.map(accountId => get(`/api/v1/accounts/${accountId}/balance`));
  const data = normalizeMockBankSnapshot({
    asOf, profile, balances,
    documents: get('/api/v1/clients/2000000020/documents?docType=PAYDOCBY&statusId=17041').documents,
  });
  const selected = data.accounts.find(account => account.balance !== null);
  assert.ok(selected, 'The fixture profile has a confirmed bank balance.');
  assert.ok(data.transactions.length > 0, 'At least one executed transaction was verified.');
  const auditCount = state.audit.length;
  const before = structuredClone(state.documents);
  const result = forecastCashflow(data, { accountId: selected.id, horizon: 7 });
  assert.equal(result.daily.length, 8);
  assert.equal(result.finalBalance, result.initialBalance + result.expectedIncome - result.expectedExpenses);
  assert.equal(result.quality.incomeComplete, false);
  assert.ok(result.sources.length > 0);
  assert.equal(state.audit.length, auditCount);
  assert.deepEqual(state.documents, before);
});
