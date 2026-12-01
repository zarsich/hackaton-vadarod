import test from 'node:test';
import assert from 'node:assert/strict';

import {
  detectRecurringTransactions,
  forecastCashflow,
  detectCashGaps,
  simulateFinancialDecision,
} from '../src/analytics/index.mjs';

const CLIENT_ID = 'edge-client';
const ACCOUNT_ID = 'edge-account';
const CURRENCY = 'USD';
const RENT_AMOUNT = 12000;

function monthlyRentData({ balance = 50000, obligations = [] } = {}) {
  const historyDates = [
    '2025-10-10',
    '2025-11-10',
    '2025-12-10',
    '2026-01-10',
    '2026-02-10',
    '2026-03-10',
  ];

  return {
    asOf: '2026-03-20',
    clientId: CLIENT_ID,
    accounts: [
      {
        id: ACCOUNT_ID,
        clientId: CLIENT_ID,
        currency: CURRENCY,
        balance,
        availableBalance: balance,
        source: 'synthetic',
      },
    ],
    transactions: historyDates.map((date, index) => ({
      id: `rent-history-${index + 1}`,
      clientId: CLIENT_ID,
      accountId: ACCOUNT_ID,
      currency: CURRENCY,
      direction: 'out',
      amount: RENT_AMOUNT,
      date,
      executionDate: date,
      status: 'executed',
      counterparty: 'Rent',
      purpose: 'Rent payment',
      category: 'housing',
    })),
    obligations,
    coverage: {
      historyFrom: '2025-10-01',
      historyTo: '2026-03-20',
      expensesComplete: true,
      incomeComplete: true,
      obligationsComplete: true,
    },
    warnings: [],
    missingData: [],
  };
}

function forecastDay(forecast, date) {
  const row = forecast.daily.find((entry) => entry.date === date);
  assert.ok(row, `expected a forecast day row for ${date}`);
  return row;
}

function sortedSourceIds(operation) {
  return [...(operation.sourceIds ?? [])].sort();
}

test('recurrence due just outside the horizon is not pulled inside or counted early', () => {
  const outsideObligation = {
    id: 'rent-apr-known',
    clientId: CLIENT_ID,
    accountId: ACCOUNT_ID,
    currency: CURRENCY,
    direction: 'out',
    amount: RENT_AMOUNT,
    date: '2026-04-10',
    status: 'scheduled',
    counterparty: 'Rent',
    purpose: 'Rent payment',
    category: 'housing',
  };
  const data = monthlyRentData({ obligations: [outsideObligation] });

  const recurrences = detectRecurringTransactions(data);
  assert.equal(recurrences.length, 1);
  const [rent] = recurrences;
  assert.equal(rent.accountId, ACCOUNT_ID);
  assert.equal(rent.currency, CURRENCY);
  assert.equal(rent.direction, 'out');
  assert.equal(rent.amount, RENT_AMOUNT);
  assert.equal(rent.nextDate, '2026-04-10');
  assert.equal(rent.periodicity, 'monthly');
  assert.notEqual(rent.confidence, 'weak');
  assert.ok(rent.observationCount >= 3);

  const beforeDue = forecastCashflow(data, { endDate: '2026-04-09' });
  assert.equal(beforeDue.endDate, '2026-04-09');
  assert.equal(beforeDue.daily.length, 21);
  assert.equal(beforeDue.daily[0].date, '2026-03-20');
  assert.equal(beforeDue.daily.at(-1).date, '2026-04-09');

  assert.equal(
    beforeDue.operations.filter((operation) => operation.kind === 'recurring').length,
    0,
    'a recurrence whose next due date is one day past the horizon must not be forecast',
  );
  assert.equal(
    beforeDue.operations.filter((operation) => operation.date === '2026-04-10').length,
    0,
    'a known commitment outside the horizon must not be silently included',
  );
  for (const operation of beforeDue.operations) {
    assert.ok(operation.date <= beforeDue.endDate);
  }

  const atDue = forecastCashflow(data, { endDate: '2026-04-10' });
  const dueOperations = atDue.operations.filter(
    (operation) =>
      operation.date === '2026-04-10' &&
      operation.direction === 'out' &&
      operation.amount === RENT_AMOUNT &&
      operation.accountId === ACCOUNT_ID,
  );
  assert.equal(dueOperations.length, 1, 'known and matching recurring flows count once');
  assert.equal(dueOperations[0].kind, 'known');
});

test('multiple deficits include a zero-balance recovery and a later recovery', () => {
  const data = {
    asOf: '2026-01-01',
    clientId: CLIENT_ID,
    accounts: [
      {
        id: ACCOUNT_ID,
        clientId: CLIENT_ID,
        currency: CURRENCY,
        balance: 100,
        availableBalance: 100,
        source: 'synthetic',
      },
    ],
    transactions: [],
    obligations: [],
    coverage: {
      expensesComplete: true,
      incomeComplete: true,
      obligationsComplete: true,
    },
    warnings: [],
    missingData: [],
  };

  const forecast = forecastCashflow(data, {
    endDate: '2026-01-10',
    operations: [
      {
        id: 'hyp-edge-expense-a',
        accountId: ACCOUNT_ID,
        currency: CURRENCY,
        direction: 'out',
        amount: 150,
        date: '2026-01-02',
        counterparty: 'Utility',
        purpose: 'Utility bill',
      },
      {
        id: 'hyp-edge-income-a',
        accountId: ACCOUNT_ID,
        currency: CURRENCY,
        direction: 'in',
        amount: 50,
        date: '2026-01-03',
        counterparty: 'Employer',
        purpose: 'Wages',
      },
      {
        id: 'hyp-edge-expense-b',
        accountId: ACCOUNT_ID,
        currency: CURRENCY,
        direction: 'out',
        amount: 100,
        date: '2026-01-05',
        counterparty: 'Supplier',
        purpose: 'Materials',
      },
      {
        id: 'hyp-edge-income-b',
        accountId: ACCOUNT_ID,
        currency: CURRENCY,
        direction: 'in',
        amount: 300,
        date: '2026-01-07',
        counterparty: 'Client',
        purpose: 'Invoice settlement',
      },
    ],
  });

  assert.equal(forecast.initialBalance, 100);
  assert.deepEqual(
    forecast.daily.map((entry) => [entry.date, entry.balance]),
    [
      ['2026-01-01', 100],
      ['2026-01-02', -50],
      ['2026-01-03', 0],
      ['2026-01-04', 0],
      ['2026-01-05', -100],
      ['2026-01-06', -100],
      ['2026-01-07', 200],
      ['2026-01-08', 200],
      ['2026-01-09', 200],
      ['2026-01-10', 200],
    ],
  );
  assert.equal(forecastDay(forecast, '2026-01-03').balance, 0);
  assert.equal(forecastDay(forecast, '2026-01-07').balance, 200);

  const gaps = detectCashGaps(forecast);
  assert.equal(gaps.hasGap, true);
  assert.equal(gaps.firstNegativeDate, '2026-01-02');
  assert.equal(gaps.maxDeficit, 100);
  assert.equal(gaps.totalDeficitDays, 3);
  assert.equal(gaps.longestDeficitDays, 2);
  assert.equal(gaps.minimumBalance, -100);
  assert.ok(['2026-01-05', '2026-01-06'].includes(gaps.minimumDate));

  assert.equal(gaps.periods.length, 2);
  const [firstGap, secondGap] = gaps.periods;

  assert.equal(firstGap.startDate, '2026-01-02');
  assert.equal(firstGap.endDate, '2026-01-02');
  assert.equal(firstGap.days, 1);
  assert.equal(firstGap.minimumBalance, -50);
  assert.equal(firstGap.minimumDate, '2026-01-02');
  assert.equal(firstGap.recoveryDate, '2026-01-03');
  assert.equal(firstGap.positiveRecoveryDate, null);

  assert.equal(secondGap.startDate, '2026-01-05');
  assert.equal(secondGap.endDate, '2026-01-06');
  assert.equal(secondGap.days, 2);
  assert.equal(secondGap.minimumBalance, -100);
  assert.ok(['2026-01-05', '2026-01-06'].includes(secondGap.minimumDate));
  assert.equal(secondGap.recoveryDate, '2026-01-07');
  assert.equal(secondGap.positiveRecoveryDate, '2026-01-07');

  const contributors = gaps.periods.flatMap((period) => period.contributors);
  assert.ok(
    contributors.some(
      (entry) =>
        entry.id === 'hyp-edge-expense-a' && entry.amount === 150 && entry.kind === 'hypothetical',
    ),
    'the first negative day should be attributed to the matching outgoing operation',
  );
  assert.ok(
    contributors.some(
      (entry) => entry.id === 'hyp-edge-expense-b' && entry.amount === 100,
    ),
    'the later deficit should be attributed to its matching outgoing operation',
  );
  assert.equal(forecast.finalBalance, 200);
});

test('moving a recurring forecast operation retains provenance and drops the old date', () => {
  const data = monthlyRentData({ balance: 50000 });
  const baselineForecast = forecastCashflow(data, { endDate: '2026-04-30' });

  const baselineRecurring = baselineForecast.operations.filter(
    (operation) => operation.kind === 'recurring',
  );
  assert.equal(baselineRecurring.length, 1);
  const original = baselineRecurring[0];
  assert.equal(original.date, '2026-04-10');
  assert.equal(original.direction, 'out');
  assert.equal(original.amount, RENT_AMOUNT);
  assert.equal(original.accountId, ACCOUNT_ID);
  assert.ok(Array.isArray(original.sourceIds));
  assert.ok(original.sourceIds.length > 0);
  const provenance = sortedSourceIds(original);

  const simulation = simulateFinancialDecision(data, {
    forecastOptions: { endDate: '2026-04-30' },
    changes: [{ type: 'move', id: original.id, date: '2026-04-20' }],
  });

  assert.equal(simulation.operations.length, 1);
  assert.equal(simulation.operations[0].type, 'move');

  const baseline = simulation.baseline;
  const modified = simulation.modified;

  const beforeMove = baseline.operations.filter((operation) => operation.kind === 'recurring');
  assert.equal(beforeMove.length, 1);
  assert.equal(beforeMove[0].date, '2026-04-10');

  const afterMove = modified.operations.filter((operation) => operation.id === original.id);
  assert.equal(afterMove.length, 1);
  assert.equal(afterMove[0].kind, 'hypothetical');
  assert.equal(afterMove[0].originalKind, 'recurring');
  assert.equal(afterMove[0].date, '2026-04-20');
  assert.equal(afterMove[0].direction, 'out');
  assert.equal(afterMove[0].amount, RENT_AMOUNT);
  assert.deepEqual(sortedSourceIds(afterMove[0]), provenance);

  assert.equal(
    modified.operations.filter(
      (operation) =>
        operation.date === '2026-04-10' &&
        operation.kind === 'recurring' &&
        operation.direction === 'out' &&
        operation.amount === RENT_AMOUNT,
    ).length,
    0,
    'the old recurring date must not remain in the modified projection',
  );
  assert.equal(
    modified.operations.filter(
      (operation) =>
        operation.direction === 'out' &&
        operation.amount === RENT_AMOUNT &&
        operation.accountId === ACCOUNT_ID,
    ).length,
    1,
    'moving the operation must not count it on both dates',
  );

  const baselineOldDay = forecastDay(baseline, '2026-04-10');
  const modifiedOldDay = forecastDay(modified, '2026-04-10');
  const modifiedNewDay = forecastDay(modified, '2026-04-20');

  assert.ok(
    baselineOldDay.operations.some(
      (operation) => operation.kind === 'recurring' && operation.amount === RENT_AMOUNT,
    ),
    'baseline should contain the recurring operation on its original date',
  );
  assert.equal(
    modifiedOldDay.operations.filter(
      (operation) => operation.kind === 'recurring' && operation.amount === RENT_AMOUNT,
    ).length,
    0,
    'the old date must not keep a recurring charge after the move',
  );
  assert.ok(
    modifiedNewDay.operations.some(
      (operation) =>
        operation.id === original.id && operation.originalKind === 'recurring' &&
        operation.direction === 'out' &&
        operation.amount === RENT_AMOUNT,
    ),
    'the moved recurring operation should appear on the new date',
  );

  assert.equal(modified.expectedExpenses, baseline.expectedExpenses);
  assert.equal(modified.expectedIncome, baseline.expectedIncome);
  assert.equal(modified.finalBalance, baseline.finalBalance);
  assert.equal(simulation.delta.finalBalance, 0);
});
