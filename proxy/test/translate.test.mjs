import test from 'node:test';
import assert from 'node:assert/strict';
import {
  createCompletionAccumulator,
  createSseParser,
  formatSse,
  mapFinishReason,
  translateChunk,
  usageChunk,
} from '../translate.mjs';

const MODEL = 'mistral-large-4-0';
const OPTIONS = { model: MODEL, thinking: 'reasoning_content', id: 'chatcmpl-test', created: 1_700_000_000 };

function upstreamChunk(delta, { finish = null, usage, index = 0 } = {}) {
  return {
    id: 'up-1',
    object: 'chat.completion.chunk',
    created: 1_700_000_001,
    model: MODEL,
    choices: [{ index, delta, finish_reason: finish }],
    ...(usage ? { usage } : {}),
  };
}

test('the SSE parser handles one frame per push', () => {
  const parser = createSseParser();
  assert.deepEqual(parser.push('data: {"a":1}\n\n'), ['{"a":1}']);
  assert.deepEqual(parser.push('data: [DONE]\n\n'), ['[DONE]']);
});

test('the SSE parser survives a split anywhere, including inside "data:"', () => {
  const frame = 'data: {"choices":[{"delta":{"content":"hi"}}]}\n\n';
  for (let cut = 1; cut < frame.length; cut += 1) {
    const parser = createSseParser();
    const first = parser.push(frame.slice(0, cut));
    const second = parser.push(frame.slice(cut));
    assert.deepEqual([...first, ...second], [frame.slice(6, -2)], `cut at ${cut}`);
  }
});

test('the SSE parser handles CRLF, multi-line data, comments and several frames', () => {
  const parser = createSseParser();
  assert.deepEqual(parser.push(': keep-alive\r\n\r\n'), []);
  assert.deepEqual(parser.push('data: {"a":\r\ndata: 1}\r\n\r\n'), ['{"a":\n1}']);
  assert.deepEqual(parser.push('data: one\n\ndata: two\n\n'), ['one', 'two']);
  assert.deepEqual(parser.end(), []);
});

test('the SSE parser normalizes mixed line endings one character at a time', () => {
  const parser = createSseParser();
  const frames = [...'data: one\r\ndata: two\r\rdata: three\n\rdata: tail\r']
    .flatMap((char) => parser.push(char));
  assert.deepEqual([...frames, ...parser.end()], ['one\ntwo', 'three', 'tail']);
  assert.deepEqual(parser.push('data: next\n\n'), ['next']);
});

test('the SSE parser flushes a trailing frame with no blank line', () => {
  const parser = createSseParser();
  assert.deepEqual(parser.push('data: tail'), []);
  assert.deepEqual(parser.end(), ['tail']);
  assert.deepEqual(parser.end(), []);
});

test('the event limit handles both a split separator and an unfinished event', () => {
  const event = `data: ${'x'.repeat(1024 * 1024 - 6)}`;
  const parser = createSseParser();
  assert.deepEqual(parser.push(`${event}\r\n\r`), []);
  assert.deepEqual(parser.push('\n'), [event.slice(6)]);

  const unfinished = createSseParser();
  assert.deepEqual(unfinished.push(event), []);
  assert.throws(() => unfinished.push('x'), { code: 'upstream_response_too_large' });
});

test('a thinking part becomes reasoning_content', () => {
  const { chunks, usage } = translateChunk(
    upstreamChunk({ content: [{ type: 'thinking', thinking: [{ type: 'text', text: 'Let me think' }], closed: true }] }),
    OPTIONS,
  );
  assert.equal(chunks.length, 1);
  assert.equal(chunks[0].choices[0].delta.reasoning_content, 'Let me think');
  assert.equal(chunks[0].choices[0].delta.content, undefined);
  assert.equal(chunks[0].object, 'chat.completion.chunk');
  assert.equal(chunks[0].model, MODEL);
  assert.equal(chunks[0].id, 'up-1');
  assert.equal(usage, undefined);
});

test('a text part becomes content and mixed parts split cleanly', () => {
  const text = translateChunk(upstreamChunk({ content: [{ type: 'text', text: 'Hello' }] }), OPTIONS);
  assert.equal(text.chunks[0].choices[0].delta.content, 'Hello');

  const mixed = translateChunk(
    upstreamChunk({
      content: [
        { type: 'thinking', thinking: [{ type: 'text', text: 'reason ' }], closed: false },
        { type: 'text', text: 'answer' },
      ],
    }),
    OPTIONS,
  );
  const delta = mixed.chunks[0].choices[0].delta;
  assert.equal(delta.reasoning_content, 'reason ');
  assert.equal(delta.content, 'answer');
});

test('a string delta passes through unchanged', () => {
  const { chunks } = translateChunk(upstreamChunk({ content: 'plain' }), OPTIONS);
  assert.equal(chunks[0].choices[0].delta.content, 'plain');
  assert.equal(chunks[0].choices[0].delta.reasoning_content, undefined);
});

test('unknown part types are dropped instead of leaking into the answer', () => {
  const { chunks } = translateChunk(
    upstreamChunk({ content: [{ type: 'image_url', image_url: { url: 'x' } }, { type: 'text', text: 'ok' }] }),
    OPTIONS,
  );
  assert.equal(chunks[0].choices[0].delta.content, 'ok');
  assert.equal(JSON.stringify(chunks).includes('image_url'), false);
});

test('thinking mode content folds reasoning into content in order', () => {
  const { chunks } = translateChunk(
    upstreamChunk({ content: [{ type: 'thinking', thinking: [{ type: 'text', text: 'why ' }], closed: false }, { type: 'text', text: 'what' }] }),
    { ...OPTIONS, thinking: 'content' },
  );
  assert.equal(chunks[0].choices[0].delta.content, 'why what');
  assert.equal(chunks[0].choices[0].delta.reasoning_content, undefined);
});

test('thinking mode off drops the reasoning and keeps nothing hollow', () => {
  const onlyThinking = translateChunk(
    upstreamChunk({ content: [{ type: 'thinking', thinking: [{ type: 'text', text: 'secret' }], closed: true }] }),
    { ...OPTIONS, thinking: 'off' },
  );
  assert.deepEqual(onlyThinking.chunks, []);

  const withAnswer = translateChunk(
    upstreamChunk({ content: [{ type: 'thinking', thinking: [{ type: 'text', text: 'secret' }] }, { type: 'text', text: 'ok' }] }),
    { ...OPTIONS, thinking: 'off' },
  );
  assert.equal(withAnswer.chunks[0].choices[0].delta.content, 'ok');
  assert.equal(withAnswer.chunks[0].choices[0].delta.reasoning_content, undefined);
});

test('finish reasons map and empty deltas are skipped', () => {
  assert.equal(mapFinishReason('model_length'), 'length');
  assert.equal(mapFinishReason('stop'), 'stop');
  assert.equal(mapFinishReason(null), undefined);

  const finish = translateChunk(upstreamChunk({}, { finish: 'model_length' }), OPTIONS);
  assert.equal(finish.chunks[0].choices[0].finish_reason, 'length');

  const empty = translateChunk(upstreamChunk({}, { finish: null }), OPTIONS);
  assert.deepEqual(empty.chunks, []);
});

test('usage is normalized, preserved and never attached to a hollow choice', () => {
  const usage = {
    prompt_tokens: 10,
    completion_tokens: 4,
    total_tokens: 14,
    prompt_tokens_details: { cached_tokens: 6 },
    completion_tokens_details: { reasoning_tokens: 2 },
  };
  const translated = translateChunk({
    id: 'up-1',
    created: 1_700_000_001,
    choices: [],
    usage,
  }, OPTIONS);
  assert.deepEqual(translated.chunks, []);
  assert.deepEqual(translated.usage, usage);

  const partial = translateChunk({ choices: [], usage: { prompt_tokens: 1, completion_tokens: 2 } }, OPTIONS);
  assert.equal(partial.usage.total_tokens, 3);

  const chunk = usageChunk({ id: 'chatcmpl-x', model: MODEL, created: 1, usage });
  assert.deepEqual(chunk.choices, []);
  assert.equal(chunk.usage.completion_tokens_details.reasoning_tokens, 2);
});

test('formatSse emits one data line and a blank separator', () => {
  assert.equal(formatSse({ a: 1 }), 'data: {"a":1}\n\n');
});

test('the accumulator merges content, reasoning and streamed tool calls', () => {
  const accumulator = createCompletionAccumulator({ model: MODEL, fallbackId: 'chatcmpl-test', created: 1 });
  accumulator.push(translateChunk(upstreamChunk({ content: [{ type: 'thinking', thinking: [{ type: 'text', text: 'why ' }] }] }), OPTIONS));
  accumulator.push(translateChunk(upstreamChunk({ content: [{ type: 'text', text: 'Hello ' }] }), OPTIONS));
  accumulator.push(translateChunk(upstreamChunk({
    tool_calls: [{ index: 0, id: 'call-1', type: 'function', function: { name: 'bash', arguments: '{"comm' } }],
  }), OPTIONS));
  accumulator.push(translateChunk(upstreamChunk({
    tool_calls: [{ index: 0, function: { arguments: 'and":"echo hi"}' } }],
  }), OPTIONS));
  accumulator.push(translateChunk(upstreamChunk({}, { finish: 'tool_calls' }), OPTIONS));
  accumulator.push(translateChunk({
    choices: [], usage: { prompt_tokens: 3, completion_tokens: 2, total_tokens: 5 },
  }, OPTIONS));

  const result = accumulator.result();
  assert.equal(result.object, 'chat.completion');
  assert.equal(result.model, MODEL);
  assert.equal(result.choices[0].message.content, 'Hello ');
  assert.equal(result.choices[0].message.reasoning_content, 'why ');
  assert.equal(result.choices[0].message.tool_calls.length, 1);
  assert.equal(result.choices[0].message.tool_calls[0].function.name, 'bash');
  assert.equal(result.choices[0].message.tool_calls[0].function.arguments, '{"command":"echo hi"}');
  assert.equal(result.choices[0].finish_reason, 'tool_calls');
  assert.equal(result.usage.total_tokens, 5);
});

test('an empty answer with tool calls uses a null content field', () => {
  const accumulator = createCompletionAccumulator({ model: MODEL, fallbackId: 'chatcmpl-test', created: 1 });
  accumulator.push(translateChunk(upstreamChunk({
    tool_calls: [{ index: 0, id: 'call-1', type: 'function', function: { name: 'bash', arguments: '{}' } }],
  }, { finish: 'tool_calls' }), OPTIONS));
  const result = accumulator.result();
  assert.equal(result.choices[0].message.content, null);
  assert.equal(result.choices[0].finish_reason, 'tool_calls');
});
