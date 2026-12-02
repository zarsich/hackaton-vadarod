import { asOf, amounts, bank, money, requireThat, unpack } from '../bank.mjs';
import {
  analyzeExpenses, assessPaymentRisk, calculateSafeSpending, compareFinancialScenarios, detectCashGaps,
  detectFinancialRisks, detectRecurringTransactions, FinancialError, forecastCashflow, simulateFinancialDecision,
} from './analytics/index.mjs';
import { normalizeMockBankSnapshot } from './analytics/mock-bank-adapter.mjs';
import {appendWorkspaceObligations} from './business-financial-sources.mjs';
import { day, daysBetween, shiftDay } from './analytics/shared.mjs';

const tools = {
  financial_forecast: 'Дневной прогноз',
  detect_recurring_payments: 'Регулярные платежи',
  simulate_expense: 'Сценарий расхода',
  simulate_income: 'Сценарий поступления',
  compare_scenarios: 'Сравнение сценариев',
  calculate_safe_spending: 'Безопасный лимит расходов',
  get_financial_risks: 'Финансовые риски',
  analyze_expenses: 'Анализ расходов',
};

const rules = [
  ['calculate_safe_spending', /безопасн.{0,12}лимит|лимит расход|сколько.{0,22}(?:могу|можно).{0,16}(?:трат|потрат)|safe spend/u],
  ['compare_scenarios', /сравн.{0,25}сценар|сценар.{0,25}сравн|compare scenarios/u],
  ['detect_recurring_payments', /(?:регулярн|повторяющ)[а-я]*\s+(?:платеж|операци|списан|расход|поступлен)|recurring (?:payment|transaction|expense)/u],
  ['get_financial_risks', /кассов.{0,10}разрыв|дефицит|финансов.{0,10}риск|cash gap/u],
  ['analyze_expenses', /(?:структур|анализ|крупнейш).{0,15}расход|расход.{0,24}крупн|крупн.{0,16}расход|expense breakdown/u],
  ['financial_forecast', /дневн.{0,15}прогноз|прогноз\s+(?:на неделю|по дням|денежн|на месяц)|ежедневн.{0,15}остат|cash.?flow/u],
];

export function projectAnalysis(text) {
  const period = /до конца месяц|до конца декабр|month.end/u.test(text) ? 'month-end'
    : /недел|\bweek\b/u.test(text) ? 'week' : /месяц|\bmonth\b/u.test(text) ? 'month' : undefined;
  const simulation = /что (?:будет\s*,?\s*)?если|если (?:я|мы|клиент|поступ)|смоделир|сценарий (?:расхода|поступления)|what if|simulate/u.test(text);
  const names = simulation ? [
    ...(/потра|расход|закуп|куп|опла|спиш|списан|переве|spend|expense/u.test(text) ? ['simulate_expense'] : []),
    ...(/поступ|пополн|получ|зачисл|входящ|income|receive/u.test(text) ? ['simulate_income'] : []),
  ] : rules.filter(([, pattern]) => pattern.test(text)).map(([name]) => name);
  return { names, period, simulation };
}

function snapshot(get, profile, accounts, cachedBalance) {
  const balances = [];
  for (const account of accounts) {
    try {
      const row = cachedBalance?.accountNumber === account ? cachedBalance : get(`/api/v1/accounts/${account}/balance`);
      // Saldo's balance endpoint already subtracts reserved payments.
      balances.push({ ...row, availableBalance: row.balance });
    } catch (error) {
      if (error.status !== 404) throw error;
    }
  }
  const root = `/api/v1/clients/${profile.id}/documents?docType=PAYDOCBY&statusId=17041&limit=100`;
  const documents = [];
  for (let offset = 0;; offset += 100) {
    const page = get(`${root}&offset=${offset}`);
    documents.push(...page.documents);
    if (offset + page.documents.length >= page.total || page.documents.length === 0) break;
  }
  const selected = new Set(accounts);
  const historyFrom = profile.demoExpenseHistoryFrom;
  return normalizeMockBankSnapshot({
    asOf, profile: { ...profile, accounts }, balances,
    documents: accounts.length === profile.accounts.length ? documents
      : documents.filter(document => selected.has(document.attributes.find(attribute =>
        attribute.enumName === 'COMMON_COLUMNS_CUSTOMER_ACCOUNT')?.value)),
    ...(historyFrom && {historyFrom,historyTo:shiftDay(asOf,-1),outgoingComplete:true}),
  });
}

const format = value => value == null ? 'нет данных' : `${money(value / 100)} BYN`;
const amountPattern = /(?:^|[^\d.,+-])([-−]?\d+(?:[ \u00a0]\d{3})*(?:[.,]\d+)?)(?=\s*(?:byn\b|руб(?:л[а-я]*)?\.?(?![а-я])))/giu;

function scenarioInput(text) {
  const dateText = text.match(/\b(?:\d{4}-\d{2}-\d{2}|\d{2}\.\d{2}\.\d{4})\b/)?.[0];
  const offset = /послезавтра/u.test(text) ? 2 : /завтра/u.test(text) ? 1 : /через неделю/u.test(text) ? 7
    : Number(text.match(/через\s+(\d{1,3})\s*(?:день|дня|дней)/u)?.[1] ?? 0);
  const date = dateText?.split('.').reverse().join('-') ?? shiftDay(asOf, offset);
  const raw = [...text.matchAll(amountPattern)].at(-1)?.[1]
    ?? text.match(/(?:потрачу|потратим|поступит|зачислят|пополн(?:ю|им)|сумм[ау])\s+([-−]?\d+(?:[ \u00a0]\d{3})*(?:[.,]\d+)?)(?![\d./-])/iu)?.[1];
  const value = raw && /^\d+(?:[.,]\d{1,2})?$/u.test(raw.replace(/\s/gu, ''))
    ? amounts(raw.replace(/\s/gu, '').replace(',', '.')) : null;
  return { date, value };
}

export function explainAnalysis(name, result) {
  const title = tools[name];
  let rows = [];
  let daily;
  if (name === 'detect_recurring_payments') {
    const confidence = { strong: 'высокая', medium: 'средняя', weak: 'низкая' };
    rows = result.slice(0, 10).map(item => [item.counterparty || 'Контрагент',
      `${format(item.amount)} · ${item.nextDate} · наблюдений: ${item.observationCount} · надёжность: ${confidence[item.confidence] ?? 'не указана'}`]);
    if (!rows.length) rows = [['История', 'Устойчивые повторения не обнаружены']];
  } else if (name === 'get_financial_risks') {
    rows = result.slice(0, 10).map(alert => [alert.title,
      [alert.relevantDate, alert.amount == null ? null : format(alert.amount), alert.suggestedAction].filter(Boolean).join(' · ')]);
    if (!rows.length) rows = [['Прогноз', 'Предупреждений по имеющимся данным нет']];
  } else if (name === 'analyze_expenses') {
    rows = [
      ['Текущий период', `${result.current.startDate} — ${result.current.endDate} · ${format(result.current.total)} · ${result.current.count} оп.`],
      ['Предыдущий период', `${format(result.previous.total)} · ${result.previous.count} оп.`],
      ['Изменение', result.delta === null ? 'Недостаточно данных для сравнения' : format(result.delta)],
    ];
    const groups = result.byCounterparty.slice(0, 5);
    rows.push(...groups.map(group => [group.counterparty || 'Контрагент не указан', format(group.amount)]));
  } else {
    const forecast = result.modified ?? result.forecast ?? result.baseline;
    if (forecast) {
      daily = forecast.daily.map(({ date, balance }) => ({ date, balance: balance / 100 }));
      rows = [
        ['Исходный остаток', format(forecast.initialBalance)],
        ['Расчётный остаток', format(forecast.finalBalance)],
        ['Минимальный остаток', `${format(forecast.minimumBalance)} · ${forecast.minimumDate}`],
      ];
    }
    if (result.cashGaps?.hasGap || result.modifiedGaps?.hasGap) {
      const gap = result.modifiedGaps ?? result.cashGaps;
      rows.push(['Первый прогнозный разрыв', `${gap.firstNegativeDate} · до ${format(gap.maxDeficit)}`]);
    }
    if (result.delta) rows.push(['Изменение к базовому сценарию', format(result.delta.finalBalance)]);
    if (name === 'calculate_safe_spending') rows.unshift(['Дополнительные расходы', format(result.amount)]);
    const scenarioNames = { base: 'Базовый', optimistic: 'Оптимистичный', pessimistic: 'Пессимистичный' };
    for (const scenario of result.scenarios ?? []) {
      rows.push([scenarioNames[scenario.id] ?? scenario.id,
        `${format(scenario.forecast.finalBalance)} · минимум ${format(scenario.forecast.minimumBalance)}`]);
    }
  }
  const workspace=result.workspace;
  const explanation = workspace?.sources.length?[
    'Источники — доступные остатки, исполненные документы и '+workspace.sources.map(source=>source.title).join(', ')+'.',
    'Учтены известные обязательства и подтверждённые в реестрах поступления. Часть будущих потоков неизвестна.',
    workspace.excluded&&'Исключено неполных или неподтверждённых строк: '+workspace.excluded+'.',
    workspace.warnings&&'Неоднозначные совпадения требуют сверки.',
  ].filter(Boolean).join(' '):name === 'detect_recurring_payments' || name === 'analyze_expenses'
    ? 'Источник — исполненные платёжные документы. При неполной истории показаны только наблюдаемые данные.'
    : 'Источники — доступные остатки и исполненные документы. Будущие поступления и обязательства не подтверждены; расчёт использует доступную историю и указанные условия.';
  return { title, rows, daily, explanation };
}

export function runAnalysis({ get, profile, name, period, days, endDate, expenseRange, text, previousScenario,state }) {
  const single = ['simulate_expense', 'simulate_income', 'calculate_safe_spending'].includes(name);
  const simulation = name === 'simulate_expense' || name === 'simulate_income';
  const followup = name === 'calculate_safe_spending' || name === 'get_financial_risks';
  const accountHint = [...text.matchAll(/(?:сч[её]т[а-я]*\s*(?:[•*]+)?|\baccount\s*)(\d{4,}|by\d{2}[a-z0-9]+)/giu)].at(-1)?.[1].toUpperCase();
  const selected = accountHint ? profile.accounts.filter(account => account.endsWith(accountHint)) : profile.accounts;
  if (!selected.length) throw new FinancialError('UNKNOWN_ACCOUNT', 'Счёт не найден. Укажите последние цифры из списка счетов.');
  const needed = !accountHint && followup && previousScenario?.operation.accountId;
  const accounts = needed && selected.includes(needed) ? [needed] : selected;
  if ((single || accountHint) && accounts.length !== 1) {
    const endings = accounts.map(account => account.slice(-4));
    const unique = new Set(endings).size === accounts.length;
    throw new FinancialError('ACCOUNT_REQUIRED', `Укажите ${unique ? 'последние 4 цифры счёта' : 'номер счёта'}: ${(unique ? endings : accounts).join(', ')}.`);
  }
  const input = scenarioInput(text);
  if (simulation && !input.value) throw new FinancialError('AMOUNT_REQUIRED', 'Укажите положительную сумму в BYN, например 500 BYN.');
  const original=snapshot(get,profile,accounts);
  const workspace=state&&name==='financial_forecast'?appendWorkspaceObligations(original,state,profile):null;
  const data=workspace?.data??original;
  const scenario = followup && previousScenario?.operation.accountId === accounts[0] && accounts.length === 1
    ? previousScenario : null;
  const activePeriod = period ?? scenario?.period;
  const horizon = days ?? (activePeriod === 'week' ? 7 : activePeriod === 'month-end' ? 'month-end' : 30);
  const aggregate=workspace?.sources.length&&!accountHint;
  const options = { ...(endDate?{endDate}:{horizon}),
    ...(aggregate?{includeUnassigned:true}:accounts.length===1?{accountId:accounts[0]}:{}) };
  if (scenario) options.operations = [scenario.operation];

  let result;
  let nextScenario;
  if (simulation) {
    const operation = { id: 'chat-scenario', accountId: accounts[0], currency: 'BYN',
      amount: input.value, date: input.date, direction: name === 'simulate_expense' ? 'out' : 'in' };
    result = simulateFinancialDecision(data, { forecastOptions: options, changes: [{ type: 'add', operation }] });
    nextScenario = { operation, period: activePeriod };
  } else if (name === 'financial_forecast') {
    const forecast = forecastCashflow(data, options);
    result = { forecast, cashGaps: detectCashGaps(forecast),
      ...(workspace&&{workspace:{sources:workspace.sources,excluded:workspace.excluded.length,warnings:workspace.warnings.length}}) };
  } else if (name === 'detect_recurring_payments') {
    result = detectRecurringTransactions(data, options);
  } else if (name === 'compare_scenarios') {
    result = compareFinancialScenarios(data, undefined, options);
  } else if (name === 'calculate_safe_spending') {
    result = calculateSafeSpending(data, { ...options, date: input.date });
  } else if (name === 'get_financial_risks') {
    result = detectFinancialRisks(data, options);
  } else {
    const through=expenseRange?.dateTo??(expenseRange?asOf:undefined);
    const length=expenseRange?.dateFrom?1+daysBetween(expenseRange.dateFrom,through):days??(activePeriod==='week'?7:30);
    result = analyzeExpenses(data, { ...options, days:length, ...(through&&{endDate:through}) });
  }
  return { result, nextScenario };
}

const paymentRiskHorizon = 30;

export function paymentRisk(get, profile, balance, amount, comparison) {
  const accountId = balance.accountNumber;
  const snapshotForAccount = snapshot(get, profile, [accountId], balance);
  const smaller = Math.round(amount * 0.8);
  const alternatives = comparison ? [comparison.alternative]
    : [...(smaller > 0 && smaller < amount ? [{ amount: smaller }] : []), { date: shiftDay(asOf, 7) }];
  const result = assessPaymentRisk(snapshotForAccount, { accountId, currency: 'BYN', amount, date: asOf }, {
    horizon: paymentRiskHorizon, reserve: comparison?.reserve ?? 0, alternatives,
  });
  return {
    level: result.riskLevel,
    available: result.availableBalance,
    minimum: result.paymentForecast?.minimumBalance ?? null,
    firstGap: result.cashGap?.after.firstNegativeDate ?? null,
    deficit: result.cashGap?.after.maxDeficit ?? null,
    limit: result.safeSpending.amount,
    endDate: shiftDay(asOf, paymentRiskHorizon),
    alternatives: result.alternatives.map(({ date, paymentAmount, riskLevel, minimumBalance, firstNegativeDate, maxDeficit }) =>
      ({ date, amount: paymentAmount, level: riskLevel, minimum: minimumBalance, firstGap: firstNegativeDate, deficit: maxDeficit })),
  };
}

function comparisonAmount(value, allowZero) {
  const text = typeof value === 'string' ? value.trim() : '';
  const decimal = /^(?:\d{1,11}|\d{1,3}(?:[\u00A0\u202F ]\d{3}){1,3})(?:[.,]\d{1,2})?$/u;
  const number = decimal.test(text) ? Number(text.replace(/[\u00A0\u202F ]/gu, '').replace(',', '.')) : NaN;
  requireThat(number >= (allowZero ? 0 : 0.01) && number <= 1e10, allowZero
    ? 'Укажите резерв от 0 BYN с точностью до копейки.'
    : 'Укажите положительную сумму в BYN с точностью до копейки.');
  return amounts(number);
}

export function compareDraftRisk(client, state, { sessionId, revision, amount, date, reserve }) {
  const session = state.sessions.find(item => item.id === sessionId);
  requireThat(session, 'Чат не найден.', 404);
  const pending = session.pending;
  requireThat(Number.isSafeInteger(revision) && pending?.kind === 'payment' && pending.id === revision,
    'Этот черновик уже закрыт или заменён. Откройте актуальный черновик.', 409);
  const document = state.documents.find(item => item.id === revision && item.session === sessionId && item.status.name === 'Черновик');
  requireThat(document, 'Этот черновик уже закрыт или недоступен.', 409);

  const alternativeAmount = comparisonAmount(amount, false);
  const minimumReserve = comparisonAmount(reserve, true);
  let executionDate;
  try { executionDate = day(date); }
  catch { requireThat(false, 'Укажите корректную дату сравнения.'); }
  requireThat(executionDate >= asOf && executionDate <= shiftDay(asOf, paymentRiskHorizon),
    'Дата сравнения должна быть в пределах 30 дней от даты сценария.');

  const draft = unpack(document);
  const get = path => bank({ client, state, sid:sessionId }, 'GET', path);
  const balance = get(`/api/v1/accounts/${draft.from}/balance`);
  const risk = paymentRisk(get, client.profile, balance, amounts(draft.amount), {
    alternative: { amount: alternativeAmount, date: executionDate }, reserve: minimumReserve,
  });
  return {
    revision, reserve: minimumReserve,
    draft: { date: draft.date, amount: amounts(draft.amount), level: risk.level, minimum: risk.minimum,
      firstGap: risk.firstGap, deficit: risk.deficit },
    alternative: risk.alternatives[0],
  };
}
