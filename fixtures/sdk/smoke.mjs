/**
 * Official-SDK smoke tests for the standalone proxy.
 *
 * These run the real `openai` and `@anthropic-ai/sdk` clients against the real
 * proxy and a loopback upstream stub. The goal is client compatibility, not
 * protocol reimplementation: every assertion is something a published SDK
 * exposes after parsing the proxy's bytes.
 *
 * Run from this directory after `npm ci`:
 *   node --test smoke.mjs
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import OpenAI from 'openai';
import Anthropic from '@anthropic-ai/sdk';
import { resolveConfig } from '../../proxy/config.mjs';
import { createProxyServer } from '../../proxy/server.mjs';
import { CredentialManager } from '../../proxy/auth.mjs';
import { nullLogger } from '../../proxy/log.mjs';

const SECRET = 'sdk-smoke-upstream-key';
const MODEL = 'mistral-large-4-0';

function sse(payload) {
  return `data: ${JSON.stringify(payload)}\n\n`;
}

function chunk(payload) {
  return {
    id: 'chatcmpl-smoke',
    object: 'chat.completion.chunk',
    created: 1_700_000_000,
    model: MODEL,
    ...payload,
  };
}

const FINISH_STOP = chunk({ choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] });
const FINISH_TOOL = chunk({ choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }] });
const FINISH_LENGTH = chunk({ choices: [{ index: 0, delta: {}, finish_reason: 'model_length' }] });
const USAGE = {
  prompt_tokens: 11,
  completion_tokens: 7,
  total_tokens: 18,
  prompt_tokens_details: { cached_tokens: 4 },
  completion_tokens_details: { reasoning_tokens: 2 },
};

function writeFrames(res, frames) {
  res.writeHead(200, { 'content-type': 'text/event-stream' });
  for (const frame of frames) res.write(frame);
  res.end();
}

async function startUpstream(t, handler) {
  const requests = [];
  const server = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const piece of req) chunks.push(piece);
    const text = Buffer.concat(chunks).toString('utf8');
    let body;
    try {
      body = text === '' ? undefined : JSON.parse(text);
    } catch {
      body = undefined;
    }
    const record = { method: req.method, url: req.url, headers: req.headers, body, text };
    requests.push(record);
    try {
      await handler(record, res);
    } catch {
      res.destroy();
    }
  });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  t.after(() => new Promise((resolve) => {
    server.closeAllConnections?.();
    server.close(() => resolve());
  }));
  const { port } = server.address();
  return { url: `http://127.0.0.1:${port}`, requests };
}

async function startProxy(t, upstreamUrl) {
  const dir = mkdtempSync(join(tmpdir(), 'mistral-vibe-sdk-smoke-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const config = resolveConfig({
    dataDir: dir,
    apiKey: SECRET,
    upstream: upstreamUrl,
    logLevel: 'error',
  }, { env: {}, platform: 'linux', home: dir });
  const credentials = new CredentialManager({ config, logger: nullLogger() });
  const server = createProxyServer({ config, logger: nullLogger(), credentials });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  t.after(() => new Promise((resolve) => {
    server.closeAllConnections?.();
    server.close(() => resolve());
  }));
  const { port } = server.address();
  return `http://127.0.0.1:${port}/v1`;
}

function openai(baseURL) {
  return new OpenAI({ apiKey: 'sk-smoke', baseURL, maxRetries: 0 });
}

function anthropic(baseURL) {
  return new Anthropic({ apiKey: 'sk-ant-smoke', baseURL, maxRetries: 0 });
}

test('openai chat: streamed text carries finish reason and usage', async (t) => {
  const upstream = await startUpstream(t, (_request, res) => {
    writeFrames(res, [
      sse(chunk({ choices: [{ index: 0, delta: { role: 'assistant', content: 'Hel' }, finish_reason: null }] })),
      sse(chunk({ choices: [{ index: 0, delta: { content: [{ type: 'text', text: 'lo' }] }, finish_reason: null }] })),
      sse({ ...FINISH_STOP, usage: USAGE }),
      'data: [DONE]\n\n',
    ]);
  });
  const client = openai(await startProxy(t, upstream.url));

  const stream = client.chat.completions.stream({
    model: MODEL,
    messages: [{ role: 'user', content: 'say hello' }],
    stream_options: { include_usage: true },
  });
  const text = [];
  let usage;
  for await (const part of stream) {
    const delta = part.choices[0]?.delta;
    if (typeof delta?.content === 'string') text.push(delta.content);
    if (part.usage) usage = part.usage;
  }
  const completion = await stream.finalChatCompletion();

  assert.equal(text.join(''), 'Hello');
  assert.equal(completion.choices[0].finish_reason, 'stop');
  assert.equal(usage.prompt_tokens, 11);
  assert.equal(usage.completion_tokens, 7);
  assert.equal(usage.prompt_tokens_details.cached_tokens, 4);
  assert.equal(usage.completion_tokens_details.reasoning_tokens, 2);

  const sent = upstream.requests.find((request) => request.method === 'POST');
  assert.equal(sent.body.model, MODEL);
  assert.equal(sent.body.temperature, 1);
  assert.equal(sent.body.stream, true);
  assert.equal(sent.body.metadata.client_name, 'vibe_client');
  assert.equal(sent.body.metadata.call_source, 'vibe_code');
});

test('openai chat: top_p is forwarded and an invalid value is refused', async (t) => {
  const upstream = await startUpstream(t, (_request, res) => {
    writeFrames(res, [
      sse(chunk({ choices: [{ index: 0, delta: { role: 'assistant', content: 'ok' }, finish_reason: null }] })),
      sse(FINISH_STOP),
      'data: [DONE]\n\n',
    ]);
  });
  const client = openai(await startProxy(t, upstream.url));

  const completion = await client.chat.completions.create({
    model: MODEL,
    messages: [{ role: 'user', content: 'hi' }],
    top_p: 0.9,
  });
  assert.equal(completion.choices[0].message.content, 'ok');
  assert.equal(upstream.requests.at(-1).body.top_p, 0.9);

  await assert.rejects(
    () => client.chat.completions.create({ model: MODEL, messages: [{ role: 'user', content: 'hi' }], top_p: 2 }),
    (error) => {
      assert.equal(error.status, 400);
      return true;
    },
  );
  assert.equal(upstream.requests.filter((request) => request.method === 'POST').length, 1);
});

test('openai chat: fragmented interleaved tool calls assemble through the SDK', async (t) => {
  const upstream = await startUpstream(t, (_request, res) => {
    writeFrames(res, [
      sse(chunk({ choices: [{ index: 0, delta: { role: 'assistant' }, finish_reason: null }] })),
      sse(chunk({
        choices: [{
          index: 0,
          delta: {
            tool_calls: [
              { index: 0, id: 'call_weather', type: 'function', function: { name: 'get_weather', arguments: '{"ci' } },
              { index: 1, id: 'call_time', type: 'function', function: { name: 'get_time', arguments: '{"zo' } },
            ],
          },
          finish_reason: null,
        }],
      })),
      sse(chunk({
        choices: [{
          index: 0,
          delta: {
            tool_calls: [
              { index: 1, function: { arguments: 'ne":"UTC"}' } },
              { index: 0, function: { arguments: 'ty":"Paris"}' } },
            ],
          },
          finish_reason: null,
        }],
      })),
      sse({ ...FINISH_TOOL, usage: USAGE }),
      'data: [DONE]\n\n',
    ]);
  });
  const client = openai(await startProxy(t, upstream.url));

  const stream = client.chat.completions.stream({
    model: MODEL,
    messages: [{ role: 'user', content: 'weather and time' }],
    tools: [{
      type: 'function',
      function: { name: 'get_weather', parameters: { type: 'object', properties: { city: { type: 'string' } } } },
    }, {
      type: 'function',
      function: { name: 'get_time', parameters: { type: 'object', properties: { zone: { type: 'string' } } } },
    }],
  });
  for await (const _part of stream) { /* drive the accumulator */ }
  const completion = await stream.finalChatCompletion();

  assert.equal(completion.choices[0].finish_reason, 'tool_calls');
  const calls = completion.choices[0].message.tool_calls;
  assert.equal(calls.length, 2);
  assert.deepEqual(calls.map((call) => [call.id, call.function.name, call.function.arguments]), [
    ['call_weather', 'get_weather', '{"city":"Paris"}'],
    ['call_time', 'get_time', '{"zone":"UTC"}'],
  ]);
});

test('openai responses: streamed item order matches the final output order', async (t) => {
  const upstream = await startUpstream(t, (_request, res) => {
    writeFrames(res, [
      // A tool call fragment arrives before any text. The proxy must delay the
      // tool item until its name and arguments are complete.
      sse(chunk({
        choices: [{
          index: 0,
          delta: {
            tool_calls: [{ index: 0, id: 'call_lookup', type: 'function', function: { name: 'lookup', arguments: '{"q":' } }],
          },
          finish_reason: null,
        }],
      })),
      sse(chunk({ choices: [{ index: 0, delta: { content: [{ type: 'thinking', thinking: [{ type: 'text', text: 'Think' }], closed: true }] }, finish_reason: null }] })),
      sse(chunk({ choices: [{ index: 0, delta: { content: 'Checking.' }, finish_reason: null }] })),
      sse(chunk({
        choices: [{
          index: 0,
          delta: { tool_calls: [{ index: 0, function: { arguments: '"smoke"}' } }] },
          finish_reason: null,
        }],
      })),
      sse({ ...FINISH_TOOL, usage: USAGE }),
      'data: [DONE]\n\n',
    ]);
  });
  const client = openai(await startProxy(t, upstream.url));

  const stream = await client.responses.create({
    model: MODEL,
    input: 'look it up',
    tools: [{ type: 'function', name: 'lookup', parameters: { type: 'object', properties: { q: { type: 'string' } } } }],
    stream: true,
  });

  const events = [];
  for await (const event of stream) events.push(event);
  const types = events.map((event) => event.type);
  const completed = events.at(-1);
  assert.equal(completed.type, 'response.completed');

  const added = events.filter((event) => event.type === 'response.output_item.added');
  assert.deepEqual(added.map((event) => [event.output_index, event.item.type]), [
    [0, 'reasoning'],
    [1, 'message'],
    [2, 'function_call'],
  ]);
  assert.ok(types.indexOf('response.output_text.delta') < types.indexOf('response.function_call_arguments.delta'));
  assert.ok(types.indexOf('response.function_call_arguments.delta') < types.indexOf('response.function_call_arguments.done'));
  assert.ok(types.includes('response.output_item.done'));

  // Added items must be snapshots, not aliases of the accumulating item. A
  // final response alone can overwrite duplicates; event payloads cannot.
  assert.equal(added[0].item.summary[0].text, '');
  assert.equal(added[1].item.content[0].text, '');
  assert.equal(added[2].item.arguments, '');
  const reasoningDeltas = events.filter((event) => event.type === 'response.reasoning_summary_text.delta');
  assert.deepEqual(reasoningDeltas.map((event) => event.delta), ['Think']);
  const textDeltas = events.filter((event) => event.type === 'response.output_text.delta');
  assert.deepEqual(textDeltas.map((event) => event.delta), ['Checking.']);

  const output = completed.response.output;
  assert.deepEqual(output.map((item) => item.type), ['reasoning', 'message', 'function_call']);
  for (const event of added) assert.equal(output[event.output_index].type, event.item.type);
  assert.equal(output[0].summary[0].text, reasoningDeltas.map((event) => event.delta).join(''));
  assert.equal(output[1].content[0].text, textDeltas.map((event) => event.delta).join(''));
  assert.equal(completed.response.output_text, 'Checking.');
  assert.equal(output[2].name, 'lookup');
  assert.equal(output[2].arguments, '{"q":"smoke"}');
  assert.equal(completed.response.usage.input_tokens, 11);
  assert.equal(completed.response.usage.output_tokens, 7);
  assert.equal(completed.response.usage.input_tokens_details.cached_tokens, 4);
});

test('openai responses: model_length becomes an incomplete response', async (t) => {
  const upstream = await startUpstream(t, (_request, res) => {
    writeFrames(res, [
      sse(chunk({ choices: [{ index: 0, delta: { content: 'partial' }, finish_reason: null }] })),
      sse({ ...FINISH_LENGTH, usage: USAGE }),
      'data: [DONE]\n\n',
    ]);
  });
  const client = openai(await startProxy(t, upstream.url));

  const stream = await client.responses.create({ model: MODEL, input: 'long', max_output_tokens: 5, stream: true });
  const events = [];
  for await (const event of stream) events.push(event);
  const final = events.at(-1);

  assert.equal(final.type, 'response.incomplete');
  assert.equal(final.response.status, 'incomplete');
  assert.deepEqual(final.response.incomplete_details, { reason: 'max_output_tokens' });
  assert.equal(final.response.output_text, 'partial');
});

test('openai chat: upstream rate limit surfaces as a retryable SDK error', async (t) => {
  const upstream = await startUpstream(t, (_request, res) => {
    res.writeHead(429, { 'content-type': 'application/json', 'retry-after': '2' });
    res.end(JSON.stringify({ error: { message: 'slow down', type: 'rate_limit' } }));
  });
  const client = openai(await startProxy(t, upstream.url));

  await assert.rejects(
    () => client.chat.completions.create({ model: MODEL, messages: [{ role: 'user', content: 'hi' }] }),
    (error) => {
      assert.equal(error.status, 429);
      assert.equal(error.code, 'rate_limit');
      return true;
    },
  );
});

test('anthropic: top_p is forwarded and an invalid value is refused', async (t) => {
  const upstream = await startUpstream(t, (_request, res) => {
    writeFrames(res, [
      sse(chunk({ choices: [{ index: 0, delta: { content: 'ok' }, finish_reason: null }] })),
      sse(FINISH_STOP),
      'data: [DONE]\n\n',
    ]);
  });
  const client = anthropic(await startProxy(t, upstream.url));

  const message = await client.messages.create({
    model: MODEL,
    max_tokens: 8,
    messages: [{ role: 'user', content: 'hi' }],
    top_p: 0.8,
  });
  assert.equal(message.content[0].text, 'ok');
  assert.equal(upstream.requests.at(-1).body.top_p, 0.8);

  await assert.rejects(
    () => client.messages.create({ model: MODEL, max_tokens: 8, messages: [{ role: 'user', content: 'hi' }], top_p: 2 }),
    (error) => {
      assert.equal(error.status, 400);
      return true;
    },
  );
  assert.equal(upstream.requests.filter((request) => request.method === 'POST').length, 1);
});

test('anthropic: fragmented tool_use and usage arrive through the SDK stream', async (t) => {
  const upstream = await startUpstream(t, (_request, res) => {
    writeFrames(res, [
      sse(chunk({ choices: [{ index: 0, delta: { content: [{ type: 'thinking', thinking: [{ type: 'text', text: 'Need two tools' }], closed: true }] }, finish_reason: null }] })),
      sse(chunk({ choices: [{ index: 0, delta: { content: 'Looking up.' }, finish_reason: null }] })),
      // Arguments arrive before the ids and names, which are split and
      // interleaved across two calls. The proxy must buffer names until close.
      sse(chunk({
        choices: [{
          index: 0,
          delta: {
            tool_calls: [
              { index: 0, function: { arguments: '{"ci' } },
              { index: 1, id: 'toolu_b', type: 'function', function: { name: 'get_', arguments: '{"zo' } },
            ],
          },
          finish_reason: null,
        }],
      })),
      sse(chunk({
        choices: [{
          index: 0,
          delta: {
            tool_calls: [
              { index: 1, function: { name: 'time', arguments: 'ne":"UTC"}' } },
              { index: 0, id: 'toolu_a', type: 'function', function: { name: 'get_weather', arguments: 'ty":"Paris"}' } },
            ],
          },
          finish_reason: null,
        }],
      })),
      sse({ ...FINISH_TOOL, usage: USAGE }),
      'data: [DONE]\n\n',
    ]);
  });
  const client = anthropic(await startProxy(t, upstream.url));

  const stream = client.messages.stream({
    model: MODEL,
    max_tokens: 64,
    messages: [{ role: 'user', content: 'weather and time' }],
    tools: [{ name: 'get_weather', input_schema: { type: 'object' } }],
  });
  const message = await stream.finalMessage();

  assert.equal(message.stop_reason, 'tool_use');
  assert.deepEqual(message.content.map((block) => block.type), ['thinking', 'text', 'tool_use', 'tool_use']);
  assert.equal(message.content[0].thinking, 'Need two tools');
  assert.equal(message.content[1].text, 'Looking up.');
  assert.deepEqual(message.content[2].input, { city: 'Paris' });
  assert.deepEqual(message.content[3].input, { zone: 'UTC' });
  assert.equal(message.usage.input_tokens, 7);
  assert.equal(message.usage.output_tokens, 7);
  assert.equal(message.usage.cache_read_input_tokens, 4);
});

test('anthropic: model_length becomes max_tokens', async (t) => {
  const upstream = await startUpstream(t, (_request, res) => {
    writeFrames(res, [
      sse(chunk({ choices: [{ index: 0, delta: { content: 'partial' }, finish_reason: null }] })),
      sse({ ...FINISH_LENGTH, usage: USAGE }),
      'data: [DONE]\n\n',
    ]);
  });
  const client = anthropic(await startProxy(t, upstream.url));

  const message = await client.messages.create({
    model: MODEL,
    max_tokens: 5,
    messages: [{ role: 'user', content: 'long' }],
  });

  assert.equal(message.stop_reason, 'max_tokens');
  assert.equal(message.content[0].text, 'partial');
  assert.equal(message.usage.output_tokens, 7);
});

test('anthropic: upstream 5xx surfaces as an SDK API error', async (t) => {
  const upstream = await startUpstream(t, (_request, res) => {
    res.writeHead(500, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ error: { message: 'upstream exploded', type: 'server_error' } }));
  });
  const client = anthropic(await startProxy(t, upstream.url));

  await assert.rejects(
    () => client.messages.create({ model: MODEL, max_tokens: 8, messages: [{ role: 'user', content: 'hi' }] }),
    (error) => {
      assert.equal(error.status, 502);
      return true;
    },
  );
});
