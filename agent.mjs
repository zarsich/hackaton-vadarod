import {randomUUID} from 'node:crypto';
import {bank,unpack,money,event,asOf,amounts} from './bank.mjs';
import {FinancialError} from './src/analytics/index.mjs';
import {explainAnalysis,paymentRisk,projectAnalysis,runAnalysis} from './src/saldo-analysis.mjs';

export const staffColumns=['Имя','Должность','Команда','Статус'];
const norm=s=>s.toLowerCase().replace(/ё/g,'е').replace(/[«»"“”]/g,'').trim();
const templateName=p=>p.name.replace(/^(ооо|оао|зао|руп|ип)\s+/i,'');
const moneyText=n=>money(n)+' BYN';
const yes=/^(да|подтверждаю|подтвердить|yes|confirm)[.!]?$/i;
const no=/^(нет|отмена|отменить|no|cancel)[.!]?$/i;
const stripModelCommand=text=>text.trim().replace(/^\/(?:ai|ии)(?:\s+|$)/iu,'');
const readIntents={balance:'bank_balance',forecast:'basic_forecast',search:'find_transactions'};

function classify(s) {
  if (/почему|объясни|основани|why|explain/.test(s)) return 'why';
  if (/повтори|повторить|повторный|repeat/.test(s)) return 'repeat';
  if (/прогноз|хватит|останется|forecast|afford|cash.?flow/.test(s)) return 'forecast';
  if (/представлен|создай таблиц|сотрудник|персонал|команду|управлять|страниц|view|staff|employees/.test(s)) return 'view';
  if (/переве|перевод|оплати|заплати|отправь|подготовь|создай плат|pay\b|transfer|send money/.test(s)) return 'pay';
  if (/баланс|остат[ок]|остатки|на счет|balance/.test(s)) return 'balance';
  if (/найди|покажи.*плат|операци|плат[её]ж|расход|поиск|истори|search|find|last payment/.test(s)) return 'search';
  return 'unknown';
}
export function modelStatus() {
  const {SALDO_PROVIDER='deepseek',SALDO_ALLOW_REMOTE_MODEL,DEEPSEEK_API_KEY,SALDO_MODEL}=process.env;
  return {
    provider:'deepseek',model:SALDO_MODEL?.trim()||'deepseek-flash',
    configured:SALDO_PROVIDER==='deepseek'&&SALDO_ALLOW_REMOTE_MODEL==='1'&&Boolean(DEEPSEEK_API_KEY?.trim()),
    dataPolicy:'restricted'
  };
}

export async function interpretIntent(text,client,session) {
  text=stripModelCommand(text);
  const s=norm(text);
  const config=modelStatus();
  if(!config.configured||!s||yes.test(s)||no.test(s)||session?.slots||session?.analysisRequest)return null;
  const local=classify(s);
  const {names,period}=projectAnalysis(s);
  if(local==='why'||(!names.length&&['pay','repeat','view'].includes(local)))return null;
  const sensitive=/\p{N}|(?:^|\s)(?:ооо|оао|зао|руп|ип)\s|(?:назначение|за что)\s*[:—-]/u.test(s)
    ||(client&&(s.includes(norm(client.profile.name))||matchParty(s,client.counterparties).length));
  if(sensitive&&!names.length)return null;
  const candidates=names.length?names:readIntents[local]?[readIntents[local]]:[];

  // Send only abstract cues for recognized banking requests, including numeric what-if amounts.
  const messages=[
    {role:'system',content:candidates.length
      ? 'Saldo has already parsed a banking request. The input JSON lists applicable read-only tool names in the intents array. Select one name exactly as written. If there is one name, select it; otherwise choose the most specific tool, using the order as a tie-breaker. Return only {"tool":"selected_name"}. Do not request the original text or any arguments.'
      : 'Classify the message for a business banking assistant. Return JSON with an intent of balance, forecast, search, why, or unknown. For unknown only, include a short reply in the user’s language. You have no banking data or tools; do not invent facts or claim any action was performed.'},
    {role:'user',content:candidates.length?JSON.stringify({intents:candidates,...(period&&{period})}):text}
  ];
  let status='нет ответа';
  try {
    const response=await fetch('https://api.deepseek.com/chat/completions',{
      method:'POST',redirect:'error',
      headers:{'Content-Type':'application/json',Authorization:'Bearer '+process.env.DEEPSEEK_API_KEY.trim()},
      signal:AbortSignal.timeout(6000),
      body:JSON.stringify({
        model:config.model,messages,stream:false,max_tokens:256,
        thinking:{type:'disabled'},response_format:{type:'json_object'}
      })
    });
    status=response.status;
    if(!response.ok)return {status};
    const result=await response.json();
    const content=result.choices?.[0]?.message?.content;
    if(typeof content!=='string')return {status};
    const json=content.trim().replace(/^```(?:json)?\s*([\s\S]*?)\s*```$/i,'$1');
    const parsed=JSON.parse(json);
    if(candidates.length){
      const tool=Object.keys(parsed??{}).length===1&&candidates.includes(parsed?.tool)?parsed.tool:undefined;
      return {status,tool};
    }
    if(['balance','forecast','search','why'].includes(parsed?.intent))return {status,intent:parsed.intent};
    const reply=parsed?.intent==='unknown'&&typeof parsed.reply==='string'?parsed.reply.trim().slice(0,450):'';
    return {status,reply};
  }catch{return {status};}
}
function matchParty(text,parties) {
  return parties.filter(p=>{
    const word=norm(templateName(p));
    const stem=word.length>3 ? word.replace(/[а-я]$/u,'') : word;
    return text.includes(norm(p.name)) || text.split(/[^а-яa-z0-9-]+/u).some(w=>w===word || (stem.length>=3&&w.startsWith(stem)&&w.length<=word.length+2)) || text.includes(p.unp);
  });
}
function amountIn(s,party) {
  const clean=(party?s.replaceAll(party.unp,''):s).replace(/(?:№|#)\s*\d+|\d{2}\.\d{2}\.\d{4}|\d{4}-\d{2}-\d{2}/g,'').split(/назначение|за что/)[0];
  const found=clean.match(/(?:^|[^\d.-])(-?\d+(?:[ \u00a0]\d{3})*(?:[.,]\d+)?)(?=\s*(?:byn|руб|бел|р\.|$))/i) ||
    clean.match(/(?:на сумму|сумм[ау]|переведи|оплати|заплати|pay|transfer)\s+(-?\d+(?:[.,]\d+)?)/i);
  if(!found)return undefined;
  const raw=found[1].replace(/\s/g,'').replace(',','.');
  return /^\d+(\.\d{1,2})?$/.test(raw)&&Number(raw)>0&&Number(raw)<=1e10?Number(raw):null;
}
function dateQuery(s) {
  const dates=[...s.matchAll(/\b(\d{2})\.(\d{2})\.(\d{4})\b/g)].map(m=>[m[3],m[2],m[1]].join('-'));
  if(dates.length)return {dateFrom:dates[0],dateTo:dates[1]||dates[0]};
  if(/ноябр|прошл.*месяц/i.test(s))return {dateFrom:'2026-11-01',dateTo:'2026-11-30'};
  if(/декабр|этом месяце/i.test(s))return {dateFrom:'2026-12-01',dateTo:'2026-12-31'};
  return {};
}
function closePending(state,session) {
  if(session.pending?.kind==='payment'){
    const doc=state.documents.find(d=>d.id===session.pending.id);
    if(doc?.status.name==='Черновик')doc.status={id:-1,name:'Отменён'};
  }
  session.pending=null;
}
function viewProposal(text){
  const staff=/сотрудник|персонал|команд|staff|employee/i.test(text);
  const fields=text.match(/(?:колонк\S*|полями|поля|columns)\s*[:—-]?\s*(.+)$/i);
  const title=text.match(/[«“"]([^»”"]+)[»”"]/)?.[1] || text.split(/\s+(?:с колонк|с полями|поля|columns)/i)[0].replace(/^.*?(?:представление|таблицу|view|управлять)\s*/i,'').replace(/[.!?]+$/,'').trim();
  return {title:(staff&&!/[«“"]/.test(text)?'Сотрудники':title||'Моя таблица').slice(0,70),columns:fields?[...new Set(fields[1].split(/[,;]/).map(x=>x.trim()).filter(Boolean))].map(c=>c.slice(0,48)).slice(0,10):staff?staffColumns:['Название','Статус','Заметка']};
}
export function runAgent(ctx,session,input,expected,model) {
  const {client,state,sid}=ctx;
  let text=stripModelCommand(input),s=norm(text),intent=classify(s);
  const root='/api/v1/clients/'+client.profile.id;
  const call=(method,path,body)=>bank(ctx,method,path,body);
  const get=path=>call('GET',path);
  const answer=(content,reason,card)=>{
    session.reason=reason;
    return {role:'assistant',content,reason,card,trace:[...ctx.trace]};
  };
  const pending=session.pending;
  if(yes.test(s)||no.test(s)){
    if(!pending || (expected!=null && String(expected)!==String(pending.id)))return answer('Этот запрос на подтверждение уже закрыт.','Действующего черновика для этого подтверждения нет.');
    if(no.test(s)){
      event(state,sid,'action.cancelled',{target:pending.id});closePending(state,session);
      return answer('Отменено.','Вы отклонили предложение. Отправки или создания представления не было.');
    }
    if(pending.kind==='view'){
      state.views.push({id:pending.id,title:pending.title,columns:pending.columns,rows:[],source:'custom'});
      session.pending=null;event(state,sid,'view.created',{target:pending.id});
      return answer('Представление «'+pending.title+'» создано. Теперь можно добавлять записи.','Вы подтвердили название и набор колонок.',{kind:'openView',id:pending.id});
    }
    event(state,sid,'payment.confirmed',{target:pending.id,explicit:input,amount:pending.row.amount,to:pending.row.to});
    ctx.confirmed=pending.id;
    const result=call('POST',root+'/documents/'+pending.id+'/sign');
    session.pending=null;
    return answer('Документ № '+result.id+' принят банком в симуляции.','Вы подтвердили '+moneyText(pending.row.amount)+' для '+pending.row.name+'. Банк проверил средства и зарезервировал сумму. Статус «Принят банком» ещё не подтверждает зачисление.',{kind:'receipt',row:unpack(result)});
  }
  if(/^(повтори запрос|попробуй снова|retry)$/i.test(s)&&session.retry){
    text=session.retry;s=norm(text);intent=classify(s);
  }
  const analysis=projectAnalysis(s);
  const followup=session.analysisRequest&&!analysis.names.length&&intent==='unknown'&&/\d/u.test(s);
  if(analysis.simulation&&!analysis.names.length&&intent!=='why'){
    return answer('Для сценария уточните: это расход или поступление?',
      'Сценарий изменяет только расчётный прогноз.');
  }
  if((analysis.names.length||followup)&&intent!=='why'){
    const accountReply=followup&&['ACCOUNT_REQUIRED','UNKNOWN_ACCOUNT'].includes(session.analysisRequest.code)&&/^(?:\d{4,}|by\d{2}[a-z0-9]+)$/u.test(s);
    const query=followup?`${session.analysisRequest.text} ${accountReply?'счёт ':''}${s}`:s;
    const {names,period}=projectAnalysis(query);
    if(names.includes('simulate_expense')&&names.includes('simulate_income')){
      return answer('Укажите один вариант: сценарий расхода или сценарий поступления.',
        'В одном сценарии можно смоделировать одну дополнительную операцию.');
    }
    const name=names.includes(model?.tool)?model.tool:names[0];
    session.retry=query;
    session.analysisRequest=null;
    session.slots=null;
    try{
      const {result,nextScenario}=runAnalysis({get,profile:get(root),name,period,text:query,previousScenario:session.lastScenario});
      if(nextScenario||name==='financial_forecast'||name==='compare_scenarios')session.lastScenario=nextScenario??null;
      const {title,rows,daily,explanation}=explainAnalysis(name,result);
      return answer(title+'.',rows.map(([label,value])=>`${label}: ${value}.`).join(' ')+' '+explanation,
        {kind:'analysis',title,rows,daily,explanation});
    }catch(error){
      if(!(error instanceof FinancialError))throw error;
      if(['ACCOUNT_REQUIRED','UNKNOWN_ACCOUNT','AMOUNT_REQUIRED'].includes(error.code))session.analysisRequest={text:query.slice(0,2000),code:error.code};
      const details={
        ACCOUNT_REQUIRED:error.message, UNKNOWN_ACCOUNT:error.message, AMOUNT_REQUIRED:error.message,
        MISSING_BALANCE:'Для расчёта нет подтверждённого остатка по выбранным счетам.',
        OUTSIDE_HORIZON:'Дата операции выходит за период прогноза. Укажите дату внутри периода.',
        INVALID_DATE:'Укажите корректную дату в формате ГГГГ-ММ-ДД.'
      };
      return answer(details[error.code]??'На этих данных не удалось построить расчёт.',
        'Анализ выполняется на подтверждённых банковских данных; платежи и остатки не менялись.');
    }
  }
  if(intent!=='unknown'&&intent!=='why')session.analysisRequest=null;
  let slots=session.slots||{};
  if(session.slots && (intent==='unknown'||intent===slots.intent))intent=slots.intent;else slots={};
  if(intent==='unknown'&&model?.intent)intent=model.intent;
  if(intent==='why')return {role:'assistant',content:session.reason||'Сначала задайте вопрос о финансах или создайте представление.',trace:session.messages.findLast(m=>m.role==='assistant'&&m.trace?.length)?.trace||[]};
  session.retry=text;
  if(intent==='unknown')return answer(model?.reply||'Могу найти операцию, подготовить платёж, рассчитать остаток или создать таблицу. Что хотите сделать?','Банковское действие по сообщению не определено.');
  if(pending)closePending(state,session);
  session.slots=null;
  if(intent==='view'){
    const v=viewProposal(text);
    session.pending={kind:'view',id:randomUUID(),...v};
    return answer('Создать представление «'+v.title+'» с такими колонками?', 'Название и поля взяты из запроса или шаблона. Таблица появится только после подтверждения.',{...session.pending});
  }
  if(intent==='balance'||intent==='forecast'){
    if(intent==='forecast')session.lastScenario=null;
    const profile=get(root), balances=[];
    for(const a of profile.accounts){
      try{balances.push(get('/api/v1/accounts/'+a+'/balance'));}catch(e){if(e.status!==404)throw e;}
    }
    const missing=profile.accounts.length-balances.length;
    const total=balances.reduce((n,x)=>n+amounts(x.balance),0)/100;
    const gap=missing?' По '+missing+' сч. отсутствует остаток. Общий баланс неизвестен.':'';
    if(!balances.length)return answer('В наборе нет доступных остатков для этого клиента. Выберите другую демо-компанию.','Профиль содержит '+profile.accounts.length+' сч. с подтверждённым балансом по 0 счетам.');
    const facts='Остатки банковского API: '+balances.map(x=>'••'+x.accountNumber.slice(-4)+' — '+moneyText(x.balance)).join(', ')+'.'+gap;
    if(intent==='balance')return answer('Доступно по известным счетам '+moneyText(total)+'.'+gap,facts,{kind:'balance',balances});
    const docs=get(root+'/documents?statusId=17041&dateFrom=2026-11-01&dateTo=2026-11-30&limit=100').documents.map(unpack);
    if(!docs.length)return answer('Известный остаток — '+moneyText(total)+'. Истории исполненных платежей за ноябрь недостаточно для прогноза.',facts+' В истории нет исполненных ноябрьских документов.');
    const spend=docs.reduce((n,x)=>n+amounts(x.amount),0)/100;
    const explanation=facts+' В ноябре исполнено '+docs.length+' платежей на '+moneyText(spend)+'. Допущение: расходы декабря повторят ноябрьские, поступления равны нулю. График будущих платежей отсутствует. Уже принятые в симуляции документы зарезервированы отдельно.';
    return answer('Если в декабре повторятся ноябрьские расходы, '+(total>=spend?'средств на известных счетах хватит.':'возникнет дефицит средств.')+gap,explanation,{kind:'forecast',total,spend,left:(amounts(total)-amounts(spend))/100});
  }
  const parties=get(root+'/counterparties').counterparties;
  const matched=matchParty(s,parties);
  if(matched.length>1){session.slots={intent};return answer('Выберите одного получателя: '+matched.map(p=>p.name).join(', ')+'.','В запросе нашлось несколько контрагентов.');}
  let party=matched[0]||slots.party;
  const refersLast=/повтори(?:ть)?(?: его| этот| последний| плат[её]ж| последнюю)?[.!]?$/i.test(s)||/этот|его|same|that payment/i.test(s);
  if(!party&&refersLast&&session.lastRow)party=parties.find(p=>p.unp===session.lastRow.unp);
  const parsed=slots.needPurpose?undefined:amountIn(s,party);
  const amount=parsed===undefined?slots.amount:parsed;
  const ask=(message,why,extra={})=>{session.slots={...slots,intent,party,amount,...extra};return answer(message,why);};
  if((intent==='pay'||intent==='repeat') && /(?:usd|eur|rub|доллар|евро|российск)/i.test(s))return ask('Демо-банк готовит платежи в BYN. Укажите сумму в BYN.','Указанная валюта отличается от валюты документа.',{amount:undefined});
  if((intent==='pay'||intent==='repeat') && amount===null)return ask('Укажите положительную сумму в BYN с точностью до копейки.','Сумма должна быть больше нуля и содержать не более двух знаков после запятой.',{amount:undefined});
  const dates={...slots.dates,...dateQuery(s)};
  const general=/^(?:(?:покажи|найди|повтори|повторить|история|все|последн[а-я]*|мой|мои|мне|платеж[а-я]*|операци[а-я]*|расход[а-я]*|по|счет[а-я]*|за|в|от|до|ноябр[а-я]*|декабр[а-я]*|прошл[а-я]*|месяц[а-я]*|\d+[.\d]*|[.?!])\s*)+$/u.test(s);
  if(!party && (intent==='pay'||(!general&&!/^(?:найди|повтори) (?:платеж|операцию) №\s*\d+[.!]?$/.test(s)))){
    return ask((intent==='pay'&&amount===undefined?'Укажите сумму и получателя. ':'Уточните контрагента. ')+(parties.length?'В справочнике: '+parties.map(p=>p.name).join(', ')+'.':'Справочник этого клиента пуст.'),'Без однозначного получателя нельзя выбрать реквизиты.',{dates});
  }
  const params=new URLSearchParams({docType:'PAYDOCBY',limit:'100',...dates});
  if(party)params.set('unp',party.unp);
  if(intent!=='search')params.set('statusId','17041');
  const docs=get(root+'/documents?'+params).documents.map(unpack);
  const requestedId=s.match(/(?:№|#)\s*(\d+)/)?.[1];
  const selected=intent==='repeat'?(requestedId||(!matched.length&&refersLast?session.lastRow?.id:null)):null;
  const row=selected?docs.find(d=>String(d.id)===String(selected)):docs[0];
  if(intent==='search'||intent==='repeat'){
    if(!row)return ask('Операций по этим условиям не найдено. Попробуйте другого контрагента или другой период.','Поиск банковских документов вернул 0 совпадений.',{dates:{}});
    session.lastRow=row;
    if(intent==='search')return answer('Последняя найденная операция — '+row.name+', '+moneyText(row.amount)+'.','В документах банка найдено '+docs.length+' совпадений. Выбрана самая поздняя дата, '+row.date+', документ № '+row.id+'.',{kind:'found',row});
    party=parties.find(p=>p.unp===row.unp);
  }
  if(!party)return ask('Не удалось сверить получателя со справочником. Уточните контрагента.','УНП операции отсутствует в справочнике.');
  const value=intent==='repeat'?(amount??row.amount):amount;
  if(value==null || value<=0)return ask('Какую сумму в BYN подготовить для '+party.name+'?', 'Сумма обязательна для черновика.');
  const profile=get(root);
  const source=row && profile.accounts.includes(row.from)?row.from:profile.accounts[0];
  if(!source)return answer('У компании нет доступного счёта для платежа.','В профиле клиента отсутствуют счета.');
  const balance=get('/api/v1/accounts/'+source+'/balance');
  const available=Number(balance.balance);
  if(available<value)return answer('На счёте ••'+source.slice(-4)+' доступно '+moneyText(available)+'. Для платежа '+moneyText(value)+' средств недостаточно.','Сравнил сумму с доступным остатком на счёте списания.');
  const purpose=intent==='repeat'?row.purpose:(text.match(/(?:назначение|за что)\s*[:—-]?\s*(.+)$/i)?.[1]||slots.purpose||(slots.needPurpose?text:null));
  if(!purpose)return ask('Укажите назначение платежа для '+party.name+' на '+moneyText(value)+'.','Получатель и сумма известны. Для нового платежа требуется назначение.',{needPurpose:true,amount:value});
  let risk;
  try{risk=paymentRisk(get,profile,balance,amounts(value));}
  catch(error){
    if(!(error instanceof FinancialError))throw error;
    risk={level:'insufficient_data',available:amounts(available),alternatives:[]};
  }
  const id=call('POST',root+'/documents',{docType:'PAYDOCBY'}).id;
  const attrs={PAYMENT_PURPOSE:purpose,COMMON_COLUMNS_DOC_DATE:asOf.split('-').reverse().join('.'),COMMON_COLUMNS_CUSTOMER_ACCOUNT:source,
    COMMON_COLUMNS_CONTRAGENT:party.name,COMMON_COLUMNS_CONTRAGENT_IDENTIFICATION_NUMBER:party.unp,
    COMMON_COLUMNS_CONTRAGENT_ACCOUNT:party.account,COMMON_COLUMNS_CONTRAGENT_BANK_BIC:party.bic,
    COMMON_COLUMNS_CUSTOMER_UNP:profile.unp,COMMON_COLUMNS_AMOUNT:value.toFixed(2),COMMON_COLUMNS_CUSTOMER_CURRENCY_CODE:'933'};
  const doc=call('PATCH',root+'/documents/'+id,{attributes:Object.entries(attrs).map(([enumName,value])=>({enumName,value}))});
  const draft=unpack(doc);
  session.pending={kind:'payment',id,row:draft,risk:{...risk,revision:id}};
  const discrepancy=intent==='repeat' && row.to!==party.account?' Счёт в истории отличается от справочника. Проверьте текущий счёт получателя.':'';
  return answer('Черновик подготовлен. Проверьте реквизиты и подтвердите отправку в демо-банк.'+discrepancy,
    (intent==='repeat'?'Сумма и назначение основаны на документе № '+row.id+'. ':'Сумма и назначение получены из диалога. ')+
    'Реквизиты сверены по УНП '+party.unp+'. На счёте списания '+moneyText(available)+'.'+discrepancy,session.pending);
}
