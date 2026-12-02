import { day, monthEnd, shiftDay } from './analytics/shared.mjs';

const months = [
  'январ(?:ь|я|е|ю|ем)', 'феврал(?:ь|я|е|ю|ем)', 'март(?:а|е|у|ом)?',
  'апрел(?:ь|я|е|ю|ем)', 'ма(?:й|я|е|ю|ем)', 'июн(?:ь|я|е|ю|ем)',
  'июл(?:ь|я|е|ю|ем)', 'август(?:а|е|у|ом)?', 'сентябр(?:ь|я|е|ю|ем)',
  'октябр(?:ь|я|е|ю|ем)', 'ноябр(?:ь|я|е|ю|ем)', 'декабр(?:ь|я|е|ю|ем)',
];
const monthPatterns = months.map(pattern => new RegExp(`^${pattern}$`, 'u'));
const monthWord = months.join('|');
const relativeDays = { позавчера: -2, вчера: -1, сегодня: 0, завтра: 1, послезавтра: 2 };
const invalidDate = () => ({ error: 'Такой даты нет в календаре. Проверьте день, месяц и год.' });
const pad = value => String(value).padStart(2, '0');
const format = (year, month, date = 1) => day(`${year}-${pad(month)}-${pad(date)}`);

function monthOffset(anchor, offset) {
  const [year, month] = anchor.split('-').map(Number);
  const ordinal = year * 12 + month - 1 + offset;
  return format(Math.floor(ordinal / 12), ordinal % 12 + 1);
}

function range(from, to) {
  if (from && to && from > to) return { error: 'Начало периода позже его конца. Уточните даты.' };
  return { ...(from && { dateFrom: from }), ...(to && { dateTo: to }) };
}

const calendarToken =
  `(?<iso>\\d{4}-\\d{2}-\\d{2})|(?<dotted>\\d{1,2}[./]\\d{1,2}[./]\\d{4})|` +
  `(?<relative>позавчера|вчера|сегодня|послезавтра|завтра)|` +
  `(?:(?<number>\\d{1,2})\\s+)?(?<month>${monthWord})(?:\\s+(?<year>\\d{4})(?!\\d))?`;
const standaloneDate = new RegExp(`^(?:${calendarToken})[.!?]?$`, 'u');

export function parseDateReply(text, asOf) {
  return standaloneDate.test(text) ? parseDateRange(text, asOf) : null;
}

function endpoints(text, anchor) {
  const pattern = new RegExp(`(?<![\\p{L}\\d])(?:${calendarToken})(?![\\p{L}\\d])`, 'gu');
  const full = [...text.matchAll(pattern)].map(match => {
    const { iso, dotted, relative, number, month, year } = match.groups;
    let start, end;
    if (iso) start = day(iso);
    else if (dotted) {
      const [date, monthNumber, fullYear] = dotted.split(/[./]/u);
      start = format(fullYear, monthNumber, date);
    } else if (relative) start = shiftDay(anchor, relativeDays[relative]);
    else {
      const monthNumber = monthPatterns.findIndex(pattern => pattern.test(month)) + 1;
      start = format(year ?? anchor.slice(0, 4), monthNumber, number ?? 1);
      if (!number) end = monthEnd(start);
    }
    return { start, end: end ?? start, index: match.index, length: match[0].length };
  });
  const short = [...text.matchAll(/(?:^|\s)(?:за|с|по|до|на|от)\s+(\d{1,2}[./]\d{1,2})(?![\d./]|\s*(?:byn|руб))/gu)]
    .map(match => {
      const [date, month] = match[1].split(/[./]/u);
      const start = format(anchor.slice(0, 4), month, date);
      return { start, end:start, index:match.index+match[0].length-match[1].length, length:match[1].length };
    });
  return [...full,...short].sort((a,b)=>a.index-b.index);
}

export function parseDateRange(text, asOf) {
  const value = text.toLowerCase().replace(/ё/gu, 'е');
  try {
    const anchor = day(asOf);
    const rolling = value.match(/последни[ех]\s+(\d{1,4})\s+(?:день|дня|дней)/u);
    if (rolling) {
      const count = Number(rolling[1]);
      return count ? range(shiftDay(anchor, 1 - count), anchor) : { error: 'Укажите хотя бы один день.' };
    }
    const relativeMonth = value.match(/(позапрошл|прошл|прошедш|предыдущ|следующ|текущ|эт)[а-я]*\s+месяц[а-я]*/u);
    if (relativeMonth) {
      const offset = { позапрошл: -2, прошл: -1, прошедш: -1, предыдущ: -1, следующ: 1 }[relativeMonth[1]] ?? 0;
      const from = monthOffset(anchor, offset);
      return range(from, monthEnd(from));
    }
    const relativeWeek = value.match(/(прошл|прошедш|следующ|текущ|эт)[а-я]*\s+недел[а-я]*/u);
    if (relativeWeek) {
      const weekday = (new Date(`${anchor}T00:00:00Z`).getUTCDay()+6)%7;
      const offset = { прошл: -7, прошедш: -7, следующ: 7 }[relativeWeek[1]] ?? 0;
      const from = shiftDay(anchor,offset-weekday);
      return range(from,shiftDay(from,6));
    }
    const shared = value.match(new RegExp(`(?:^|\\s)с\\s+(\\d{1,2})\\s+(?:по|до)\\s+(\\d{1,2})\\s+(${monthWord})(?:\\s+(\\d{4})(?!\\d))?(?![а-я])`, 'u'));
    if (shared) {
      const month = monthPatterns.findIndex(pattern => pattern.test(shared[3])) + 1;
      const year = shared[4] ?? anchor.slice(0, 4);
      return range(format(year, month, shared[1]), format(year, month, shared[2]));
    }
    const dates = endpoints(value, anchor);
    if (dates.length > 2) return { error: 'Укажите один период: дату или две границы диапазона.' };
    if (dates.length === 2) {
      const [from, to] = dates;
      const connector = value.slice(from.index+from.length,to.index).trim();
      if (connector === 'и' && (shiftDay(from.end,1)===to.start||shiftDay(to.end,1)===from.start)) {
        return range(from.start<to.start?from.start:to.start,from.end>to.end?from.end:to.end);
      }
      return range(from.start,to.end);
    }
    if (dates.length === 1) {
      const [{ start, end, index }] = dates;
      const prefix = value.slice(0,index).trim();
      if (/(?:^|\s)(?:до|по|к)(?:\s+конца)?$/u.test(prefix)) return range(undefined,end);
      if (/(?:^|\s)с$/u.test(prefix)) return range(start,undefined);
      return range(start,end);
    }
    return {};
  } catch {
    return invalidDate();
  }
}
