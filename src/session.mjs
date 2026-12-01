import { randomInt, randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { explainable, explainBankFailure } from './agent.mjs';
import { BankError, DOC, InputError, STATUS, fields, mask, minor, record } from './mock-bank.mjs';
import { sections, widgets } from '../public/shared.js';

export function newSession(dataset, profileIndex = 0) {
  return {
    profileIndex, messages: [], payments: {}, verification: {}, attempts: {}, view: {},
    workspace: { order: [], hidden: [], pins: [] }, context: {}, audit: [], fault: null,
    bank: { sequence: dataset.lastDocumentId, documents: {}, idempotency: {} },
  };
}

export function sessionStore(directory, dataset) {
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  const file = id => join(directory, `${id}.json`);
  return {
    open(id) {
      if (id && /^[a-f0-9-]{36}$/u.test(id)) {
        try {
          return { id, state: JSON.parse(readFileSync(file(id), 'utf8')), fresh: false };
        } catch (error) {
          if (error.code !== 'ENOENT') throw error;
        }
      }
      return { id: randomUUID(), state: newSession(dataset), fresh: true };
    },
    save(id, value) {
      const target = file(id);
      writeFileSync(`${target}.tmp`, JSON.stringify(value), { mode: 0o600 });
      renameSync(`${target}.tmp`, target);
    },
  };
}

export function changeWorkspace(state, action, target) {
  if (typeof action !== 'string' || typeof target !== 'string') throw new InputError('Укажите действие и виджет.');
  const space = state.workspace;
  if (action === 'pin' || action === 'unpin') {
    if (!Object.hasOwn(widgets, target) || !state.view[target]) throw new InputError('Этот виджет ещё недоступен.', 404);
    if (action === 'pin' && !space.pins.includes(target)) space.pins.push(target);
    if (action === 'unpin') space.pins = space.pins.filter(item => item !== target);
    return;
  }
  if (!['hide', 'restore'].includes(action) || !Object.hasOwn(sections, target) || !space.order.includes(target)) {
    throw new InputError('Раздел ещё недоступен.', 404);
  }
  if (action === 'hide' && !space.hidden.includes(target)) space.hidden.push(target);
  if (action === 'restore') space.hidden = space.hidden.filter(item => item !== target);
}

const lifetime = 120_000;
const resendDelay = 15_000;
const seriesLifetime = 360_000;

function challengeView(challenge, time) {
  return {
    phone: '•• 42', expiresAt: challenge.expiresAt, resendAt: challenge.issuedAt + resendDelay,
    attempts: challenge.attempts, sends: challenge.sends, retryAt: challenge.firstSentAt + seriesLifetime, serverTime: time,
  };
}

function demoDelivery(challenge, time) {
  return {
    verification: challengeView(challenge, time),
    ...(challenge.attempts > 0 && time < challenge.expiresAt ? { demoSms: { phone: '•• 42', code: challenge.code } } : {}),
  };
}

function issueCode(time, existing, revision) {
  const value = String(randomInt(100_000, 1_000_000));
  const code = value === existing?.code ? String(value === '999999' ? 100000 : Number(value) + 1) : value;
  return {
    code, revision, issuedAt: time, expiresAt: time + lifetime, firstSentAt: existing?.firstSentAt ?? time,
    attempts: 3, sends: (existing?.sends ?? 0) + 1,
  };
}

const actions = new Set(['approve', 'resend', 'verify', 'cancel']);
const paymentId = value => String(value).match(/^[0-9]{1,15}$/u)?.[0];

export function changePayment(state, bank, now, { action, id: rawId, code }) {
  const id = paymentId(rawId);
  if (!actions.has(action) || !id) throw new InputError('Неизвестное действие с документом.');
  const payment = state.payments[id];
  if (!payment) throw new InputError('Черновик не найден.', 404);
  const document = state.bank.documents[id];
  const start = state.audit.length;
  const at = now();
  if (action === 'cancel') {
    if (payment.status === 'cancelled') return {};
    if (payment.status !== 'draft') throw new InputError('Банк уже принял этот документ.', 409);
    payment.status = 'cancelled';
    delete state.attempts[payment.revision];
    delete state.verification[id];
    record(state, now, 'payment.declined', { documentId: payment.id, channel: 'card' });
    explainable(state, start, 'Отправка отменена. Банк не получил запрос на подписание.', { cards: [{ type: 'payment', id: payment.id }] });
    return {};
  }
  if (action === 'verify' && (typeof code !== 'string' || !/^[0-9]{6}$/u.test(code))) throw new InputError('Введите шесть цифр из СМС.');
  if (action === 'verify' && payment.status === 'accepted') return {};
  if (payment.status !== 'draft' || document.status.id !== STATUS.ready) throw new InputError('Этот документ не готов к подписанию.', 409);
  if (!state.audit.some(event => event.type === 'payment.presented' && event.documentId === payment.id && event.revision === payment.revision)) {
    throw new InputError('Сначала получите карточку с актуальными реквизитами.', 409);
  }
  const current = state.verification[id];
  if (action === 'verify') {
    if (!current || current.revision !== payment.revision) throw new InputError('Сначала подтвердите реквизиты и получите код.', 409);
    if (at >= current.expiresAt) throw new InputError('Срок действия кода истёк. Запросите новый.', 409);
    if (!current.attempts) throw new InputError('Попытки закончились. Запросите новый код.', 429);
    if (code !== current.code) {
      current.attempts--;
      record(state, now, 'payment.code_rejected', { documentId: payment.id, attempts: current.attempts });
      return {
        http: 422, verification: challengeView(current, at),
        error: current.attempts ? `Неверный код. Осталось попыток: ${current.attempts}.` : 'Попытки закончились. Запросите новый код.',
      };
    }
    checkFunds(bank, document, payment);
    record(state, now, 'payment.confirmed', { documentId: payment.id, revision: payment.revision, channel: 'OTP_SMS' });
    current.confirmed = true;
    try {
      const response = bank.sign(payment.id, payment.key, code);
      payment.status = 'accepted';
      delete state.attempts[payment.revision];
      delete state.verification[id];
      explainable(state, start, `Документ подписан. Статус: «${response.status.name}». Это не подтверждение исполнения или списания.`, {
        cards: [{ type: 'payment', id: payment.id }],
        facts: ['Код проверен и факт подтверждения записан перед POST /sign.', `Банк вернул HTTP 200 и статус ${response.status.id}. Баланс и история исполненных платежей не изменились.`],
        suggestions: [{ label: 'Показать статус документа', text: 'Покажи статус документа', icon: 'receipt' }],
      });
    } finally {
      if (state.verification[id]) delete state.verification[id].confirmed;
    }
    return {};
  }
  if (action === 'resend') {
    if (!current) throw new InputError('Сначала подтвердите реквизиты.', 409);
    if (at < current.issuedAt + resendDelay) throw new InputError('Подождите 15 секунд перед повторной отправкой.', 429);
  } else {
    checkFunds(bank, document, payment);
    record(state, now, 'payment.approved', { documentId: payment.id, revision: payment.revision, channel: 'card' });
  }
  const active = current && at < current.firstSentAt + seriesLifetime ? current : null;
  if (active && action === 'approve') return demoDelivery(active, at);
  if (active?.sends >= 3) throw new InputError('Лимит отправок исчерпан. Дождитесь окончания паузы.', 429);
  const next = issueCode(at, active, payment.revision);
  state.verification[id] = next;
  record(state, now, 'payment.code_issued', { documentId: payment.id, send: next.sends });
  return demoDelivery(next, at);
}

function checkFunds(bank, document, payment) {
  const values = fields(document);
  const row = bank.balance(values[DOC.payer]);
  payment.available = minor(row.balance);
  if (!(payment.available >= minor(values[DOC.amount]))) throw new InputError('На выбранном счёте недостаточно средств. Запрос на подписание не отправлен.', 409);
}

export function paymentFailure(state, error, start) {
  if (!(error instanceof BankError)) return { http: error.status, error: error.message };
  const message = explainBankFailure(error);
  explainable(state, start, message, {
    facts: error.operation === 'sign'
      ? ['В этой mock-среде банк вернул ошибку до принятия документа. Исполнение не подтверждено. Можно повторить подписание в том же окне.']
      : ['Банковская проверка не завершена. Отправка не подтверждена.'],
  });
  return { http: error.status, error: message };
}

export function snapshot(state, dataset) {
  const payments = Object.fromEntries(Object.values(state.payments).map(payment => {
    const doc = state.bank.documents[payment.id];
    const values = fields(doc);
    const amount = minor(values[DOC.amount]);
    return [payment.id, {
      id: payment.id, status: payment.status, bankStatus: doc.status, amount, currency: 'BYN',
      party: values[DOC.recipient], details: mask(values[DOC.account]), account: mask(values[DOC.payer]),
      memo: values[DOC.purpose], available: payment.available, sufficient: payment.available >= amount,
      sourceId: payment.sourceId, number: values[DOC.number],
    }];
  }));
  return {
    today: dataset.today, messages: state.messages, profile: { index: state.profileIndex, count: dataset.profiles.length },
    workspace: state.workspace, view: state.view, payments, fault: state.fault,
  };
}
