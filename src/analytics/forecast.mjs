import { applyForecastChanges } from './adjustments.mjs';
import { detectRecurringTransactions, nextOccurrence, recurrenceMatch } from './recurring.mjs';
import { add, compareText, day, daysBetween, fail, key, monthEnd, ratio, record, roundRatio, scope, shiftDay } from './shared.mjs';

const FACTORS = { base: [1, 1], optimistic: [4, 5], pessimistic: [5, 4] };
const MAX_HORIZON = 366;
const HISTORY_LIMIT = 30;
export const MIN_HISTORY = 14;
const MATCH_DAYS = 3;
const orderOperations = (a, b) => compareText(a.date, b.date) || compareText(a.id, b.id);

function forecastEnd(asOf, { horizon, endDate }) {
  if (endDate !== undefined && horizon !== undefined) fail('INVALID_HORIZON', 'Supply either horizon or endDate.');
  if (endDate !== undefined) return day(endDate);
  if (horizon === 'month-end') return monthEnd(asOf);
  const count = horizon === undefined ? 30 : horizon;
  if (!Number.isInteger(count) || count < 0 || count > MAX_HORIZON) {
    fail('INVALID_HORIZON', 'Horizon must be a whole number from 0 to 366 or month-end.');
  }
  return shiftDay(asOf, count);
}

function recentHistory(data, accountIds, recurring, variant) {
  const { historyFrom, historyTo, expensesComplete } = data.coverage;
  const lastComplete = data.asOf === '0001-01-01' ? null : shiftDay(data.asOf, -1);
  if (!lastComplete || !expensesComplete || !historyFrom || !historyTo ||
      historyTo < lastComplete || historyFrom > lastComplete) return { days: 0, accounts: [] };
  const count = Math.min(HISTORY_LIMIT, daysBetween(historyFrom, lastComplete) + 1);
  if (count < MIN_HISTORY) return { days: count, accounts: [] };
  const start = shiftDay(lastComplete, 1 - count);
  const excluded = new Set(recurring.filter(series => series.direction === 'out').flatMap(series => series.transactionIds));
  const [factorN, factorD] = FACTORS[variant];
  return {
    days: count, start, end: lastComplete, factorN, factorD,
    accounts: accountIds.map(accountId => {
      const observed = data.transactions.filter(row => row.accountId === accountId && row.direction === 'out' &&
        row.executionDate >= start && row.executionDate <= lastComplete);
      const included = observed.filter(row => !excluded.has(row.id));
      const total = included.reduce((sum, row) => sum + BigInt(row.amount), 0n);
      return {
        accountId, total, sourceIds: included.map(row => row.sourceId ?? row.id),
        observations: included.map(row => ({
          sourceId: row.sourceId ?? row.id, date: row.executionDate, amount: row.amount,
        })),
        excludedIds: observed.filter(row => excluded.has(row.id)).map(row => row.sourceId ?? row.id),
      };
    }),
  };
}

function historyOperations(history, startDate, horizon, currency) {
  return history.accounts.flatMap(({ accountId, total, sourceIds }) => {
    const operations = [];
    let previous = 0;
    for (let offset = 1; offset <= horizon; offset++) {
      const cumulative = roundRatio(total * BigInt(offset) * BigInt(history.factorN), BigInt(history.days * history.factorD));
      const amount = cumulative - previous;
      previous = cumulative;
      if (!amount) continue;
      const date = shiftDay(startDate, offset);
      operations.push({
        id: key('historical', accountId, date), accountId, currency, direction: 'out',
        amount, date, kind: 'historical', sourceIds,
      });
    }
    return operations;
  });
}

function recurringOperations(series, obligations, endDate, variant, transactionSources) {
  const occurrences = [];
  const candidates = [];
  for (const pattern of series) {
    const tolerance = Math.max(1, ratio(pattern.amount, 1, 5));
    for (let date = pattern.nextDate; date && daysBetween(endDate, date) <= MATCH_DAYS; date = nextOccurrence(pattern, date)) {
      const occurrence = { pattern, date };
      occurrences.push(occurrence);
      for (const row of obligations) {
        const score = recurrenceMatch(pattern, row);
        if (!score) continue;
        const distance = Math.abs(daysBetween(date, row.date));
        const amountDifference = Math.abs(row.amount - pattern.amount);
        if (distance <= MATCH_DAYS && amountDifference <= tolerance) {
          candidates.push({ occurrence, row, score, distance, amountDifference });
        }
      }
    }
  }
  candidates.sort((a, b) => b.score - a.score || a.distance - b.distance ||
    a.amountDifference - b.amountDifference || compareText(a.row.id, b.row.id) ||
    compareText(a.occurrence.date, b.occurrence.date) || compareText(a.occurrence.pattern.id, b.occurrence.pattern.id));
  const usedObligations = new Set();
  const matchedOccurrences = new Map();
  for (const { occurrence, row, score } of candidates) {
    if (usedObligations.has(row.id) || matchedOccurrences.has(occurrence)) continue;
    usedObligations.add(row.id);
    matchedOccurrences.set(occurrence, { row, score });
  }
  const results = [];
  const matches = [];
  for (const occurrence of occurrences) {
    const { pattern, date } = occurrence;
    const match = matchedOccurrences.get(occurrence);
    if (match) {
      const { row, score } = match;
      if (date <= endDate || row.date <= endDate) {
        matches.push({
          code: 'KNOWN_REPLACES_RECURRENCE', seriesId: pattern.id, estimatedDate: date,
          obligationId: row.id, sourceId: row.sourceId ?? row.id, knownDate: row.date,
          labelMatch: score === 2 ? 'full' : 'partial',
        });
      }
      continue;
    }
    const delay = variant === 'pessimistic' && pattern.direction === 'in' ? 3 : 0;
    if (daysBetween(date, endDate) < delay) continue;
    results.push({
      id: key('recurring', pattern.id, date), accountId: pattern.accountId, currency: pattern.currency,
      direction: pattern.direction, amount: pattern.amount, date: shiftDay(date, delay), kind: 'recurring',
      sourceIds: pattern.transactionIds.map(id => transactionSources.get(id)),
      counterparty: pattern.counterparty, purpose: pattern.purpose,
    });
  }
  return { results, matches };
}

function rollBalances(operations, startDate, horizon, initialBalance) {
  const operationsByDay = new Map();
  for (const operation of operations) {
    if (!operationsByDay.has(operation.date)) operationsByDay.set(operation.date, []);
    operationsByDay.get(operation.date).push(operation);
  }
  const daily = [];
  let balance = initialBalance;
  let expectedIncome = 0;
  let expectedExpenses = 0;
  let minimum;
  for (let offset = 0; offset <= horizon; offset++) {
    const date = shiftDay(startDate, offset);
    const entries = operationsByDay.get(date) ?? [];
    let income = 0;
    let expenses = 0;
    for (const operation of entries) {
      if (operation.direction === 'in') income = add(income, operation.amount);
      else expenses = add(expenses, operation.amount);
    }
    balance = add(balance, income, -expenses);
    expectedIncome = add(expectedIncome, income);
    expectedExpenses = add(expectedExpenses, expenses);
    const row = { date, income, expenses, balance, operations: entries };
    daily.push(row);
    if (!minimum || row.balance < minimum.balance) minimum = row;
  }
  return { daily, expectedIncome, expectedExpenses, finalBalance: balance, minimumBalance: minimum.balance, minimumDate: minimum.date };
}

export function forecastCashflow(data, options = {}) {
  const startDate = day(record(data).asOf);
  record(options, 'INVALID_OPTIONS');
  const endDate = forecastEnd(startDate, options);
  const horizon = daysBetween(startDate, endDate);
  if (horizon < 0 || horizon > MAX_HORIZON) fail('INVALID_HORIZON', 'End date must be within 366 days after analysis.');
  const variant = options.variant === undefined ? 'base' : options.variant;
  if (typeof variant !== 'string' || !Object.hasOwn(FACTORS, variant)) {
    fail('INVALID_VARIANT', 'Expected base, optimistic or pessimistic.');
  }
  const { accountIds, currency, accounts } = scope(data, options);
  const accountSet = new Set(accountIds);
  if (accounts.some(account => account.balance == null)) {
    fail('MISSING_BALANCE', 'A selected account has no confirmed balance.', { accountIds: accounts.filter(account => account.balance == null).map(account => account.id) });
  }
  const initialBalance = roundRatio(accounts.reduce((sum, account) => sum + BigInt(account.balance), 0n), 1);
  const includeUnassigned=options.includeUnassigned===true&&options.accountId==null;
  const obligations=data.obligations.filter(row=>row.currency===currency&&
    (accountSet.has(row.accountId)||includeUnassigned&&row.accountId==null));
  const known = obligations.filter(row => row.date >= startDate && row.date <= endDate).map(row => ({
    id: row.id, accountId: row.accountId, currency, direction: row.direction, amount: row.amount,
    date: row.date, kind: 'known', sourceIds: [row.sourceId ?? row.id],
    counterparty: row.counterparty, purpose: row.purpose,
  }));
  const recurring = options.knownOnly ? [] : detectRecurringTransactions(data, { currency })
    .filter(series => series.confidence !== 'weak' && accountSet.has(series.accountId));
  const transactionsById = new Map(data.transactions.map(row => [row.id, row]));
  const transactionSources = new Map(data.transactions.map(row => [row.id, row.sourceId ?? row.id]));
  const { results: estimated, matches } = recurringOperations(recurring, obligations, endDate, variant, transactionSources);
  const history = options.knownOnly ? {days:0,accounts:[]} : recentHistory(data, accountIds, recurring, variant);
  const base = [...known, ...estimated, ...historyOperations(history, startDate, horizon, currency)];
  if (new Set(base.map(operation => operation.id)).size !== base.length) fail('DUPLICATE_OPERATION', 'Forecast operation IDs collide.');
  const extra = options.operations ?? [];
  const changes = options.changes ?? [];
  if (!Array.isArray(extra) || !Array.isArray(changes)) fail('INVALID_SCENARIO', 'Forecast operations and changes must be arrays.');
  const adjusted = applyForecastChanges(base, [
    ...extra.map(operation => ({ type: 'add', operation })), ...changes,
  ], { startDate, endDate, accountIds, currency, includeUnassigned });
  const operations = adjusted.operations.sort(orderOperations);
  const result = rollBalances(operations, startDate, horizon, initialBalance);

  const quality = {
    expensesModeled: history.accounts.length > 0, historyDays: history.days,
    incomeComplete: data.coverage.incomeComplete, obligationsComplete: data.coverage.obligationsComplete,
  };
  const warnings = [...data.warnings];
  const missingData = new Set(data.missingData);
  if (!options.knownOnly && !quality.expensesModeled) {
    missingData.add('recentCompleteExpenseHistory');
    warnings.push({ code: 'EXPENSE_BASELINE_UNAVAILABLE', message: 'A complete recent expense window of at least 14 days is unavailable. No general expense run rate was applied.' });
  }
  if (!quality.incomeComplete || !quality.obligationsComplete) {
    warnings.push({ code: 'FUTURE_INCOME_UNKNOWN', message: 'Unknown receipts are outside the projection. Income totals include only known obligations and explicitly modeled or inferred receipts.' });
  }
  if (matches.some(match => match.labelMatch === 'partial')) {
    warnings.push({ code: 'PARTIAL_RECURRENCE_MATCH', message: 'Some obligations replace recurring estimates using a shared counterparty or purpose, with no conflict in the available labels.' });
  }
  const facts = [
    { code: 'OPENING_BALANCE', amount: initialBalance, currency, accountIds, date: startDate },
    ...known.map(row => ({ code: 'KNOWN_OBLIGATION', operationId: row.id, amount: row.amount, direction: row.direction, date: row.date, currency, sourceIds: row.sourceIds })),
  ];
  const assumptions = [
    { code: 'DAILY_CLOSING_BALANCES', message: 'Each point is a daily closing balance. Intraday execution order is unavailable.' },
    { code: 'EXPECTED_RECURRING', message: 'Medium and high confidence patterns stand for estimated occurrences.', seriesIds: recurring.map(series => series.id) },
    { code: 'FUTURE_FLOW_COVERAGE', message: 'Projected inflows and outflows cover the enumerated model inputs.', incomeComplete: quality.incomeComplete, obligationsComplete: quality.obligationsComplete },
    ...(quality.expensesModeled ? [{ code: 'HISTORICAL_EXPENSE_RATE', numerator: history.factorN, denominator: history.factorD, days: history.days, start: history.start, end: history.end }] : []),
    ...(variant === 'pessimistic' ? [{ code: 'ESTIMATED_INCOME_DELAY', days: 3 }] : []),
    ...(changes.length || extra.length ? [{ code: 'HYPOTHETICAL_OPERATIONS', message: 'User-defined cash flows and timing changes are scenario inputs.' }] : []),
  ];
  const calculations = [
    { code: 'BALANCE_EQUATION', initialBalance, expectedIncome: result.expectedIncome, expectedExpenses: result.expectedExpenses, result: result.finalBalance },
    { code: 'MINIMUM_DAILY_BALANCE', amount: result.minimumBalance, date: result.minimumDate },
    ...history.accounts.map(row => ({
      code: 'NONRECURRING_EXPENSE_RATE', accountId: row.accountId, historicalAmount: row.total.toString(),
      historyDays: history.days, factor: [history.factorN, history.factorD], sourceIds: row.sourceIds,
      observations: row.observations, excludedRecurringSourceIds: row.excludedIds, rounding: 'cumulative-half-away-from-zero',
    })),
    ...recurring.map(series => ({
      code: 'RECURRING_ESTIMATE', seriesId: series.id, periodicity: series.periodicity, nextDate: series.nextDate,
      confidence: series.confidence, amount: series.amount, amountMad: series.amountMad,
      intervalMedian: series.intervalMedian, intervalMad: series.intervalMad,
      observations: series.transactionIds.map(id => {
        const row = transactionsById.get(id);
        return { sourceId: row.sourceId ?? row.id, date: row.executionDate, amount: row.amount };
      }),
    })),
    ...matches, ...adjusted.calculations,
  ];
  const sources = [
    ...accounts.map(row => ({ type: 'balance', id: row.id, source: row.source })),
    ...[...new Set([
      ...operations.flatMap(row => row.sourceIds ?? []), ...known.flatMap(row => row.sourceIds),
      ...matches.map(row => row.sourceId), ...adjusted.calculations.flatMap(row => row.sourceIds ?? []),
      ...history.accounts.flatMap(row => row.sourceIds),
      ...recurring.flatMap(series => series.transactionIds.map(id => transactionSources.get(id))),
    ])].sort(compareText).map(id => ({ type: 'document', id })),
  ];
  return {
    startDate, endDate, horizon, currency, accountIds, variant, initialBalance, ...result,
    operations, facts, assumptions, calculations, sources, warnings, missingData: [...missingData].sort(compareText), quality,
  };
}
