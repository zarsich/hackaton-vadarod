import test from 'node:test';
import assert from 'node:assert/strict';
import { parseScenarioLanguage } from '../src/scenario-language.mjs';

const asOf = '2026-12-01';
const parse = (text, previous) => parseScenarioLanguage(text, { asOf, previous });

test('Conversational amounts are interpreted in exact minor units', () => {
  for (const [phrase, expected] of [
    ['12к', 1200000], ['12 тысяч', 1200000], ['12 тыс.', 1200000],
    ['за 12000', 1200000], ['12 000', 1200000], ['3,5к', 350000],
    ['полторы тысячи', 150000], ['125,09 рублей', 12509],
  ]) {
    assert.equal(parse(phrase).amountMinor, expected, phrase);
  }
  const previous = { amountMinor: 750001 };
  assert.equal(parse('А если в два раза больше?', previous).amountMinor, 1500002);
  assert.equal(parse('На тысячу меньше', previous).amountMinor, 650001);
  assert.equal(parse('В два раза меньше', previous).amountMinor, null);
  assert.equal(parse('12к или 15к').amountMinor, null);
  assert.equal(parse('За -12 рублей').amountMinor, null);
  assert.equal(parse('За 1,005 рублей').amountMinor, null);
});

test('BYN aliases and explicit currencies do not rely on exchange rates', () => {
  for (const word of ['BYN', 'белорусские рубли', 'бунов', 'буны', 'рублей']) {
    assert.equal(parse('За 12к ' + word).currency, 'BYN', word);
  }
  assert.equal(parse('3500 рублей', { currency: 'RUB' }).currency, 'RUB');
  assert.equal(parse('500 USD или 450 EUR').currency, null);
});

test('Calendar slots use the supplied analysis date and guard ambiguous periods', () => {
  for (const [phrase, expected] of [
    ['сегодня', '2026-12-01'], ['завтра', '2026-12-02'], ['послезавтра', '2026-12-03'],
    ['через три дня', '2026-12-04'], ['через неделю', '2026-12-08'],
    ['в пятницу', '2026-12-04'], ['первого числа', '2026-12-01'],
    ['2027-01-03', '2027-01-03'], ['в следующем месяце', null],
  ]) assert.equal(parse(phrase).date, expected, phrase);
  assert.equal(parse('до конца месяца').endDate, '2026-12-31');
  assert.equal(parse('горизонт на неделю').endDate, '2026-12-08');
  assert.equal(parse('А если перенесу покупку на неделю?', { date: '2026-12-03' }).date, '2026-12-10');
  assert.equal(parse('через 3 дня').amountMinor, undefined);
  assert.equal(parseScenarioLanguage('первого числа', { asOf: '2027-02-28' }).date, '2027-03-01');
});

test('Account replies carry strategy or validated selector while leaving amount absent', () => {
  for (const [phrase, strategy] of [
    ['Любой', 'any'], ['Не важно с какого счета', 'any'], ['С того, где больше денег', 'highest'],
    ['С самого выгодного', 'recommend'], ['Сравни все счета', 'all'],
  ]) assert.equal(parse(phrase).accountStrategy, strategy, phrase);
  assert.equal(parse('С первого').accountOrdinal, 1);
  assert.equal(parse('Со второго').accountOrdinal, 2);
  assert.equal(parse('Со счёта 0010').accountHint, '0010');
  assert.equal(parse('Со счёта 0010').amountMinor, undefined);
  assert.equal(parse('А если 5000?', { amountMinor: 10000 }).amountMinor, 500000);
});
