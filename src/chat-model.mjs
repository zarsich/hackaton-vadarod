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

function compatibleEndpoint(baseURL) {
  try {
    const url = new URL(baseURL);
    const loopback = ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname);
    if ((url.protocol !== 'https:' && !(loopback && url.protocol === 'http:')) ||
        url.username || url.password || url.search || url.hash) return null;
    url.pathname = url.pathname.replace(/\/+$/u, '') + '/chat/completions';
    return url.href;
  } catch {
    return null;
  }
}

function modelConfig(localModelTest) {
  const { SALDO_PROVIDER = 'deepseek', SALDO_ALLOW_REMOTE_MODEL, DEEPSEEK_API_KEY, SALDO_MODEL,
    SALDO_OPENAI_BASE_URL, SALDO_OPENAI_API_KEY } = process.env;
  const compatible = SALDO_PROVIDER === 'openai-compatible';
  const provider = compatible ? 'openai-compatible' : 'deepseek';
  const model = SALDO_MODEL?.trim() || (compatible ? '' : 'deepseek-flash');
  const endpoint = compatible ? compatibleEndpoint(SALDO_OPENAI_BASE_URL) : 'https://api.deepseek.com/chat/completions';
  const key = (compatible ? SALDO_OPENAI_API_KEY : DEEPSEEK_API_KEY)?.trim();
  const allowed = compatible ? localModelTest : SALDO_PROVIDER === 'deepseek';
  const configured = Boolean(allowed && SALDO_ALLOW_REMOTE_MODEL === '1' && endpoint && key && model);
  return { provider, model, configured, endpoint, key };
}

export function modelStatus(localModelTest = false) {
  const { provider, model, configured } = modelConfig(localModelTest);
  return { provider, model, configured, dataPolicy: 'restricted' };
}

export async function consultModel(input, parties, localModelTest = false) {
  const { provider, model, configured, endpoint, key } = modelConfig(localModelTest);
  if (!configured) return null;
  const path = (provider === 'deepseek' ? 'DeepSeek' : 'OpenAI-compatible') + ' /chat/completions';
  let status = 'нет ответа';
  try {
    const response = await fetch(endpoint, {
      method: 'POST',
      redirect: 'error',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + key },
      signal: AbortSignal.timeout(6000),
      body: JSON.stringify({
        model, stream: false, max_tokens: 300, temperature: 0,
        ...(provider === 'deepseek' && { thinking: { type: 'disabled' }, response_format: { type: 'json_object' } }),
        messages: [{ role: 'system', content: instructions }, { role: 'user', content: JSON.stringify(input) }],
      }),
    });
    status = response.status;
    if (!response.ok) return { path, status, outcome: 'http_error' };
    const { choices } = await response.json();
    const content = choices?.[0]?.message?.content;
    if (typeof content !== 'string') return { path, status, outcome: 'invalid' };
    const result = JSON.parse(content.trim().replace(/^```(?:json)?\s*([\s\S]*?)\s*```$/i, '$1'));
    if (!intents.has(result?.intent)) return { path, status, outcome: 'invalid' };
    const { intent, party, period, days, list, reply } = result;
    const dateFrom = iso(result.dateFrom), dateTo = iso(result.dateTo);
    return {
      path, status, outcome: 'parsed', intent,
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
    return { path, status, outcome: status === 'нет ответа' ? 'unavailable' : 'invalid' };
  }
}
