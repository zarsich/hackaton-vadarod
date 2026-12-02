import { day, monthEnd, shiftDay } from './analytics/shared.mjs';
import { parseDateRange, parseDateReply } from './chat-dates.mjs';

const currencyWords = {
  BYN: /(?<!\p{L})(?:byn|бун(?:ов|ы|а)?|белорусск\p{L}*\s+руб\p{L}*)(?!\p{L})/u,
  EUR: /(?<!\p{L})(?:eur|евро)(?!\p{L})|€/u,
  USD: /(?<!\p{L})(?:usd|доллар\p{L}*)(?!\p{L})|\$/u,
  RUB: /(?<!\p{L})(?:rub|российск\p{L}*\s+руб\p{L}*)(?!\p{L})/u,
};
const rubles = /(?<!\p{L})руб(?:лей|ля|ль|\.)?(?!\p{L})/u;
const moneyAfter = /^\s*(?:byn|eur|usd|rub|руб(?:лей|ля|ль|\.)?|бун(?:ов|ы|а)?|белорусск\p{L}*|российск\p{L}*|евро|доллар\p{L}*|[$€])(?!\p{L})/u;
const smallNumbers = {
  один: 1, одну: 1, одной: 1, два: 2, две: 2, двух: 2, три: 3, трех: 3, четыре: 4,
  пять: 5, шесть: 6, семь: 7, восемь: 8, девять: 9, десять: 10,
};
const weekdays = ['воскресенье', 'понедельник', 'вторник', 'среду', 'четверг', 'пятницу', 'субботу'];

function amountMinor(raw, scale, negative) {
  const [whole, fraction = ''] = String(raw).replace(/\s/gu, '').replace(',', '.').split('.');
  const divisor = 10n ** BigInt(fraction.length);
  const expanded = (BigInt(whole) * divisor + BigInt(fraction || '0')) * BigInt(scale) * 100n;
  const value = Number(expanded / divisor) * (negative ? -1 : 1);
  return expanded % divisor === 0n && Number.isSafeInteger(value) ? value : null;
}

function readAmount(text, previous) {
  const factor = text.match(/(?:^|\s)в\s+(\d{1,3}|один|два|две|три|четыре|пять)\s+раза?\s+(больше|меньше)(?!\p{L})/u);
  if (factor) {
    const multiplier = smallNumbers[factor[1]] ?? Number(factor[1]);
    if (multiplier <= 0 || !Number.isSafeInteger(previous?.amountMinor)) return null;
    const value = factor[2] === 'больше' ? previous.amountMinor * multiplier : previous.amountMinor / multiplier;
    return Number.isSafeInteger(value) && value > 0 ? value : null;
  }

  const major = /(?<![\p{L}\d.,/-])(?<sign>[-−+])?(?<number>\d+(?:[\u0020\u00a0\u202f]+\d{3})*(?:[.,]\d+)?)(?<thousands>\s*(?:[кk]|тыс\.?|тысяч(?:а|и|у)?))(?![\p{L}\d])|(?<![\p{L}\d.,/-])(?<bareSign>[-−+])?(?<bare>\d+(?:[\u0020\u00a0\u202f]+\d{3})*(?:[.,]\d+)?)(?![\p{L}\d.,/-])/gu;
  const candidates = [];
  for (const match of text.matchAll(major)) {
    const { sign, number, thousands, bareSign, bare } = match.groups;
    const before = text.slice(0, match.index);
    const after = text.slice(match.index + match[0].length);
    if (/^\s*(?:день|дня|дней|недел\p{L}*|месяц\p{L}*|число|числа|раза?|январ\p{L}*|феврал\p{L}*|март\p{L}*|апрел\p{L}*|мая|июн\p{L}*|июл\p{L}*|август\p{L}*|сентябр\p{L}*|октябр\p{L}*|ноябр\p{L}*|декабр\p{L}*)(?!\p{L})/u.test(after)) continue;
    if (!thousands && !moneyAfter.test(after) &&
      !/(?:^|[\s,])(?:за|на|стоить|стоит|сумму|сумма|потрачу|потратить|потратим|расход|закупка|если|по)(?:\s+еще)?\s*$/u.test(before) &&
      (before.trim() || !/^[\s?!.,]*$/u.test(after))) continue;
    candidates.push({ value: amountMinor(number ?? bare, thousands ? 1000 : 1, ['-', '−'].includes(sign ?? bareSign)), after, before });
  }
  for (const match of text.matchAll(/(?<!\p{L})(?:(полторы|одну?|одной|две|два|трех|три|четыре|пять)\s+)?тысяч(?:а|у|и)?(?!\p{L})/gu)) {
    const before = text.slice(0, match.index);
    if (/\d\s*$/u.test(before)) continue;
    const value = match[1] === 'полторы' ? 150000 : (smallNumbers[match[1]] ?? 1) * 100000;
    const after = text.slice(match.index + match[0].length);
    candidates.push({ value, after, before });
  }
  if (!candidates.length) return undefined;
  if (candidates.length > 1) return null;
  const [{ value, after, before }] = candidates;
  if (value == null || value <= 0) return null;
  const delta = after.match(/^\s+(больше|меньше)(?!\p{L})/u);
  if (!delta || !/(?:^|\s)на\s*$/u.test(before)) return value;
  const adjusted = (previous?.amountMinor ?? NaN) + (delta[1] === 'больше' ? value : -value);
  return Number.isSafeInteger(adjusted) && adjusted > 0 ? adjusted : null;
}

const everyDay=/(?:ежедневн\p{L}*|кажд(?:ый|ого)\s+(?:день|дня)|(?:руб\p{L}*|byn|\d)\s+в\s+(?:день|сутки)|в день\s+по)/u;
const spending=/трат|расход|платить|плачу|трач|бюджет/u;
export function isDailyExpense(text){
  return everyDay.test(text)&&spending.test(text);
}

function readDates(text, asOf, previous) {
  if (previous?.missing?.[0] === 'endDate') {
    const reply = parseDateReply(text, asOf);
    if (reply) return { endDate: reply.dateTo ?? null };
  }
  const moved = /перен(?:ес|ос|ести)\p{L}*.{0,32}\s(?:еще\s+)?на\s+(?:одну\s+)?неделю(?!\p{L})/u.test(text);
  if (moved) return { date: previous?.date ? shiftDay(previous.date, 7) : null };
  const horizon = /(?:до|к)\s+конца\s+месяца(?!\p{L})/u;
  if (horizon.test(text)) return { ...readDates(text.replace(horizon, ''), asOf, previous), endDate: monthEnd(asOf) };

  const relative = text.match(/(?:^|\s)(через|на)\s+(?:(\d{1,3}|один|одну|два|две|три|четыре|пять|шесть|семь|восемь|девять|десять)\s+)?(день|дня|дней|неделю|недели|недель)(?!\p{L})/u);
  if (relative) {
    const count = relative[2] ? smallNumbers[relative[2]] ?? Number(relative[2]) : 1;
    const offset = count * (relative[3].startsWith('недел') ? 7 : 1);
    const key = relative[1] === 'на' && /горизонт|прогноз|период|лимит|сколько/u.test(text) ? 'endDate' : 'date';
    return { [key]: offset > 0 ? shiftDay(asOf, offset) : null };
  }
  const weekday = text.match(/(?:^|\s)(в|во|до|к)\s+(воскресенье|понедельник|вторник|среду|четверг|пятницу|субботу)(?!\p{L})/u);
  if (weekday) {
    const current = new Date(asOf + 'T00:00:00Z').getUTCDay();
    return { [weekday[1] === 'до' ? 'endDate' : 'date']: shiftDay(asOf, (weekdays.indexOf(weekday[2]) - current + 7) % 7) };
  }
  if (/(?<!\p{L})(?:первого|1-го|1)\s+числа(?!\p{L})/u.test(text)) {
    return { date: asOf.endsWith('-01') ? asOf : shiftDay(monthEnd(asOf), 1) };
  }
  const parsed = parseDateRange(text, asOf);
  const isHorizon = /(?:^|[\s,])до\s+(?!конца)|(?:горизонт|прогноз|период).{0,18}(?:на|по)\s/u.test(text) ||
    previous?.intent === 'liquidity' && /(?:в|на)\s+следующ\p{L}*\s+месяц/u.test(text);
  if (parsed.error) return isHorizon ? { endDate: null } : { date: null };
  if (!parsed.dateFrom && !parsed.dateTo) return {};
  if (isHorizon) return { endDate: parsed.dateTo ?? parsed.dateFrom };
  return { date: parsed.dateFrom === parsed.dateTo ? parsed.dateFrom : null };
}

export function parseScenarioLanguage(text, { asOf, previous } = {}) {
  const anchor = day(asOf);
  let normalized = text.toLowerCase().replace(/ё/gu, 'е').trim();
  const patch = {};
  const reserve = /(?<!\p{L})(?:с\s+резервом|резерв(?:\s+в)?|остав(?:ить|ь|ьте)(?:\s+(?:в резерве|на счете))?|неснижаем\p{L}*\s+остат\p{L}*)(?!\p{L})\s*[:=]?\s*/u;
  const reserveLabel = normalized.match(reserve);
  if (reserveLabel) {
    const start = reserveLabel.index + reserveLabel[0].length;
    const number = normalized.slice(start).match(/^(?<raw>\d+(?:[ \u00a0\u202f]\d{3})*(?:[.,]\d+)?)(?<thousands>\s*(?:тыс\.?|тысяч(?:а|и|у)?|[кk])(?!\p{L}))?(?![\d.,])/u);
    const words = normalized.slice(start).match(/^(?:полторы|одну?|одной|две|два|трех|три|четыре|пять)\s+тысяч(?:а|у|и)?(?!\p{L})/u);
    const tail = normalized.slice(start + (number?.[0].length ?? words?.[0].length ?? 0));
    const reserveCurrency = tail.match(moneyAfter);
    const foreign = reserveCurrency && /eur|usd|rub(?!л)|российск|евро|доллар|[$€]/u.test(reserveCurrency[0]);
    patch.reserveMinor = foreign ? null : number
      ? amountMinor(number.groups.raw, number.groups.thousands ? 1000 : 1, false)
      : words ? readAmount(words[0], previous) : null;
    normalized = normalized.slice(0,reserveLabel.index) + ' ' +
      tail.slice(reserveCurrency?.[0].length ?? 0);
  }
  const explicitAccounts = [...normalized.matchAll(/(?:счет\p{L}*\s*(?:номер\s+)?[•*№]?\s*|(?<!\p{L})account\s+)(by\d{2}[a-z0-9]+|\d{4,})(?![\p{L}\d])/gu)];
  const bare = normalized.replace(/[.!?]$/u, '');
  const onlyAccount = previous && !previous.missing?.includes('amountMinor') &&
    (/^by\d{2}[a-z0-9]+$/u.test(bare) ||
      /^\d{4}$/u.test(bare) && (previous.missing?.includes('account') ||
        previous.result?.accountComparisons?.some(row => row.accountId.endsWith(bare)))) ? bare : false;
  const ordinal = normalized.match(/(?:^|\s)(?:с|со)\s+(первого|второго|третьего|четвертого)(?!\p{L}|\s+числа)/u);
  if (explicitAccounts.length || onlyAccount || ordinal) {
    patch.accountStrategy = 'specific';
    if (ordinal) patch.accountOrdinal = ['первого', 'второго', 'третьего', 'четвертого'].indexOf(ordinal[1]) + 1;
    else if (explicitAccounts.length <= 1) patch.accountHint = (explicitAccounts[0]?.[1] ?? onlyAccount).toUpperCase();
  } else if (/(?:больше|максимум)\s+(?:всего\s+)?(?:денег|средств|остаток)/u.test(normalized)) patch.accountStrategy = 'highest';
  else if (/выгодн|рекоменду\p{L}*|подбери/u.test(normalized)) patch.accountStrategy = 'recommend';
  else if (/сравни.{0,24}счет|все\p{L}*\s+(?:подходящ\p{L}*\s+)?счет/u.test(normalized)) patch.accountStrategy = 'all';
  else if (/не\s*важно|без разницы|(?:с\s+)?люб(?:ой|ого|ым)(?!\p{L})/u.test(normalized)) patch.accountStrategy = 'any';

  const daily=isDailyExpense(normalized)||previous?.intent==='dailyExpense';
  const span=daily&&normalized.match(/(?:на|в течение)\s+(\d{1,3})\s+(?:день|дня|дней)(?!\p{L})/u);
  const dateText=(span?normalized.replace(span[0],''):normalized)
    .replace(/с завтрашнего дня/gu,'завтра').replace(/с сегодняшнего дня/gu,'сегодня');
  const dates=readDates(dateText,anchor,previous);
  if(daily&&/(?:^|\s)с\s/u.test(dateText)){
    const range=parseDateRange(dateText.replace(/до конца месяца/gu,''),anchor);
    if(range.dateFrom)dates.date=range.dateFrom;
    if(range.dateFrom&&range.dateTo&&range.dateTo!==range.dateFrom)dates.endDate=range.dateTo;
  }
  if(span){
    const count=Number(span[1]);
    dates.endDate=count>0?shiftDay(dates.date??previous?.date??anchor,count-1):null;
  }
  Object.assign(patch, dates);
  const currencies = Object.entries(currencyWords).filter(([, pattern]) => pattern.test(normalized)).map(([code]) => code);
  if (currencies.length) patch.currency = currencies.length === 1 ? currencies[0] : null;
  else if (rubles.test(normalized)) patch.currency = previous?.currency ?? 'BYN';

  const amountText = explicitAccounts.reduce((value, match) => value.replace(match[0], ' счёт '), normalized)
    .replace(/\b\d{4}-\d{2}-\d{2}\b|\b\d{1,2}[./]\d{1,2}[./]\d{4}\b/gu, ' дата ');
  const amount = onlyAccount ? undefined : readAmount(amountText, previous);
  if (amount !== undefined) patch.amountMinor = amount;
  return patch;
}
