import test from 'node:test';
import assert from 'node:assert/strict';
import { analyzeFinancialTurn } from '../src/chat-finance.mjs';
import { compareAccounts } from '../src/account-comparison.mjs';
import { normalizeFinancialData } from '../src/analytics/normalize.mjs';

const root = '/api/v1/clients/1';
const scenario = {
  intent: 'purchase', amountMinor: 1200000, currency: 'BYN', date: '2026-12-03',
  endDate: '2026-12-31', accountStrategy: 'all', query: 'compare',
};
const row = (id, currency = 'BYN', balance = '15000.00', availableBalance = balance) => ({
  clientId: 1, accountNumber: id, currency: { alphaCode: currency },
  balance, bookBalance: '16000.00', availableBalance,
});
const responses = (accounts, documents = { documents: [], total: 0 }) => {
  const paths = [];
  return {
    paths,
    get(path) {
      paths.push(path);
      if (path === root) return { id: 1, accounts: Object.keys(accounts) };
      const requested = path.match(/^\/api\/v1\/accounts\/([^/]+)\/balance$/u)?.[1];
      const result = requested ? accounts[requested] : documents;
      if (result instanceof Error) throw result;
      return result;
    },
  };
};
const unavailable = () => Object.assign(new Error('Unavailable'), { status: 503 });

test('Read-only bank adapter retains successful data after partial account and history failures', () => {
  const { get, paths } = responses({ first: row('first'), second: unavailable() }, unavailable());
  const result = analyzeFinancialTurn(get, root, scenario);
  const known = result.accountComparisons.find(comparison => comparison.accountId === 'first');
  assert.equal(known.balance, 1600000);
  assert.equal(known.forecastOpeningBalance, 1500000);
  assert.equal(known.availableBalance, 1500000);
  assert.ok(result.missingData.includes('bankDocumentHistory'));
  assert.ok(result.warnings.some(warning => warning.code === 'PARTIAL_BANK_HISTORY'));
  assert.equal(paths.length, 4);
});

test('Comparison does not aggregate smaller balances or use an account in another currency', () => {
  const { get } = responses({
    first: row('first', 'BYN', '7000.00'), second: row('second', 'BYN', '7000.00'),
    other: row('other', 'USD', '50000.00'),
  });
  const result = analyzeFinancialTurn(get, root, scenario);
  assert.deepEqual(result.accountComparisons.map(comparison => comparison.accountId).sort(), ['first', 'second']);
  assert.equal(result.recommendedAccount, null);
});

test('Missing available balance, foreign rows and absent currency matches never establish affordability', () => {
  const { get } = responses({
    first: { ...row('first'), availableBalance: undefined },
    foreign: { ...row('foreign'), clientId: 2 },
  });
  const result = analyzeFinancialTurn(get, root, scenario);
  assert.equal(result.recommendedAccount, null);
  assert.equal(result.accountComparisons.find(comparison => comparison.accountId === 'first').availableBalance, null);
  const other = analyzeFinancialTurn(get, root, { ...scenario, currency: 'EUR' });
  assert.equal(other.recommendedAccount, null);
  assert.ok(other.accountComparisons.every(comparison => comparison.currency !== 'BYN'));
});

test('Ranking accounts uses projected reserves and preserves a known obligation exactly once', () => {
  const data = normalizeFinancialData({
    clientId: 'company', asOf: '2026-12-01',
    accounts: [
      { id: 'large', clientId: 'company', currency: 'BYN', balance: 2000000, availableBalance: 2000000 },
      { id: 'stable', clientId: 'company', currency: 'BYN', balance: 1600000, availableBalance: 1600000 },
    ],
    obligations: [{
      id: 'future', clientId: 'company', accountId: 'large', currency: 'BYN', direction: 'out',
      amount: 900000, date: '2026-12-08', status: 'scheduled',
    }],
  });
  const result = compareAccounts({ ...scenario, data, strategy: 'highest', query: 'maximum' });
  assert.equal(result.recommendedAccount, 'stable');
  const large = result.accountComparisons.find(account => account.accountId === 'large');
  assert.equal(large.afterPurchase, 800000);
  assert.equal(large.finalBalance, -100000);
  assert.equal(large.deficitAmount, 100000);
  assert.equal(large.deficitDate, '2026-12-08');
  assert.equal(result.accountComparisons.find(account => account.accountId === 'stable').maximumSpend, 400000);
});

test('Moving a purchase across a known expense changes the purchase-day balance, not the monthly total',()=>{
  const account={id:'account',clientId:'company',currency:'BYN',balance:2000000,availableBalance:2000000};
  const data=normalizeFinancialData({clientId:'company',asOf:'2026-12-01',accounts:[account],
    obligations:[{id:'dated-expense',clientId:'company',accountId:account.id,currency:'BYN',
      direction:'out',amount:300000,date:'2026-12-05',status:'scheduled'}]});
  const first=compareAccounts({...scenario,data}).accountComparisons[0];
  const moved=compareAccounts({...scenario,data,date:'2026-12-10'}).accountComparisons[0];
  assert.equal(first.afterPurchase,800000);
  assert.equal(moved.afterPurchase,500000);
  assert.equal(first.finalBalance,500000);
  assert.equal(moved.finalBalance,first.finalBalance);
  assert.equal(moved.baselineCashflows,1);
  assert.equal(moved.daily.find(point=>point.date==='2026-12-05').balance,1700000);
});
