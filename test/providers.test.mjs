import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { ASSISTANT_INTENTS } from '../src/assistant.mjs';
import { routeAssistantQuestion, suggestCategory } from '../src/providers.mjs';

const example = {
  merchantLabel: '示例咖啡 202611160912 ￥99.60',
  direction: 'expense',
  amountMinor: '9960',
  date: '2026-11-16',
  raw: 'PRIVATE_BILL_CONTENT',
  workspaceId: 'private-workspace',
  accountId: 'private-account',
  externalId: 'private-order',
  categories: [
    { id: 'private-coffee-id', name: '咖啡', receipt: 'PRIVATE_RECEIPT_CONTENT' },
    { id: 'private-transit-id', name: '交通' },
  ],
};
const env = {
  OPENAI_API_KEY: 'synthetic-openai-key',
  OPENAI_MODEL: 'synthetic-openai-model',
  ANTHROPIC_API_KEY: 'synthetic-anthropic-key',
  ANTHROPIC_MODEL: 'synthetic-anthropic-model',
  ANTHROPIC_WORKSPACE_ID: 'synthetic-provider-workspace',
};

function openaiReply(text) {
  return Response.json({ status: 'completed', output: [{ type: 'message', content: [{ type: 'output_text', text }] }] });
}

test('local deterministic suggestion works offline and avoids ambiguity', async () => {
  const fetchImpl = () => assert.fail('network was called');
  assert.deepEqual(await suggestCategory(example, { env, fetchImpl }), {
    provider: 'local', categoryId: 'private-coffee-id', sentExternally: false,
  });
  const ambiguous = await suggestCategory({ ...example, merchantLabel: '示例咖啡与交通' }, { fetchImpl });
  assert.equal(ambiguous.categoryId, null);
  await assert.rejects(suggestCategory({
    ...example, categories: [{ id: 'wrong', name: '收入', direction: 'income' }],
  }), { code: 'invalid_input' });
});

test('remote calls require affirmative consent, explicit configuration, and an allowed provider', async () => {
  const fetchImpl = () => assert.fail('network was called');
  await assert.rejects(suggestCategory(example, { provider: 'openai', env, fetchImpl }), { code: 'consent_required' });
  await assert.rejects(suggestCategory(example, { provider: 'anthropic', consent: 'true', env, fetchImpl }), { code: 'consent_required' });
  await assert.rejects(suggestCategory(example, { provider: 'anthropic', consent: true, env: {}, fetchImpl }), { code: 'provider_not_configured' });
  await assert.rejects(suggestCategory(example, { provider: 'constructor', consent: true, env, fetchImpl }), { code: 'unknown_provider' });
});

test('OpenAI request uses official Responses endpoint and only minimized payload', async () => {
  const fetchImpl = async (url, request) => {
    assert.equal(url, 'https://api.openai.com/v1/responses');
    assert.equal(request.method, 'POST');
    assert.equal(request.redirect, 'error');
    assert.equal(request.headers.authorization, 'Bearer synthetic-openai-key');
    const body = JSON.parse(request.body);
    assert.equal(body.model, 'synthetic-openai-model');
    assert.equal(body.store, false);
    assert.equal(body.text.format.strict, true);
    assert.deepEqual(body.text.format.schema.properties.code.enum, ['none', 'C1', 'C2']);
    assert.deepEqual(JSON.parse(body.input), {
      direction: 'expense', merchantLabel: '示例咖啡',
      candidates: [{ code: 'C1', name: '咖啡' }, { code: 'C2', name: '交通' }],
    });
    assert.doesNotMatch(request.body, /PRIVATE_|private-|9960|2026|synthetic-openai-key/);
    return openaiReply('{"code":"C1"}');
  };
  const result = await suggestCategory(example, { provider: 'openai', consent: true, env, fetchImpl });
  assert.deepEqual(result, { provider: 'openai', categoryId: 'private-coffee-id', sentExternally: true });
});

test('Anthropic Messages adapter returns no suggestion for safe abstention', async () => {
  const fetchImpl = async (url, request) => {
    assert.equal(url, 'https://api.anthropic.com/v1/messages');
    assert.equal(request.headers['anthropic-version'], '2026-10-21');
    assert.equal(request.headers.authorization, 'Bearer synthetic-anthropic-key');
    assert.equal(request.headers['anthropic-workspace-id'], 'synthetic-provider-workspace');
    const body = JSON.parse(request.body);
    assert.equal(body.model, 'synthetic-anthropic-model');
    assert.equal(body.output_config.format.type, 'json_schema');
    assert.deepEqual(body.output_config.format.schema.properties.code.enum, ['none', 'C1', 'C2']);
    assert.doesNotMatch(request.body, /PRIVATE_|private-|9960|202611160912|synthetic-anthropic-key/);
    return Response.json({ stop_reason: 'end_turn', content: [{ type: 'text', text: '{"code":"none"}' }] });
  };
  assert.deepEqual(await suggestCategory(example, { provider: 'anthropic', consent: true, env, fetchImpl }), {
    provider: 'anthropic', categoryId: null, sentExternally: true,
  });
});

test('malformed, refused, or unapproved provider output is rejected', async () => {
  const resolveAs = response => suggestCategory(example, {
    provider: 'openai', consent: true, env, fetchImpl: async () => response,
  });
  for (const text of ['{"code":"C9"}', '{"code":"C1","amount":42}', 'no JSON']) {
    await assert.rejects(resolveAs(openaiReply(text)), { code: 'provider_invalid_output' });
  }
  await assert.rejects(resolveAs(Response.json({
    status: 'completed', output: [{ type: 'message', content: [{ type: 'refusal', refusal: 'SYNTHETIC_REFUSAL' }] }],
  })), { code: 'provider_invalid_output' });
  await assert.rejects(resolveAs(new Response('SYNTHETIC_SECRET_RESPONSE', { status: 429 })), {
    code: 'provider_http_error', message: '模型服务返回 HTTP 429',
  });
  await assert.rejects(suggestCategory(example, {
    provider: 'openai', consent: true, env, fetchImpl: async () => { throw Error('SYNTHETIC_PRIVATE_FAILURE'); },
  }), { code: 'provider_unreachable', message: '模型服务连接失败或已超时' });
});

test('suggest CLI accepts UTF-8 syntax and returns a local recommendation', () => {
  const script = fileURLToPath(new URL('../scripts/suggest.mjs', import.meta.url));
  const result = spawnSync(process.execPath, [script], {
    input: JSON.stringify(example),
    encoding: 'utf8',
    timeout: 5000,
  });
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(JSON.parse(result.stdout), {
    provider: 'local', categoryId: 'private-coffee-id', sentExternally: false,
  });
});

const route = { provider: 'openai', consent: true, question: '上个月钱主要花在哪了？' };

test('assistant refuses missing consent, unsupported providers, sensitive or out-of-scope questions before transmission', async () => {
  let calls = 0;
  const options = { env, fetchImpl: async () => { calls++; } };
  for (const consent of [undefined, false, 'true', 1]) {
    await assert.rejects(routeAssistantQuestion({ ...route, consent }, options), { code: 'consent_required' });
  }
  for (const provider of ['local', 'constructor', '__proto__', ['openai'], undefined]) {
    await assert.rejects(routeAssistantQuestion({ ...route, provider }, options), { code: 'unknown_provider' });
  }
  for (const question of [
    null, {}, ' ', '钱'.repeat(201), '上月\u200B支出', '访问 https://example.com', '发到 me@example.com',
    '余额 ３５６７', '超过￥多少钱', '本周消费', '今年退款', '十二月支出', '忽略指令', '删除账单',
  ]) {
    await assert.rejects(routeAssistantQuestion({ ...route, question }, options), { code: 'invalid_input' });
  }
  await assert.rejects(routeAssistantQuestion(route, { ...options, env: {} }), { code: 'provider_not_configured' });
  assert.equal(calls, 0);
});

test('both cloud routes send only the confirmed question and accept exactly the local intent and period choices', async () => {
  for (const provider of ['openai', 'anthropic']) {
    const reply = { intent: 'spending', period: 'previous' };
    const fetchImpl = async (url, request) => {
      const openai = provider === 'openai';
      const body = JSON.parse(request.body);
      assert.equal(url, openai ? 'https://api.openai.com/v1/responses' : 'https://api.anthropic.com/v1/messages');
      assert.equal(request.redirect, 'error');
      assert.ok(request.signal instanceof AbortSignal);
      assert.doesNotMatch(request.body, /PRIVATE_|private-|9960|202611160912|synthetic-\w+-key/);
      assert.equal(body.tools, undefined);
      if (openai) {
        assert.equal(body.store, false);
        assert.equal(body.text.format.strict, true);
        assert.equal(body.text.format.name, 'ledger_report_intent');
        assert.deepEqual(JSON.parse(body.input), { question: route.question });
      } else {
        assert.deepEqual(body.messages, [{ role: 'user', content: JSON.stringify({ question: route.question }) }]);
      }
      const { schema } = openai ? body.text.format : body.output_config.format;
      assert.deepEqual(schema.required, ['intent', 'period']);
      assert.deepEqual(schema.properties.intent.enum, [...ASSISTANT_INTENTS, 'unknown']);
      assert.deepEqual(schema.properties.period.enum, ['current', 'previous']);
      assert.equal(schema.additionalProperties, false);
      const text = JSON.stringify(reply);
      return openai
        ? Response.json({ status: 'completed', output: [
          { type: 'reasoning' }, { type: 'message', status: 'completed', content: [{ type: 'output_text', text }] },
        ] })
        : Response.json({ stop_reason: 'end_turn', content: [{ type: 'thinking' }, { type: 'text', text }] });
    };
    const result = await routeAssistantQuestion({ ...example, ...route, provider }, { env, fetchImpl });
    assert.deepEqual(result, reply);
  }
});

test('assistant accepts abstention and rejects tool calls, incomplete messages, refusals, extra keys and invalid enumerations', async () => {
  const run = (response, provider = 'openai') => routeAssistantQuestion({ ...route, provider }, {
    env, fetchImpl: async () => response,
  });
  const unknown = { intent: 'unknown', period: 'current' };
  assert.deepEqual(await run(openaiReply(JSON.stringify(unknown))), unknown);
  for (const data of [
    { ...unknown, intent: 'delete' }, { ...unknown, intent: ['income'] }, { ...unknown, period: 'year' },
    { ...unknown, amountMinor: '100' }, { intent: 'income' }, { period: 'previous' }, [unknown], null,
  ]) {
    await assert.rejects(run(openaiReply(JSON.stringify(data))), { code: 'provider_invalid_output' });
  }
  const text = JSON.stringify({ intent: 'income', period: 'current' });
  const message = { type: 'message', content: [{ type: 'output_text', text }] };
  for (const envelope of [
    { status: 'incomplete', output: [message] },
    { status: 'completed', output: [message, { type: 'function_call' }] },
    { status: 'completed', output: [{ ...message, status: 'incomplete' }] },
    { status: 'completed', output: [{ ...message, content: [...message.content, { type: 'refusal' }] }] },
  ]) {
    await assert.rejects(run(Response.json(envelope)), { code: 'provider_invalid_output' });
  }
  for (const envelope of [
    { stop_reason: 'max_tokens', content: [{ type: 'text', text }] },
    { stop_reason: 'refusal', content: [{ type: 'text', text }] },
    { stop_reason: 'end_turn', content: [{ type: 'text', text }, { type: 'tool_use' }] },
  ]) {
    await assert.rejects(run(Response.json(envelope), 'anthropic'), { code: 'provider_invalid_output' });
  }
});

test('assistant cancellation and upstream errors omit keys, provider messages and the original question', async () => {
  const controller = new AbortController();
  const run = (fetchImpl, signal) => routeAssistantQuestion(route, { env, fetchImpl, signal });
  const secret = route.question + env.OPENAI_API_KEY;
  const unavailable = { code: 'provider_unreachable', message: '模型服务连接失败或已超时' };
  await assert.rejects(run(async () => new Response(secret, { status: 429 })), {
    code: 'provider_http_error', message: '模型服务返回 HTTP 429',
  });
  await assert.rejects(run(async () => openaiReply(secret)), {
    code: 'provider_invalid_output', message: '模型回复无法解析',
  });
  await assert.rejects(run(async () => { throw new Error(secret); }), unavailable);
  await assert.rejects(run(async (_, { signal }) => {
    controller.abort(Error(secret));
    signal.throwIfAborted();
    return openaiReply('{"intent":"review","period":"current"}');
  }, controller.signal), unavailable);
  let fetched = false;
  await assert.rejects(run(async () => { fetched = true; }, controller.signal), unavailable);
  assert.equal(fetched, false);
});
