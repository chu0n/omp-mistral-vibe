import test from 'node:test';
import assert from 'node:assert/strict';
import {
  anthropicToChat,
  completionRequestToChat,
  completionToMessage,
  completionToResponse,
  completionToText,
  createAnthropicStream,
  createResponsesStream,
  createTextCompletionStream,
  estimateAnthropicInputTokens,
  responsesToChat,
} from '../compat.mjs';

const completion = {
  id: 'chatcmpl-1',
  object: 'chat.completion',
  created: 1_700_000_000,
  model: 'mistral-large-4-0',
  choices: [{
    index: 0,
    message: { role: 'assistant', content: 'Hello', reasoning_content: 'Think' },
    finish_reason: 'stop',
  }],
  usage: { prompt_tokens: 3, completion_tokens: 2, total_tokens: 5 },
};

function ssePayloads(text) {
  return text
    .split('\n\n')
    .map((frame) => frame.split('\n').find((line) => line.startsWith('data: ')))
    .filter(Boolean)
    .map((line) => JSON.parse(line.slice(6)));
}

test('Responses input, tools and reasoning become one Chat request', () => {
  const chat = responsesToChat({
    model: 'mistral-large-4-0',
    instructions: 'be brief',
    input: [{ role: 'user', content: [{ type: 'input_text', text: 'hi' }] }],
    max_output_tokens: 100,
    reasoning: { effort: 'low' },
    tools: [{
      type: 'function',
      name: 'lookup',
      description: 'find a row',
      parameters: { type: 'object', properties: { id: { type: 'string' } } },
    }],
    tool_choice: { type: 'function', name: 'lookup' },
  });

  assert.equal(chat.model, 'mistral-large-4-0');
  assert.deepEqual(chat.messages[0], { role: 'system', content: 'be brief' });
  assert.deepEqual(chat.messages[1], { role: 'user', content: 'hi' });
  assert.equal(chat.max_tokens, 100);
  assert.equal(chat.reasoning_effort, 'low');
  assert.equal(chat.tools[0].function.name, 'lookup');
  assert.deepEqual(chat.tool_choice, { type: 'function', function: { name: 'lookup' } });
});

test('Responses function calls merge and tool output becomes a tool message', () => {
  const chat = responsesToChat({
    model: 'mistral-large-4-0',
    input: [
      { type: 'function_call', call_id: 'call_1', name: 'lookup', arguments: '{"id":1}' },
      { type: 'function_call', call_id: 'call_2', name: 'lookup', arguments: '{"id":2}' },
      { type: 'function_call_output', call_id: 'call_1', output: 'one' },
    ],
  });

  assert.equal(chat.messages.length, 2);
  assert.equal(chat.messages[0].role, 'assistant');
  assert.equal(chat.messages[0].tool_calls.length, 2);
  assert.deepEqual(chat.messages[1], { role: 'tool', tool_call_id: 'call_1', content: 'one' });
});

test('Responses rejects stateful references instead of silently losing context', () => {
  assert.throws(
    () => responsesToChat({ model: 'mistral-large-4-0', input: 'hi', previous_response_id: 'resp_1' }),
    /server-side state/,
  );
});

test('Responses rejects an unknown input content part instead of dropping it', () => {
  assert.throws(
    () => responsesToChat({
      model: 'mistral-large-4-0',
      input: [{ role: 'user', content: [{ type: 'input_text', text: 'hi' }, { type: 'input_audio' }] }],
    }),
    /input_audio.*not supported/,
  );
});

test('Responses carries top_p into Chat and echoes it', () => {
  const chat = responsesToChat({ model: 'mistral-large-4-0', input: 'hi', top_p: 0.1 });
  assert.equal(chat.top_p, 0.1);
  assert.equal(responsesToChat({ model: 'mistral-large-4-0', input: 'hi' }).top_p, undefined);

  const response = completionToResponse(completion, {
    id: 'resp_1',
    model: 'mistral-large-4-0',
    createdAt: 1_700_000_000,
    request: { input: 'hi', top_p: 0.1 },
  });
  assert.equal(response.top_p, 0.1);
  assert.equal(completionToResponse(completion, {
    id: 'resp_2',
    model: 'mistral-large-4-0',
    createdAt: 1_700_000_000,
    request: { input: 'hi', temperature: 0, top_p: 0.1 },
  }).top_p, 1);
});

test('a Chat completion becomes a Responses object with output_text and usage', () => {
  const response = completionToResponse(completion, {
    id: 'resp_1',
    model: 'mistral-large-4-0',
    createdAt: 1_700_000_000,
    request: { input: 'hi' },
  });

  assert.equal(response.object, 'response');
  assert.equal(response.status, 'completed');
  assert.equal(response.output_text, 'Hello');
  assert.deepEqual(response.output.map((item) => item.type), ['reasoning', 'message']);
  assert.equal(response.usage.input_tokens, 3);
  assert.equal(response.usage.output_tokens, 2);
});

test('the Responses stream emits text and a completed response', () => {
  const writer = createResponsesStream({
    id: 'resp_1',
    model: 'mistral-large-4-0',
    createdAt: 1_700_000_000,
    request: { input: 'hi' },
  });
  const events = [...writer.start()];
  events.push(...writer.push({
    chunks: [{ choices: [{ index: 0, delta: { content: 'Hello' }, finish_reason: null }] }],
    usage: { prompt_tokens: 3, completion_tokens: 2, total_tokens: 5 },
  }));
  events.push(...writer.push({ chunks: [{ choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] }] }));
  events.push(...writer.close());

  const types = events.map((event) => event.type);
  assert.deepEqual(types.slice(0, 2), ['response.created', 'response.in_progress']);
  assert.equal(types.includes('response.output_text.delta'), true);
  assert.equal(types.at(-1), 'response.completed');
  const completed = events.at(-1).data.response;
  assert.equal(completed.output_text, 'Hello');
  assert.equal(completed.usage.total_tokens, 5);
});

test('Responses start events snapshot empty nested content while deltas carry each fragment once', () => {
  const writer = createResponsesStream({
    id: 'resp_1',
    model: 'mistral-large-4-0',
    createdAt: 1_700_000_000,
    request: { input: 'hi' },
  });
  const events = [...writer.start()];
  events.push(...writer.push({
    chunks: [{ choices: [{ index: 0, delta: { reasoning_content: 'Think', content: 'Hello' } }] }],
  }));
  events.push(...writer.push({
    chunks: [{ choices: [{ index: 0, delta: { reasoning_content: ' more', content: ' world' }, finish_reason: 'stop' }] }],
  }));
  events.push(...writer.close());

  // Serialise each start event individually after the stream finished, as the
  // HTTP writer does: the nested accumulator must not leak into it.
  const added = events.filter((event) => event.type === 'response.output_item.added');
  const reasoningItem = JSON.parse(JSON.stringify(added.find((event) => event.data.item.type === 'reasoning').data)).item;
  const messageItem = JSON.parse(JSON.stringify(added.find((event) => event.data.item.type === 'message').data)).item;
  assert.deepEqual(reasoningItem.summary, [{ type: 'summary_text', text: '' }]);
  assert.deepEqual(messageItem.content, [{ type: 'output_text', text: '', annotations: [] }]);

  const text = events
    .filter((event) => event.type === 'response.output_text.delta')
    .map((event) => event.data.delta)
    .join('');
  const reasoning = events
    .filter((event) => event.type === 'response.reasoning_summary_text.delta')
    .map((event) => event.data.delta)
    .join('');
  assert.equal(text, 'Hello world');
  assert.equal(reasoning, 'Think more');

  // The completed response also names each fragment once.
  const completed = events.at(-1).data.response;
  assert.equal(completed.output_text, 'Hello world');
  assert.deepEqual(completed.output.find((item) => item.type === 'message').content, [
    { type: 'output_text', text: 'Hello world', annotations: [] },
  ]);
});

test('a length-limited Responses stream ends with response.incomplete', () => {
  const writer = createResponsesStream({
    id: 'resp_1',
    model: 'mistral-large-4-0',
    createdAt: 1_700_000_000,
    request: { input: 'hi' },
  });
  writer.start();
  writer.push({ chunks: [{ choices: [{ index: 0, delta: { content: 'Hello' }, finish_reason: null }] }] });
  writer.push({ chunks: [{ choices: [{ index: 0, delta: {}, finish_reason: 'length' }] }] });
  const events = writer.close();

  assert.equal(events.at(-1).type, 'response.incomplete');
  assert.equal(events.at(-1).data.response.status, 'incomplete');
  assert.deepEqual(events.at(-1).data.response.incomplete_details, { reason: 'max_output_tokens' });
});

test('a streamed Responses function call reports arguments and one completed item', () => {
  const writer = createResponsesStream({
    id: 'resp_1',
    model: 'mistral-large-4-0',
    createdAt: 1_700_000_000,
    request: { input: 'hi' },
  });
  writer.start();
  const events = writer.push({
    chunks: [{
      choices: [{
        index: 0,
        delta: { tool_calls: [{ index: 0, id: 'call_1', function: { name: 'lookup', arguments: '{"id":1}' } }] },
        finish_reason: 'tool_calls',
      }],
    }],
  });
  events.push(...writer.close());

  const types = events.map((event) => event.type);
  assert.equal(types.includes('response.output_item.added'), true);
  assert.equal(types.includes('response.function_call_arguments.delta'), true);
  assert.equal(types.includes('response.function_call_arguments.done'), true);
  assert.equal(types.includes('response.output_item.done'), true);
  assert.equal(events.at(-1).data.response.output[0].type, 'function_call');
});

for (const [label, fragments] of [
  ['name and arguments together', [{ name: 'get_weather', arguments: '{}' }]],
  ['split name', [{ name: 'get_' }, { name: 'weather', arguments: '{}' }]],
  ['arguments before name', [{ arguments: '{' }, { name: 'get_' }, { name: 'weather', arguments: '}' }]],
  ['arguments between name fragments', [{ name: 'get_', arguments: '{' }, { arguments: '}' }, { name: 'weather' }]],
  ['name only until terminal', [{ name: 'get_' }, { name: 'weather' }]],
]) {
  test(`Responses publishes a complete tool name with ${label}`, () => {
    const writer = createResponsesStream({ id: 'resp_1', model: 'mistral-large-4-0', request: {} });
    const events = writer.start();
    for (const fn of fragments) {
      const pushed = writer.push({ chunks: [{ choices: [{ delta: { tool_calls: [{ index: 0, id: 'call_1', function: fn }] } }] }] });
      // Snapshot wire frames: later object mutation cannot repair an already sent name.
      events.push(...JSON.parse(JSON.stringify(pushed)));
      assert.equal(pushed.some((event) => event.data.item?.type === 'function_call'), false);
    }
    events.push(...JSON.parse(JSON.stringify(writer.close())));
    const added = events.find((event) => event.type === 'response.output_item.added');
    assert.equal(added.data.item.name, 'get_weather');
    assert.equal(added.data.item.call_id, 'call_1');
    assert.equal(added.data.item.arguments, '');
    assert.equal(added.data.item.status, 'in_progress');
    const argumentsText = events.filter((event) => event.type === 'response.function_call_arguments.delta').map((event) => event.data.delta).join('');
    assert.equal(argumentsText, label === 'name only until terminal' ? '' : '{}');
    const done = events.find((event) => event.type === 'response.output_item.done');
    assert.equal(done.data.item.name, added.data.item.name);
    assert.equal(done.data.item.arguments, argumentsText);
    assert.ok(events.indexOf(added) < events.findIndex((event) => event.type === 'response.function_call_arguments.done'));
    assert.equal(events.at(-1).data.response.output[0].name, 'get_weather');
  });
}

test('Responses keeps interleaved tool identities, names, arguments and event ordering', () => {
  const writer = createResponsesStream({ id: 'resp_1', model: 'mistral-large-4-0', request: {} });
  const events = writer.start();
  for (const calls of [
    [{ index: 0, function: { arguments: '{"city":' } }, { index: 1, id: 'call_b', function: { name: 'get_' } }],
    [{ index: 1, function: { arguments: '{}' } }, { index: 0, id: 'call_a', function: { name: 'get_' } }],
    [{ index: 0, function: { name: 'weather', arguments: '"Paris"}' } }, { index: 1, function: { name: 'time' } }],
  ]) {
    events.push(...JSON.parse(JSON.stringify(writer.push({ chunks: [{ choices: [{ delta: { tool_calls: calls } }] }] }))));
  }
  events.push(...JSON.parse(JSON.stringify(writer.close())));
  const blocks = new Map();
  for (const { type, data } of events) {
    if (type === 'response.output_item.added') {
      blocks.set(data.output_index, { name: data.item.name, id: data.item.call_id, args: '' });
    } else if (type === 'response.function_call_arguments.delta') {
      assert.ok(blocks.has(data.output_index));
      blocks.get(data.output_index).args += data.delta;
    } else if (type === 'response.output_item.done') {
      const block = blocks.get(data.output_index);
      assert.equal(block.name, data.item.name);
      assert.equal(block.args, data.item.arguments);
    }
  }
  assert.deepEqual([...blocks.values()], [
    { name: 'get_weather', id: 'call_a', args: '{"city":"Paris"}' },
    { name: 'get_time', id: 'call_b', args: '{}' },
  ]);
  assert.deepEqual(events.map((event) => event.data.sequence_number), events.map((_, index) => index));
});

test('Responses publishes indexes in publication order when a tool precedes reasoning and text', () => {
  const writer = createResponsesStream({ id: 'resp_1', model: 'mistral-large-4-0', request: {} });
  const events = writer.start();
  const push = (delta, finish_reason = null) => {
    const pushed = JSON.parse(JSON.stringify(writer.push({ chunks: [{ choices: [{ index: 0, delta, finish_reason }] }] })));
    events.push(...pushed);
    return pushed;
  };

  assert.deepEqual(push({ tool_calls: [{ index: 0, function: { name: 'get_' } }] }), []);
  const reasoningChunk = push({ reasoning_content: 'think', tool_calls: [{ index: 0, function: { name: 'weather', arguments: '{"city":' } }] });
  assert.deepEqual(reasoningChunk.map((event) => event.type), [
    'response.output_item.added',
    'response.reasoning_summary_text.delta',
  ]);
  const textChunk = push({ content: 'Hello', tool_calls: [{ index: 0, id: 'call_1', function: { arguments: '"Paris"}' } }] });
  assert.deepEqual(textChunk.map((event) => event.type), [
    'response.output_item.added',
    'response.content_part.added',
    'response.output_text.delta',
  ]);
  assert.equal(textChunk.some((event) => event.data.item?.type === 'function_call'), false);
  events.push(...JSON.parse(JSON.stringify(writer.close())));

  const added = events.filter((event) => event.type === 'response.output_item.added');
  assert.deepEqual(added.map((event) => event.data.output_index), [0, 1, 2]);
  const response = events.at(-1).data.response;
  assert.deepEqual(response.output.map((item) => item.type), ['reasoning', 'message', 'function_call']);
  assert.equal(response.output_text, 'Hello');
  assert.deepEqual(
    { name: response.output[2].name, call_id: response.output[2].call_id, arguments: response.output[2].arguments },
    { name: 'get_weather', call_id: 'call_1', arguments: '{"city":"Paris"}' },
  );
  for (const event of added) {
    assert.equal(response.output[event.data.output_index].type, event.data.item.type);
  }
});

test('Anthropic messages, images, tool use and tool results become Chat messages', () => {
  const chat = anthropicToChat({
    model: 'mistral-large-4-0',
    max_tokens: 100,
    system: 'be brief',
    thinking: { type: 'enabled', budget_tokens: 4096 },
    messages: [
      {
        role: 'user',
        content: [
          { type: 'text', text: 'hi' },
          { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'abc' } },
        ],
      },
      {
        role: 'assistant',
        content: [
          { type: 'text', text: 'sure' },
          { type: 'tool_use', id: 'toolu_1', name: 'lookup', input: { id: 1 } },
        ],
      },
      { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'toolu_1', content: 'one' }] },
    ],
    tools: [{ name: 'lookup', description: 'find a row', input_schema: { type: 'object' } }],
    tool_choice: { type: 'tool', name: 'lookup' },
  });

  assert.deepEqual(chat.messages[0], { role: 'system', content: 'be brief' });
  assert.equal(chat.messages[1].content[1].type, 'image_url');
  assert.match(chat.messages[1].content[1].image_url.url, /^data:image\/png;base64,abc$/);
  assert.equal(chat.messages[2].tool_calls[0].id, 'toolu_1');
  assert.deepEqual(chat.messages[3], { role: 'tool', tool_call_id: 'toolu_1', content: 'one' });
  assert.equal(chat.reasoning_effort, 'medium');
  assert.deepEqual(chat.tool_choice, { type: 'function', function: { name: 'lookup' } });
});

test('a Chat completion becomes an Anthropic message with text and usage', () => {
  const message = completionToMessage(completion, { id: 'msg_1', model: 'mistral-large-4-0' });

  assert.equal(message.type, 'message');
  assert.equal(message.role, 'assistant');
  assert.equal(message.content[0].type, 'thinking');
  assert.equal(message.content[1].text, 'Hello');
  assert.equal(message.stop_reason, 'end_turn');
  assert.equal(message.usage.input_tokens, 3);
  assert.equal(message.usage.output_tokens, 2);
});

test('the Anthropic stream emits message, text and stop events', () => {
  const writer = createAnthropicStream({ id: 'msg_1', model: 'mistral-large-4-0' });
  const events = [...writer.start()];
  events.push(...writer.push({
    chunks: [{ choices: [{ index: 0, delta: { content: 'Hello' }, finish_reason: 'stop' }] }],
    usage: { prompt_tokens: 3, completion_tokens: 2, total_tokens: 5 },
  }));
  events.push(...writer.close());

  const types = events.map((event) => event.type);
  assert.equal(types[0], 'message_start');
  assert.equal(types.includes('content_block_start'), true);
  assert.equal(types.includes('content_block_delta'), true);
  assert.equal(types.at(-1), 'message_stop');
  const delta = events.find((event) => event.type === 'content_block_delta');
  assert.deepEqual(delta.data.delta, { type: 'text_delta', text: 'Hello' });
});

for (const [label, usage, input, cached, output] of [
  ['cached input', { prompt_tokens: 100, completion_tokens: 5, prompt_tokens_details: { cached_tokens: 40 } }, 60, 40, 5],
  ['all cached', { prompt_tokens: 100, completion_tokens: 5, prompt_tokens_details: { cached_tokens: 100 } }, 0, 100, 5],
  ['cache exceeds total', { prompt_tokens: 10, completion_tokens: 5, prompt_tokens_details: { cached_tokens: 40 } }, 0, 40, 5],
  ['negative buckets', { prompt_tokens: -10, completion_tokens: -5, prompt_tokens_details: { cached_tokens: -4 } }, 0, 0, 0],
  ['missing usage', undefined, 0, 0, 0],
]) {
  test(`Anthropic stream and buffer agree on ${label} token buckets`, () => {
    const message = completionToMessage({ ...completion, usage }, { id: 'msg_1', model: 'mistral-large-4-0' });
    const writer = createAnthropicStream({ id: 'msg_1', model: 'mistral-large-4-0' });
    writer.start();
    writer.push({ usage });
    const finalUsage = writer.close().find((event) => event.type === 'message_delta').data.usage;
    assert.deepEqual(finalUsage, message.usage);
    assert.equal(finalUsage.input_tokens, input);
    assert.equal(finalUsage.cache_read_input_tokens, cached);
    assert.equal(finalUsage.cache_creation_input_tokens, 0);
    assert.equal(finalUsage.output_tokens, output);
  });
}

test('Anthropic streamed tool input is accumulated into one tool_use block', () => {
  const writer = createAnthropicStream({ id: 'msg_1', model: 'mistral-large-4-0' });
  writer.start();
  const events = writer.push({
    chunks: [{
      choices: [{
        index: 0,
        delta: { tool_calls: [{ index: 0, id: 'toolu_1', function: { name: 'lookup', arguments: '{"id":1}' } }] },
        finish_reason: 'tool_calls',
      }],
    }],
  });
  events.push(...writer.close());

  const start = events.find((event) => event.type === 'content_block_start');
  assert.equal(start.data.content_block.type, 'tool_use');
  const delta = events.find((event) => event.type === 'content_block_delta');
  assert.equal(delta.data.delta.type, 'input_json_delta');
});

test('Anthropic waits for a split tool name before starting the block', () => {
  const writer = createAnthropicStream({ id: 'msg_1', model: 'mistral-large-4-0' });
  writer.start();
  const first = writer.push({
    chunks: [{ choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: 'toolu_1', function: { name: 'get_' } }] } }] }],
  });
  const second = writer.push({
    chunks: [{ choices: [{ index: 0, delta: { tool_calls: [{ index: 0, function: { name: 'weather', arguments: '{}' } }] } }] }],
  });
  const start = [...first, ...second, ...writer.close()].find((event) => event.type === 'content_block_start');
  assert.equal(start.data.content_block.name, 'get_weather');
  assert.equal(start.data.content_block.type, 'tool_use');
});

test('Anthropic buffers an args-first tool call until its identity is complete', () => {
  const writer = createAnthropicStream({ id: 'msg_1', model: 'mistral-large-4-0' });
  writer.start();
  const early = writer.push({
    chunks: [{ choices: [{ index: 0, delta: { tool_calls: [{ index: 0, function: { arguments: '{"id":' } }] } }] }],
  });
  const late = writer.push({
    chunks: [{ choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: 'toolu_9', function: { name: 'look' } }] } }] }],
  });
  const rest = writer.push({
    chunks: [{ choices: [{ index: 0, delta: { tool_calls: [{ index: 0, function: { name: 'up', arguments: '1}' } }] } }] }],
  });

  // No block may start while the name is still a fragment.
  assert.equal([...early, ...late, ...rest].some((event) => event.type === 'content_block_start'), false);

  const events = [...early, ...late, ...rest, ...writer.close()];
  const start = events.find((event) => event.type === 'content_block_start');
  assert.equal(start.data.content_block.id, 'toolu_9');
  assert.equal(start.data.content_block.name, 'lookup');
  // The start event carries an empty input; the wire payload must not repeat
  // the complete arguments before the delta that delivers them.
  assert.deepEqual(JSON.parse(JSON.stringify(start.data)).content_block.input, {});
  const delta = events.find((event) => event.type === 'content_block_delta');
  assert.equal(delta.data.delta.type, 'input_json_delta');
  assert.equal(delta.data.delta.partial_json, '{"id":1}');
  const reconstructed = events
    .filter((event) => event.data?.delta?.type === 'input_json_delta')
    .map((event) => event.data.delta.partial_json)
    .join('');
  assert.deepEqual(JSON.parse(reconstructed), { id: 1 });
});

test('Anthropic keeps interleaved fragmented tool identities apart', () => {
  const writer = createAnthropicStream({ id: 'msg_1', model: 'mistral-large-4-0' });
  writer.start();
  writer.push({
    chunks: [{
      choices: [{
        index: 0,
        delta: {
          tool_calls: [
            { index: 0, function: { arguments: '{"q":' } },
            { index: 1, function: { arguments: '{"n":' } },
          ],
        },
      }],
    }],
  });
  writer.push({
    chunks: [{
      choices: [{
        index: 0,
        delta: {
          tool_calls: [
            { index: 1, id: 'toolu_b', function: { name: 'put_' } },
            { index: 0, id: 'toolu_a', function: { name: 'get_' } },
          ],
        },
      }],
    }],
  });
  writer.push({
    chunks: [{
      choices: [{
        index: 0,
        delta: {
          tool_calls: [
            { index: 0, function: { name: 'weather', arguments: '1}' } },
            { index: 1, function: { name: 'thing', arguments: '2}' } },
          ],
        },
        finish_reason: 'tool_calls',
      }],
    }],
  });

  const events = writer.close();
  const starts = events.filter((event) => event.type === 'content_block_start');
  assert.deepEqual(starts.map((event) => event.data.content_block.name), ['get_weather', 'put_thing']);
  assert.deepEqual(starts.map((event) => event.data.content_block.id), ['toolu_a', 'toolu_b']);
  const deltas = events.filter((event) => event.type === 'content_block_delta');
  assert.deepEqual(deltas.map((event) => event.data.delta.partial_json), ['{"q":1}', '{"n":2}']);
});

test('Anthropic start events snapshot empty text and thinking while deltas carry each fragment once', () => {
  const writer = createAnthropicStream({ id: 'msg_1', model: 'mistral-large-4-0' });
  const events = [...writer.start()];
  events.push(...writer.push({
    chunks: [{ choices: [{ index: 0, delta: { reasoning_content: 'Think', content: 'Hello' } }] }],
  }));
  events.push(...writer.push({
    chunks: [{ choices: [{ index: 0, delta: { reasoning_content: ' more', content: ' world' }, finish_reason: 'stop' }] }],
  }));
  events.push(...writer.close());

  const starts = events.filter((event) => event.type === 'content_block_start');
  const textStart = starts.find((event) => event.data.content_block.type === 'text');
  const thinkingStart = starts.find((event) => event.data.content_block.type === 'thinking');
  // Serialise individually, as the HTTP writer does, after the stream finished.
  assert.deepEqual(JSON.parse(JSON.stringify(textStart.data)).content_block, { type: 'text', text: '' });
  assert.deepEqual(JSON.parse(JSON.stringify(thinkingStart.data)).content_block, { type: 'thinking', thinking: '', signature: '' });

  const deltas = events.filter((event) => event.type === 'content_block_delta');
  const text = deltas.filter((event) => event.data.delta.type === 'text_delta').map((event) => event.data.delta.text).join('');
  const thinking = deltas.filter((event) => event.data.delta.type === 'thinking_delta').map((event) => event.data.delta.thinking).join('');
  assert.equal(text, 'Hello world');
  assert.equal(thinking, 'Think more');
});

test('Anthropic rejects a non-positive max_tokens instead of using the 32k default', () => {
  assert.throws(
    () => anthropicToChat({
      model: 'mistral-large-4-0',
      max_tokens: 0,
      messages: [{ role: 'user', content: 'hi' }],
    }),
    /max_tokens must be a positive integer/,
  );
});

test('Anthropic rejects stop_sequences and top_k, and carries top_p', () => {
  const base = { model: 'mistral-large-4-0', max_tokens: 32, messages: [{ role: 'user', content: 'hi' }] };
  assert.throws(() => anthropicToChat({ ...base, stop_sequences: ['END'] }), /stop_sequences is not supported/);
  assert.throws(() => anthropicToChat({ ...base, top_k: 5 }), /top_k is not supported/);
  assert.equal(anthropicToChat({ ...base, top_p: 0.5 }).top_p, 0.5);
  // Absent and null stay accepted: clients send null for "unset".
  assert.doesNotThrow(() => anthropicToChat({ ...base, stop_sequences: null, top_k: null, top_p: null }));
  assert.equal(anthropicToChat({ ...base, top_p: null }).top_p, undefined);
});

test('legacy completions reject parameters that would otherwise vanish', () => {
  const base = { model: 'mistral-large-4-0', prompt: 'hi' };
  for (const [key, value] of [
    ['stop', ['END']],
    ['presence_penalty', 0.1],
    ['frequency_penalty', 0.1],
    ['seed', 7],
    ['logit_bias', { '1': 1 }],
  ]) {
    assert.throws(
      () => completionRequestToChat({ ...base, [key]: value }),
      new RegExp(`${key} is not supported`),
      `${key} must not be dropped silently`,
    );
  }
  assert.doesNotThrow(() => completionRequestToChat({ ...base, stop: null, seed: null }));
  assert.equal(completionRequestToChat({ ...base, top_p: 0.5 }).top_p, 0.5);
});

// Keep the parser helper used above honest about named SSE frames.
test('named SSE frames carry both event and data lines', async () => {
  const { formatNamedSse } = await import('../compat.mjs');
  const frame = formatNamedSse({ type: 'message_start', data: { type: 'message_start' } });
  assert.equal(frame.startsWith('event: message_start\ndata: '), true);
  assert.equal(ssePayloads(frame).length, 1);
});


test('a legacy completion prompt becomes one user chat turn', () => {
  const chat = completionRequestToChat({
    model: 'mistral-large-4-0',
    prompt: 'reply ok',
    max_tokens: 16,
    temperature: 0.2,
  });
  assert.deepEqual(chat.messages, [{ role: 'user', content: 'reply ok' }]);
  assert.equal(chat.max_tokens, 16);
  assert.equal(chat.temperature, 0.2);
});

test('legacy completion output and stream chunks keep the text_completion shape', () => {
  const text = completionToText(completion, { id: 'cmpl_1', model: 'mistral-large-4-0', created: 1_700_000_000 });
  assert.equal(text.object, 'text_completion');
  assert.equal(text.choices[0].text, 'Hello');

  const writer = createTextCompletionStream({ id: 'cmpl_1', model: 'mistral-large-4-0', created: 1_700_000_000 });
  const chunks = writer.push({
    chunks: [{ choices: [{ index: 0, delta: { content: 'Hello' }, finish_reason: 'stop' }] }],
  });
  assert.equal(chunks[0].object, 'text_completion');
  assert.equal(chunks[0].choices[0].text, 'Hello');
  assert.equal(writer.finish()[0].choices[0].finish_reason, 'stop');
});

test('the Anthropic token estimate is positive and conservative', () => {
  const tokens = estimateAnthropicInputTokens({
    system: 'be brief',
    messages: [{ role: 'user', content: 'reply ok' }],
  });
  assert.equal(tokens > 0, true);
  assert.equal(tokens > 'reply ok'.length, true);
});
