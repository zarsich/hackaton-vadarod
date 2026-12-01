import { detectRecurringTransactions } from './recurring.mjs';
import { add, compareText, day, fail, record, roundRatio, scope, shiftDay } from './shared.mjs';

const sourceId = row => row.sourceId ?? row.id;
const mostExpensive = (a, b) => b.amount - a.amount || compareText(a.executionDate, b.executionDate) || compareText(a.id, b.id);

function median(values) {
  const sorted = [...values].sort((a, b) => a - b);
  const n = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[n] : roundRatio(BigInt(sorted[n - 1]) + BigInt(sorted[n]), 2);
}

function summarize(rows, startDate, endDate, coverage) {
  return {
    startDate, endDate, count: rows.length, total: roundRatio(rows.reduce((sum, row) => sum + BigInt(row.amount), 0n), 1),
    complete: Boolean(coverage.expensesComplete && coverage.historyFrom <= startDate && coverage.historyTo >= endDate),
  };
}

function breakdown(rows, field) {
  const groups = new Map();
  for (const row of rows) {
    const value = row[field] ?? null;
    const normalized = value?.normalize('NFKC').toLowerCase().replace(/\s+/gu, ' ') ?? null;
    if (!groups.has(normalized)) groups.set(normalized, { [field]: value, amount: 0, count: 0, sourceIds: [] });
    const group = groups.get(normalized);
    group.amount = add(group.amount, row.amount);
    group.count++;
    group.sourceIds.push(sourceId(row));
  }
  return [...groups.values()].sort((a, b) => b.amount - a.amount || compareText(a[field] ?? '', b[field] ?? ''));
}

export function analyzeExpenses(data, options = {}) {
  const asOf = day(record(data).asOf);
  const { days = 30, endDate: through, ...filter } = record(options, 'INVALID_OPTIONS');
  if (!Number.isInteger(days) || days < 1 || days > 366) fail('INVALID_PERIOD', 'Expense window must be a whole number from 1 to 366.');
  const endDate = through === undefined ? shiftDay(asOf, -1) : day(through);
  if (endDate > asOf) fail('INVALID_PERIOD', 'Expense window cannot end after the analysis date.');
  const { currency, accountIds } = scope(data, filter);
  const selected = new Set(accountIds);
  const startDate = shiftDay(endDate, 1 - days);
  const previousEnd = shiftDay(startDate, -1);
  const previousStart = shiftDay(startDate, -days);
  const history = data.transactions.filter(row => selected.has(row.accountId) && row.executionDate <= endDate);
  const expenses = history.filter(row => row.direction === 'out' && row.executionDate >= previousStart);
  const currentRows = expenses.filter(row => row.executionDate >= startDate);
  const previousRows = expenses.filter(row => row.executionDate <= previousEnd);
  const current = summarize(currentRows, startDate, endDate, data.coverage);
  const previous = summarize(previousRows, previousStart, previousEnd, data.coverage);
  const comparable = current.complete && previous.complete;
  const recognized = new Set(detectRecurringTransactions({ ...data, asOf: endDate, transactions: history }, { currency })
    .filter(series => series.direction === 'out' && series.confidence !== 'weak').flatMap(series => series.transactionIds));
  const regularAmount = currentRows.reduce((sum, row) => recognized.has(row.id) ? add(sum, row.amount) : sum, 0);
  const recurring = {
    amount: regularAmount, otherAmount: add(current.total, -regularAmount),
    shareBps: current.total === 0 ? null : roundRatio(BigInt(regularAmount) * 10_000n, current.total),
  };
  const ranked = [...currentRows].sort(mostExpensive);
  const largest = ranked.slice(0, 5).map(row => ({
    id: row.id, amount: row.amount, executionDate: row.executionDate,
    counterparty: row.counterparty ?? null, sourceId: sourceId(row),
  }));
  const outliers = [];
  let thresholdEvidence;
  if (comparable && previousRows.length >= 5) {
    const center = median(previousRows.map(row => row.amount));
    const mad = median(previousRows.map(row => Math.abs(row.amount - center)));
    const twiceMedian = BigInt(center) * 2n;
    const medianPlusDeviation = BigInt(center) + BigInt(mad) * 3n;
    const threshold = twiceMedian > medianPlusDeviation ? twiceMedian : medianPlusDeviation;
    thresholdEvidence = { code: 'OUTLIER_THRESHOLD', median: center, mad, threshold: threshold.toString(),
      sourceIds: previousRows.map(sourceId) };
    for (const row of ranked) {
      if (recognized.has(row.id) || BigInt(row.amount) <= threshold) continue;
      outliers.push({ id: row.id, amount: row.amount, executionDate: row.executionDate,
        threshold: roundRatio(threshold, 1), sourceId: sourceId(row) });
    }
  }
  const delta = comparable ? add(current.total, -previous.total) : null;
  return {
    currency, accountIds, current, previous, delta,
    byCounterparty: breakdown(currentRows, 'counterparty'), byCategory: breakdown(currentRows, 'category'),
    largest, outliers, recurring,
    facts: [{ code: 'OBSERVED_EXPENSES', current, previous }],
    assumptions: [
      { code: 'EQUAL_CALENDAR_WINDOWS', days, dateField: 'executionDate' },
      { code: 'EXPLICIT_CATEGORIES', message: 'Unknown categories are represented by null.' },
      { code: 'RELIABLE_RECURRING_ONLY', message: 'Outliers exclude recognized regular expenses.' },
    ],
    calculations: [
      { code: 'PERIOD_DELTA', current: current.total, previous: previous.total, result: delta },
      { code: 'RECURRING_SHARE', amount: regularAmount, total: current.total, shareBps: recurring.shareBps },
      ...(thresholdEvidence ? [thresholdEvidence] : []),
    ],
    sources: [...new Set(expenses.map(sourceId))].sort(compareText).map(id => ({ type: 'document', id })),
    warnings: comparable ? [...data.warnings] : [
      ...data.warnings, { code: 'INCOMPLETE_COMPARISON', message: 'Totals include observed expenses. Both windows require complete coverage to compute change or identify outliers.' },
    ],
    missingData: [...new Set([...data.missingData, ...(!comparable ? ['completeExpenseComparisonWindows'] : [])])],
  };
}
