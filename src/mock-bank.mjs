import { createHash, createHmac, randomBytes, randomUUID } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

export const DOC = {
  day: 'COMMON_COLUMNS_DOC_DATE', number: 'COMMON_COLUMNS_DOC_NUMBER', payer: 'COMMON_COLUMNS_CUSTOMER_ACCOUNT',
  currency: 'COMMON_COLUMNS_CUSTOMER_CURRENCY_CODE', amount: 'COMMON_COLUMNS_AMOUNT', purpose: 'PAYMENT_PURPOSE',
  recipient: 'COMMON_COLUMNS_CONTRAGENT', unp: 'COMMON_COLUMNS_CONTRAGENT_IDENTIFICATION_NUMBER',
  account: 'COMMON_COLUMNS_CONTRAGENT_ACCOUNT', bank: 'CONTRAGENT_BANK_NAME', bic: 'COMMON_COLUMNS_CONTRAGENT_BANK_BIC',
  country: 'COMMON_COLUMNS_CONTRAGENT_BANK_COUNTRY_CODE', type: 'PAYMENT_TYPE', urgency: 'PAYMENT_URGENCY',
  charges: 'CHARGES_TYPE', received: 'COMMON_COLUMNS_DATE_RECEIVED', execution: 'COMMON_COLUMNS_DATE_EXECUTION',
};
export const STATUS = { draft: 17000, ready: 17010, second: 17015, accepted: 17020, executed: 17041 };
const statusNames = { 17000: 'Черновик', 17010: 'Готов к подписанию', 17020: 'Принят банком' };
const currencies = { 933: 'BYN', 840: 'USD', 978: 'EUR', 643: 'RUB' };
const pathFor = {
  profile: '/api/v1/clients/{id}', balance: '/api/v1/accounts/{accountNumber}/balance',
  documents: '/api/v1/clients/{id}/documents', counterparties: '/api/v1/clients/{id}/counterparties',
  create: '/api/v1/clients/{id}/documents', update: '/api/v1/clients/{id}/documents/{documentId}',
  sign: '/api/v1/clients/{id}/documents/{documentId}/sign',
};
const operations = {
  profile: 'GET', balance: 'GET', documents: 'GET', counterparties: 'GET', create: 'POST', update: 'PATCH', sign: 'POST',
};
const required = [DOC.type, DOC.urgency, DOC.charges, DOC.day, DOC.number, DOC.payer, DOC.currency, DOC.amount, DOC.purpose,
  DOC.recipient, DOC.unp, DOC.account, DOC.bank, DOC.bic, DOC.country];
const key = randomBytes(32);
const uuid = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/iu;

export class InputError extends Error {
  constructor(message, status = 400) {
    super(message);
    this.status = status;
  }
}

export class BankError extends InputError {
  constructor(operation, status) {
    super(`Банк не смог выполнить запрос «${operation}» (HTTP ${status}).`, status);
    this.operation = operation;
  }
}

export function minor(value) {
  const match = /^(-?)([0-9]+)(?:[.,]([0-9]{1,2}))?$/u.exec(String(value));
  if (!match) return null;
  const pennies = Number(match[2]) * 100 + Number((match[3] ?? '').padEnd(2, '0'));
  return Number.isSafeInteger(pennies) ? (match[1] ? -pennies : pennies) : null;
}

export const decimal = value => `${value < 0 ? '-' : ''}${Math.floor(Math.abs(value) / 100)}.${String(Math.abs(value) % 100).padStart(2, '0')}`;
export const fields = document => Object.fromEntries(document.attributes.map(({ enumName, value }) => [enumName, value]));
export const attributes = values => Object.entries(values).map(([enumName, value]) => ({ enumName, value }));
export const normalize = value => String(value ?? '').toLowerCase().replaceAll('ё', 'е').trim();
export const isoDay = value => String(value ?? '').match(/^(\d{2})\.(\d{2})\.(\d{4})/u)?.slice(1).reverse().join('-');
export const dottedDay = day => day.split('-').reverse().join('.');
export const shiftDay = (day, offset) => new Date(Date.parse(`${day}T00:00:00Z`) + offset * 86_400_000).toISOString().slice(0, 10);
export const mask = account => account ? `•• ${account.slice(-8)}` : 'Не указан';
export const money = (value, currency = 'BYN') => new Intl.NumberFormat('ru-BY', {
  style: 'currency', currency, currencyDisplay: 'code', minimumFractionDigits: 0, maximumFractionDigits: 2,
}).format(value / 100);

export function loadFixtures(directory = fileURLToPath(new URL('../Хакатон/', import.meta.url))) {
  const script = fileURLToPath(new URL('./import-fixtures.py', import.meta.url));
  let data;
  try {
    data = JSON.parse(execFileSync('python3', [script, directory], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }));
  } catch {
    throw new Error('Для запуска нужны Python 3 и полный комплект DOCX в каталоге «Хакатон».');
  }
  const allDocuments = Object.values(data.documents).flat();
  const days = allDocuments.map(doc => isoDay(fields(doc)[DOC.execution]) ?? isoDay(fields(doc)[DOC.day])).filter(Boolean).sort();
  if (!days.length) throw new Error('В источнике нет дат банковских документов.');
  data.today = days.at(-1);
  data.lastDocumentId = Math.max(...allDocuments.map(row => row.id));
  return data;
}

function localToken(clientId) {
  const header = Buffer.from('{"alg":"HS256","typ":"JWT"}').toString('base64url');
  const payload = Buffer.from(JSON.stringify({ sub: clientId, aud: 'finpilot-mock' })).toString('base64url');
  const signature = createHmac('sha256', key).update(`${header}.${payload}`).digest('base64url');
  return `${header}.${payload}.${signature}`;
}

export function record(state, now, type, detail = {}) {
  const entry = { id: randomUUID(), at: new Date(now()).toISOString(), type, ...detail };
  state.audit.push(entry);
  return entry;
}

export function bankFor(dataset, state, now) {
  const profile = dataset.profiles[state.profileIndex];
  const id = profile.id;
  const prefix = `/api/v1/clients/${id}`;
  const token = localToken(id);
  const books = () => [...(dataset.documents[id] ?? []), ...Object.values(state.bank.documents)];
  const balanceRows = dataset.balances.filter(row => row.clientId === id);
  const fail = status => { throw new InputError('', status); };

  function idempotent(operation, options, execute) {
    const idempotencyKey = options.idempotencyKey;
    if (!uuid.test(idempotencyKey ?? '')) fail(400);
    const namespace = `${operation}:${idempotencyKey}`;
    const body = operation === 'sign' ? { signerId: options.body.signerId, signType: options.body.signType } : options.body;
    const digest = createHash('sha256').update(JSON.stringify([options.documentId, body])).digest('hex');
    const previous = state.bank.idempotency[namespace];
    if (previous) {
      if (previous.digest !== digest) fail(409);
      return previous.response;
    }
    const response = execute();
    // Never persist the request body or SMS signature in the idempotency store.
    state.bank.idempotency[namespace] = { digest, response };
    return response;
  }

  function dispatch(method, path, headers, options) {
    if (headers.authorization !== `Bearer ${token}`) fail(401);
    if (!uuid.test(headers.requestId)) fail(400);
    if (method === 'GET' && path === prefix) return { status: 200, data: profile };
    if (method === 'GET' && path === `${prefix}/counterparties`) {
      const { name, unp } = options.query ?? {};
      return { status: 200, data: dataset.counterparties.filter(row =>
        (!unp || row.unp === unp) && (!name || normalize(row.name).includes(normalize(name)))) };
    }
    if (method === 'GET' && path.startsWith('/api/v1/accounts/') && path.endsWith('/balance')) {
      const account = options.account;
      if (!/^[A-Z]{2}[0-9A-Z]{26}$/u.test(account)) fail(400);
      if (!profile.accounts.includes(account)) fail(403);
      const candidates = balanceRows.filter(item => item.accountNumber === account);
      if (!candidates.length) fail(404);
      if (new Set(candidates.map(item => minor(item.balance))).size !== 1) fail(409);
      // The supplied balance table has no currency column. All supplied PAYDOCBY rows are in BYN.
      return { status: 200, data: { ...candidates[0], balance: decimal(minor(candidates[0].balance)), currency: { code: '933', alphaCode: 'BYN' } } };
    }
    if (method === 'GET' && path === `${prefix}/documents`) {
      const { docType, statusId, dateFrom, dateTo, isFavorite, limit = 20, offset = 0 } = options.query ?? {};
      if (limit < 1 || limit > 100 || offset < 0 || (dateFrom && dateTo && dateFrom > dateTo)) fail(400);
      return { status: 200, data: books().filter(row => {
        const day = isoDay(fields(row)[DOC.day]);
        return (!docType || row.docType === docType) && (!statusId || row.status.id === statusId) &&
          (isFavorite === undefined || row.isFavorite === isFavorite) &&
          (!dateFrom || day >= dateFrom) && (!dateTo || day <= dateTo);
      }).slice(offset, offset + limit) };
    }
    if (method === 'POST' && path === `${prefix}/documents`) {
      const body = options.body;
      if (body?.docType !== 'PAYDOCBY' || body.serviceType !== 'INTERNET_CLIENT' || body.customerCreatorId !== id) fail(400);
      return idempotent('create', options, () => {
        const documentId = ++state.bank.sequence;
        state.bank.documents[documentId] = {
          ...body, id: documentId, isFavorite: false, attributes: [],
          status: { id: STATUS.draft, name: statusNames[STATUS.draft] },
        };
        return { status: 201, data: { id: documentId }, location: `${prefix}/documents/${documentId}` };
      });
    }
    const documentPath = `${prefix}/documents/${options.documentId}`;
    const document = state.bank.documents[options.documentId];
    if (!document) fail(404);
    if (method === 'PATCH' && path === documentPath) {
      if (![STATUS.draft, STATUS.ready].includes(document.status.id)) fail(409);
      const values = { ...fields(document) };
      const entries = options.body?.attributes;
      if (!Array.isArray(entries) || new Set(entries.map(row => row.enumName)).size !== entries.length) fail(400);
      for (const { enumName, value } of entries) {
        if (!required.includes(enumName) || (value !== null && typeof value !== 'string')) fail(400);
        values[enumName] = value || null;
      }
      if (values[DOC.amount] && !(minor(values[DOC.amount]) > 0)) fail(422);
      if (values[DOC.payer] && (!profile.accounts.includes(values[DOC.payer]) ||
          !balanceRows.some(row => row.accountNumber === values[DOC.payer]))) fail(422);
      if (values[DOC.account] && !dataset.counterparties.some(row => row.account === values[DOC.account] &&
          row.unp === values[DOC.unp] && row.bic === values[DOC.bic] && row.name === values[DOC.recipient])) fail(422);
      const code = required.every(field => values[field]) ? STATUS.ready : STATUS.draft;
      const next = { ...document, attributes: attributes(values), status: { id: code, name: statusNames[code] } };
      if (typeof options.body.isFavorite === 'boolean') next.isFavorite = options.body.isFavorite;
      state.bank.documents[document.id] = next;
      return { status: 200, data: next };
    }
    if (method === 'POST' && path === `${documentPath}/sign`) {
      const body = options.body;
      if (body?.signType !== 'OTP_SMS' || body.signerId !== id || !/^[0-9]{6}$/u.test(body.signature)) fail(400);
      return idempotent('sign', options, () => {
        if (document.status.id !== STATUS.ready) fail(409);
        const authorization = state.verification[document.id];
        if (!authorization?.confirmed || authorization.code !== body.signature || authorization.expiresAt <= now()) fail(422);
        const values = { ...fields(document), [DOC.received]: `${dottedDay(dataset.today)} ${new Date(now()).toISOString().slice(11, 19)}` };
        const next = { ...document, attributes: attributes(values), status: { id: STATUS.accepted, name: statusNames[STATUS.accepted] } };
        state.bank.documents[document.id] = next;
        return { status: 200, data: next };
      });
    }
    return fail(404);
  }

  function call(operation, options = {}) {
    const method = operations[operation];
    const template = pathFor[operation];
    const path = template.replace('{id}', id).replace('{accountNumber}', options.account).replace('{documentId}', options.documentId);
    const requestId = randomUUID();
    const event = { operation, method, path: template, requestId, ...(options.idempotencyKey && { idempotencyKey: options.idempotencyKey }) };
    try {
      if (state.fault === operation) { state.fault = null; fail(500); }
      const result = dispatch(method, path, { authorization: `Bearer ${token}`, requestId }, options);
      const data = result.data;
      record(state, now, 'bank.api', {
        ...event, http: result.status,
        ...(Array.isArray(data) ? { count: data.length } : {}),
        ...(['create', 'update', 'sign'].includes(operation) ? { documentId: data.id, statusId: data.status?.id } : {}),
      });
      return data;
    } catch (error) {
      if (!(error instanceof InputError)) throw error;
      record(state, now, 'bank.api', { ...event, http: error.status });
      throw new BankError(operation, error.status);
    }
  }

  return {
    clientId: id,
    knownBalances: [...new Set(balanceRows.map(row => row.accountNumber))],
    profile: () => call('profile'),
    balance: account => call('balance', { account }),
    counterparties: query => call('counterparties', { query }),
    documents(query = {}) {
      const result = [];
      for (let offset = 0; ; offset += 100) {
        const page = call('documents', { query: { ...query, limit: 100, offset } });
        result.push(...page);
        if (page.length < 100) return result;
      }
    },
    create: idempotencyKey => call('create', { idempotencyKey, body: {
      docType: 'PAYDOCBY', serviceType: 'INTERNET_CLIENT', customerCreatorId: id,
    } }),
    update: (documentId, values) => call('update', { documentId, body: { attributes: attributes(values) } }),
    sign: (documentId, key, signature) => call('sign', { documentId, idempotencyKey: key, body: { signerId: id, signType: 'OTP_SMS', signature } }),
  };
}

export function documentRow(document) {
  const row = fields(document);
  return {
    id: document.id, number: row[DOC.number], day: isoDay(row[DOC.day]),
    execution: isoDay(row[DOC.execution]), amount: minor(row[DOC.amount]), currency: currencies[row[DOC.currency]] ?? null,
    purpose: row[DOC.purpose], party: row[DOC.recipient], payer: row[DOC.payer],
    payerMask: mask(row[DOC.payer]), status: document.status,
  };
}
