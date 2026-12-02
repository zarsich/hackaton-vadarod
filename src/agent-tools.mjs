import { randomUUID } from 'node:crypto';
import { tool } from 'ai';
import { z } from 'zod';
import { accountBalance, asOf, amounts, bank, money, requireThat, unpack } from '../bank.mjs';
import { catalog, ensureNewTitle, layoutFor, materialize, normalized, templates, validDay } from './business-sources.mjs';
import { configuredSource } from './business-connectors.mjs';
import { validateView } from '../workspace.mjs';
import { compareCell, orderRows } from './workspace-query.mjs';
import { explainAnalysis, paymentRisk, runAnalysis } from './saldo-analysis.mjs';
import { FinancialError } from './analytics/index.mjs';

// Structured tool surface for the LLM agent.
//
// Design rules (enforced here, not by the model):
//  * The model only ever sees bounded, string-sanitized projections. It never receives
//    full account numbers, UNP or connector URLs through these tool result fields.
//  * Account, counterparty and source references are trusted opaque IDs resolved against
//    the server-provided business state. Unknown IDs are rejected.
//  * Read tools never mutate business state. Proposal tools stage in memory;
//    they never sign, confirm or write bank/workspace state.
//  * applyAgentProposal performs the actual write, revalidates against a fresh snapshot
//    and refuses to replace an already-pending proposal.

const TEMPLATE_KEYS = new Set(['auto', 'staff', 'calendar', 'orders']);
const VIEW_LAYOUTS = new Set(['table', 'board', 'agenda']);
const ANALYSIS_ENUMS = {
  financial_forecast: 0, detect_recurring_payments: 0, simulate_expense: 0, simulate_income: 0,
  compare_scenarios: 0, calculate_safe_spending: 0, get_financial_risks: 0, analyze_expenses: 0,
};
const ANALYSIS_NAMES = new Set(Object.keys(ANALYSIS_ENUMS));
const PERIODS = new Set(['week', 'month', 'month-end']);
const MAX_STR = 200;
const MAX_ROWS = 50;

// ---------------------------------------------------------------------------
// Sanitization & masking helpers
// ---------------------------------------------------------------------------

const IBAN = /\bBY\d{2}[A-Z0-9]{4,32}\b/giu;
const UNP = /\b\d{9}\b/gu;
const ACCOUNT_TOKEN = /\b\d{10,}\b/gu;

function sanitize(value, max = MAX_STR) {
  if (typeof value !== 'string') return '';
  let s = value.replace(/[\u0000-\u001f\u007f-\u009f]/gu, ' ').replace(/\s+/gu, ' ').trim();
  s = s.replace(IBAN, maskIbanMatch).replace(UNP, maskUnpMatch).replace(ACCOUNT_TOKEN, maskLongDigits);
  if (s.length > max) s = s.slice(0, max).trim();
  return s;
}

function maskIbanMatch(raw) {
  const clean = raw.toUpperCase();
  return '••' + clean.slice(-4);
}

function maskUnpMatch(raw) {
  return '••' + raw.slice(-3);
}

function maskLongDigits(raw) {
  return '••' + raw.slice(-4);
}

function maskIban(value) {
  if (typeof value !== 'string') return '';
  return '••' + value.slice(-4);
}

function maskUnp(value) {
  const clean = String(value ?? '').replace(/\D/gu, '');
  return clean ? '••' + clean.slice(-3) : '';
}

function safeNumber(value, max = 1e12) {
  if (value == null || value === '') return null;
  const n = typeof value === 'number' ? value : Number(value);
  if (!Number.isFinite(n)) return null;
  if (Math.abs(n) > max) return null;
  return n;
}

function moneyText(n) {
  const v = safeNumber(n);
  return v == null ? 'нет данных' : money(v) + ' BYN';
}

// Synthetic, stable opaque identifiers for integration sources. Never expose raw rows keys.
function sourceId(source) {
  return 'src_' + normalized(source.id).replace(/[^a-z0-9]/gu, '');
}

function analysisEnum() {
  return Object.fromEntries(Object.keys(ANALYSIS_ENUMS).map(key => [key, key]));
}

// ---------------------------------------------------------------------------
// Trusted state snapshot accessors
// ---------------------------------------------------------------------------

function safeViews(state) {
  return Array.isArray(state?.views) ? state.views.filter(v => v && typeof v === 'object' && typeof v.id === 'string') : [];
}

function safeSession(session) {
  return session && typeof session === 'object' ? session : {};
}

function profileAccounts(client, state) {
  return (client?.profile?.accounts??[]).map(account=>({account,balance:accountBalance(client,state,account)}));
}

const safeParties=client=>client?.counterparties??[];

function makeGet(client, state, sid) {
  const readState = { ...state, audit: [] };
  return (path) => bank({ client, state: readState, sid }, 'GET', path);
}

// ---------------------------------------------------------------------------
// Account tool
// ---------------------------------------------------------------------------

function accountList(client, state) {
  const accounts = profileAccounts(client, state);
  return {
    asOf,
    currency: 'BYN',
    count: accounts.length,
    accounts: accounts.map((row, index) => ({
      accountId: index,
      maskedAccount: maskIban(row?.account),
      balance: safeNumber(row?.balance, 1e13),
      balanceText: moneyText(row?.balance),
    })),
  };
}

function resolveAccountIndex(client, state, id) {
  const accounts = profileAccounts(client, state);
  requireThat(Number.isInteger(id) && id >= 0 && id < accounts.length, 'Счёт не найден среди доверенных счетов компании.', 404);
  return accounts[id];
}

function bankBalance(get, client, state, id) {
  const row = resolveAccountIndex(client, state, id);
  const raw = get(`/api/v1/accounts/${row.account}/balance`);
  const balance = safeNumber(raw?.balance, 1e13);
  requireThat(balance != null, 'Банк не подтвердил остаток по этому счёту.', 404);
  return {
    asOf,
    accountId: id,
    maskedAccount: maskIban(row.account),
    balance,
    balanceText: moneyText(balance),
    availableBalance: safeNumber(raw?.availableBalance, 1e13),
    source: 'bank',
  };
}

// ---------------------------------------------------------------------------
// Business views & integrated sources
// ---------------------------------------------------------------------------

function listSources(client, state) {
  return {
    sources: catalog.map(source => ({
      sourceId: sourceId(source),
      label: sanitize(source.label, 40),
      type: sanitize(source.type, 40),
      title: sanitize(source.title, 120),
      description: sanitize(source.description, 200),
      columns: source.columns.map(c => sanitize(c, 48)),
      configured: configuredSource(source.id,client.profile.id),
      imported: safeViews(state).some(view=>view.source===source.id),
    })),
  };
}

function listViews(state, { query, limit=20,offset=0 }) {
  const all=safeViews(state).filter(view=>!query||normalized(view.title).includes(normalized(query)));
  return {
    matched:all.length,
    views: all.slice(offset,offset+limit).map(view => {
      const rows = materialize(state, view).rows ?? [];
      return {
        viewId: view.id,
        title: sanitize(view.title, 70),
        source: typeof view.source === 'string' ? view.source : 'custom',
        readOnly: Boolean(view.readOnly),
        columns: Array.isArray(view.columns) ? view.columns.map(c => sanitize(c, 48)) : [],
        rowCount: rows.length,
      };
    }),
  };
}

function resolveView(client, state, id) {
  requireThat(typeof id === 'string' && id.length > 0, 'Не указан идентификатор представления.', 400);
  const view = safeViews(state).find(v => v.id === id);
  requireThat(view, 'Представление не найдено среди доверенных данных.', 404);
  return view;
}

function filterCapable(columns) {
  const upper = columns.map(c => normalized(c));
  const numeric = [];
  for (let i = 0; i < columns.length; i++) {
    if (/(сумма|сумм|стоимост|план|факт|цена|количество|number|amount|plan|actual)/u.test(upper[i])) numeric.push(i);
  }
  return numeric;
}

function readView(client, state, { viewId: id, filter, sort, limit }) {
  const view = resolveView(client, state, id);
  const local = materialize(state, view);
  const columns = Array.isArray(local.columns) ? local.columns : [];
  let rows = local.rows ?? [];

  if (filter) {
    const column = sanitize(filter.column, 48);
    const index = columns.findIndex(c => normalized(c) === normalized(column));
    requireThat(index >= 0, 'Колонка для фильтра не найдена в представлении.', 400);
    const values = filter.values.map(v => sanitize(v, 120)).filter(Boolean);
    requireThat(values.length > 0, 'Укажите значение фильтра.', 400);
    const numeric = filterCapable(columns) && filter.op && ['gt', 'gte', 'lt', 'lte', 'number'].includes(filter.op);
    if (numeric) {
      requireThat(values.every(v => /^-?\d{1,12}(?:[.,]\d{1,2})?$/u.test(v)), 'Для числового фильтра укажите число.', 400);
    }
    const clean = { column, values, ...(filter.op ? { op: filter.op } : {}) };
    rows = rows.filter(row => compareCell(row.cells?.[index], clean));
  }

  if (sort) {
    const column = sanitize(sort.column, 48);
    requireThat(columns.some(c => normalized(c) === normalized(column)), 'Колонка для сортировки не найдена.', 400);
    rows = orderRows({ columns }, rows, { column, direction: sort.direction === 'desc' ? 'desc' : 'asc' });
  }

  const capped = rows.slice(0, Math.min(limit ?? 20, MAX_ROWS));
  return {
    viewId: view.id,
    title: sanitize(view.title, 70),
    columns: columns.map(c => sanitize(c, 48)),
    matched: rows.length,
    shown: capped.length,
    rows: capped.map(row => row.cells.map(cell => sanitize(cell, 120))),
  };
}

// ---------------------------------------------------------------------------
// Payments
// ---------------------------------------------------------------------------

function unpackIfPossible(doc) {
  try { return unpack(doc); } catch { return null; }
}

function documentRow(doc) {
  return unpackIfPossible(doc);
}

function searchPayments(client, state, get, { counterpartyId, dateFrom, dateTo, limit }) {
  const parties = safeParties(client, state);
  let party = null;
  if (counterpartyId != null) {
    requireThat(Number.isInteger(counterpartyId) && counterpartyId >= 0 && counterpartyId < parties.length,
      'Контрагент не найден в доверенном справочнике.', 404);
    party = parties[counterpartyId];
  }
  for (const day of [dateFrom, dateTo]) {
    if (day != null) requireThat(validDay(day), 'Проверьте дату периода (ГГГГ-ММ-ДД).', 400);
  }
  requireThat(!dateFrom||!dateTo||dateFrom<=dateTo,'Начало периода не может быть позже его окончания.');
  const root = `/api/v1/clients/${client.profile.id}/documents`;
  const params = new URLSearchParams({ docType: 'PAYDOCBY', statusId:'17041',limit: '100' });
  if (party?.unp) params.set('unp', party.unp);
  if (dateFrom) params.set('dateFrom', dateFrom);
  if (dateTo) params.set('dateTo', dateTo);
  const cap = Math.min(limit ?? 10, MAX_ROWS);

  // Pages are read-only; filter any ids/urls out of the response below.
  const collected = [];
  for (let offset = 0; ; offset += 100) {
    params.set('offset', String(offset));
    const page = get(root + '?' + params.toString());
    collected.push(...(page?.documents ?? []));
    if (collected.length >= 300 || offset + (page?.documents?.length ?? 0) >= (page?.total ?? 0)) break;
    if ((page?.documents?.length ?? 0) < 100) break;
  }
  const rows = collected.map(d => documentRow(d)).filter(Boolean)
    .map(row => ({
      date: row.date,
      counterparty: sanitize(row.name, 120),
      counterpartyMasked: maskUnp(row.unp),
      amount: safeNumber(row.amount, 1e13),
      amountText: moneyText(row.amount),
      status: sanitize(row.status, 40),
      purpose: sanitize(row.purpose, 160),
      maskedAccount: maskIban(row.to),
    }));

  const totalMinor = rows.reduce((sum, r) => sum + amounts(r.amount ?? 0), 0);
  const total = Number.isSafeInteger(totalMinor)?totalMinor/100:null;
  return {
    matchedInScan: rows.length, matched: rows.length,
    shown: Math.min(rows.length, cap),
    maxScanned:300,
    totalAmount: total,
    totalText: moneyText(total),
    rows: rows.slice(0, cap),
  };
}

// ---------------------------------------------------------------------------
// Finance analysis
// ---------------------------------------------------------------------------

function analysisSummary(name, explain) {
  const rows = (explain.rows ?? []).slice(0, 12).map(([label, value]) => [sanitize(label, 120), sanitize(String(value ?? ''), 200)]);
  // Facts are computed from the bank snapshot; assumptions are stated limits of the model.
  // The agent must present them separately and must not turn an assumption into a fact.
  const facts = rows.map(([label, value]) => sanitize(`${label}: ${value}`, 200));
  const assumptions = [
    'Будущие поступления и обязательства не подтверждены, если их нет в доступных реестрах.',
    'Остаток считается по доступным средствам; зарезервированные платежи уже исключены.',
  ];
  return {
    analysis: name,
    title: sanitize(explain.title, 120),
    rows,
    facts,
    assumptions,
    daily: Array.isArray(explain.daily)
      ? explain.daily.slice(0, 31).map(d => ({ date: d.date, balance: safeNumber(d.balance, 1e13) }))
      : undefined,
    explanation: sanitize(explain.explanation, 400),
  };
}

function analyzeFinance(get, client, state, { analysis, period, days, accountId, amount, date }) {
  requireThat(ANALYSIS_NAMES.has(analysis), 'Неизвестный вид финансового анализа.', 400);
  requireThat(period == null || PERIODS.has(period), 'Проверьте период анализа.', 400);
  requireThat(days == null || (Number.isInteger(days) && days > 0 && days <= 366), 'Горизонт анализа — от 1 до 366 дней.', 400);
  requireThat(date == null || validDay(date), 'Проверьте дату (ГГГГ-ММ-ДД).', 400);
  requireThat(amount == null || (Number.isSafeInteger(amount) && amount > 0 && amount <= 1e12), 'Сумма сценария — целое число копеек.', 400);

  const profile = client?.profile;
  requireThat(profile && Array.isArray(profile.accounts), 'Профиль компании недоступен для анализа.', 500);

  // Select the account server-side and pass structured scenario values, not LLM text.
  let selected = profile.accounts;
  if (accountId != null) {
    const row = resolveAccountIndex(client, state, accountId);
    requireThat(profile.accounts.includes(row.account), 'Счёт не принадлежит компании.', 404);
    selected = [row.account];
  }
  try {
    const { result } = runAnalysis({ get, profile: { ...profile, accounts: selected }, name: analysis,
      period, days, text:'',state:accountId==null?state:undefined,structuredInput:{value:amount??null,date:date??asOf} });
    const explain = explainAnalysis(analysis, result);
    return analysisSummary(analysis, explain);
  } catch (error) {
    if (error instanceof FinancialError) {
      return {
        ok:false,analysis, unavailable: true, code: error.code,
        message: sanitize(error.message, 300),
        explanation: 'Анализ не выполнен: данных для этого расчёта недостаточно. Банковские данные не изменялись.',
      };
    }
    throw error;
  }
}

// ---------------------------------------------------------------------------
// Proposals (staging only — no writes)
// ---------------------------------------------------------------------------

function ensureNoPending(session) {
  const p = safeSession(session).pending;
  requireThat(!p, 'Сначала подтвердите или отмените текущее предложение. Пока оно активно, новое не создаётся.', 409);
}

function resolveTemplate(key) {
  requireThat(TEMPLATE_KEYS.has(key), 'Неизвестный шаблон представления.', 400);
  return key === 'auto' ? undefined : key;
}

function buildViewProposal(state, { title, columns, layout, template }) {
  const key = resolveTemplate(template ?? 'auto');
  const tpl = key ? templates.find(t => t.key === key) : undefined;
  const cleanTitle = sanitize(title, 70);
  const cleanColumns = Array.isArray(columns) ? columns.map(c => sanitize(c, 48)).filter(Boolean) : [];
  const finalTitle = cleanTitle || (tpl ? sanitize(tpl.title, 70) : '');
  const finalColumns = cleanColumns.length ? cleanColumns : tpl ? tpl.columns.map(c => sanitize(c, 48)) : [];
  validateView(finalTitle, finalColumns);

  const layoutType = layout ?? 'table';
  requireThat(VIEW_LAYOUTS.has(layoutType), 'Проверьте тип раскладки.', 400);
  const pick = tpl?.layout?.type === layoutType && finalColumns.includes(tpl.layout.column)?tpl.layout.column:finalColumns[0];
  const layoutSpec=layoutFor(layoutType,pick,finalColumns);
  ensureNewTitle(state,finalTitle);

  return {
    kind: 'view',
    id: randomUUID(),
    title: finalTitle,
    columns: finalColumns,
    layout: layoutSpec,
    template: tpl?.key,
    stage: 'preview',
    confirmation: 'Создать представление «' + finalTitle + '» с указанными колонками?',
  };
}

// Best-effort cancellation of a draft created earlier in the same transaction. The draft
// is marked cancelled locally, so it can neither be confirmed nor counted as reserved
// funds, and the earlier bank calls stay in the audit trail.
function cancelDraft(state, id) {
  const doc = Array.isArray(state?.documents) ? state.documents.find(item => item.id === id) : null;
  if (doc && doc.status?.name === 'Черновик') doc.status = { id: -1, name: 'Отменён' };
}

function resolveCounterparty(client, state, index, status=404) {
  const list = safeParties(client, state);
  requireThat(Number.isInteger(index) && index >= 0 && index < list.length, 'Получатель не найден в доверенном справочнике.', status);
  const party=list[index];
  const matches=list.filter(candidate=>candidate.unp===party.unp||candidate.counterparty_id!=null&&candidate.counterparty_id===party.counterparty_id);
  const identities=new Set(matches.map(item=>JSON.stringify([item.name,item.unp,item.account,item.bic])));
  requireThat(party.unp&&party.account&&party.bic&&identities.size===1,'Реквизиты получателя неоднозначны или не заполнены. Проверьте справочник.',409);
  return party;
}

function buildPaymentProposal(client, state, { counterpartyId, amountMinor, purpose, payerAccountId, payerSuffix }) {
  requireThat(Number.isInteger(amountMinor) && amountMinor > 0 && amountMinor <= 1e12, 'Сумма платежа — целое положительное число копеек.', 400);
  const cleanPurpose = sanitize(purpose, 180);
  requireThat(cleanPurpose && cleanPurpose.length <= 180, 'Укажите назначение платежа до 180 символов.', 400);

  requireThat(counterpartyId != null, 'Выберите получателя из доверенного справочника по его идентификатору.', 400);
  const party = resolveCounterparty(client, state, counterpartyId);

  const accounts = profileAccounts(client, state);
  let accountRow;
  if (payerSuffix != null && String(payerSuffix).trim()) {
    const suffix = String(payerSuffix).replace(/[^0-9A-Za-z]/gu, '').replace(/^•+/u, '');
    requireThat(suffix.length >= 2, 'Укажите последние символы счёта списания.', 400);
    const hits = accounts.filter(a => a?.account?.toUpperCase?.().endsWith(suffix.toUpperCase()));
    requireThat(hits.length === 1, 'Счёт списания по маске неоднозначен.', 409);
    accountRow = hits[0];
  } else if (payerAccountId != null) {
    accountRow = resolveAccountIndex(client, state, payerAccountId);
  } else if (accounts.length === 1) {
    accountRow = accounts[0];
  } else {
    const affordable = accounts.filter(a => (safeNumber(a?.balance, 1e13) ?? 0) >= amountMinor / 100);
    requireThat(affordable.length === 1, 'Выберите счёт списания: по идентификатору или последним символам.', 400);
    accountRow = affordable[0];
  }
  const balance = safeNumber(accountRow?.balance, 1e13);
  requireThat(balance != null, 'Нет подтверждённого остатка по счёту списания.', 409);
  requireThat(amounts(balance) >= amountMinor, 'Недостаточно доступных средств на счёте списания.', 409);

  const amountValue = amountMinor / 100;
  const availableNow = balance >= amountValue;
  // Trusted index binds the confirmed draft to the account shown in the preview.
  // A full IBAN is never exposed; the suffix stays for masked display only.
  const stagedPayerId = accounts.findIndex(row => row?.account === accountRow.account);
  requireThat(Number.isInteger(stagedPayerId) && stagedPayerId >= 0, 'Счёт списания не найден среди доверенных счетов.', 409);
  const staged = {
    kind: 'payment',
    id: randomUUID(),
    counterparty: sanitize(party.name, 120),
    counterpartyUnpMasked: maskUnp(party.unp),
    counterpartyRef: counterpartyId,
    amountMinor,
    amount: amountValue,
    amountText: moneyText(amountValue),
    currency: 'BYN',
    purpose: cleanPurpose,
    payerAccountId: stagedPayerId,
    payer: { maskedAccount: maskIban(accountRow.account), suffix: String(accountRow.account).slice(-6), balance, balanceText: moneyText(balance) },
    risk: {
      availableNow,
      level: availableNow ? 'assessed_on_apply' : 'high',
      note: availableNow
        ? 'Полная оценка риска выполняется при подтверждении на актуальном остатке.'
        : 'Сумма превышает доступный остаток на счёте списания.',
    },
    stage: 'preview',
    confirmation: 'Подготовить черновик платежа на ' + moneyText(amountValue) + ' для ' + sanitize(party.name, 120) + '?',
  };
  return staged;
}

// ---------------------------------------------------------------------------
// createAgentTools
// ---------------------------------------------------------------------------

export function createAgentTools({ client, state, session } = {}) {
  const trusted = state && typeof state === 'object' ? state : {};
  const get = makeGet(client, trusted, session?.id ?? null);
  let proposal = null;
  let card = null;

  const stage = (next) => {
    requireThat(!proposal,'В рамках одного ответа можно подготовить только один черновик.',409);
    proposal = next;
    card = previewCard(next);
    return { proposal: safeProposal(next) };
  };

  const base = {
    list_business_views: tool({
      description: 'List business workspace views with bounded metadata (id, title, source, columns, row count). Use before proposing changes or reading a view.',
      inputSchema: z.object({query:z.string().min(1).max(70).optional(),limit:z.number().int().min(1).max(30).optional(),
        offset:z.number().int().min(0).optional()}),
      execute: async (input) => listViews(trusted,input),
    }),
    list_integrated_sources: tool({
      description: 'List integrated data sources (CRM/ERP/BI) with bounded metadata and configuration status. Never exposes credentials, URLs or rows.',
      inputSchema: z.object({}),
      execute: async () => listSources(client, trusted),
    }),
    read_business_view: tool({
      description: 'Read and filter a specific workspace view by its trusted viewId. Returns bounded, sanitized rows. Never accepts arbitrary SQL or URLs.',
      inputSchema: z.object({
        viewId: z.string().min(1).max(80),
        filter: z.object({
          column: z.string().min(1).max(48),
          values: z.array(z.string().min(1).max(120)).min(1).max(20),
          op: z.enum(['gt', 'gte', 'lt', 'lte', 'number', 'ne', 'contains', 'empty']).optional(),
        }).optional(),
        sort: z.object({
          column: z.string().min(1).max(48),
          direction: z.enum(['asc', 'desc']).optional(),
        }).optional(),
        limit: z.number().int().min(1).max(MAX_ROWS).optional(),
      }),
      execute: async (input) => readView(client, trusted, input),
    }),
    list_accounts: tool({
      description: 'List the company bank accounts with masked numbers and trusted accountId references. Balances come from the trusted snapshot.',
      inputSchema: z.object({}),
      execute: async () => accountList(client, trusted),
    }),
    get_bank_balance: tool({
      description: 'Read the confirmed available balance for one account using its trusted accountId.',
      inputSchema: z.object({ accountId: z.number().int().min(0) }),
      execute: async ({ accountId }) => bankBalance(get, client, trusted, accountId),
    }),
    list_counterparties: tool({
      description:'Look up payment recipients by name. Use returned counterpartyId in subsequent tools; never guess one.',
      inputSchema:z.object({query:z.string().min(1).max(80).optional(),offset:z.number().int().min(0).optional()}),
      execute:async ({query,offset=0})=>{
        const found=safeParties(client,trusted).map((party,index)=>({party,index}))
          .filter(({party})=>!query||normalized(party.name).includes(normalized(query)));
        return {matched:found.length,counterparties:found.slice(offset,offset+30).map(({party,index})=>({
          counterpartyId:index,name:sanitize(party.name,120),maskedAccount:maskIban(party.account),
        }))};
      },
    }),
    search_payments: tool({
      description: 'Search past payment documents. Filter by trusted counterpartyId and/or ISO date range. Returns bounded, masked, sanitized rows.',
      inputSchema: z.object({
        counterpartyId: z.number().int().min(0).optional(),
        dateFrom: z.string().regex(/^\d{4}-\d{2}-\d{2}$/u).optional(),
        dateTo: z.string().regex(/^\d{4}-\d{2}-\d{2}$/u).optional(),
        limit: z.number().int().min(1).max(MAX_ROWS).optional(),
      }),
      execute: async (input) => searchPayments(client, trusted, get, input),
    }),
    analyze_finance: tool({
      description: 'Run one deterministic finance analysis using the existing engine. Validated enums only; no free-form text.',
      inputSchema: z.object({
        analysis: z.enum(analysisEnum()),
        period: z.enum(['week', 'month', 'month-end']).optional(),
        days: z.number().int().min(1).max(366).optional(),
        accountId: z.number().int().min(0).optional(),
        amount: z.number().int().min(1).max(1e12).optional(),
        date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/u).optional(),
      }),
      execute: async (input) => analyzeFinance(get, client, trusted, input),
    }),
    propose_view: tool({
      description: 'Stage a preview proposal to create a new workspace view. Does not create it; a human must confirm. Returns a safe proposal reference.',
      inputSchema: z.object({
        title: z.string().min(1).max(70),
        columns: z.array(z.string().min(1).max(48)).min(1).max(10),
        layout: z.enum(['table', 'board', 'agenda']).optional(),
        template: z.enum(['auto', 'staff', 'calendar', 'orders']).optional(),
      }),
      execute: async (input) => {
        ensureNoPending(session);
        return stage(buildViewProposal(trusted, input));
      },
    }),
    propose_payment: tool({
      description: 'Stage a preview proposal for a payment draft using a trusted counterpartyId, positive amount in kopecks, and purpose. Never signs, confirms or writes. Returns a safe proposal reference.',
      inputSchema: z.object({
        counterpartyId: z.number().int().min(0),
        amountMinor: z.number().int().min(1).max(1e12),
        purpose: z.string().min(1).max(180),
        payerAccountId: z.number().int().min(0).optional(),
        payerSuffix: z.string().min(2).max(16).optional(),
      }),
      execute: async (input) => {
        ensureNoPending(session);
        return stage(buildPaymentProposal(client, trusted, input));
      },
    }),
  };

  return {
    tools: base,
    getProposal: () => (proposal ? clone(proposal) : null),
    getCard: () => (card ? clone(card) : null),
  };
}

// ---------------------------------------------------------------------------
// Preview cards & safe proposal projections
// ---------------------------------------------------------------------------

function previewCard(p) {
  if (!p) return null;
  if (p.kind === 'view') {
    return {
      kind: 'view',
      id: p.id,
      title: p.title,
      columns: [...p.columns],
      layout: { ...p.layout },
      template: p.template,
      stage: 'preview',
    };
  }
  return {
    kind: 'payment',
    id: p.id,
    counterparty: p.counterparty,
    counterpartyUnpMasked: p.counterpartyUnpMasked,
    amount: p.amount,
    amountText: p.amountText,
    currency: p.currency,
    purpose: p.purpose,
    payer: { maskedAccount: p.payer.maskedAccount, balance: p.payer.balance, balanceText: p.payer.balanceText },
    risk: { ...p.risk },
    stage: 'preview',
    confirmation: p.confirmation,
  };
}

function safeProposal(p) {
  if (!p) return null;
  return {
    id: p.id,
    kind: p.kind,
    stage: p.stage,
    ...(p.kind === 'view'
      ? { title: p.title, columns: [...p.columns], layout: { ...p.layout } }
      : { counterpartyRef: p.counterpartyRef, amountMinor: p.amountMinor, amount: p.amount, currency: p.currency, purpose: p.purpose,
          payerAccountId: p.payerAccountId, payer: { suffix: p.payer.suffix } }),
    confirmation: p.confirmation,
  };
}

function clone(value) {
  return JSON.parse(JSON.stringify(value));
}

// ---------------------------------------------------------------------------
// applyAgentProposal — the only write path, called synchronously inside the
// server's short IMMEDIATE transaction with a fresh state snapshot.
// ---------------------------------------------------------------------------

export function applyAgentProposal({ client, state, session, trace } = {}, proposal) {
  requireThat(state && typeof state === 'object', 'Состояние компании недоступно.', 500);
  const current = safeSession(session);
  requireThat(!current.pending, 'Уже есть активное предложение. Подтвердите или отмените его, затем повторите.', 409);
  requireThat(proposal && typeof proposal === 'object' && typeof proposal.kind === 'string', 'Предложение не найдено.', 400);

  if (proposal.kind === 'view') return applyView({ client, state, session: current, trace }, proposal);
  if (proposal.kind === 'payment') return applyPayment({ client, state, session: current, trace }, proposal);
  requireThat(false, 'Неизвестный вид предложения.', 400);
}

function result(content, reason, card) {
  return { content, reason, card };
}

function applyView({ client, state, session, trace }, proposal) {
  const title = sanitize(proposal.title, 70);
  const columns = Array.isArray(proposal.columns) ? proposal.columns.map(c => sanitize(c, 48)).filter(Boolean) : [];
  validateView(title, columns);
  const layoutType = proposal.layout?.type ?? 'table';
  requireThat(VIEW_LAYOUTS.has(layoutType), 'Проверьте тип раскладки.', 400);
  const layout=layoutFor(layoutType,sanitize(proposal.layout?.column,48),columns);
  const template = typeof proposal.template === 'string' ? proposal.template : undefined;
  ensureNewTitle(state, title);

  const pending = { kind: 'view', id: randomUUID(), title, columns, layout, ...(template ? { template } : {}) };
  session.pending = pending;
  session.pending.toolAgent = true;
  trace?.push({ step: 'applyAgentProposal', kind: 'view', id: pending.id });

  const card = { kind: 'view', id: pending.id, title, columns: [...columns], layout: { ...layout }, stage: 'ready' };
  return result(
    'Предложение создать представление «' + title + '» готово. Подтвердите действие.',
    'Предложение подготовлено из структурированных данных инструмента; ничего не изменено до подтверждения.',
    card,
  );
}

function applyPayment({ client, state, session, trace }, proposal) {
  requireThat(client?.profile && Array.isArray(client.profile.accounts), 'Профиль компании недоступен.', 500);
  const amountMinor = proposal.amountMinor;
  requireThat(Number.isInteger(amountMinor) && amountMinor > 0 && amountMinor <= 1e12, 'Сумма платежа — целое положительное число копеек.', 400);
  const purpose = sanitize(proposal.purpose, 180);
  requireThat(purpose && purpose.length <= 180, 'Укажите назначение платежа до 180 символов.', 400);

  // Revalidate recipient against the current trusted directory by opaque index.
  const index = proposal.counterpartyRef ?? proposal.counterpartyId;
  const party = resolveCounterparty(client,state,index,409);

  // Revalidate payer. The trusted account index the preview was built from wins, so the
  // confirmed draft can never silently switch to a different payer account; the masked
  // suffix is only a fallback for callers that did not stage an index.
  const accounts = profileAccounts(client, state);
  let accountRow;
  if (Number.isInteger(proposal.payerAccountId)) {
    accountRow = resolveAccountIndex(client, state, proposal.payerAccountId);
  } else if (proposal.payer?.suffix != null && String(proposal.payer.suffix).trim()) {
    const suffix = String(proposal.payer.suffix).replace(/[^0-9A-Za-z]/gu, '').toUpperCase();
    requireThat(suffix.length >= 2, 'Некорректная маска счёта списания.', 400);
    const hits = accounts.filter(a => a?.account?.toUpperCase?.().endsWith(suffix));
    requireThat(hits.length === 1, 'Счёт списания по маске неоднозначен.', 409);
    accountRow = hits[0];
  } else {
    requireThat(accounts.length === 1, 'Выберите счёт списания (несколько счетов доступно).', 409);
    accountRow = accounts[0];
  }
  const freshBalance = safeNumber(accountRow?.balance, 1e13);
  requireThat(freshBalance != null && amounts(freshBalance) >= amountMinor, 'Недостаточно средств на счёте списания на момент подтверждения.', 409);

  const root = `/api/v1/clients/${client.profile.id}`;
  const sid = session.id ?? null;
  const call = (method, path, body) => bank({ client, state, sid, trace }, method, path, body);
  const get = path => call('GET',path);
  const balance = get('/api/v1/accounts/' + accountRow.account + '/balance');
  requireThat(balance?.clientId === client.profile.id, 'Банк не подтвердил, что счёт принадлежит компании.', 409);
  requireThat(balance?.accountNumber === accountRow.account, 'Банк вернул остаток по другому счёту.', 409);
  requireThat(balance?.currency?.alphaCode === 'BYN', 'Банк подтвердил остаток в другой валюте.', 409);
  requireThat(amounts(balance.balance)>=amountMinor,'На счёте недостаточно доступных средств.',409);

  // 1. create an empty draft via the existing mock bank
  const created = call('POST', root + '/documents', { docType: 'PAYDOCBY' });
  const id = created.id;
  requireThat(Number.isSafeInteger(id) && id > 0, 'Банк не вернул идентификатор черновика.', 500);
  // 2. fill the existing-compatible attribute set. If filling fails the empty draft is
  //    cancelled so a half-prepared document never stays open for confirmation.
  const value = amountMinor / 100;
  const attrs = {
    PAYMENT_PURPOSE: purpose,
    COMMON_COLUMNS_DOC_DATE: asOf.split('-').reverse().join('.'),
    COMMON_COLUMNS_CUSTOMER_ACCOUNT: accountRow.account,
    COMMON_COLUMNS_CONTRAGENT: party.name,
    COMMON_COLUMNS_CONTRAGENT_IDENTIFICATION_NUMBER: party.unp,
    COMMON_COLUMNS_CONTRAGENT_ACCOUNT: party.account,
    COMMON_COLUMNS_CONTRAGENT_BANK_BIC: party.bic,
    COMMON_COLUMNS_CUSTOMER_UNP: client.profile.unp,
    COMMON_COLUMNS_AMOUNT: value.toFixed(2),
    COMMON_COLUMNS_CUSTOMER_CURRENCY_CODE: '933',
  };
  let doc;
  try {
    doc = call('PATCH', root + '/documents/' + id, {
      attributes: Object.entries(attrs).map(([enumName, value]) => ({ enumName, value })),
    });
  } catch (error) {
    cancelDraft(state, id);
    throw error;
  }
  // The bank must persist exactly what was previewed; otherwise the confirmation would
  // apply to a different document than the one shown to the user.
  const stored = Object.fromEntries((doc?.attributes ?? []).map(a => [a.enumName, a.value]));
  requireThat(doc?.id === id && doc?.status?.name === 'Черновик', 'Банк не вернул открытый черновик.', 409);
  requireThat(stored.COMMON_COLUMNS_CUSTOMER_ACCOUNT === accountRow.account &&
    stored.COMMON_COLUMNS_CONTRAGENT_IDENTIFICATION_NUMBER === party.unp &&
    stored.COMMON_COLUMNS_CONTRAGENT_ACCOUNT === party.account &&
    stored.COMMON_COLUMNS_AMOUNT === value.toFixed(2),
  'Банк сохранил черновик с иными реквизитами. Подтверждение не будет предложено.', 409);
  const draft = unpack(doc);

  // 3. integrate the existing payment-risk engine when the data is sufficient.
  //    A missing snapshot becomes "insufficient data". A bank failure (status 500) keeps
  //    its status so the caller can report it, but the half-prepared draft is cancelled
  //    first so no stale document is left open for confirmation.
  let risk;
  try {
    risk = paymentRisk(get, client.profile, balance, amountMinor);
  } catch (error) {
    if (!(error instanceof FinancialError)) {
      cancelDraft(state, id);
      throw error;
    }
    risk = {
      level: 'insufficient_data', available: amounts(freshBalance), summary: [], alternatives: [], note: 'insufficient_data',
    };
  }

  const card = { kind: 'payment', id, row: draft, risk: { ...risk, revision: id } };
  session.pending = { kind: 'payment', id, row: draft, risk: { ...risk, revision: id }, toolAgent: true };
  trace?.push({ step: 'applyAgentProposal', kind: 'payment', id: draft.id });

  const riskLabel = { low: 'низкий', medium: 'средний', high: 'высокий', insufficient_data: 'данных недостаточно' }[risk.level] ?? 'не определён';
  return result(
    'Черновик платежа подготовлен. Проверьте реквизиты и подтвердите отправку в демо-банк.',
    'Сумма ' + moneyText(value) + ' для ' + sanitize(party.name, 120) + ', счёт списания ' + maskIban(accountRow.account) +
      '. Оценка риска: ' + riskLabel + '. Документ создан без подписи и ожидает явного подтверждения.',
    card,
  );
}
