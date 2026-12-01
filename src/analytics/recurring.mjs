import { compareText, currencyCode, day, daysBetween, key, monthEnd as lastDay, ratio, record, roundRatio, shiftDay, textId } from './shared.mjs';

const label = value => (value ?? '').normalize('NFKC').toLowerCase().replaceAll('ё', 'е').trim().replace(/\s+/gu, ' ');

export function recurrenceKey(operation) {
  const party = label(operation.counterparty);
  const purpose = label(operation.purpose);
  return party || purpose ? key(operation.accountId, operation.currency, operation.direction, party, purpose) : null;
}

export function recurrenceMatch(series, obligation) {
  if (series.accountId !== obligation.accountId || series.currency !== obligation.currency ||
      series.direction !== obligation.direction) return 0;
  const seriesKey = series.groupKey;
  if (seriesKey === recurrenceKey(obligation)) return 2;
  const party = label(series.counterparty);
  const dueParty = label(obligation.counterparty);
  const purpose = label(series.purpose);
  const duePurpose = label(obligation.purpose);
  if ((party && dueParty && party !== dueParty) || (purpose && duePurpose && purpose !== duePurpose)) return 0;
  return ((party && party === dueParty) || (purpose && purpose === duePurpose)) ? 1 : 0;
}

function median(values) {
  const sorted = [...values].sort((a, b) => a - b);
  const upper = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[upper] : roundRatio(BigInt(sorted[upper - 1]) + BigInt(sorted[upper]), 2);
}

const medianDeviation = (values, center) => median(values.map(value => Math.abs(value - center)));
const monthIndex = date => Number(date.slice(0, 4)) * 12 + Number(date.slice(5, 7)) - 1;
const dayOfMonth = date => Number(date.slice(8, 10));

function anchoredMonth(index, anchorDay, monthEnd) {
  if (index >= 10_000 * 12) return null;
  const month = `${String(Math.floor(index / 12)).padStart(4, '0')}-${String(index % 12 + 1).padStart(2, '0')}`;
  const end = lastDay(`${month}-01`);
  return monthEnd ? end : `${month}-${String(Math.min(anchorDay, dayOfMonth(end))).padStart(2, '0')}`;
}

export function nextOccurrence(series, previousDate) {
  if (series.periodicity === 'monthly') return anchoredMonth(monthIndex(day(previousDate)) + 1, series.anchorDay, series.monthEnd);
  if (daysBetween(previousDate, '9999-12-31') < series.periodDays) return null;
  return shiftDay(previousDate, series.periodDays);
}

function classify(dates) {
  const intervals = dates.slice(1).map((date, index) => daysBetween(dates[index], date));
  if (intervals.some(interval => interval <= 0)) return null;
  const center = median(intervals);
  const intervalMad = medianDeviation(intervals, center);
  const monthly = dates.slice(1).every((date, index) => monthIndex(date) - monthIndex(dates[index]) === 1);
  if (monthly && intervals.every(interval => interval >= 25 && interval <= 34)) {
    const monthEnd = dates.every(date => date === lastDay(date));
    const anchorDay = monthEnd ? 31 : median(dates.map(dayOfMonth));
    const deviations = dates.map(date => Math.abs(daysBetween(anchoredMonth(monthIndex(date), anchorDay, monthEnd), date)));
    if (deviations.every(deviation => deviation <= 3)) {
      return { periodicity: 'monthly', periodDays: null, anchorDay, monthEnd, intervalMad, intervalMedian: center };
    }
  }
  if (intervals.every(interval => Math.abs(interval - 7) <= 1)) {
    return { periodicity: 'weekly', periodDays: 7, intervalMad, intervalMedian: center };
  }
  if (intervals.every(interval => Math.abs(interval - 14) <= 2)) {
    return { periodicity: 'biweekly', periodDays: 14, intervalMad, intervalMedian: center };
  }
  if (dates.length >= 4 && center >= 2 && center <= 120 && intervalMad <= 1 &&
      intervals.every(interval => Math.abs(interval - center) <= Math.max(1, Math.floor(center / 12)))) {
    return { periodicity: 'other', periodDays: center, intervalMad, intervalMedian: center };
  }
  return null;
}

function clustersByAmount(rows) {
  const ordered = [...rows].sort((a, b) => a.amount - b.amount || compareText(a.id, b.id));
  const clusters = [];
  for (const row of ordered) {
    const last = clusters.at(-1);
    if (last && row.amount - last[0].amount <= Math.max(1, ratio(last[0].amount, 1, 4))) last.push(row);
    else clusters.push([row]);
  }
  return clusters;
}

function seriesFor(rows, groupKey, asOf) {
  if (rows.length < 2) return null;
  rows.sort((a, b) => compareText(a.executionDate, b.executionDate) || compareText(a.id, b.id));
  const pattern = classify(rows.map(row => row.executionDate));
  if (!pattern) return null;
  const first = rows[0];
  const latest = rows.at(-1).executionDate;
  const amounts = rows.map(row => row.amount);
  const expectedAmount = median(amounts);
  const amountMad = medianDeviation(amounts, expectedAmount);
  let nextDate = nextOccurrence(pattern, latest);
  if (!nextDate) return null;
  const stale = nextDate < asOf && daysBetween(nextDate, asOf) > (pattern.periodDays ?? 31);
  while (!stale && nextDate && nextDate < asOf) nextDate = nextOccurrence(pattern, nextDate);
  if (!nextDate) return null;
  const confidence = stale || rows.length === 2 ? 'weak'
    : rows.length >= 4 && pattern.intervalMad <= 1 && amountMad <= ratio(expectedAmount, 1, 10) ? 'high' : 'medium';
  return {
    id: key('series', groupKey, first.id), groupKey, accountId: first.accountId, currency: first.currency,
    direction: first.direction, counterparty: rows.at(-1).counterparty, purpose: rows.at(-1).purpose,
    amount: expectedAmount, nextDate, ...pattern, amountMad, stale,
    observationCount: rows.length, transactionIds: rows.map(row => row.id), confidence,
    explanation: `${rows.length} executed records match the same payment group and amount band. Median amount ${expectedAmount}, amount MAD ${amountMad}, interval median ${pattern.intervalMedian} days, interval MAD ${pattern.intervalMad} days.${stale ? ' The latest expected occurrence is stale.' : ''}`,
  };
}

export function detectRecurringTransactions(data, options = {}) {
  const { accountId, currency } = record(options, 'INVALID_OPTIONS');
  record(data);
  if (accountId !== undefined) textId(accountId);
  if (currency !== undefined) currencyCode(currency);
  const groups = new Map();
  for (const row of data.transactions) {
    if ((accountId !== undefined && row.accountId !== accountId) || (currency !== undefined && row.currency !== currency)) continue;
    const group = recurrenceKey(row);
    if (group === null) continue;
    if (!groups.has(group)) groups.set(group, []);
    groups.get(group).push(row);
  }
  return [...groups].flatMap(([group, rows]) => clustersByAmount(rows).map(cluster => seriesFor(cluster, group, data.asOf)))
    .filter(Boolean).sort((a, b) => compareText(a.nextDate, b.nextDate) || compareText(a.id, b.id));
}
