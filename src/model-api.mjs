const loopback = new Set(['localhost', '127.0.0.1', '[::1]']);
const limit = 16_384;

export class ModelError extends Error {
  constructor(code, status = null) {
    super(code);
    this.code = code;
    this.status = status;
  }
}

function option(value, fallback, min, max, name, integer = true) {
  const parsed = Number(value ?? fallback);
  if (!Number.isFinite(parsed) || parsed < min || parsed > max || (integer && !Number.isInteger(parsed))) {
    throw new ModelError(`INVALID_CONFIG_${name}`);
  }
  return parsed;
}

export function validateConfiguration(env = process.env) {
  const mode = env.FINPILOT_AI_MODE ?? 'local';
  const dataPolicy = env.FINPILOT_LLM_DATA_POLICY ?? 'restricted';
  if (!['local', 'llm', 'hybrid'].includes(mode)) throw new ModelError('INVALID_CONFIG_MODE');
  if (dataPolicy !== 'restricted') throw new ModelError('INVALID_CONFIG_DATA_POLICY');
  if (mode === 'local') return { mode, dataPolicy };
  const base = env.FINPILOT_LLM_BASE_URL?.trim();
  const full = env.FINPILOT_LLM_URL?.trim();
  const model = env.FINPILOT_LLM_MODEL?.trim();
  if ((!base && !full) || !model) return { mode, dataPolicy };
  const url = URL.parse(base || full);
  if (!url || url.username || url.password || url.search || url.hash ||
      !(url.protocol === 'https:' || (url.protocol === 'http:' && loopback.has(url.hostname)))) {
    throw new ModelError('INVALID_CONFIG_URL');
  }
  if (base) url.pathname = `${url.pathname.replace(/\/+$/u, '')}/chat/completions`;
  const toolMode = env.FINPILOT_LLM_TOOL_MODE ?? 'auto';
  if (!['auto', 'native', 'json'].includes(toolMode)) throw new ModelError('INVALID_CONFIG_TOOL_MODE');
  const temperature = env.FINPILOT_LLM_TEMPERATURE === undefined ? undefined
    : option(env.FINPILOT_LLM_TEMPERATURE, undefined, 0, 2, 'TEMPERATURE', false);
  const topP = env.FINPILOT_LLM_TOP_P === undefined ? undefined
    : option(env.FINPILOT_LLM_TOP_P, undefined, 0, 1, 'TOP_P', false);
  return {
    mode, dataPolicy, model, url, toolMode, temperature, topP, key: env.FINPILOT_LLM_API_KEY,
    timeout: option(env.FINPILOT_LLM_TIMEOUT_MS, 20000, 1, 60000, 'TIMEOUT'),
    retries: option(env.FINPILOT_LLM_RETRIES, 0, 0, 1, 'RETRIES'),
  };
}

async function readCompletion(response) {
  const reader = response.body?.getReader();
  if (!reader) throw new ModelError('INVALID_RESPONSE');
  const decoder = new TextDecoder();
  let text = '';
  let bytes = 0;
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      bytes += value.byteLength;
      if (bytes > limit) {
        await reader.cancel();
        throw new ModelError('RESPONSE_TOO_LARGE');
      }
      text += decoder.decode(value, { stream: true });
    }
  } finally {
    reader.releaseLock();
  }
  let message;
  try {
    message = JSON.parse(text + decoder.decode())?.choices?.[0]?.message;
  } catch {
    throw new ModelError('INVALID_JSON');
  }
  if (!message || (message.tool_calls !== undefined && !Array.isArray(message.tool_calls)) ||
      (typeof message.content !== 'string' && !message.tool_calls?.length)) {
    throw new ModelError('INVALID_RESPONSE');
  }
  return message;
}

export function createModelApi(env = process.env) {
  const { mode, dataPolicy, url, model, key, timeout, retries, temperature, topP, toolMode } = validateConfiguration(env);
  let connection = url ? 'unchecked' : 'disabled';
  const status = () => ({ mode, dataPolicy, model: model ?? null, configured: Boolean(url), connection });

  async function complete(messages, { tools, signal, budget = url && AbortSignal.timeout(timeout) } = {}) {
    if (!url) throw new ModelError('NOT_CONFIGURED');
    const body = JSON.stringify({ model, messages, stream: false, temperature, top_p: topP, tools });
    if (Buffer.byteLength(body) > limit) throw new ModelError('CONTEXT_TOO_LARGE');
    const requestSignal = signal ? AbortSignal.any([signal, budget]) : budget;
    const headers = { 'Content-Type': 'application/json', ...(key && { Authorization: `Bearer ${key}` }) };
    for (let attempt = 0; ; attempt++) {
      try {
        const response = await fetch(url, { method: 'POST', headers, body, redirect: 'error', signal: requestSignal });
        if (!response.ok) {
          await response.body?.cancel();
          throw new ModelError('UPSTREAM_HTTP', response.status);
        }
        const message = await readCompletion(response);
        connection = 'available';
        return message;
      } catch (cause) {
        if (signal?.aborted) throw new ModelError('CANCELLED');
        const error = budget.aborted ? new ModelError('TIMEOUT')
          : cause instanceof ModelError ? cause : new ModelError('UNREACHABLE');
        if (attempt < retries && error.status >= 500) continue;
        connection = error.status ? `http-${error.status}` : error.code.toLowerCase();
        throw error;
      }
    }
  }

  async function completeWithTools(messages, tools, { signal } = {}) {
    if (!url) throw new ModelError('NOT_CONFIGURED');
    const budget = AbortSignal.timeout(timeout);
    if (toolMode !== 'json') {
      try {
        const message = await complete(messages, { tools, signal, budget });
        if (message.tool_calls?.length || message.content?.trim() === 'unknown') return message;
        if (toolMode === 'native') throw new ModelError('NO_NATIVE_TOOL_CALL');
        if (message.content?.trim().startsWith('{')) return message;
      } catch (error) {
        if (toolMode !== 'auto' || ![400, 422].includes(error.status)) throw error;
      }
    }
    const instructions = `Return exactly {"name":"tool_name","arguments":{}} or unknown. Allowed functions: ${JSON.stringify(tools.map(tool => tool.function))}`;
    const first = messages[0];
    const prompt = first?.role === 'system'
      ? [{ ...first, content: `${first.content}\n${instructions}` }, ...messages.slice(1)]
      : [{ role: 'system', content: instructions }, ...messages];
    const message = await complete(prompt, { signal, budget });
    if (message.tool_calls?.length) throw new ModelError('UNEXPECTED_NATIVE_TOOL_CALL');
    return { content: message.content };
  }

  return {
    status, complete, completeWithTools,
    async checkConnection(options) {
      if (url) await complete([{ role: 'user', content: 'Reply OK.' }], options).catch(() => undefined);
      return status();
    },
  };
}
