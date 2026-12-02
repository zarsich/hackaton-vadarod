import test from 'node:test';
import assert from 'node:assert/strict';
import { createAgentTools, applyAgentProposal } from '../src/agent-tools.mjs';
import { newState } from '../workspace.mjs';

// All data below is synthetic. No real banking fixtures or raw data files are read.

const ACCOUNT_A = 'BY00TEST00000000000000000001';
const ACCOUNT_B = 'BY00TEST00000000000000000002';
const UNP_A = '100000001';
const UNP_B = '100000002';

function makeClient() {
  return {
    profile: { id: 'test-client', name: 'ООО Тест', unp: '900000001', accounts: [ACCOUNT_A, ACCOUNT_B], type: 'business', branch: 'test' },
    balances: { [ACCOUNT_A]: 1000, [ACCOUNT_B]: 500 },
    counterparties: [
      { counterparty_id: 1, name: 'ООО Альфа', unp: UNP_A, account: 'BY00CP00000000000000000001', bank: 'Test', bic: 'TESBBY2X' },
      { counterparty_id: 2, name: 'ООО Бета', unp: UNP_B, account: 'BY00CP00000000000000000002', bank: 'Test', bic: 'TESBBY2X' },
    ],
    documents: [],
  };
}

function makeState(extra = {}) {
  return { ...newState(), ...extra };
}

function makeContext(extra = {}) {
  const { session: sessionOverride, ...stateExtra } = extra;
  const client = makeClient();
  const state = makeState(stateExtra);
  const session = { id: 'session-1', messages: [], pending: null, ...(sessionOverride ?? {}) };
  return { client, state, session };
}

const exec = (tool, input) => tool.execute(input, { toolCallId: 'c', messages: [] });

test('createAgentTools exposes the agreed contract shape', () => {
  const ctx = makeContext();
  const surface = createAgentTools(ctx);
  assert.equal(typeof surface.getProposal, 'function');
  assert.equal(typeof surface.getCard, 'function');
  assert.equal(surface.getProposal(), null);
  assert.equal(surface.getCard(), null);
  for (const name of ['list_business_views', 'list_integrated_sources', 'read_business_view', 'list_accounts',
    'get_bank_balance', 'list_counterparties', 'search_payments', 'analyze_finance', 'propose_view', 'propose_payment']) {
    assert.ok(surface.tools[name], 'missing tool ' + name);
    assert.equal(typeof surface.tools[name].execute, 'function');
    assert.ok(surface.tools[name].inputSchema, 'missing schema ' + name);
    assert.equal(typeof surface.tools[name].description, 'string');
  }
  // No confirmation/execution tool must exist on the model surface.
  assert.equal(surface.tools.confirm_payment, undefined);
  assert.equal(surface.tools.execute_payment, undefined);
});

test('list_accounts and get_bank_balance mask account numbers', async () => {
  const { client, state, session } = makeContext();
  client.profile.accounts=[ACCOUNT_A];
  const { tools } = createAgentTools({ client, state, session });
  const list = await exec(tools.list_accounts, {});
  assert.equal(list.accounts.length, 1);
  assert.ok(!JSON.stringify(list).includes(ACCOUNT_A));
  assert.ok(list.accounts[0].maskedAccount.endsWith('0001'));

  const balance = await exec(tools.get_bank_balance, { accountId: 0 });
  assert.equal(balance.balance, 1000);
  assert.ok(!JSON.stringify(balance).includes(ACCOUNT_A));
  await assert.rejects(exec(tools.get_bank_balance, { accountId: 9 }), /счёт/i);
});

test('list_business_views and list_integrated_sources expose bounded, safe metadata', async () => {
  const { client, state, session } = makeContext({
    views: [
      { id: 'v1', title: 'Сотрудники', columns: ['Имя', 'Статус'], rows: [{ id: 'r', cells: ['Иван', 'Активен'] }], source: 'custom' },
    ],
  });
  const { tools } = createAgentTools({ client, state, session });
  const views = await exec(tools.list_business_views, {});
  assert.equal(views.views.length, 1);
  assert.equal(views.views[0].viewId, 'v1');
  assert.equal(views.views[0].rowCount, 1);

  const sources = await exec(tools.list_integrated_sources, {});
  assert.ok(sources.sources.length >= 3);
  // No URLs, credentials or raw rows.
  const dump = JSON.stringify(sources);
  assert.ok(!/https?:\/\//u.test(dump));
  assert.ok(!('sample' in sources.sources[0]));
  assert.ok(!('keys' in sources.sources[0]));
});

test('read_business_view filters, sorts and caps rows; rejects unknown views', async () => {
  const { client, state, session } = makeContext({
    views: [{
      id: 'v1', title: 'Таблица', source: 'custom', columns: ['Имя', 'Сумма'],
      rows: [
        { id: 'a', cells: ['Иван', '100'] },
        { id: 'b', cells: ['Пётр', '250'] },
        { id: 'c', cells: ['Анна', '50'] },
      ],
    }],
  });
  const { tools } = createAgentTools({ client, state, session });
  const all = await exec(tools.read_business_view, { viewId: 'v1' });
  assert.equal(all.matched, 3);
  assert.equal(all.shown, 3);

  const filtered = await exec(tools.read_business_view, { viewId: 'v1', filter: { column: 'Сумма', op: 'gt', values: ['150'] } });
  assert.equal(filtered.matched, 1);
  assert.deepEqual(filtered.rows[0], ['Пётр', '250']);

  const sorted = await exec(tools.read_business_view, { viewId: 'v1', sort: { column: 'Сумма', direction: 'desc' } });
  assert.deepEqual(sorted.rows.map(r => r[1]), ['250', '100', '50']);

  const capped = await exec(tools.read_business_view, { viewId: 'v1', limit: 2 });
  assert.equal(capped.shown, 2);

  await assert.rejects(exec(tools.read_business_view, { viewId: 'missing' }), /не найдено/i);
  await assert.rejects(exec(tools.read_business_view, { viewId: 'v1', filter: { column: 'Нет', values: ['x'] } }), /[-Кк]олонк/i);
});

test('read_business_view sanitizes IBAN and UNP inside cells', async () => {
  const cell = `Перевод ${ACCOUNT_A} контрагенту ${UNP_A}`;
  const { client, state, session } = makeContext({
    views: [{ id: 'v1', title: 'T', source: 'custom', columns: ['Текст'], rows: [{ id: 'r', cells: [cell] }] }],
  });
  const { tools } = createAgentTools({ client, state, session });
  const out = await exec(tools.read_business_view, { viewId: 'v1' });
  const value = out.rows[0][0];
  assert.ok(!value.includes(ACCOUNT_A));
  assert.ok(!value.includes(UNP_A));
  assert.ok(value.includes('••'));
});

test('read_business_view materializes saved linked queries', async () => {
  const { client, state, session } = makeContext({
    views: [
      { id: 'src', title: 'Источник', source: 'custom', columns: ['Имя', 'Статус'], rows: [
        { id: 'a', cells: ['Иван', 'Активен'] }, { id: 'b', cells: ['Пётр', 'Отпуск'] }] },
      { id: 'linked', title: 'Активные', source: 'linked', columns: [], rows: [], readOnly: true,
        query: { sourceId: 'src', filters: [{ column: 'Статус', values: ['Активен'] }] } },
    ],
  });
  const { tools } = createAgentTools({ client, state, session });
  const out = await exec(tools.read_business_view, { viewId: 'linked' });
  assert.equal(out.matched, 1);
  assert.deepEqual(out.rows[0], ['Иван', 'Активен']);
});

test('search_payments filters by trusted counterparty and masks output', async () => {
  const { client, state, session } = makeContext();
  const mk = (id, name, unp, amount, date) => ({
    id, docType: 'PAYDOCBY', isFavorite: false, status: { id: 17041, name: 'Исполнен' },
    attributes: [
      { enumName: 'COMMON_COLUMNS_CONTRAGENT', value: name },
      { enumName: 'COMMON_COLUMNS_CONTRAGENT_IDENTIFICATION_NUMBER', value: unp },
      { enumName: 'COMMON_COLUMNS_CONTRAGENT_ACCOUNT', value: 'BY00CP00000000000000000001' },
      { enumName: 'COMMON_COLUMNS_CUSTOMER_ACCOUNT', value: ACCOUNT_A },
      { enumName: 'COMMON_COLUMNS_CONTRAGENT_BANK_BIC', value: 'TESBBY2X' },
      { enumName: 'COMMON_COLUMNS_AMOUNT', value: String(amount) },
      { enumName: 'COMMON_COLUMNS_DOC_DATE', value: date.split('-').reverse().join('.') },
      { enumName: 'PAYMENT_PURPOSE', value: 'Оплата' },
    ],
  });
  client.documents.push(
    mk(1, 'ООО Альфа', UNP_A, 100, '2026-11-10'),
    mk(2, 'ООО Бета', UNP_B, 200, '2026-11-12'),
  );
  const { tools } = createAgentTools({ client, state, session });
  const all = await exec(tools.search_payments, { limit: 10 });
  assert.equal(all.matched, 2);
  const dump = JSON.stringify(all);
  assert.ok(!dump.includes(ACCOUNT_A));
  assert.ok(!dump.includes(UNP_A));

  const onlyA = await exec(tools.search_payments, { counterpartyId: 0 });
  assert.equal(onlyA.matched, 1);
  assert.equal(onlyA.rows[0].counterparty, 'ООО Альфа');

  await assert.rejects(exec(tools.search_payments, { counterpartyId: 99 }), /контрагент/i);
  await assert.rejects(exec(tools.search_payments, { dateFrom: '10.11.2026' }), /дат/i);
});

test('analyze_finance accepts validated enums and rejects free text', async () => {
  const { client, state, session } = makeContext();
  client.profile.accounts=[ACCOUNT_A];
  const { tools } = createAgentTools({ client, state, session });
  const result = await exec(tools.analyze_finance, { analysis: 'financial_forecast', accountId: 0 });
  assert.equal(result.analysis, 'financial_forecast');
  // Either real rows, or the documented insufficient-data envelope; never a throw.
  assert.ok(Array.isArray(result.rows) || result.unavailable === true);

  const bad = tools.analyze_finance.inputSchema.safeParse({ analysis: 'DROP TABLE' });
  assert.equal(bad.success, false);
  await assert.rejects(exec(tools.analyze_finance, { analysis: 'financial_forecast', days: 9999 }), /366|горизонт/i);
});

test('propose_view stages a preview but does not create the view', async () => {
  const ctx = makeContext();
  const { tools, getProposal, getCard } = createAgentTools(ctx);
  const { proposal } = await exec(tools.propose_view, { title: 'Задачи', columns: ['Задача', 'Статус'], layout: 'board' });
  assert.equal(proposal.kind, 'view');
  assert.equal(proposal.stage, 'preview');
  assert.equal(proposal.title, 'Задачи');
  assert.equal(ctx.state.views.length, 0, 'no view may be created during proposal');
  assert.equal(getProposal().id, proposal.id);
  assert.equal(getCard().kind, 'view');
});

test('propose_view rejects duplicate titles and groups board by an existing column', async () => {
  const ctx = makeContext({ views: [{ id: 'x', title: 'Задачи', source: 'custom', columns: ['A'], rows: [] }] });
  const { tools } = createAgentTools(ctx);
  await assert.rejects(exec(tools.propose_view, { title: 'задачи', columns: ['A'] }), /название/i);
  const { proposal } = await exec(tools.propose_view, { title: 'Новое', columns: ['A', 'B'], layout: 'board' });
  assert.equal(proposal.layout.type, 'board');
  assert.equal(proposal.layout.column, 'A');
});

test('propose_payment validates amount, counterparty and funds; never writes', async () => {
  const ctx = makeContext();
  const { tools, getProposal } = createAgentTools(ctx);
  await assert.rejects(exec(tools.propose_payment, { counterpartyId: 0, amountMinor: 0, purpose: 'x' }), /копеек/i);
  await assert.rejects(exec(tools.propose_payment, { counterpartyId: 99, amountMinor: 100, purpose: 'x' }), /получател/i);
  await assert.rejects(exec(tools.propose_payment, { counterpartyId: 0, amountMinor: 99999999, purpose: 'x', payerSuffix: '0001' }), /средств/i);

  const { proposal } = await exec(tools.propose_payment, { counterpartyId: 0, amountMinor: 15000, purpose: 'Оплата', payerSuffix: '0001' });
  assert.equal(proposal.kind, 'payment');
  assert.equal(proposal.amountMinor, 15000);
  assert.equal(proposal.amount, 150);
  assert.equal(ctx.state.documents.length, 0, 'no document may be created during proposal');
  assert.equal(ctx.session.pending, null);
  assert.ok(getProposal());
});

test('proposal card contains no full IBAN or UNP', async () => {
  const ctx = makeContext();
  const { tools, getCard } = createAgentTools(ctx);
  await exec(tools.propose_payment, { counterpartyId: 0, amountMinor: 1000, purpose: 'Тест', payerSuffix: '0001' });
  const dump = JSON.stringify(getCard());
  assert.ok(!dump.includes(ACCOUNT_A));
  assert.ok(!dump.includes(UNP_A));
  assert.ok(/••/u.test(dump));
});

test('a second proposal is rejected while one is pending', async () => {
  const ctx = makeContext({ session: { pending: { kind: 'view', id: 'existing' } } });
  const { tools } = createAgentTools(ctx);
  await assert.rejects(exec(tools.propose_view, { title: 'Новое', columns: ['A'] }), /активн/i);
});

test('applyAgentProposal rejects when a proposal is already pending', () => {
  const ctx = makeContext({ session: { pending: { kind: 'view', id: 'existing' } } });
  const proposal = { kind: 'view', title: 'Новое', columns: ['A'] };
  assert.throws(() => applyAgentProposal(ctx, proposal), err => err.status === 409);
});

test('applyAgentProposal applies a view proposal and marks toolAgent', () => {
  const ctx = makeContext();
  const proposal = {
    kind: 'view', title: 'Новая', columns: ['A', 'B'], layout: { type: 'table' },
  };
  const before = ctx.state.views.length;
  const out = applyAgentProposal(ctx, proposal);
  assert.equal(ctx.state.views.length, before, 'pending view is not persisted until confirmation');
  assert.equal(ctx.session.pending.kind, 'view');
  assert.equal(ctx.session.pending.toolAgent, true);
  assert.equal(ctx.session.pending.title, 'Новая');
  assert.equal(out.card.kind, 'view');
  assert.equal(typeof out.content, 'string');
  assert.equal(typeof out.reason, 'string');
});

test('applyAgentProposal rejects a view whose title now collides (fresh snapshot)', () => {
  const ctx = makeContext();
  // Simulate the title being taken between proposal and apply.
  ctx.state.views.push({ id: 'late', title: 'Новая', source: 'custom', columns: ['A'], rows: [] });
  assert.throws(
    () => applyAgentProposal(ctx, { kind: 'view', title: 'Новая', columns: ['A'] }),
    err => err.status === 409,
  );
});

test('applyAgentProposal creates an unsigned draft and sets pending for a payment', () => {
  const ctx = makeContext();
  const proposal = { kind: 'payment', counterpartyRef: 0, amountMinor: 25000, purpose: 'Оплата счёта', payer: { suffix: '0001' } };
  const out = applyAgentProposal(ctx, proposal);
  assert.equal(ctx.session.pending.kind, 'payment');
  assert.equal(ctx.session.pending.toolAgent, true);
  // Draft created but never signed.
  assert.equal(ctx.state.documents.length, 1);
  assert.equal(ctx.state.documents[0].status.name, 'Черновик');
  assert.ok([ACCOUNT_A, ACCOUNT_B].includes(ctx.state.documents[0].attributes.find(a => a.enumName === 'COMMON_COLUMNS_CUSTOMER_ACCOUNT').value));
  assert.equal(ctx.session.pending.id, ctx.state.documents[0].id);
  assert.equal(out.card.kind, 'payment');
  assert.equal(out.card.id, ctx.session.pending.id);
});

test('applyAgentProposal re-validates insufficient funds on the fresh snapshot', () => {
  const ctx = makeContext();
  // Shrink balance after proposal creation.
  ctx.client.balances[ACCOUNT_A]=10;
  assert.throws(
    () => applyAgentProposal(ctx, { kind: 'payment', counterpartyRef: 0, amountMinor: 50000, purpose: 'x', payer: { suffix: '0001' } }),
    err => err.status === 409,
  );
  assert.equal(ctx.state.documents.length, 0, 'no draft may be created when funds are insufficient');
});

test('applyAgentProposal rejects an unknown counterparty reference', () => {
  const ctx = makeContext();
  assert.throws(
    () => applyAgentProposal(ctx, { kind: 'payment', counterpartyRef: 50, amountMinor: 100, purpose: 'x' }),
    err => err.status === 409,
  );
});

test('applyAgentProposal rejects an ambiguous payer suffix', () => {
  const ctx = makeContext();
  // Both synthetic accounts end in 0001/0002; use a suffix present twice by construction.
  ctx.client.profile.accounts=['BY00TEST00000000000000009999','BY00TEST00000000000011119999'];
  assert.throws(
    () => applyAgentProposal(ctx, { kind: 'payment', counterpartyRef: 0, amountMinor: 100, purpose: 'x', payer: { suffix: '9999' } }),
    err => err.status === 409,
  );
});

test('counterparty discovery yields a masked reference and refuses conflicting recipient records',async()=>{
  const ctx=makeContext();
  const original=ctx.client.counterparties[0];
  ctx.client.counterparties.push({...original,account:'BY00CP00000000000000000009'});
  const {tools,getProposal}=createAgentTools(ctx);
  const result=await exec(tools.list_counterparties,{query:'альФА'});
  assert.equal(result.matched,2);
  assert.ok(result.counterparties.every(row=>row.maskedAccount.startsWith('••')));
  assert.ok(!JSON.stringify(result).includes(original.account));
  await assert.rejects(exec(tools.propose_payment,{
    counterpartyId:result.counterparties[0].counterpartyId,amountMinor:100,purpose:'Услуги',payerAccountId:0,
  }),/неоднозначны/u);
  assert.equal(getProposal(),null);
});

test('structured analytics use the requested scenario amount and date without text parsing',async()=>{
  const {fixtures}=await import('../bank.mjs');
  const client=structuredClone(fixtures['2000000020']);
  const state=makeState();
  const session={id:'session-1',messages:[],pending:null};
  const {tools}=createAgentTools({client,state,session});
  const result=await exec(tools.analyze_finance,{
    analysis:'simulate_expense',amount:2000,date:'2026-12-03',days:7,accountId:0,
  });
  assert.equal(result.unavailable,undefined);
  assert.equal(result.analysis,'simulate_expense');
  // The scenario expense is applied on the requested date and lowers that day's balance by exactly 20 BYN.
  const day=result.daily.find(r=>r.date==='2026-12-03');
  const prev=result.daily.find(r=>r.date==='2026-12-02');
  assert.equal(day.balance,prev.balance-20);
  await assert.rejects(exec(tools.analyze_finance,{analysis:'simulate_expense',date:'2026-02-31'}),/дат/u);
});

test('end-to-end: propose, apply an unsigned draft, and sign only with the exact confirmed id', async () => {
  const { fixtures, bank } = await import('../bank.mjs');
  const { newState } = await import('../workspace.mjs');
  const client = structuredClone(fixtures['2000000020']);
  const state = newState();
  const session = { id: 'sess-e2e', messages: [], pending: null };
  const { tools } = createAgentTools({ client, state, session });

  // 1. The model stages a preview; nothing is written.
  const { proposal } = await exec(tools.propose_payment, { counterpartyId: 0, amountMinor: 12345, purpose: 'Оплата услуг', payerSuffix: '0010' });
  assert.equal(proposal.kind, 'payment');
  assert.equal(state.documents.length, 0);
  assert.equal(session.pending, null);
  assert.ok(Number.isInteger(proposal.payerAccountId), 'preview must bind the payer account');

  // 2. The server applies the proposal inside its transaction -> an unsigned draft.
  const applied = applyAgentProposal({ client, state, session }, proposal);
  assert.equal(session.pending.kind, 'payment');
  assert.equal(session.pending.toolAgent, true);
  const draftId = session.pending.id;
  const doc = state.documents.find(d => d.id === draftId);
  assert.equal(doc.status.name, 'Черновик', 'draft must never be signed by the agent');
  const attrs = Object.fromEntries(doc.attributes.map(a => [a.enumName, a.value]));
  assert.equal(attrs.COMMON_COLUMNS_CUSTOMER_ACCOUNT, 'BY02BPSB30121962750139330010');
  assert.equal(attrs.COMMON_COLUMNS_CONTRAGENT_IDENTIFICATION_NUMBER, client.counterparties[0].unp);
  assert.equal(attrs.COMMON_COLUMNS_AMOUNT, '123.45');
  assert.equal(applied.card.id, draftId);

  // 3. No sign tool on the model surface; signing without the exact confirmed id is refused.
  assert.equal(tools.confirm_payment, undefined);
  assert.equal(tools.sign_document, undefined);
  assert.throws(() => bank({ client, state, sid: session.id }, 'POST', `/api/v1/clients/${client.profile.id}/documents/${draftId}/sign`),
    err => err.status === 403);

  // 4. The user confirms -> the existing mock bank signs with the exact revision id.
  const signed = bank({ client, state, sid: session.id, confirmed: draftId }, 'POST', `/api/v1/clients/${client.profile.id}/documents/${draftId}/sign`);
  assert.equal(signed.status.name, 'Принят банком');
  assert.ok(state.audit.some(e => e.kind === 'bank.request' && e.method === 'POST' && e.status === 200));

  // 5. A second sign on a closed draft is a conflict, not a duplicate payment.
  assert.throws(() => bank({ client, state, sid: session.id, confirmed: draftId }, 'POST', `/api/v1/clients/${client.profile.id}/documents/${draftId}/sign`),
    err => err.status === 409);
});

test('applyAgentProposal aborts before any write when the balance read fails', () => {
  const ctx = makeContext();
  // The very first bank call is GET /accounts/:id/balance; fail it.
  ctx.state.failMethod = 'GET';
  assert.throws(
    () => applyAgentProposal(ctx, { kind: 'payment', counterpartyRef: 0, amountMinor: 1000, purpose: 'x', payer: { suffix: '0001' } }),
    err => err.status === 500,
  );
  // Nothing is created and no confirmation is offered.
  assert.equal(ctx.session.pending, null);
  assert.equal(ctx.state.documents.length, 0);
});

test('applyAgentProposal cancels the empty draft when filling attributes fails (PATCH)', async () => {
  const ctx = makeContext();
  // Let GET balance and POST /documents succeed, then fail the PATCH that fills attributes.
  ctx.state.failMethod = 'PATCH';
  assert.throws(
    () => applyAgentProposal(ctx, { kind: 'payment', counterpartyRef: 0, amountMinor: 1000, purpose: 'Услуги', payerAccountId: 0 }),
    err => err.status === 500,
  );
  // The draft was created but is cancelled, so it can neither be confirmed nor reserve funds.
  assert.equal(ctx.state.documents.length, 1);
  assert.equal(ctx.state.documents[0].status.name, 'Отменён');
  assert.equal(ctx.session.pending, null, 'no pending confirmation is offered');
  // A cancelled draft can no longer be signed by the bank.
  const { bank } = await import('../bank.mjs');
  assert.throws(
    () => bank({ client: ctx.client, state: ctx.state, sid: ctx.session.id, confirmed: ctx.state.documents[0].id },
      'POST', `/api/v1/clients/${ctx.client.profile.id}/documents/${ctx.state.documents[0].id}/sign`),
    err => err.status === 409,
  );
});

test('explicit payer index wins over the masked suffix when they disagree', () => {
  const ctx = makeContext();
  const out = applyAgentProposal(ctx, { kind: 'payment', counterpartyRef: 0, amountMinor: 1000, purpose: 'Услуги', payerAccountId: 1, payer: { suffix: '0001' } });
  const doc = ctx.state.documents.find(d => d.id === out.card.id);
  const attrs = Object.fromEntries(doc.attributes.map(a => [a.enumName, a.value]));
  assert.equal(attrs.COMMON_COLUMNS_CUSTOMER_ACCOUNT, ACCOUNT_B);
});

test('preview payer index survives the safe projection without leaking the IBAN', async () => {
  const ctx = makeContext();
  const { tools, getProposal } = createAgentTools(ctx);
  await exec(tools.propose_payment, { counterpartyId: 1, amountMinor: 500, purpose: 'Услуги', payerAccountId: 1 });
  const proposal = getProposal();
  assert.equal(proposal.payerAccountId, 1);
  assert.ok(!JSON.stringify(proposal).includes(ACCOUNT_B));
});

test('a replayed proposal is refused instead of producing a second payment', () => {
  const ctx = makeContext();
  const proposal = { kind: 'payment', counterpartyRef: 0, amountMinor: 100, purpose: 'x', payerAccountId: 0 };
  applyAgentProposal(ctx, proposal);
  assert.equal(ctx.session.pending?.kind, 'payment');
  assert.equal(ctx.state.documents.length, 1);
  // Re-applying the same proposal while the first draft is pending must not add a document.
  assert.throws(() => applyAgentProposal(ctx, proposal), err => err.status === 409);
  assert.equal(ctx.state.documents.length, 1, 'no duplicate draft on replay');
});

test('analyze_finance separates computed facts from stated assumptions', async () => {
  const { fixtures } = await import('../bank.mjs');
  const client = structuredClone(fixtures['2000000020']);
  const { tools } = createAgentTools({ client, state: makeState(), session: { id: 's', messages: [], pending: null } });
  const result = await exec(tools.analyze_finance, { analysis: 'financial_forecast', accountId: 0 });
  assert.equal(result.unavailable, undefined);
  assert.ok(Array.isArray(result.facts) && result.facts.length > 0);
  assert.ok(Array.isArray(result.assumptions) && result.assumptions.length > 0);
  // Facts mirror the computed rows and carry no full IBAN.
  assert.deepEqual(result.facts, result.rows.map(([label, value]) => `${label}: ${value}`));
  assert.ok(!JSON.stringify(result).includes(client.profile.accounts[0]));
  // The insufficient-data envelope keeps the same explainability fields.
  const degraded = await (async () => {
    const bad = { profile: { id: 'x', name: 'x', accounts: [ACCOUNT_A] }, balances: { [ACCOUNT_A]: 100 }, counterparties: [], documents: [] };
    const t = createAgentTools({ client: bad, state: makeState(), session: { id: 's', messages: [], pending: null } });
    return exec(t.tools.analyze_finance, { analysis: 'financial_forecast', accountId: 0 });
  })();
  assert.equal(degraded.unavailable, true);
  assert.equal(degraded.ok, false);
});
