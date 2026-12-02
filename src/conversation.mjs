import {createHash} from 'node:crypto';
import { money } from '../bank.mjs';
import { formatDisplayDate } from './finance-response.mjs';

const sourceWords=/источник|откуда|на чем основан|как.{0,18}посчита|какие.{0,18}(?:данные|операции).{0,14}(?:использ|учел|учт|взял|недоступ)/u;
export const isEvidenceQuestion=text=>sourceWords.test(text)&&!/подключен|добавить|подключить/u.test(text);
// Follow-ups about a result must also work for failed and incomplete requests.
export function explanationRequest(text){
  const query=text.trim().toLowerCase().replace(/ё/gu,'е').replace(/^(?:(?:а|так|и)\s+)+/u,'').replace(/[?.!]+$/u,'').trim();
  const dataWords=/^(?:каких|какие|какой)\s+(?:(?:именно|конкретно)\s+)?(?:данных|данные|сведений|информации)(?!\p{L})/u;
  if(dataWords.test(query)&&/не хватает|недостает|недостаточно|нужн|отсутству|недоступ|нет(?:$|\s)/u.test(query))return 'gaps';
  if(/^(?:чего(?: именно)? (?:тебе |вам )?не хватает|почему (?:не хватает|недостаточно) данных)(?:$| для )/u.test(query))return 'gaps';
  // Past-tense questions about the assistant's result ask for its provenance.
  if(/^(?:как|откуда|где)\s+(?:(?:ты|вы|это|его|её|ее|их|именно)\s+)*(?:(?:узнал|определил|выбрал|получил|взял|решил|понял)(?:а|и)?|нашел|нашл[аи])(?!\p{L})/u.test(query)||
     /^почему\s+(?:именно\s+)?(?:этот|тот)\s+(?:платеж|документ)\s+(?:самый\s+)?последний$/u.test(query))return 'reason';
  if(/^(?:а\s+)?(?:почему(?: (?:ты |вы )?так (?:решил[аи]?|считаешь|получилось))?|объясни(?: причину)?)[?.! ]*$/u.test(text))return 'reason';
  return null;
}
// The persisted card and its original trace are sufficient even for older chats.
export function paymentLookupEvidence(message){
  const row=message?.card?.kind==='found'&&message.card.row;
  if(!row)return null;
  const reads=(message.trace??[]).filter(step=>step.method==='GET'&&step.status===200);
  const documents=reads.find(step=>/^\/api\/v1\/clients\/\d+\/documents(?:\?|$)/u.test(step.path)&&step.ids?.includes(row.id));
  if(!documents)return null;
  const filters=new URLSearchParams(documents.path.split('?')[1]);
  const directory=reads.some(step=>step.path===documents.path.split('/documents')[0]+'/counterparties');
  const source=directory?'Я запросил в API демо-банка справочник контрагентов, затем историю платёжных документов.':'Я запросил историю платёжных документов в API демо-банка.';
  const criteria=[];
  if(filters.has('unp'))criteria.push('по контрагенту '+row.name);
  if(filters.has('account'))criteria.push('по счёту ••'+filters.get('account').slice(-4));
  if(filters.has('dateFrom'))criteria.push('с '+formatDisplayDate(filters.get('dateFrom'),{year:true}));
  if(filters.has('dateTo'))criteria.push('по '+formatDisplayDate(filters.get('dateTo'),{year:true}));
  const order=filters.has('id')?'Поиск шёл по номеру документа.':'Банк сортирует документы по дате, начиная с самой поздней. При одинаковой дате первым идёт документ с большим ID.';
  const selected=filters.has('id')?'Банк вернул':'Первым в ответе был';
  return [source,criteria.length?'Отбор: '+criteria.join(', ')+'.':'',order,
    selected+' документ № '+row.id+' от '+formatDisplayDate(row.date,{year:true})+' — '+row.name+', '+money(row.amount)+' BYN. Статус — «'+row.status+'».'].filter(Boolean).join(' ');
}
export const pastSpending=text=>/^(?:(?:а|покажи|скажи|посчитай|подсчитай)[, ]+)*(?:сколько|какую сумму)\s+(?:(?:денег|рублей|всего|я|мы|у меня|у нас|уже|было)\s+)*(?:потратил(?:а|и)?|израсходовал(?:а|и)?|заплатил(?:а|и)?|потрачено|ушло)(?!\p{L})/u.test(text);
const financialWords=/финанс|деньг|денег|ликвидност/u;

export function financeStamp(client,state){
  return createHash('sha256')
    .update(JSON.stringify([client.balances,state.documents,state.views.map(v=>[v.id,v.revision]),state.financialRegistries,state.failNext]))
    .digest('hex');
}

export function conversationIntent(text){
  if(isEvidenceQuestion(text))return 'evidence';
  if(/источник/u.test(text)&&/подключен|доступн|использую/u.test(text))return 'sources';
  if(/как.{0,24}(?:подключ|учест|добав).{0,40}(?:закуп|реестр|обязательств)|как.{0,20}(?:закуп|реестр).{0,24}прогноз/u.test(text))return 'registry_help';
  if(/(?:точн|информаци|данные|чего не хватает).{0,45}прогноз|прогноз.{0,28}(?:точн|улучш)|почему.{0,20}не можешь.{0,16}посчита/u.test(text))return 'forecast_help';
  if(/чем.{0,16}помо|что.{0,20}уме(?:ешь|ете)|что.{0,16}можешь|возможности/u.test(text))return 'capabilities';
  if(/как.{0,18}начать|с чего начать|что.{0,14}делать дальше|что.{0,14}сделать дальше/u.test(text))return 'start';
  if(/^(?:привет|здравствуй(?:те)?|добрый (?:день|вечер)|доброе утро)[\s!.,]*$/u.test(text))return 'greeting';
  if(financialWords.test(text)&&/что происходит|разобратьс|общая картина|обзор|как дела/u.test(text))return 'overview';
}

export function guidance(intent,session){
  switch(intent){
    case 'greeting': return 'Здравствуйте! Можем начать с вопроса «Сколько денег доступно?» или построить прогноз по вашим обязательствам.';
    case 'capabilities': return 'Могу проверить остатки и историю платежей, сравнить счета для покупки, построить прогноз, разобрать расходы и работать с вашими реестрами. Черновики и изменения показываю перед подтверждением.';
    case 'start': return session.financialScenario?.result?'У вас есть расчёт. Могу сравнить его с вариантом без покупки или объяснить, какие потоки учтены.':
      'Начните со сводки: она покажет доступные остатки и известные обязательства. Если ведёте закупки в таблице, подключите её к прогнозу после проверки колонок.';
    case 'forecast_help': return 'Для более точного прогноза нужны даты, суммы, валюты и статус оплаты будущих обязательств. Для поступлений полезны подтверждённая сумма и дата, а для расчёта по счетам — привязка каждой записи к счёту.';
    case 'registry_help': return 'Откройте или назовите таблицу закупок. Попросите учесть её в прогнозе, проверьте сопоставление суммы, валюты, даты и статуса оплаты, затем подтвердите. Отдельно укажите счёт, если обязательство относится к нему.';
  }
}

export function describeAnalysisContent(name,result){
  const format=value=>value==null?'нет данных':money(value/100)+' '+(result.currency??result.forecast?.currency??'BYN');
  if(name==='analyze_expenses'){
    const {current,byCounterparty,delta}=result;
    if(!current.count)return current.complete?'За выбранный период исполненных расходов нет.':'За выбранный период нет известных расходов. История неполная.';
    const leader=byCounterparty[0];
    return 'За выбранный период учтено '+format(current.total)+' расходов по '+current.count+' операциям.'+
      (leader?.counterparty?' Больше всего у контрагента «'+leader.counterparty+'» — '+format(leader.amount)+'.':'')+
      (delta==null?' Полноты истории для сравнения двух периодов недостаточно.':
        delta===0?' Итог совпал с предыдущим периодом.':' Это на '+format(Math.abs(delta))+(delta>0?' больше':' меньше')+', чем в предыдущем периоде.');
  }
  if(name==='get_financial_risks')return result.length?'По доступным данным выявлено рисков: '+result.length+'. '+result[0].title+'.':
    'По доступным данным предупреждений нет. Будущие обязательства и поступления могут быть учтены не полностью.';
  if(name==='financial_forecast'){
    const f=result.forecast;
    return 'По учтённым операциям к '+formatDisplayDate(f.endDate)+' ожидается '+format(f.finalBalance)+'. Минимальный дневной остаток — '+format(f.minimumBalance)+'.';
  }
}
