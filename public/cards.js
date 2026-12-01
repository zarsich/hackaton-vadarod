import { button, date, el, icon, money, range, vector } from './ui.js';
import { widgets } from './shared.js';

const headings = {
  balance: ['Остатки на счетах', 'wallet'], cash: ['Прогноз по истории', 'chart'],
  funds: ['Проверка суммы', 'wallet'], transactions: ['Платёжные документы', 'receipt'],
  payment: ['Черновик платежа', 'receipt'],
};

function frame(type, body, env, { title, sub, badge, widget = true } = {}) {
  const [name, glyph] = headings[type];
  const heading = el('div', 'document-heading', el('span', 'document-icon', icon(glyph)),
    el('div', '', el('h3', '', title ?? name), sub && el('p', 'document-subtitle', sub)));
  let pin;
  if (widget && widgets[type] && !env.overview) {
    const pinned = env.pinned(type);
    pin = button(pinned ? 'Закреплено' : 'Закрепить', {
      className: 'quiet pin-button', glyph: pinned ? 'check' : 'pin',
      title: pinned ? 'Убрать виджет с главной' : 'Закрепить виджет на главной',
      focus: `${env.key}-${type}-pin`, action: () => env.pin(type),
    });
    pin.setAttribute('aria-pressed', String(pinned));
  }
  return el('article', `document document-${type}`, el('header', 'document-header', heading, badge ?? pin), ...body);
}

const pill = (text, tone = 'neutral') => el('span', `pill ${tone}`, text);
const empty = text => el('p', 'empty-inline', text);
const metric = (label, value, tone = '') => el('div', 'metric', el('span', '', label), el('strong', `amount ${tone}`, value));
const fieldList = fields => el('dl', 'payment-fields', fields.flatMap(([label, value]) => [el('dt', '', label), el('dd', '', value)]));
const notes = (heading, values) => values?.length ? el('section', 'evidence-group', el('h4', '', heading),
  el('ul', '', values.map(value => el('li', '', value)))) : null;

function balance(data, env) {
  return frame('balance', [
    el('div', 'balance-total', el('span', '', 'Подтверждённый остаток'), el('strong', 'amount', money(data.available, data.currency))),
    el('div', 'lines', data.accounts.map(account => el('div', 'data-line', el('strong', '', account.title),
      el('span', 'amount', money(account.balance, account.currency))))),
    data.warnings?.map(warning => el('p', 'payment-note warning-ink', warning)),
  ], env, { sub: 'Банк · профиль клиента и баланс', widget: env.pinAvailable('balance') });
}

function funds(data, env) {
  const difference = data.available - data.amount;
  return frame('funds', [el('div', 'metric-grid',
    metric('Сумма', money(data.amount, data.currency)), metric('Доступно', money(data.available, data.currency)),
    metric(difference < 0 ? 'Не хватает' : 'Останется', money(Math.abs(difference), data.currency),
      difference < 0 ? 'warning-ink' : 'positive-ink'),
  )], env, { sub: `${data.account} · без прогноза расходов` });
}

function comparison(data) {
  const max = Math.max(data.available, data.projected, 1);
  const bars = vector('svg', { viewBox: '0 0 300 18', preserveAspectRatio: 'none', 'aria-hidden': 'true' });
  for (const [y, value, style] of [[1, data.available, 'bar-available'], [11, data.projected, 'bar-committed']]) {
    bars.append(vector('rect', { x: 0, y, width: 300, height: 6, rx: 2, class: 'bar-track' }),
      vector('rect', { x: 0, y, width: 300 * Math.max(0, value) / max, height: 6, rx: 2, class: style }));
  }
  return el('div', 'comparison', el('div', 'comparison-labels', el('span', '', 'Остаток'), el('span', '', 'Расход')), bars);
}

function cash(data, env) {
  const gap = data.remaining < 0;
  return frame('cash', [
    el('div', 'metric-grid', metric('Остаток сейчас', money(data.available, data.currency)),
      metric('Прогноз расходов', money(data.projected, data.currency)),
      metric(gap ? 'Может не хватить' : 'Может остаться', money(Math.abs(data.remaining), data.currency), gap ? 'warning-ink' : 'positive-ink')),
    comparison(data),
    el('p', 'cash-note', `История: ${money(data.spent, data.currency)} за 30 дней. Прогноз на ${data.horizon} дн., до ${date(data.until)}.`),
    el('details', 'data-details',
      el('summary', '', 'Данные и допущения', icon('chevron', 16)),
      notes('Факты', data.facts), notes('Допущения', data.assumptions)),
  ], env, { sub: `История: ${range(data.from, data.through)}` });
}

function transactions(data, env) {
  const rows = data.rows ?? [];
  let body;
  if (rows.length === 1) {
    const row = rows[0];
    body = el('div', 'payment-main', metric('Сумма документа', money(row.amount, row.currency)),
      fieldList([
        ['Документ', `№${row.number ?? row.id} · ${date(row.day)}`], ['Получатель', row.party ?? 'Не указан'],
        ['Назначение', row.purpose], ['Счёт списания', row.payerMask], ['Статус банка', row.status.name],
        ...(row.execution ? [['Дата исполнения', date(row.execution)]] : []),
      ]));
  } else if (rows.length) {
    const headers = ['Дата', 'Получатель / назначение', 'Сумма'];
    const table = el('table', '', el('caption', 'sr-only', 'Платёжные документы'),
      el('thead', '', el('tr', '', headers.map((header, i) => {
        const node = el('th', i === 2 ? 'numeric' : '', header);
        node.scope = 'col';
        return node;
      }))),
      el('tbody', '', rows.map(row => el('tr', '', el('td', '', date(row.day, true)),
        el('td', '', el('div', 'cell-main', el('strong', '', row.party ?? 'Не указан'), el('small', '', `№${row.number ?? row.id} · ${row.purpose}`))),
        el('td', 'numeric', money(row.amount, row.currency))))));
    body = el('div', 'table-wrap', table);
    body.tabIndex = 0;
    body.setAttribute('role', 'region');
    body.setAttribute('aria-label', 'Платёжные документы');
  } else {
    body = empty('По выбранным условиям документов нет.');
  }
  return frame('transactions', [body], env, { title: data.title, sub: data.source });
}

function payment(data, env) {
  if (!data) return empty('Документ платежа недоступен.');
  const accepted = data.status === 'accepted';
  const draft = data.status === 'draft';
  if (env.compact && !draft) {
    return el('p', 'payment-status', icon(accepted ? 'check' : 'receipt', 16), accepted ? data.bankStatus.name : 'Отправка отменена');
  }
  const controls = [];
  if (draft) {
    const approve = button('Одобрить и получить код', { className: 'primary', focus: `confirm-${data.id}`,
      action: () => env.pay(data.id, 'approve') });
    approve.disabled = !data.sufficient;
    controls.push(approve, button('Отменить отправку', { className: 'quiet', focus: `cancel-${data.id}`,
      action: () => env.pay(data.id, 'cancel') }));
  }
  const note = draft ? data.sufficient ? 'Одобрение ещё не отправляет документ. Подписание откроется в отдельном окне.' :
    `Недостаточно средств. На счёте доступно ${money(data.available, data.currency)}.` :
    accepted ? 'Банк принял документ. Списание и исполнение не подтверждены.' : 'Запрос на подписание не отправлялся.';
  return frame('payment', [
    el('div', 'payment-main', metric('Сумма', money(data.amount, data.currency)),
      fieldList([['Получатель', `${data.party} · ${data.details}`], ['Счёт списания', data.account], ['Назначение', data.memo],
        ...(data.sourceId ? [['Источник', `Исполненный документ ID ${data.sourceId}`]] : [])])),
    el('p', `payment-note ${draft && !data.sufficient ? 'warning-ink' : ''}`, note),
    controls.length ? el('div', 'payment-actions', controls) : null,
  ], env, {
    title: draft ? 'Черновик платежа' : 'Платёжный документ', sub: `Документ №${data.number}`,
    badge: pill(data.status === 'cancelled' ? 'Отменён' : data.bankStatus.name, accepted ? 'success' : 'neutral'),
  });
}

const renderers = { balance, funds, cash, transactions };
export function renderCard(card, env) {
  if (card.type === 'payment') return payment(env.payments[card.id], env);
  if (Object.hasOwn(renderers, card.type)) return renderers[card.type](card, env);
  return null;
}
