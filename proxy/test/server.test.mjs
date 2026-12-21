import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { parseArgv, resolveConfig } from '../config.mjs';
import { MODEL_IDS } from '../catalog.mjs';
import { createProxyServer, mapUpstreamError } from '../server.mjs';
import { CredentialManager } from '../auth.mjs';
import { StoreError } from '../store.mjs';
import { createLogger, nullLogger } from '../log.mjs';

const SECRET = 'test-key-not-real';

function configFor(dir, overrides = {}) {
  return resolveConfig({ dataDir: dir, logLevel: 'error', ...overrides }, { env: {}, platform: 'linux', home: dir });
}

async function startProxy(t, overrides = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'mistral-vibe-proxy-server-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const config = configFor(dir, { apiKey: SECRET, ...overrides });
  const logger = nullLogger();
  const credentials = new CredentialManager({ config, logger });
  const server = createProxyServer({ config, logger, credentials });

  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  t.after(() => new Promise((resolve) => {
    server.closeAllConnections?.();
    server.close(() => resolve());
  }));

  const port = server.address().port;
  return { base: `http://127.0.0.1:${port}`, port, server, config };
}

async function startStubQuotaProxy(t, error) {
  const dir = mkdtempSync(join(tmpdir(), 'mistral-vibe-proxy-busy-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const config = configFor(dir, { apiKey: undefined, token: 'test-token' });
  const credentials = {
    quota: async () => {
      throw error;
    },
  };
  const server = createProxyServer({ config, logger: nullLogger(), credentials });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  t.after(() => new Promise((resolve) => {
    server.closeAllConnections?.();
    server.close(() => resolve());
  }));
  const port = server.address().port;

  return { port };
}

async function quotaResponse(port) {
  return fetch(`http://127.0.0.1:${port}/v1/proxy/quota`, {
    headers: { authorization: 'Bearer test-token' },
  });
}

test('a busy credential store answers 503 with retry-after, not 500', async (t) => {
  const busy = new StoreError('Another mistral-vibe-proxy process is refreshing the credential; try again in a moment.');
  busy.code = 'busy';
  const { port } = await startStubQuotaProxy(t, busy);

  const response = await quotaResponse(port);
  assert.equal(response.status, 503);
  assert.equal(response.headers.get('retry-after'), '2');
  const body = await response.json();
  assert.equal(body.error.code, 'credential_busy');
});

test('a corrupt credential store still answers 500, not 503', async (t) => {
  const corrupt = new StoreError('credentials.json is not valid JSON; remove it and sign in again.');
  const { port } = await startStubQuotaProxy(t, corrupt);

  const response = await quotaResponse(port);
  assert.equal(response.status, 500);
  assert.equal(response.headers.get('retry-after'), null);
  const body = await response.json();
  assert.equal(body.error.code, 'credential_unreadable');
});

async function startUpstream(t, handler) {
  const requests = [];
  const server = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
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
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve) => {
    server.closeAllConnections?.();
    server.close(() => resolve());
  }));
  const port = server.address().port;
  return { url: `http://127.0.0.1:${port}`, requests };
}

function sseFrame(payload) {
  return `data: ${JSON.stringify(payload)}\n\n`;
}

function writeSse(res, frames) {
  res.writeHead(200, { 'content-type': 'text/event-stream' });
  for (const frame of frames) res.write(frame);
  res.end();
}

function upstreamFrames() {
  const base = { id: 'up-1', object: 'chat.completion.chunk', created: 1_700_000_000, model: 'mistral-large-4-0' };
  return [
    sseFrame({ ...base, choices: [{ index: 0, delta: { content: [{ type: 'thinking', thinking: [{ type: 'text', text: 'Let me think' }], closed: true }] }, finish_reason: null }] }),
    sseFrame({ ...base, choices: [{ index: 0, delta: { content: [{ type: 'text', text: 'Hello' }] }, finish_reason: null }] }),
    sseFrame({ ...base, choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] }),
    sseFrame({
      ...base,
      choices: [],
      usage: { prompt_tokens: 3, completion_tokens: 2, total_tokens: 5, completion_tokens_details: { reasoning_tokens: 1 } },
    }),
    'data: [DONE]\n\n',
  ];
}

function chatBody(overrides = {}) {
  return {
    model: 'mistral-large-4-0',
    messages: [
      { role: 'system', content: 'be brief' },
      { role: 'user', content: 'reply ok' },
    ],
    ...overrides,
  };
}

test('inference does not follow an upstream redirect', async (t) => {
  const destination = await startUpstream(t, (_request, res) => writeSse(res, upstreamFrames()));
  const upstream = await startUpstream(t, (_request, res) => {
    res.writeHead(307, { location: `${destination.url}/chat/completions` });
    res.end();
  });
  const proxy = await startProxy(t, { upstream: upstream.url });
  const response = await fetch(`${proxy.base}/v1/chat/completions`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(chatBody()),
  });
  assert.equal(response.status, 502);
  await response.json();
  assert.equal(upstream.requests.length, 1);
  assert.equal(destination.requests.length, 0);
});

test('an oversized event sends a stream error without a success marker', async (t) => {
  const upstream = await startUpstream(t, (_request, res) => {
    writeSse(res, [`data: ${'x'.repeat(1024 * 1024)}\n\n`, ...upstreamFrames()]);
  });
  const proxy = await startProxy(t, { upstream: upstream.url });
  const response = await fetch(`${proxy.base}/v1/chat/completions`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(chatBody({ stream: true })),
  });
  assert.equal(response.status, 200);
  const text = await response.text();
  assert.match(text, /upstream_response_too_large/);
  assert.doesNotMatch(text, /\[DONE\]|Hello/);
});

test('a response over the cumulative limit fails even with small events', async (t) => {
  const comment = `: ${'x'.repeat(512 * 1024)}\n\n`;
  const upstream = await startUpstream(t, (_request, res) => {
    writeSse(res, [...Array(32).fill(comment), ...upstreamFrames()]);
  });
  const proxy = await startProxy(t, { upstream: upstream.url });
  const response = await fetch(`${proxy.base}/v1/chat/completions`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(chatBody()),
  });
  assert.equal(response.status, 502);
  assert.equal((await response.json()).error.code, 'upstream_response_too_large');
});

test('healthz answers without a credential and status never leaks the key', async (t) => {
  const proxy = await startProxy(t, {});
  const health = await fetch(`${proxy.base}/healthz`);
  assert.equal(health.status, 200);
  assert.equal((await health.json()).status, 'ok');

  const status = await fetch(`${proxy.base}/v1/proxy/status`);
  const text = await status.text();
  assert.equal(status.status, 200);
  assert.equal(JSON.parse(text).credential.kind, 'key');
  assert.equal(text.includes(SECRET), false);
  assert.equal(text.includes('"shape":"vibe"'), true);
});

test('unknown routes 404 and a wrong method is 405 with Allow', async (t) => {
  const proxy = await startProxy(t, {});
  assert.equal((await fetch(`${proxy.base}/nope`)).status, 404);

  const models = await fetch(`${proxy.base}/v1/models`, { method: 'POST' });
  assert.equal(models.status, 405);
  assert.equal(models.headers.get('allow'), 'GET, HEAD');

  const chat = await fetch(`${proxy.base}/v1/chat/completions`);
  assert.equal(chat.status, 405);
  assert.equal(chat.headers.get('allow'), 'POST');
});

test('a configured client token is required, and healthz stays open', async (t) => {
  const proxy = await startProxy(t, { token: 'client-token-value' });

  assert.equal((await fetch(`${proxy.base}/v1/models`)).status, 401);
  assert.equal((await fetch(`${proxy.base}/v1/models`, { headers: { authorization: 'Bearer wrong-token' } })).status, 401);

  const authorized = await fetch(`${proxy.base}/v1/models`, { headers: { authorization: 'Bearer client-token-value' } });
  assert.equal(authorized.status, 200);
  assert.deepEqual((await authorized.json()).data.map(({ id }) => id).sort(), [...MODEL_IDS].sort());

  assert.equal((await fetch(`${proxy.base}/healthz`)).status, 200);
});

test('an unknown Origin is refused and an allowed one is echoed, never wildcarded', async (t) => {
  const proxy = await startProxy(t, { allowOrigins: ['https://app.example'] });

  assert.equal((await fetch(`${proxy.base}/v1/models`, { headers: { origin: 'https://evil.example' } })).status, 403);

  const allowed = await fetch(`${proxy.base}/v1/models`, { headers: { origin: 'https://app.example' } });
  assert.equal(allowed.status, 200);
  assert.equal(allowed.headers.get('access-control-allow-origin'), 'https://app.example');
  assert.notEqual(allowed.headers.get('access-control-allow-origin'), '*');

  const preflight = await fetch(`${proxy.base}/v1/models`, { method: 'OPTIONS', headers: { origin: 'https://app.example' } });
  assert.equal(preflight.status, 204);
  assert.equal(preflight.headers.get('access-control-allow-methods'), 'GET, POST, OPTIONS');
});

test('a foreign Host header is refused on a loopback bind', async (t) => {
  const proxy = await startProxy(t, {});
  const result = await new Promise((resolve, reject) => {
    const request = http.request(
      { host: '127.0.0.1', port: proxy.port, path: '/healthz', method: 'GET', headers: { host: 'evil.example' }, agent: false },
      (response) => {
        const chunks = [];
        response.on('data', (chunk) => chunks.push(chunk));
        response.on('end', () => resolve({ status: response.statusCode, body: Buffer.concat(chunks).toString('utf8') }));
      },
    );
    request.on('error', reject);
    request.end();
  });
  assert.equal(result.status, 400);
  assert.equal(JSON.parse(result.body).error.code, 'invalid_host');
});

test('a non-loopback anonymous bind is an explicit opt-in and keeps the Origin guard', async (t) => {
  const upstream = await startUpstream(t, (_request, res) => writeSse(res, upstreamFrames()));
  const proxy = await startProxy(t, { host: '0.0.0.0', allowAnonymous: true, upstream: upstream.url });
  assert.equal(proxy.config.loopback, false);
  assert.equal(proxy.config.token, undefined);

  const foreign = await fetch(`${proxy.base}/v1/models`, { headers: { origin: 'https://evil.example' } });
  assert.equal(foreign.status, 403);
  assert.equal((await foreign.json()).error.code, 'origin_not_allowed');

  const local = await fetch(`${proxy.base}/v1/models`);
  assert.equal(local.status, 200);
});

test('a body above the limit is refused with 413', async (t) => {
  const proxy = await startProxy(t, { maxBodyBytes: 64 });
  const response = await fetch(`${proxy.base}/v1/chat/completions`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(chatBody({ messages: [{ role: 'user', content: 'x'.repeat(500) }] })),
  });
  assert.equal(response.status, 413);
});

test('non-JSON content is refused before the body is read', async (t) => {
  const proxy = await startProxy(t, {});
  const response = await fetch(`${proxy.base}/v1/chat/completions`, {
    method: 'POST',
    headers: { 'content-type': 'text/plain' },
    body: 'hello',
  });
  assert.equal(response.status, 415);
});

test('billing errors distinguish named allowances without guessing a charge', async (t) => {
  for (const [body, code, message] of [
    [{ type: 'billing_vibe_budget_exhausted', code: 2303 }, '2303', /Vibe allowance/],
    [{ code: '2304' }, '2304', /Vibe allowance/],
    [{ code: 2303 }, '2303', /API allowance/],
    [{ type: 'billing_api_budget_exhausted' }, 'billing_api_budget_exhausted', /API allowance/],
    [{ code: 'payment_required' }, 'payment_required', /billing reasons/],
  ]) {
    const error = mapUpstreamError(402, JSON.stringify(body), { retryAfter: '5' });
    assert.equal(error.code, code);
    assert.equal(error.retryAfter, '5');
    assert.match(error.message, message);
  }
  assert.equal(mapUpstreamError(402, '<html>').code, 'insufficient_quota');

  const upstream = await startUpstream(t, (_req, res) => {
    res.writeHead(402, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ type: 'billing_vibe_budget_exhausted', code: '2304' }));
  });
  const proxy = await startProxy(t, { upstream: upstream.url });
  for (const path of ['/v1/chat/completions', '/v1/messages']) {
    const response = await fetch(`${proxy.base}${path}`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify(chatBody({ max_tokens: 64, messages: [{ role: 'user', content: 'reply ok' }] })),
    });
    assert.equal(response.status, 402);
    assert.match((await response.json()).error.message, /Vibe allowance/);
  }
});

test('upstream failures keep their real status and code', () => {
  const billing = mapUpstreamError(402, JSON.stringify({ code: 'billing_api_budget_exhausted' }));
  assert.equal(billing.status, 402);
  assert.equal(billing.code, 'billing_api_budget_exhausted');
  assert.equal(billing.type, 'insufficient_quota');

  const schema = mapUpstreamError(
    422,
    JSON.stringify({ detail: [{ loc: ['body', 'thinking'], type: 'extra_forbidden', msg: 'Extra inputs are not permitted' }] }),
  );
  assert.equal(schema.status, 400);
  assert.equal(schema.code, 'upstream_schema_mismatch');
  assert.equal(schema.param, 'thinking');

  const limited = mapUpstreamError(429, '{}', { retryAfter: '12' });
  assert.equal(limited.status, 429);
  assert.equal(limited.retryAfter, '12');

  const outage = mapUpstreamError(520, '<html>cloudflare</html>');
  assert.equal(outage.status, 502);
  assert.equal(outage.code, 'upstream_error');
  assert.equal(outage.message.includes('520'), true);

  const rejected = mapUpstreamError(400, JSON.stringify({ code: 'something' }));
  assert.equal(rejected.status, 400);
  assert.equal(rejected.code, 'upstream_rejected');
});

test('a streaming chat reproduces the shape and translates typed thinking', async (t) => {
  const upstream = await startUpstream(t, (_request, res) => writeSse(res, upstreamFrames()));
  const proxy = await startProxy(t, { upstream: upstream.url });

  const response = await fetch(`${proxy.base}/v1/chat/completions`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(chatBody({ stream: true, stream_options: { include_usage: true } })),
  });
  assert.equal(response.status, 200);
  assert.match(response.headers.get('content-type'), /text\/event-stream/);
  assert.equal(response.headers.get('x-mistral-vibe-proxy-upstream-status'), '200');

  const text = await response.text();
  const payloads = text
    .split('\n\n')
    .filter((frame) => frame.startsWith('data: '))
    .map((frame) => frame.slice(6));

  assert.equal(payloads.filter((payload) => payload === '[DONE]').length, 1);

  const chunks = payloads.filter((payload) => payload !== '[DONE]').map((payload) => JSON.parse(payload));
  const reasoning = chunks.find((chunk) => chunk.choices?.[0]?.delta?.reasoning_content);
  assert.equal(reasoning.choices[0].delta.reasoning_content, 'Let me think');
  const content = chunks.find((chunk) => chunk.choices?.[0]?.delta?.content);
  assert.equal(content.choices[0].delta.content, 'Hello');
  const finish = chunks.find((chunk) => chunk.choices?.[0]?.finish_reason === 'stop');
  assert.ok(finish);
  const usage = chunks.find((chunk) => chunk.usage);
  assert.deepEqual(usage.choices, []);
  assert.equal(usage.usage.completion_tokens_details.reasoning_tokens, 1);

  // The upstream request carried the seat-billing contract.
  assert.equal(upstream.requests.length, 1);
  const recorded = upstream.requests[0];
  assert.equal(recorded.url, '/chat/completions');
  assert.equal(recorded.headers.authorization, `Bearer ${SECRET}`);
  assert.equal(recorded.headers['user-agent'], 'mistral-client-python/Mistral-Vibe/3.2.2');
  assert.equal(recorded.headers['x-affinity'], recorded.body.metadata.session_id);
  assert.equal(recorded.headers.accept, 'text/event-stream');
  assert.equal(recorded.body.model, 'mistral-large-4-0');
  assert.equal(recorded.body.stream, true);
  assert.equal(recorded.body.stream_options, undefined);
  assert.equal(recorded.body.temperature, 1);
  assert.equal(Object.hasOwn(recorded.body, 'max_tokens'), false);
  assert.equal(recorded.body.store, undefined);
  assert.equal(recorded.body.metadata.client_name, 'vibe_client');
  assert.equal(recorded.body.metadata.call_source, 'vibe_code');
  assert.equal(recorded.body.metadata.call_type, 'main_call');
  assert.match(recorded.body.metadata.message_id, /^user-turn-[0-9a-f]{32}-1$/);
  assert.equal(recorded.body.messages[0].role, 'system');
});

test('a non-streaming client gets the same deltas assembled', async (t) => {
  const upstream = await startUpstream(t, (_request, res) => writeSse(res, upstreamFrames()));
  const proxy = await startProxy(t, { upstream: upstream.url });

  const response = await fetch(`${proxy.base}/v1/chat/completions`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(chatBody()),
  });
  assert.equal(response.status, 200);
  assert.match(response.headers.get('content-type'), /application\/json/);

  const completion = await response.json();
  assert.equal(completion.object, 'chat.completion');
  assert.equal(completion.choices[0].message.content, 'Hello');
  assert.equal(completion.choices[0].message.reasoning_content, 'Let me think');
  assert.equal(completion.choices[0].finish_reason, 'stop');
  assert.equal(completion.usage.total_tokens, 5);
});

test('thinking=content folds the reasoning, thinking=off drops it', async (t) => {
  const upstream = await startUpstream(t, (_request, res) => writeSse(res, upstreamFrames()));

  const folded = await startProxy(t, { upstream: upstream.url, thinking: 'content' });
  const foldedBody = await (await fetch(`${folded.base}/v1/chat/completions`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(chatBody()),
  })).json();
  assert.equal(foldedBody.choices[0].message.content, 'Let me thinkHello');
  assert.equal(foldedBody.choices[0].message.reasoning_content, undefined);

  const silent = await startProxy(t, { upstream: upstream.url, thinking: 'off' });
  const silentBody = await (await fetch(`${silent.base}/v1/chat/completions`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(chatBody()),
  })).json();
  assert.equal(silentBody.choices[0].message.content, 'Hello');
  assert.equal(silentBody.choices[0].message.reasoning_content, undefined);
});

test('usage frames are suppressed unless the client asked for them', async (t) => {
  const upstream = await startUpstream(t, (_request, res) => writeSse(res, upstreamFrames()));
  const proxy = await startProxy(t, { upstream: upstream.url });

  const response = await fetch(`${proxy.base}/v1/chat/completions`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(chatBody({ stream: true })),
  });
  const text = await response.text();
  const payloads = text
    .split('\n\n')
    .filter((frame) => frame.startsWith('data: '))
    .map((frame) => frame.slice(6))
    .filter((payload) => payload !== '[DONE]')
    .map((payload) => JSON.parse(payload));

  assert.equal(payloads.some((chunk) => chunk.usage !== undefined), false);
  assert.equal(text.split('data: [DONE]').length - 1, 1);
});

test('an upstream 422 becomes a 400 naming the rejected field', async (t) => {
  const upstream = await startUpstream(t, (_request, res) => {
    res.writeHead(422, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ detail: [{ loc: ['body', 'thinking'], type: 'extra_forbidden', msg: 'Extra inputs are not permitted' }] }));
  });
  const proxy = await startProxy(t, { upstream: upstream.url });

  const response = await fetch(`${proxy.base}/v1/chat/completions`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(chatBody()),
  });
  assert.equal(response.status, 400);
  assert.equal(response.headers.get('x-mistral-vibe-proxy-upstream-status'), '422');

  const body = await response.json();
  assert.equal(body.error.code, 'upstream_schema_mismatch');
  assert.equal(body.error.param, 'thinking');
  assert.equal(JSON.stringify(body).includes(SECRET), false);
});

test('an unknown model lists the available seat ids', async (t) => {
  const proxy = await startProxy(t, {});
  const response = await fetch(`${proxy.base}/v1/chat/completions`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(chatBody({ model: 'gpt-4o' })),
  });
  assert.equal(response.status, 404);
  const body = await response.json();
  assert.equal(body.error.code, 'model_not_found');
  assert.equal(body.error.message.includes('mistral-large-4-0'), true);
});

test('an OIDC credential sends both tenant headers, a static key sends neither', async (t) => {
  const upstream = await startUpstream(t, (_request, res) => writeSse(res, upstreamFrames()));
  const dir = mkdtempSync(join(tmpdir(), 'mistral-vibe-proxy-oidc-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const config = configFor(dir, { upstream: upstream.url });
  const logger = nullLogger();
  const credentials = {
    ensure: async () => ({ kind: 'oidc', bearer: 'oidc-test-token', tenant: { organizationId: 'org-1', workspaceId: 'ws-1' } }),
    status: async () => ({ kind: 'oidc', needsLogin: false, subject: 'user-1', expiresInSeconds: 600, tenantPrefix: 'ws-1' }),
    quota: async () => ({ vibe_budget: { usage_percentage: 1 }, api_budget: {} }),
  };
  const server = createProxyServer({ config, logger, credentials });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve) => {
    server.closeAllConnections?.();
    server.close(() => resolve());
  }));
  const base = `http://127.0.0.1:${server.address().port}`;

  const response = await fetch(`${base}/v1/chat/completions`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(chatBody()),
  });
  assert.equal(response.status, 200);
  await response.text();

  const recorded = upstream.requests[0];
  assert.equal(recorded.headers.authorization, 'Bearer oidc-test-token');
  assert.equal(recorded.headers['x-external-organization-id'], 'org-1');
  assert.equal(recorded.headers['x-external-workspace-id'], 'ws-1');
});

test('shape=minimal sends no Vibe identity at all', async (t) => {
  const upstream = await startUpstream(t, (_request, res) => writeSse(res, upstreamFrames()));
  const proxy = await startProxy(t, { upstream: upstream.url, shape: 'minimal' });

  const response = await fetch(`${proxy.base}/v1/chat/completions`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(chatBody()),
  });
  assert.equal(response.status, 200);
  await response.text();

  const recorded = upstream.requests[0];
  assert.equal(String(recorded.headers['user-agent'] ?? '').startsWith('mistral-client-python/Mistral-Vibe/'), false);
  assert.equal(recorded.headers['x-affinity'], undefined);
  assert.equal(recorded.headers.authorization, `Bearer ${SECRET}`);
  assert.equal(recorded.body.metadata, undefined);
  assert.equal(recorded.body.prompt_cache_key, undefined);
  assert.equal(recorded.body.temperature, 1);
});

test('repeated --allow-origin and --public-host flags reach the config', () => {
  const { options } = parseArgv([
    'serve',
    '--allow-origin', 'https://a.example',
    '--allow-origin', 'https://b.example',
    '--public-host', 'proxy.lan:8790',
  ]);
  const config = resolveConfig(options, { env: {}, platform: 'linux', home: '/tmp' });
  assert.deepEqual(config.allowOrigins, ['https://a.example', 'https://b.example']);
  assert.deepEqual(config.publicHosts, ['proxy.lan:8790']);
});

test('a non-loopback bind without a token is refused', () => {
  assert.throws(
    () => resolveConfig({ host: '0.0.0.0' }, { env: {}, platform: 'linux', home: '/tmp' }),
    /non-loopback/,
  );
  const guarded = resolveConfig({ host: '0.0.0.0', token: 'client-token-value' }, { env: {}, platform: 'linux', home: '/tmp' });
  assert.equal(guarded.loopback, false);
  assert.equal(guarded.token, 'client-token-value');
});

test('a silent upstream stream is closed by the idle watchdog', async (t) => {
  const upstream = await startUpstream(t, (_request, res) => {
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.write(sseFrame({
      id: 'up-1',
      object: 'chat.completion.chunk',
      created: 1_700_000_000,
      model: 'mistral-large-4-0',
      choices: [{ index: 0, delta: { content: [{ type: 'text', text: 'partial' }] }, finish_reason: null }],
    }));
    // Deliberately never ends: the proxy must not wait forever.
  });
  const proxy = await startProxy(t, { upstream: upstream.url, idleTimeoutMs: 100 });

  const response = await fetch(`${proxy.base}/v1/chat/completions`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(chatBody({ stream: true })),
  });
  const text = await response.text();

  assert.equal(text.includes('partial'), true);
  assert.equal(text.includes('upstream_idle_timeout'), true);
  assert.equal(text.split('data: [DONE]').length - 1, 0);
});

test('a blocked downstream write either drains or closes and cancels upstream', async (t) => {
  let cancelled;
  const upstreamClosed = new Promise((resolve) => { cancelled = resolve; });
  const upstream = await startUpstream(t, (_req, res) => {
    const frames = [
      sseFrame({ id: 'up', choices: [{ index: 0, delta: { content: 'hello' }, finish_reason: null }] }),
      sseFrame({ id: 'up', choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] }),
      'data: [DONE]\n\n',
    ];
    if (upstream.requests.length === 1) {
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.on('close', cancelled);
      res.write(frames[0]);
    } else {
      writeSse(res, frames);
    }
  });
  const proxy = await startProxy(t, { upstream: upstream.url, idleTimeoutMs: 100 });
  proxy.server.prependListener('request', (req, res) => {
    if (!req.headers['x-test-drain']) return;
    const write = res.write;
    res.write = function(...args) {
      res.write = write;
      write.apply(this, args);
      if (req.headers['x-test-drain'] === 'yes') queueMicrotask(() => res.emit('drain'));
      return false;
    };
  });
  const request = (drain) => fetch(`${proxy.base}/v1/chat/completions`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-test-drain': drain },
    body: JSON.stringify(chatBody({ stream: true })),
    signal: AbortSignal.timeout(2000),
  });
  const blocked = await request('no');
  await assert.rejects(blocked.text(), (error) => error.name !== 'TimeoutError' && error.name !== 'AbortError');
  await Promise.race([upstreamClosed, delay(500).then(() => assert.fail('upstream did not close'))]);
  const drained = await request('yes');
  assert.match(await drained.text(), /\[DONE\]/);
});

test('an upstream close without a completion marker is reported as truncated', async (t) => {
  const upstream = await startUpstream(t, (_request, res) => {
    writeSse(res, [
      sseFrame({
        id: 'up-1',
        object: 'chat.completion.chunk',
        created: 1_700_000_000,
        model: 'mistral-large-4-0',
        choices: [{ index: 0, delta: { content: [{ type: 'text', text: 'partial' }] }, finish_reason: null }],
      }),
    ]);
  });
  const proxy = await startProxy(t, { upstream: upstream.url });

  const response = await fetch(`${proxy.base}/v1/chat/completions`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(chatBody({ stream: true })),
  });
  const text = await response.text();

  assert.equal(response.status, 200);
  assert.equal(text.includes('partial'), true);
  assert.equal(text.includes('upstream_truncated'), true);
  assert.equal(text.split('data: [DONE]').length - 1, 0);
});

test('a non-streaming client sees an idle upstream as a 504', { timeout: 5_000 }, async (t) => {
  const upstream = await startUpstream(t, (_request, res) => {
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.write(sseFrame({
      id: 'up-1',
      object: 'chat.completion.chunk',
      created: 1_700_000_000,
      model: 'mistral-large-4-0',
      choices: [{ index: 0, delta: { content: [{ type: 'text', text: 'partial' }] }, finish_reason: null }],
    }));
    // Deliberately never ends: the buffered path must still watch for silence.
  });
  const proxy = await startProxy(t, { upstream: upstream.url, idleTimeoutMs: 100 });

  const response = await fetch(`${proxy.base}/v1/chat/completions`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(chatBody()),
  });
  const body = await response.json();

  assert.equal(response.status, 504);
  assert.equal(body.error.code, 'upstream_idle_timeout');
});

test('a non-streaming client sees a truncated upstream as a 502', async (t) => {
  const upstream = await startUpstream(t, (_request, res) => {
    writeSse(res, [
      sseFrame({
        id: 'up-1',
        object: 'chat.completion.chunk',
        created: 1_700_000_000,
        model: 'mistral-large-4-0',
        choices: [{ index: 0, delta: { content: [{ type: 'text', text: 'partial' }] }, finish_reason: null }],
      }),
    ]);
  });
  const proxy = await startProxy(t, { upstream: upstream.url });

  const response = await fetch(`${proxy.base}/v1/chat/completions`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(chatBody()),
  });
  const body = await response.json();

  assert.equal(response.status, 502);
  assert.equal(body.error.code, 'upstream_truncated');
});

test('chat top_p reaches upstream, greedy sampling forces 1, and an invalid value is refused', async (t) => {
  const upstream = await startUpstream(t, (_request, res) => writeSse(res, upstreamFrames()));
  const proxy = await startProxy(t, { upstream: upstream.url });

  const accepted = await fetch(`${proxy.base}/v1/chat/completions`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(chatBody({ top_p: 0.5 })),
  });
  assert.equal(accepted.status, 200);
  await accepted.text();
  assert.equal(upstream.requests.at(-1).body.top_p, 0.5);

  const greedy = await fetch(`${proxy.base}/v1/chat/completions`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(chatBody({ temperature: 0, top_p: 0.5 })),
  });
  assert.equal(greedy.status, 200);
  await greedy.text();
  assert.equal(upstream.requests.at(-1).body.top_p, 1);

  const before = upstream.requests.length;
  const rejected = await fetch(`${proxy.base}/v1/chat/completions`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(chatBody({ top_p: 2 })),
  });
  const body = await rejected.json();
  assert.equal(rejected.status, 400);
  assert.equal(body.error.code, 'invalid_request');
  assert.equal(body.error.param, 'top_p');
  assert.equal(upstream.requests.length, before);
});

test('every public endpoint rejects an invalid top_p before upstream', async (t) => {
  const upstream = await startUpstream(t, (_request, res) => writeSse(res, upstreamFrames()));
  const proxy = await startProxy(t, { upstream: upstream.url });

  const endpoints = [
    ['/v1/chat/completions', chatBody({ top_p: 2 })],
    ['/v1/completions', { model: 'mistral-large-4-0', prompt: 'hi', top_p: 2 }],
    ['/v1/responses', { model: 'mistral-large-4-0', input: 'hi', top_p: 2 }],
    ['/v1/messages', { model: 'mistral-large-4-0', max_tokens: 8, messages: [{ role: 'user', content: 'hi' }], top_p: 2 }],
  ];
  for (const [path, request] of endpoints) {
    const response = await fetch(`${proxy.base}${path}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(request),
    });
    const body = await response.json();
    assert.equal(response.status, 400, `${path} accepted invalid top_p`);
    assert.match(JSON.stringify(body), /top_p/, `${path} reported the wrong parameter`);
  }
  assert.equal(upstream.requests.length, 0);
});

test('a client disconnect aborts the upstream request', async (t) => {
  let markClosed;
  const upstreamClosed = new Promise((resolve) => {
    markClosed = resolve;
  });
  const upstream = await startUpstream(t, (_request, res) => {
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.on('close', () => markClosed('closed'));
    res.write(sseFrame({
      id: 'up-1',
      object: 'chat.completion.chunk',
      created: 1_700_000_000,
      model: 'mistral-large-4-0',
      choices: [{ index: 0, delta: { content: [{ type: 'text', text: 'first' }] }, finish_reason: null }],
    }));
    // Left open on purpose: only the client disconnect should end it.
  });
  const proxy = await startProxy(t, { upstream: upstream.url, idleTimeoutMs: 0 });

  const controller = new AbortController();
  const response = await fetch(`${proxy.base}/v1/chat/completions`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(chatBody({ stream: true })),
    signal: controller.signal,
  });
  const reader = response.body.getReader();
  await reader.read();
  controller.abort();

  const outcome = await Promise.race([upstreamClosed, delay(3_000).then(() => 'timeout')]);
  assert.equal(outcome, 'closed');
});

test('a client disconnect during credential lookup never reaches upstream', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'mistral-vibe-proxy-server-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const upstream = await startUpstream(t, (_request, res) => writeSse(res, upstreamFrames()));
  const config = configFor(dir, { upstream: upstream.url });
  const server = createProxyServer({
    config,
    logger: nullLogger(),
    credentials: {
      ensure: async () => {
        await delay(400);
        return { kind: 'key', bearer: SECRET, tenant: undefined };
      },
      status: async () => ({ kind: 'key' }),
    },
  });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  t.after(() => new Promise((resolve) => {
    server.closeAllConnections?.();
    server.close(() => resolve());
  }));
  const base = `http://127.0.0.1:${server.address().port}`;

  const controller = new AbortController();
  const request = fetch(`${base}/v1/chat/completions`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(chatBody({ stream: true })),
    signal: controller.signal,
  }).catch(() => undefined);
  await delay(60);
  controller.abort();
  await request;
  await delay(500);

  assert.equal(upstream.requests.length, 0);
});

function namedEvents(text) {
  return text
    .split('\n\n')
    .map((frame) => frame.split('\n').find((line) => line.startsWith('data: ')))
    .filter(Boolean)
    .map((line) => JSON.parse(line.slice(6)));
}

test('the Responses endpoint returns a Responses object and a Vibe-shaped upstream request', async (t) => {
  const upstream = await startUpstream(t, (_request, res) => writeSse(res, upstreamFrames()));
  const proxy = await startProxy(t, { upstream: upstream.url });

  const response = await fetch(`${proxy.base}/v1/responses`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      model: 'mistral-large-4-0',
      instructions: 'be brief',
      input: [{ role: 'user', content: [{ type: 'input_text', text: 'reply ok' }] }],
    }),
  });
  assert.equal(response.status, 200);
  const body = await response.json();
  assert.equal(body.object, 'response');
  assert.equal(body.output_text, 'Hello');
  assert.deepEqual(body.output.map((item) => item.type), ['reasoning', 'message']);
  assert.equal(body.usage.total_tokens, 5);

  const recorded = upstream.requests[0];
  assert.equal(recorded.url, '/chat/completions');
  assert.equal(recorded.body.metadata.client_name, 'vibe_client');
  assert.equal(recorded.body.messages[0].content, 'be brief');
  assert.equal(recorded.body.messages[1].content, 'reply ok');
});

test('the Responses stream emits named events and no [DONE] sentinel', async (t) => {
  const upstream = await startUpstream(t, (_request, res) => writeSse(res, upstreamFrames()));
  const proxy = await startProxy(t, { upstream: upstream.url });

  const response = await fetch(`${proxy.base}/v1/responses`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ model: 'mistral-large-4-0', input: 'reply ok', stream: true }),
  });
  assert.equal(response.status, 200);
  const text = await response.text();
  assert.equal(text.includes('data: [DONE]'), false);

  const events = namedEvents(text);
  assert.equal(events[0].type, 'response.created');
  assert.equal(events.some((event) => event.type === 'response.output_text.delta'), true);
  assert.equal(events.at(-1).type, 'response.completed');
  assert.equal(events.at(-1).response.output_text, 'Hello');
});

test('the Anthropic endpoint returns a Message and an Anthropic error envelope', async (t) => {
  const upstream = await startUpstream(t, (_request, res) => writeSse(res, upstreamFrames()));
  const proxy = await startProxy(t, { upstream: upstream.url });

  const response = await fetch(`${proxy.base}/v1/messages`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      model: 'mistral-large-4-0',
      max_tokens: 128,
      system: 'be brief',
      messages: [{ role: 'user', content: 'reply ok' }],
    }),
  });
  assert.equal(response.status, 200);
  const body = await response.json();
  assert.equal(body.type, 'message');
  assert.equal(body.role, 'assistant');
  assert.equal(body.content.some((block) => block.type === 'text' && block.text === 'Hello'), true);
  assert.equal(body.stop_reason, 'end_turn');

  const rejected = await fetch(`${proxy.base}/v1/messages`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ model: 'gpt-4o', max_tokens: 8, messages: [{ role: 'user', content: 'hi' }] }),
  });
  assert.equal(rejected.status, 404);
  const rejectedBody = await rejected.json();
  assert.equal(rejectedBody.type, 'error');
  assert.equal(rejectedBody.error.type, 'invalid_request_error');
});

test('the Anthropic stream emits message_start, text deltas and message_stop', async (t) => {
  const upstream = await startUpstream(t, (_request, res) => writeSse(res, upstreamFrames()));
  const proxy = await startProxy(t, { upstream: upstream.url });

  const response = await fetch(`${proxy.base}/v1/messages`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      model: 'mistral-large-4-0',
      max_tokens: 128,
      messages: [{ role: 'user', content: 'reply ok' }],
      stream: true,
    }),
  });
  assert.equal(response.status, 200);
  const events = namedEvents(await response.text());
  assert.equal(events[0].type, 'message_start');
  assert.equal(events.some((event) => event.type === 'content_block_delta'), true);
  assert.equal(events.some((event) => event.type === 'content_block_delta' && event.delta.type === 'text_delta'), true);
  assert.equal(events.at(-1).type, 'message_stop');
});

test('base paths, x-api-key auth and provider-prefixed model ids work', async (t) => {
  const upstream = await startUpstream(t, (_request, res) => writeSse(res, upstreamFrames()));
  const proxy = await startProxy(t, { upstream: upstream.url, token: 'client-token-value' });

  assert.equal((await fetch(`${proxy.base}/models`)).status, 401);
  assert.equal((await fetch(`${proxy.base}/models`, { headers: { 'x-api-key': 'client-token-value' } })).status, 200);
  assert.equal((await fetch(`${proxy.base}/v1/v1/models`, { headers: { 'x-api-key': 'client-token-value' } })).status, 200);

  const response = await fetch(`${proxy.base}/chat/completions`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-api-key': 'client-token-value' },
    body: JSON.stringify(chatBody({ model: 'mistral-vibe/mistral-large-4-0' })),
  });
  assert.equal(response.status, 200);
  await response.text();
  assert.equal(upstream.requests[0].body.model, 'mistral-large-4-0');
  assert.equal(upstream.requests[0].body.metadata.client_name, 'vibe_client');
});

test('Mistral public aliases resolve to the seat ids', async (t) => {
  const upstream = await startUpstream(t, (_request, res) => writeSse(res, upstreamFrames()));
  const proxy = await startProxy(t, { upstream: upstream.url });

  const aliases = [
    ['mistral-large-latest', 'mistral-large-4-0'],
    ['mistral-5-flash', 'mistral-5-0-flash'],
    ['mistral-5-nano', 'mistral-5-0-nano'],
  ];
  for (const [alias] of aliases) {
    const response = await fetch(`${proxy.base}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(chatBody({ model: alias })),
    });
    assert.equal(response.status, 200);
    await response.text();
  }
  assert.deepEqual(upstream.requests.map(({ body }) => body.model), aliases.map(([, id]) => id));
});

test('the legacy completions endpoint returns a text_completion with the Vibe shape', async (t) => {
  const upstream = await startUpstream(t, (_request, res) => writeSse(res, upstreamFrames()));
  const proxy = await startProxy(t, { upstream: upstream.url });

  const response = await fetch(`${proxy.base}/v1/completions`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ model: 'mistral-large-4-0', prompt: 'reply ok', max_tokens: 16 }),
  });
  assert.equal(response.status, 200);
  const body = await response.json();
  assert.equal(body.object, 'text_completion');
  assert.equal(body.choices[0].text, 'Hello');

  const recorded = upstream.requests[0];
  assert.equal(recorded.body.messages[0].content, 'reply ok');
  assert.equal(recorded.body.metadata.client_name, 'vibe_client');
  assert.equal(recorded.body.max_tokens, 16);
});

test('the legacy completions stream emits text_completion chunks and one [DONE]', async (t) => {
  const upstream = await startUpstream(t, (_request, res) => writeSse(res, upstreamFrames()));
  const proxy = await startProxy(t, { upstream: upstream.url });

  const response = await fetch(`${proxy.base}/v1/completions`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ model: 'mistral-large-4-0', prompt: 'reply ok', stream: true, stream_options: { include_usage: true } }),
  });
  assert.equal(response.status, 200);
  const text = await response.text();
  assert.equal(text.includes('data: [DONE]'), true);

  const chunks = text
    .split('\n\n')
    .filter((frame) => frame.startsWith('data: '))
    .map((frame) => frame.slice(6))
    .filter((payload) => payload !== '[DONE]')
    .map((payload) => JSON.parse(payload));
  assert.equal(chunks.some((chunk) => chunk.choices?.[0]?.text === 'Hello'), true);
  assert.equal(chunks.some((chunk) => chunk.usage?.total_tokens === 5), true);
});

for (const [dialect, path, input] of [
  ['Chat', '/v1/chat/completions', chatBody()],
  ['legacy completions', '/v1/completions', { model: 'mistral-large-4-0', prompt: 'hi' }],
  ['Responses', '/v1/responses', { model: 'mistral-large-4-0', input: 'hi' }],
  ['Anthropic', '/v1/messages', { model: 'mistral-large-4-0', max_tokens: 8, messages: [{ role: 'user', content: 'hi' }] }],
]) {
  for (const stream of [false, true]) {
    test(`${dialect} ${stream ? 'stream' : 'buffer'} fails on an HTTP 200 SSE error`, async (t) => {
      let partial = false;
      const upstream = await startUpstream(t, (_request, res) => {
        writeSse(res, [
          ...(partial ? [sseFrame({ choices: [{ index: 0, delta: { content: 'partial' }, finish_reason: null }] })] : []),
          sseFrame({ error: { message: 'synthetic failure', type: 'api_error' } }),
          sseFrame({ choices: [{ index: 0, delta: { content: 'must not arrive' }, finish_reason: 'stop' }] }),
          'data: [DONE]\n\n',
        ]);
      });
      const proxy = await startProxy(t, { upstream: upstream.url });
      for (partial of [false, true]) {
        const response = await fetch(`${proxy.base}${path}`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ ...input, stream }),
        });
        assert.equal(response.status, stream ? 200 : 502);
        if (!stream) {
          const body = await response.json();
          assert.equal(body.error.type, 'api_error');
          if (dialect === 'Anthropic') assert.equal(body.type, 'error');
          else assert.equal(body.error.code, 'upstream_stream_failed');
          assert.equal(body.choices, undefined);
          assert.equal(body.output, undefined);
          continue;
        }
        const text = await response.text();
        assert.equal(text.includes('[DONE]'), false);
        assert.equal(text.includes('must not arrive'), false);
        const events = namedEvents(text);
        assert.equal(events.some((event) => event.choices?.some((choice) => choice.finish_reason)), false);
        assert.equal(events.some((event) => ['response.completed', 'response.incomplete', 'message_stop', 'message_delta'].includes(event.type)), false);
        if (dialect === 'Responses') {
          assert.equal(events.at(-1).type, 'response.failed');
          assert.equal(events.at(-1).response.status, 'failed');
          assert.equal(events.filter((event) => event.type === 'response.output_text.delta').map((event) => event.delta).join(''), partial ? 'partial' : '');
        } else if (dialect === 'Anthropic') {
          assert.equal(events.at(-1).type, 'error');
          assert.equal(events.filter((event) => event.delta?.type === 'text_delta').map((event) => event.delta.text).join(''), partial ? 'partial' : '');
        } else {
          assert.equal(events.at(-1).error.code, 'upstream_stream_failed');
          assert.equal(events.map((event) => event.choices?.[0]?.delta?.content ?? event.choices?.[0]?.text ?? '').join(''), partial ? 'partial' : '');
        }
      }
      assert.equal(upstream.requests.length, 2);
    });
  }
}

test('a stalled upstream error body times out without changing status or retry-after', { timeout: 3_000 }, async (t) => {
  let closed;
  const upstreamClosed = new Promise((resolve) => { closed = resolve; });
  const upstream = await startUpstream(t, (_request, res) => {
    res.on('close', closed);
    res.writeHead(429, { 'content-type': 'application/json', 'retry-after': '7' });
    res.write(JSON.stringify({ error: { code: 'synthetic_rate_limit' } }));
    // Headers and a parseable body arrive, but the body never ends.
  });
  const proxy = await startProxy(t, { upstream: upstream.url, timeoutMs: 100 });
  const response = await fetch(`${proxy.base}/v1/chat/completions`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(chatBody()),
  });
  assert.equal(response.status, 429);
  assert.equal(response.headers.get('retry-after'), '7');
  assert.equal(response.headers.get('x-mistral-vibe-proxy-upstream-status'), '429');
  assert.equal((await response.json()).error.code, 'synthetic_rate_limit');
  await upstreamClosed;
  assert.equal(upstream.requests.length, 1);
});

test('a client disconnect cancels a stalled upstream error body', { timeout: 3_000 }, async (t) => {
  let ready;
  let closed;
  const upstreamReady = new Promise((resolve) => { ready = resolve; });
  const upstreamClosed = new Promise((resolve) => { closed = resolve; });
  const upstream = await startUpstream(t, (_request, res) => {
    res.on('close', closed);
    res.writeHead(503, { 'content-type': 'application/json' });
    res.flushHeaders();
    ready();
  });
  const proxy = await startProxy(t, { upstream: upstream.url, timeoutMs: 0 });
  const request = http.request(`${proxy.base}/v1/chat/completions`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
  });
  request.on('error', () => { });
  request.end(JSON.stringify(chatBody()));
  await upstreamReady;
  request.destroy();
  await upstreamClosed;
  assert.equal(upstream.requests.length, 1);
});

test('an error body over the cap is cancelled and keeps its HTTP classification', { timeout: 3_000 }, async (t) => {
  let closed;
  const upstreamClosed = new Promise((resolve) => { closed = resolve; });
  const upstream = await startUpstream(t, (_request, res) => {
    res.on('close', closed);
    res.writeHead(503, { 'content-type': 'application/json' });
    res.write('x'.repeat(16_384));
  });
  const proxy = await startProxy(t, { upstream: upstream.url });
  const response = await fetch(`${proxy.base}/v1/chat/completions`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(chatBody()),
  });
  assert.equal(response.status, 502);
  assert.equal((await response.json()).error.code, 'upstream_error');
  await upstreamClosed;
});

test('Anthropic clients get Anthropic model and count_tokens shapes', async (t) => {
  const upstream = await startUpstream(t, (_request, res) => writeSse(res, upstreamFrames()));
  const proxy = await startProxy(t, { upstream: upstream.url });

  const models = await fetch(`${proxy.base}/v1/models`, { headers: { 'anthropic-version': '2023-06-01' } });
  assert.equal(models.status, 200);
  const list = await models.json();
  assert.equal(list.has_more, false);
  assert.deepEqual(list.data.map(({ id }) => id).sort(), [...MODEL_IDS].sort());
  assert.equal(list.data[0].type, 'model');
  assert.equal(typeof list.data[0].created_at, 'string');

  const one = await fetch(`${proxy.base}/v1/models/mistral-large-4-0`, { headers: { 'anthropic-version': '2023-06-01' } });
  assert.equal(one.status, 200);
  assert.equal((await one.json()).display_name, 'Mistral Large 4');

  const count = await fetch(`${proxy.base}/v1/messages/count_tokens`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'anthropic-version': '2023-06-01' },
    body: JSON.stringify({
      model: 'mistral-large-4-0',
      messages: [{ role: 'user', content: 'reply ok' }],
    }),
  });
  assert.equal(count.status, 200);
  assert.equal(count.headers.get('x-mistral-vibe-proxy-count'), 'approximate');
  assert.equal((await count.json()).input_tokens > 0, true);
});

test('the logger redacts bearer values, JWT-shaped ids, and registered secrets', () => {
  const lines = [];
  const logger = createLogger({
    level: 'debug',
    format: 'text',
    stream: { write: (line) => lines.push(line) },
    now: () => new Date('2026-01-01T00:00:00Z'),
  });
  logger.addSecret('super-secret-value');
  logger.info('upstream failed', {
    error: 'retry with Bearer abc.def.ghi, key sk-1234567890abcdefgh, or super-secret-value',
  });
  const text = lines.at(-1);
  assert.equal(text.includes('abc.def.ghi'), false);
  assert.equal(text.includes('sk-1234567890abcdefgh'), false);
  assert.equal(text.includes('super-secret-value'), false);
  assert.equal(text.includes('<redacted>'), true);
  assert.equal(text.startsWith('2026-01-01T00:00:00.000Z INFO upstream failed'), true);

  const jsonLines = [];
  const json = createLogger({
    level: 'debug',
    format: 'json',
    stream: { write: (line) => jsonLines.push(line) },
    now: () => new Date('2026-01-01T00:00:00Z'),
  });
  json.warn('token rejected', {
    token: 'eyJhbGciOiJSUzI1NiJ9.eyJzdWIiOiIxMjM0NTYifQ.c2lnbmF0dXJlLXNpZ25hdHVyZQ',
  });
  const record = JSON.parse(jsonLines.at(-1));
  assert.equal(jsonLines.at(-1).includes('eyJhbGciOiJSUzI1NiJ9'), false);
  assert.equal(record.level, 'warn');
  assert.equal(record.event, 'token rejected');

  logger.addSecret('short');
  assert.equal(logger.redact('a short value'), 'a short value');
  assert.equal(logger.redact(''), '');
});
