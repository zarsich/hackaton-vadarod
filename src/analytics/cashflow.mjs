import { amount, compareText, day, daysBetween, fail, textId } from './shared.mjs';

// How many calendar days before a deficit window to scan for the outgoing
// operations that materially reduced the balance on the way into the gap.
const PRECEDING_LOOKBACK_DAYS = 7;

function readDaily(forecast) {
  if (!forecast || typeof forecast !== 'object' || !Array.isArray(forecast.daily)) {
    fail('INVALID_FORECAST', 'detectCashGaps expects a forecast object with a daily array.');
  }
  return forecast.daily.map((row, index) => {
    if (!row || typeof row !== 'object') {
      fail('INVALID_FORECAST', 'Forecast daily rows must be objects.', { index });
    }
    return {
      date: day(row.date),
      balance: amount(row.balance),
      operations: Array.isArray(row.operations) ? row.operations : [],
      index,
    };
  });
}

function collectContributors(rows, period) {
  const startDate = rows[period.startIndex].date;
  const endDate = rows[period.endIndex].date;
  const seen = new Map();
  for (const row of rows) {
    if (row.date > endDate || daysBetween(row.date, startDate) > PRECEDING_LOOKBACK_DAYS) continue;
    for (const operation of row.operations) {
      if (!operation || operation.direction !== 'out') continue;
      const rawAmount = amount(operation.amount, { positive: true });
      const operationDate = day(operation.date);
      const id = textId(operation.id);
      if (seen.has(id)) continue;
      const contributor = {
        id,
        date: operationDate,
        amount: rawAmount,
        kind: typeof operation.kind === 'string' ? operation.kind : 'unknown',
        accountId: operation.accountId,
      };
      if (Array.isArray(operation.sourceIds)) contributor.sourceIds = operation.sourceIds.slice();
      seen.set(id, contributor);
    }
  }

  return [...seen.values()]
    .sort((a, b) => b.amount - a.amount || compareText(a.date, b.date) || compareText(a.id, b.id)).slice(0, 5);
}

/**
 * Detect cash-gap periods from a forecast result.
 *
 * Balances come exclusively from `forecast.daily`; `forecast.initialBalance`
 * is the balance before the first row and is therefore not part of the
 * minimum (the first row already contains the analysis start day's events).
 */
export function detectCashGaps(forecast) {
  const rows = readDaily(forecast);
  if (rows.slice(1).some((row, index) => daysBetween(rows[index].date, row.date) !== 1)) {
    fail('INVALID_FORECAST', 'Expected a continuous daily balance series in chronological order.');
  }

  const result = {
    hasGap: false,
    firstNegativeDate: null,
    minimumBalance: null,
    minimumDate: null,
    maxDeficit: 0,
    totalDeficitDays: 0,
    longestDeficitDays: 0,
    recoveryDate: null,
    positiveRecoveryDate: null,
    periods: [],
  };
  if (!rows.length) return result;

  let minimumBalance = rows[0].balance;
  let minimumDate = rows[0].date;
  for (const row of rows) {
    if (row.balance < minimumBalance) {
      minimumBalance = row.balance;
      minimumDate = row.date;
    }
  }

  // Group consecutive rows with a negative end-of-day balance into periods.
  const rawPeriods = [];
  let current = null;
  for (const row of rows) {
    if (row.balance < 0) {
      if (!current) {
        current = {
          startIndex: row.index,
          endIndex: row.index,
          days: 0,
          minimumBalance: row.balance,
          minimumDate: row.date,
          recoveryDate: null,
        };
      }
      current.endIndex = row.index;
      current.days += 1;
      if (row.balance < current.minimumBalance) {
        current.minimumBalance = row.balance;
        current.minimumDate = row.date;
      }
    } else if (current) {
      current.recoveryDate = row.date;
      rawPeriods.push(current);
      current = null;
    }
  }
  if (current) {
    // Still negative on the final projected day: the gap is horizon-truncated.
    current.recoveryDate = null;
    rawPeriods.push(current);
  }

  const periods = rawPeriods.map((period, index) => ({
    startDate: rows[period.startIndex].date,
    endDate: rows[period.endIndex].date,
    days: period.days,
    minimumBalance: period.minimumBalance,
    minimumDate: period.minimumDate,
    recoveryDate: period.recoveryDate,
    positiveRecoveryDate: rows.slice(period.endIndex + 1, rawPeriods[index + 1]?.startIndex)
      .find(row => row.balance > 0)?.date ?? null,
    contributors: collectContributors(rows, period),
  }));

  const totalDeficitDays = periods.reduce((sum, period) => sum + period.days, 0);
  const longestDeficitDays = periods.reduce((max, period) => Math.max(max, period.days), 0);

  return {
    hasGap: periods.length > 0,
    firstNegativeDate: periods.length ? periods[0].startDate : null,
    minimumBalance,
    minimumDate,
    maxDeficit: minimumBalance < 0 ? -minimumBalance : 0,
    totalDeficitDays,
    longestDeficitDays,
    recoveryDate: periods.length ? periods[0].recoveryDate : null,
    positiveRecoveryDate: periods.length ? periods[0].positiveRecoveryDate : null,
    periods,
  };
}
