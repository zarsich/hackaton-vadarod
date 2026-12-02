import {randomInt, randomUUID} from 'node:crypto';
import {amounts, asOf, bank, event, money, requireThat, unpack} from '../bank.mjs';
import {FinancialError} from './analytics/index.mjs';
import {paymentRisk} from './saldo-analysis.mjs';

const byn = value => `${money(value)} BYN`;
const norm = value => value.toLocaleLowerCase('ru').replace(/ё/g, 'е').replace(/[«»"“”]/g, '').trim()
  .replace(/^(?:ооо|оао|зао|руп|ип)\s+/u,'');
const compact = value => value.replace(/\s/g, '').toUpperCase();
const codeLifetime = 5 * 60 * 1000;

export function closePending(state, session) {
  if (session.pending?.kind === 'payment') {
    const doc = state.documents.find(item => item.id === session.pending.id && item.session === session.id);
    if (doc?.status.name === 'Черновик') doc.status = {id:-1,name:'Отменён'};
  }
  session.pending = null;
  delete session.paymentCode;
}

export function showPaymentForm(session, fields, attachment) {
  const form = {kind:'paymentForm',id:randomUUID(),fields, ...(attachment && {attachment})};
  session.pending = form;
  return form;
}

export function partyFields(party) {
  return party ? {
    recipientName:party.name, recipientUnp:party.unp,
    recipientAccount:party.account, recipientBic:party.bic,
  } : {};
}

export function preparePayment(ctx, session, {profile, party, source, balance, value, purpose, repeated, origin = 'chat'}) {
  const root = `/api/v1/clients/${profile.id}/documents`;
  const call = (method, path, body) => bank(ctx, method, path, body);
  const available = Number(balance.balance);
  requireThat(available >= value,
    `На счёте ••${source.slice(-4)} доступно ${byn(available)}. Для платежа ${byn(value)} средств недостаточно.`, 409);

  let risk;
  try {
    risk = paymentRisk(path => call('GET', path), profile, balance, amounts(value));
  } catch (error) {
    if (!(error instanceof FinancialError)) throw error;
    risk = {level:'insufficient_data',available:amounts(available),alternatives:[]};
  }

  const previous = session.pending;
  if (previous?.kind === 'payment') event(ctx.state, ctx.sid, 'payment.revision.invalidated', {target:previous.id});
  closePending(ctx.state, session);
  const id = call('POST', root, {docType:'PAYDOCBY'}).id;
  const fields = {
    PAYMENT_PURPOSE:purpose, COMMON_COLUMNS_DOC_DATE:asOf.split('-').reverse().join('.'),
    COMMON_COLUMNS_CUSTOMER_ACCOUNT:source, COMMON_COLUMNS_CUSTOMER_UNP:profile.unp,
    COMMON_COLUMNS_CONTRAGENT:party.name, COMMON_COLUMNS_CONTRAGENT_IDENTIFICATION_NUMBER:party.unp,
    COMMON_COLUMNS_CONTRAGENT_ACCOUNT:party.account, COMMON_COLUMNS_CONTRAGENT_BANK_BIC:party.bic,
    COMMON_COLUMNS_AMOUNT:value.toFixed(2), COMMON_COLUMNS_CUSTOMER_CURRENCY_CODE:'933',
  };
  const attributes = Object.entries(fields).map(([enumName, value]) => ({enumName,value}));
  const row = unpack(call('PATCH', `${root}/${id}`, {attributes}));
  const documentOrigin=origin==='document'||previous?.documentOrigin===true;
  const card = {kind:'payment',id,row,risk:{...risk,revision:id},...(documentOrigin&&{documentOrigin:true})};
  session.pending = card;
  session.slots = null;

  const discrepancy = repeated && repeated.to !== party.account
    ? ' Счёт в истории отличается от справочника. Проверьте текущий счёт получателя.' : '';
  const sourceText = repeated ? `Сумма и назначение взяты из документа № ${repeated.id}.`
    : origin === 'chat' ? 'Сумма и назначение получены из диалога.'
      : 'Сумма, назначение и реквизиты взяты из заполненной формы.';
  const recipientText = party.counterparty_id != null ? ' Реквизиты сверены со справочником.'
    : ' Получатель введён вручную. Сверьте его реквизиты с исходным документом.';
  return {
    card,
    content:`Черновик подготовлен. Проверьте реквизиты и подтвердите отправку в демо-банк.${discrepancy}`,
    reason:`${sourceText}${recipientText} На счёте списания доступно ${byn(available)}.${discrepancy}`,
  };
}

export function applyPaymentForm(ctx, session, revision, fields) {
  const pending = session.pending;
  requireThat(['payment','paymentForm'].includes(pending?.kind) && String(pending.id) === String(revision),
    'Форма устарела. Откройте актуальный черновик.', 409);
  requireThat(fields && typeof fields === 'object' && !Array.isArray(fields), 'Заполните поля формы.');
  function read(key, limit) {
    const value = fields[key] ?? '';
    requireThat(typeof value === 'string' && value.length <= limit, 'Проверьте длину полей формы.');
    return value.trim();
  }
  const name = read('recipientName', 160);
  const unp = compact(read('recipientUnp', 24));
  const account = compact(read('recipientAccount', 48));
  const bic = compact(read('recipientBic', 20));
  const rawAmount = read('amount', 40);
  const value = Number(rawAmount.replace(/\s/g, '').replace(',', '.'));
  const purpose = read('purpose', 500);
  const source = compact(read('source', 48));
  requireThat(/^(?:\d+|\d{1,3}(?:[ \u00a0\u202f]\d{3})+)(?:[.,]\d{1,2})?$/.test(rawAmount) && value > 0 && value <= 1e10,
    'Введите положительную сумму в BYN с точностью до копейки.');
  requireThat(purpose, 'Укажите назначение платежа.');

  const root = `/api/v1/clients/${ctx.client.profile.id}`;
  const profile = bank(ctx, 'GET', root);
  requireThat(profile.accounts.includes(source), 'Выберите счёт списания вашей компании.');
  const {counterparties} = bank(ctx, 'GET', `${root}/counterparties`);
  const matches = counterparties.filter(party => (unp && party.unp === unp) || (name && norm(party.name) === norm(name)));
  requireThat(matches.length <= 1, 'Название и УНП относятся к разным контрагентам.');
  const known = matches[0];
  if (known) {
    requireThat((!name || norm(known.name) === norm(name)) && (!unp || known.unp === unp) &&
      (!account || compact(known.account) === account) && (!bic || compact(known.bic) === bic),
    'Реквизиты отличаются от справочника получателей. Проверьте название, УНП, счёт и БИК.');
  } else {
    requireThat(name && /^\d{9}$/.test(unp) && /^BY\d{2}[A-Z]{4}[A-Z0-9]{20}$/.test(account) &&
      /^[A-Z]{4}BY[A-Z0-9]{2}(?:[A-Z0-9]{3})?$/.test(bic),
    'Для нового получателя укажите название, УНП из 9 цифр, белорусский IBAN и БИК.');
  }
  const party = known ?? {name,unp,account,bic};
  requireThat(!profile.accounts.includes(party.account), 'Укажите счёт получателя вне счетов этой компании.');
  const balance = bank(ctx, 'GET', `/api/v1/accounts/${source}/balance`);
  const origin=pending.attachment?.origin==='document'||pending.documentOrigin?'document':'form';
  const result=preparePayment(ctx, session, {profile,party,source,balance,value,purpose,origin});
  if(origin==='document')event(ctx.state,ctx.sid,'document.used',{tool:'payment.draft',count:1,status:'ok'});
  return result;
}

export function issuePaymentCode(ctx, session) {
  requireThat(session.pending?.kind === 'payment', 'Нет черновика для подтверждения.',409);
  const revision = session.pending.id;
  const previous = session.paymentCode;
  const sample = randomInt(100000, previous ? 999999 : 1000000);
  const code = String(previous && sample >= Number(previous.code) ? sample+1 : sample);
  const expiresAt = Date.now() + codeLifetime;
  session.paymentCode = {revision,code,expiresAt,remaining:5,requestId:ctx.requestId};
  ctx.paymentVerification = {revision,code,expiresAt};
  if (previous) event(ctx.state, ctx.sid, 'payment.code.invalidated', {target:previous.revision});
  event(ctx.state, ctx.sid, 'payment.code.issued', {target:revision});
}

export function verifyPaymentCode(ctx, session, revision, code) {
  const pending = session.pending;
  const challenge = session.paymentCode;
  if (pending?.kind !== 'payment' || String(pending.id) !== String(revision) || challenge?.revision !== pending.id) {
    return {status:409,error:'Запросите код для актуального черновика.'};
  }
  if (challenge.expiresAt <= Date.now() || challenge.remaining <= 0) {
    delete session.paymentCode;
    return {status:409,error:'Код больше не действует. Запросите новый.'};
  }
  if (typeof code !== 'string' || !/^\d{6}$/.test(code) || challenge.code !== code) {
    challenge.remaining--;
    return {status:400,error:challenge.remaining
      ? 'Неверный код. Проверьте цифры и попробуйте ещё раз.' : 'Попытки закончились. Запросите новый код.'};
  }
  ctx.confirmed = pending.id;
  const doc = bank(ctx, 'POST', `/api/v1/clients/${ctx.client.profile.id}/documents/${pending.id}/sign`);
  closePending(ctx.state, session);
  event(ctx.state, ctx.sid, 'payment.confirmed', {target:pending.id,
    ...(pending.documentOrigin?{source:'document'}:session.documentOwner?{}:{amount:pending.row.amount,to:pending.row.to})});
  return {
    content:`Документ № ${doc.id} принят банком в симуляции.`,
    reason:`Код подтверждён. Банк проверил средства и зарезервировал ${byn(pending.row.amount)} для ${pending.row.name}. Зачисление ещё не подтверждено.`,
    card:{kind:'receipt',row:unpack(doc)},
  };
}
