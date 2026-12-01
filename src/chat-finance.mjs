import { asOf, amounts, money } from '../bank.mjs';
import { compareAccounts } from './account-comparison.mjs';
import { normalizeMockBankSnapshot } from './analytics/mock-bank-adapter.mjs';
import { normalizeFinancialData } from './analytics/normalize.mjs';
import { FinancialError,add } from './analytics/shared.mjs';
import {forecastCashflow,detectCashGaps} from './analytics/index.mjs';
import {appendWorkspaceObligations,potentialCrmReceipts} from './business-financial-sources.mjs';
import { financialNarrative,formatDisplayDate } from './finance-response.mjs';

const moneyText = (value, currency) => value == null ? 'нет данных' : `${money(value / 100)} ${currency}`;
const suffix = account => '••' + String(account).slice(-4);
const MAX_HISTORY_PAGES = 10;

export function readExecutedHistory(get,root){
  const documents=[];
  const path=`${root}/documents?docType=PAYDOCBY&statusId=17041&limit=100`;
  for(let pageIndex=0;pageIndex<MAX_HISTORY_PAGES;pageIndex++){
    const offset=pageIndex*100;
    try{
      const page=get(`${path}&offset=${offset}`);
      if(!Array.isArray(page.documents)||!Number.isSafeInteger(page.total)||page.total<0)break;
      documents.push(...page.documents);
      if(offset+page.documents.length>=page.total)return {documents,complete:true};
      if(page.documents.length!==100)break;
    }catch(error){
      if(!Number.isInteger(error.status))throw error;
      break;
    }
  }
  return {documents,complete:false};
}

export function analyzeFinancialTurn(get, root, scenario, state) {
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

  const balances = [], failedAccounts = [], bookBalances = new Map();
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
  const {documents,complete:historyRead}=balances.length?readExecutedHistory(get,root):
    {documents:[],complete:accountIds.length===0};
  let data;
  try {
    data = normalizeMockBankSnapshot({ asOf, profile, balances, documents });
  } catch (error) {
    if (!(error instanceof FinancialError) || error.code !== 'MISSING_BALANCE') throw error;
    data = normalizeFinancialData({ asOf, clientId: String(profile.id), accounts: [] });
  }
  const workspace=state&&scenario.query!=='maximum'?appendWorkspaceObligations(data,state,profile):null;
  if(workspace)data=workspace.data;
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
  if(workspace&&(workspace.sources.length||scenario.crmScenarioDate)){
    const events=workspace.events.filter(event=>event.currency===scenario.currency&&event.date<=scenario.endDate);
    const pipeline=scenario.currency==='BYN'&&scenario.crmScenarioDate<=scenario.endDate?potentialCrmReceipts(state):null;
    const crm=pipeline?.rows.map(row=>({...row,date:scenario.crmScenarioDate}))??[];
    result.workspaceSources={excluded:workspace.excluded.length,warnings:workspace.warnings,
      sources:[...workspace.sources,...(pipeline?[pipeline.source]:[])],
      crmExcluded:pipeline?.excluded??0,
      accountsWithoutAllocation:events.filter(event=>!event.accountId).length,
      obligations:events.map(({sourceTitle,status,date,amount,currency,direction,accountId})=>
        ({sourceTitle,status,date,amount,currency,direction,unallocated:!accountId}))};
    if((workspace.sources.length||crm.length)&&!result.missingData.includes('matchingCurrencyAccounts')&&
        !failedAccounts.length&&scenario.accountStrategy!=='specific'&&
        !data.accounts.some(account=>account.currency===scenario.currency&&account.balance==null)){
      const options={currency:scenario.currency,endDate:scenario.endDate,includeUnassigned:true,operations:[]};
      if(scenario.amountMinor>0)options.operations.push({id:'workspace-chat-what-if',accountId:null,currency:scenario.currency,
        amount:scenario.amountMinor,date:scenario.date,direction:'out'});
      const baseline=forecastCashflow(data,options);
      const aggregate=crm.length?forecastCashflow(data,{...options,operations:[...options.operations,...crm]}):baseline;
      const gap=detectCashGaps(aggregate);
      result.aggregate={initial:aggregate.initialBalance,final:aggregate.finalBalance,minimum:aggregate.minimumBalance,
        gapDate:gap.firstNegativeDate??(aggregate.minimumBalance<0?data.asOf:null),
        deficit:Math.max(gap.maxDeficit??0,-aggregate.minimumBalance),daily:aggregate.daily.map(({date,balance})=>({date,balance})),
        scheduledOut:add(...events.filter(e=>e.direction==='out').map(e=>e.amount)),
        scheduledIn:add(...events.filter(e=>e.direction==='in').map(e=>e.amount)),
        ...(crm.length&&{crmScenarioIn:add(...crm.map(e=>e.amount)),crmScenarioDate:scenario.crmScenarioDate,
          crmSource:pipeline.source.title,baselineFinal:baseline.finalBalance,baselineMinimum:baseline.minimumBalance})};
    }
  }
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
  if(/источник|откуда.*данн/u.test(text)&&result.workspaceSources?.sources?.length){
    const cited=result.workspaceSources.sources.map(source=>source.title).join(', ');
    return 'Использованы доступные остатки и исполненные документы банка. Подключённые источники: '+cited+'.'+
      (result.workspaceSources.excluded?' Строк с неполными данными исключено: '+result.workspaceSources.excluded+'.':'')+
      (result.missingData.length?' Часть будущих расходов или поступлений неизвестна.':'');
  }
  if(/кассов|разрыв|дефицит/u.test(text)&&result.aggregate){
    const {gapDate,deficit,minimum}=result.aggregate;
    const evidence=result.workspaceSources.obligations.filter(row=>row.direction==='out'&&(!gapDate||row.date<=gapDate)).slice(0,5)
      .map(row=>row.sourceTitle+' — '+format(row.amount)+' к '+formatDisplayDate(row.date)).join('; ');
    return (gapDate?'Общий дефицит ожидается с '+formatDisplayDate(gapDate)+' и достигает '+format(deficit)+'.':
      'По учтённым данным общего разрыва нет. Минимальный остаток — '+format(minimum)+'.')+
      (evidence?' Источники расчёта: '+evidence+'.':'')+' Нераспределённые обязательства учтены только в общем прогнозе.';
  }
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
  const overall=result.aggregate;
  const aggregateText=overall?(overall.crmScenarioIn?'Условный общий прогноз на ':'Общий прогноз на ')+formatDisplayDate(result.endDate)+' — '+format(overall.final)+'.'+
    (overall.gapDate?' Возможен общий дефицит с '+formatDisplayDate(overall.gapDate)+'.':''):'';
  const workspace=result.workspaceSources;
  const workspaceExplanation=[
    workspace?.accountsWithoutAllocation&&(overall?
      'Операции без счёта учтены в общем прогнозе без распределения по счетам.':
      'Операции без счёта доступны только для общего прогноза.'),
    workspace?.warnings.length&&'Есть записи, требующие сверки. Неоднозначные совпадения оставлены отдельными.',
    workspace?.excluded&&'Исключено строк с неполными или неподтверждёнными данными: '+workspace.excluded+'.',
    workspace?.crmExcluded&&'Исключено неполных строк CRM: '+workspace.crmExcluded+'.',
  ].filter(Boolean).join(' ');
  const crmHint=scenario.crmScenarioDate?(overall?.crmScenarioIn?
    'Если открытые сделки «'+overall.crmSource+'» на '+format(overall.crmScenarioIn)+' поступят '+
      formatDisplayDate(overall.crmScenarioDate)+', выполнится условие сценария.':
    'Сценарную выручку CRM пока невозможно оценить по доступным данным.'):'';
  const main=overall?.gapDate&&result.requestedAmount>0?
    'После покупки возможен общий дефицит. Проверьте обязательства до выбора счёта.':content;
  const message=[main,aggregateText,crmHint].filter(Boolean).join(' ');
  const reason = why+' Остаток после покупки рассчитан от прогнозного начала дня. Движения внутри дня могут изменить результат.';
  return { content:message, reason, why, card: { kind: 'analysis', title, rows,
    explanation:[explanation,workspaceExplanation].filter(Boolean).join(' '), comparison: result } };
}
