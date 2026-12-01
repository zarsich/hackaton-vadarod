import { deepEqual, match } from 'node:assert/strict';
import test from 'node:test';
import { parseDateRange } from '../src/chat-dates.mjs';

const asOf = '2026-12-01';
const cases = [
  ['11.11.2026', '2026-11-11', '2026-11-11'],
  ['от 2026-11-12', '2026-11-12', '2026-11-12'],
  ['за 12/11', '2026-11-12', '2026-11-12'],
  ['с 11.11 по 15.11', '2026-11-11', '2026-11-15'],
  ['с 11.11 по 2026-11-15', '2026-11-11', '2026-11-15'],
  ['за 12 ноября 2025', '2025-11-12', '2025-11-12'],
  ['с 5 по 15 декабря', '2026-12-05', '2026-12-15'],
  ['с 28 ноября по 3 декабря', '2026-11-28', '2026-12-03'],
  ['за прошлый месяц', '2026-11-01', '2026-11-30'],
  ['за следующий месяц', '2027-01-01', '2027-01-31'],
  ['за прошлую неделю', '2026-11-23', '2026-11-29'],
  ['за последние 7 дней', '2026-11-25', '2026-12-01'],
  ['вчера и позавчера', '2026-11-29', '2026-11-30'],
  ['до конца декабря', undefined, '2026-12-31'],
  ['с 2026-11-15', '2026-11-15', undefined],
  ['Платёж за ноябрь', '2026-11-01', '2026-11-30'],
  ['переведи 5.12 BYN', undefined, undefined],
];

for (const [input, dateFrom, dateTo] of cases) {
  test(`calendar query: ${input}`, () => deepEqual(parseDateRange(input, asOf),
    { ...(dateFrom && { dateFrom }), ...(dateTo && { dateTo }) }));
}

test('calendar rejects impossible and reversed dates', () => {
  for (const input of ['31.02.2026', '2026-02-29', '31 ноября', 'за 39/11']) {
    match(parseDateRange(input, asOf).error, /нет в календаре/u);
  }
  match(parseDateRange('с 21 по 1 ноября', asOf).error, /позже/u);
});
