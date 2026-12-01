import {
  analyzeExpenses, calculateSafeSpending, compareFinancialScenarios, detectCashGaps, detectFinancialRisks,
  detectRecurringTransactions, explainFinancialResult, FinancialError, forecastCashflow, simulateFinancialDecision,
} from './analytics/index.mjs';
import { normalizeMockBankSnapshot } from './analytics/mock-bank-adapter.mjs';
import { BankError, money, normalize, STATUS } from './mock-bank.mjs';

const periods = ['week', 'month', 'month-end'];
const noParams = { type: 'object', properties: {}, additionalProperties: false };
const periodParams = {
  type: 'object', properties: { period: { type: 'string', enum: periods } }, additionalProperties: false,
};

function analyticsSnapshot(bank) {
  const profile = bank.profile();
  const balances = [];
  for (const id of new Set(profile.accounts)) {
    try {
      balances.push(bank.balance(id));
    } catch (error) {
      if (!(error instanceof BankError) || ![403, 404, 409].includes(error.status)) throw error;
    }
  }
  return { profile, balances };
}

function analysisInput({ bank, asOf, selectAccount, days, needsAccount }) {
  const { profile, balances } = analyticsSnapshot(bank);
  const id = selectAccount(profile.accounts);
  if ((needsAccount && !id && profile.accounts.length !== 1) || id === null) {
    throw new FinancialError('ACCOUNT_REQUIRED', 'Укажите один счёт из профиля.');
  }
  const accountId = id ?? (needsAccount ? profile.accounts[0] : undefined);
  if (accountId && !balances.some(row => row.accountNumber === accountId)) {
    throw new FinancialError('MISSING_BALANCE', 'Нет подтверждённого остатка выбранного счёта.');
  }
  const documents = bank.documents({ docType: 'PAYDOCBY', statusId: STATUS.executed });
  const data = normalizeMockBankSnapshot({ asOf, profile, balances, documents });
  return { data, options: { ...(accountId && { accountId }), horizon: days } };
}

function runAnalysis(handler, { single = false } = {}) {
  return (context, args) => {
    const days = args.period === 'month-end' ? 'month-end' : args.period === 'week' ? 7
      : args.period === 'month' ? 30 : context.days;
    const { data, options } = analysisInput({ ...context, days, needsAccount: single });
    if (context.scenario && ['get_financial_risks', 'calculate_safe_spending'].includes(context.tool)) {
      options.operations = [context.scenario];
    }
    return handler(data, options, context);
  };
}

const simulate = direction => runAnalysis((data, options, context) => {
  const { currency } = data.accounts.find(row => row.id === options.accountId);
  if (currency !== context.amountCurrency) throw new FinancialError('CURRENCY_MISMATCH', 'The account and amount currencies must match.');
  return simulateFinancialDecision(data, {
    forecastOptions: options,
    changes: [{ type: 'add', operation: {
      id: 'chat-scenario', amount: context.amount, date: context.date,
      accountId: options.accountId, currency, direction,
    } }],
  });
}, { single: true });

const tools = new Map([
  ['bank_balance', ['Current balance of the authorized client.', noParams, context => context.balance()]],
  ['find_transactions', ['Find executed bank payments matching locally parsed filters.', noParams, context => context.find()]],
  ['financial_forecast', ['Forecast daily balances and detect cash gaps.', periodParams, runAnalysis((data, options) => {
    const forecast = forecastCashflow(data, options);
    return { forecast, cashGaps: detectCashGaps(forecast) };
  })]],
  ['detect_recurring_payments', ['Find recurring payments in executed history.', noParams, runAnalysis(detectRecurringTransactions)]],
  ['simulate_expense', ['Simulate a hypothetical expense. Amount is supplied locally.', periodParams, simulate('out')]],
  ['simulate_income', ['Simulate a hypothetical receipt. Amount is supplied locally.', periodParams, simulate('in')]],
  ['compare_scenarios', ['Compare base, optimistic and pessimistic forecasts.', periodParams, runAnalysis((data, options) =>
    compareFinancialScenarios(data, undefined, options))]],
  ['calculate_safe_spending', ['Estimate additional spending on one account.', periodParams, runAnalysis((data, options, context) =>
    calculateSafeSpending(data, { ...options, date: context.date }), { single: true })]],
  ['get_financial_risks', ['Find potential cash gaps and upcoming large recurring payments.', periodParams, runAnalysis(detectFinancialRisks)]],
  ['analyze_expenses', ['Summarize and compare observed historical expenses.', noParams, runAnalysis((data, options) =>
    analyzeExpenses(data, options))]],
].map(([name, [description, parameters, execute]]) =>
  [name, { description, parameters, execute, access: 'read-only' }]));

export function projectQuery(input) {
  const text = normalize(input);
  const sim = /что (?:будет|если)|если (?:я|мы|клиент|поступ)|смоделир|what if|simulate/u.test(text);
  const period = /до конца месяц|month.end/u.test(text) ? 'month-end' : /недел|\bweek\b/u.test(text) ? 'week'
    : /месяц|\bmonth\b/u.test(text) ? 'month' : undefined;
  const names = [];
  if (sim) {
    if (/потрач|потрат|расход|закуп|куп|опла|спиш|списан|spend|expense/u.test(text)) names.push('simulate_expense');
    if (/поступ|пополн|получ|зачисл|входящ|income|receive/u.test(text)) names.push('simulate_income');
    return { names, period, simulation: true };
  }
  if (/^(?:нет|да)(?:[.!?, ]|$)/u.test(text) ||
      /подтвержда|одобря|отмен|передумал|подпис|отправ|повтори|повторить|выбрать документ|подготов|переведи|перевести|заплати|оплати|код|смс|otp|почему|объясни|на основании чего/u.test(text)) {
    return { names };
  }
  if (/сколько.{0,30}(?:могу|можно).{0,30}(?:трат|потрат)|лимит расход|safe spend/u.test(text)) names.push('calculate_safe_spending');
  if (/сравн.{0,30}сценар|сценар.{0,30}сравн|compare scenarios/u.test(text)) names.push('compare_scenarios');
  if (/регуляр|повторяющ|periodic|recurring/u.test(text)) names.push('detect_recurring_payments');
  if (/разрыв|дефицит|крупн.{0,24}(?:ожида|будущ)|(?:ожида|будущ).{0,24}расход|\b(?:risk|shortfall)\b/u.test(text)) names.push('get_financial_risks');
  if (/прогноз|хватит|достаточн|ликвидност|сколько.{0,15}остан|forecast|cash flow/u.test(text)) names.push('financial_forecast');
  if (!names.includes('financial_forecast') && /баланс|остат[ко]|сколько.{0,25}(?:денег|средств)|текущ.{0,24}средств|\bbalance\b/u.test(text)) names.push('bank_balance');
  if (/(?:найд|покаж|последн|истори|выписк|find|recent).{0,35}(?:платеж|операци|документ|транзакц|payment|transaction)|выписк/u.test(text)) names.push('find_transactions');
  if (/структур.{0,15}расход|анализ.{0,15}расход|крупнейш.{0,16}расход|expense breakdown/u.test(text)) names.push('analyze_expenses');
  return { names, period };
}

export function toolDefinitions(projected) {
  return projected.names.map(name => {
    const { description, parameters } = tools.get(name);
    return { type: 'function', function: { name, description, parameters } };
  });
}

export function parseToolSelection(message, projected) {
  const calls = message.tool_calls;
  let selected;
  try {
    if (calls !== undefined) {
      if (!Array.isArray(calls) || calls.length !== 1 || calls[0]?.type !== 'function' || typeof calls[0].function?.arguments !== 'string') return;
      selected = { name: calls[0].function.name, arguments: JSON.parse(calls[0].function.arguments) };
    } else {
      selected = JSON.parse(message.content);
    }
  } catch {
    return;
  }
  if (!selected || Object.keys(selected).some(key => key !== 'name' && key !== 'arguments') ||
      !projected.names.includes(selected.name)) return;
  const args = selected.arguments;
  const { parameters: schema } = tools.get(selected.name);
  if (!args || typeof args !== 'object' || Array.isArray(args) ||
      Object.keys(args).some(key => !Object.hasOwn(schema.properties, key))) return;
  if (Object.hasOwn(args, 'period') && (!periods.includes(args.period) || args.period !== projected.period)) return;
  return { name: selected.name, arguments: args };
}

export async function prepareAgentChat(content, provider, signal) {
  const command = /^\/(?:ai|ии)(?:\s+|$)([\s\S]*)$/iu.exec(content);
  const input = command ? command[1].trim() : content;
  const projected = projectQuery(input);
  const { mode } = provider.status();
  const prepared = { input, projected, mode, forced: Boolean(command) };
  if (mode === 'local' || !projected.names.length) return prepared;
  const messages = [
    { role: 'system', content: 'Choose one relevant read-only FinPilot tool from the supplied functions. Input contains abstract cues only. Return unknown if uncertain. Omit optional arguments unless directly supported by the input.' },
    { role: 'user', content: JSON.stringify({ intents: projected.names, ...(projected.period && { period: projected.period }) }) },
  ];
  try {
    const selection = parseToolSelection(await provider.completeWithTools(messages, toolDefinitions(projected), { signal }), projected);
    return { ...prepared, selection, unavailable: !selection };
  } catch {
    return { ...prepared, unavailable: true };
  }
}

export function runReadOnlyTool(selection, context) {
  const entry = tools.get(selection.name);
  if (!entry || entry.access !== 'read-only') throw new FinancialError('UNKNOWN_TOOL', 'Инструмент недоступен.');
  return entry.execute(context, selection.arguments);
}

export function summarizeAnalysis(name, result) {
  const format = (amount, currency) => money(amount, currency);
  if (name === 'detect_recurring_payments') {
    return { facts: result.length ? result.slice(0, 8).map(item =>
      `${item.nextDate} · ${format(item.amount, item.currency)} · наблюдений ${item.observationCount} · надёжность ${item.confidence}`)
      : ['По исполненным документам повторяемость не обнаружена.'] };
  }
  if (name === 'get_financial_risks') {
    return { facts: result.length ? result.slice(0, 8).map(alert => [alert.title, alert.relevantDate,
      alert.amount === null ? null : format(alert.amount, alert.currency)].filter(Boolean).join(' · '))
      : ['В доступном прогнозе предупреждений нет.'] };
  }
  if (name === 'analyze_expenses') {
    const { current, previous, currency, delta } = result;
    return { facts: [
      `Наблюдаемые расходы за ${current.startDate} – ${current.endDate}: ${format(current.total, currency)}.`,
      `Наблюдаемые расходы за ${previous.startDate} – ${previous.endDate}: ${format(previous.total, currency)}.`,
      delta === null ? 'Для сравнения периодов недостаточно данных.' : `Изменение расходов: ${format(delta, currency)}.`,
    ] };
  }
  const forecast = result.modified ?? result.forecast ?? result.baseline;
  const facts = forecast ? explainFinancialResult(result.scenarios ? forecast : result).summary : [];
  if (result.cashGaps?.hasGap || result.modifiedGaps?.hasGap) {
    const gaps = result.modifiedGaps ?? result.cashGaps;
    facts.push(`Возможный кассовый разрыв с ${gaps.firstNegativeDate} · до ${format(gaps.maxDeficit, forecast.currency)}.`);
  }
  if (name === 'calculate_safe_spending') {
    facts.push(result.amount === null ? 'Для оценки доступной суммы недостаточно данных.'
      : `Расчётный лимит дополнительных расходов: ${format(result.amount, result.currency)}.`);
  }
  if (result.scenarios) for (const scenario of result.scenarios) {
    facts.push(`${scenario.id}: ожидаемый остаток ${format(scenario.forecast.finalBalance, scenario.forecast.currency)}.`);
  }
  const stored = forecast && {
    currency: forecast.currency, startDate: forecast.startDate, endDate: forecast.endDate,
    initialBalance: forecast.initialBalance, finalBalance: forecast.finalBalance,
    expectedIncome: forecast.expectedIncome, expectedExpenses: forecast.expectedExpenses,
    minimumBalance: forecast.minimumBalance, minimumDate: forecast.minimumDate,
    assumptions: forecast.assumptions, calculations: [forecast.calculations[0]], warnings: forecast.warnings,
  };
  return {
    facts,
    assumptions: (forecast?.warnings ?? []).map(warning => warning.message),
    explanation: result.modified ? { modified: stored, delta: { finalBalance: result.delta.finalBalance } } : stored,
    chart: forecast?.daily.map(({ date, balance }) => ({ date, balance })),
    currency: forecast?.currency,
  };
}
