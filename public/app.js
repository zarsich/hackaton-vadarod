import { renderCard } from './cards.js';
import { bindPaymentDialog } from './payment.js';
import { prompts, sections, widgets } from './shared.js';
import { button, date, el, icon } from './ui.js';
import { bindVoice } from './voice.js';

const byId = id => document.getElementById(id);
const sidebar = byId('sidebar');
const chat = byId('chat');
const thread = byId('thread');
const conversation = byId('conversation');
const view = byId('workspace-view');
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
    glyph: suggestion.icon, action: () => submit(suggestion.text),
  });
  if (landing) prompt.append(icon('diagonal', 15));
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
    el('ol', '', message.trace.map(({ source, detail }) => el('li', '', el('strong', '', source), el('span', '', detail)))),
  );
  preserveDetails(details, `${message.id}-trace`);
  return details;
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
    key, pinned: type => state.workspace.pins.includes(type), pin, pay, payments: state.payments, ...options,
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
  byId('dock-note').hidden = !showing;
  chat.hidden = route !== 'chat';
  chatError.textContent = error;
  chatError.hidden = !error;
  if (!showing) {
    const starters = [prompts.balance, prompts.cash, prompts.transactions, prompts.rent];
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
    const showNextPayment = message.cards?.[0]?.type === 'cash' && suggestions;
    if (showNextPayment) cards.splice(1, 0, suggestions);
    const body = el('div', 'message-body',
      el('header', 'agent-label', 'FinPilot'), el('p', 'agent-text', message.text), cards,
      message.trace?.length ? renderTrace(message) : null,
      message.discovered?.length ? discovery(message.discovered) : null,
      showNextPayment ? null : suggestions,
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
  const widgetsList = Object.entries(widgets).filter(([, widget]) => space.order.includes(widget.area)).map(([id, widget]) =>
    el('li', '', el('span', '', icon('pin'), widget.label),
      button(space.pins.includes(id) ? 'Убрать' : 'Закрепить', {
        className: 'quiet', focus: `widget-${id}`, action: () => pin(id),
      })));
  return [
    heading('Настроить пространство', 'Управляйте разделами в меню и виджетами на главной.'),
    el('section', 'configuration', el('h2', '', 'Разделы'), el('ul', '', sectionsList)),
    el('section', 'configuration', el('h2', '', 'Виджеты на главной'), el('ul', '', widgetsList)),
    el('section', 'reset-area', el('div', '', el('h2', '', 'Начать заново'), el('p', '', 'Сбросит разговор, рабочее пространство и операции в этой демосессии.')),
      button('Сбросить демо', { className: 'secondary danger', action: confirmReset, focus: 'open-reset' })),
  ];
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
      heading('Главная', state.profile.business ? `Ваш бизнес: ${state.profile.business}` : `Рабочее пространство · ${date(state.today)}, демо-дата`,
        button('Настроить', { className: 'secondary', glyph: 'sliders', action: () => navigate('manage') })),
      cards.length ? el('div', 'overview-cards', cards.map(card => cardNode(card, `home-${card.type}`, { overview: true }))) :
        el('div', 'workspace-empty', el('span', 'empty-glyph', icon('pin', 24)), el('h2', '', 'Быстрый доступ к важному'),
          el('p', '', 'Закрепляйте виджеты из разговора. Здесь они будут обновляться вместе с данными.'),
          button('Вернуться к разговору', { className: 'secondary', glyph: 'chat', action: () => navigate('chat') })),
      visible.length ? el('section', 'area-links', el('h2', '', 'Ваши разделы'), visible.map(id => button(sections[id].label, {
        className: 'secondary', glyph: sections[id].icon, action: () => navigate(id),
      }))) : null,
    ];
  } else if (route === 'manage') {
    content = renderManage();
  } else {
    const pages = {
      finance: ['Остатки, обязательные платежи и банковская выписка.', prompts.transactions, ['balance', 'cash', 'transactions']],
      clients: ['Выставленные счета и фактические поступления от клиентов.', prompts.invoices, ['invoices', 'directory']],
      plan: ['Встречи и предстоящие платежи в одном расписании.', prompts.plan, ['agenda']],
    };
    const [description, suggestion, cards] = pages[route];
    content = [
      heading(sections[route].label, description, actionPrompt(suggestion)),
      el('div', 'overview-cards', cards.map(id => cardNode(state.view[id], `area-${id}`))),
    ];
  }
  view.replaceChildren(...content.filter(Boolean));
}

function render() {
  const focus = document.activeElement?.dataset.focus;
  const scroll = conversation.scrollTop;
  const pageScroll = view.scrollTop;
  const navScroll = sidebar.querySelector('.navigation')?.scrollLeft ?? 0;
  renderSidebar();
  renderMessages();
  renderView();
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
    state = {
      today: value.today, messages: value.messages, profile: value.profile,
      workspace: value.workspace, view: value.view, payments: value.payments,
    };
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
