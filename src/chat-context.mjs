import {isDailyExpense} from './scenario-language.mjs';
import { day, daysBetween, monthEnd, shiftDay } from './analytics/shared.mjs';
import {isEvidenceQuestion} from './conversation.mjs';

const strategies = new Set(['specific', 'any', 'all', 'recommend', 'highest']);
const payment = /^(?:переведи|перекинь|оплати|заплати|подготовь|отправь|создай платеж|перечисли|повтори)(?!\p{L})/u;
const search = /^(?:найди|поищи|ищи|покажи|поиск)(?!\p{L})/u;
const cancel = /^(?:нет(?:,?\s+отмени)?|неа|no|отмени(?:ть| сценарий)?|отмена|забудь|проехали|не надо)[.!?]*$/u;
const explain = /^(?:а\s+)?(?:почему|объясни|поясни|обоснуй)(?!\p{L})/u;
const gap = /кассов\p{L}*\s+разрыв|дефицит\p{L}*|нехватк\p{L}*/u;
const maximum = /безопасн\p{L}*\s+лимит|лимит\s+(?:расход|по счет|на расход)|(?:оцен|рассчит|посчит)\p{L}*.{0,14}\sлимит|сколько.{0,30}(?:потратить|тратить)(?!\p{L})|сколько\s+максимум/u;
const liquidity = /хватит.{0,45}(?:конца\s+месяца|до\s+зарплат)|ликвидност.{0,20}до/u;
const purchase = /(?:могу|можно|смогу|сможем|хочу|планирую|хватит|потяну|позвол\p{L}*).{0,35}(?:куп|покуп|приобрет|потра[тч]|оплат)|(?:если|смоделируй|сценарий).{0,35}(?:потра[тч]|расход|закуп|куп|покуп|оплат)|^(?:(?:я|мы)\s+)?(?:куплю|купим|потрачу|потратим)(?!\p{L})/u;
const whatIf = /^(?:а[, ]*если|что будет[, ]*если|лучше|тогда)(?!\p{L})/u;
const yes = /^(?:да|ага|давай|конечно|ок|окей|угу|yes)[.!?]*$/u;
const futureBalance=/сколько.{0,30}останет|(?:какой|каким|какие).{0,36}(?:останет|остаток|остатки).{0,38}(?:месяц|недел|после|к концу)|(?:деньг|денег|средств).{0,24}останет|^прогноз\s+до\s+конца\s+месяца/u;
const alternative=/друг(?:ой|ого|им|ом|ому)\s+счет|(?:счет|вариант).{0,12}друг|^(?:используй|возьми|покажи|выбери)\s+друг(?:ой|ого)[.!?]*$/u;
const baseline=/без\s+(?:этой\s+)?(?:покупк|сценари|дополнительн\p{L}*\s+расход)|(?:обычн|базов)\p{L}*\s+прогноз/u;
const compare=/сравни\p{L}*.{0,24}(?:оба|вариант|с покупкой|без покупки)/u;

function sanitizePatch(patch) {
  const clean = {};
  if (!patch || typeof patch !== 'object') return clean;
  if (patch.amountMinor === null || Number.isSafeInteger(patch.amountMinor) && patch.amountMinor > 0) clean.amountMinor = patch.amountMinor;
  if (patch.reserveMinor === null || Number.isSafeInteger(patch.reserveMinor) && patch.reserveMinor >= 0) clean.reserveMinor = patch.reserveMinor;
  if (patch.currency === null || typeof patch.currency === 'string' && /^[A-Z]{3}$/u.test(patch.currency)) clean.currency = patch.currency;
  for (const key of ['date', 'endDate']) {
    if (!Object.hasOwn(patch, key)) continue;
    try { clean[key] = day(patch[key]); } catch { clean[key] = null; }
  }
  if (strategies.has(patch.accountStrategy)) clean.accountStrategy = patch.accountStrategy;
  if (typeof patch.accountHint === 'string' && /^(?:\d{4,}|BY\d{2}[A-Z0-9]+)$/u.test(patch.accountHint)) clean.accountHint = patch.accountHint;
  if (Number.isSafeInteger(patch.accountOrdinal) && patch.accountOrdinal > 0) clean.accountOrdinal = patch.accountOrdinal;
  return clean;
}

function runScenario(previous, patch, query, asOf) {
  const { goal, intent, amountMinor = null, currency = 'BYN', date = asOf,
    endDate, explicitHorizon, accountStrategy = 'any', accountHint = null, accountOrdinal = null, reserveMinor } = previous;
  const scenario = { goal, intent, amountMinor, currency, date, endDate, accountStrategy, accountHint, accountOrdinal,
    ...(previous.crmScenarioDate&&{crmScenarioDate:previous.crmScenarioDate}),
    ...(reserveMinor !== undefined && {reserveMinor}),
    query: query ?? (previous.query === 'maximum' && !Object.hasOwn(patch,'amountMinor') ? 'maximum' :
      Object.keys(patch).length ? 'compare' : previous.query ?? 'compare'), ...patch };
  if (explicitHorizon || Object.hasOwn(patch, 'endDate')) scenario.explicitHorizon = true;
  if (!scenario.explicitHorizon && (!scenario.endDate || Object.hasOwn(patch, 'date'))) {
    const horizon = monthEnd(asOf);
    scenario.endDate = scenario.date && scenario.date > horizon ? scenario.date : horizon;
  }
  if (patch.accountHint || patch.accountOrdinal) {
    scenario.accountStrategy = 'specific';
    scenario.accountHint = patch.accountHint ?? null;
    scenario.accountOrdinal = patch.accountOrdinal ?? null;
  } else if (patch.accountStrategy && (patch.accountStrategy !== 'specific' || patch.accountStrategy !== accountStrategy)) {
    scenario.accountHint = null;
    scenario.accountOrdinal = null;
  }
  return scenario;
}

function completeTurn(scenario, asOf) {
  const questions = {
    amountMinor: 'Уточните положительную сумму покупки, например «20 тысяч».',
    currency: 'Уточните валюту расчёта.',
    date: 'Уточните дату операции. Она должна быть не раньше даты анализа.',
    endDate: `Уточните конец прогноза. Допустима дата с ${scenario.date ?? asOf} по ${shiftDay(asOf,366)} включительно.`,
    account: 'Уточните счёт или скажите, что счёт неважен.',
    reserveMinor: 'Укажите резерв не меньше нуля в валюте счёта, например «резерв 500 BYN».',
  };
  const missing = [];
  if (scenario.intent === 'dailyExpense') questions.amountMinor='Сколько вы планируете тратить в день? Укажите положительную сумму.';
  if (['dailyExpense','purchase'].includes(scenario.intent) && scenario.amountMinor == null) missing.push('amountMinor');
  if (!scenario.currency) missing.push('currency');
  if (scenario.query === 'maximum' && scenario.reserveMinor === null) missing.push('reserveMinor');
  if (!scenario.date || scenario.date < asOf || daysBetween(asOf, scenario.date) > 366) missing.push('date');
  if (!scenario.endDate || scenario.endDate < (scenario.date ?? asOf) ||
      daysBetween(asOf, scenario.endDate) > 366) missing.push('endDate');
  if (scenario.accountStrategy === 'specific' && !scenario.accountHint && !scenario.accountOrdinal) missing.push('account');
  const question = questions[missing[0]];
  return question ? { action: 'ask', scenario: { ...scenario, missing, question }, question } : { action: 'run', scenario };
}

export function resolveFinancialTurn({ text, previous, patch, localIntent, modelIntent, asOf }) {
  const normalized = text.toLowerCase().replace(/ё/gu, 'е').trim();
  if (!normalized) return null;
  const clean = sanitizePatch(patch);
  const patchPresent = Object.keys(clean).length > 0;
  const query = maximum.test(normalized) ? 'maximum' : gap.test(normalized) ? 'gap' : null;
  const isPurchase = purchase.test(normalized);
  const isLiquidity = liquidity.test(normalized)||futureBalance.test(normalized);
  const explicitSearch = search.test(normalized) && !query;
  const follows = patchPresent && (whatIf.test(normalized) || Boolean(clean.accountStrategy) || Object.hasOwn(clean,'reserveMinor') ||
    /^перен(?:ес|ос|ести)/u.test(normalized)||normalized.split(/\s+/u).length <= 4 || modelIntent === 'followup');
  const distinct = ['payment', 'transfer', 'repeat', 'view'].includes(localIntent) || payment.test(normalized) ||
    localIntent === 'pay' && !isPurchase || explicitSearch ||
    localIntent === 'balance' && !query && !isPurchase && !isLiquidity && !(previous && follows);
  if(isDailyExpense(normalized)){
    const start=previous?.intent==='dailyExpense'?previous:{goal:text.trim(),intent:'dailyExpense',accountStrategy:'all'};
    return completeTurn(runScenario(start,clean,'daily',asOf),asOf);
  }
  if(previous?.intent==='dailyExpense'){
    if(cancel.test(normalized))return {action:'cancel'};
    if(explain.test(normalized)||isEvidenceQuestion(normalized))return {action:'explain',scenario:previous};
    if(!distinct&&!isPurchase&&!isLiquidity&&!query&&patchPresent)return completeTurn(runScenario(previous,clean,'daily',asOf),asOf);
    if(!isPurchase&&!isLiquidity&&!query)return {action:'clear'};
    previous=null;
  }
  if (distinct) return previous ? { action: 'clear' } : null;

  if (previous) {
    if (cancel.test(normalized)) return { action: 'cancel' };
    if (localIntent === 'why' || explain.test(normalized)||isEvidenceQuestion(normalized)) return { action: 'explain', scenario: previous };
    if (alternative.test(normalized))return {action:'alternative'};
    if (/первоначальн|исходн\p{L}*\s+вариант/u.test(normalized)&&previous.initialPlan)
      return completeTurn(runScenario(previous.initialPlan,{},'compare',asOf),asOf);
    if (previous.intent==='purchase'&&(futureBalance.test(normalized)||baseline.test(normalized)||compare.test(normalized))){
      const variant=compare.test(normalized)?'both':baseline.test(normalized)?'baseline':'active';
      const projection=completeTurn(runScenario(previous,clean,'compare',asOf),asOf);
      return projection.action==='ask'?projection:{action:'projection',scenario:projection.scenario,variant};
    }
    if (!patchPresent&&whatIf.test(normalized)&&/дороже|дешевле/u.test(normalized))
      return {action:'clarify',question:'На сколько изменить сумму покупки или какой будет новая цена?'};
    if (yes.test(normalized)) {
      if (previous.missing?.[0] === 'account' && previous.question) {
        return { action: 'ask', scenario: previous, question: previous.question };
      }
      return completeTurn(runScenario(previous, {}, null, asOf), asOf);
    }
    if (query || follows) return completeTurn(runScenario(previous, clean, query, asOf), asOf);
    if (!isPurchase && !isLiquidity) return localIntent === 'search' ? { action: 'clear' } : null;
  }

  const modelPurchase = modelIntent === 'simulate_expense' && clean.amountMinor != null &&
    /(?:если|расход|покуп)/u.test(normalized);
  if (!isPurchase && !isLiquidity && !query && !modelPurchase && !baseline.test(normalized)) return null;
  const goal = { goal: text.trim(), intent: (isPurchase || modelPurchase) && query !== 'maximum' ? 'purchase' : 'liquidity' };
  const turn=completeTurn(runScenario(goal, clean, query, asOf), asOf);
  if(turn.action==='run'&&(futureBalance.test(normalized)||baseline.test(normalized)))
    return {action:'projection',scenario:turn.scenario,variant:'baseline'};
  return turn;
}
