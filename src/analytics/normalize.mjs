import { amount, compareText, currencyCode, day, fail, FinancialError, key, record, textId } from './shared.mjs';

const EXECUTED = new Set(['executed', 17041]);
const UNEXECUTED = new Set(['draft', 'ready', 'accepted', 'scheduled', 17000, 17010, 17015, 17020]);

function list(value) {
  if (!Array.isArray(value)) fail('INVALID_INPUT', 'Expected an array of financial records.');
  return value;
}

function optionalText(value) {
  return typeof value === 'string' && value.trim() ? value.trim() : undefined;
}

function normalizeAccount(raw, clientId, warn) {
  const { id, currency, balance, availableBalance, source } = record(raw);
  if (raw.clientId !== clientId) fail('FOREIGN_ACCOUNT', 'Account ownership does not match the snapshot client.');
  textId(id);
  currencyCode(currency);
  const confirmed = (value, field) => {
    if (value == null) return null;
    if (Number.isSafeInteger(value)) return amount(value);
    warn('INVALID_AMOUNT', `Account ${field} is not valid in minor units.`, id);
    return null;
  };
  return {
    id, clientId, currency,
    balance: confirmed(balance, 'balance'),
    ...(availableBalance !== undefined && { availableBalance: confirmed(availableBalance, 'available balance') }),
    ...(optionalText(source) && { source: optionalText(source) }),
  };
}

function normalizeMovement(raw, clientId, accounts, asOf, historical) {
  const { id, accountId, currency, direction, date, executionDate, counterparty, purpose, category, sourceId } = record(raw);
  if (raw.clientId !== clientId) fail('FOREIGN_OPERATION', 'Operation ownership does not match the snapshot client.');
  const unassigned=!historical&&accountId===null;
  const account=unassigned?null:accounts.get(textId(accountId));
  if(!unassigned&&!account)fail('UNKNOWN_ACCOUNT','Operation has no verified account in the snapshot.');
  const currencyValue=currencyCode(currency);
  if(account&&currencyValue!==account.currency)fail('CURRENCY_MISMATCH','Operation currency differs from account currency.');
  if (direction !== 'in' && direction !== 'out') fail('INVALID_DIRECTION', 'Expected in or out.');
  day(date);
  if (historical && (day(executionDate) < date || executionDate > asOf)) {
    fail('INVALID_EXECUTION_DATE', 'Historical execution must be on or after document date and on or before analysis date.');
  }
  if (!historical && date < asOf) fail('PAST_OBLIGATION', 'A future obligation cannot have a date before analysis.');
  return {
    id: textId(id), ...(sourceId !== undefined && { sourceId: textId(sourceId) }),
    clientId, accountId:unassigned?null:accountId, currency, direction, amount: amount(raw.amount, { positive: true }), date,
    ...(historical && { executionDate }), status: historical ? 'executed' : 'scheduled',
    ...(optionalText(counterparty) && { counterparty: optionalText(counterparty) }),
    ...(optionalText(purpose) && { purpose: optionalText(purpose) }),
    ...(optionalText(category) && { category: optionalText(category) }),
  };
}

const identities = row => [key('id', row.id), key('source', row.accountId, row.sourceId ?? row.id)];
const signature = ({ id, sourceId, ...row }) => JSON.stringify(row);

function deduplicate(rows, onConflict, acceptedIdentities) {
  const byIdentity = new Map();
  const groups = new Set();
  for (const row of rows) {
    const keys = identities(row);
    const matches = [...new Set(keys.map(id => byIdentity.get(id)).filter(Boolean))];
    const group = matches[0] ?? { rows: [], keys: new Set() };
    groups.add(group);
    for (const other of matches.slice(1)) {
      for (const entry of other.rows) group.rows.push(entry);
      for (const identity of other.keys) {
        group.keys.add(identity);
        byIdentity.set(identity, group);
      }
      groups.delete(other);
    }
    group.rows.push(row);
    for (const identity of keys) {
      group.keys.add(identity);
      byIdentity.set(identity, group);
    }
  }
  const clean = [];
  for (const group of groups) {
    const sources = [...new Set(group.rows.map(row => row.sourceId).filter(Boolean))];
    group.rows.sort((a, b) => compareText(a.id, b.id));
    const first = group.rows[0];
    if (new Set(group.rows.map(signature)).size > 1 || sources.length > 1) {
      onConflict(group.rows);
      continue;
    }
    if (acceptedIdentities) for (const identity of group.keys) acceptedIdentities.add(identity);
    clean.push(sources.length && !first.sourceId ? { ...first, sourceId: sources[0] } : first);
  }
  return clean;
}

export function normalizeFinancialData(input) {
  const { asOf, clientId } = record(input);
  day(asOf);
  textId(clientId);
  const warnings = list(input.warnings ?? []).map(warning => {
    const { code, message, id } = record(warning);
    return { code: textId(code), message: textId(message), ...(id !== undefined && { id: textId(id) }) };
  });
  const missing = new Set(list(input.missingData ?? []).map(textId));
  const warn = (code, message, id) => warnings.push({ code, message, ...(optionalText(id) && { id: optionalText(id) }) });
  const rawCoverage = record(input.coverage ?? {});
  const coverage = {
    expensesComplete: rawCoverage.expensesComplete === true && Array.isArray(input.transactions),
    incomeComplete: rawCoverage.incomeComplete === true && Array.isArray(input.transactions),
    obligationsComplete: rawCoverage.obligationsComplete === true && Array.isArray(input.obligations),
  };
  for (const name of Object.keys(coverage)) {
    if (rawCoverage[name] !== undefined && typeof rawCoverage[name] !== 'boolean') {
      fail('INVALID_COVERAGE', 'Completeness fields must be boolean.', { field: name });
    }
  }
  if (rawCoverage.historyFrom !== undefined) coverage.historyFrom = day(rawCoverage.historyFrom);
  if (rawCoverage.historyTo !== undefined) coverage.historyTo = day(rawCoverage.historyTo);
  if ((coverage.historyTo && coverage.historyTo > asOf) ||
      (coverage.historyFrom && coverage.historyFrom > (coverage.historyTo ?? asOf))) {
    fail('INVALID_COVERAGE', 'History coverage is reversed or extends beyond the analysis date.');
  }
  if (!coverage.historyFrom || !coverage.historyTo) {
    coverage.expensesComplete = false;
    coverage.incomeComplete = false;
    missing.add('historyCoverage');
  }

  const accountGroups = new Map();
  const invalidAccounts = new Set();
  for (const raw of list(input.accounts ?? [])) {
    try {
      const account = normalizeAccount(raw, clientId, warn);
      if (!accountGroups.has(account.id)) accountGroups.set(account.id, []);
      accountGroups.get(account.id).push(account);
    } catch (error) {
      if (!(error instanceof FinancialError)) throw error;
      warn(error.code, error.message, raw?.id);
      if (raw?.clientId === clientId) invalidAccounts.add(raw.id);
    }
  }
  const accounts = new Map();
  for (const [id, entries] of accountGroups) {
    const [first] = entries;
    if (new Set(entries.map(account => account.currency)).size > 1) {
      warn('CONFLICTING_ACCOUNT_CURRENCY', 'Account currency is inconsistent. The account was omitted.', id);
      missing.add('accountBalances');
      continue;
    }
    const balance = new Set(entries.map(account => account.balance)).size > 1 || invalidAccounts.has(id) ? null : first.balance;
    const availability = [...new Set(entries.map(account => account.availableBalance).filter(value => value !== undefined))];
    const source = entries.map(account => account.source).filter(Boolean).sort(compareText)[0];
    if (balance === null) warn('UNCONFIRMED_BALANCE', 'Account has no unambiguous confirmed balance.', id);
    if (availability.length > 1) warn('CONFLICTING_AVAILABLE_BALANCE', 'Account available balance is inconsistent.', id);
    accounts.set(id, {
      id, clientId, currency: first.currency, balance,
      ...(availability.length && { availableBalance: availability.length === 1 ? availability[0] : null }),
      ...(source && { source }),
    });
  }
  if (invalidAccounts.size || !accounts.size || [...accounts.values()].some(account => account.balance === null)) {
    missing.add('accountBalances');
  }

  function invalidateHistory(raw) {
    if (raw?.direction !== 'in') coverage.expensesComplete = false;
    if (raw?.direction !== 'out') coverage.incomeComplete = false;
  }

  function movements(rawRows, historical, acceptedIdentities) {
    const candidates = [];
    for (const raw of list(rawRows ?? [])) {
      const status = raw?.status;
      if (historical && UNEXECUTED.has(status)) continue;
      try {
        if (historical ? !EXECUTED.has(status) : status !== 'scheduled') {
          fail('UNCONFIRMED_OPERATION', 'Operation status does not establish execution or scheduling.');
        }
        candidates.push(normalizeMovement(raw, clientId, accounts, asOf, historical));
      } catch (error) {
        if (!(error instanceof FinancialError)) throw error;
        if (error.code !== 'FOREIGN_OPERATION') {
          if (historical) invalidateHistory(raw);
          else coverage.obligationsComplete = false;
        }
        warn(error.code, error.message, raw?.id);
      }
    }
    return deduplicate(candidates, conflicting => {
      warn('CONFLICTING_OPERATION', 'Conflicting records with a common identity were omitted.', conflicting[0].id);
      if (historical) conflicting.forEach(invalidateHistory);
      else coverage.obligationsComplete = false;
    }, acceptedIdentities);
  }

  const executed = new Set();
  const transactions = movements(input.transactions, true, executed)
    .sort((a, b) => compareText(a.executionDate, b.executionDate) || compareText(a.id, b.id));
  const obligations = movements(input.obligations, false)
    .filter(row => {
      if (!identities(row).some(id => executed.has(id))) return true;
      warn('OBLIGATION_ALREADY_EXECUTED', 'An executed operation was excluded from future obligations.', row.id);
      return false;
    }).sort((a, b) => compareText(a.date, b.date) || compareText(a.id, b.id));

  if (!coverage.expensesComplete) missing.add('completeExpenseHistory');
  if (!coverage.incomeComplete) missing.add('completeIncomeHistory');
  if (!coverage.obligationsComplete) missing.add('completeFutureObligations');
  return {
    asOf, clientId, accounts: [...accounts.values()].sort((a, b) => compareText(a.id, b.id)),
    transactions, obligations, coverage, missingData: [...missing].sort(compareText),
    warnings: [...new Map(warnings.map(warning => [JSON.stringify(warning), warning])).values()]
      .sort((a, b) => compareText(a.code, b.code) || compareText(a.id ?? '', b.id ?? '') || compareText(a.message, b.message)),
  };
}
