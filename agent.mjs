import {businessCommand,runBusiness,confirmBusiness} from './src/business-agent.mjs';
import {templateFor,templates,ensureNewTitle} from './src/business-sources.mjs';
import {instrumentIntent} from './src/instruments/planner.mjs';
import {providers} from './src/instruments/contracts.mjs';
import {randomUUID} from 'node:crypto';
import {bank,unpack,money,event,asOf,amounts,repeatableStatus,failedBankStep} from './bank.mjs';
import {validateView} from './workspace.mjs';
import {FinancialError} from './src/analytics/index.mjs';
import {explainAnalysis,projectAnalysis,runAnalysis} from './src/saldo-analysis.mjs';
import {consultModel,syntheticAgentEnabled} from './src/chat-model.mjs';
import {localModelClient} from './src/local-model-fixtures.mjs';
import {monthEnd,shiftDay} from './src/analytics/shared.mjs';
import {parseDateRange} from './src/chat-dates.mjs';
import {parseScenarioLanguage} from './src/scenario-language.mjs';
import {resolveFinancialTurn} from './src/chat-context.mjs';
import {alternateAccount,analyzeFinancialTurn,describeLimitGaps,describeFinancialTurn,explainFinancialQuestion,projectionContent} from './src/chat-finance.mjs';
import {conversationIntent,explanationRequest,paymentLookupEvidence,pastSpending,describeAnalysisContent,financeStamp,guidance} from './src/conversation.mjs';
import {localReadPlan,runReadPlan} from './src/conversation-tools.mjs';
import {closePending,issuePaymentCode,partyFields,preparePayment,showPaymentForm} from './src/payments.mjs';

export const staffColumns=templates.find(t=>t.key==='staff').columns;
const norm=s=>s.toLowerCase().replace(/ё/g,'е').replace(/[«»"“”]/g,'').trim();
const templateName=p=>p.name.replace(/^(ооо|оао|зао|руп|ип)\s+/i,'');
const moneyText=n=>money(n)+' BYN';
const yes=/^(?:да|подтверждаю(?: отправку| платеж)?|подтвердить|да,?\s+(?:подтверждаю|отправляй)|yes|confirm)[.!]?$/i;
const no=/^(?:нет|отмена|отменить|отмени(?: платеж)?|нет,?\s+(?:не отправляй|отмени)|no|cancel)[.!]?$/i;
const reset=/^(?:начн[её]м заново|начать заново|с начала|сначала)[.!]?$/iu;
const stripModelCommand=text=>text.trim().replace(/^\/(?:ai|ии)(?:\s+|$)/iu,'');
// Only fixed banking vocabulary and server-generated markers may leave the server.
// Unknown names, identifiers and free-form text remain local even on an opted-in deployment.
const modelWords=new Set((
  'а и или я мы мой моя мои мне наш на за до по с со в во к из от для не ни нет да это его этот тот '+
  'можно могу мочь будет если что где когда как какой какая какие сколько почему какой именно '+
  'купить куплю покупка покупку оборудование потрачу потратить расхода расходы расходов расход '+
  'поступление поступит поступлений смоделируй моделируй сценарий сценарии сравни сравнить '+
  'финансовый финансовые финансовых запас ликвидности насколько оценишь оцени посчитай рассчитай '+
  'обоснуй вывод обосновать объясни причину баланс остаток остатки доступно денег средства '+
  'источник источники остаткам расходы обязательство обязательства обязательств регулярные регулярный проанализируй '+
  'хватит изменение меняться прогноз дневной кассовый разрыв дефицит лимит максимум безопасный '+
  'найди искать покажи платеж платежи платежка операции операцию последнюю последний поставщику '+
  'контрагенту назначение реквизиты платежа переведи перевод перекинь перечисли оплати оплатить '+
  'оплата заплати отправь отправить подготовь подготовить создай сделай оформи повтори повторить '+
  'скопируй документ документы измените измени исправь сумму сумма суммой стоит стоить '+
  'счет счета счетов счете первым первого второго второй первый любой неважно важно выгодный '+
  'выгодного больше меньше раз раза два полторы тысячу тысячи тысяч тыс рублей рубля рубль '+
  'белорусских белорусские буны бунов сегодня завтра послезавтра вчера позавчера через день дня дней '+
  'неделю неделе месяц месяца месяце следующем текущем прошлом конце конца первом первого числа '+
  'середине пятницу понедельник вторник среду четверг субботу воскресенье позже раньше лучше '+
  'создать представление таблицу таблица сотрудник сотрудников команда персонал поля колонки '+
  'отмена отмени отменить подтверждаю подтверждение отправку проверь привет здравствуйте '+
  'три четыре пять шесть семь восемь девять десять один одного ноль десять к r byn usd eur rub '+
  'why balance forecast search yes no confirm cancel repeat transfer '+
  'январь января февраль февраля март марта апрель апреля май мая июнь июня июль июля август августа '+
  'сентябрь сентября октябрь октября ноябрь ноября декабрь декабря'
).split(' '));
const modelMarker=/^(?:(?:PARTY|DATE)_\d{1,3}|ACCOUNT|CONTACT|COMPANY|DOCUMENT_ID|LABEL|NUMBER|PURPOSE|UNKNOWN)$/u;
const analyticIntents=new Set([
  'financial_forecast','detect_recurring_payments','simulate_expense','simulate_income','compare_scenarios',
  'calculate_safe_spending','get_financial_risks','analyze_expenses'
]);
const crmRequest=/^(?:рассчитай\s+)?сценарий\s+с\s+(?:потенциальной\s+)?выручкой\s+(?:crm|bitrix24|битрикс24)(?:\s|$)/u;
const retryRequest=/^(повтори запрос|попробуй снова|retry)[.!]?$/i;
const localActions=['explain','ask','run','cancel','alternative','projection','clarify'];
const expensesFollowup=(text,session)=>session?.messages.findLast(m=>m.role==='assistant'&&m.toolEvidence)?.toolEvidence.type==='expenses'&&
  /^(?:а|теперь|тогда)\s+(?:за|в)\s/u.test(text)&&Boolean(parseDateRange(text,asOf).dateFrom);

// A noun after a lookup verb denotes a document. Only an action request opens payment intake.
const lookupVerb=/^(?:(?:пожалуйста[, ]+)|(?:можешь|можно)\s+)?(?:покажи(?:те)?|показать|найди(?:те)?|выведи(?:те)?|какие|сколько)\s+(?:мне\s+)?/u;
const historyNoun=/^(?:(?:были|все|всех|мои|моих|мой|последн[а-я]+|банковск[а-я]+)\s+)*(перевод(?:ы|ов|а)?|платеж(?:и|ей|а)?|операци(?:и|й|ю))(?=$|[\s,.?!№#])/u;
const pluralHistoryNoun=/^(?:переводы|переводов|платежи|платежей|операции|операций)$/u;
function historyRequest(s,session,client){
  const fragment=s.replace(/^(?:(?:а|теперь|тогда|только)\s+)+/u,'').replace(/[?!.]+$/u,'').trim();
  if(pastSpending(fragment))return {list:true,spent:true};
  const subject=fragment.replace(lookupVerb,'').replace(/^(?:список|история|историю)\s+/u,'');
  const noun=subject.match(historyNoun)?.[1];
  if(noun&&(subject!==fragment||pluralHistoryNoun.test(noun)))return {list:pluralHistoryNoun.test(noun)};

  const lookup=session.lastLookup;
  if(lookup?.intent!=='search')return null;
  const previous=session.messages.findLast(m=>m.role==='assistant');
  if(!previous?.historyLookup&&previous?.card?.kind!=='found'&&previous?.card?.title!=='История операций')return null;
  const date=parseDateRange(fragment,asOf);
  const dateRefinement=/^(?:за |с |до |по |в |на |сегодня|вчера|позавчера|\d)/u.test(fragment)&&(date.dateFrom||date.dateTo||date.error);
  const partyText=fragment.replace(/^(?:по|для|от|к|у)\s+/u,'');
  const partyRefinement=matchParty(partyText,client.counterparties).some(p=>
    partyText===norm(p.name)||partyText===p.unp||!partyText.includes(' '));
  const accountRefinement=/^(?:по |на |со? )?счет(?:а|е|у)?\s+[•*№]?\s*(?:by[\da-z]+|\d{4,})$/u.test(fragment);
  if(dateRefinement||partyRefinement||accountRefinement)return {list:lookup.list,spent:lookup.spent,previous:lookup};
  return null;
}
// A generic verb, a date or a prior banking conversation cannot by itself authorize a bank lookup.
function bankingSubject(text){
  return /(?<![\p{L}\p{N}_])(?:финанс[а-я]*|ликвидност[а-я]*|деньг[а-я]*|денег|средств[а-я]*|банк[а-я]*|баланс(?:а|е|у|ом|ы|ов)?|остат(?:ок|к[а-я]*)|плат[её]ж[а-я]*|оплат[а-я]*|контрагент[а-я]*|расход[а-я]*|потра[тч][а-я]*|обязательств[а-я]*|поступлен[а-я]*|кассов[а-я]*|бюджет[а-я]*|транзакц[а-я]*|реквизит[а-я]*|рубл[а-я]*|byn|usd|eur|rub|balance|funds|payments?|expenses?|cashflow|money|income|liquidity|account|party_\d+)(?![\p{L}\p{N}_])/iu.test(text)||
    /(?:на|со|по)\s+счет(?:ах|ам|е|у|а)?(?!\p{L})/u.test(text);
}
const bankingShortcut=/^(?:(?:покажи|рассчитай)\s+)?(?:прогноз(?: на (?:неделю|месяц))?|история операций|сколько доступно|повтори(?: его| этот)?|forecast|last payment)[.!? ]*$/u;
function classify(s,client) {
  const subject=bankingSubject(s);
  const knownParty=()=>matchParty(s,client.counterparties).length>0;
  if (/почему|объясни|основани|why|explain/.test(s)&&(subject||/^(?:почему|объясни|why|explain)(?: так| это| вывод)?[?.! ]*$/u.test(s))) return 'why';
  if (/повтори|повторить|повторный|repeat/.test(s)&&(subject||bankingShortcut.test(s)||knownParty())) return 'repeat';
  if (/прогноз|хватит|останется|forecast|afford|cash.?flow/.test(s)&&(subject||bankingShortcut.test(s))) return 'forecast';
  if (/представлен|создай таблиц|сотрудник|персонал|команду|управлять|страниц|view|staff|employees/.test(s)) return 'view';
  if (/^(?:сделай|оформи|создай) перевод[.!? ]*$/u.test(s)||/оплати|заплати|создай плат|pay\b|transfer|send money/.test(s)) return 'pay';
  if (/переве|перевод|отправь|подготовь/.test(s)&&(subject||knownParty()||/^(?:переведи|отправь)\s+\d+(?:[.,]\d+)?[.!? ]*$/u.test(s))) return 'pay';
  if ((subject&&/баланс|остат[ок]|на счет|balance/.test(s))||
      /^(?:сколько\s+(?:сейчас\s+)?(?:денег|средств)(?:\s+доступно)?|сколько\s+доступно|покажи\s+доступные\s+средства)[\s?.!]*$/u.test(s)) return 'balance';
  if (/операци|плат[её]ж|расход|last payment/.test(s)||/^(?:покажи )?(?:историю|история|поиск)[.!? ]*$/u.test(s)) return 'search';
  if (/найди|поиск|истори|search|find/.test(s)&&(subject||knownParty())) return 'search';
  return 'unknown';
}
function matchParty(text,parties) {
  return parties.filter(p=>{
    const word=norm(templateName(p));
    const stem=word.length>3 ? word.replace(/[а-я]$/u,'') : word;
    return text.includes(norm(p.name)) || text.split(/[^а-яa-z0-9-]+/u).some(w=>w===word || (stem.length>=3&&w.startsWith(stem)&&w.length<=word.length+2)) || (p.unp&&text.includes(p.unp));
  });
}
// Card actions select an exact document and do not need a model-supplied recipient or period.
const repeatByNumber=/^повтори(?: последний)? плат[её]ж(?: [^№#]+)?\s*[№#]\s*\d+[.!]?$/iu;
const explicitPurpose=/(?:назначение(?: платежа)?|за что)\s*[:—-]?\s*(.+)$/iu;
const shortPurpose=/\s(?:за\s+(?:товар|услуг|работ|аренд|поставк|сырь|материал|упаковк|закупк)\S*|по\s+(?:договор|счет)\S*)(.*)$/iu;
const obviousTask=/^(?:найди|покажи|баланс|прогноз|почему|объясни|переведи|повтори|создай|сравни)(?:\s|[?.!]|$)/iu;
const purposeAnswer=(text,session)=>session?.slots?.needPurpose&&!obviousTask.test(text)&&!yes.test(text)&&!no.test(text);
const accountReference=text=>text.match(/(?:сч[её]т[а-я]*\s*(?:номер\s+)?[•*№]?\s*)(by\d{2}[a-z0-9]+|\d{4,})/iu)?.[1].toUpperCase();
function paymentPurpose(text) {
  const explicit=text.match(explicitPurpose)?.[1];
  const short=text.match(shortPurpose)?.[0].trim();
  const generic=/(?:подготовь|оформи|оплат|перекинь|переведи|перечисли|заплати)/iu.test(text)
    ? text.match(/\s(за\s+[\p{L}].+)$/iu)?.[1]:undefined;
  const date=generic?parseDateRange(generic,asOf):{};
  return explicit||short||(!date.dateFrom&&!date.dateTo&&!date.error?generic:undefined);
}

export async function interpretIntent(text,client,session,state,localModelTest=false) {
  text=stripModelCommand(text);
  if(instrumentIntent(text))return null;
  const s=norm(text);
  const conversation=conversationIntent(s);
  if(explanationRequest(s)||pastSpending(s)||repeatByNumber.test(s)||crmRequest.test(s)||businessCommand(text,state,session)||localReadPlan(s,conversation)||expensesFollowup(s,session)||
      conversation&&conversation!=='greeting'&&conversation!=='evidence'||conversation==='evidence'&&!session?.financialScenario)return null;
  const previous=session?.financialScenario;
  if(previous){
    const local=resolveFinancialTurn({text:s,previous,patch:parseScenarioLanguage(s,{asOf,previous}),localIntent:classify(s,client),asOf});
    if(localActions.includes(local?.action))return null;
  }
  const parties={};
  const matched=matchParty(s,client.counterparties);
  for(const [index,party] of matched.entries())parties[`PARTY_${index+1}`]=party.unp;
  let message=text.replace(/[\p{L}\p{N}_]+/gu,word=>modelMarker.test(word)?'⟦⟧':word);
  if(purposeAnswer(s,session))message='PURPOSE';
  else {
    const purpose=paymentPurpose(message);
    if(purpose)message=message.replace(purpose,'PURPOSE');
    const companyParts=new Set(client.profile.name.split(/[\s«»"“”]+/u).filter(word=>word.length>=3).map(norm));
    const partyParts=matched.map(party=>norm(templateName(party)).split(/\s+/u));
    message=message.replace(/[\p{L}\d-]+/gu,word=>{
      if(companyParts.has(norm(word)))return 'COMPANY';
      const index=matched.findIndex((party,i)=>partyParts[i].includes(norm(word))||matchParty(norm(word),[party]).length);
      return index<0?word:`PARTY_${index+1}`;
    });
    message=message.replace(/\b[^\s@]+@[^\s@]+\.[^\s@]+\b/gu,'CONTACT')
      .replace(/\b(?:BY\d{2}[A-Z0-9]+|[A-Z]{4}BY[A-Z0-9]{2,5})\b/giu,'ACCOUNT')
      .replace(/([№#]\s*)\d+/gu,'$1DOCUMENT_ID')
      .replace(/«[^»]+»|“[^”]+”|"[^"]+"/gu,value=>value.match(/PARTY_\d+/u)?.[0]??'LABEL')
      .replace(/\b(?:\d{4}-\d{2}-\d{2}|\d{1,2}\.\d{1,2}\.\d{2,4}|\d{1,2}\/\d{1,2}\/\d{2,4})\b/gu,'DATE');
    let dateIndex=0;
    message=message.replace(/\bDATE\b/gu,()=>`DATE_${++dateIndex}`)
      .replace(/(?<![\p{L}\d_])\d+(?:[ \u00a0]\d{3})*(?:[.,]\d+)?/gu,'NUMBER');
  }
  message=message.replace(/[\p{L}\p{N}_]+|⟦⟧|[^\p{L}\p{N}_\s,.!?]/gu,word=>
    modelMarker.test(word)||modelWords.has(norm(word))||/^[,.!?]$/u.test(word)?word:' UNKNOWN ')
    .replace(/\s+/gu,' ').trim();
  const financial=bankingSubject(message)||bankingShortcut.test(s);
  // Preserve purpose/confirmation handling and explanations, but never let an unrelated
  // utterance become a read plan just because only UNKNOWN markers survived masking.
  const contextOnly=conversation==='greeting'||yes.test(s)||no.test(s)||message==='PURPOSE'||
    /^(?:обоснуй вывод|объясни причину)[?.! ]*$/u.test(s)||session?.pending&&/отправить|подтверждаю/u.test(s);
  if(!financial&&!contextOnly)return null;
  const context={
    pending:session?.pending?.kind, waitingFor:session?.slots?.needPurpose?'payment_purpose'
      :session?.financialScenario?.missing?.[0]??session?.analysisRequest?.code??session?.slots?.intent,
    previousTask:session?.financialScenario?.intent??session?.retryModel?.intent
      ??(session?.lastLookup?'search':session?.lastScenario?'simulation':undefined)
  };
  const summarize=client===localModelClient&&syntheticAgentEnabled(localModelTest)?plan=>{
    const isolated=structuredClone(state);
    const ctx={client,state:isolated,sid:null};
    const root='/api/v1/clients/'+client.profile.id;
    return runReadPlan(plan,{ctx,text:s,root,get:path=>bank(ctx,'GET',path)})
      .map(({tool,error,partial})=>({tool,available:!error,partial:Boolean(partial)}));
  }:undefined;
  const parsed=await consultModel({message,asOf,context},parties,localModelTest,financial?summarize:undefined);
  if(financial||!parsed)return parsed;
  return {...parsed,plan:undefined,phrasing:undefined,intent:['why','confirm','cancel','followup'].includes(parsed.intent)?parsed.intent:'unknown'};
}
function amountIn(s,party) {
  const clean=(party?s.replaceAll(party.unp,''):s).replace(/(?:№|#)\s*\d+|\d{2}\.\d{2}\.\d{4}|\d{4}-\d{2}-\d{2}/g,'').split(/назначение|за что/)[0];
  const found=clean.match(/(?:^|[^\d.-])(-?\d+(?:[ \u00a0]\d{3})*(?:[.,]\d+)?)(?=\s*(?:byn|руб|бел|р\.|$))/i) ||
    clean.match(/(?:на сумму|сумм[ау]|переведи|оплати|заплати|pay|transfer)\s+(-?\d+(?:[.,]\d+)?)/i);
  if(!found)return undefined;
  const raw=found[1].replace(/\s/g,'').replace(',','.');
  return /^\d+(\.\d{1,2})?$/.test(raw)&&Number(raw)>0&&Number(raw)<=1e10?Number(raw):null;
}
function viewProposal(text){
  if(/создай\s+таблицу закупок\s+с\s+суммой/iu.test(text)&&/датой оплаты/iu.test(text)&&/валютой/iu.test(text)&&/статусом/iu.test(text)){
    return {title:'Закупки',columns:['Товар','Сумма','Дата оплаты','Валюта','Статус оплаты'],layout:{type:'table'}};
  }
  const template=templateFor(text);
  const fields=text.match(/(?:колонк\S*|полями|поля|columns)\s*[:—-]?\s*(.+)$/i);
  const title=text.match(/[«“"]([^»”"]+)[»”"]/)?.[1] || text.split(/\s+(?:с колонк|с полями|поля|columns)/i)[0].replace(/^.*?(?:представление|таблицу|доску|календарь|view|управлять)\s*/i,'').replace(/[.!?]+$/,'').trim();
  const columns=fields?[...new Set(fields[1].split(/[,;]/).map(x=>x.trim().slice(0,48)).filter(Boolean))].slice(0,10):template?.columns??['Название','Статус','Заметка'];
  const layout=!fields&&template?template.layout:/доск|kanban|board/iu.test(text)?{type:'board',column:columns.find(c=>/статус|этап|stage|status/i.test(c))??columns[0]}:
    /календар|agenda/iu.test(text)&&columns.some(c=>/срок|дата|date/i.test(c))?{type:'agenda',column:columns.find(c=>/срок|дата|date/i.test(c))}:{type:'table'};
  return {template:!fields?template?.key:undefined,title:(template&&!/[«“"]/.test(text)?template.title:title||'Моя таблица').slice(0,70),columns,layout};
}
export function runAgent(ctx,session,input,expected,model) {
  const {client,state,sid}=ctx;
  let text=stripModelCommand(input),s=norm(text);
  const root='/api/v1/clients/'+client.profile.id;
  const call=(method,path,body)=>bank(ctx,method,path,body);
  const get=path=>call('GET',path);
  const answer=(content,reason,card)=>{
    session.reason=reason;
    const evidence=['analysis','businessReport','businessQuery','balance','forecast','found'].includes(card?.kind);
    return {role:'assistant',content,reason,card,trace:[...ctx.trace],...(evidence&&{toolEvidence:{type:card.kind,text:reason}})};
  };
  if(model?.instrumentReply){
    if(session.pending?.kind==='payment')session.confirmFromCard=session.pending.id;
    const {content,card}=model.instrumentReply;
    if(card.kind==='installedInstrument')return answer(content,card.steps.join(' → ')+'. Генератор: '+card.planner+'.',card);
    return answer(content,'Запрос выполнен в контексте подключений этого браузера. Источник, период и отбор доступны в результате.',card);
  }
  const followupExplanation=explanationRequest(s);
  if(followupExplanation==='reason'||/^(?:почему|объясни|why)/iu.test(text)){
    const previous=session.messages.findLast(m=>m.role==='assistant');
    if(previous?.card?.kind==='instrumentAnswer')return answer('Расчёт использует тот же снимок API, что и предыдущий ответ.',previous.reason,{...previous.card,explain:true});
  }
  if(followupExplanation)return explainPrevious(followupExplanation);
  const instrument=instrumentIntent(text);
  if(instrument){
    if(session.pending?.kind==='payment')session.confirmFromCard=session.pending.id;
    const label=providers[instrument]?.name??'Свой API';
    return answer('Какое представление создать для '+label+'? В форме можно уточнить показатели, группировку и действия, затем проверить результат на данных.',
      'Saldo читает доступные операции API и проверяет план представления по полям источника. Ключи вводятся отдельно.',{kind:'instrumentSetup',provider:instrument,brief:text});
  }
  function explainPrevious(kind){
    const previous=session.messages.findLast(m=>m.role==='assistant');
    if(!previous)return answer('Пока нет результата для объяснения. Задайте вопрос о платеже или расчёте.','В этом диалоге ещё нет ответа.');
    const comparison=previous.card?.comparison;
    const financial=comparison||(session.financialScenario?.intent==='dailyExpense'&&previous.card?.kind==='analysis');
    const why=previous.explanationContext?.why||paymentLookupEvidence(previous)||(financial&&session.financialScenario?.answer?.why)||previous.reason||previous.toolEvidence?.text||previous.content;
    const limitGaps=comparison&&Object.hasOwn(comparison,'reserve')?describeLimitGaps(comparison):'';
    const clarification=!previous.card||previous.card.kind==='paymentForm';
    const details=clarification&&previous.content!==why?previous.content+' '+why:why;
    const gaps=previous.explanationContext?.gaps||limitGaps||previous.dataGaps||details;
    return {...answer(kind==='gaps'?gaps:why,'Объяснение основано на предыдущем ответе.'),
      explanationContext:{why,gaps},historyLookup:previous.historyLookup||previous.card?.kind==='found'||previous.card?.title==='История операций'};
  }
  const pending=session.pending;
  if(no.test(s)&&(session.businessEntry||session.businessNaming)&&!pending){
    session.businessEntry=null;session.businessDraft=null;session.businessNaming=false;
    return answer('Ввод отменён.','Изменения не сохранены.');
  }
  const history=historyRequest(s,session,client);
  const previous=session.financialScenario;
  const retry=retryRequest.test(s);
  const conversation=conversationIntent(s);
  const localPlan=!history&&localReadPlan(s,conversation);
  const businessTask=!history&&!retry&&!localPlan&&businessCommand(text,state,session);
  const localIntent=history?'search':classify(s,client);
  const patch=parseScenarioLanguage(s,{asOf,previous});
  const relatedConfirmation=pending&&String(ctx.confirmationTarget??'')===String(pending.id);
  const returnToFinance=/^(?:вернемся|вернись|вернуться)\s+к\s+(?:покупк|расчет|сценар)/u.test(s)&&session.financialReturn;
  if(crmRequest.test(s)&&(!patch.date||patch.date<asOf))return answer('Укажите дату сценарного поступления, например «Сценарий с выручкой CRM 10 декабря».','Открытым сделкам нужна явно заданная дата для сценария.');
  const crmTurn=crmRequest.test(s)?{action:'run',scenario:{goal:'Сценарная выручка CRM',intent:'liquidity',
    currency:'BYN',date:asOf,endDate:patch.date>monthEnd(asOf)?patch.date:monthEnd(asOf),crmScenarioDate:patch.date,
    accountStrategy:'all',query:'compare'}}:null;
  const turn=history?(previous?{action:'clear'}:null):crmTurn??(businessTask||relatedConfirmation&&(yes.test(s)||no.test(s)) ? null
    : returnToFinance ? (returnToFinance.result?{action:'resume',scenario:returnToFinance}
      : {action:'ask',scenario:returnToFinance,question:returnToFinance.question??'Уточните параметры покупки.'})
    : retry&&previous ? {action:'run',scenario:{...previous}}
      : resolveFinancialTurn({text:s,previous,patch,localIntent,modelIntent:model?.intent,asOf}));
  if(turn?.action==='cancel'||reset.test(s)) {
    session.financialScenario=null;
    session.financialReturn=null;
    session.lastScenario=null;
    session.analysisRequest=null;
    session.slots=null;
    session.lastLookup=null;
    session.lastRow=null;
    if(reset.test(s)){
      session.businessEntry=null;session.businessDraft=null;session.businessNaming=false;session.lastQuery=null;
    }
    session.retry=null;
    session.retryModel=null;
    if(pending&&reset.test(s)) {
      event(state,sid,'action.cancelled',{target:pending.id});
      closePending(state,session);
    }
    return answer('Сценарий закрыт.','Активный сценарий и уточнения сброшены.');
  }
  if(turn?.action==='clear')session.financialScenario=null;
  if(turn?.action==='resume'){
    const scenario=turn.scenario;
    const display=describeFinancialTurn(scenario,scenario.result);
    session.financialScenario=scenario;
    return answer('Последний сохранённый расчёт. '+display.content,display.reason,display.card);
  }
  if(turn?.action==='explain') {
    return answer(previous.question??explainFinancialQuestion(previous,s)??'Сначала завершите расчёт.',
      'Основание сохранено в текущем сценарии.');
  }
  if(turn?.action==='clarify')return answer(turn.question,'Текущий сценарий сохранён.');
  if(turn?.action==='alternative'){
    const stamp=financeStamp(client,state);
    try {
      const reusable=previous.result&&previous.snapshotStamp===stamp&&
        (previous.accountStrategy!=='specific'||previous.fullAccountComparison);
      const scenario=reusable?previous:{...previous,accountStrategy:'all',accountOrdinal:null,accountHint:null};
      const result=reusable?previous.result:analyzeFinancialTurn(get,root,scenario,state);
      const current=previous.selectedAccount??(previous.accountStrategy==='specific'?previous.result?.accountComparisons[0]?.accountId:undefined);
      const alternative=alternateAccount(result,current);
      const display=describeFinancialTurn(scenario,result);
      session.financialScenario={...scenario,result,snapshotStamp:stamp,fullAccountComparison:true,
        ...(alternative.account&&{selectedAccount:alternative.account,accountStrategy:'specific',
          accountOrdinal:client.profile.accounts.indexOf(alternative.account)+1,accountHint:null}),
        answer:{reason:display.reason,why:display.why}};
      return answer(alternative.content,reusable?'Использован сохранённый расчёт. '+display.reason:display.reason,display.card);
    }catch(error){
      if(!(error instanceof FinancialError)&&!Number.isInteger(error.status))throw error;
      return answer('Не удалось проверить альтернативные счета. Повторите расчёт.','Доступные данные не подтверждены.');
    }
  }
  if(turn?.action==='ask') {
    session.financialScenario={...(previous?.goal===turn.scenario.goal&&{result:previous.result,answer:previous.answer}),
      ...turn.scenario,question:turn.question};
    session.analysisRequest=null;
    session.slots=null;
    return answer(turn.question,'Для расчёта нужно уточнить указанный параметр.');
  }
  if(turn?.action==='run'||turn?.action==='projection') {
    const {result:oldResult,answer:oldAnswer,...scenario}=turn.scenario;
    session.financialScenario=scenario;
    session.analysisRequest=null;
    session.slots=null;
    try {
      const forecastStarted=performance.now(),bankBefore=ctx.timing?.bank??0;
      const result=analyzeFinancialTurn(get,root,{...scenario,showProjection:turn.action==='projection'},state);
      if(ctx.timing)ctx.timing.finance=Math.max(0,performance.now()-forecastStarted-(ctx.timing.bank-bankBefore));
      const displayStarted=performance.now();
      const display=describeFinancialTurn(scenario,result);
      if(ctx.timing)ctx.timing.response=performance.now()-displayStarted;
      const {amountMinor,currency,date,endDate,accountStrategy,accountHint,accountOrdinal,goal,intent}=scenario;
      const initialPlan=previous?.goal===goal?previous.initialPlan:undefined;
      session.financialScenario={...scenario,result,snapshotStamp:financeStamp(client,state),
        ...(intent==='purchase'&&{initialPlan:initialPlan??{amountMinor,currency,date,endDate,accountStrategy,accountHint,accountOrdinal,goal,intent}}),
        answer:{reason:display.reason,why:display.why}};
      if(turn.action==='projection'){
        const content=projectionContent(result,turn.variant);
        const row=result.accountComparisons.length===1&&!result.unavailableAccounts.length?result.accountComparisons[0]:null;
        const baseline=result.aggregate?.withoutPurchase??row?.baselineFinalBalance;
        const active=result.aggregate?.final??row?.finalBalance;
        display.card.projection={variant:turn.variant,baseline,active,currency};
        session.financialScenario.projectionVariant=turn.variant;
        session.financialScenario.answer={why:content,reason:content};
        return answer(content,display.reason,display.card);
      }
      return answer(display.content,display.reason,display.card);
    } catch(error) {
      if(!(error instanceof FinancialError)&&!Number.isInteger(error.status))throw error;
      const question=error instanceof FinancialError?error.message:'Банковский сервис временно недоступен. Повторите запрос.';
      const missing=error.code==='UNKNOWN_ACCOUNT'?['account']:undefined;
      session.financialScenario={...scenario,question,missing};
      return answer(question,failedBankStep(ctx.trace)||question);
    }
  }
  if(yes.test(s)||no.test(s)){
    if(previous&&yes.test(s)&&!relatedConfirmation)return answer('Продолжим финансовый сценарий. Уточните, что пересчитать.','Сценарий использует только чтение данных.');
    if(!pending || (expected!=null && String(expected)!==String(pending.id)))return answer('Этот запрос на подтверждение уже закрыт.','Действующего черновика для этого подтверждения нет.');
    if(yes.test(s)&&session.confirmFromCard===pending.id&&String(ctx.confirmationTarget??'')!==String(pending.id)){
      return answer('Для отправки подтвердите сумму и получателя на карточке платежа.','После просмотра другого отчёта нужно выбрать конкретный черновик.');
    }
    if(no.test(s)){
      event(state,sid,'action.cancelled',{target:pending.id});closePending(state,session);
      if(pending.kind==='entry'){session.businessDraft=null;session.businessEntry=null;}
      return answer('Отменено.','Вы отклонили предложение. Отправки или создания представления не было.');
    }
    if(['entry','source','linked','extend','view','viewChange','financialRegistry'].includes(pending.kind)&&!relatedConfirmation&&
        session.messages.at(-2)?.card?.id!==pending.id){
      return answer('Подтвердите изменения на актуальной карточке.','Требуется подтверждение показанного предпросмотра.');
    }
    if(pending.kind==='viewChange'){
      const result=confirmBusiness(state,session,sid,pending);
      return answer(result.deleted?'Представление удалено.':'Изменения сохранены.',
        'Выполнено подтверждённое изменение рабочего пространства.',result.deleted?undefined:{kind:'openView',id:result.id});
    }
    if(['entry','source','linked','extend','financialRegistry'].includes(pending.kind)){
      const view=confirmBusiness(state,session,sid,pending);
      return answer(pending.kind==='entry'?({'removeRow':'Запись удалена.','updateRow':'Запись изменена.'}[pending.operation]??'Запись добавлена.')
        :pending.kind==='financialRegistry'?'Реестр подключён к финансовому прогнозу.':pending.kind==='extend'?'Поле добавлено.':'Представление готово: '+view.title+'.','Вы подтвердили предложение для «'+view.title+'».',{kind:'openView',id:view.id});
    }
    if(pending.kind==='view'){
      ensureNewTitle(state,pending.title);
      state.views.push({id:pending.id,title:pending.title,columns:pending.columns,template:pending.template,layout:pending.layout,rows:[],source:'custom'});
      session.pending=null;session.workspaceViewId=pending.id;event(state,sid,'view.created',{target:pending.id});
      return answer('Представление «'+pending.title+'» создано. Теперь можно добавлять записи.','Вы подтвердили название и набор колонок.',{kind:'openView',id:pending.id});
    }
    if(pending.kind==='paymentForm'){
      return answer('Сначала заполните форму и проверьте реквизиты.','Форма ещё не стала черновиком платежа.');
    }
    if(!relatedConfirmation){
      return answer('Проверьте реквизиты и нажмите «Подтвердить · получить код» на карточке платежа.',
        'Код привязан к показанной редакции черновика.',pending);
    }
    issuePaymentCode(ctx,session);
    return answer('Демо-SMS готово. Введите код, чтобы отправить платёж.',
      'Код действует пять минут и только для этой редакции. Банк ещё не получил документ.');
  }
  if(pending?.kind==='payment'&&/^(?:покажи|какие)\s+(?:актуальные\s+)?реквизиты(?=$|[\s?.!])/u.test(s)){
    return answer('Актуальные реквизиты черновика.', 'Показана текущая редакция черновика.',pending);
  }
  const reviseAmount=/^(?:(?:измени|поменяй|исправь|поставь)\s+сумму|сумма\s+теперь)(?=\s|$)/u;
  const reviseOther=/^(?:(?:измен[ииять]+|поменяй|исправь|замени)\s+(?:реквизит|получател|контрагент|счет|дат[ау]|назначен|валют)|перенеси\s+платеж)/u;
  const updateAmount=reviseAmount.test(s)||session.slots?.paymentRevision&&localIntent==='unknown'&&
    (Object.hasOwn(patch,'amountMinor')||Object.hasOwn(patch,'currency'));
  if((pending?.kind==='payment'||session.slots?.paymentRevision)&&(updateAmount||reviseOther.test(s))){
    const previousDraft=pending?.row??session.slots.paymentRevision;
    if(pending?.kind==='payment'){
      event(state,sid,'payment.revision.invalidated',{target:pending.id});
      closePending(state,session);
    }
    const {from,name,unp,to,bic,amount,purpose}=previousDraft;
    const fields={source:from,recipientName:name,recipientUnp:unp,recipientAccount:to,
      recipientBic:bic,amount:String(amount),purpose};
    if(!updateAmount){
      session.slots={intent:'pay'};
      return answer('Обновите реквизиты в форме и снова проверьте платёж.',
        'Изменение реквизитов требует новой редакции и отдельного подтверждения.',
        showPaymentForm(session,fields));
    }
    session.slots={paymentRevision:previousDraft};
    const value=Object.hasOwn(patch,'amountMinor')?patch.amountMinor:amounts(amountIn(s));
    if(!Number.isSafeInteger(value)||value<=0||value>1e12||
      Object.hasOwn(patch,'currency')&&patch.currency!=='BYN'){
      return answer('Укажите новую положительную сумму в BYN.','Предыдущая редакция закрыта.',
        showPaymentForm(session,{...fields,amount:''}));
    }
    const profile=get(root);
    const party=get(root+'/counterparties').counterparties.find(item=>item.unp===previousDraft.unp) ??
      {name:previousDraft.name,unp:previousDraft.unp,account:previousDraft.to,bic:previousDraft.bic};
    if(!profile.accounts.includes(previousDraft.from)){
      return answer('Реквизиты черновика больше недоступны. Подготовьте новый платёж.','Счёт и получатель сверяются с профилем клиента.');
    }
    const balance=get('/api/v1/accounts/'+previousDraft.from+'/balance');
    const prepared=prepareDraft(profile,party,previousDraft.from,balance,value/100,previousDraft.purpose);
    if(session.pending?.kind==='payment')session.slots=null;
    return prepared;
  }
  if(retry&&session.retry){
    text=session.retry;s=norm(text);model=session.retryModel;
  }
  const business=businessTask||!history&&!localPlan&&businessCommand(text,state,session);
  if(business&&session.financialScenario){
    session.financialReturn=session.financialScenario;
    session.financialScenario=null;
  }
  if(business && business!=='create'){
    if(pending?.kind==='payment')session.confirmFromCard=pending.id;
    session.retry=text;session.retryModel=null;session.slots=null;session.analysisRequest=null;
    if(business!=='row'){session.businessEntry=null;session.businessDraft=null;}
    if(business!=='save')session.businessNaming=false;
    return runBusiness(ctx,session,text,business,answer,()=>{
      if(session.pending)event(state,sid,'action.superseded',{target:session.pending.id});
      closePending(state,session);
    });
  }
  const local=history?'search':business==='create'?'view':classify(s,client);
  const contextualExpenses=expensesFollowup(s,session);
  const guidanceText=guidance(conversation,session);
  if(guidanceText)return answer(guidanceText,'Справка по возможностям Saldo.');
  if(conversation==='evidence'){
    const past=session.messages.findLast(m=>m.role==='assistant');
    return answer(past?.explanationContext?.why??paymentLookupEvidence(past)??past?.toolEvidence?.text??past?.reason??'Пока нет сохранённого результата с источниками. Сначала запросите расчёт или сводку.',
      'Использованы сведения из предыдущего ответа.');
  }
  const plan=localPlan||(!history&&!business&&!['pay','repeat','view','why'].includes(local)&&model?.plan);
  if(plan){
    if(session.financialScenario){session.financialReturn=session.financialScenario;session.financialScenario=null;}
    if(pending?.kind==='payment')session.confirmFromCard=pending.id;
    const results=runReadPlan(plan,{ctx,text:s,get,root});
    const ordered=model?.phrasing?.order.length===results.length?
      model.phrasing.order.map(tool=>results.find(result=>result.tool===tool)):results;
    const content=(ordered.every(Boolean)?ordered:results).map(result=>result.text??(result.error==='TIME_BUDGET'?
      'Достигнут предел времени расчёта.':'Один из источников временно недоступен.')).join(' ');
    const evidence=results.map(result=>result.evidence).filter(Boolean).join(' ');
    const gaps=results.filter(row=>row.partial||row.error).map(row=>{
      if(row.error)return row.tool+': '+(row.error==='TIME_BUDGET'?'проверка не завершилась вовремя.':'источник не вернул данные.');
      return row.gap??row.text;
    }).filter(Boolean).join(' ');
    const note=results.some(result=>result.partial)?' Часть данных недоступна или неполна.':'';
    const next=model?.phrasing?.style==='next'&&results.some(row=>row.tool==='cashflow_risk')?
      ' Можно уточнить источники расчёта или проверить отдельный счёт.':'';
    return {...answer(content+note+next,evidence||'По доступным результатам инструментов.'),dataGaps:gaps||'Для показанного результата данные получены.',toolEvidence:{type:'plan',
      text:(evidence||'Источники не вернули проверяемых результатов.')+note,
      steps:results.map(({tool,error,partial})=>({tool,error,partial}))}};
  }
  let intent=model?.intent&&!['unknown','followup'].includes(model.intent)?model.intent:local;
  if(contextualExpenses)intent='analyze_expenses';
  if(local==='why'||business==='create')intent=local;
  if(history)intent='search';
  else if(purposeAnswer(s,session))intent=session.slots.intent;
  const explicitTask=local!=='unknown'&&local!=='search';
  if(['confirm','cancel'].includes(intent)){
    if(pending)return answer('Чтобы отправить или отменить черновик, нажмите кнопку под ним или дайте однозначное подтверждение.',
      'Модель не может подтвердить или отменить платёж за пользователя.');
    intent=local;
  }
  if(['pay','repeat','view'].includes(intent)&&intent!==local&&intent!==session.slots?.intent){
    const textRequestsDraft=/перекинь|оплатить|платежку|сделай платеж|оформи|перечисл|сформируй|скопируй|дублируй|продублируй|(?:сделай|заведи|добавь).*(?:таблиц|список)/u.test(s);
    if(!textRequestsDraft)intent=local;
  }
  const purposeText=intent==='pay'?paymentPurpose(s):undefined;
  const dateQuery=parseDateRange(purposeText?s.replace(purposeText,''):s,asOf);
  const dateHint=Boolean(dateQuery.dateFrom||dateQuery.dateTo||dateQuery.error);
  const dateFollowup=!history&&(dateHint||model?.dateFrom||model?.dateTo)&&session.lastLookup&&(
    local==='unknown' || /^(?:а|теперь|тогда)(?:\s|,)/u.test(s)
  );
  const datesFromModel=model?.dateFrom||model?.dateTo
    ?{dateFrom:model.dateFrom,dateTo:model.dateTo}:null;
  const historySummary=intent==='analyze_expenses'&&!contextualExpenses&&(dateHint||datesFromModel)&&
    !/(?:анализ|структур|разбивк|сравни|крупн|категори)/u.test(s);
  if(historySummary)intent='search';
  if(dateFollowup&&['unknown','search'].includes(intent))intent=session.lastLookup.intent;
  const analysis=business==='create'?{names:[]}:projectAnalysis(s);
  const followup=!history&&session.analysisRequest&&!analysis.names.length&&/\d/u.test(s)&&(
    intent==='unknown'||model?.intent==='followup'||analyticIntents.has(intent)
  );
  const explicitHorizon=(dateHint&&!dateQuery.error?(dateQuery.dateTo??dateQuery.dateFrom):undefined)??model?.endDate;
  const days=Number(s.match(/(?:на|через)\s+(\d{1,3})\s+д(?:ень|ня|ней)/u)?.[1])||model?.days;
  if(intent==='forecast'&&(dateQuery.error||analysis.period==='week'||days||['week','month'].includes(model?.period)||
    explicitHorizon&&explicitHorizon!==monthEnd(asOf)))intent='financial_forecast';
  if(analysis.simulation&&!analysis.names.length&&intent!=='why'){
    return answer('Для сценария уточните: это расход или поступление?',
      'Сценарий изменяет только расчётный прогноз.');
  }
  if((analysis.names.length||followup||analyticIntents.has(intent))&&intent!=='why'){
    const accountReply=followup&&['ACCOUNT_REQUIRED','UNKNOWN_ACCOUNT'].includes(session.analysisRequest.code)&&/^(?:\d{4,}|by\d{2}[a-z0-9]+)$/u.test(s);
    const query=followup?`${session.analysisRequest.text} ${accountReply?'счёт ':''}${s}`:s;
    const {names,period}=projectAnalysis(query);
    if(names.includes('simulate_expense')&&names.includes('simulate_income')){
      return answer('Укажите один вариант: сценарий расхода или сценарий поступления.',
        'В одном сценарии можно смоделировать одну дополнительную операцию.');
    }
    const name=analyticIntents.has(intent)?intent:names[0];
    if(session.financialScenario){session.financialReturn=session.financialScenario;session.financialScenario=null;}
    session.retry=query;
    session.retryModel={...model,intent:name};
    session.analysisRequest=null;
    session.slots=null;
    try{
      if(dateQuery.error)throw new FinancialError('INVALID_DATE',dateQuery.error);
      const {result,nextScenario}=runAnalysis({
        get,profile:get(root),name,period:period??model?.period,text:query,previousScenario:session.lastScenario,state,
        days,endDate:name==='financial_forecast'?explicitHorizon:undefined,
        expenseRange:name==='analyze_expenses'?(dateHint?dateQuery:datesFromModel):undefined
      });
      if(nextScenario||name==='financial_forecast'||name==='compare_scenarios')session.lastScenario=nextScenario??null;
      const {title,rows,daily,explanation}=explainAnalysis(name,result);
      const summary=describeAnalysisContent(name,result)??title+'.';
      const reason=rows.map(([label,value])=>`${label}: ${value}.`).join(' ')+' '+explanation;
      return {...answer(summary,reason,{kind:'analysis',title,rows,daily,explanation}),
        toolEvidence:{type:name==='analyze_expenses'?'expenses':'analysis',text:name==='analyze_expenses'?
          'Банк: исполненные расходные операции за '+result.current.startDate+' — '+result.current.endDate+'. '+explanation:reason}};
    }catch(error){
      if(!(error instanceof FinancialError))throw error;
      if(['ACCOUNT_REQUIRED','UNKNOWN_ACCOUNT','AMOUNT_REQUIRED'].includes(error.code))session.analysisRequest={text:query.slice(0,2000),code:error.code};
      const details={
        ACCOUNT_REQUIRED:error.message, UNKNOWN_ACCOUNT:error.message, AMOUNT_REQUIRED:error.message,
        MISSING_BALANCE:'Для расчёта нет подтверждённого остатка по выбранным счетам.',
        OUTSIDE_HORIZON:'Дата операции выходит за период прогноза. Укажите дату внутри периода.',
        INVALID_HORIZON:'Горизонт прогноза должен быть между датой сценария и следующими 366 днями.',
        INVALID_DATE:dateQuery.error??'Укажите корректную дату в формате ГГГГ-ММ-ДД.'
      };
      return answer(details[error.code]??'На этих данных не удалось построить расчёт.',
        'Анализ выполняется на подтверждённых банковских данных; платежи и остатки не менялись.');
    }
  }
  if(intent!=='unknown'&&intent!=='why')session.analysisRequest=null;
  let slots=session.slots||{};
  if(!history&&!repeatByNumber.test(s)&&session.slots&&(intent==='unknown'||intent===slots.intent||(!explicitTask&&model?.intent==='followup')))intent=slots.intent;
  else slots={};
  if(intent==='why')return explainPrevious('reason');
  session.retry=text;
  session.retryModel={...model,intent};
  if(intent==='unknown'){
    if(/финанс|деньг|денег|ликвидност/u.test(s))return answer(
      'Могу найти операции и рассчитать остатки. Что важнее выяснить: сколько доступно сейчас, на что ушли деньги за период или хватит ли средств на обязательства?',
      'Нужно уточнить финансовую задачу.');
    return answer('Не понял запрос. Что вы хотите сделать в Saldo? Например, найти платёж, посмотреть остаток или создать представление.',
      'Для этого сообщения не определена операция или финансовый расчёт.');
  }
  if(history&&pending?.kind==='paymentForm')closePending(state,session);
  if(history&&pending?.kind==='payment')session.confirmFromCard=pending.id;
  if(pending&&['repeat','pay','view'].includes(intent))closePending(state,session);
  session.slots=null;
  if(intent==='view'){
    const v=viewProposal(text);
    session.businessEntry=null;
    const existing=state.views.find(x=>x.title.toLowerCase()===v.title.toLowerCase());
    if(existing)return answer('Представление «'+existing.title+'» уже есть. Откройте его или задайте новое название.','Проверил реестры выбранной компании.',{kind:'openView',id:existing.id});
    try{validateView(v.title,v.columns);}catch(err){return answer(err.message,'Схема ещё не сохранена.');}
    session.pending={kind:'view',id:randomUUID(),...v};
    return answer('Создать представление «'+v.title+'» с такими колонками?', 'Название и поля взяты из запроса или шаблона. Таблица появится только после подтверждения.',{...session.pending});
  }
  if(intent==='balance'||intent==='forecast'){
    if(intent==='forecast')session.lastScenario=null;
    const profile=get(root), balances=[];
    const hint=accountReference(s);
    const selected=hint?profile.accounts.filter(account=>account.endsWith(hint)):profile.accounts;
    if(hint&&selected.length!==1)return answer('Не удалось однозначно определить счёт. Укажите его номер из раздела «Счета и остатки».',
      'Запрос остатков ограничивается счетами выбранной компании.');
    for(const a of selected){
      try{balances.push(get('/api/v1/accounts/'+a+'/balance'));}catch(e){if(e.status!==404)throw e;}
    }
    const missing=selected.length-balances.length;
    const total=balances.reduce((n,x)=>n+amounts(x.balance),0)/100;
    const gap=missing?' По '+missing+' сч. отсутствует остаток. Общий баланс неизвестен.':'';
    if(!balances.length)return answer('В наборе нет доступных остатков для этого клиента. Выберите другую демо-компанию.','Профиль содержит '+profile.accounts.length+' сч. с подтверждённым балансом по 0 счетам.');
    const facts='Проверил, сколько можно потратить с каждого счёта: '+balances.map(x=>'••'+x.accountNumber.slice(-4)+' — '+moneyText(x.balance)).join(', ')+'.'+gap;
    if(intent==='balance')return answer('Доступно по известным счетам '+moneyText(total)+'.'+gap,facts,{kind:'balance',balances});
    const previousEnd=shiftDay(`${asOf.slice(0,7)}-01`,-1);
    const previousStart=`${previousEnd.slice(0,7)}-01`;
    const docs=get(`${root}/documents?statusId=17041&dateFrom=${previousStart}&dateTo=${previousEnd}&limit=100`).documents.map(unpack);
    if(!docs.length)return answer('Известный остаток — '+moneyText(total)+'. Истории за прошлый месяц недостаточно для прогноза.',facts+' В истории нет исполненных документов за прошлый месяц.');
    const spend=docs.reduce((n,x)=>n+amounts(x.amount),0)/100;
    const explanation=facts+' Метод — историческая оценка. За прошлый месяц исполнено '+docs.length+' платежей на '+moneyText(spend)+'. Допущение: расходы текущего месяца повторят прошлые, поступления равны нулю. Реестры и конкретные сценарные расходы здесь не учитываются. Уже принятые в симуляции документы зарезервированы отдельно.';
    return answer('Если повторятся расходы прошлого месяца, '+(total>=spend?'средств на известных счетах хватит.':'возникнет дефицит средств.')+gap,explanation,{kind:'forecast',total,spend,left:(amounts(total)-amounts(spend))/100});
  }
  const parties=get(root+'/counterparties').counterparties;
  const matched=matchParty(s,parties);
  if(matched.length>1){
    session.slots={intent};
    return answer('Выберите одного получателя: '+matched.map(p=>p.name).join(', ')+'.','В запросе нашлось несколько контрагентов.',
      intent==='pay'?showPaymentForm(session,{source:client.profile.accounts[0],purpose:purposeText}):undefined);
  }
  const modelParty=parties.find(p=>p.unp===model?.party);
  let party=matched[0]||modelParty||slots.party||history?.previous?.party||(dateFollowup?session.lastLookup.party:undefined);
  const refersLast=/повтори(?:ть)?(?: его| этот| последний| плат[её]ж| последнюю)?[.!]?$/i.test(s)||/этот|его|same|that payment/i.test(s);
  if(!party&&refersLast&&session.lastRow)party=parties.find(p=>p.unp===session.lastRow.unp);
  const parsed=slots.needPurpose?undefined:amountIn(purposeText?s.replace(purposeText,''):s,party);
  const amount=parsed===undefined?slots.amount:parsed;
  const accountHint=accountReference(s);
  const accountMatches=accountHint?client.profile.accounts.filter(account=>account.endsWith(accountHint)):[];
  const account=accountMatches[0]??history?.previous?.account??(dateFollowup?session.lastLookup.account:slots.source);
  const ask=(message,why,extra={})=>{
    session.slots={...slots,intent,party,amount,source:account,purpose:purposeText||slots.purpose,...extra};
    const current=session.slots;
    return answer(message,why,intent==='pay'?showPaymentForm(session,{
      source:current.source??client.profile.accounts[0], ...partyFields(current.party),
      amount:current.amount==null?'':String(current.amount),purpose:current.purpose,
    }):undefined);
  };
  if(intent==='pay'&&!slots.needPurpose&&(dateQuery.error||(dateHint&&
    (dateQuery.dateFrom!==asOf||dateQuery.dateTo!==asOf))))return answer(
    dateQuery.error??'Saldo может подготовить платёж на дату сценария '+asOf+'. Для другой даты могу посчитать сценарий без отправки.',
    'Назначенная пользователем дата не заменяется датой сценария автоматически.'
  );
  if((intent==='pay'||intent==='repeat') && /(?:usd|eur|rub|доллар|евро|российск)/i.test(s))return ask('Демо-банк готовит платежи в BYN. Укажите сумму в BYN.','Указанная валюта отличается от валюты документа.',{amount:undefined});
  if((intent==='pay'||intent==='repeat') && amount===null)return ask('Укажите положительную сумму в BYN с точностью до копейки.','Сумма должна быть больше нуля и содержать не более двух знаков после запятой.',{amount:undefined});
  if(intent!=='pay'&&dateQuery.error)return ask(dateQuery.error,'Банковский поиск не запускался: период нужно уточнить.');
  const dates=dateHint?{dateFrom:dateQuery.dateFrom,dateTo:dateQuery.dateTo}:history?.previous?.dates??datesFromModel??slots.dates??{};
  const requestedId=s.match(/(?:№|#|(?:документ|платеж)\s+(?:номер\s+)?)(?:\s*)(\d{5,})/u)?.[1];
  const unknownRecipient=model?.unknownParty||/(?:несуществующ|неизвестн\w* (?:кому|получател|контрагент)|(?:ооо|зао|оао)\s+)/u.test(s);
  if(!matched.length&&!modelParty&&unknownRecipient)party=undefined;
  if(!party&&(intent==='pay'||unknownRecipient)){
    return ask((intent==='pay'&&amount===undefined?'Укажите сумму и получателя. ':'Уточните контрагента. ')+(parties.length?'В справочнике: '+parties.map(p=>p.name).join(', ')+'.':'Справочник этого клиента пуст.'),'Без однозначного получателя нельзя выбрать реквизиты.',{dates});
  }
  const params=new URLSearchParams({docType:'PAYDOCBY',limit:'100'});
  if(accountHint&&accountMatches.length!==1)return ask('Уточните номер счёта из раздела «Счета и остатки».',
    'Указанный счёт не удалось однозначно сопоставить с выбранной компанией.',{source:''});
  const selected=intent==='search'||intent==='repeat'
    ? requestedId||(!matched.length&&refersLast&&intent==='repeat'?session.lastRow?.id:null):null;
  if(selected)params.set('id',selected);
  if(account&&intent!=='pay')params.set('account',account);
  if(dates.dateFrom)params.set('dateFrom',dates.dateFrom);
  if(dates.dateTo)params.set('dateTo',dates.dateTo);
  if(party)params.set('unp',party.unp);
  if(history?.spent||intent==='pay'||(intent==='repeat'&&/исполненн/u.test(s)))params.set('statusId','17041');
  else if(intent==='repeat'&&!selected)params.set('repeatable','true');
  const docs=get(root+'/documents?'+params).documents.map(unpack);
  const row=docs[0];
  if(intent==='search'||intent==='repeat'){
    const range=dates.dateFrom&&dates.dateTo?' за период '+dates.dateFrom+' — '+dates.dateTo
      :dates.dateFrom?' с '+dates.dateFrom:dates.dateTo?' по '+dates.dateTo:'';
    const list=intent==='search'&&!selected&&(history?.list??(historySummary||model?.list||dateFollowup&&session.lastLookup.list||
      /сколько.{0,20}(?:потрат|ушло)|все (?:платеж|операци)|расход|трат[ыа]|покажи (?:платежи|операции)/u.test(s)));
    session.lastLookup={intent,party,list,account,dates,spent:Boolean(history?.spent)};
    if(!row){
      session.lastRow=null;
      const empty=ask(`Операций${range} не найдено. Попробуйте другого контрагента или другой период.`,'Поиск банковских документов вернул 0 совпадений.',{dates:{}});
      return {...empty,historyLookup:intent==='search',dataGaps:
        'Поиск банковских документов'+range+(party?' для '+party.name:'')+' вернул 0 совпадений. Уточните период или контрагента.'};
    }
    session.lastRow=row;
    if(list){
      for(let offset=docs.length;docs.length&&offset%100===0;offset+=100){
        params.set('offset',String(offset));
        const page=get(root+'/documents?'+params).documents.map(unpack);
        docs.push(...page);
        if(page.length<100)break;
      }
      const executed=docs.filter(doc=>doc.status==='Исполнен');
      const total=executed.reduce((sum,doc)=>sum+amounts(doc.amount),0)/100;
      const rows=docs.slice(0,12).map(doc=>[`${doc.date} · ${doc.name}`,`${moneyText(doc.amount)} · ${doc.status}`]);
      if(history?.spent){
        const scope=range||' по доступной истории ('+executed.at(-1).date+' — '+executed[0].date+')';
        const content='Фактические расходы'+scope+' — '+moneyText(total)+'. Исполненных платежей: '+executed.length+'.';
        const reason='Сложены суммы '+executed.length+' исполненных расходных документов'+scope+'. Итог: '+moneyText(total)+'. Черновики и принятые, но ещё не исполненные платежи исключены.';
        const dataGaps='Для суммы по найденным исполненным платежам данных достаточно. '+(range?'Учтён выбранный период.':'Период не указан. Для расчёта за конкретные даты укажите период.')+' Операции за пределами доступной истории не учтены.';
        return {...answer(content,reason,{kind:'analysis',title:'Фактические расходы',rows,explanation:reason}),dataGaps,historyLookup:true};
      }
      return answer(`Найдено операций${range}: ${docs.length}. Исполнено на ${moneyText(total)}.`,
        'Итог включает только исполненные документы. В карточке показаны до 12 последних операций.',
         {kind:'analysis',title:'История операций',rows,explanation:'Суммы и статусы взяты из истории платежей. Отменённые и неисполненные платежи не вошли в итог.'});
    }
    if(intent==='search'){
      const card={kind:'found',row,canRepeat:repeatableStatus(row.status)};
      const reason=paymentLookupEvidence({card,trace:ctx.trace})??'Найден документ № '+row.id+' от '+row.date+'.';
      return answer('Найдена операция'+range+' — '+row.name+', '+moneyText(row.amount)+'.',reason,card);
    }
    if(!repeatableStatus(row.status))return answer('Документ № '+row.id+' имеет статус «'+row.status+'». Повтор доступен для принятых банком и исполненных платежей.','Новый черновик не создан.');
    party=parties.find(p=>p.unp===row.unp);
    if(!party&&row.status==='Принят банком'){
      const fields={source:row.from,recipientName:row.name,recipientUnp:row.unp,recipientAccount:row.to,
        recipientBic:row.bic,amount:String(amount??row.amount),purpose:row.purpose};
      return answer('Проверьте реквизиты получателя из документа № '+row.id+' в форме.','Получатель был введён вручную. Для нового платежа реквизиты будут проверены повторно.',showPaymentForm(session,fields));
    }
  }
  if(!party)return ask('Не удалось сверить получателя со справочником. Уточните контрагента.','УНП операции отсутствует в справочнике.');
  const value=intent==='repeat'?(amount??row.amount):amount;
  if(value==null || value<=0)return ask('Какую сумму в BYN подготовить для '+party.name+'?', 'Сумма обязательна для черновика.');
  const profile=get(root);
  const defaultSource=profile.accounts.find(item=>Object.hasOwn(client.balances,item))??profile.accounts[0];
  const source=account??(row&&profile.accounts.includes(row.from)?row.from:defaultSource);
  if(!source)return answer('У компании нет доступного счёта для платежа.','В профиле клиента отсутствуют счета.');
  const balance=get('/api/v1/accounts/'+source+'/balance');
  const available=Number(balance.balance);
  if(available<value)return ask('На счёте ••'+source.slice(-4)+' доступно '+moneyText(available)+'. Для платежа '+moneyText(value)+' средств недостаточно.','Сравнил сумму с доступным остатком на счёте списания.',{source,amount:value});
  const purpose=intent==='repeat'?row.purpose:(slots.needPurpose?text:paymentPurpose(text)||slots.purpose);
  if(!purpose)return ask('Укажите назначение платежа для '+party.name+' на '+moneyText(value)+'.','Получатель и сумма известны. Для нового платежа требуется назначение.',{needPurpose:true,amount:value});
  return prepareDraft(profile,party,source,balance,value,purpose,intent==='repeat'?row:null);

  function prepareDraft(profile,party,source,balance,value,purpose,repeated){
    const available=Number(balance.balance);
    if(available<value)return answer('На счёте ••'+source.slice(-4)+' доступно '+moneyText(available)+'. Для платежа '+moneyText(value)+' средств недостаточно.','Сравнил сумму с доступным остатком на счёте списания.');
    const {content,reason,card}=preparePayment(ctx,session,{profile,party,source,balance,value,purpose,repeated});
    return answer(content,reason,card);
  }
}
