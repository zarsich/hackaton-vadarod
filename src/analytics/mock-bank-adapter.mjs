import { DOC, STATUS, documentRow, fields, minor } from '../mock-bank.mjs';
import { normalizeFinancialData } from './normalize.mjs';
import { FinancialError, fail } from './shared.mjs';

// The caller supplies responses from the same authorized client and one balance snapshot.
export function normalizeMockBankSnapshot({
  asOf, profile, balances = [], documents = [], obligations = [], historyFrom, historyTo,
  outgoingComplete = false, obligationsComplete = false,
} = {}) {
  if (!Number.isSafeInteger(profile?.id) || !Array.isArray(profile.accounts) ||
      !Array.isArray(balances) || !Array.isArray(documents)) {
    fail('INVALID_INPUT', 'Expected a scoped bank profile, balance responses and document responses.');
  }
  const clientId = String(profile.id);
  const owned = new Set(profile.accounts);
  const accounts = [];
  const transactions = [];
  const warnings = [];
  const missingData = [];
  let validOutgoing = true;

  for (const balance of balances) {
    if (balance?.clientId !== profile.id || !owned.has(balance.accountNumber)) {
      warnings.push({ code: 'UNSCOPED_BALANCE', message: 'A balance outside the supplied profile was omitted.' });
      continue;
    }
    accounts.push({
      id: balance.accountNumber, clientId, currency: balance.currency?.alphaCode,
      balance: minor(balance.balance),
      ...(balance.availableBalance !== undefined && { availableBalance: minor(balance.availableBalance) }),
      source: 'mock-bank:GET account balance',
    });
  }
  if ([...owned].some(id => !accounts.some(account => account.id === id && account.balance !== null &&
      /^[A-Z]{3}$/u.test(account.currency ?? '')))) {
    missingData.push('profileAccountBalances');
    warnings.push({ code: 'INCOMPLETE_ACCOUNT_SNAPSHOT', message: 'An account in the profile has no usable balance response.' });
  }

  for (const document of documents) {
    if (document?.docType !== 'PAYDOCBY' || document.status?.id !== STATUS.executed) continue;
    // The creator is an operator of the document. Client scope comes from the
    // document endpoint, any explicit client ID, and the payer's profile membership.
    if (document.clientId != null && document.clientId !== profile.id) {
      warnings.push({ code: 'UNSCOPED_DOCUMENT', message: 'A document outside the supplied profile was omitted.' });
      continue;
    }
    if (!Array.isArray(document.attributes) || document.attributes.some(attribute => !attribute ||
        typeof attribute.enumName !== 'string')) {
      validOutgoing = false;
      warnings.push({ code: 'INVALID_BANK_DOCUMENT', message: 'An executed document did not have usable attributes.' });
      continue;
    }
    const row = documentRow(document);
    if (!owned.has(row.payer)) {
      validOutgoing = false;
      warnings.push({ code: 'UNKNOWN_PAYER', message: 'An executed document has no verified payer account in the profile.' });
      continue;
    }
    if (owned.has(fields(document)[DOC.account])) {
      validOutgoing = false;
      warnings.push({ code: 'OWN_ACCOUNT_TRANSFER', message: 'An internal transfer was omitted from operating expense history.' });
      continue;
    }
    transactions.push({
      id: typeof row.id === 'number' && Number.isSafeInteger(row.id) ? String(row.id) : row.id,
      clientId, accountId: row.payer, currency: row.currency, direction: 'out', amount: row.amount,
      date: row.day, executionDate: row.execution, status: STATUS.executed,
      counterparty: row.party, purpose: row.purpose,
    });
  }

  const normalized = normalizeFinancialData({
    asOf, clientId, accounts, transactions, obligations, warnings, missingData,
    coverage: {
      historyFrom, historyTo, expensesComplete: outgoingComplete && validOutgoing,
      incomeComplete: false, obligationsComplete,
    },
  });
  if (missingData.includes('profileAccountBalances') && normalized.accounts.length === 0) {
    throw new FinancialError('MISSING_BALANCE', 'The bank supplied no usable profile balance.');
  }
  return normalized;
}
