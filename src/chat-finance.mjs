import {MIN_HISTORY} from './analytics/forecast.mjs';
import { asOf, amounts, money } from '../bank.mjs';
import { compareAccounts } from './account-comparison.mjs';
import { normalizeMockBankSnapshot } from './analytics/mock-bank-adapter.mjs';
import { normalizeFinancialData } from './analytics/normalize.mjs';
import { FinancialError, add, shiftDay, daysBetween } from './analytics/shared.mjs';
import {forecastCashflow,detectCashGaps} from './analytics/index.mjs';
import {appendWorkspaceObligations,potentialCrmReceipts} from './business-financial-sources.mjs';
import { financialNarrative,formatDisplayDate } from './finance-response.mjs';
import {isEvidenceQuestion} from './conversation.mjs';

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
    const historyFrom = historyRead ? profile.demoExpenseHistoryFrom : undefined;
    data = normalizeMockBankSnapshot({
      asOf, profile, balances, documents,
      ...(historyFrom && {historyFrom,historyTo:shiftDay(asOf,-1),outgoingComplete:true}),
    });
  } catch (error) {
    if (!(error instanceof FinancialError) || error.code !== 'MISSING_BALANCE') throw error;
    data = normalizeFinancialData({ asOf, clientId: String(profile.id), accounts: [] });
  }
  const workspace=state&&scenario.query!=='maximum'?appendWorkspaceObligations(data,state,profile):null;
  if(workspace)data=workspace.data;
  if(scenario.intent==='dailyExpense'){
    if(failedAccounts.length||!balances.some(b=>b.currency.alphaCode===scenario.currency))
      throw new FinancialError('MISSING_BALANCE','Недостаточно данных об остатках в выбранной валюте для ежедневного прогноза.');
    const accountId=scenario.accountStrategy==='specific'?accountIds[0]:undefined;
    const days=daysBetween(scenario.date,scenario.endDate)+1;
    const operations=Array.from({length:days},(_,i)=>({
      id:'daily-spend:'+i,date:shiftDay(scenario.date,i),accountId:accountId??null,currency:scenario.currency,
      amount:scenario.amountMinor,direction:'out',
    }));
    const available={...data,accounts:data.accounts.map(a=>({...a,balance:a.availableBalance??a.balance}))};
    const forecast=forecastCashflow(available,{accountId,currency:scenario.currency,endDate:scenario.endDate,
      includeUnassigned:!accountId,knownOnly:true,operations});
    const gap=detectCashGaps(forecast);
    const total=add(...operations.map(op=>op.amount));
    return {currency:scenario.currency,days,total,opening:forecast.initialBalance,final:forecast.finalBalance,
      firstGap:gap.firstNegativeDate,minimum:forecast.minimumBalance,income:forecast.expectedIncome,
      obligations:add(forecast.expectedExpenses,-total),sources:workspace?.sources.map(s=>s.title)??[],
      incomplete:!historyRead||Boolean(workspace?.excluded.length||workspace?.warnings.length),
      unallocated:Boolean(accountId&&data.obligations.some(row=>row.accountId==null&&row.currency===scenario.currency&&row.date<=scenario.endDate)),
      daily:forecast.daily.map(({date,balance})=>({date,balance:balance/100}))};
  }
  const result = compareAccounts({
    data, accountIds, currency: scenario.currency, amountMinor: scenario.amountMinor ?? 0,
    date: scenario.date, endDate: scenario.endDate, strategy: scenario.accountStrategy, query: scenario.query,
    failedAccounts, reserve:scenario.reserveMinor ?? 0, allowIncomplete:false,
  });
  result.inputCoverage={
    executedDocumentCount:documents.length,acceptedTransactionCount:data.transactions.length,
    outgoingHistoryComplete:data.coverage.expensesComplete,
    futureObligationsComplete:data.coverage.obligationsComplete,incomeHistoryComplete:data.coverage.incomeComplete,
  };
  const history=data.transactions.map(row=>row.executionDate).sort();
  result.evidence={method:'daily_cashflow',asOf,historyRead,observedFrom:history[0],observedThrough:history.at(-1),
    usedBalances:balances.length,recurrences:result.accountComparisons.some(row=>row.assumptions.some(a=>a.code==='EXPECTED_RECURRING'&&a.seriesIds.length)),
    historyRate:result.accountComparisons.some(row=>row.assumptions.some(a=>a.code==='HISTORICAL_EXPENSE_RATE'))};
  const pipeline=state&&scenario.currency==='BYN'&&scenario.crmScenarioDate<=scenario.endDate?potentialCrmReceipts(state):null;
  if(workspace&&(workspace.sources.length||scenario.crmScenarioDate)){
    const events=workspace.events.filter(event=>event.currency===scenario.currency&&event.date<=scenario.endDate);
    result.workspaceSources={excluded:workspace.excluded.length,warnings:workspace.warnings,
      sources:[...workspace.sources,...(pipeline?[pipeline.source]:[])],
      crmExcluded:pipeline?.excluded??0,
      accountsWithoutAllocation:events.filter(event=>!event.accountId).length,
      obligations:events.map(({sourceTitle,status,date,amount,currency,direction,accountId})=>
        ({sourceTitle,status,date,amount,currency,direction,unallocated:!accountId}))};
  }
  if((result.workspaceSources||scenario.showProjection)&&!result.missingData.includes('matchingCurrencyAccounts')&&
        !failedAccounts.length&&scenario.accountStrategy!=='specific'&&
        !data.accounts.some(account=>account.currency===scenario.currency&&account.balance==null)){
      const crm=pipeline?.rows.map(row=>({...row,date:scenario.crmScenarioDate}))??[];
      const events=result.workspaceSources?.obligations??[];
      const options={currency:scenario.currency,endDate:scenario.endDate,includeUnassigned:true};
      const base=forecastCashflow(data,options);
      const purchase=scenario.amountMinor>0?[{id:'workspace-chat-what-if',accountId:null,currency:scenario.currency,
        amount:scenario.amountMinor,date:scenario.date,direction:'out'}]:[];
      const baseline=purchase.length?forecastCashflow(data,{...options,operations:purchase}):base;
      const aggregate=crm.length?forecastCashflow(data,{...options,operations:[...purchase,...crm]}):baseline;
      const gap=detectCashGaps(aggregate);
      result.aggregate={initial:aggregate.initialBalance,final:aggregate.finalBalance,minimum:aggregate.minimumBalance,
        withoutPurchase:base.finalBalance,
        gapDate:gap.firstNegativeDate??(aggregate.minimumBalance<0?data.asOf:null),
        deficit:Math.max(gap.maxDeficit??0,-aggregate.minimumBalance),daily:aggregate.daily.map(({date,balance})=>({date,balance})),
        scheduledOut:add(...events.filter(e=>e.direction==='out').map(e=>e.amount)),
        scheduledIn:add(...events.filter(e=>e.direction==='in').map(e=>e.amount)),
        ...(crm.length&&{crmScenarioIn:add(...crm.map(e=>e.amount)),crmScenarioDate:scenario.crmScenarioDate,
          crmSource:pipeline.source.title,baselineFinal:baseline.finalBalance,baselineMinimum:baseline.minimumBalance})};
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
  if(scenario.intent==='dailyExpense')return scenario.answer?.why??scenario.question;
  if(!scenario.result)return scenario.answer?.why??scenario.answer?.reason;
  const result=scenario.result,format=value=>moneyText(value,result.currency);
  if(isEvidenceQuestion(text)){
    const coverage=result.inputCoverage,evidence=result.evidence,workspace=result.workspaceSources;
    const range=evidence?.observedFrom&&formatDisplayDate(evidence.observedFrom,{year:true})+' — '+formatDisplayDate(evidence.observedThrough,{year:true});
    const used=workspace?.obligations.filter(row=>scenario.accountStrategy!=='specific'||!row.unallocated)??[];
    const cited=[...new Set(used.map(row=>row.sourceTitle))];
    return [
      'Метод — дневной расчёт по доступным остаткам и учтённым операциям.',
      evidence&&'Бизнес-дата '+formatDisplayDate(evidence.asOf,{year:true})+'. Проверено остатков: '+evidence.usedBalances+'.',
      coverage&&'Принято '+coverage.acceptedTransactionCount+' из '+coverage.executedDocumentCount+' полученных банковских документов.',
      range&&'Период наблюдаемой истории: '+range+'.',
      cited.length&&'Учтённые реестры: '+cited.join(', ')+'. Строк в расчёте: '+used.length+'.',
      /операци/u.test(text)&&used.length&&'Ближайшие учтённые записи: '+[...used].sort((a,b)=>a.date.localeCompare(b.date))
        .slice(0,3).map(row=>row.sourceTitle+' · '+format(row.amount)+' на '+formatDisplayDate(row.date)).join('; ')+'.',
      result.aggregate?.crmScenarioIn&&'CRM использована как условное поступление: '+format(result.aggregate.crmScenarioIn)+'.',
      evidence&&!evidence.historyRate&&'Общая экстраполяция расходов не применялась: нет достаточного непрерывного периода.',
      evidence?.recurrences&&'Регулярные операции оценены по повторениям в истории.',
      scenario.projectionVariant==='baseline'?'Этот вариант рассчитан без дополнительной покупки.':
        result.requestedAmount>0&&'Добавлен один сценарный расход '+format(result.requestedAmount)+' на '+formatDisplayDate(result.requestedDate)+'.',
      workspace?.excluded&&'Исключено строк с неполными или неподтверждёнными данными: '+workspace.excluded+'.',
      evidence?.historyRead===false&&'Банковская история получена частично или недоступна.',
      result.missingData.length&&'Часть будущих обязательств или поступлений неизвестна.',
    ].filter(Boolean).join(' ');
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
  if(query==='maximum'&&scenario.query==='maximum')return describeLimit(result,format).why;
  if(query){
    const {why,caveat}=financialNarrative({...scenario,query},result,format);
    return [why,caveat].filter(Boolean).join(' ');
  }
  if(/перенос|изменил.*дат|почему прогноз/u.test(text)&&result.accountComparisons.length&&
      result.accountComparisons.every(row=>row.baselineCashflows===0)){
    return 'В этом периоде в расчёте нет других денежных потоков. Поэтому перенос даты списания может не изменить итоговый остаток. Источники — доступные остатки и исполненные документы. Будущие обязательства и поступления могут изменить картину.';
  }
  return scenario.answer?.why??financialNarrative(scenario,result,format).why;
}

export function projectionContent(result,variant){
  const account=result.accountComparisons.length===1&&!result.unavailableAccounts.length?result.accountComparisons[0]:null;
  const baseline=result.aggregate?.withoutPurchase??account?.baselineFinalBalance;
  const active=result.aggregate?.final??account?.finalBalance;
  const format=value=>moneyText(value,result.currency);
  if(baseline==null||variant!=='baseline'&&active==null)return 'Для этого прогноза не хватает подтверждённых остатков.';
  const date=formatDisplayDate(result.endDate);
  return (variant==='baseline'||variant==='both'?'К '+date+' без покупки — '+format(baseline)+'. ':'')+
    (variant!=='baseline'?'С покупкой к '+date+' — '+format(active)+'. ':'')+
    (variant==='both'?'Разница — '+format(Math.abs(add(active,-baseline)))+'. ':'')+
    'Расчёт по одной дневной модели и учтённым обязательствам.'+
    (result.missingData.length?' Часть будущих потоков неизвестна.':'');
}

export function alternateAccount(result,selected){
  const from=selected??result.recommendedAccount;
  const options=result.accountComparisons.filter(row=>row.accountId!==from);
  if(!from||!options.length)return {content:'Не удалось определить другой проверенный счёт. Укажите последние цифры счёта.'};
  if(options.length>1)return {content:'Проверено несколько альтернатив: '+options.map(row=>suffix(row.accountId)).join(', ')+'. Какой счёт сравнить?'};
  const row=options[0],format=value=>moneyText(value,result.currency);
  const opening=row.availableBalance==null?'Доступный остаток неизвестен.':'На момент расчёта было доступно '+format(row.availableBalance)+'.';
  const effect=row.adequacy==='insufficient'&&row.usableAtStart!=null?'Для покупки не хватало '+format(add(result.requestedAmount,-row.usableAtStart))+'.':
    row.adequacy==='cash-gap'?'Прогноз показывает дефицит '+format(row.deficitAmount)+' с '+formatDisplayDate(row.deficitDate)+'.':
    row.adequacy==='sufficient'?'По учтённым операциям счёт подходит. Минимальный дневной остаток — '+format(row.minimumBalance)+'.':
    'Данных для вывода о покупке недостаточно.';
  return {account:row.accountId,content:'Счёт '+suffix(row.accountId)+'. '+opening+' '+effect+
    (row.adequacy!=='sufficient'&&result.recommendedAccount?' По этому расчёту предпочтителен '+suffix(result.recommendedAccount)+'.':'')};
}

export function describeFinancialTurn(scenario, result) {
  const format = value => moneyText(value, result.currency);
  if(scenario.intent==='dailyExpense'){
    const from=formatDisplayDate(scenario.date),end=formatDisplayDate(scenario.endDate);
    const gap=result.firstGap?'Средств не хватит. Первый день с отрицательным остатком — '+formatDisplayDate(result.firstGap)+'.':'Денег хватает на каждый день периода по учтённым данным.';
    const content='При расходе '+format(scenario.amountMinor)+' в день с '+from+' по '+end+' включительно '+
      'остаток на конец периода составит '+format(result.final)+'. '+gap;
    const reason='Доступно '+format(result.opening)+', ежедневные расходы '+result.days+' × '+format(scenario.amountMinor)+' = '+format(result.total)+
      ', обязательные списания '+format(result.obligations)+', плановые поступления '+format(result.income)+'. '+
      (result.sources.length?'Источники обязательств: '+result.sources.join(', ')+'. ':'Реестр обязательств не подключён. ')+
      'Учтены известные платежи. Других поступлений и списаний в сценарии нет.'+
      (result.unallocated?' Есть платежи без привязки к выбранному счёту; они не вошли в расчёт.':'')+
      (result.incomplete?' Часть исходных данных требует уточнения.':'');
    const rows=[['Доступно сейчас',format(result.opening)],['Ежедневные расходы',result.days+' × '+format(scenario.amountMinor)+' = '+format(result.total)],
      ['Обязательные списания',format(result.obligations)],['Плановые поступления',format(result.income)],
      ['На конец периода',format(result.final)],['Минимальный остаток',format(result.minimum)]];
    return {content,reason,why:content+' '+reason,card:{kind:'analysis',title:'Прогноз ежедневных расходов',currency:result.currency,rows,daily:result.daily,explanation:reason}};
  }
  if (scenario.query === 'maximum') return describeLimit(result,format);
  const title = scenario.query === 'gap' ? 'Прогноз кассового разрыва'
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
    ].join(' · '),
  ]);
  const {content,why,caveat}=financialNarrative(scenario,result,format);
  const explanation = [
    caveat,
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
  const reason = why+(result.requestedAmount>0?' Остаток после покупки рассчитан от прогнозного начала дня. Движения внутри дня могут изменить результат.':'');
  return { content:message, reason, why, card: { kind: 'analysis', title, rows,
    explanation:[explanation,workspaceExplanation].filter(Boolean).join(' '), comparison: result } };
}

export function describeLimitGaps(result){
  const messages=[];
  if(result.unavailableAccounts?.length)messages.push('Банк не вернул остатки по счетам '+result.unavailableAccounts.map(suffix).join(', ')+'. Повторите запрос остатков.');
  const incomplete=[];
  for(const row of result.accountComparisons){
    if(row.maximumSpend!=null)continue;
    const prefix='Счёт '+suffix(row.accountId)+': ';
    if(row.availableBalance==null){messages.push(prefix+'нужен подтверждённый доступный остаток.');continue;}
    if(row.warnings?.some(w=>w.code==='AMOUNT_OVERFLOW')){messages.push(prefix+'сумма превышает диапазон расчёта.');continue;}
    if(row.limit?.status==='insufficient-data'&&row.missingData?.includes('recentCompleteExpenseHistory')){
      incomplete.push(suffix(row.accountId)+' — '+moneyText(row.availableBalance,result.currency));
    }else messages.push(prefix+'нет достаточных данных для расчёта минимума на дату расхода.');
  }
  if(incomplete.length)messages.push('Доступные остатки известны: '+incomplete.join(', ')+
    '. Для лимита нужна подтверждённая история расходов минимум за '+MIN_HISTORY+' дней подряд до даты анализа либо полный график предстоящих обязательств. Полнота этих данных не подтверждена.');
  if(!result.accountComparisons.length&&!messages.length)messages.push('В расчёте нет счетов с подтверждённым остатком в '+result.currency+'. Проверьте выбранную валюту и счёт.');
  return messages.join(' ');
}
function describeLimit(result,format) {
  const {accountComparisons,unavailableAccounts,requestedAmount,requestedDate,endDate,reserve=0}=result;
  const title='Безопасный лимит расходов';
  const limits=accountComparisons.map(row=>{
    const label='Счёт '+suffix(row.accountId);
    if(row.limit?.status==='already-deficit')return [label,`${format(0)} · в прогнозе уже есть дефицит`];
    if(row.maximumSpend==null)return [label,'Лимит не рассчитан'];
    const parts=[format(row.maximumSpend)];
    if(row.limit?.availableCap!=null)parts.push(`доступно на дату расхода ${format(row.limit.availableCap)}`);
    if(row.limit?.date)parts.push(`минимальный остаток ${format(row.limit.minimum)} на ${formatDisplayDate(row.limit.date)}`);
    return [label,parts.join(' · ')];
  });
  limits.push(...unavailableAccounts.map(id=>['Счёт '+suffix(id),'Нет подтверждённого остатка']));
  const best=accountComparisons.filter(row=>row.maximumSpend!==null).sort((a,b)=>b.maximumSpend-a.maximumSpend)[0];
  const rows=[
    ['Дата расхода',formatDisplayDate(requestedDate)],['Горизонт',formatDisplayDate(endDate)],['Резерв после расхода',format(reserve)],
    ...(requestedAmount>0?[['Уже включённый расход',format(requestedAmount)]]:[]),...limits,
  ];
  const comparison=requestedAmount>0?'Дополнительный лимит':'Лимит расходов';
  const content=best ? `${comparison} со счёта ${suffix(best.accountId)}: ${format(best.maximumSpend)}.`
    : `${comparison} пока не рассчитан. ${describeLimitGaps(result)}`;
  const explanation='Смотрю, сколько доступно на дату расхода и сколько останется в самый напряжённый день прогноза. Из этого остатка вычитаю резерв. Счета считаю отдельно. Будущие поступления и обязательства могут изменить оценку.';
  const why=content+' '+rows.map(([label,value])=>`${label}: ${value}.`).join(' ')+' '+explanation;
  return {
    content,reason:why,why,
    card:{kind:'analysis',title,rows,explanation,comparison:{...result,reserve,limitAccount:best?.accountId??null}},
  };
}
