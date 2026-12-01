import { add, amount, fail } from './shared.mjs';
import { detectCashGaps } from './cashflow.mjs';

const isObject = value => value !== null && typeof value === 'object';

function isSimulationResult(result) {
  return isObject(result) && isObject(result.baseline) && isObject(result.modified) && isObject(result.delta);
}

function isForecastResult(result) {
  return isObject(result) && Array.isArray(result.daily) && typeof result.minimumBalance === 'number'
    && typeof result.currency === 'string';
}

function dataLimitations(quality, missingData) {
  const limitations = [];
  if (!quality.expensesModeled) limitations.push('Expense history is incomplete, so projected expenses are not fully modeled.');
  if (!quality.incomeComplete) limitations.push('Income history is incomplete, so projected income may be understated.');
  if (!quality.obligationsComplete) limitations.push('Scheduled obligations are incomplete, so some known outflows may be missing.');
  if (typeof quality.historyDays === 'number' && quality.historyDays < 14) {
    limitations.push(`Only ${quality.historyDays} days of history are covered, below the 14-day minimum for reliable estimation.`);
  }
  for (const item of missingData) limitations.push(`Missing data: ${item}.`);
  return limitations;
}

function gapRecommendation(gap, reserve, horizonDays, limitations) {
  return {
    type: 'cover-cash-gap',
    priority: 'high',
    reason: `Consider funding the account before ${gap.firstNegativeDate} or reducing discretionary expenses. The projected minimum is ${gap.minimumBalance} on ${gap.minimumDate}.`,
    metrics: {
      firstNegativeDate: gap.firstNegativeDate,
      minimumDate: gap.minimumDate,
      minimumBalance: gap.minimumBalance,
      maxDeficit: gap.maxDeficit,
      totalDeficitDays: gap.totalDeficitDays,
      horizonDays,
    },
    expectedEffect: add(gap.maxDeficit, reserve),
    limitations: [
      'Projected flows are estimates; actual dates and amounts may differ.',
      ...limitations,
    ],
    assumptions: [
      'Scheduled and recurring flows occur on the modeled dates and amounts.',
      'The estimated effect assumes funds arrive before the first shortfall and stay available.',
    ],
  };
}

function reserveRecommendation(gap, reserve, horizonDays, limitations) {
  const shortfall = reserve - gap.minimumBalance;
  return {
    type: 'build-reserve',
    priority: 'medium',
    reason: `Preserve the requested reserve of ${reserve}. The projected minimum on ${gap.minimumDate} is ${gap.minimumBalance}.`,
    metrics: {
      minimumDate: gap.minimumDate,
      minimumBalance: gap.minimumBalance,
      reserve,
      shortfall,
      horizonDays,
    },
    expectedEffect: shortfall,
    limitations: [
      'The reserve target is an input, not a computed requirement.',
      ...limitations,
    ],
    assumptions: ['Projected flows occur as modeled.'],
  };
}

function dataRecommendation(quality, missingData, limitations) {
  const priority = !quality.expensesModeled || !quality.obligationsComplete ? 'medium' : 'low';
  return {
    type: 'improve-data',
    priority,
    reason: `The projection has data limitations: ${limitations.length ? limitations.join(' ') : 'coverage flags indicate incomplete history.'}`,
    metrics: {
      expensesModeled: quality.expensesModeled,
      incomeComplete: quality.incomeComplete,
      obligationsComplete: quality.obligationsComplete,
      historyDays: typeof quality.historyDays === 'number' ? quality.historyDays : null,
      missingData,
    },
    expectedEffect: null,
    limitations,
    assumptions: [],
  };
}

function scenarioRecommendation(result, baselineGap, modifiedGap) {
  const delta = result.delta;
  const balanceDrop = Math.min(0, typeof delta.minimumBalance === 'number' ? delta.minimumBalance : 0);
  const deficitIncrease = Math.max(0, typeof delta.maxDeficit === 'number' ? delta.maxDeficit : 0);
  const newGap = modifiedGap.hasGap && !baselineGap.hasGap;
  const newRisks = Array.isArray(result.newRisks) ? result.newRisks : [];
  const improvement = -balanceDrop;
  if (balanceDrop < 0 || deficitIncrease > 0 || newGap || newRisks.length > 0) {
    return {
      type: 'review-scenario',
      priority: newGap || deficitIncrease > 0 ? 'high' : 'medium',
      reason: `Consider reducing the proposed expense or comparing a different date. The projected minimum changes from ${result.baseline.minimumBalance} to ${result.modified.minimumBalance}.`,
      metrics: {
        baselineMinimumBalance: result.baseline?.minimumBalance ?? null,
        modifiedMinimumBalance: result.modified?.minimumBalance ?? null,
        deltaMinimumBalance: delta.minimumBalance ?? null,
        deltaMaxDeficit: delta.maxDeficit ?? null,
        newGap,
        newRisks,
      },
      expectedEffect: improvement > 0 ? improvement : null,
      limitations: [
        'Any change to a contractual payment date requires agreement and review of its terms.',
      ],
      assumptions: ['Expected effect is the increase in the projected minimum if this variant is reverted.'],
    };
  }
  if (typeof delta.minimumBalance === 'number' && delta.minimumBalance > 0) {
    return {
      type: 'review-scenario',
      priority: 'low',
      reason: `The simulated changes improve the projected minimum balance by ${delta.minimumBalance}; review whether the underlying schedule change is acceptable.`,
      metrics: {
        baselineMinimumBalance: result.baseline?.minimumBalance ?? null,
        modifiedMinimumBalance: result.modified?.minimumBalance ?? null,
        deltaMinimumBalance: delta.minimumBalance,
        deltaMaxDeficit: delta.maxDeficit ?? null,
        newGap,
        newRisks,
      },
      expectedEffect: delta.minimumBalance,
      limitations: ['Any change to a contractual payment date requires agreement and review of its terms.'],
      assumptions: ['Baseline and modified projections share identical data and options except for the scenario changes.'],
    };
  }
  return null;
}

export function generateRecommendations(result, options = {}) {
  if (!isObject(result)) fail('INVALID_RESULT', 'Expected a forecast or simulation result object.');
  const reserve = options.reserve === undefined ? 0 : amount(options.reserve, { nonNegative: true });
  if (options.accountId !== undefined || options.currency !== undefined) {
    fail('INVALID_OPTIONS', 'Scope is inherent to the supplied result; accountId/currency options are not accepted.');
  }

  const recommendations = [];

  if (isSimulationResult(result)) {
    const modified = result.modified;
    const baselineGap = result.baselineGaps ?? detectCashGaps(result.baseline);
    const modifiedGap = result.modifiedGaps ?? detectCashGaps(modified);
    const quality = isObject(modified.quality) ? modified.quality : {};
    const missingData = Array.isArray(modified.missingData) ? modified.missingData : [];
    const limitations = dataLimitations(quality, missingData);
    const horizonDays = modified.horizon;

    if (modifiedGap.hasGap) recommendations.push(gapRecommendation(modifiedGap, reserve, horizonDays, limitations));

    const scenario = scenarioRecommendation(result, baselineGap, modifiedGap);
    if (scenario) recommendations.push(scenario);

    if (!modifiedGap.hasGap && modifiedGap.minimumBalance !== null && modifiedGap.minimumBalance < reserve) {
      recommendations.push(reserveRecommendation(modifiedGap, reserve, horizonDays, limitations));
    }
    if (limitations.length) recommendations.push(dataRecommendation(quality, missingData, limitations));
    return recommendations;
  }

  if (isForecastResult(result)) {
    const gap = detectCashGaps(result);
    const quality = isObject(result.quality) ? result.quality : {};
    const missingData = Array.isArray(result.missingData) ? result.missingData : [];
    const limitations = dataLimitations(quality, missingData);
    const horizonDays = result.horizon;

    if (gap.hasGap) recommendations.push(gapRecommendation(gap, reserve, horizonDays, limitations));
    if (!gap.hasGap && gap.minimumBalance < reserve) {
      recommendations.push(reserveRecommendation(gap, reserve, horizonDays, limitations));
    }
    if (limitations.length) recommendations.push(dataRecommendation(quality, missingData, limitations));
    return recommendations;
  }

  fail('INVALID_RESULT', 'Expected a forecast result or a simulation result with baseline, modified and delta.');
}
