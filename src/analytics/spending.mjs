import { FinancialError, add, amount, day, fail, scope } from './shared.mjs';
import { detectCashGaps } from './cashflow.mjs';
import { forecastCashflow } from './forecast.mjs';

const emptyGaps = () => ({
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
});

function assemble({
  date, reserve, accountId, currency, status, amountValue, availableCap,
  minimumFromDate, minimumDate = null, forecast, cashGaps, facts, assumptions, calculations,
  sources, warnings, missingData,
}) {
  return {
    amount: amountValue,
    status,
    date,
    reserve,
    availableCap,
    minimumFromDate,
    minimumDate,
    accountId,
    currency,
    forecast,
    cashGaps,
    facts,
    assumptions,
    calculations,
    sources,
    warnings,
    missingData,
  };
}

/**
 * Calculate a defensible safe-to-spend amount for a single account.
 *
 * The projection is delegated to `forecastCashflow`; the safe amount is
 * `max(0, min(min(daily balance from the spend date) - reserve, availability cap))`.
 */
export function calculateSafeSpending(data, options = {}) {
  if (!data || typeof data !== 'object') fail('INVALID_INPUT', 'Expected normalized financial data.');
  if (!options || typeof options !== 'object') fail('INVALID_OPTIONS', 'Expected an options object.');

  const asOf = day(data.asOf);
  const { accountId, currency, date, horizon, endDate, variant, operations } = options;
  const reserve = amount(options.reserve === undefined ? 0 : options.reserve, { nonNegative: true });
  const allowIncomplete = options.allowIncomplete === true;

  const selected = scope(data, { accountId, currency });
  if (selected.accounts.length !== 1) {
    fail('ACCOUNT_REQUIRED', 'Safe spending requires a single account; select accountId when multiple accounts resolve.', {
      accountIds: selected.accountIds,
    });
  }
  const account = selected.accounts[0];
  const spendDate = date === undefined ? asOf : day(date);
  if (spendDate < asOf) fail('INVALID_DATE', 'The spending date cannot precede the analysis date.', { date: spendDate });

  const rawAvailable = account.availableBalance;
  const available = rawAvailable === undefined || rawAvailable === null ? null : amount(rawAvailable);

  const forecastOptions = { accountId: account.id, currency: account.currency };
  if (horizon !== undefined) forecastOptions.horizon = horizon;
  if (endDate !== undefined) forecastOptions.endDate = endDate;
  if (variant !== undefined) forecastOptions.variant = variant;
  if (operations !== undefined) forecastOptions.operations = operations;
  const base = { date: spendDate, reserve, accountId: account.id, currency: account.currency };

  let forecast;
  try {
    forecast = forecastCashflow(data, forecastOptions);
  } catch (error) {
    if (error instanceof FinancialError && error.code === 'MISSING_BALANCE') {
      return assemble({
        ...base,
        status: 'insufficient-data',
        amountValue: null,
        availableCap: null,
        minimumFromDate: null,
        forecast: null,
        cashGaps: emptyGaps(),
        facts: [
          { code: 'ANALYSIS_DATE', date: asOf },
          { code: 'SPEND_DATE', date: spendDate },
          { code: 'RESERVE', amount: reserve },
        ],
        assumptions: [],
        calculations: [{ code: 'SAFE_SPENDING', result: null, reason: 'MISSING_BALANCE' }],
        sources: [],
        warnings: [{ code: 'MISSING_BALANCE', message: 'A verified account balance is required to estimate safe spending.' }],
        missingData: ['balance'],
      });
    }
    throw error;
  }

  const cashGaps = detectCashGaps(forecast);
  if (spendDate > forecast.endDate) fail('OUTSIDE_HORIZON', 'The spending date follows the forecast horizon.', { date: spendDate });
  const quality = forecast.quality ?? {};
  const incompleteModel = quality.expensesModeled !== true && quality.obligationsComplete !== true;

  const daily = Array.isArray(forecast.daily) ? forecast.daily : [];
  const fromRows = daily.filter(row => row && typeof row.date === 'string' && row.date >= spendDate);

  let minRow = null;
  for (const row of fromRows) {
    if (minRow === null || row.balance < minRow.balance) minRow = row;
  }

  let cap = null;
  if (available !== null && Number.isSafeInteger(forecast.initialBalance)) {
    if (spendDate === asOf) {
      cap = Math.max(0, Math.min(available, forecast.initialBalance));
    } else {
      const dayRow = daily.find(row => row && row.date === spendDate);
      if (dayRow && Number.isSafeInteger(dayRow.balance)) {
        const unavailable = Math.max(0, add(forecast.initialBalance, -available));
        cap = Math.max(0, add(dayRow.balance, -unavailable));
      }
    }
  }

  const facts = [
    { code: 'ANALYSIS_DATE', date: asOf },
    { code: 'SPEND_DATE', date: spendDate },
    { code: 'INITIAL_BALANCE', balance: forecast.initialBalance },
  ];
  if (available !== null) facts.push({ code: 'AVAILABLE_BALANCE', available });
  if (minRow) facts.push({ code: 'MINIMUM_FROM_DATE', balance: minRow.balance, date: minRow.date });
  facts.push({ code: 'RESERVE', amount: reserve });

  const warnings = Array.isArray(forecast.warnings) ? forecast.warnings.slice() : [];
  const missingData = Array.isArray(forecast.missingData) ? forecast.missingData.slice() : [];
  const sources = Array.isArray(forecast.sources) ? forecast.sources.slice() : [];
  const assumptions = [];

  if (available !== null && spendDate === asOf) {
    assumptions.push({
      code: 'TODAY_CAP',
      message: 'Cap is min(availableBalance, initialBalance) floored at zero for the analysis date.',
    });
  } else if (available !== null && spendDate > asOf) {
    assumptions.push({
      code: 'FUTURE_CAP',
      message: 'Cap is the projected balance on the spend date minus funds currently unavailable, max(0, initialBalance - availableBalance), floored at zero.',
    });
  }

  if (available === null) {
    assumptions.push({
      code: 'MISSING_AVAILABLE_BALANCE',
      message: 'A verified availableBalance is required before a spendable amount can be calculated.',
    });
    if (!missingData.includes('availableBalance')) missingData.push('availableBalance');
    warnings.push({ code: 'MISSING_AVAILABLE_BALANCE', message: 'No verified availableBalance was supplied for the selected account.' });
  }
  if (incompleteModel) {
    assumptions.push({
      code: 'INCOMPLETE_MODEL',
      message: 'Expenses are not modelled and obligations are incomplete; spending is withheld unless allowIncomplete is set.',
    });
  }

  const finalize = (status, amountValue) => assemble({
    ...base,
    status,
    amountValue,
    availableCap: cap,
    minimumFromDate: minRow?.balance ?? null,
    minimumDate: minRow?.date ?? null,
    forecast,
    cashGaps,
    facts,
    assumptions,
    calculations: [{
      code: 'SAFE_SPENDING',
      date: spendDate,
      minimumFromDate: minRow ? minRow.date : null,
      minimumFromDateBalance: minRow ? minRow.balance : null,
      reserve,
      availableCap: cap,
      result: amountValue,
    }],
    sources,
    warnings,
    missingData,
  });

  // An existing shortfall anywhere in the projection dominates every other signal.
  if (cashGaps.hasGap || forecast.initialBalance < 0) return finalize('already-deficit', 0);

  if (available === null) return finalize('insufficient-data', null);

  if (incompleteModel && !allowIncomplete) return finalize('insufficient-data', null);

  if (!minRow) {
    warnings.push({ code: 'NO_HORIZON_DAYS', message: 'The forecast has no daily rows on or after the spending date.' });
    return finalize('insufficient-data', null);
  }

  if (cap === null) return finalize('insufficient-data', null);

  const headroom = add(minRow.balance, -reserve);
  const bounded = Math.min(headroom, cap);
  const safe = bounded > 0 ? bounded : 0;
  return finalize('estimated', safe);
}
