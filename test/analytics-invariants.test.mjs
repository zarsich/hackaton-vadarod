import assert from 'node:assert/strict';
import test from 'node:test';
import { applyForecastChanges } from '../src/analytics/adjustments.mjs';
import { add, day, monthEnd, ratio, shiftDay } from '../src/analytics/shared.mjs';

test('calendar validation and money rounding are deterministic at boundaries', () => {
  assert.equal(shiftDay('2024-02-28', 1), '2024-02-29');
  assert.equal(shiftDay('2024-02-29', 1), '2024-03-01');
  assert.equal(monthEnd('2025-02-01'), '2025-02-28');
  assert.throws(() => day('2025-02-29'), { code: 'INVALID_DATE' });
  assert.throws(() => day('2024-03-01T00:00:00Z'), { code: 'INVALID_DATE' });
  assert.equal(ratio(5, 1, 2), 3);
  assert.equal(ratio(-5, 1, 2), -3);
  assert.equal(add(Number.MAX_SAFE_INTEGER, 10, -10), Number.MAX_SAFE_INTEGER);
  assert.throws(() => add(Number.MAX_SAFE_INTEGER, 1), { code: 'AMOUNT_OVERFLOW' });
});

test('what-if changes replace an operation and keep its evidence through a move outside the horizon', () => {
  const scope = {
    startDate: '2024-06-01', endDate: '2024-06-10', accountIds: ['checking'], currency: 'BYN',
  };
  const payment = Object.freeze({
    id: 'rent', kind: 'known', date: '2024-06-02', direction: 'out',
    accountId: 'checking', currency: 'BYN', amount: 800, sourceIds: ['bank-rent'],
  });
  const original = Object.freeze([payment]);
  const moved = applyForecastChanges(original, [
    { type: 'move', id: 'rent', date: '2024-06-12' },
    { type: 'resize', id: 'rent', amount: 500 },
  ], scope);
  assert.deepEqual(moved.operations, []);
  assert.deepEqual(moved.calculations[1].after, { date: '2024-06-12', amount: 500 });
  const revised = applyForecastChanges(original, [
    { type: 'move', id: 'rent', date: '2024-06-03' },
  ], scope);
  assert.equal(revised.operations.length, 1);
  assert.equal(revised.operations[0].originalKind, 'known');
  assert.deepEqual(revised.operations[0].sourceIds, ['bank-rent']);
  assert.equal(payment.date, '2024-06-02');
});
