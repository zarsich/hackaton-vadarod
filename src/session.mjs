import { randomInt, randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { agendaCard, balanceCard, directoryCard, invoiceCard, addMessage } from './agent.mjs';
import { cashFlow, connect, InputError, paymentView, resolvePayment } from './connectors.mjs';
import { createDemo, shiftDay, sum, TODAY } from './demo.mjs';
import { sections, widgets } from '../public/shared.js';

export function newSession() {
  return {
    data: createDemo(),
    messages: [],
    payments: {},
    verification: {},
    workspace: { order: [], hidden: [], pins: [] },
    context: {},
    profile: {},
  };
}

export function sessionStore(directory) {
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  const file = id => join(directory, `${id}.json`);
  const save = (id, value) => {
    const target = file(id);
    writeFileSync(`${target}.tmp`, JSON.stringify(value), { mode: 0o600 });
    renameSync(`${target}.tmp`, target);
  };
  return {
    open(id) {
      if (id && /^[a-f0-9-]{36}$/u.test(id)) {
        try {
          return { id, state: JSON.parse(readFileSync(file(id), 'utf8')), fresh: false };
        } catch (error) {
          if (error.code !== 'ENOENT') throw error;
        }
      }
      return { id: randomUUID(), state: newSession(), fresh: true };
    },
    save,
  };
}

export function changeWorkspace(state, action, target) {
  const space = state.workspace;
  if (action === 'pin' || action === 'unpin') {
    if (!Object.hasOwn(widgets, target) || !space.order.includes(widgets[target].area)) {
      throw new InputError('Этот виджет ещё недоступен.', 404);
    }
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

const codeLifetime = 120_000;
const resendDelay = 15_000;
const seriesLifetime = 360_000;

function challengeView(challenge, now) {
  return {
    phone: '•• 42', expiresAt: challenge.issuedAt + codeLifetime,
    resendAt: challenge.issuedAt + resendDelay, attempts: challenge.attempts, sends: challenge.sends,
    retryAt: challenge.firstSentAt + seriesLifetime, serverTime: now,
  };
}

function demoDelivery(challenge, now) {
  const view = challengeView(challenge, now);
  return {
    verification: view,
    ...(view.attempts > 0 && now < view.expiresAt ? { demoSms: { phone: view.phone, code: challenge.code } } : {}),
  };
}

function issueCode(now, existing) {
  const code = String(randomInt(100_000, 1_000_000));
  return {
    code: code === existing?.code ? String(code === '999999' ? 100000 : Number(code) + 1) : code,
    issuedAt: now, firstSentAt: existing?.firstSentAt ?? now, attempts: 3, sends: (existing?.sends ?? 0) + 1,
  };
}

export function changePayment(state, action, id, code, now = Date.now()) {
  if (!['approve', 'resend', 'verify', 'cancel'].includes(action) || typeof id !== 'string') {
    throw new InputError('Неизвестное действие с платежом.');
  }
  const payment = Object.hasOwn(state.payments, id) ? state.payments[id] : null;
  if (!payment) throw new InputError('Черновик платежа не найден.', 404);
  state.verification ??= {};
  const services = connect(state.data);
  if (action === 'cancel') {
    if (resolvePayment(state, services, id, 'cancel')) {
      delete state.verification[id];
      addMessage(state, 'assistant', 'Черновик отменён. Денег со счёта не списано.', {
        cards: [{ type: 'payment', id }],
      });
    }
    return {};
  }
  if (action === 'verify' && payment.status === 'paid') return {};
  if (payment.status !== 'draft') throw new InputError('Этот черновик больше недоступен.', 409);

  const current = state.verification[id];
  if (action === 'verify') {
    if (!current) throw new InputError('Сначала одобрите черновик и получите код.', 409);
    if (now >= current.issuedAt + codeLifetime) throw new InputError('Срок действия кода истёк. Запросите новый.', 409);
    if (!current.attempts) throw new InputError('Попытки закончились. Запросите новый код.', 429);
    if (typeof code !== 'string' || !/^[0-9]{6}$/u.test(code)) throw new InputError('Введите шесть цифр из СМС.');
    if (code !== current.code) {
      current.attempts--;
      return {
        verification: challengeView(current, now),
        error: current.attempts ? `Неверный код. Осталось попыток: ${current.attempts}.` : 'Попытки закончились. Запросите новый код.',
      };
    }
    if (resolvePayment(state, services, id, 'confirm')) {
      delete state.verification[id];
      addMessage(state, 'assistant', 'Демо-платёж проведён. Операция появилась в выписке, остаток на счёте обновлён.', {
        cards: [{ type: 'payment', id }],
        trace: [
          { source: 'Банк', detail: 'Код из СМС проверен; остаток проверен повторно' },
          { source: 'Банк', detail: 'Демо-списание добавлено в выписку' },
          ...(payment.obligationId ? [{ source: 'Учёт', detail: 'Обязательство закрыто' }] : []),
        ],
        suggestions: [{ label: 'Показать операцию', text: 'Покажи операцию по последнему платежу', icon: 'receipt' }],
      });
    }
    return {};
  }

  const view = paymentView(services, payment);
  if (view.closed) throw new InputError('Обязательство уже закрыто.', 409);
  if (!view.sufficient) throw new InputError('На выбранном счёте недостаточно денег для оплаты.', 409);
  if (action === 'resend') {
    if (!current) throw new InputError('Сначала одобрите черновик.', 409);
    if (now < current.issuedAt + resendDelay) throw new InputError('Подождите 15 секунд перед повторной отправкой.', 429);
  }
  const active = current && now < current.firstSentAt + seriesLifetime ? current : null;
  if (active && action === 'approve') return demoDelivery(active, now);
  if (active?.sends >= 3) throw new InputError('Лимит отправок исчерпан. Дождитесь окончания паузы.', 429);
  const next = issueCode(now, active);
  state.verification[id] = next;
  return demoDelivery(next, now);
}

export function snapshot(state) {
  const services = connect(state.data);
  const view = {};
  if (state.workspace.order.includes('finance')) {
    const rows = services.bank.transactions();
    view.balance = balanceCard(services);
    view.cash = { type: 'cash', ...cashFlow(services, TODAY, shiftDay(TODAY, 6)) };
    view.transactions = {
      type: 'transactions', rows, inflow: sum(rows.filter(row => row.amount > 0), 'amount'),
      outflow: -sum(rows.filter(row => row.amount < 0), 'amount'),
    };
  }
  if (state.workspace.order.includes('clients')) {
    view.invoices = invoiceCard(services);
    view.directory = directoryCard(services);
  }
  if (state.workspace.order.includes('plan')) view.agenda = agendaCard(services);
  return {
    today: TODAY, messages: state.messages, profile: state.profile, workspace: state.workspace, view,
    payments: Object.fromEntries(Object.values(state.payments).map(row => [row.id, paymentView(services, row)])),
  };
}
