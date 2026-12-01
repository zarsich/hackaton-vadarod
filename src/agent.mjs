import { createHash, randomUUID } from 'node:crypto';
import { explainFinancialResult, FinancialError } from './analytics/index.mjs';
import { runReadOnlyTool, summarizeAnalysis } from './agent-tools.mjs';
import { BankError, DOC, STATUS, decimal, documentRow, dottedDay, fields, mask, minor, money, normalize, record, shiftDay } from './mock-bank.mjs';
import { prompts } from '../public/shared.js';

const prompt = (label, text = label, icon = 'arrow') => ({ label, text, icon });
const purposeOf = text => text.match(/(?:назначение|за что)\s*[:—-]\s*(.+)$/iu)?.[1]?.trim();
const cast = row => ({ ...row, payer: undefined });
const accountName = account => `Счёт ${mask(account)}`;
const requiredRepairs = new Set([400, 403, 404, 409, 422]);
const labels = {
  profile: 'Профиль клиента', balance: 'Баланс счёта', documents: 'Документы клиента',
  counterparties: 'Справочник контрагентов', create: 'Создание черновика',
  update: 'Заполнение черновика', sign: 'Подписание и отправка',
};

export function addMessage(state, role, text, info = {}) {
  const message = { id: randomUUID(), role, text, ...info };
  state.messages.push(message);
  return message;
}

export function auditTrace(events) {
  return events.filter(event => event.type === 'bank.api').map(event => ({
    source: labels[event.operation], detail: `${event.method} ${event.path} · HTTP ${event.http}${event.count === undefined ? '' : ` · записей: ${event.count}`}`,
    requestId: event.requestId,
  }));
}

export function explainable(state, start, text, { cards = [], suggestions = [], facts = [], assumptions = [] } = {}) {
  const trace = auditTrace(state.audit.slice(start));
  state.explanation = { reason: text, facts, assumptions, trace };
  const discovered = [];
  if (cards.length && !state.workspace.order.includes('finance')) {
    state.workspace.order.push('finance');
    discovered.push('finance');
  }
  return addMessage(state, 'assistant', text, { cards, suggestions, trace, facts, assumptions, discovered });
}

export function explainBankFailure(error) {
  const operation = labels[error.operation] ?? 'Банковский запрос';
  return error.status >= 500
    ? `Банк не смог завершить шаг «${operation}» (HTTP ${error.status}). Повторите запрос. Пока этот шаг не выполнен, я не могу подтвердить его результат.`
    : `Шаг «${operation}» не выполнен (HTTP ${error.status}). Проверьте выбранные реквизиты или повторите запрос.`;
}

function amountIn(text, bare = false) {
  text = text.replace(/−(?=\d)/gu, '-');
  const number = '(?<![\\d.,+\\-])(-?\\d{1,3}(?:[ \\u00a0\\u202f]\\d{3})+|-?\\d+)([.,]\\d{1,2})?';
  const withCurrency = text.match(new RegExp(`${number}\\s*(byn|бел(?:орусских|орусских рублей|\\.)?\\s*руб[а-я.]*|руб[а-я.]*|₽|eur|usd|rub|тыс[а-я.]*)(?![а-я\\d])`, 'iu'));
  const explicit = text.match(new RegExp(`(?<![а-я])(?:на сумму|сумма\\s*[:—]?|на|переведи|перевести|заплати|оплати)\\s+${number}(?![\\d.,\\-])`, 'iu'));
  const amount = withCurrency ?? explicit ?? (bare ? text.trim().match(new RegExp(`^${number}\\s*[.!?]?$`, 'u')) : null);
  if (!amount) return undefined;
  const pennies = minor(`${amount[1].replace(/\s/gu, '')}${amount[2] ?? ''}`);
  const parsed = pennies === null ? null : pennies * (normalize(amount[3]).startsWith('тыс') ? 1000 : 1);
  return { value: Number.isSafeInteger(parsed) ? parsed : null, currency: /^(?:₽|rub|usd|eur)$/iu.test(amount[3] ?? '') ? normalize(amount[3]) : 'byn' };
}

function bounds(text, today) {
  const dates = [...text.matchAll(/(?<!\d)(\d{4}-\d{2}-\d{2}|\d{2}\.\d{2}\.\d{4})(?!\d)/gu)]
    .map(match => match[1].includes('.') ? match[1].split('.').reverse().join('-') : match[1])
    .filter(day => Number.isFinite(Date.parse(day)) && new Date(day).toISOString().slice(0, 10) === day);
  if (dates.length > 1) return [dates[0], dates[1]].sort();
  if (dates.length) return [dates[0], dates[0]];
  if (/вчера/u.test(text)) return [shiftDay(today, -1), shiftDay(today, -1)];
  if (/сегодня/u.test(text)) return [today, today];
  if (/прошл[а-я]* недел/u.test(text)) {
    const weekday = (new Date(`${today}T00:00:00Z`).getUTCDay() + 6) % 7;
    return [shiftDay(today, -weekday - 7), shiftDay(today, -weekday - 1)];
  }
  if (/прошл[а-я]* месяц/u.test(text)) {
    const first = `${today.slice(0, 7)}-01`;
    const previousEnd = shiftDay(first, -1);
    return [`${previousEnd.slice(0, 7)}-01`, previousEnd];
  }
  const days = Number(text.match(/(\d{1,2})\s*(?:дней|дня|день)/u)?.[1] ?? (/недел/u.test(text) ? 7 : /месяц/u.test(text) ? 30 : 0));
  return days ? [shiftDay(today, 1 - days), today] : [];
}

function forecastDays(text, today) {
  if (/до конца месяца/u.test(text)) {
    const [year, month, day] = today.split('-').map(Number);
    return new Date(Date.UTC(year, month, 0)).getUTCDate() - day;
  }
  if (/завтра/u.test(text)) return 1;
  return Math.max(1, Number(text.match(/(\d{1,2})\s*(?:дней|дня|день)/u)?.[1] ?? (/месяц/u.test(text) ? 30 : 7)));
}

function balances(bank) {
  const profile = bank.profile();
  const accounts = [];
  const missing = [];
  const conflicts = [];
  for (const account of new Set(profile.accounts)) {
    try {
      const row = bank.balance(account);
      const value = minor(row.balance);
      if (value === null) throw new BankError('balance', 502);
      accounts.push({ id: account, title: accountName(account), last4: mask(account), balance: value, currency: row.currency.alphaCode });
    } catch (error) {
      if (!(error instanceof BankError) || ![403, 404, 409].includes(error.status)) throw error;
      (error.status === 409 ? conflicts : missing).push(mask(account));
    }
  }
  const inconsistent = bank.knownBalances.filter(row => !profile.accounts.includes(row)).length;
  const warnings = [
    ...(missing.length ? [`В балансе не нашлись счета из профиля: ${missing.join(', ')}.`] : []),
    ...(conflicts.length ? [`Есть конфликтующие остатки: ${conflicts.join(', ')}. Эти счета исключены.`] : []),
    ...(inconsistent ? [`Записей баланса вне списка счетов профиля: ${inconsistent}. Они исключены.`] : []),
  ];
  return { accounts, warnings };
}

function safeBalanceCard(accounts, warnings) {
  return {
    type: 'balance', available: accounts.reduce((sum, account) => sum + account.balance, 0),
    accounts: accounts.map(({ id, ...account }) => account), currency: 'BYN', warnings,
  };
}

const accountSuffix = text => text.match(/(?:счет[а-я]*\s*(?:№|номер|[*•. ])*\s*|\*\*|••\s*)([a-z]{2}[0-9a-z]{26}|\d{4,8})(?![\da-z])/iu)?.[1]?.toUpperCase();
const suffixMatches = (account, suffix) => account?.endsWith(suffix);

function showBalance(context, text, amount) {
  const { bank, state, start } = context;
  const { accounts, warnings } = balances(bank);
  const suffix = accountSuffix(text);
  const rows = suffix ? accounts.filter(row => suffixMatches(row.id, suffix)) : accounts;
  if (suffix && rows.length !== 1) {
    return explainable(state, start, 'Счёт не найден однозначно среди подтверждённых счетов. Укажите последние восемь символов.', {
      cards: [safeBalanceCard(accounts, warnings)], facts: warnings,
    });
  }
  if (!rows.length) return explainable(state, start, 'Не нашёл остаток, который можно однозначно сопоставить со счётом из профиля.', { facts: warnings });
  const card = safeBalanceCard(rows, warnings);
  state.view.balance = safeBalanceCard(accounts, warnings);
  if (amount) {
    return explainable(state, start, card.available >= amount.value ? 'По подтверждённым остаткам этой суммы хватает.' : 'По подтверждённым остаткам этой суммы не хватает.', {
      cards: [{ type: 'funds', amount: amount.value, available: card.available, currency: card.currency, account: rows.length === 1 ? rows[0].title : 'Подтверждённые счета' }],
      facts: [`Доступно ${money(card.available)}; запрошено ${money(amount.value)}.`, ...warnings],
      assumptions: rows.length > 1 ? ['Это сводная оценка. Для платежа проверяется конкретный счёт списания.'] : [],
    });
  }
  return explainable(state, start, 'Показываю остатки только по счетам, которые совпали в профиле и ответе API баланса.', {
    cards: [card], facts: [`Подтверждённый остаток: ${money(card.available)}.`, ...warnings],
    assumptions: ['В таблице остатков нет поля валюты; в mock балансы трактуются как BYN, как и все предоставленные платежные документы.'],
    suggestions: [prompts.cash, prompts.transactions],
  });
}

function forecast(context, text) {
  const { bank, state, start, dataset } = context;
  const to = dataset.today;
  const from = shiftDay(to, -29);
  const days = forecastDays(text, to);
  const { accounts, warnings } = balances(bank);
  const suffix = accountSuffix(text);
  const selected = suffix ? accounts.filter(item => suffixMatches(item.id, suffix)) : accounts;
  if (!selected.length || (suffix && selected.length !== 1)) {
    return explainable(state, start, 'Прогноз не посчитан: нет однозначно сопоставленного счёта с подтверждённым остатком.', { facts: warnings });
  }
  const history = bank.documents({ docType: 'PAYDOCBY', statusId: STATUS.executed })
    .map(documentRow).filter(row => row.execution && row.execution >= from && row.execution <= to);
  const sourceAccounts = new Set(selected.map(row => row.id));
  const usable = history.filter(row => sourceAccounts.has(row.payer) && row.currency === 'BYN' && row.amount > 0);
  const excluded = history.filter(row => !accounts.some(account => account.id === row.payer)).length;
  const facts = [
    `Подтверждённый остаток: ${money(selected.reduce((sum, row) => sum + row.balance, 0))}.`,
    `Исполненные документы за период ${dottedDay(from)} — ${dottedDay(to)} по выбранным счетам: ${usable.length}.`,
    ...(excluded ? [`Документов по несопоставленным счетам: ${excluded}. Они исключены.`] : []), ...warnings,
  ];
  if (!usable.length) {
    return explainable(state, start, 'Остаток есть, но по выбранным счетам нет сопоставимой истории исполненных платежей. Числовой прогноз был бы ненадёжным.', {
      cards: [safeBalanceCard(selected, warnings)], facts, suggestions: [prompts.transactions],
    });
  }
  const spent = usable.reduce((sum, row) => sum + row.amount, 0);
  const available = selected.reduce((sum, row) => sum + row.balance, 0);
  const projected = Math.round(spent * days / 30);
  const assumptions = [
    `Сценарий: средний темп расходов по доступной выборке за 30 дней сохраняется следующие ${days} дн.`,
    'Будущие пополнения не учтены. Календаря будущих списаний нет; история может быть неполной, а расход — выше или ниже расчёта.',
    'Валюта балансов в mock — BYN, по валюте предоставленных платежных документов.',
  ];
  const card = {
    type: 'cash', from, through: to, until: shiftDay(to, days), horizon: days, available, spent,
    count: usable.length, projected, remaining: available - projected, currency: 'BYN', facts, assumptions,
  };
  state.view.cash = card;
  state.view.balance = safeBalanceCard(accounts, warnings);
  return explainable(state, start, `Если темп расходов сохранится, ${card.remaining < 0 ? `может не хватить ${money(-card.remaining)}` : `останется около ${money(card.remaining)}`}.`, {
    cards: [card],
    facts: [...facts, `Исторический расход: ${money(spent)}. Расчёт: ${money(spent)} ÷ 30 × ${days} ≈ ${money(projected)}; ${money(available)} − ${money(projected)} = ${money(card.remaining)}.`],
    assumptions, suggestions: [prompts.transactions],
  });
}

function matchingCounterparties(document, directory) {
  const row = fields(document);
  const related = directory.filter(party => normalize(party.name) === normalize(row[DOC.recipient]) || party.unp === row[DOC.unp]);
  // Exact duplicates of one set of legal/banking details are not separate choices.
  const unique = [...new Map(related.map(party => [JSON.stringify([normalize(party.name), party.unp, party.account, party.bic]), party])).values()];
  const exact = unique.filter(party => party.unp === row[DOC.unp] && party.account === row[DOC.account] &&
    party.bic === row[DOC.bic] && normalize(party.name) === normalize(row[DOC.recipient]));
  return { unique, exact };
}

function showDocument(context, row, { repeat = false, explanation = [] } = {}) {
  const { state, start } = context;
  state.context.selectedDocument = row.id;
  delete state.context.documents;
  if (repeat) return prepare(context, { sourceId: row.id });
  const card = { type: 'transactions', rows: [cast(row)], source: 'Банк · GET /api/v1/clients/{id}/documents', title: 'Найденный платёж' };
  state.view.transactions = card;
  return explainable(state, start, `Нашёл документ №${row.number ?? row.id}: ${dottedDay(row.day)}, ${money(row.amount, row.currency ?? 'BYN')}, назначение «${row.purpose}».`, {
    cards: [card], facts: [`Источник: ${card.source}`, `Банковский статус: ${row.status.name}.`, ...explanation],
    suggestions: [{ label: 'Подготовить повтор', text: 'Подготовь повтор этого платежа', icon: 'receipt' }],
  });
}

function lookup(context, text, { repeat = false, follow = false, preferred = false, readOnly = false } = {}) {
  const { bank, state, start, dataset } = context;
  const [dateFrom, dateTo] = bounds(text, dataset.today);
  const old = follow ? state.context.search ?? {} : {};
  const amount = amountIn(text);
  const suffix = accountSuffix(text);
  if (amount && (!(amount.value > 0) || amount.currency !== 'byn')) return invalidAmount(context);
  const explicit = text.match(/(?:номер|№|документ)\s*[:№]?\s*([0-9]{1,14})(?![\d.])/u)?.[1];
  const quoted = text.match(/[«“"]([^»”"]+)[»”"]/u)?.[1];
  const name = text.match(/(?:плат[её]ж[а-я]*|операци[а-я]*|документ[а-я]*)\s+(?:контрагенту|для|с|от)\s+(.+?)(?=\s+(?:за|на|от)\s|[?.!]|$)/u)?.[1];
  const purpose = text.match(/(?:назначение|назначению)\s*[:—-]?\s*(.+?)[?.!]?$/u)?.[1] ??
    text.match(/платеж[а-я]*\s+за\s+(?!прошл|недел|месяц|\d)(.+?)(?= за | на |[.!?]|$)/u)?.[1];
  const filter = {
    ...old, ...(dateFrom && { dateFrom, dateTo }), ...(amount && { amount: amount.value }), ...(suffix && { suffix }),
    ...(explicit && { number: explicit }), ...((quoted || purpose || name) && { query: quoted ?? purpose ?? name }),
    repeat: !readOnly && (follow ? Boolean(old.repeat) : repeat),
    preferred: follow ? Boolean(old.preferred) : preferred,
  };
  state.context.search = filter;
  delete state.context.selectedDocument;
  delete state.context.documents;
  const historical = bank.documents({ docType: 'PAYDOCBY', statusId: STATUS.executed, dateFrom: filter.dateFrom, dateTo: filter.dateTo });
  let rows = historical.map(documentRow).filter(row => {
    const query = normalize(filter.query);
    return (!filter.number || row.number === filter.number || String(row.id) === filter.number) &&
      (!filter.amount || row.amount === filter.amount) && (!filter.suffix || suffixMatches(row.payer, filter.suffix)) &&
      (!query || normalize(`${row.party} ${row.purpose}`).includes(query));
  }).filter(row => row.day && row.amount > 0 && row.currency && row.purpose)
    .sort((a, b) => b.day.localeCompare(a.day) || b.id - a.id);
  if (filter.preferred) {
    const directory = bank.counterparties();
    const { accounts } = balances(bank);
    const byId = new Map(historical.map(doc => [doc.id, doc]));
    rows = rows.filter(row => {
      const { exact, unique } = matchingCounterparties(byId.get(row.id), directory);
      return exact.length === 1 && unique.length === 1 &&
        accounts.some(account => account.id === row.payer && account.balance >= row.amount);
    });
  }
  if (!rows.length) {
    return explainable(state, start, 'По этим условиям не нашёл исполненный платёж. Уточните контрагента, сумму или период — либо поищите последний платёж без фильтров.', {
      facts: ['Поиск выполнен в GET документов с фильтром «Исполнен». Новых документов не создано.'],
      suggestions: [prompts.transactions, prompts.repeat],
    });
  }
  if (rows.length === 1 || /последн|самый свеж/u.test(text)) {
    return showDocument(context, rows[0], { repeat: filter.repeat, explanation: [
      ...(rows.length > 1 ? ['Выбран последний по дате документа. При одинаковой дате используется порядок ID.'] : []),
      ...(filter.preferred ? ['Номер счёта и реквизиты проверены по профилю, балансу и справочнику.'] : []),
    ] });
  }
  state.context.documents = { ids: rows.map(row => row.id), repeat: filter.repeat };
  return explainable(state, start, `Нашёл несколько исполненных платежей (${rows.length}). Выберите конкретный документ или уточните дату, сумму либо назначение.`, {
    cards: [{ type: 'transactions', rows: rows.map(cast), source: 'Банк · GET /api/v1/clients/{id}/documents', title: 'Найденные платежи' }],
    facts: ['Критерии совпали у нескольких документов, поэтому я не выбрал платёж за вас.'],
    suggestions: rows.slice(0, 8).map((row, i) => prompt(`№${i + 1} · ${dottedDay(row.day)} · ${money(row.amount, row.currency)}`, `Выбрать документ №${i + 1}`)),
  });
}

function invalidAmount({ state, start }) {
  return explainable(state, start, 'Введите положительную сумму в BYN, например 125,50 BYN. Нулевые, отрицательные суммы и другая валюта для этого документа не подходят.', {
    facts: ['Сумма проверена до создания или отправки банковского документа.'],
  });
}

function resolveSelected(context, match) {
  const id = context.state.context.documents?.ids[Number(match[1]) - 1];
  const doc = context.bank.documents({ statusId: STATUS.executed }).find(item => item.id === id);
  if (!doc) return explainable(context.state, context.start, 'Такого варианта больше нет. Уточните параметры поиска.', { suggestions: [prompts.transactions] });
  return showDocument(context, documentRow(doc), { repeat: context.state.context.documents.repeat });
}

function prepare(context, request) {
  const { bank, state, start, dataset, now } = context;
  state.context.payment = request;
  const source = request.sourceId ? bank.documents({ statusId: STATUS.executed }).find(doc => doc.id === request.sourceId) : null;
  if (request.sourceId && !source) {
    delete state.context.payment;
    return explainable(state, start, 'Исходный документ с таким статусом не найден. Найдите его заново.', { suggestions: [prompts.transactions] });
  }
  const original = source ? fields(source) : {};
  const amount = request.amount ?? minor(original[DOC.amount]);
  const purpose = request.purpose ?? original[DOC.purpose];
  if (!source && !request.recipientQuery && !request.recipientId) {
    return explainable(state, start, amount ? 'Кому подготовить платёж? Укажите получателя из справочника.' :
      'Кому и сколько перевести? Укажите получателя и положительную сумму в BYN.', {
      facts: ['В запросе не хватает реквизитов. Черновик и подпись не создавались.'],
      suggestions: [prompts.transactions],
    });
  }
  const directory = bank.counterparties(request.recipientQuery ? { name: request.recipientQuery } : undefined);
  const related = source && !request.recipientQuery ? matchingCounterparties(source, directory) :
    { unique: [...new Map(directory.map(party => [JSON.stringify([normalize(party.name), party.unp, party.account, party.bic]), party])).values()], exact: [] };
  const recipient = request.recipientId ? directory.find(row => row.counterparty_id === request.recipientId) :
    source && !request.recipientQuery ? (related.unique.length === 1 && related.exact[0]) :
      (related.unique.length === 1 && related.unique[0]);
  if (!recipient) {
    request.recipientChoices = related.unique.map(row => row.counterparty_id);
    return explainable(state, start, related.unique.length
      ? 'Реквизиты неоднозначны или расходятся со справочником. Выберите получателя явно либо введите «Получатель: название».'
      : 'Получатель не найден в справочнике. Реквизиты из истории не подставляю: укажите «Получатель: название» или выберите другой документ.', {
      facts: ['Сопоставление выполнено по наименованию, УНП, счёту и БИК. До устранения расхождения банковский документ не создаётся.'],
      suggestions: related.unique.slice(0, 8).map((row, i) => prompt(`${row.name} · ${mask(row.account)}`, `Получатель №${i + 1}`, 'users')),
    });
  }
  if (!(amount > 0)) return explainable(state, start, `Какую сумму в BYN указать для ${recipient.name}?`, { facts: ['Для заполнения черновика нужна положительная сумма.'] });
  if (!purpose) return explainable(state, start, 'Укажите назначение платежа: «Назначение: …».', { facts: ['У будущего платежа ещё нет назначения.'] });
  const { accounts, warnings } = balances(bank);
  let choices = accounts;
  if (request.accountSuffix) choices = accounts.filter(account => suffixMatches(account.id, request.accountSuffix));
  const payer = request.accountId ? accounts.find(row => row.id === request.accountId) :
    request.accountSuffix ? (choices.length === 1 && choices[0]) :
      source ? accounts.find(row => row.id === original[DOC.payer]) : (accounts.length === 1 && accounts[0]);
  if (!payer) {
    request.accountChoices = accounts.map(row => row.id);
    return explainable(state, start, accounts.length
      ? 'Счёт списания нельзя выбрать однозначно. Выберите подтверждённый счёт из профиля и баланса.'
      : 'В профиле и балансе нет совпадающего счёта списания. Черновик не создан.', {
      facts: [...warnings, ...(source ? ['Счёт исходного документа не заменяется автоматически.'] : [])],
      suggestions: accounts.map((row, i) => prompt(`${row.title} · ${money(row.balance)}`, `Счёт списания №${i + 1}`, 'wallet')),
    });
  }
  const values = {
    [DOC.type]: original[DOC.type] ?? '1', [DOC.urgency]: original[DOC.urgency] ?? '21', [DOC.charges]: original[DOC.charges] ?? '1',
    [DOC.day]: dottedDay(dataset.today), [DOC.payer]: payer.id, [DOC.currency]: '933', [DOC.amount]: decimal(amount),
    [DOC.purpose]: purpose, [DOC.recipient]: recipient.name, [DOC.unp]: recipient.unp, [DOC.account]: recipient.account,
    [DOC.bank]: recipient.bank, [DOC.bic]: recipient.bic, [DOC.country]: '112',
  };
  const fingerprint = createHash('sha256').update(JSON.stringify([source?.id, values])).digest('hex');
  const attempt = state.attempts[fingerprint] ??= { key: randomUUID() };
  const id = attempt.id ??= bank.create(attempt.key).id;
  if (!state.payments[id]) {
    const document = bank.update(id, { ...values, [DOC.number]: String(id) });
    if (document.status.id !== STATUS.ready) throw new BankError('update', 422);
    state.payments[id] = { id, sourceId: source?.id, revision: fingerprint, key: randomUUID(), available: payer.balance, status: 'draft' };
  }
  delete state.context.payment;
  state.context.activeDraft = id;
  record(state, now, 'payment.presented', { documentId: id, revision: fingerprint, ...(source && { sourceDocumentId: source.id }) });
  return explainable(state, start, payer.balance < amount
    ? 'Черновик готов, но на выбранном счёте недостаточно средств. Подписание недоступно.'
    : 'Черновик платежа подготовлен. Проверьте сумму, получателя и назначение, затем подтвердите отправку в карточке.', {
    cards: [{ type: 'payment', id }],
    facts: [
      ...(source ? ['Реквизиты взяты из выбранного исполненного документа и сверены со справочником и профилем.'] :
        ['Получатель и счёт подтверждены через справочник, профиль и баланс.']),
      ...(source && recipient.account !== original[DOC.account] ? ['Счёт получателя изменён по вашему явному выбору из справочника.'] : []),
      ...(source && payer.id !== original[DOC.payer] ? ['Счёт списания заменён по вашему явному выбору из подтверждённых счетов.'] : []),
      'Черновик создан POST-запросом и заполнен PATCH-запросом. POST /sign ещё не вызывался.',
    ],
  });
}

function continuePayment(context, text) {
  if (/завтра|по расписанию|ежемесячно|следующ[а-я]* недел/u.test(text)) {
    return explainable(context.state, context.start, 'В этом демо можно подписать документ с текущей датой. Платёж по расписанию не создавался.');
  }
  const old = context.state.context.payment;
  const request = old ? { ...old } : {};
  const choice = text.match(/^(?:выбрать )?получатель №\s*(\d+)$/u);
  const accountChoice = text.match(/^счет списания №\s*(\d+)$/u);
  if ((choice && !old?.recipientChoices?.[Number(choice[1]) - 1]) ||
      (accountChoice && !old?.accountChoices?.[Number(accountChoice[1]) - 1])) {
    return explainable(context.state, context.start, 'Такого варианта нет. Выберите один из показанных или уточните реквизиты.');
  }
  const amount = amountIn(text, Boolean(old));
  if (amount && (!(amount.value > 0) || amount.currency !== 'byn')) return invalidAmount(context);
  if (amount) request.amount = amount.value;
  if (choice) request.recipientId = old?.recipientChoices?.[Number(choice[1]) - 1];
  if (accountChoice) request.accountId = old?.accountChoices?.[Number(accountChoice[1]) - 1];
  const named = text.match(/получатель\s*:\s*([^;,!?]+?)(?=\s+(?:сумма|на сумму|назначение)|$)/u)?.[1] ??
    text.match(/[«“"]([^»”"]+)[»”"]/u)?.[1] ??
    text.match(/(?:переведи|перевести|заплати|оплати|платеж)\s+(?:для\s+|контрагенту\s+|получателю\s+)?([а-яa-z][а-яa-z0-9 ]+?)(?=\s+(?:на|за|в размере)\s|\s+\d|[?!.,]|$)/u)?.[1];
  const rawRecipient = named ?? (old && !choice && !accountChoice && !amount && !purposeOf(text) && /^[а-яa-z][а-яa-z0-9 «»".-]{1,80}$/iu.test(text) ? text : null);
  if (rawRecipient && !/^(?:денег|деньги|платеж|перевод|за аренду|на)$/u.test(normalize(rawRecipient))) {
    request.recipientQuery = rawRecipient.trim();
    delete request.recipientId;
  }
  const suffix = accountSuffix(text);
  if (suffix) { request.accountSuffix = suffix; delete request.accountId; }
  if (purposeOf(text)) request.purpose = purposeOf(text);
  return prepare(context, request);
}

export function answer(state, bank, dataset, now, input) {
  const start = state.audit.length;
  const text = normalize(input);
  const ctx = { state, start, bank, dataset, now };
  const codeInput = /(?<![а-я])(?:смс|код)(?![а-я])(?:[ ,:—-]+(?:из|смс|подтверждения|это)){0,3}[ ,:—-]*(?:\d[ \u00a0\u202f-]*){6}/u;
  if (codeInput.test(text) || (!state.context.payment && /^\s*(?:\d[ \u00a0\u202f-]*){6}$/u.test(text))) {
    return addMessage(state, 'assistant', 'Вводите код только на отдельном экране подписания.');
  }
  addMessage(state, 'user', input);
  if (/(?:^|\s)почему|объясни|на основании чего/u.test(text)) {
    if (!state.explanation) return addMessage(state, 'assistant', 'Пока нет результата для объяснения. Запросите баланс, поиск или прогноз.');
    const { reason, facts, assumptions, trace, analytics } = state.explanation;
    const details = analytics ? [...new Set([...explainFinancialResult(analytics).summary, ...facts])] : facts;
    return addMessage(state, 'assistant', `Пояснение: ${reason}`, { facts: details, assumptions, trace });
  }
  try {
    if (/^(?:нет(?:[.!?, ]|$)|отмена(?:[.!?, ]|$)|отмени(?:[.!?, ]|$)|не отправляй(?:[.!?, ]|$)|не надо(?:[.!?, ]|$)|я передумал[а]?)/u.test(text)) {
      const id = state.context.activeDraft;
      if (state.payments[id]?.status === 'draft') {
        state.payments[id].status = 'cancelled';
        delete state.verification[id];
        delete state.attempts[state.payments[id].revision];
        record(state, now, 'payment.declined', { documentId: id, channel: 'chat' });
        return explainable(state, start, 'Отправка отменена. Банк не получил запрос на подписание.', { cards: [{ type: 'payment', id }] });
      }
      delete state.context.payment;
      return explainable(state, start, 'Остановился. Запрос на подписание не отправлялся в этом шаге.');
    }
    if (/^(?:да[,! ]*)?(?:да$|подтвержда[юй]|одобряю|отправь платеж|отправляй)/u.test(text)) {
      return explainable(state, start, 'Подтвердите отправку кнопкой на предъявленной карточке и введите код в окне банка. В чате документ не подписывается.');
    }
    const match = text.match(/^выбрать документ №\s*(\d+)$/u);
    if (match) return resolveSelected(ctx, match);
    if (text === 'повтори подготовку' && state.context.payment) return prepare(ctx, state.context.payment);
    if (/^покажи (?:отправленный документ|статус документа)/u.test(text)) {
      const accepted = bank.documents({ docType: 'PAYDOCBY', statusId: STATUS.accepted }).map(documentRow).filter(row => row.day);
      if (!accepted.length) return explainable(state, start, 'В этой демосессии ещё нет документов со статусом «Принят банком».');
      return explainable(state, start, 'Вот документы, принятые банком. Это не подтверждение списания или исполнения.', {
        cards: [{ type: 'transactions', rows: accepted.map(cast), source: 'Банк · GET /api/v1/clients/{id}/documents', title: 'Принятые документы' }],
        facts: ['API вернул документы в статусе «Принят банком».'],
      });
    }
    const find = /найди|поиск|покажи.*(?:платеж|операци|документ|выписк)|когда.*платеж|какой.*платеж/u.test(text);
    const repeating = /повтор[а-я]*|такой же|на основе/u.test(text);
    if (repeating && !find && state.context.selectedDocument) {
      const amount = amountIn(text);
      if (amount && (!(amount.value > 0) || amount.currency !== 'byn')) return invalidAmount(ctx);
      return prepare(ctx, { sourceId: state.context.selectedDocument, amount: amount?.value, purpose: purposeOf(input), accountSuffix: accountSuffix(text) });
    }
    if (/(?:хватит|достаточн|сколько.*останет|прогноз|расход.*недел|кассовый разрыв)/u.test(text)) {
      const amount = amountIn(text);
      if (amount && (!(amount.value > 0) || amount.currency !== 'byn')) return invalidAmount(ctx);
      return amount ? showBalance(ctx, text, amount) : forecast(ctx, text);
    }
    if (/остат[ко]|баланс|сколько.*(?:денег|средств)/u.test(text)) return showBalance(ctx, text);
    if (find || repeating) {
      delete state.context.payment;
      return lookup(ctx, text, { repeat: repeating && /подготов/u.test(text), preferred: /который можно повторить/u.test(text) });
    }
    if (/^(?:а |только |теперь )/u.test(text) && state.context.search && bounds(text, dataset.today).length) return lookup(ctx, text, { follow: true });
    if (/подготов[а-я]*.*(?:платеж|перевод|черновик)|(?:переведи|перевести|заплати|оплати)(?:\s|$)/u.test(text)) {
      delete state.context.payment;
      return continuePayment(ctx, text);
    }
    if (state.context.payment) return continuePayment(ctx, text);
    return explainable(state, start, 'Могу проверить остаток, найти конкретный исполненный платёж, подготовить повтор или посчитать прогноз.', {
      suggestions: [prompts.transactions, prompts.repeat, prompts.cash],
    });
  } catch (error) {
    if (!(error instanceof BankError)) throw error;
    const retry = state.context.payment || requiredRepairs.has(error.status) && /^(?:получатель|счет списания)/u.test(text);
    return explainable(state, start, explainBankFailure(error), {
      facts: [`Не завершён шаг «${labels[error.operation]}»; HTTP ${error.status}.`],
      suggestions: [retry ? prompt('Повторить подготовку', 'Повтори подготовку') : prompt('Повторить запрос', input), prompts.transactions],
    });
  }
}

const legacyReadTools = new Set(['bank_balance', 'find_transactions', 'financial_forecast']);

export function answerModelQuery(state, bank, dataset, now, chat) {
  const { input, selection, projected, forced, unavailable, mode } = chat;
  const fallback = projected.names.length === 1 &&
      (projected.simulation || mode === 'hybrid' || (mode === 'local' && !legacyReadTools.has(projected.names[0])))
    ? { name: projected.names[0], arguments: {} } : undefined;
  const tool = selection ?? (mode === 'llm' ? undefined : fallback);
  const notice = unavailable ? 'Модель не выбрала действие или недоступна.' : '';
  if (!tool && !forced && !projected.simulation && !unavailable) {
    return answer(state, bank, dataset, now, input);
  }
  const start = state.audit.length;
  addMessage(state, 'user', forced || /смс|otp|код/iu.test(input) ? 'Запрос аналитики' : input);
  const context = { state, start, bank, dataset, now };
  const localNotice = reply => {
    if (notice) reply.text = `${notice} Ответ локальной логики. ${reply.text}`;
    return reply;
  };
  if (!tool) {
    return explainable(state, start, [notice, projected.simulation
      ? 'Уточните, что моделировать: дополнительный расход или поступление.'
      : 'Можно использовать обычные банковские команды или проверить настройки AI.'].filter(Boolean).join(' '));
  }
  const text = normalize(input);
  const suffix = accountSuffix(text);
  const amount = amountIn(text);
  if (/^simulate_/u.test(tool.name) && !(amount?.value > 0)) {
    return invalidAmount(context);
  }
  try {
    const previous = state.context.financialAnalysis;
    const followTools = ['simulate_expense', 'simulate_income', 'get_financial_risks', 'calculate_safe_spending'];
    const follow = followTools.includes(tool.name) && previous?.asOf === dataset.today ? previous : undefined;
    const explicitHorizon = projected.period || /\d+\s*(?:дней|дня|день)/u.test(text);
    const days = projected.period === 'month-end' ? 'month-end'
      : explicitHorizon ? forecastDays(text, dataset.today) : follow?.days ?? forecastDays(text, dataset.today);
    const carry = !suffix && follow?.scenario && ['get_financial_risks', 'calculate_safe_spending'].includes(tool.name);
    const result = runReadOnlyTool(tool, {
      bank, asOf: dataset.today, tool: tool.name, scenario: carry ? follow.scenario : undefined,
      selectAccount(accounts) {
        if (!suffix) return accounts.includes(follow?.accountId) ? follow.accountId : undefined;
        const candidates = [...new Set(accounts)].filter(account => suffixMatches(account, suffix));
        return candidates.length === 1 ? candidates[0] : null;
      },
      days,
      date: /завтра/u.test(text) ? shiftDay(dataset.today, 1) : dataset.today,
      amount: amount?.value,
      amountCurrency: amount?.currency.toUpperCase(),
      balance: () => showBalance(context, text),
      find: () => lookup(context, text, {
        follow: /^(?:а |только |теперь )/u.test(text) && Boolean(state.context.search), readOnly: true,
      }),
    });
    if (legacyReadTools.has(tool.name) && tool.name !== 'financial_forecast') return localNotice(result);
    const analysis = summarizeAnalysis(tool.name, result);
    if (carry) analysis.facts.unshift('Расчёт учитывает предыдущую гипотетическую операцию.');
    const projection = result.modified ?? result.forecast;
    if (['financial_forecast', 'simulate_expense', 'simulate_income'].includes(tool.name) && projection) {
      state.context.financialAnalysis = {
        asOf: dataset.today, days: projection.horizon,
        accountId: projection.accountIds.length === 1 ? projection.accountIds[0] : undefined,
        scenario: result.operations?.[0]?.operation,
      };
    }
    const reply = explainable(state, start, [
      notice && `${notice} Расчёт выполнен локально.`, ...analysis.facts,
    ].filter(Boolean).join(' '), {
      facts: analysis.facts, assumptions: analysis.assumptions,
    });
    if (analysis.explanation) state.explanation.analytics = analysis.explanation;
    if (analysis.chart) reply.analytics = { tool: tool.name, currency: analysis.currency, daily: analysis.chart };
    return reply;
  } catch (error) {
    if (error instanceof FinancialError) {
      const messages = {
        ACCOUNT_REQUIRED: 'Укажите последние восемь символов одного счёта из профиля.',
        MISSING_BALANCE: 'Нет подтверждённого остатка для этой оценки.',
        CURRENCY_REQUIRED: 'Укажите один счёт, чтобы выбрать валюту для расчёта.',
        OUTSIDE_HORIZON: 'Дата операции выходит за период прогноза.',
        CURRENCY_MISMATCH: 'Валюта суммы должна совпадать с валютой выбранного счёта.',
      };
      return explainable(state, start, messages[error.code] ?? 'Не удалось рассчитать результат с доступными данными и параметрами.');
    }
    if (!(error instanceof BankError)) throw error;
    return explainable(state, start, explainBankFailure(error));
  }
}
