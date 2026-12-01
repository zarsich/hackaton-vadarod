import { amount, fail } from './shared.mjs';

const TWO_DECIMAL_CURRENCIES = new Set(['BYN', 'USD', 'EUR', 'RUB']);

function display(value, currency) {
  const integer = BigInt(amount(value));
  if (!TWO_DECIMAL_CURRENCIES.has(currency)) return `${integer} мин. ед. ${currency}`;
  const absolute = integer < 0n ? -integer : integer;
  return `${integer < 0n ? '−' : ''}${absolute / 100n},${String(absolute % 100n).padStart(2, '0')} ${currency}`;
}

export function explainFinancialResult(result) {
  const forecast = result?.modified ?? result?.forecast ?? result;
  if (!forecast || !Number.isSafeInteger(forecast.finalBalance) || !Array.isArray(forecast.calculations)) {
    fail('INVALID_RESULT', 'Expected a completed forecast or a result containing one.');
  }
  const { currency } = forecast;
  const money = value => display(value, currency);
  const summary = [
    `Подтверждённый начальный остаток на ${forecast.startDate}: ${money(forecast.initialBalance)}.`,
    `За период учтено поступлений на ${money(forecast.expectedIncome)} и расходов на ${money(forecast.expectedExpenses)}.`,
    `Расчётный остаток на ${forecast.endDate}: ${money(forecast.finalBalance)}. Минимальный дневной остаток на ${forecast.minimumDate}: ${money(forecast.minimumBalance)}.`,
  ];
  if (forecast.warnings.some(warning => warning.code === 'FUTURE_INCOME_UNKNOWN')) {
    summary.push('Поступления, для которых нет данных, в расчёт не вошли.');
  }
  if (result.modified && result.delta) {
    summary.push(`Изменение итогового остатка для моделируемого решения: ${money(result.delta.finalBalance)}.`);
  }
  return {
    summary,
    facts: result.facts ?? forecast.facts,
    assumptions: result.assumptions ?? forecast.assumptions,
    calculations: result.calculations ?? forecast.calculations,
    sources: result.sources ?? forecast.sources,
    warnings: result.warnings ?? forecast.warnings,
    missingData: result.missingData ?? forecast.missingData,
  };
}
