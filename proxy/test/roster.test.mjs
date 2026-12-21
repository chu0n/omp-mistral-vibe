import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import http from 'node:http';
import { mkdtempSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { CATALOG } from '../catalog.mjs';
import { createRoster, modelsFromCatalogue, parseCatalogue, reviewedModels } from '../roster.mjs';
import { createProxyServer } from '../server.mjs';
import { resolveConfig } from '../config.mjs';
import { nullLogger } from '../log.mjs';

const live = (over = {}) => ({
  id: 'mistral-large-4-0',
  label: 'Mistral Large 4',
  max_context_length: 1_048_576,
  parameters: { reasoning: ['low', 'medium', 'high'] },
  capabilities: { function_calling: true, vision: true },
  ...over,
});

const json = (payload, status = 200) =>
  new Response(JSON.stringify(payload), { status, headers: { 'content-type': 'application/json' } });

function credential(bearer = 'key-a', tenant) {
  return { kind: 'key', bearer, tenant };
}

function workspace(t) {
  const dir = mkdtempSync(join(tmpdir(), 'mistral-vibe-roster-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

/**
 * Retire key-0, make its file unreadable, overflow the retirement slots, then
 * restore a valid stale roster before the fallback. A retention proven only by
 * absence must not be forgotten.
 */
async function evictionAfterCorruptRetirement(dir, corrupt) {
  const upstream = 'https://api.example/v1';
  const fileFor = (bearer) =>
    join(dir, `model-catalog.${createHash('sha256').update(JSON.stringify([upstream, bearer, undefined, undefined])).digest('hex')}.json`);
  const stale = JSON.stringify({
    at: Date.now(),
    entries: [{ id: 'stale-model', name: 'Stale', contextWindow: 200_000, vision: false }],
    unpriced: [],
  });
  let status = 401;
  let credentialValue = credential('key-0');
  const roster = createRoster({
    upstream,
    dataDir: dir,
    loadCredential: async () => credentialValue,
    fetchImpl: async () => json({ detail: 'no' }, status),
  });

  await roster.refresh();
  const file = fileFor('key-0');
  corrupt(file);
  for (let index = 1; index < 33; index += 1) {
    credentialValue = credential(`key-${index}`);
    await roster.refresh();
  }

  rmSync(file, { recursive: true, force: true });
  writeFileSync(file, stale);
  status = 500;
  credentialValue = credential('key-0');
  await roster.ensureFresh();
  return roster;
}

test('overlapping reads join the first catalogue refresh', async (t) => {
  let release, started;
  const pending = new Promise((resolve) => { release = resolve; });
  const entered = new Promise((resolve) => { started = resolve; });
  let calls = 0;
  const roster = createRoster({
    upstream: 'https://api.example/v1',
    dataDir: workspace(t),
    loadCredential: async () => credential(),
    fetchImpl: async () => { calls++; started(); return pending; },
  });
  const first = roster.ensureFresh();
  await entered;
  const second = roster.ensureFresh();
  await Promise.resolve();
  release(json({ models: [live({ id: 'live-only' })] }));
  for (const snapshot of await Promise.all([first, second])) {
    assert.equal(roster.findModel('live-only', snapshot)?.id, 'live-only');
  }
  assert.equal(calls, 1);
});

test('the proxy catalogue parser separates failure from an empty roster', () => {
  assert.deepEqual(parseCatalogue({ models: [] }), []);
  assert.equal(parseCatalogue({}), null);
  assert.equal(parseCatalogue({ models: {} }), null);
  assert.equal(parseCatalogue(null), null);

  const entries = parseCatalogue({
    models: [
      live(),
      live({ id: 'no-tools', capabilities: { function_calling: false } }),
      live({ id: 'other', provider: 'acme' }),
      live({ id: 'locked', requires: { kind: 'higher_plan' } }),
      live({ id: 'new-model', label: 'New Model', max_context_length: 200_000, parameters: {} }),
    ],
  });
  assert.deepEqual(entries.map((entry) => entry.id), ['mistral-large-4-0', 'new-model']);
  assert.equal(entries[1].contextWindow, 200_000);
  assert.equal(entries[1].reasoning, undefined);

  // Every row unreadable is schema drift, not a vendor saying "no models".
  assert.equal(parseCatalogue({ models: [null] }), null);
  assert.equal(parseCatalogue({ models: [{ id: 'bad id', label: 'Bad' }] }), null);
  assert.equal(parseCatalogue({ models: [live({ max_context_length: 'huge' })] }), null);
  assert.deepEqual(
    parseCatalogue({ models: [null, live({ id: 'kept', label: 'Kept' })] }).map((entry) => entry.id),
    ['kept'],
  );
  assert.deepEqual(
    parseCatalogue({ models: [live({ capabilities: { function_calling: false } })] }),
    [],
  );
});

test('reviewed pricing enriches live rows; an unpriced row is explicit', () => {
  const models = modelsFromCatalogue([
    {
      id: 'mistral-large-4-0',
      name: 'Large',
      contextWindow: 500_000,
      vision: false,
      reasoning: ['low', 'max'],
    },
    { id: 'new-model', name: 'New Model', contextWindow: 200_000, vision: true },
    { id: 'no-window', name: 'No Window', vision: false },
  ]);
  assert.deepEqual(models.map((model) => model.id), ['mistral-large-4-0', 'new-model', 'no-window']);
  assert.equal(models[2].contextWindow, null);
  assert.equal(models[0].pricing.input, 0.7);
  assert.equal(models[0].contextWindow, 500_000);
  assert.equal(models[0].pricingStatus, 'fixed');
  assert.equal(models[0].reasoning.join(','), 'low,max');
  assert.equal(models[1].pricing, null);
  assert.equal(models[1].pricingStatus, 'unknown');
  assert.equal(models[1].maxOutput, undefined);
  assert.deepEqual(modelsFromCatalogue([]), []);
});

test('the free reviewed tier is explicit free', () => {
  const free = reviewedModels().find((model) => model.id === 'zai-glm-5-3-flash-vibe-free');
  assert.equal(free.pricingStatus, 'free');
  assert.equal(free.pricing.input, 0);
});

test('a roster follows the live catalogue and retires omitted ids', async (t) => {
  const dir = workspace(t);
  let fail = false;
  let payload = { models: [live(), live({ id: 'new-model', label: 'New Model', max_context_length: 200_000 })] };
  const roster = createRoster({
    upstream: 'https://api.example/v1',
    dataDir: dir,
    loadCredential: async () => credential(),
    fetchImpl: async () => (fail ? json({ error: 'down' }, 500) : json(payload)),
  });

  await roster.ensureFresh();
  assert.deepEqual(roster.list().map((model) => model.id), ['mistral-large-4-0', 'new-model']);
  assert.equal(roster.findModel('mistral-large')?.id, 'mistral-large-4-0');
  assert.equal(roster.findModel('removed-model'), undefined);

  payload = { models: [live()] };
  await roster.refresh();
  assert.deepEqual(roster.list().map((model) => model.id), ['mistral-large-4-0']);

  payload = { models: [] };
  await roster.refresh();
  assert.deepEqual(roster.list(), []);

  fail = true;
  await roster.refresh();
  // The empty roster carried no membership, so the reviewed floor answers.
  assert.deepEqual(roster.list().map((model) => model.id), reviewedModels().map((model) => model.id));
  assert.equal(roster.status().outcome, 'reviewed');
});

test('a failed refresh uses this credential cache, never another credential', async (t) => {
  const dir = workspace(t);
  const bodies = [];
  let credentialValue = credential('key-a');
  let fail = false;
  const roster = createRoster({
    upstream: 'https://api.example/v1',
    dataDir: dir,
    loadCredential: async () => credentialValue,
    fetchImpl: async (_url, init) => {
      bodies.push(init.headers['authorization']);
      return fail ? json({ error: 'down' }, 500) : json({ models: [live({ id: 'new-model', label: 'New', max_context_length: 200_000 })] });
    },
  });

  await roster.ensureFresh();
  assert.deepEqual(roster.list().map((model) => model.id), ['new-model']);

  fail = true;
  await roster.refresh();
  assert.deepEqual(roster.list().map((model) => model.id), ['new-model']);
  assert.equal(roster.status().outcome, 'fallback-live');

  credentialValue = credential('key-b');
  await roster.refresh();
  assert.deepEqual(
    roster.list().map((model) => model.id),
    CATALOG.map((model) => model.id),
  );
  assert.equal(roster.status().outcome, 'reviewed');
  assert.deepEqual(bodies, ['Bearer key-a', 'Bearer key-a', 'Bearer key-b']);
});

test('a rejected credential empties the roster instead of keeping rows', async (t) => {
  const dir = workspace(t);
  let status = 200;
  const roster = createRoster({
    upstream: 'https://api.example/v1',
    dataDir: dir,
    loadCredential: async () => credential(),
    fetchImpl: async () => (status === 200 ? json({ models: [live()] }) : json({ detail: 'no' }, status)),
  });
  await roster.ensureFresh();
  assert.equal(roster.list().length, 1);
  status = 401;
  await roster.refresh();
  assert.deepEqual(roster.list(), []);
  assert.equal(roster.status().outcome, 'auth-rejected');
  // The rejected credential's cache must not come back on a later failure.
  status = 500;
  await roster.refresh();
  assert.equal(roster.status().outcome, 'reviewed');
  assert.ok(!roster.list().some((model) => model.id === 'new-model'));
});

test('a rejected roster stays retired when its cache file survives the unlink', async (t) => {
  const dir = workspace(t);
  let status = 200;
  const roster = createRoster({
    upstream: 'https://api.example/v1',
    dataDir: dir,
    loadCredential: async () => credential(),
    fetchImpl: async () => (status === 200 ? json({ models: [live({ id: 'new-model', label: 'New', max_context_length: 200_000 })] }) : json({ detail: 'no' }, status)),
  });
  await roster.ensureFresh();
  const [name] = readdirSync(dir).filter((entry) => entry.startsWith('model-catalog.'));
  const file = join(dir, name);
  const stale = readFileSync(file, 'utf8');

  status = 401;
  await roster.refresh();
  assert.equal(roster.status().outcome, 'auth-rejected');

  // Simulate an unlink that failed: the revoked roster is still on disk.
  writeFileSync(file, stale);
  status = 500;
  await roster.refresh();
  assert.equal(roster.status().outcome, 'reviewed');
  assert.ok(!roster.list().some((model) => model.id === 'new-model'));
});

test('a rejected credential leaves a tombstone that survives a restart', async (t) => {
  const dir = workspace(t);
  let status = 200;
  const first = createRoster({
    upstream: 'https://api.example/v1',
    dataDir: dir,
    loadCredential: async () => credential(),
    fetchImpl: async () => (status === 200 ? json({ models: [live({ id: 'new-model', label: 'New', max_context_length: 200_000 })] }) : json({ detail: 'no' }, status)),
  });
  await first.ensureFresh();
  status = 401;
  await first.refresh();
  assert.equal(first.status().outcome, 'auth-rejected');

  const [name] = readdirSync(dir).filter((entry) => entry.startsWith('model-catalog.'));
  const stored = JSON.parse(readFileSync(join(dir, name), 'utf8'));
  assert.equal(stored.rejected, true);
  assert.deepEqual(stored.entries, []);

  const second = createRoster({
    upstream: 'https://api.example/v1',
    dataDir: dir,
    loadCredential: async () => credential(),
    fetchImpl: async () => {
      throw new TypeError('fetch failed');
    },
  });
  await second.ensureFresh();
  assert.equal(second.status().outcome, 'reviewed');
  assert.ok(!second.list().some((model) => model.id === 'new-model'));
});

test('evicting a retirement never resurrects an older stale cache', async (t) => {
  const dir = workspace(t);
  const upstream = 'https://api.example/v1';
  const fileFor = (bearer) =>
    join(dir, `model-catalog.${createHash('sha256').update(JSON.stringify([upstream, bearer, undefined, undefined])).digest('hex')}.json`);
  const stale = JSON.stringify({
    at: Date.now(),
    entries: [{ id: 'stale-model', name: 'Stale', contextWindow: 200_000, vision: false }],
    unpriced: [],
  });
  const files = [];
  for (let index = 0; index < 33; index += 1) {
    const file = fileFor(`key-${index}`);
    writeFileSync(file, stale);
    files.push(file);
  }

  let status = 401;
  let credentialValue = credential('key-0');
  const roster = createRoster({
    upstream,
    dataDir: dir,
    loadCredential: async () => credentialValue,
    fetchImpl: async () => json({ detail: 'no' }, status),
  });
  for (let index = 0; index < 33; index += 1) {
    credentialValue = credential(`key-${index}`);
    await roster.refresh();
    // Simulate a tombstone that could not be written and an unlink that failed.
    writeFileSync(files[index], stale);
  }

  status = 500;
  credentialValue = credential('key-0');
  await roster.ensureFresh();
  assert.equal(roster.status().outcome, 'reviewed');
  assert.ok(!roster.list().some((model) => model.id === 'stale-model'));
});

test('a recoverable unreadable retirement is not evicted and cannot serve stale rows', async (t) => {
  const dir = workspace(t);
  const roster = await evictionAfterCorruptRetirement(dir, (file) => {
    rmSync(file, { force: true });
    mkdirSync(file);
  });
  assert.equal(roster.status().outcome, 'reviewed');
  assert.ok(!roster.list().some((model) => model.id === 'stale-model'));
});

test('a recoverable malformed retirement is not evicted and cannot serve stale rows', async (t) => {
  const dir = workspace(t);
  const roster = await evictionAfterCorruptRetirement(dir, (file) => {
    writeFileSync(file, '{"rejected":');
  });
  assert.equal(roster.status().outcome, 'reviewed');
  assert.ok(!roster.list().some((model) => model.id === 'stale-model'));
});

test('a successful rewrite clears the retirement', async (t) => {
  const dir = workspace(t);
  let status = 200;
  const roster = createRoster({
    upstream: 'https://api.example/v1',
    dataDir: dir,
    loadCredential: async () => credential(),
    fetchImpl: async () => (status === 200 ? json({ models: [live({ id: 'new-model', label: 'New', max_context_length: 200_000 })] }) : json({ detail: 'no' }, status)),
  });
  await roster.ensureFresh();
  status = 401;
  await roster.refresh();
  assert.equal(roster.status().outcome, 'auth-rejected');
  assert.deepEqual(roster.list(), []);

  status = 200;
  await roster.refresh();
  assert.equal(roster.status().outcome, 'live');
  assert.deepEqual(roster.list().map((model) => model.id), ['new-model']);

  status = 500;
  await roster.refresh();
  assert.equal(roster.status().outcome, 'fallback-live');
  assert.deepEqual(roster.list().map((model) => model.id), ['new-model']);
});

test('a future-stamped roster does not suppress the refresh', async (t) => {
  const dir = workspace(t);
  const first = createRoster({
    upstream: 'https://api.example/v1',
    dataDir: dir,
    loadCredential: async () => credential(),
    fetchImpl: async () => json({ models: [live({ id: 'new-model', label: 'New', max_context_length: 200_000 })] }),
  });
  await first.ensureFresh();
  const [name] = readdirSync(dir).filter((entry) => entry.startsWith('model-catalog.'));
  const file = join(dir, name);
  const stored = JSON.parse(readFileSync(file, 'utf8'));
  writeFileSync(file, JSON.stringify({ ...stored, at: Date.now() + 24 * 60 * 60 * 1000 }));

  let calls = 0;
  const second = createRoster({
    upstream: 'https://api.example/v1',
    dataDir: dir,
    loadCredential: async () => credential(),
    fetchImpl: async () => {
      calls += 1;
      return json({ models: [live()] });
    },
  });
  await second.ensureFresh();
  assert.equal(calls, 1);
  assert.equal(second.status().outcome, 'live');
});

test('a cache beyond the stale bound is not served on failure', async (t) => {
  const dir = workspace(t);
  const first = createRoster({
    upstream: 'https://api.example/v1',
    dataDir: dir,
    loadCredential: async () => credential(),
    fetchImpl: async () => json({ models: [live({ id: 'new-model', label: 'New', max_context_length: 200_000 })] }),
  });
  await first.ensureFresh();
  const [name] = readdirSync(dir).filter((entry) => entry.startsWith('model-catalog.'));
  const file = join(dir, name);
  const stored = JSON.parse(readFileSync(file, 'utf8'));
  writeFileSync(file, JSON.stringify({ ...stored, at: Date.now() - 31 * 24 * 60 * 60 * 1000 }));

  const second = createRoster({
    upstream: 'https://api.example/v1',
    dataDir: dir,
    loadCredential: async () => credential(),
    fetchImpl: async () => {
      throw new TypeError('fetch failed');
    },
  });
  await second.ensureFresh();
  assert.equal(second.status().outcome, 'reviewed');
  assert.ok(!second.list().some((model) => model.id === 'new-model'));
});

test('a restart can serve the previous live roster without a network answer', async (t) => {
  const dir = workspace(t);
  const first = createRoster({
    upstream: 'https://api.example/v1',
    dataDir: dir,
    loadCredential: async () => credential(),
    fetchImpl: async () => json({ models: [live({ id: 'new-model', label: 'New', max_context_length: 200_000 })] }),
  });
  await first.ensureFresh();

  const second = createRoster({
    upstream: 'https://api.example/v1',
    dataDir: dir,
    loadCredential: async () => credential(),
    fetchImpl: async () => {
      throw new TypeError('fetch failed');
    },
  });
  await second.ensureFresh();
  assert.deepEqual(second.list().map((model) => model.id), ['new-model']);
  assert.equal(second.status().outcome, 'fallback-live');
});

test('the live roster drives listing and request acceptance', async (t) => {
  const dir = workspace(t);
  const roster = createRoster({
    upstream: 'https://api.example/v1',
    dataDir: dir,
    loadCredential: async () => credential(),
    fetchImpl: async () =>
      json({
        models: [
          live(),
          live({ id: 'new-model', label: 'New Model', max_context_length: 200_000, parameters: {} }),
        ],
      }),
  });
  await roster.ensureFresh();

  const config = resolveConfig({ dataDir: dir, logLevel: 'error' }, { env: {}, platform: 'linux', home: dir });
  const server = createProxyServer({
    config,
    logger: nullLogger(),
    credentials: {
      async ensure() {
        return credential();
      },
      async quota() {
        return { vibe_budget: { usage_percentage: 0, initial_budget: 1, currency: 'USD' }, api_budget: {} };
      },
    },
    roster,
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve) => {
    server.closeAllConnections?.();
    server.close(() => resolve());
  }));
  const port = server.address().port;
  const base = `http://127.0.0.1:${port}`;

  const list = await (await fetch(`${base}/v1/models`)).json();
  assert.deepEqual(list.data.map((model) => model.id), ['mistral-large-4-0', 'new-model']);
  const unpriced = list.data.find((model) => model.id === 'new-model');
  assert.equal(unpriced.pricing, null);
  assert.equal(unpriced.pricing_status, 'unknown');
  assert.equal(unpriced.max_output_tokens, undefined);

  assert.equal((await fetch(`${base}/v1/models/new-model`)).status, 200);
  assert.equal((await fetch(`${base}/v1/models/removed-model`)).status, 404);

  const count = await fetch(`${base}/v1/messages/count_tokens`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ model: 'new-model', messages: [{ role: 'user', content: 'hi' }] }),
  });
  assert.equal(count.status, 200);
  const missing = await fetch(`${base}/v1/messages/count_tokens`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ model: 'removed-model', messages: [{ role: 'user', content: 'hi' }] }),
  });
  assert.equal(missing.status, 404);
});

test('a warm roster does not satisfy a switched credential', async (t) => {
  const dir = workspace(t);
  let current = credential('key-a');
  const roster = createRoster({
    upstream: 'https://api.example/v1',
    dataDir: dir,
    loadCredential: async () => current,
    fetchImpl: async (_url, init) =>
      json({
        models: [
          live({
            id: `${String(init.headers.authorization).slice(-1)}-model`,
            label: 'Scoped',
            max_context_length: 200_000,
            parameters: {},
          }),
        ],
      }),
  });
  await roster.ensureFresh();
  assert.deepEqual(roster.list().map((model) => model.id), ['a-model']);

  current = credential('key-b');
  await roster.ensureFresh();
  assert.deepEqual(roster.list().map((model) => model.id), ['b-model']);
});

test('a late first-credential reply cannot replace the active roster', async (t) => {
  const dir = workspace(t);
  const releases = new Map();
  const roster = createRoster({
    upstream: 'https://api.example/v1',
    dataDir: dir,
    loadCredential: async () => credential('unused'),
    fetchImpl: async (_url, init) => {
      const key = String(init.headers.authorization).slice(-1);
      return new Promise((resolve) => {
        releases.set(key, () =>
          resolve(
            json({
              models: [live({ id: `${key}-model`, label: 'Scoped', max_context_length: 200_000, parameters: {} })],
            }),
          ),
        );
      });
    },
  });

  const a = roster.ensureFresh(credential('key-a'));
  await Promise.resolve();
  const b = roster.ensureFresh(credential('key-b'));
  await Promise.resolve();
  releases.get('b')();
  await b;
  assert.deepEqual(roster.list().map((model) => model.id), ['b-model']);
  releases.get('a')();
  const snapshotA = await a;
  assert.deepEqual(snapshotA.models.map((model) => model.id), ['a-model']);
  assert.deepEqual(roster.list().map((model) => model.id), ['b-model']);
});

test('an overlapping request looks up its own identity roster snapshot', async (t) => {
  const dir = workspace(t);
  let releaseA;
  let signalAStarted;
  const aStarted = new Promise((resolve) => { signalAStarted = resolve; });
  const roster = createRoster({
    upstream: 'https://api.example/v1',
    dataDir: dir,
    loadCredential: async () => undefined,
    fetchImpl: async (_url, init) => {
      const bearer = new Headers(init.headers).get('authorization');
      if (bearer === 'Bearer key-a') {
        signalAStarted();
        return new Promise((resolve) => {
          releaseA = resolve;
        });
      }
      return json({ models: [live({ id: 'only-b', label: 'B', max_context_length: 200_000, parameters: {} })] });
    },
  });

  const a = roster.ensureFresh(credential('key-a'));
  await aStarted;
  await roster.ensureFresh(credential('key-b'));
  assert.ok(roster.findModel('only-b'), 'B is the active roster');
  releaseA(json({ models: [live({ id: 'only-a', label: 'A', max_context_length: 200_000, parameters: {} })] }));
  const snapshotA = await a;

  assert.ok(roster.findModel('only-a', snapshotA), 'A resolves against its own snapshot');
  assert.equal(roster.findModel('only-b', snapshotA), undefined);
  assert.ok(roster.findModel('only-b'), 'B remains active');
  assert.equal(roster.findModel('only-a'), undefined);
});

test('an oversized catalogue body falls back without buffering it whole', async (t) => {
  const dir = workspace(t);
  const chunk = new Uint8Array(1_000_000).fill(0x20);
  const roster = createRoster({
    upstream: 'https://api.example/v1',
    dataDir: dir,
    loadCredential: async () => credential(),
    fetchImpl: async () =>
      new Response(
        new ReadableStream({
          start(controller) {
            controller.enqueue(chunk);
            controller.enqueue(chunk);
            controller.enqueue(chunk);
            controller.close();
          },
        }),
        { status: 200 },
      ),
  });
  await roster.ensureFresh();
  assert.deepEqual(
    roster.list().map((model) => model.id),
    CATALOG.map((model) => model.id),
  );
  assert.equal(roster.status().detail, 'oversized response');
});

test('request acceptance and inference use the same captured credential', async (t) => {
  const dir = workspace(t);
  const seen = [];
  const upstream = http.createServer(async (req, res) => {
    for await (const _chunk of req) {
      // drain
    }
    seen.push(req.headers.authorization);
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.write('data: {"choices":[{"delta":{"content":"ok"}}]}\n\n');
    res.write('data: {"choices":[{"delta":{},"finish_reason":"stop"}],"usage":{"prompt_tokens":1,"completion_tokens":1}}\n\n');
    res.end('data: [DONE]\n\n');
  });
  await new Promise((resolve) => upstream.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve) => {
    upstream.closeAllConnections?.();
    upstream.close(() => resolve());
  }));
  const upstreamUrl = `http://127.0.0.1:${upstream.address().port}/v1`;

  const roster = createRoster({
    upstream: upstreamUrl,
    dataDir: dir,
    // The roster's own lookup would say A; the request path supplies B.
    loadCredential: async () => credential('key-a'),
    fetchImpl: async (_url, init) =>
      json({
        models: [
          live({
            id: `${String(init.headers.authorization).slice(-1)}-model`,
            label: 'Scoped',
            max_context_length: 200_000,
            parameters: {},
          }),
        ],
      }),
  });

  const config = resolveConfig(
    { dataDir: dir, logLevel: 'error', upstream: upstreamUrl },
    { env: {}, platform: 'linux', home: dir },
  );
  const server = createProxyServer({
    config,
    logger: nullLogger(),
    credentials: {
      async ensure() {
        return credential('key-b');
      },
      async quota() {
        return { vibe_budget: { usage_percentage: 0, initial_budget: 1, currency: 'USD' }, api_budget: {} };
      },
    },
    roster,
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve) => {
    server.closeAllConnections?.();
    server.close(() => resolve());
  }));
  const port = server.address().port;

  const response = await fetch(`http://127.0.0.1:${port}/v1/chat/completions`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ model: 'b-model', messages: [{ role: 'user', content: 'hi' }] }),
  });
  assert.equal(response.status, 200);
  await response.text();
  assert.deepEqual(seen, ['Bearer key-b']);
  assert.deepEqual(roster.list().map((model) => model.id), ['b-model']);
});

test('one invalid stored row is dropped and the empty snapshot stays valid', async (t) => {
  const dir = workspace(t);
  const liveRoster = () =>
    createRoster({
      upstream: 'https://api.example/v1',
      dataDir: dir,
      loadCredential: async () => credential(),
      fetchImpl: async () =>
        json({ models: [live({ id: 'new-model', label: 'New', max_context_length: 200_000, parameters: {} })] }),
    });
  await liveRoster().ensureFresh();

  const file = readdirSync(dir).find((name) => name.startsWith('model-catalog.'));
  assert.ok(file);
  const path = join(dir, file);
  const stored = JSON.parse(readFileSync(path, 'utf8'));
  stored.entries[0].id = 'bad id';
  writeFileSync(path, JSON.stringify(stored));

  const failing = createRoster({
    upstream: 'https://api.example/v1',
    dataDir: dir,
    loadCredential: async () => credential(),
    fetchImpl: async () => json({ error: 'down' }, 500),
  });
  await failing.ensureFresh();
  assert.deepEqual(failing.list(), []);
  assert.equal(failing.status().outcome, 'fallback-live');
});

test('a legitimately empty stored roster stays empty', async (t) => {
  const dir = workspace(t);
  const empty = () =>
    createRoster({
      upstream: 'https://api.example/v1',
      dataDir: dir,
      loadCredential: async () => credential(),
      fetchImpl: async () => json({ models: [] }),
    });
  await empty().ensureFresh();

  const failing = createRoster({
    upstream: 'https://api.example/v1',
    dataDir: dir,
    loadCredential: async () => credential(),
    fetchImpl: async () => json({ error: 'down' }, 500),
  });
  await failing.ensureFresh();
  assert.deepEqual(failing.list(), []);
  assert.equal(failing.status().outcome, 'fallback-live');
});

test('a catalogue whose rows are all unreadable falls back and caches nothing', async (t) => {
  const dir = workspace(t);
  const roster = createRoster({
    upstream: 'https://api.example/v1',
    dataDir: dir,
    loadCredential: async () => credential(),
    fetchImpl: async () => json({ models: [null] }),
  });
  await roster.ensureFresh();
  // Schema drift is a failed fetch, not a vendor saying "no models".
  assert.deepEqual(roster.list().map((model) => model.id), reviewedModels().map((model) => model.id));
  assert.equal(roster.status().outcome, 'reviewed');
  assert.equal(roster.status().detail, 'not a catalogue');
  assert.deepEqual(readdirSync(dir).filter((name) => name.startsWith('model-catalog.')), []);
});

test('a cached empty roster does not answer a later failure', async (t) => {
  const dir = workspace(t);
  let calls = 0;
  const roster = createRoster({
    upstream: 'https://api.example/v1',
    dataDir: dir,
    loadCredential: async () => credential(),
    ttlMs: 0,
    fetchImpl: async () => {
      calls += 1;
      return calls === 1 ? json({ models: [] }) : json({ error: 'down' }, 500);
    },
  });
  await roster.ensureFresh();
  assert.deepEqual(roster.list(), []);
  assert.equal(roster.status().outcome, 'empty');

  await roster.ensureFresh();
  // No membership was cached, so the reviewed floor answers, not an empty list.
  assert.deepEqual(roster.list().map((model) => model.id), reviewedModels().map((model) => model.id));
  assert.equal(roster.status().outcome, 'reviewed');
});

test('a failed catalogue attempt is not retried on every request', async (t) => {
  const dir = workspace(t);
  let calls = 0;
  const roster = createRoster({
    upstream: 'https://api.example/v1',
    dataDir: dir,
    loadCredential: async () => credential(),
    ttlMs: 60_000,
    fetchImpl: async () => {
      calls += 1;
      return json({ error: 'down' }, 500);
    },
  });
  await roster.ensureFresh();
  await roster.ensureFresh();
  assert.equal(calls, 1);
  assert.deepEqual(roster.list().map((model) => model.id), reviewedModels().map((model) => model.id));
});

test('rotation cache files stay bounded', async (t) => {
  const dir = workspace(t);
  for (let index = 0; index < 40; index += 1) {
    writeFileSync(
      join(dir, `model-catalog.${index.toString(16).padStart(64, '0')}.json`),
      JSON.stringify({ at: Date.now(), entries: [] }),
    );
  }
  const roster = createRoster({
    upstream: 'https://api.example/v1',
    dataDir: dir,
    loadCredential: async () => credential(),
    fetchImpl: async () => json({ models: [live()] }),
  });
  await roster.ensureFresh();
  const files = readdirSync(dir).filter((name) => name.startsWith('model-catalog.'));
  assert.ok(files.length <= 32, `expected at most 32 cache files, saw ${files.length}`);
});

test('a valid roster with only unrunnable rows is a successful empty roster', async (t) => {
  const dir = workspace(t);
  const roster = createRoster({
    upstream: 'https://api.example/v1',
    dataDir: dir,
    loadCredential: async () => credential(),
    fetchImpl: async () => json({ models: [live({ capabilities: { function_calling: false } })] }),
  });
  await roster.ensureFresh();
  assert.deepEqual(roster.list(), []);
  assert.equal(roster.status().outcome, 'empty');
});

test('an unpriced live id without a context window is listed and accepted', async (t) => {
  const dir = workspace(t);
  const roster = createRoster({
    upstream: 'https://api.example/v1',
    dataDir: dir,
    loadCredential: async () => credential(),
    fetchImpl: async () =>
      json({
        models: [
          live(),
          live({ id: 'no-window', label: 'No Window', max_context_length: undefined, parameters: {} }),
        ],
      }),
  });
  await roster.ensureFresh();

  const config = resolveConfig({ dataDir: dir, logLevel: 'error' }, { env: {}, platform: 'linux', home: dir });
  const server = createProxyServer({
    config,
    logger: nullLogger(),
    credentials: {
      async ensure() {
        return credential();
      },
      async quota() {
        return { vibe_budget: { usage_percentage: 0, initial_budget: 1, currency: 'USD' }, api_budget: {} };
      },
    },
    roster,
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve) => {
    server.closeAllConnections?.();
    server.close(() => resolve());
  }));
  const port = server.address().port;

  const list = await (await fetch(`http://127.0.0.1:${port}/v1/models`)).json();
  const entry = list.data.find((model) => model.id === 'no-window');
  assert.equal(entry.context_length, null);
  assert.equal(entry.pricing, null);
  assert.equal(entry.pricing_status, 'unknown');
  assert.equal(Object.hasOwn(entry, 'max_output_tokens'), false);

  const detail = await fetch(`http://127.0.0.1:${port}/v1/models/no-window`);
  assert.equal(detail.status, 200);
  assert.equal((await detail.json()).context_length, null);

  const count = await fetch(`http://127.0.0.1:${port}/v1/messages/count_tokens`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ model: 'no-window', messages: [{ role: 'user', content: 'hi' }] }),
  });
  assert.equal(count.status, 200);
});

test('an unpriced id without a window survives cache and restart', async (t) => {
  const dir = workspace(t);
  const first = createRoster({
    upstream: 'https://api.example/v1',
    dataDir: dir,
    loadCredential: async () => credential(),
    fetchImpl: async () => json({ models: [live({ id: 'no-window', label: 'No Window', max_context_length: undefined })] }),
  });
  await first.ensureFresh();

  const second = createRoster({
    upstream: 'https://api.example/v1',
    dataDir: dir,
    loadCredential: async () => credential(),
    fetchImpl: async () => json({ error: 'down' }, 500),
  });
  await second.ensureFresh();
  const model = second.findModel('no-window');
  assert.ok(model);
  assert.equal(model.contextWindow, null);
  assert.equal(model.maxTokens, undefined);
  assert.equal(model.pricingStatus, 'unknown');
  assert.equal(second.status().outcome, 'fallback-live');
});
