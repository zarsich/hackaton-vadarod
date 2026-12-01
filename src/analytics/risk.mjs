import { detectCashGaps } from './cashflow.mjs';
import { forecastCashflow } from './forecast.mjs';
import { add, amount, compareText, daysBetween, fail, key, ratio, record, roundRatio, shiftDay } from './shared.mjs';

const SEVERITY = { high: 0, medium: 1, low: 2 };
const WINDOW = 14;

function historyGrowth(data, selected) {
  const { historyFrom, historyTo, expensesComplete } = data.coverage;
  if (!expensesComplete || !historyFrom || !historyTo || daysBetween(historyFrom, data.asOf) < 2 * WINDOW) return null;
  const recentEnd = shiftDay(data.asOf, -1);
  if (historyTo < recentEnd) return null;
  const recentStart = shiftDay(recentEnd, 1 - WINDOW);
  const priorStart = shiftDay(recentStart, -WINDOW);
  let recent = 0n;
  let prior = 0n;
  const sourceIds = [];
  for (const row of data.transactions) {
    if (row.direction !== 'out' || !selected.has(row.accountId) || row.executionDate < priorStart || row.executionDate > recentEnd) continue;
    if (row.executionDate < recentStart) prior += BigInt(row.amount);
    else recent += BigInt(row.amount);
    sourceIds.push(row.sourceId ?? row.id);
  }
  if (recent === 0n || 4n * recent <= 5n * prior) return null;
  return {
    code: 'COMPARABLE_EXPENSE_WINDOWS', recent: roundRatio(recent, 1), prior: roundRatio(prior, 1),
    increase: roundRatio(recent - prior, 1), recentStart, recentEnd,
    priorStart, priorEnd: shiftDay(recentStart, -1), daysPerWindow: WINDOW, sourceIds,
  };
}

export function detectFinancialRisks(data, options = {}) {
  const { reserve: reserveValue = 0, largePayment, lookaheadDays = 7, simulation, ...forecastOptions } = record(options, 'INVALID_OPTIONS');
  const reserve = amount(reserveValue, { nonNegative: true });
  if (largePayment !== undefined) amount(largePayment, { positive: true });
  if (!Number.isInteger(lookaheadDays) || lookaheadDays < 0 || lookaheadDays > 366) {
    fail('INVALID_LOOKAHEAD', 'Risk lookahead must be a whole number from 0 to 366.');
  }
  let forecast;
  try {
    forecast = forecastCashflow(data, forecastOptions);
  } catch (error) {
    if (error.code !== 'MISSING_BALANCE') throw error;
    return [{
      id: 'missing-balance', type: 'incomplete-data', severity: 'high',
      title: 'Нет подтверждённого остатка', description: 'Для расчёта нужен остаток выбранного счёта или группы счетов.',
      relevantDate: data.asOf, amount: null, currency: forecastOptions.currency ?? data.accounts.find(row => row.id === forecastOptions.accountId)?.currency ?? null,
      evidence: [error.details ?? { code: error.code }], suggestedAction: 'Получите подтверждённый банковский остаток.', assumptions: [],
    }];
  }
  const risks = [];
  const { currency } = forecast;
  const gaps = detectCashGaps(forecast);
  const append = (alert) => risks.push({ currency, ...alert });
  if (gaps.hasGap) {
    append({
      id: key('cash-gap', gaps.firstNegativeDate), type: 'cash-gap', severity: 'high',
      title: 'Возможен кассовый разрыв', description: 'В сценарии есть дни с отрицательным расчётным остатком.',
      relevantDate: gaps.firstNegativeDate, amount: gaps.maxDeficit,
      evidence: gaps.periods, suggestedAction: 'Проверьте сроки поступлений и расходы до первой даты разрыва.',
      assumptions: forecast.assumptions,
    });
  }
  if (reserve > 0 && forecast.minimumBalance < reserve) {
    append({
      id: key('reserve', forecast.minimumDate), type: 'reserve', severity: 'medium',
      title: 'Расчётный остаток ниже резерва', description: 'Минимальный дневной остаток ниже заданной величины резерва.',
      relevantDate: forecast.minimumDate, amount: add(reserve, -forecast.minimumBalance),
      evidence: [{ reserve, minimumBalance: forecast.minimumBalance }],
      suggestedAction: 'Сократите необязательные расходы или предусмотрите пополнение.',
      assumptions: forecast.assumptions,
    });
  }
  const threshold = largePayment ?? Math.max(1, ratio(Math.max(0, forecast.initialBalance), 1, 5));
  for (const operation of forecast.operations) {
    if (operation.kind !== 'recurring' || operation.direction !== 'out' || operation.amount < threshold ||
        daysBetween(forecast.startDate, operation.date) > lookaheadDays) continue;
    append({
      id: key('recurring-payment', operation.id), type: 'recurring-payment', severity: 'medium',
      title: 'Приближается вероятный крупный платёж', description: 'Сумма и дата оценены по повторяющимся операциям.',
      relevantDate: operation.date, amount: operation.amount,
      evidence: [{ operationId: operation.id, accountId: operation.accountId, sourceIds: operation.sourceIds, threshold }],
      suggestedAction: 'Проверьте дату и сумму по договору или выставленному счёту.',
      assumptions: [{ code: 'LARGE_PAYMENT_THRESHOLD', source: largePayment === undefined ? '20-percent-of-opening-balance' : 'caller' }],
    });
  }
  const growth = historyGrowth(data, new Set(forecast.accountIds));
  if (growth) {
    append({
      id: key('expense-growth', growth.recentEnd), type: 'expense-growth', severity: 'medium',
      title: 'Расходы выросли', description: 'Исходящие операции за последние 14 полных дней превышают расходы за предыдущие 14 дней по порогу 25%.',
      relevantDate: growth.recentEnd, amount: growth.increase, evidence: [growth],
      suggestedAction: 'Проверьте крупные расходы двух периодов.',
      assumptions: [{ code: 'EXPENSE_GROWTH_THRESHOLD', factor: [5, 4], includeRegular: true }],
    });
  }
  if (forecast.missingData.length) {
    append({
      id: 'incomplete-data', type: 'incomplete-data', severity: forecast.quality.expensesModeled ? 'low' : 'medium',
      title: 'Неполные данные для прогноза', description: 'Доступные данные ограничивают оценку будущего денежного потока.',
      relevantDate: forecast.startDate, amount: null,
      evidence: [{ missingData: forecast.missingData, quality: forecast.quality }],
      suggestedAction: 'Уточните полноту истории и календарь ожидаемых поступлений и списаний.',
      assumptions: forecast.assumptions,
    });
  }
  if (simulation) {
    const { modified, baseline, delta, modifiedGaps, baselineGaps } = simulation;
    if (!modified || !baseline || !delta || !modifiedGaps || !baselineGaps || modified.currency !== currency ||
        JSON.stringify(modified.accountIds) !== JSON.stringify(forecast.accountIds) || modified.startDate !== forecast.startDate) {
      fail('INVALID_SIMULATION', 'Risk evaluation expects a computed simulation for the same date, currency and accounts.');
    }
    const earlier = modifiedGaps.firstNegativeDate &&
      (!baselineGaps.firstNegativeDate || modifiedGaps.firstNegativeDate < baselineGaps.firstNegativeDate);
    const recoveryDelayed = baselineGaps.recoveryDate && modifiedGaps.hasGap &&
      (!modifiedGaps.recoveryDate || modifiedGaps.recoveryDate > baselineGaps.recoveryDate);
    if (delta.minimumBalance < 0 || delta.finalBalance < 0 || delta.maxDeficit > 0 || earlier || recoveryDelayed) {
      append({
        id: 'simulation-impact', type: 'simulation-impact', severity: modifiedGaps.hasGap ? 'high' : 'medium',
        title: 'Предложенная операция ухудшает прогноз', description: 'Изменение графика или суммы ухудшает один или несколько показателей денежного потока.',
        relevantDate: modifiedGaps.firstNegativeDate ?? modified.minimumDate,
        amount: Math.max(0, -delta.minimumBalance, -delta.finalBalance, delta.maxDeficit),
        evidence: [delta, { baselineRecovery: baselineGaps.recoveryDate, modifiedRecovery: modifiedGaps.recoveryDate }],
        suggestedAction: 'Сравните меньшую сумму или другой согласованный срок.',
        assumptions: modified.assumptions,
      });
    }
  }
  return risks.sort((a, b) => SEVERITY[a.severity] - SEVERITY[b.severity] ||
    compareText(a.relevantDate, b.relevantDate) || compareText(a.id, b.id));
}
