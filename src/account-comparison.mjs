import { calculateSafeSpending } from './analytics/spending.mjs';
import { detectCashGaps } from './analytics/cashflow.mjs';
import { forecastCashflow } from './analytics/forecast.mjs';
import { add, FinancialError } from './analytics/shared.mjs';

const unknown = {
  afterPurchase: null, purchaseDayClosingBalance: null, finalBalance: null, minimumBalance: null, deficitDate: null,
  deficitAmount: null, hasGap: null, adequacy: 'unknown', maximumSpend: null,
};

function compareAccount(data, account, { amountMinor, date, endDate, query, reserve, allowIncomplete }) {
  const { id: accountId, currency, balance, availableBalance = null } = account;
  const options = { accountId, currency, endDate };
  const summary = { accountId, currency, balance, availableBalance, ...unknown };
  try {
    const operation = { id: 'chat-purchase', accountId, currency, date, direction: 'out', amount: amountMinor };
    const projection = forecastCashflow(data, options);
    const modifiedOptions = amountMinor ? { ...options, operations: [operation] } : options;
    const forecast = amountMinor ? forecastCashflow(data, modifiedOptions) : projection;
    const gaps = detectCashGaps(forecast);
    const purchaseDay = forecast.daily.find(point => point.date === date);
    const purchaseDayIndex = projection.daily.findIndex(point => point.date === date);
    const previousDay = purchaseDayIndex > 0 ? projection.daily[purchaseDayIndex - 1] : null;
    const beforePurchase = date === data.asOf ? balance : previousDay?.balance;
    const usableAtStart = availableBalance == null || beforePurchase == null ? null
      : Math.min(availableBalance, add(beforePurchase, -Math.max(0, add(balance, -availableBalance))));
    const hasGap = gaps.hasGap || forecast.minimumBalance < 0;
    const adequacy = usableAtStart == null ? 'unknown' : amountMinor > usableAtStart ? 'insufficient'
      : hasGap ? 'cash-gap' : 'sufficient';
    const limit = query === 'maximum'
      ? calculateSafeSpending(data, { ...modifiedOptions, date, reserve, allowIncomplete })
      : null;
    return {
      ...summary, afterPurchase: beforePurchase == null ? null : add(beforePurchase, -amountMinor),
      purchaseDayClosingBalance: purchaseDay?.balance ?? null,
      finalBalance: forecast.finalBalance, minimumBalance: forecast.minimumBalance,
      baselineFinalBalance: projection.finalBalance, usableAtStart,
      deficitDate: gaps.firstNegativeDate ?? (hasGap ? data.asOf : null),
      deficitAmount: hasGap ? Math.max(gaps.maxDeficit ?? 0, -forecast.minimumBalance) : 0,
      hasGap, adequacy, maximumSpend: limit?.amount ?? null,
      baselineCashflows: projection.operations.length,
      ...(projection.operations.length>0&&{daily:forecast.daily.map(({date,balance})=>({date,balance}))}),
      ...(limit && {limit:{status:limit.status,minimum:limit.minimumFromDate,date:limit.minimumDate,availableCap:limit.availableCap}}),
      missingData: [...new Set([...forecast.missingData, ...(availableBalance == null ? ['availableBalance'] : [])])],
      warnings: forecast.warnings,
      facts: forecast.facts,
      assumptions: forecast.assumptions,
      sources: forecast.sources,
    };
  } catch (error) {
    if (!(error instanceof FinancialError) || !['MISSING_BALANCE', 'AMOUNT_OVERFLOW'].includes(error.code)) throw error;
    return { ...summary, missingData: ['forecast'], warnings: [{ code: error.code }], facts: [], assumptions: [], sources: [] };
  }
}

export function compareAccounts({
  data, accountIds, currency, amountMinor = 0, date, endDate, strategy, query, failedAccounts = [],
  reserve = 0, allowIncomplete = true,
}) {
  const ids = new Set(accountIds ?? data.accounts.map(account => account.id));
  const accountComparisons = data.accounts.filter(account => ids.has(account.id) && account.currency === currency)
    .map(account => compareAccount(data, account, { amountMinor, date, endDate, query, reserve, allowIncomplete }));
  const unavailable = [...new Set(failedAccounts)].filter(id => ids.has(id));
  const viable = accountComparisons.filter(row => row.adequacy === 'sufficient');
  viable.sort((a, b) => (strategy === 'highest' ? b.availableBalance - a.availableBalance : 0) ||
    b.minimumBalance - a.minimumBalance || b.finalBalance - a.finalBalance ||
    a.missingData.length - b.missingData.length || a.accountId.localeCompare(b.accountId, 'en'));
  const candidate = viable[0];
  const missingData = [...new Set([
    ...data.missingData, ...accountComparisons.flatMap(row => row.missingData),
    ...(unavailable.length ? ['accountBalances'] : []),
    ...(!accountComparisons.length ? ['matchingCurrencyAccounts'] : []),
  ])];
  return {
    requestedAmount: amountMinor, currency, requestedDate: date, endDate, accountComparisons,
    ...(query === 'maximum' && {reserve}),
    unavailableAccounts: unavailable,
    recommendedAccount: candidate?.accountId ?? null,
    recommendationReasons: candidate ? [
      { code: 'VERIFIED_AVAILABLE_BALANCE', amount: candidate.availableBalance },
      { code: 'NO_PROJECTED_CASH_GAP', minimumBalance: candidate.minimumBalance },
      { code: strategy === 'highest' ? 'PREFERRED_HIGH_AVAILABLE_BALANCE' : 'BEST_PROJECTED_RESERVE' },
    ] : [],
    riskLevel: candidate ? (missingData.length ? 'conditional' : 'low')
      : accountComparisons.some(row => row.adequacy === 'unknown') || unavailable.length || !accountComparisons.length
        ? 'insufficient_data' : 'high',
    facts: accountComparisons.map(row => ({ accountId: row.accountId, facts: row.facts })),
    assumptions: accountComparisons.map(row => ({ accountId: row.accountId, assumptions: row.assumptions })),
    missingData,
    warnings: [...data.warnings, ...accountComparisons.flatMap(row => row.warnings),
      ...unavailable.map(accountId => ({ code: 'ACCOUNT_BALANCE_UNAVAILABLE', accountId }))],
    sources: accountComparisons.map(row => ({ accountId: row.accountId, sources: row.sources })),
  };
}
