import test from 'node:test';
import assert from 'node:assert/strict';

import { financialNarrative, formatDisplayDate } from '../src/finance-response.mjs';

const format = (minor) => `${Math.round(minor / 100)} BYN`;

const account = (id, over = {}) => ({
  accountId: id,
  availableBalance: 500000,
  afterPurchase: 300000,
  minimumBalance: 100000,
  finalBalance: 300000,
  deficitDate: null,
  hasGap: false,
  adequacy: 'sufficient',
  maximumSpend: 400000,
  ...over,
});

// Fixed-time synthetic scenario: purchase fits with a reserve to spare.
const sufficientScenario = {
  requestedAmount: 200000,
  currency: 'BYN',
  requestedDate: '2026-12-10',
  endDate: '2026-12-31',
};

const sufficientResult = {
  ...sufficientScenario,
  recommendedAccount: 'acc-primary-12345678',
  accountComparisons: [
    account('acc-primary-12345678'),
    account('acc-alternative-87654321', {
      availableBalance: 280000,
      afterPurchase: 80000,
      minimumBalance: 70000,
      finalBalance: 80000,
      maximumSpend: 180000,
    }),
  ],
  missingData: [],
  unavailableAccounts: [],
};

test('returns grounded purchase answer and separates why from the report', () => {
  const out = financialNarrative(sufficientScenario, sufficientResult, format);
  assert.ok(out && typeof out === 'object', 'returns a narrative object');
  assert.equal(typeof out.content, 'string');
  assert.equal(typeof out.why, 'string');
  assert.equal(typeof out.caveat, 'string');
  assert.ok(out.content.trim().length > 0);
  assert.ok(out.why.trim().length > 0);
  // Verified available amount is grounded, so it must surface somewhere in the answer.
  assert.ok(`${out.content} ${out.why}`.includes(format(500000)));
});

test('prioritizes a cash gap and compares alternative only when meaningful', () => {
  const gapResult = {
    ...sufficientResult,
    recommendedAccount: 'acc-alternative-87654321',
    accountComparisons: [
      account('acc-primary-12345678', {
        afterPurchase: -50000,
        finalBalance: -50000,
        hasGap: true,
        adequacy: 'cash-gap',
      }),
      account('acc-alternative-87654321', {
        availableBalance: 900000,
        afterPurchase: 700000,
        finalBalance: 700000,
        adequacy: 'sufficient',
      }),
    ],
  };
  const out = financialNarrative(sufficientScenario, gapResult, format);
  const text = `${out.content} ${out.why}`;
  assert.ok(/\d/.test(text), 'narrative reports numeric grounding');
  // The alternative has a verified available amount distinct from the primary.
  assert.ok(text.includes(format(900000)), 'alternative available amount is grounded');
  const sufficientOut = financialNarrative(sufficientScenario, sufficientResult, format);
  assert.notEqual(
    `${sufficientOut.content} ${sufficientOut.why}`,
    text,
    'gap outcome reads differently from the sufficient outcome',
  );
});

test('handles missing data and no recommendation without inventing a purchase answer', () => {
  const noRecResult = {
    recommendedAccount: null,
    accountComparisons: [],
    missingData: ['requestedAmount', 'currency'],
    unavailableAccounts: [],
  };
  const out = financialNarrative(
    { ...sufficientScenario, requestedAmount: null, currency: null },
    noRecResult,
    format,
  );
  assert.equal(typeof out.content, 'string');
  assert.ok(out.content.trim().length > 0);
  assert.ok(!/acc-[a-z0-9-]+\d{4}/i.test(out.content), 'no raw account IDs leak');
});

test('masks account identifiers and keeps only the last four digits', () => {
  const out = financialNarrative(sufficientScenario, sufficientResult, format);
  const text = `${out.content} ${out.why} ${out.caveat}`;
  assert.ok(!text.includes('acc-primary-12345678'), 'full account id must not appear');
  assert.ok(!text.includes('12345678'), 'full number must not appear');
  assert.ok(text.includes('5678'), 'masked last four digits are present');
  assert.ok(text.includes('4321'), 'masked alternative last four digits are present');
});

test('formats ISO dates into Russian day-month text with optional year', () => {
  const iso = '2026-12-05';
  const short = formatDisplayDate(iso);
  assert.ok(/5/.test(short));
  assert.ok(/декабр/i.test(short), 'month name is rendered');
  assert.ok(!/2026/.test(short), 'year omitted by default');
  const withYear = formatDisplayDate(iso, { year: true });
  assert.ok(/2026/.test(withYear), 'year included when requested');
});
