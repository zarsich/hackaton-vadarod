const DAY_MS = 86_400_000;
const MAX_MINOR = BigInt(Number.MAX_SAFE_INTEGER);

export class FinancialError extends Error {
  constructor(code, message, details) {
    super(message);
    this.name = 'FinancialError';
    this.code = code;
    if (details !== undefined) this.details = details;
  }
}

export function fail(code, message, details) {
  throw new FinancialError(code, message, details);
}

export function record(value, code = 'INVALID_INPUT') {
  if (!value || typeof value !== 'object' || Array.isArray(value)) fail(code, 'Expected an object.');
  return value;
}

export function day(value) {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/u.test(value) || value.startsWith('0000')) {
    fail('INVALID_DATE', 'Expected a Gregorian date in YYYY-MM-DD format.');
  }
  const timestamp = Date.parse(`${value}T00:00:00.000Z`);
  if (!Number.isFinite(timestamp) || new Date(timestamp).toISOString().slice(0, 10) !== value) {
    fail('INVALID_DATE', 'Invalid Gregorian calendar date.');
  }
  return value;
}

export function shiftDay(value, offset) {
  day(value);
  if (!Number.isSafeInteger(offset)) fail('INVALID_DATE', 'Expected an integer day offset.');
  const result = new Date(Date.parse(value) + offset * DAY_MS);
  if (!Number.isFinite(result.valueOf())) fail('INVALID_DATE', 'Day offset exceeds the calendar range.');
  return day(result.toISOString().slice(0, 10));
}

export function daysBetween(from, to) {
  return (Date.parse(day(to)) - Date.parse(day(from))) / DAY_MS;
}

export function monthEnd(value) {
  const [year, month] = day(value).split('-').map(Number);
  const end = new Date(0);
  end.setUTCFullYear(year, month, 0);
  return end.toISOString().slice(0, 10);
}

export function amount(value, { positive = false, nonNegative = false } = {}) {
  if (!Number.isSafeInteger(value) || (positive && value <= 0) || (nonNegative && value < 0)) {
    fail('INVALID_AMOUNT', 'Expected a safe integer amount in minor units with the required sign.');
  }
  return value === 0 ? 0 : value;
}

function checked(integer) {
  if (integer > MAX_MINOR || integer < -MAX_MINOR) fail('AMOUNT_OVERFLOW', 'Calculation exceeds the safe integer range.');
  return Number(integer);
}

export function add(...integers) {
  return checked(integers.reduce((sum, value) => sum + BigInt(amount(value)), 0n));
}

export function roundRatio(numerator, denominator) {
  const n = typeof numerator === 'bigint' ? numerator : BigInt(amount(numerator));
  const d = typeof denominator === 'bigint' ? denominator : BigInt(amount(denominator));
  if (d <= 0n) fail('INVALID_RATIO', 'Expected a positive denominator.');
  const magnitude = n < 0n ? -n : n;
  const rounded = (2n * magnitude + d) / (2n * d);
  return checked(n < 0n ? -rounded : rounded);
}

export function ratio(value, numerator, denominator) {
  return roundRatio(BigInt(amount(value)) * BigInt(amount(numerator)), denominator);
}

export function textId(value) {
  if (typeof value !== 'string' || !value.trim() || value !== value.trim()) {
    fail('INVALID_ID', 'Expected a nonempty identifier without surrounding whitespace.');
  }
  return value;
}

export function currencyCode(value) {
  if (typeof value !== 'string' || !/^[A-Z]{3}$/u.test(value)) {
    fail('INVALID_CURRENCY', 'Expected an uppercase three-letter currency code.');
  }
  return value;
}

export const key = (...parts) => JSON.stringify(parts);
export const compareText = (a, b) => (a < b ? -1 : a > b ? 1 : 0);

export function scope(data, { accountId, currency } = {}) {
  if (currency !== undefined) currencyCode(currency);
  if (accountId !== undefined) {
    const selectedId = textId(accountId);
    const account = data.accounts.find(item => item.id === selectedId);
    if (!account) fail('UNKNOWN_ACCOUNT', 'Account is absent from the financial snapshot.');
    if (currency !== undefined && currency !== account.currency) {
      fail('CURRENCY_MISMATCH', 'The selected account has a different currency.');
    }
    return { accountIds: [account.id], currency: account.currency, accounts: [account] };
  }
  const currencies = new Set(data.accounts.map(account => account.currency));
  if (currency === undefined && currencies.size > 1) {
    fail('CURRENCY_REQUIRED', 'Select a currency or account for a multi-currency snapshot.');
  }
  const selected = currency ?? currencies.values().next().value;
  const accounts = data.accounts.filter(account => account.currency === selected);
  if (!accounts.length) fail('MISSING_BALANCE', 'No accounts with the requested currency are available.');
  return { accountIds: accounts.map(account => account.id), currency: selected, accounts };
}
