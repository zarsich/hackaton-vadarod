import { day } from './analytics/shared.mjs';
import {MAX_AGENT_STEPS,readTools} from './conversation-tools.mjs';
import {validatePlan} from './plan.mjs';
import {validatePhrasing} from './phrasing.mjs';

const steps=[...readTools].map(([name,tool])=>({type:'function',function:{name,description:tool.description,parameters:tool.schema}}));
const styles=new Set(['summary','next']);
const planIntents=new Set(['unknown','balance','search','forecast','financial_forecast','detect_recurring_payments','get_financial_risks','analyze_expenses']);

const intents = new Set([
  'balance', 'search', 'pay', 'repeat', 'view', 'why', 'forecast', 'confirm', 'cancel', 'followup', 'unknown',
  'financial_forecast', 'detect_recurring_payments', 'simulate_expense', 'simulate_income',
  'compare_scenarios', 'calculate_safe_spending', 'get_financial_risks', 'analyze_expenses',
]);

const instructions = `You plan Russian-language Saldo requests. Return a JSON object or use the provided tools.
For a read-only question that combines topics, select just the necessary tools. If native tools are absent, place only the requested reads in the plan array.
For unsupported, unclear, unrelated or masked-only messages return {"intent":"unknown"} without a plan or tool calls. Balances and obligations are never default tools.
Available named tools: ${steps.map(step=>step.function.name+' ('+step.function.description+')').join(', ')}.
Only expenses accepts an optional argument: period, one of previous-month, previous-week or last-30-days.
Every other tool takes an empty args object. Put tools that share data together in one plan.
Use no more than ${MAX_AGENT_STEPS} different tools. Never propose a tool plan for a write, payment or confirmation.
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
Do not supply prose, pretend a tool already ran or claim that a banking action occurred.`;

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
  return { provider, model, configured, dataPolicy: 'restricted',
    ...(syntheticAgentEnabled(localModelTest)&&{mode:'synthetic-agent'}) };
}

export const syntheticAgentEnabled=localModelTest=>localModelTest&&process.env.SALDO_SYNTHETIC_AGENT==='1';

export async function consultModel(input, parties, localModelTest = false, summarizeSyntheticPlan) {
  const { provider, model, configured, endpoint, key } = modelConfig(localModelTest);
  if (!configured) return null;
  const path = (provider === 'deepseek' ? 'DeepSeek' : 'OpenAI-compatible') + ' /chat/completions';
  let status = 'нет ответа';
  const signal=AbortSignal.timeout(6000);
  const request=(system,user,options={})=>fetch(endpoint,{
    method:'POST',redirect:'error',headers:{'Content-Type':'application/json',Authorization:'Bearer '+key},signal,
    body:JSON.stringify({model,stream:false,max_tokens:300,temperature:0,...options,
      messages:[{role:'system',content:system},{role:'user',content:JSON.stringify(user)}]}),
  });
  const parse=content=>typeof content==='string'&&content.length<=8192?
    JSON.parse(content.trim().replace(/^```(?:json)?\s*([\s\S]*?)\s*```$/i,'$1')):null;
  try {
    const response = await request(instructions,input,provider==='deepseek'?{thinking:{type:'disabled'},tools:steps}:{});
    status = response.status;
    if (!response.ok) return { path, status, outcome: 'http_error' };
    const { choices } = await response.json();
    const message=choices?.[0]?.message;
    const native=message?.tool_calls;
    if(native!==undefined&&(!Array.isArray(native)||!native.length||native.length>MAX_AGENT_STEPS||
        native.some(call=>call?.type!=='function'||typeof call.function?.arguments!=='string'||call.function.arguments.length>1024)))
      return {path,status,outcome:'invalid'};
    const result=native?{intent:'unknown',plan:native.map(call=>({tool:call.function.name,args:JSON.parse(call.function.arguments)}))}:parse(message?.content);
    if (!intents.has(result?.intent)) return { path, status, outcome: 'invalid' };
    const { intent, party, period, days, list } = result;
    const plan=result.plan!==undefined?validatePlan(result.plan,readTools,MAX_AGENT_STEPS):undefined;
    if(plan===null||plan&&!planIntents.has(intent))return {path,status,outcome:'invalid'};
    let phrasing;
    if(plan&&syntheticAgentEnabled(localModelTest)&&summarizeSyntheticPlan){
      try{
        const facts=summarizeSyntheticPlan(plan);
        const rendered=await request('Return JSON only: {"style":"summary" or "next","order":[all supplied tool IDs, each once]}. Lead with reliable findings.',facts);
        if(rendered.ok)phrasing=validatePhrasing(parse((await rendered.json()).choices?.[0]?.message?.content),
          facts.map(row=>row.tool),styles);
      }catch{ /* The local response is authoritative. */ }
    }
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
      ...(plan&&{plan,phrasing}),
    };
  } catch {
    return { path, status, outcome: status === 'нет ответа' ? 'unavailable' : 'invalid' };
  }
}
