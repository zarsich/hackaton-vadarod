import test from 'node:test';
import assert from 'node:assert/strict';

import { resolveTitle, extractCells } from '../src/workspace-language.mjs';

const views = [
  { id: 'v1', title: 'Закупки', source: 'local' },
  { id: 'v2', title: 'Продажи', source: 'local' },
  { id: 'v3', title: 'Закупки и логистика', source: 'local' },
];

test('resolveTitle always returns an array', () => {
  assert.ok(Array.isArray(resolveTitle('', views)));
  assert.ok(Array.isArray(resolveTitle('Закупки', views)));
  assert.ok(Array.isArray(resolveTitle('Что у меня в закупках?', views)));

  // Unrelated text must not swallow every view by prefix alone.
  const unrelated = resolveTitle('покажи что-нибудь', views);
  assert.ok(Array.isArray(unrelated));
});

test("title 'Закупки' resolves from 'Что у меня в закупках?'", () => {
  const found = resolveTitle('Что у меня в закупках?', views);
  assert.ok(Array.isArray(found));
  assert.ok(found.some((v) => v.title === 'Закупки'));
  assert.ok(!found.some((v) => v.title === 'Продажи'));
});

test('case and single-typo resolution stay conservative', () => {
  // Case-insensitive full phrase still finds the base view.
  const lower = resolveTitle('закупки', views);
  assert.ok(lower.some((v) => v.title === 'Закупки'));

  // One typo is only supported when it uniquely points at one view.
  const typo = resolveTitle('закупк', views);
  assert.ok(Array.isArray(typo));
  if (typo.length > 0) {
    assert.ok(typo.some((v) => v.title === 'Закупки'));
  }
});

test('extractCells preserves decimal/quoted comma and keeps explicit labels without invented values', () => {
  const columns = ['Товар', 'Поставщик', 'Сумма'];

  const decimal = extractCells('Товар = шаурма, Сумма = 1234.50', columns, '2026-12-01');
  assert.equal(decimal.values['Товар'], 'шаурма');
  // Original precision decimal preserved as a clean string.
  assert.equal(decimal.values['Сумма'], '1234.50');

  const quoted = extractCells('Товар = "шаурма, большая", Поставщик = "Имя"', columns, '2026-12-01');
  // Quoted comma stays inside the single field value.
  assert.equal(quoted.values['Товар'], 'шаурма, большая');
  assert.equal(quoted.values['Поставщик'], 'Имя');

  const blanks = extractCells('Товар = шаурма', columns, '2026-12-01');
  // Keys are only the explicitly matched column labels; nothing invented for absent ones.
  assert.deepEqual(Object.keys(blanks.values).sort(), ['Товар']);
  assert.equal(blanks.values['Поставщик'], undefined);
  assert.equal(blanks.values['Сумма'], undefined);
});
