import { add, amount, day, fail, record, scope } from './shared.mjs';
import { simulateFinancialDecision } from './simulation.mjs';
import { calculateSafeSpending } from './spending.mjs';
import { generateRecommendations } from './recommendations.mjs';

function assess(snapshot, account, payment, forecastOptions, reserve) {
  const { id: accountId, currency } = account;
  const paymentAmount = amount(payment.amount, { positive: true });
  const date = day(payment.date);
  const asOf = day(snapshot.asOf);
  const availableBalance = account.availableBalance ?? null;
  const availableNow = availableBalance === null ? null : availableBalance >= paymentAmount;
  const safeSpending = calculateSafeSpending(snapshot, { ...forecastOptions, date, reserve });
  const baselineForecast = safeSpending.forecast;
  const facts = [
    { code: 'PROPOSED_PAYMENT', accountId, date, amount: paymentAmount, currency },
    { code: 'CURRENT_AVAILABLE_BALANCE', date: asOf, amount: availableBalance, coversPayment: availableNow },
  ];
  const warnings = [...safeSpending.warnings];
  const missingData = new Set(safeSpending.missingData);
  const assumptions = [...safeSpending.assumptions];
  const recommendations = [];
  if (availableBalance === null) {
    missingData.add('availableBalance');
    if (!warnings.some(warning => warning.code === 'MISSING_AVAILABLE_BALANCE')) {
      warnings.push({ code: 'MISSING_AVAILABLE_BALANCE', message: 'A verified available balance was not supplied.' });
    }
  }
  if (availableBalance === null || !baselineForecast) {
    recommendations.push({
      type: 'refresh-balances', priority: 'high',
      reason: 'Obtain verified ledger and available balances for the selected account.',
    });
  }
  if (availableNow === false && date === asOf) {
    warnings.push({ code: 'INSUFFICIENT_AVAILABLE_NOW', message: 'The payment exceeds the current available balance.' });
    recommendations.push({
      type: 'check-available-funds', priority: 'high',
      reason: 'Check available funds on the selected account before proceeding.',
    });
  }

  let riskLevel = availableNow === false && date === asOf ? 'high' : 'insufficient_data';
  let paymentForecast = null;
  let cashGap = null;
  let delta = null;
  if (baselineForecast) {
    const operation = { id: 'payment-guard:proposal', accountId, currency, direction: 'out', date, amount: paymentAmount };
    const simulation = simulateFinancialDecision(snapshot, {
      forecastOptions, changes: [{ type: 'add', operation }],
    });
    paymentForecast = simulation.modified;
    delta = simulation.delta;
    const before = simulation.baselineGaps;
    const after = simulation.modifiedGaps;
    const newGap = after.hasGap && !before.hasGap;
    const worsened = before.hasGap && paymentForecast.daily.some(({ balance }, index) =>
      balance < Math.min(0, baselineForecast.daily[index].balance));
    cashGap = { before, after, newGap, worsened };
    facts.push({ code: 'FORECAST_CHANGE', ...delta });
    assumptions.push(...simulation.assumptions);
    recommendations.push(...generateRecommendations(simulation, { reserve }));
    if (after.hasGap) {
      warnings.push({
        code: newGap ? 'NEW_CASH_GAP' : worsened ? 'WORSENED_CASH_GAP' : 'EXISTING_CASH_GAP',
        message: 'The payment scenario has a projected cash deficit.',
        firstNegativeDate: after.firstNegativeDate, maxDeficit: after.maxDeficit,
      });
    }
    const belowReserve = paymentForecast.minimumBalance < reserve;
    const futureCapExceeded = date > asOf && safeSpending.availableCap !== null && paymentAmount > safeSpending.availableCap;
    if (futureCapExceeded) {
      warnings.push({
        code: 'PAYMENT_EXCEEDS_PROJECTED_AVAILABILITY',
        message: 'The payment exceeds modeled availability on the payment date.',
        date, availableCap: safeSpending.availableCap,
      });
    }
    riskLevel = riskLevel === 'high' || after.hasGap ? 'high'
      : safeSpending.status !== 'estimated' ? 'insufficient_data'
      : belowReserve || futureCapExceeded ? 'medium' : 'low';
  }

  return {
    riskLevel, paymentAmount, currency, accountId, date, availableBalance, availableNow,
    baselineForecast, paymentForecast, delta, cashGap, safeSpending,
    recommendations, facts, assumptions, warnings, missingData: [...missingData],
  };
}

/** Assess an additional proposed outgoing payment using a normalized financial snapshot. */
export function assessPaymentRisk(snapshot, payment, options = {}) {
  record(snapshot);
  const { accountId, currency } = record(payment, 'INVALID_PAYMENT');
  const { reserve: reserveValue = 0, horizon, endDate, alternatives = [] } = record(options, 'INVALID_OPTIONS');
  if (accountId === undefined || currency === undefined) {
    fail('INVALID_PAYMENT', 'Select a specific account and payment currency.');
  }
  const { accounts: [account] } = scope(snapshot, { accountId, currency });
  const reserve = amount(reserveValue, { nonNegative: true });
  if (!Array.isArray(alternatives) || alternatives.length > 8) {
    fail('INVALID_ALTERNATIVES', 'Supply at most eight alternative amounts and dates.');
  }
  const forecastOptions = { accountId, currency, horizon, endDate };
  const proposal = assess(snapshot, account, payment, forecastOptions, reserve);
  return {
    ...proposal,
    alternatives: alternatives.map(alternative => {
      const { amount: alternativeAmount = proposal.paymentAmount, date = proposal.date } =
        record(alternative, 'INVALID_ALTERNATIVES');
      const result = assess(snapshot, account, { amount: alternativeAmount, date }, forecastOptions, reserve);
      return {
        paymentAmount: result.paymentAmount, date: result.date, riskLevel: result.riskLevel,
        minimumBalance: result.paymentForecast?.minimumBalance ?? null,
        finalBalance: result.paymentForecast?.finalBalance ?? null,
        firstNegativeDate: result.cashGap?.after.firstNegativeDate ?? null,
        maxDeficit: result.cashGap?.after.maxDeficit ?? null,
        minimumBalanceDelta: result.paymentForecast && proposal.paymentForecast
          ? add(result.paymentForecast.minimumBalance, -proposal.paymentForecast.minimumBalance) : null,
        warnings: result.warnings,
      };
    }),
  };
}
