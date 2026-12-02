import assert from 'node:assert/strict';
import test from 'node:test';
import { runToolAgent, toolAgentStatus } from '../src/tool-agent.mjs';

const env = {
  SALDO_AGENT_MODE: 'tools',
  SALDO_TOOL_CONTEXT: 'protected',
  SALDO_TOOL_MODEL_BASE_URL: 'http://127.0.0.1:8123/v1/',
  SALDO_TOOL_MODEL: 'mock-model',
};
const endpoint = 'http://127.0.0.1:8123/v1/chat/completions';
const failure = { message: 'Локальный инструментальный агент недоступен.' };

function fixture() {
  return {
    client: { profile: { id: 'toy-company', name: 'Тестовая компания', accounts: ['RAW_ACCOUNT_MARKER'] } },
    state: {
      views: [{
        id: 'toy-view',
        title: 'Тестовая таблица',
        source: 'custom',
        columns: ['Тестовая колонка'],
        rows: [{ id: 'toy-row', cells: ['RAW_ROW_MARKER'] }],
      }],
      audit: [],
    },
    session: { id: 'toy-session', workspaceViewId: 'toy-view', messages: [] },
    text: 'Что записано в тестовой таблице?',
    env,
  };
}

function completion({ content = null, toolCall }) {
  return Response.json({
    id: 'mock-completion',
    object: 'chat.completion',
    model: 'mock-model',
    created: 0,
    choices: [{
      index: 0,
      message: { role: 'assistant', content, ...(toolCall && { tool_calls: [toolCall] }) },
      finish_reason: toolCall ? 'tool_calls' : 'stop',
    }],
  });
}

function call(id, name, input) {
  return { id, type: 'function', function: { name, arguments: JSON.stringify(input) } };
}

function lastToolResult(body, callId) {
  const message = body.messages.findLast(entry => entry.role === 'tool' && entry.tool_call_id === callId);
  return JSON.parse(message.content);
}

test('tool mode requires protected configuration and an explicit literal loopback model URL', async () => {
  const configured = { ...env, SALDO_TOOL_API_KEY: 'mock-secret' };
  assert.deepEqual(toolAgentStatus(configured), {
    enabled: true, configured: true, provider: 'openai-compatible', model: 'mock-model', dataPolicy: 'protected',
  });
  assert.equal(toolAgentStatus({ ...env, SALDO_TOOL_MODEL_BASE_URL: 'https://[::1]:8443/v1' }).configured, true);

  const invalid = [
    { SALDO_AGENT_MODE: '' },
    { SALDO_TOOL_CONTEXT: '' },
    { SALDO_TOOL_MODEL: '  ' },
    ...[
      '', 'https://example.invalid/v1', 'http://localhost/v1', 'http://127.1/v1', 'http://2130706433/v1',
      'http://127.0.0.1.example.invalid/v1', 'http://127.0.0.1@127.0.0.1/v1',
      'http://[::ffff:127.0.0.1]/v1', 'http://127.0.0.1/v1?token=mock-secret', 'http://127.0.0.1/v1#',
      'http://127.0.0.1\\example.invalid/v1', 'file://127.0.0.1/v1',
    ].map(SALDO_TOOL_MODEL_BASE_URL => ({ SALDO_TOOL_MODEL_BASE_URL })),
  ];
  let requests = 0;
  for (const settings of invalid) {
    const invalidEnv = { ...env, ...settings };
    assert.equal(toolAgentStatus(invalidEnv).configured, false);
    await assert.rejects(runToolAgent({
      ...fixture(), env: invalidEnv, fetch: async () => { requests++; },
    }), failure);
  }
  assert.equal(requests, 0);
});

test('SDK feeds actual tool results into later model steps without mutating state', async () => {
  const input = fixture();
  input.session.messages = Array.from({ length: 10 }, (_, index) => ({
    role: index % 2 === 0 ? 'user' : 'assistant',
    content: `previous-${index} ${'x'.repeat(1600)}`,
    card: { secret: 'UNSENT_CARD_MARKER' },
  }));
  input.session.messages.push({ role: 'system', content: 'UNSENT_HISTORY_MARKER' });
  const before = structuredClone(input);
  const requests = [];
  const result = await runToolAgent({
    ...input,
    fetch: async (url, options) => {
      const body = JSON.parse(options.body);
      requests.push({ url, options, body });
      if (requests.length === 1) return completion({ toolCall: call('list-call', 'list_business_views', {}) });
      if (requests.length === 2) {
        const { views } = lastToolResult(body, 'list-call');
        return completion({
          toolCall: call('read-call', 'read_business_view', { viewId: views[0].viewId, limit: 1 }),
        });
      }
      const { title, rows } = lastToolResult(body, 'read-call');
      return completion({ content: `${title}: ${rows[0][0]}.` });
    },
  });

  assert.equal(requests.length, 3);
  for (const { url, options, body } of requests) {
    assert.equal(url, endpoint);
    assert.equal(options.method, 'POST');
    assert.equal(options.redirect, 'error');
    assert.ok(options.signal instanceof AbortSignal);
    assert.equal(new Headers(options.headers).has('Authorization'), false);
    assert.equal(body.model, 'mock-model');
  }
  const initial = requests[0].body;
  const [system, context, ...conversation] = initial.messages;
  assert.equal(system.role, 'system');
  assert.match(system.content, /ненадёжные данные/u);
  assert.match(system.content, /Не утверждай, что платёж отправлен/u);
  assert.equal(context.role, 'user');
  assert.match(context.content, /toy-company.*Тестовая компания.*toy-view.*Тестовая колонка/u);
  assert.deepEqual(conversation, [
    ...input.session.messages.slice(2, 10).map(({ role, content }) => ({ role, content: content.slice(0, 1200) })),
    { role: 'user', content: input.text },
  ]);
  assert.doesNotMatch(JSON.stringify(initial.messages), /RAW_ROW_MARKER|RAW_ACCOUNT_MARKER|UNSENT_/u);
  assert.equal(result.content, 'Тестовая таблица: RAW_ROW_MARKER.');
  assert.equal(result.proposal, null);
  assert.equal(result.card, null);
  assert.deepEqual(result.toolEvents, [
    { step: 1, toolName: 'list_business_views', status: 'ok' },
    { step: 2, toolName: 'read_business_view', status: 'ok' },
  ]);
  assert.deepEqual(input, before);
});

test('tool audit redacts an unknown model-supplied tool name and its payload', async () => {
  let requests = 0;
  const result = await runToolAgent({
    ...fixture(),
    fetch: async () => {
      if (++requests === 1) return completion({ toolCall: call('mock-id', 'mock-secret', { args: 'mock-data' }) });
      return completion({ content: 'Уточните запрос.' });
    },
  });
  assert.deepEqual(result.toolEvents, [{ step: 1, toolName: 'unknown', status: 'error' }]);
  assert.equal(result.proposal, null);
  assert.equal(result.card, null);
});

test('a write request can return a proposal and preview card without changing the workspace', async () => {
  const input = {
    ...fixture(),
    text: 'Создай таблицу «Новая таблица» с колонкой «Тестовая колонка»',
    env: { ...env, SALDO_TOOL_API_KEY: 'mock-secret' },
  };
  const before = structuredClone(input);
  const headers = [];
  const result = await runToolAgent({
    ...input,
    fetch: async (url, options) => {
      assert.equal(url, endpoint);
      headers.push(new Headers(options.headers));
      if (headers.length === 1) {
        return completion({
          toolCall: call('view-call', 'propose_view', { title: 'Новая таблица', columns: ['Тестовая колонка'] }),
        });
      }
      const { proposal } = lastToolResult(JSON.parse(options.body), 'view-call');
      return completion({ content: `${proposal.title}: подтвердите создание в интерфейсе.` });
    },
  });
  assert.equal(headers.length, 2);
  assert.ok(headers.every(headers => headers.get('Authorization') === 'Bearer mock-secret'));
  assert.equal(result.content, 'Новая таблица: подтвердите создание в интерфейсе.');
  assert.equal(result.proposal.stage, 'preview');
  assert.equal(result.card.id, result.proposal.id);
  assert.deepEqual(result.toolEvents, [{ step: 1, toolName: 'propose_view', status: 'ok' }]);
  assert.deepEqual(input, before);
});

test('redirects and provider failures are sanitized and never retried', async () => {
  for (const response of [
    () => Response.redirect('https://example.invalid/mock-secret', 307),
    () => Object.defineProperty(completion({ content: 'unexpected' }), 'url', { value: 'http://127.0.0.1:8123/other' }),
    () => Response.json({ error: { message: 'mock-secret' } }, { status: 503 }),
    () => { throw new Error('mock-secret'); },
  ]) {
    let requests = 0;
    await assert.rejects(runToolAgent({
      ...fixture(),
      env: { ...env, SALDO_TOOL_API_KEY: 'mock-secret' },
      fetch: async () => { requests++; return response(); },
    }), error => {
      assert.equal(error.message, failure.message);
      assert.equal(error.cause, undefined);
      return true;
    });
    assert.equal(requests, 1);
  }
});

test('a provider asking for tools indefinitely stops after six SDK steps', async () => {
  let requests = 0;
  await assert.rejects(runToolAgent({
    ...fixture(),
    fetch: async () => completion({ toolCall: call(`list-${++requests}`, 'list_business_views', {}) }),
  }), failure);
  assert.equal(requests, 6);
});
