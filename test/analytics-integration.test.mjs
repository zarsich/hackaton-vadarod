import assert from 'node:assert/strict';
import test from 'node:test';
import { attributes, bankFor, BankError, DOC, loadFixtures, STATUS } from '../src/mock-bank.mjs';
import { normalizeMockBankSnapshot } from '../src/analytics/mock-bank-adapter.mjs';
import { newSession } from '../src/session.mjs';
import {
  calculateSafeSpending, detectCashGaps, detectRecurringTransactions, forecastCashflow,
  simulateFinancialDecision,
} from '../src/analytics/index.mjs';

const profile = { id: 42, accounts: ['demo-checking'] };

function document(id, date, { status = STATUS.executed, owner = profile.id, amount = '4500.00' } = {}) {
  return {
    id, docType: 'PAYDOCBY', clientId: owner, customerCreatorId: 123, status: { id: status },
    attributes: attributes({
      [DOC.day]: date,
      [DOC.execution]: date,
      [DOC.amount]: amount,
      [DOC.currency]: '933',
      [DOC.payer]: profile.accounts[0],
      [DOC.account]: 'demo-supplier',
      [DOC.recipient]: 'Synthetic landlord',
      [DOC.purpose]: 'Rent',
    }),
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
      document('draft', '18.04.2024', { status: STATUS.draft }),
      document('accepted', '18.04.2024', { status: STATUS.accepted }),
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
  const dataset = loadFixtures();
  const state = newSession(dataset);
  const bank = bankFor(dataset, state, () => Date.parse(dataset.today));
  const profile = bank.profile();
  const balances = [];
  for (const accountId of profile.accounts) {
    try {
      balances.push(bank.balance(accountId));
    } catch (error) {
      if (!(error instanceof BankError) || ![403, 404, 409].includes(error.status)) throw error;
    }
  }
  const data = normalizeMockBankSnapshot({
    asOf: dataset.today, profile, balances,
    documents: bank.documents({ docType: 'PAYDOCBY', statusId: STATUS.executed }),
  });
  const selected = data.accounts.find(account => account.balance !== null);
  assert.ok(selected, 'The fixture profile has a confirmed bank balance.');
  assert.ok(data.transactions.length > 0, 'At least one executed transaction was verified.');
  const auditCount = state.audit.length;
  const before = structuredClone(state.bank);
  const result = forecastCashflow(data, { accountId: selected.id, horizon: 7 });
  assert.equal(result.daily.length, 8);
  assert.equal(result.finalBalance, result.initialBalance + result.expectedIncome - result.expectedExpenses);
  assert.equal(result.quality.incomeComplete, false);
  assert.ok(result.sources.length > 0);
  assert.equal(state.audit.length, auditCount);
  assert.deepEqual(state.bank, before);
});
