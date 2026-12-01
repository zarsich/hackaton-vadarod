import { asOf, amounts, money } from '../bank.mjs';
import { compareAccounts } from './account-comparison.mjs';
import { normalizeMockBankSnapshot } from './analytics/mock-bank-adapter.mjs';
import { normalizeFinancialData } from './analytics/normalize.mjs';
import { FinancialError } from './analytics/shared.mjs';
import { financialNarrative,formatDisplayDate } from './finance-response.mjs';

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
  result.inputCoverage={
    executedDocumentCount:documents.length,acceptedTransactionCount:data.transactions.length,
    outgoingHistoryComplete:data.coverage.expensesComplete,
    futureObligationsComplete:data.coverage.obligationsComplete,incomeHistoryComplete:data.coverage.incomeComplete,
  };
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
export function explainFinancialQuestion(scenario,text){
  if(!scenario.result)return scenario.answer?.why??scenario.answer?.reason;
  const result=scenario.result,format=value=>moneyText(value,result.currency);
  if(/источник|откуда.*данн/u.test(text)){
    const coverage=result.inputCoverage;
    return 'Источники — доступные остатки и исполненные документы банка.'+
      (coverage?` В расчёт прошло ${coverage.acceptedTransactionCount} из ${coverage.executedDocumentCount} полученных документов.`:'')+
      (result.missingData.length?' Часть истории, будущих расходов или поступлений неизвестна.':'');
  }
  const query=/кассов|разрыв|дефицит/u.test(text)?'gap':/лимит|максимум/u.test(text)?'maximum':null;
  if(query)return financialNarrative({...scenario,query},result,format).why;
  if(/перенос|изменил.*дат|почему прогноз/u.test(text)&&result.accountComparisons.length&&
      result.accountComparisons.every(row=>row.baselineCashflows===0)){
    return 'В этом периоде в расчёте нет других денежных потоков. Поэтому перенос даты списания может не изменить итоговый остаток. Источники — доступные остатки и исполненные документы. Будущие обязательства и поступления могут изменить картину.';
  }
  return scenario.answer?.why??financialNarrative(scenario,result,format).why;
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
      `на ${formatDisplayDate(result.endDate)} ${format(row.finalBalance)}`,
      `минимум ${format(row.minimumBalance)}`,
      ...(row.deficitDate ? [`дефицит с ${formatDisplayDate(row.deficitDate)}, до ${format(row.deficitAmount)}`] : []),
      ...(scenario.query === 'maximum' ? [`дополнительный лимит ${format(row.maximumSpend)}`] : []),
    ].join(' · '),
  ]);
  const {content,why,caveat}=financialNarrative(scenario,result,format);
  const explanation = [
    caveat,
    result.missingData.includes('bankDocumentHistory') && 'История операций получена частично или недоступна.',
    result.unavailableAccounts.length > 0 && `Банк не подтвердил остатки для ${result.unavailableAccounts.map(suffix).join(', ')}.`,
  ].filter(Boolean).join(' ');
  const reason = why+' Остаток после покупки рассчитан от прогнозного начала дня. Движения внутри дня могут изменить результат.';
  return { content, reason, why, card: { kind: 'analysis', title, rows, explanation, comparison: result } };
}
