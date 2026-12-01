import { button, date, day, el, icon, money, range, signed, vector } from './ui.js';
import { widgets } from './shared.js';

const titles = {
  balance: ['Остатки на счетах', 'wallet'],
  funds: ['Проверка суммы', 'wallet'],
  cash: ['Деньги на обязательные платежи', 'chart'],
  invoices: ['Неоплаченные счета', 'users'],
  directory: ['Клиенты', 'users'],
  transactions: ['Банковская выписка', 'receipt'],
  agenda: ['Планирование', 'calendar'],
  payment: ['Демо-платёж', 'receipt'],
};

function frame(type, body, env, { title, sub, badge, widget = true } = {}) {
  const [defaultTitle, glyph] = titles[type];
  const heading = el('div', 'document-heading', el('span', 'document-icon', icon(glyph)), el('div', '',
    el('h3', '', title ?? defaultTitle),
    sub && el('p', 'document-subtitle', sub),
  ));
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
const line = (title, sub, amount, tone = '') => el('div', 'data-line', el('div', '',
  el('strong', '', title), sub && el('small', '', sub),
), el('span', `amount ${tone}`, amount));

function table(label, columns, rows) {
  const head = el('tr', '', columns.map(column => {
    const cell = el('th', column.numeric ? 'numeric' : '', column.label);
    cell.scope = 'col';
    return cell;
  }));
  const body = rows.map(row => el('tr', '', row.map((cell, index) => el('td', columns[index].numeric ? 'numeric' : '', cell))));
  const wrap = el('div', 'table-wrap', el('table', '', el('caption', 'sr-only', label), el('thead', '', head), el('tbody', '', body)));
  wrap.tabIndex = 0;
  wrap.setAttribute('role', 'region');
  wrap.setAttribute('aria-label', label);
  return wrap;
}

function balances(data, env) {
  return frame('balance', [
    el('div', 'balance-total', el('span', '', 'Всего доступно'), el('strong', 'amount', money(data.available))),
    el('div', 'lines', data.accounts.map(account => line(account.title, `•• ${account.last4}`, money(account.balance)))),
  ], env, { sub: 'Банк · демо-счета', widget: data.accounts.length > 1 });
}

function funds(data, env) {
  const difference = data.available - data.amount;
  return frame('funds', [el('div', 'metric-grid',
    metric('Сумма', money(data.amount)),
    metric('Доступно', money(data.available)),
    metric(difference < 0 ? 'Не хватает' : 'Останется', money(Math.abs(difference)),
      difference < 0 ? 'warning-ink' : 'positive-ink'),
  )], env, { sub: `${data.account} · без учёта обязательств` });
}

function directory(data, env) {
  return frame('directory', [
    el('div', 'lines', data.rows.map(row => line(row.name, 'Клиент', ''))),
  ], env, { sub: 'Подключённая CRM' });
}

function comparison(data) {
  const max = Math.max(data.available, data.committed, 1);
  const bars = vector('svg', { viewBox: '0 0 300 18', preserveAspectRatio: 'none', 'aria-hidden': 'true' });
  bars.append(vector('rect', { x: 0, y: 1, width: 300, height: 6, rx: 2, class: 'bar-track' }),
    vector('rect', { x: 0, y: 11, width: 300, height: 6, rx: 2, class: 'bar-track' }),
    vector('rect', { x: 0, y: 1, width: 300 * data.available / max, height: 6, rx: 2, class: 'bar-available' }),
    vector('rect', { x: 0, y: 11, width: 300 * data.committed / max, height: 6, rx: 2, class: 'bar-committed' }));
  return el('div', 'comparison', el('div', 'comparison-labels', el('span', '', 'Есть сейчас'), el('span', '', 'Нужно')), bars);
}

function cash(data, env) {
  const gap = data.remaining < 0;
  const details = el('details', 'data-details',
    el('summary', '', 'Из чего сложился прогноз', icon('chevron', 16)),
    el('h4', '', 'Открытые обязательства'),
    data.due.length ? el('div', 'lines', data.due.map(row => line(row.memo, `${row.party} · ${date(row.day, true)}`, money(row.amount)))) :
      empty('В этом периоде открытых обязательств нет.'),
    el('h4', '', 'Счета, по которым ждём оплату'),
    data.receivables.length ? el('div', 'lines', data.receivables.map(row =>
      line(row.party, `${row.id} · ${row.paid ? `получено ${money(row.paid)}` : 'нет поступлений'} · срок ${date(row.day, true)}`, money(row.remaining)))) :
      empty('Неоплаченных счетов нет.'),
  );
  return frame('cash', [
    el('div', 'metric-grid',
      metric('На счетах', money(data.available)),
      metric('Обязательные платежи', money(data.committed)),
      metric(gap ? 'Не хватает' : 'После платежей', money(Math.abs(data.remaining)), gap ? 'warning-ink' : 'positive-ink'),
    ),
    comparison(data),
    el('p', 'cash-note', `Ожидается до ${date(data.through)}: ${money(data.expected)}. Эти деньги не включены в остаток.`),
    details,
  ], env, { sub: range(data.from, data.through), title: env.overview ? 'Деньги на 7 дней' : undefined });
}

function invoices(data, env) {
  const rows = data.rows.map(row => [
    el('div', 'cell-main', el('strong', '', row.party), el('small', '', `${row.id} · ${row.memo}`)),
    date(row.day, true),
    money(row.paid),
    el('div', 'cell-amount', el('strong', '', money(row.remaining)),
      row.overdue ? pill('Просрочен', 'warning') : row.remaining === 0 ? pill('Оплачен', 'success') :
        row.paid ? pill('Частично') : null),
  ]);
  return frame('invoices', [
    rows.length ? table('Сверка счетов и оплат', [
      { label: 'Клиент / счёт' }, { label: 'Срок' }, { label: 'Поступило', numeric: true }, { label: 'Осталось', numeric: true },
    ], rows) : empty('Открытых счетов по этому запросу нет.'),
    rows.length ? el('div', 'total-line', 'Осталось получить', el('strong', 'amount', money(data.total))) : null,
  ], env, { title: data.all ? 'Счета клиентов' : undefined, sub: 'CRM + банковские поступления' });
}

function transactions(data, env) {
  return frame('transactions', [
    data.rows.length ? table('Операции', [{ label: 'Дата' }, { label: 'Контрагент / назначение' }, { label: 'Сумма', numeric: true }],
      data.rows.map(row => [
        date(row.day, true),
        el('div', 'cell-main', el('strong', '', row.party), el('small', '', row.memo)),
        el('strong', `amount ${row.amount > 0 ? 'positive-ink' : ''}`, signed(row.amount)),
      ])) : empty('По выбранным условиям операций нет.'),
    data.rows.length ? el('div', 'transaction-totals',
      metric('Поступления', money(data.inflow), 'positive-ink'), metric('Списания', money(data.outflow))) : null,
  ], env, { sub: data.start ? range(data.start, data.end) : 'Все операции в демо-банке' });
}

function agenda(data, env) {
  const rows = data.entries.map(item => el('li', '', el('span', 'agenda-day', day(item.day)),
    el('span', 'agenda-icon', icon(item.kind === 'meeting' ? 'clock' : 'receipt', 16)),
    el('div', 'cell-main', el('strong', '', item.title), el('small', '', item.place ? `${item.party} · ${item.place}` : item.party)),
    el('span', 'amount agenda-value', item.kind === 'meeting' ? item.time : money(item.amount))));
  return frame('agenda', [
    rows.length ? el('ul', 'agenda-list', rows) : empty('За этот период запланированных событий нет.'),
  ], env, { title: data.mode === 'meetings' ? 'Встречи' : data.mode === 'obligations' ? 'Предстоящие платежи' : 'Ближайшие события',
    sub: range(data.from, data.through) });
}

function payment(data, env) {
  if (!data) return empty('Документ платежа недоступен.');
  if (env.compact && data.status !== 'draft') {
    return el('p', 'payment-status', icon(data.status === 'paid' ? 'check' : 'receipt', 16),
      data.status === 'paid' ? `Проведено · ${money(data.amount)} · ${data.party}` : 'Черновик отменён');
  }
  const draft = data.status === 'draft';
  const paid = data.status === 'paid';
  const status = draft ? pill('Черновик') : paid ? pill('Проведён', 'success') : pill('Отменён');
  const blocked = draft && (!data.sufficient || data.closed);
  const controls = [];
  if (draft) {
    const confirm = button('Одобрить и получить код', { className: 'primary', focus: `confirm-${data.id}`,
      action: () => env.pay(data.id, 'approve') });
    confirm.disabled = blocked;
    controls.push(confirm, button('Отменить черновик', { className: 'quiet', focus: `cancel-${data.id}`,
      action: () => env.pay(data.id, 'cancel') }));
  }
  const note = draft ? data.closed ? 'Обязательство уже закрыто. Этот черновик больше нельзя провести.' :
    `${data.sufficient ? 'Доступно' : 'Недостаточно средств. Доступно'} на выбранном счёте: ${money(data.available)}. Одобрение ещё не списывает деньги.` :
    paid ? `Остаток на счёте сейчас: ${money(data.available)}.` : 'Списание не выполнялось.';
  return frame('payment', [
    el('div', 'payment-main', metric('Сумма', money(data.amount)),
      el('dl', 'payment-fields', [
        ['Получатель', `${data.party} · счёт •• ${data.details}`], ['Счёт списания', data.account], ['Назначение', data.memo],
      ].flatMap(([label, value]) => [el('dt', '', label), el('dd', '', value)]))),
    el('p', `payment-note ${blocked ? 'warning-ink' : ''}`, note),
    controls.length ? el('div', 'payment-actions', controls) : null,
  ], env, { title: draft ? 'Черновик платежа' : 'Демо-платёж', badge: status, widget: false });
}

const renderers = { balance: balances, funds, cash, invoices, directory, transactions, agenda };
export function renderCard(card, env) {
  if (card.type === 'payment') return payment(env.payments[card.id], env);
  if (Object.hasOwn(renderers, card.type)) return renderers[card.type](card, env);
  return null;
}
