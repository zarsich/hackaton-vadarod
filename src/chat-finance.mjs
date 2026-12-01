import { asOf, amounts, money } from '../bank.mjs';
import { compareAccounts } from './account-comparison.mjs';
import { normalizeMockBankSnapshot } from './analytics/mock-bank-adapter.mjs';
import { normalizeFinancialData } from './analytics/normalize.mjs';
import { FinancialError } from './analytics/shared.mjs';

const moneyText = (value, currency) => value == null ? 'нет данных' : `${money(value / 100)} ${currency}`;
const suffix = account => '••' + String(account).slice(-4);
const MAX_HISTORY_PAGES = 10;

export function analyzeFinancialTurn(get, root, scenario) {
  const profile = get(root);
  const owned = [...new Set(profile.accounts)];
  let accountIds = owned;
  if (scenario.accountStrategy === 'specific') {
    accountIds = scenario.accountOrdinal
      ? owned.slice(scenario.accountOrdinal - 1, scenario.accountOrdinal)
      : owned.filter(id => id.endsWith(scenario.accountHint ?? ''));
    if (accountIds.length !== 1) {
      throw new FinancialError('UNKNOWN_ACCOUNT', 'Не удалось однозначно определить счёт. Укажите последние цифры или скажите, что счёт неважен.');
    }
  }

  const balances = [], failedAccounts = [], bookBalances = new Map(), documents = [];
  for (const id of accountIds) {
    try {
      const row = get(`/api/v1/accounts/${encodeURIComponent(id)}/balance`);
      if (row?.clientId !== profile.id || row.accountNumber !== id ||
          !/^[A-Z]{3}$/u.test(row.currency?.alphaCode ?? '') || !/^-?\d+(?:\.\d{1,2})?$/u.test(row.balance)) {
        failedAccounts.push(id);
        continue;
      }
      balances.push(row);
      if (/^-?\d+(?:\.\d{1,2})?$/u.test(row.bookBalance)) {
        const bookBalance = amounts(row.bookBalance);
        if (Number.isSafeInteger(bookBalance)) bookBalances.set(id, bookBalance);
      }
    } catch (error) {
      if (!Number.isInteger(error.status)) throw error;
      failedAccounts.push(id);
    }
  }
  let historyRead = accountIds.length === 0;
  if (balances.length) {
    const path = `${root}/documents?docType=PAYDOCBY&statusId=17041&limit=100`;
    for (let pageIndex = 0; pageIndex < MAX_HISTORY_PAGES; pageIndex++) {
      const offset = pageIndex * 100;
      try {
        const page = get(`${path}&offset=${offset}`);
        if (!Array.isArray(page.documents) || !Number.isSafeInteger(page.total) || page.total < 0) break;
        documents.push(...page.documents);
        if (offset + page.documents.length >= page.total) {
          historyRead = true;
          break;
        }
        if (page.documents.length !== 100) break;
      } catch (error) {
        if (!Number.isInteger(error.status)) throw error;
        break;
      }
    }
  }
  let data;
  try {
    data = normalizeMockBankSnapshot({ asOf, profile, balances, documents });
  } catch (error) {
    if (!(error instanceof FinancialError) || error.code !== 'MISSING_BALANCE') throw error;
    data = normalizeFinancialData({ asOf, clientId: String(profile.id), accounts: [] });
  }
  const result = compareAccounts({
    data, accountIds, currency: scenario.currency, amountMinor: scenario.amountMinor ?? 0,
    date: scenario.date, endDate: scenario.endDate, strategy: scenario.accountStrategy, query: scenario.query,
    failedAccounts,
  });
  for (const row of result.accountComparisons) {
    row.forecastOpeningBalance = row.balance;
    row.balance = bookBalances.get(row.accountId) ?? null;
  }
  if (!historyRead) {
    result.missingData.push('bankDocumentHistory');
    result.warnings.push({ code: 'PARTIAL_BANK_HISTORY', message: 'История операций получена частично или недоступна.' });
  }
  return result;
}

export function describeFinancialTurn(scenario, result) {
  const format = value => moneyText(value, result.currency);
  const title = scenario.query === 'gap' ? 'Прогноз кассового разрыва'
    : scenario.query === 'maximum' ? 'Безопасный лимит расходов'
      : scenario.intent === 'purchase' ? 'Сценарий расхода' : 'Запас ликвидности';
  const rows = result.accountComparisons.map(row => [
    suffix(row.accountId),
    [
      `учётный остаток ${format(row.balance)}`,
      `доступно сейчас ${format(row.availableBalance)}`,
      ...(result.requestedAmount > 0 ? [
        `после покупки ${format(row.afterPurchase)}`,
        `на конец дня покупки ${format(row.purchaseDayClosingBalance)}`,
      ] : []),
      `на ${result.endDate} ${format(row.finalBalance)}`,
      `минимум ${format(row.minimumBalance)}`,
      ...(row.deficitDate ? [`дефицит с ${row.deficitDate}, до ${format(row.deficitAmount)}`] : []),
      ...(scenario.query === 'maximum' ? [`дополнительный лимит ${format(row.maximumSpend)}`] : []),
    ].join(' · '),
  ]);
  const recommended = result.accountComparisons.find(row => row.accountId === result.recommendedAccount);
  const label = result.requestedAmount > 0
    ? `Расход ${format(result.requestedAmount)} на ${result.requestedDate}. `
    : `Оценка до ${result.endDate}. `;
  const conclusion = scenario.query === 'gap' && rows.length
    ? 'Расчётные даты дефицита по счетам приведены ниже.'
    : scenario.query === 'maximum' && rows.length
      ? 'Дополнительный лимит рассчитан отдельно по каждому счёту.'
      : recommended
    ? `По полученным данным подходит счёт ${suffix(recommended.accountId)}.`
    : rows.length ? 'По полученным данным рекомендовать счёт нельзя. Результаты по счетам показаны ниже.'
      : `Нет подтверждённых счетов в ${result.currency} для расчёта.`;
  const content = label + conclusion;
  const explanation = [
    'Источники — профиль, остатки и исполненные документы банка. Остаток непосредственно после покупки рассчитан от прогнозного начала дня. Движения внутри дня могут изменить результат.',
    recommended && `Для ${suffix(recommended.accountId)} доступно ${format(recommended.availableBalance)}, расчётный минимум ${format(recommended.minimumBalance)}. При выборе учитываются достаточность доступных средств, риск дефицита и резерв.`,
    result.missingData.includes('bankDocumentHistory') && 'История операций получена частично или недоступна.',
    result.unavailableAccounts.length > 0 && `Банк не подтвердил остатки для ${result.unavailableAccounts.map(suffix).join(', ')}.`,
    result.missingData.length > 0 && 'Покрытие банковских данных неполное. Информация о будущих обязательствах и поступлениях может изменить прогноз.',
  ].filter(Boolean).join(' ');
  const reason = [...rows.map(([account, values]) => `Счёт ${account} — ${values}.`), explanation].join(' ');
  return { content, reason, card: { kind: 'analysis', title, rows, explanation, comparison: result } };
}
