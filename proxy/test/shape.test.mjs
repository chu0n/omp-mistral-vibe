import test from 'node:test';
import assert from 'node:assert/strict';
import { CATALOG, MODEL_IDS, effectiveMaxOutput, findModel, modelEntry } from '../catalog.mjs';
import {
  ShapeError,
  archOf,
  clampEffort,
  conversationKeyFor,
  metadataBlock,
  platformOf,
  shapeRequest,
  terminalOf,
  turnFieldsFor,
  uuidFromHash,
} from '../shape.mjs';

const SESSION = '11111111-2222-3333-4444-555555555555';
const MODEL = findModel('mistral-large-4-0');

function request(overrides = {}) {
  return {
    model: 'mistral-large-4-0',
    messages: [
      { role: 'system', content: 'you are a test' },
      { role: 'user', content: 'hello' },
    ],
    ...overrides,
  };
}

function shape(overrides = {}, extra = {}) {
  return shapeRequest({
    request: request(overrides),
    model: MODEL,
    sessionId: SESSION,
    shape: 'vibe',
    version: '3.2.1',
    privacy: 'full',
    env: {},
    platform: 'win32',
    arch: 'x64',
    osRelease: '10.0.26300',
    ...extra,
  });
}

test('the metadata block carries the seat-billing identity', () => {
  const { body } = shape();
  assert.equal(body.metadata.client_name, 'vibe_client');
  assert.equal(body.metadata.call_source, 'vibe_code');
  assert.equal(body.metadata.agent_entrypoint, 'cli');
  assert.equal(body.metadata.host_kind, 'local');
  assert.equal(body.metadata.session_id, SESSION);
  assert.equal(body.metadata.call_type, 'main_call');
  assert.match(body.metadata.message_id, /^user-turn-[0-9a-f]{32}-1$/);
  assert.equal(body.metadata.os, 'windows');
  assert.equal(body.metadata.arch, 'amd64');
  assert.equal(body.metadata.os_version, '10.0.26300');
  assert.equal(body.metadata.version, '3.2.1');
});

test('strict privacy drops the machine fingerprint and keeps the billing block', () => {
  const { body } = shape({}, { privacy: 'strict' });
  for (const field of ['os', 'arch', 'os_version', 'terminal_emulator']) {
    assert.equal(body.metadata[field], undefined, field);
  }
  assert.equal(body.metadata.client_name, 'vibe_client');
  assert.equal(body.metadata.call_source, 'vibe_code');
  assert.equal(body.metadata.session_id, SESSION);
});

test('minimal shape sends no metadata, cache key or affinity', () => {
  const { body } = shape({}, { shape: 'minimal' });
  assert.equal(body.metadata, undefined);
  assert.equal(body.prompt_cache_key, undefined);
  assert.equal(body.temperature, 1);
});

test('unknown client keys are dropped and reported by name', () => {
  const { body, dropped } = shape({ store: false, thinking: 'high', foo: 1, safety_identifier: 'x' });
  assert.equal(body.store, undefined);
  assert.equal(body.thinking, undefined);
  assert.equal(body.foo, undefined);
  assert.equal(body.safety_identifier, undefined);
  // `thinking` is consumed as an effort hint, so it is handled rather than dropped.
  assert.deepEqual([...dropped].sort(), ['foo', 'safety_identifier', 'store']);
  assert.equal(body.reasoning_effort, 'high');
});

test('max_completion_tokens becomes max_tokens and temperature defaults to 1', () => {
  const { body } = shape({ max_completion_tokens: 1234 });
  assert.equal(body.max_tokens, 1234);
  assert.equal(body.max_completion_tokens, undefined);
  assert.equal(body.temperature, 1);
  assert.equal(shape({ temperature: 0.2 }).body.temperature, 0.2);
  assert.equal(Object.hasOwn(shape({}).body, 'max_tokens'), false);
});

test('a published model maximum is not sent as a default cap', () => {
  const glm = findModel('zai-glm-5-3');
  const shaped = shapeRequest({
    request: { messages: [{ role: 'user', content: 'hi' }] },
    model: glm,
    sessionId: 'session',
    shape: 'vibe',
    version: '3.2.1',
  });
  assert.equal(Object.hasOwn(shaped.body, 'max_tokens'), false);
  assert.equal(shaped.body.prompt_cache_key, undefined);
});

test('parallel_tool_calls appears only with tools', () => {
  const withoutTools = shape({}).body;
  assert.equal(withoutTools.tools, undefined);
  assert.equal(withoutTools.parallel_tool_calls, undefined);

  const withTools = shape({ tools: [{ type: 'function', function: { name: 'bash', parameters: {} } }] }).body;
  assert.equal(withTools.tools.length, 1);
  assert.equal(withTools.parallel_tool_calls, true);

  const explicit = shape({ tools: [{ type: 'function', function: { name: 'bash' } }], parallel_tool_calls: false }).body;
  assert.equal(explicit.parallel_tool_calls, false);
});

test('tool_choice reaches the upstream body when tools are present', () => {
  const { body, dropped } = shape({
    tools: [{ type: 'function', function: { name: 'bash', parameters: {} } }],
    tool_choice: { type: 'function', function: { name: 'bash' } },
  });
  assert.deepEqual(body.tool_choice, { type: 'function', function: { name: 'bash' } });
  assert.equal(dropped.includes('tool_choice'), false);
});

test('reasoning effort is read from reasoning_effort, reasoning.effort and thinking', () => {
  assert.equal(shape({ reasoning_effort: 'low' }).body.reasoning_effort, 'low');
  assert.equal(shape({ reasoning: { effort: 'high' } }).body.reasoning_effort, 'high');
  assert.equal(shape({ thinking: 'medium' }).body.reasoning_effort, 'medium');
  assert.equal(shape({ reasoning: { effort: 'xhigh' } }).body.reasoning_effort, 'high');
});

test('the effort clamp follows each model ladder and rounds down', () => {
  const large = findModel('mistral-large-4-0');
  const medium = findModel('mistral-medium-latest');
  const glm = findModel('zai-glm-5-3');
  const deepseek = findModel('deepseek-v4-1-flash-1017');

  assert.equal(clampEffort(large, 'minimal'), 'low');
  assert.equal(clampEffort(large, 'medium'), 'medium');
  assert.equal(clampEffort(large, 'xhigh'), 'high');
  assert.equal(clampEffort(large, 'off'), 'low');

  assert.equal(clampEffort(medium, 'minimal'), 'high');
  assert.equal(clampEffort(medium, 'low'), 'high');
  assert.equal(clampEffort(medium, 'off'), 'none');

  assert.equal(clampEffort(glm, 'minimal'), 'low');
  assert.equal(clampEffort(glm, 'medium'), 'low');
  assert.equal(clampEffort(glm, 'xhigh'), 'high');
  assert.equal(clampEffort(glm, 'off'), 'low');

  assert.equal(clampEffort(deepseek, 'xhigh'), 'xhigh');
  assert.equal(clampEffort(deepseek, 'off'), 'none');

  assert.equal(clampEffort(undefined, 'high'), undefined);
});

test('turn fields follow the transcript, not a process clock', () => {
  const messages = [
    { role: 'system', content: 's' },
    { role: 'user', content: 'u1' },
  ];
  const first = turnFieldsFor(messages, SESSION);
  assert.equal(first.call_type, 'main_call');
  assert.equal(first.message_id.endsWith('-1'), true);

  const toolRoundTrip = [...messages, { role: 'assistant', content: '' }, { role: 'tool', content: 'ok' }];
  const second = turnFieldsFor(toolRoundTrip, SESSION);
  assert.equal(second.call_type, 'secondary_call');
  assert.equal(second.message_id, first.message_id);

  const nextTurn = [...toolRoundTrip, { role: 'user', content: 'u2' }];
  const third = turnFieldsFor(nextTurn, SESSION);
  assert.equal(third.call_type, 'main_call');
  assert.notEqual(third.message_id, first.message_id);
  assert.equal(third.message_id.endsWith('-2'), true);
});

test('the conversation key is deterministic and renders as a UUID', () => {
  const messages = [
    { role: 'system', content: 's' },
    { role: 'user', content: [{ type: 'text', text: 'hello' }, { type: 'image_url', image_url: { url: 'x' } }] },
  ];
  const key = conversationKeyFor(messages);
  assert.match(key, /^[0-9a-f]{64}$/);
  assert.equal(conversationKeyFor(messages), key);
  assert.notEqual(conversationKeyFor([...messages, { role: 'user', content: 'another' }]).slice(0, 8), '');
  const uuid = uuidFromHash(key);
  assert.match(uuid, /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);
  assert.equal(uuid, uuidFromHash(key));
});

test('developer messages become system and an empty list is rejected', () => {
  const { body } = shape({ messages: [{ role: 'developer', content: 'd' }] });
  assert.equal(body.messages[0].role, 'system');
  assert.throws(() => shape({ messages: [] }), ShapeError);
  assert.throws(() => shape({ messages: [{ role: 'wizard', content: 'x' }] }), ShapeError);
});

test('parameters that cannot be honoured are rejected instead of silently dropped', () => {
  assert.throws(() => shape({ n: 2 }), (error) => error instanceof ShapeError && error.param === 'n');
  assert.throws(() => shape({ response_format: { type: 'json_object' } }), (error) => error.param === 'response_format');
  assert.throws(() => shape({ logprobs: true }), (error) => error.param === 'logprobs');
  assert.throws(() => shape({ max_tokens: -5 }), (error) => error.param === 'max_tokens');
});

test('Chat sampling controls the proxy cannot honour are rejected, null stays accepted', () => {
  const controls = {
    top_k: 5,
    stop: ['END'],
    presence_penalty: 0.1,
    frequency_penalty: 0.1,
    seed: 7,
    logit_bias: { '1': 1 },
  };
  for (const [key, value] of Object.entries(controls)) {
    assert.throws(
      () => shape({ [key]: value }),
      (error) => error instanceof ShapeError && error.code === 'unsupported_parameter' && error.param === key,
      `${key} must not be dropped silently`,
    );
  }
  for (const key of Object.keys(controls)) {
    assert.doesNotThrow(() => shape({ [key]: null }), `${key}: null is unset`);
  }
});

test('top_p is validated, preserved, and forced to 1 for greedy sampling', () => {
  assert.equal(shape({ top_p: 0.9 }).body.top_p, 0.9);
  assert.equal(shape({ top_p: 0 }).body.top_p, 0);
  assert.equal(shape({ top_p: 1 }).body.top_p, 1);
  assert.equal(Object.hasOwn(shape({}).body, 'top_p'), false);
  assert.equal(Object.hasOwn(shape({ top_p: null }).body, 'top_p'), false);

  for (const top_p of [undefined, null, 0, 0.9, 1]) {
    assert.equal(shape({ temperature: 0, top_p }).body.top_p, 1, `temperature 0 with top_p=${String(top_p)}`);
  }

  for (const top_p of [-0.1, 1.1, Number.NaN, Number.POSITIVE_INFINITY, '0.5', true]) {
    assert.throws(
      () => shape({ top_p }),
      (error) => error instanceof ShapeError && error.param === 'top_p',
      `top_p=${String(top_p)} must be rejected`,
    );
    assert.throws(
      () => shape({ temperature: 0, top_p }),
      (error) => error instanceof ShapeError && error.param === 'top_p',
      `invalid top_p must be rejected even at temperature 0`,
    );
  }
});

test('platform, arch and terminal use the CLI spelling', () => {
  assert.equal(platformOf('win32'), 'windows');
  assert.equal(platformOf('darwin'), 'darwin');
  assert.equal(archOf('x64'), 'amd64');
  assert.equal(archOf('ia32'), '386');
  assert.equal(archOf('arm64'), 'arm64');
  assert.equal(terminalOf({ WT_SESSION: '1' }), 'windows_terminal');
  assert.equal(terminalOf({ TERM_PROGRAM: 'vscode' }), 'vscode');
  assert.equal(terminalOf({}), 'unknown');
  assert.equal(metadataBlock({ sessionId: 's', messageId: 'm', callType: 'main_call', version: '3.2.1', env: {}, platform: 'linux', arch: 'arm64', osRelease: '6.1' }).arch, 'arm64');
});

test('the catalogue exposes unique seat models with ladders and prices', () => {
  assert.equal(new Set(MODEL_IDS).size, MODEL_IDS.length);
  assert.deepEqual(MODEL_IDS, CATALOG.map((model) => model.id));
  const free = modelEntry(findModel('zai-glm-5-3-flash-vibe-free'));
  assert.equal(free.pricing.input, 0);
  assert.equal(free.pricing.output, 0);
  const glm = modelEntry(findModel('zai-glm-5-3'));
  assert.deepEqual(glm.reasoning_effort, ['low', 'high', 'max']);
  assert.equal(glm.max_output_tokens, 128_000);
  assert.equal(glm.context_length, 1_048_576);
  assert.equal(modelEntry(MODEL).max_output_tokens, undefined);
  assert.equal(findModel('Mistral-Large-4-0').id, 'mistral-large-4-0');
  assert.equal(findModel('nope'), undefined);
});

test('preview aliases select only active models and exact IDs win', () => {
  for (const tier of ['flash', 'nano']) {
    const alias = `mistral-5-${tier}`;
    const id = `mistral-5-0-${tier}`;
    const model = findModel(alias);
    assert.equal(model.id, id);
    assert.equal(model.vision, true);
    assert.equal(effectiveMaxOutput(model), 256_000);
    assert.deepEqual(model.reasoning, ['low', 'high', 'max']);
    assert.deepEqual(model.pricing, tier === 'flash'
      ? { input: 0.21, output: 0.60, cache_read: 0.025, cache_write: 0 }
      : { input: 0.105, output: 0.30, cache_read: 0.0125, cache_write: 0 });
    for (const [effort, expected] of [['medium', 'low'], ['xhigh', 'high'], ['max', 'max'], ['off', undefined]]) {
      const { body } = shape({ reasoning_effort: effort }, { model });
      assert.equal(body.reasoning_effort, expected);
      assert.equal(Object.hasOwn(body, 'max_tokens'), false);
    }
    assert.equal(findModel(alias, CATALOG.filter((row) => row.id !== id)), undefined);
    const exact = { ...model, id: alias };
    assert.equal(findModel(alias, [model, exact]), exact);
  }
});

test('message objects are whitelisted to the fields the API accepts', () => {
  const plain = shape({ messages: [{ role: 'user', content: 'hi', cache_control: { type: 'ephemeral' }, name: 'x' }] }).body.messages[0];
  assert.deepEqual(Object.keys(plain).sort(), ['content', 'role']);

  const roundTrip = shape({
    messages: [
      { role: 'user', content: 'u' },
      { role: 'assistant', content: null, tool_calls: [{ id: 'c1', type: 'function', function: { name: 'bash', arguments: '{}' } }], refusal: 'x' },
      { role: 'tool', content: 'ok', tool_call_id: 'c1', arbitrary: true },
    ],
  }).body.messages;
  assert.deepEqual(Object.keys(roundTrip[1]).sort(), ['content', 'role', 'tool_calls']);
  assert.deepEqual(Object.keys(roundTrip[2]).sort(), ['content', 'role', 'tool_call_id']);
});

test('an unpriced live model sends no invented output cap', () => {
  const unknown = {
    id: 'new-model',
    name: 'New Model',
    contextWindow: 200_000,
    vision: false,
    maxOutput: undefined,
    reasoning: [],
    pricing: null,
    pricingStatus: 'unknown',
  };
  assert.equal(effectiveMaxOutput(unknown), undefined);
  const shaped = shapeRequest({
    request: { messages: [{ role: 'user', content: 'hi' }] },
    model: unknown,
    sessionId: 'session',
    shape: 'vibe',
    version: '3.2.1',
  });
  assert.equal(Object.hasOwn(shaped.body, 'max_tokens'), false);
  assert.equal(Object.hasOwn(shaped.body, 'reasoning_effort'), false);
  const entry = modelEntry(unknown);
  assert.equal(Object.hasOwn(entry, 'max_output_tokens'), false);
  assert.equal(entry.pricing, null);
  assert.equal(entry.pricing_status, 'unknown');
});
