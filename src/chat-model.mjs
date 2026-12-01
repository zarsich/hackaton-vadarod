import { day } from './analytics/shared.mjs';

const intents = new Set([
  'balance', 'search', 'pay', 'repeat', 'view', 'why', 'forecast', 'confirm', 'cancel', 'followup', 'unknown',
  'financial_forecast', 'detect_recurring_payments', 'simulate_expense', 'simulate_income',
  'compare_scenarios', 'calculate_safe_spending', 'get_financial_risks', 'analyze_expenses',
]);

const instructions = `You are Saldo's Russian-language demo banking intent parser. Return a JSON object, not prose.
Choose intent: balance (current funds); search (past payments, including date-only follow-ups to search);
pay (draft a new payment); repeat (draft a copy of a past payment); view (create a table);
why (explain previous result); forecast (simple month-end adequacy); financial_forecast (daily or other-horizon forecast);
detect_recurring_payments, simulate_expense, simulate_income, compare_scenarios, calculate_safe_spending,
get_financial_risks, analyze_expenses; confirm, cancel, followup (answer to local clarification), or unknown.
Hypothetical “что будет, если...” is simulation, not a payment request. Viewing a payment, checking its status, or looking up DOCUMENT_ID is search. Totals for an explicit historical period are search with list:true; use analyze_expenses for comparative or breakdown analysis.
Use context only to interpret follow-ups. For an explicit different task, choose the new task.
Copy an explicit party as "party":"PARTY_1" (or the matching placeholder). If an explicit party isn't available, use "party":"unrecognized"; omit for general searches.
For search/repeat only, return dateFrom/dateTo as inclusive YYYY-MM-DD when requested and known, using asOf.
Local placeholders DATE_1 represent dates visible to the server only: omit ISO fields for those dates; never guess them.
For concrete natural-language dates use the exact date; month means its full calendar month, with correct year.
For analytics, use period "week", "month", or "month-end" when requested; optionally days (1–366) or endDate in ISO for an explicit horizon. NUMBER is masked; classify by nearby words without guessing its value.
When the user explicitly asks for several historical operations, set list:true. Otherwise omit list.
Use "purpose":true only when the message contains PURPOSE or the current turn provides payment purpose.
Only for unknown, you may add a short Russian reply directing the user to supported tasks. There are no tools or bank facts available to you. Never invent results or claim a banking action occurred.`;

function iso(value) {
  if (typeof value !== 'string') return undefined;
  try { return day(value); } catch { return undefined; }
}

export function modelStatus() {
  const { SALDO_PROVIDER = 'deepseek', SALDO_ALLOW_REMOTE_MODEL, DEEPSEEK_API_KEY, SALDO_MODEL } = process.env;
  return {
    provider: 'deepseek',
    model: SALDO_MODEL?.trim() || 'deepseek-flash',
    configured: SALDO_PROVIDER === 'deepseek' && SALDO_ALLOW_REMOTE_MODEL === '1' && Boolean(DEEPSEEK_API_KEY?.trim()),
    dataPolicy: 'restricted',
  };
}

export async function consultModel(input, parties) {
  const { model, configured } = modelStatus();
  if (!configured) return null;
  let status = 'нет ответа';
  try {
    const response = await fetch('https://api.deepseek.com/chat/completions', {
      method: 'POST',
      redirect: 'error',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + process.env.DEEPSEEK_API_KEY.trim() },
      signal: AbortSignal.timeout(6000),
      body: JSON.stringify({
        model, stream: false, max_tokens: 300, temperature: 0,
        thinking: { type: 'disabled' }, response_format: { type: 'json_object' },
        messages: [{ role: 'system', content: instructions }, { role: 'user', content: JSON.stringify(input) }],
      }),
    });
    status = response.status;
    if (!response.ok) return { status, outcome: 'http_error' };
    const { choices } = await response.json();
    const content = choices?.[0]?.message?.content;
    if (typeof content !== 'string') return { status, outcome: 'invalid' };
    const result = JSON.parse(content.trim().replace(/^```(?:json)?\s*([\s\S]*?)\s*```$/i, '$1'));
    if (!intents.has(result?.intent)) return { status, outcome: 'invalid' };
    const { intent, party, period, days, list, reply } = result;
    const dateFrom = iso(result.dateFrom), dateTo = iso(result.dateTo);
    return {
      status, outcome: 'parsed', intent,
      party: Object.hasOwn(parties, party) ? parties[party] : undefined,
      unknownParty: party === 'unrecognized',
      dateFrom: dateFrom && (!dateTo || dateFrom <= dateTo) ? dateFrom : undefined,
      dateTo: dateTo && (!dateFrom || dateFrom <= dateTo) ? dateTo : undefined,
      period: ['week', 'month', 'month-end'].includes(period) ? period : undefined,
      days: Number.isInteger(days) && days > 0 && days <= 366 ? days : undefined,
      endDate: iso(result.endDate),
      list: list === true,
      reply: intent === 'unknown' && typeof reply === 'string' ? reply.trim().slice(0, 400) : undefined,
    };
  } catch {
    return { status, outcome: status === 'нет ответа' ? 'unavailable' : 'invalid' };
  }
}
