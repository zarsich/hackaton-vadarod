import { renderCard } from './cards.js';
import { bindPaymentDialog } from './payment.js';
import { prompts, sections, widgets } from './shared.js';
import { button, date, el, icon, money } from './ui.js';
import { bindVoice } from './voice.js';

const byId = id => document.getElementById(id);
const sidebar = byId('sidebar');
const chat = byId('chat');
const thread = byId('thread');
const conversation = byId('conversation');
const view = byId('workspace-view');
const rail = byId('workspace-rail');
const entry = byId('entry');
const send = byId('send');
const voiceButton = byId('voice');
const announcement = byId('announcement');
const chatError = byId('chat-error');

let state;
let route = 'chat';
let pending = false;
let sending = false;
let error = '';
let toastTimer;
const openedDetails = new Set();
const navs = {
  chat: { label: 'Разговор', icon: 'chat' },
  home: { label: 'Главная', icon: 'home' },
  ...sections,
};
const voice = bindVoice({
  button: voiceButton, input: entry, status: byId('voice-status'), hint: byId('composer-hint'), onInput: syncEntry,
});
const bankDialog = bindPaymentDialog({
  mutate,
  returnFocus: id => document.querySelector(`[data-focus="confirm-${CSS.escape(id ?? '')}"]`)?.focus({ preventScroll: true }),
});

async function request(path, body) {
  const response = await fetch(`/api/${path}`, body === undefined ? undefined : {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
  });
  let value;
  try { value = await response.json(); } catch { throw new Error('Сервер не ответил. Попробуйте ещё раз.'); }
  if (!response.ok) {
    const failure = new Error(value.error || 'Не удалось выполнить запрос.');
    failure.details = value;
    throw failure;
  }
  return value;
}

function toast(text, isError = false) {
  const node = byId('toast');
  node.textContent = text;
  node.classList.toggle('toast-error', isError);
  node.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { node.hidden = true; }, 4400);
}

function syncEntry() {
  entry.disabled = !state;
  send.disabled = !state || pending || !entry.value.trim();
  voiceButton.disabled = !state || pending;
}

function routeButton(id) {
  const current = route === id;
  const { label, icon: glyph } = navs[id] ?? { label: 'Настроить', icon: 'sliders' };
  const node = button(label, {
    className: `nav-button${current ? ' selected' : ''}`,
    glyph, focus: `nav-${id}`, action: () => navigate(id),
  });
  if (current) node.setAttribute('aria-current', 'page');
  return node;
}

function renderSidebar() {
  const space = state?.workspace;
  sidebar.hidden = !space?.order.length;
  if (!space?.order.length) return;
  const nav = el('nav', 'navigation',
    el('div', 'nav-main', routeButton('chat'), routeButton('home')),
    el('div', 'nav-areas', space.order.filter(id => !space.hidden.includes(id)).map(routeButton)),
    el('div', 'nav-footer', routeButton('manage')),
  );
  nav.setAttribute('aria-label', 'Разделы');
  sidebar.replaceChildren(el('div', 'sidebar-caption', el('span', 'workspace-glyph', icon('layout', 17)),
    el('div', '', el('strong', '', 'Мой бизнес'), el('small', '', 'Рабочее пространство'))), nav);
}

function promptButton(suggestion, landing = false) {
  const prompt = button(suggestion.label, {
    className: landing ? 'starter' : 'suggestion',
    glyph: landing ? undefined : suggestion.icon, action: () => submit(suggestion.text),
  });
  if (landing) {
    prompt.setAttribute('aria-label', suggestion.label);
    prompt.replaceChildren(el('span', 'starter-icon', icon(suggestion.icon, 19)),
      el('span', 'starter-copy', el('strong', '', suggestion.label), el('small', '', suggestion.caption)),
      icon('arrow', 15));
  }
  prompt.disabled = pending || !state;
  return prompt;
}

function preserveDetails(node, key) {
  node.open = openedDetails.has(key);
  node.addEventListener('toggle', () => {
    if (node.open) openedDetails.add(key);
    else openedDetails.delete(key);
  });
}

function renderTrace(message) {
  const details = el('details', 'trace',
    el('summary', '', icon('trace', 16), 'Что проверил FinPilot', icon('chevron', 14)),
    message.trace?.length ? el('ol', '', message.trace.map(({ source, detail }) => el('li', '', el('strong', '', source), el('span', '', detail)))) : null,
    evidence('Факты', message.facts), evidence('Допущения', message.assumptions),
  );
  preserveDetails(details, `${message.id}-trace`);
  return details;
}

function evidence(heading, items) {
  return items?.length ? el('section', 'evidence-group', el('h4', '', heading), el('ul', '', items.map(item => el('li', '', item)))) : null;
}

function pin(type) {
  const pinned = state.workspace.pins.includes(type);
  mutate('workspace', { action: pinned ? 'unpin' : 'pin', target: type },
    { notice: pinned ? 'Виджет убран с главной' : 'Виджет закреплён на главной' });
}

async function pay(id, action) {
  if (action === 'cancel') {
    await mutate('payment', { id, action }, { scroll: true, focusLast: true });
    return;
  }
  voice.cancel();
  const result = await mutate('payment', { id, action });
  if (result?.verification) bankDialog.open(state.payments[id], result);
}

function cardNode(card, key, options = {}) {
  const node = renderCard(card, {
    key, pinned: type => state.workspace.pins.includes(type), pinAvailable: type => Boolean(state.view[type]),
    pin, pay, payments: state.payments, ...options,
  });
  for (const [index, detail] of [...(node?.querySelectorAll('details') ?? [])].entries()) {
    preserveDetails(detail, `${key}-${index}`);
  }
  return node;
}

function discovery(ids) {
  const visible = ids.filter(id => !state.workspace.hidden.includes(id));
  if (!visible.length) return null;
  return el('div', 'discovery',
    el('p', '', icon('layout', 16), visible.length === 1 ? 'Новый раздел' : 'Новые разделы'),
    el('div', '', visible.map(id => button(sections[id].label, {
      className: 'discovery-link', glyph: sections[id].icon, action: () => navigate(id),
    }))),
  );
}

function renderMessages() {
  const messages = state?.messages ?? [];
  const showing = Boolean(messages.length || sending);
  chat.classList.toggle('has-messages', showing);
  byId('welcome').hidden = showing;
  thread.hidden = !showing;
  byId('start-prompts').hidden = showing;
  byId('first-footer').hidden = showing;
  byId('restart-demo').hidden = !messages.length;
  byId('open-demo-tools').disabled = !state || pending;
  byId('dock-note').hidden = !showing;
  chat.hidden = route !== 'chat';
  chatError.textContent = error;
  chatError.hidden = !error;
  if (!showing) {
    const starters = [prompts.repeat, prompts.cash, prompts.transactions, prompts.balance];
    byId('prompt-grid').replaceChildren(...starters.map(suggestion => promptButton(suggestion, true)));
    thread.replaceChildren();
    return;
  }
  const lastPayments = new Map();
  for (const message of messages) {
    for (const card of message.cards ?? []) if (card.type === 'payment') lastPayments.set(card.id, message.id);
  }
  const nodes = messages.map(message => {
    if (message.role === 'user') return el('article', 'message-user', el('p', '', message.text));
    const cards = (message.cards ?? []).map((card, index) => cardNode(card, `${message.id}-${index}`, {
      compact: lastPayments.get(card.id) !== message.id,
    }));
    const suggestions = message.suggestions?.length ?
      el('div', 'suggestions', message.suggestions.map(suggestion => promptButton(suggestion))) : null;
    const explained = message.text.startsWith('Пояснение:');
    const body = el('div', 'message-body',
      el('header', 'agent-label', 'FinPilot'), el('p', 'agent-text', message.text), cards,
      explained ? evidence('Факты', message.facts) : null,
      explained ? evidence('Допущения', message.assumptions) : null,
      message.trace?.length || (!explained && (message.facts?.length || message.assumptions?.length)) ? renderTrace(message) : null,
      message.discovered?.length ? discovery(message.discovered) : null,
      suggestions,
    );
    const reply = el('article', 'message-agent', el('img', 'agent-avatar'), body);
    const avatar = reply.firstElementChild;
    avatar.src = '/favicon.svg';
    avatar.alt = '';
    avatar.width = 28;
    avatar.height = 28;
    reply.tabIndex = -1;
    return reply;
  });
  if (sending) nodes.push(el('p', 'thinking', el('span', ''), 'Проверяю запрос…'));
  thread.replaceChildren(...nodes);
}

function heading(title, text, action) {
  return el('header', 'view-header', el('div', '', el('h1', '', title), el('p', '', text)), action);
}

function actionPrompt(suggestion) {
  return button(suggestion.label, {
    className: 'secondary', glyph: suggestion.icon, action: () => submit(suggestion.text),
  });
}

function renderManage() {
  const space = state.workspace;
  const sectionsList = space.order.map(id => {
    const hidden = space.hidden.includes(id);
    return el('li', '', el('span', '', icon(sections[id].icon), sections[id].label),
      button(hidden ? 'Показать' : 'Скрыть', {
        className: 'quiet', focus: `visibility-${id}`,
        action: () => mutate('workspace', { action: hidden ? 'restore' : 'hide', target: id }),
      }));
  });
  const widgetsList = Object.entries(widgets).filter(([id]) => state.view[id]).map(([id, widget]) =>
    el('li', '', el('span', '', icon('pin'), widget.label),
      button(space.pins.includes(id) ? 'Убрать' : 'Закрепить', {
        className: 'quiet', focus: `widget-${id}`, action: () => pin(id),
      })));
  return [
    heading('Настроить пространство', 'Управляйте разделами в меню и виджетами на главной.'),
    el('section', 'configuration', el('h2', '', 'Разделы'), el('ul', '', sectionsList)),
    widgetsList.length ? el('section', 'configuration', el('h2', '', 'Виджеты на главной'), el('ul', '', widgetsList)) : null,
    el('section', 'reset-area', el('div', '', el('h2', '', 'Начать заново'), el('p', '', 'Сбросит разговор, рабочее пространство и операции в этой демосессии.')),
      button('Сбросить демо', { className: 'secondary danger', action: confirmReset, focus: 'open-reset' })),
  ];
}

const faultLabels = {
  documents: 'GET документов', balance: 'GET баланса', profile: 'GET профиля', counterparties: 'GET справочника',
  create: 'POST черновика', update: 'PATCH реквизитов', sign: 'POST /sign',
};

function option(value, title) {
  return Object.assign(el('option', '', title), { value });
}

function openDemoTools() {
  if (!state || pending) return;
  voice.cancel();
  const dialog = el('dialog', 'reset-dialog demo-dialog');
  const title = el('h2', '', 'Инструменты демо');
  title.id = 'demo-tools-title';
  dialog.setAttribute('aria-labelledby', title.id);
  const select = el('select', '', Array.from({ length: state.profile.count }, (_, i) => option(i, `Демо-профиль ${i + 1}`)));
  select.value = String(state.profile.index);
  const fault = el('select', '', option('', 'Без ошибки'), Object.entries(faultLabels).map(([id, label]) => option(id, label)));
  fault.value = state.fault ?? '';
  dialog.append(title,
    el('label', 'tool-field', el('span', '', 'Демо-профиль'), select),
    button('Применить профиль и начать заново', {
      className: 'secondary', action: () => { dialog.close(); mutate('session', { profileIndex: Number(select.value) }, { reset: true }); },
    }),
    el('label', 'tool-field', el('span', '', 'Один ответ HTTP 500 на следующем вызове'), fault),
    button('Применить сбой', {
      className: 'secondary', action: () => {
        dialog.close();
        mutate('demo/fault', { operation: fault.value || null }, { notice: fault.value ? 'Следующий вызов выбранного API вернёт HTTP 500' : 'Симуляция сбоя выключена' });
      },
    }),
    el('div', 'tool-actions',
      button('Журнал API', { className: 'secondary', glyph: 'trace', action: () => { dialog.close(); openAudit(); } }),
      button('Закрыть', { className: 'quiet', action: () => dialog.close() })),
  );
  showDialog(dialog);
}

async function openAudit() {
  const dialog = el('dialog', 'reset-dialog audit-dialog');
  const title = el('h2', '', 'Журнал API и подтверждений');
  title.id = 'audit-title';
  dialog.setAttribute('aria-labelledby', title.id);
  const log = el('div', 'audit-log', el('p', '', 'Загружаю журнал…'));
  dialog.append(title, log, el('div', 'tool-actions', button('Закрыть', { className: 'quiet', action: () => dialog.close() })));
  showDialog(dialog);
  try {
    const { events } = await request('audit');
    const eventNames = {
      'payment.presented': 'Реквизиты предъявлены', 'payment.approved': 'Черновик одобрен пользователем',
      'payment.confirmed': 'Пользователь подтвердил отправку кодом', 'payment.declined': 'Пользователь отказался',
      'payment.code_issued': 'Демо-код выпущен', 'payment.code_rejected': 'Код не принят', 'demo.fault': 'Настройка сбоя',
    };
    log.replaceChildren(events.length ? el('ol', '', events.map(event => el('li', '',
      el('strong', '', event.type === 'bank.api' ? `${event.method} ${event.path} · HTTP ${event.http}` : eventNames[event.type] ?? event.type),
      el('small', '', [event.at, event.requestId && `запрос ${event.requestId}`, event.statusId && `статус ${event.statusId}`].filter(Boolean).join(' · ')),
    ))) : el('p', '', 'В этой демосессии ещё нет вызовов банка.'));
  } catch (failure) {
    log.textContent = failure.message;
  }
}

function showDialog(dialog) {
  dialog.addEventListener('close', () => dialog.remove(), { once: true });
  document.body.append(dialog);
  dialog.showModal();
}

function confirmReset() {
  if (pending) return;
  voice.cancel();
  const dialog = el('dialog', 'reset-dialog');
  const label = el('h2', '', 'Сбросить демосессию?');
  label.id = 'reset-heading';
  dialog.setAttribute('aria-labelledby', label.id);
  const cancel = button('Отмена', { className: 'secondary', action: () => dialog.close() });
  cancel.autofocus = true;
  dialog.append(label, el('p', '', 'Разговор, настройки и демо-платежи будут удалены из этой сессии.'),
    el('div', 'payment-actions', cancel, button('Сбросить', {
      className: 'primary', action: () => {
        dialog.close();
        mutate('session', {}, { reset: true });
      },
    })));
  dialog.addEventListener('close', () => dialog.remove(), { once: true });
  document.body.append(dialog);
  dialog.showModal();
}

function renderView() {
  view.hidden = route === 'chat';
  if (!state || view.hidden) return;
  const { pins, order, hidden } = state.workspace;
  let content = [];
  if (route === 'home') {
    const cards = pins.map(id => state.view[id]).filter(Boolean);
    const visible = order.filter(id => !hidden.includes(id));
    content = [
      heading('Главная', `Рабочее пространство · ${date(state.today)}, демо-дата`,
        button('Настроить', { className: 'secondary', glyph: 'sliders', action: () => navigate('manage') })),
      cards.length ? el('div', 'overview-cards', cards.map(card => cardNode(card, `home-${card.type}`, { overview: true }))) :
        el('div', 'workspace-empty', el('span', 'empty-glyph', icon('pin', 24)), el('h2', '', 'Быстрый доступ к важному'),
          el('p', '', 'Закрепляйте виджеты из разговора. Данные в них обновятся после нового запроса.'),
          button('Вернуться к разговору', { className: 'secondary', glyph: 'chat', action: () => navigate('chat') })),
      visible.length ? el('section', 'area-links', el('h2', '', 'Ваши разделы'), visible.map(id => button(sections[id].label, {
        className: 'secondary', glyph: sections[id].icon, action: () => navigate(id),
      }))) : null,
    ];
  } else if (route === 'manage') {
    content = renderManage();
  } else {
    const cards = ['balance', 'cash', 'transactions'].filter(id => state.view[id]);
    content = [
      heading(sections[route].label, 'Подтверждённые остатки, прогноз по истории и результаты поиска.', actionPrompt(prompts.transactions)),
      el('div', 'overview-cards', cards.map(id => cardNode(state.view[id], `area-${id}`))),
    ];
  }
  view.replaceChildren(...content.filter(Boolean));
}

function renderRail() {
  const { balance, cash } = state?.view ?? {};
  rail.hidden = route !== 'chat' || (!balance && !cash) || state.workspace.hidden.includes('finance');
  if (rail.hidden) return;
  const figure = (title, value, currency, caption) => el('div', 'workspace-figure',
    el('span', '', title), el('strong', 'amount', money(value, currency)), el('small', '', caption));
  rail.replaceChildren(
    el('h2', '', 'Рабочее пространство'),
    el('p', '', 'Сводка из последних ответов агента'),
    balance ? figure('Подтверждённый остаток', balance.available, balance.currency, `Счетов сверено: ${balance.accounts.length}`) : null,
    cash ? figure(cash.remaining < 0 ? 'Может не хватить' : 'Может остаться', Math.abs(cash.remaining), cash.currency,
      `Прогноз до ${date(cash.until)} · по истории платежей`) : null,
    button('Открыть финансы', { className: 'quiet', glyph: 'arrow', action: () => navigate('finance') }),
  );
}

function render() {
  const focus = document.activeElement?.dataset.focus;
  const scroll = conversation.scrollTop;
  const pageScroll = view.scrollTop;
  const navScroll = sidebar.querySelector('.navigation')?.scrollLeft ?? 0;
  renderSidebar();
  renderMessages();
  renderView();
  renderRail();
  syncEntry();
  if (scroll) conversation.scrollTop = scroll;
  if (pageScroll) view.scrollTop = pageScroll;
  if (navScroll && !sidebar.hidden) sidebar.querySelector('.navigation').scrollLeft = navScroll;
  if (focus) document.querySelector(`[data-focus="${CSS.escape(focus)}"]`)?.focus({ preventScroll: true });
}

function scrollToEnd() {
  conversation.scrollTop = conversation.scrollHeight;
}

function showLatestReply() {
  const reply = thread.querySelector('.message-agent:last-child');
  if (!reply || reply.offsetHeight < conversation.clientHeight - 22) {
    scrollToEnd();
    return;
  }
  const offset = reply.getBoundingClientRect().top - conversation.getBoundingClientRect().top;
  conversation.scrollTop += offset - 12;
}

function navigate(id) {
  if (id !== 'chat' && !state?.workspace.order.length) return;
  if (Object.hasOwn(sections, id) && (!state.workspace.order.includes(id) || state.workspace.hidden.includes(id))) return;
  if (id === route) {
    if (id === 'chat') entry.focus({ preventScroll: true });
    return;
  }
  route = id;
  if (id !== 'chat') voice.cancel();
  render();
  if (id === 'chat') {
    if (state.messages.length) scrollToEnd();
    entry.focus({ preventScroll: true });
  } else {
    view.scrollTop = 0;
    view.focus({ preventScroll: true });
  }
}

async function mutate(path, body, { scroll = false, focusLast = false, notice, reset = false, onError, onSuccess } = {}) {
  if (pending) return null;
  const previousLast = state.messages.at(-1)?.id;
  pending = true;
  syncEntry();
  try {
    const value = await request(path, body);
    acceptState(value);
    onSuccess?.(value);
    if (reset) {
      route = 'chat';
      openedDetails.clear();
      error = '';
      entry.value = '';
    }
    if (notice) toast(notice);
    const last = state.messages.at(-1);
    if (last && last.id !== previousLast) {
      const newSections = last.discovered?.map(id => sections[id].label).join(', ');
      announcement.textContent = `${last.text}${newSections ? ` Новые разделы: ${newSections}.` : ''}`;
    }
    return value;
  } catch (failure) {
    if (failure.details?.messages) acceptState(failure.details);
    const message = failure.message === 'Failed to fetch' || failure instanceof TypeError ?
      'Связь с FinPilot потеряна. Попробуйте ещё раз.' : failure.message;
    if (onError) onError(message, failure.details);
    else if (path === 'chat') error = message;
    else toast(message, true);
    return null;
  } finally {
    pending = false;
    sending = false;
    render();
    if (scroll) showLatestReply();
    if (focusLast && state.messages.at(-1)?.id !== previousLast) {
      thread.querySelector('.message-agent:last-child')?.focus({ preventScroll: true });
    }
  }
}

function acceptState(value) {
  state = {
    today: value.today, messages: value.messages, profile: value.profile, fault: value.fault,
    workspace: value.workspace, view: value.view, payments: value.payments,
  };
}

async function submit(text = entry.value) {
  const trimmed = text.trim();
  if (!trimmed || pending || !state) return;
  const keepEntry = document.activeElement === entry;
  voice.cancel();
  route = 'chat';
  entry.value = '';
  sending = true;
  error = '';
  render();
  scrollToEnd();
  const operation = mutate('chat', { content: trimmed }, { scroll: true, focusLast: !keepEntry });
  if (!await operation) {
    if (!entry.value) entry.value = trimmed;
    syncEntry();
  }
}

async function start() {
  try {
    state = await request('session');
    error = '';
    render();
    scrollToEnd();
  } catch {
    state = null;
    render();
    chatError.replaceChildren('Не удалось открыть демосессию. ',
      button('Повторить', { className: 'quiet', action: start }));
    chatError.hidden = false;
  }
}

byId('send').append(icon('up', 20));
byId('open-demo-tools').append(icon('sliders', 18));
byId('open-demo-tools').addEventListener('click', openDemoTools);
byId('restart-demo').prepend(icon('restart', 16));
byId('restart-demo').addEventListener('click', confirmReset);
document.querySelector('[data-route="chat"]').addEventListener('click', () => navigate('chat'));
byId('composer').addEventListener('submit', event => { event.preventDefault(); submit(); });
entry.addEventListener('input', syncEntry);
entry.addEventListener('keydown', event => {
  if (event.key === 'Enter' && !event.shiftKey && !event.isComposing && event.keyCode !== 229) {
    event.preventDefault();
    submit();
  }
});
render();
start();
