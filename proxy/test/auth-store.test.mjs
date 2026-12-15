import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import {
  StoreError,
  assertOutsideRepository,
  credentialPath,
  lockPath,
  readJson,
  tenantPath,
  withLock,
  writeJsonAtomic,
} from '../store.mjs';
import { AuthError, CredentialManager, browserSignIn, discoverTenant, refreshCredential, startDeviceLogin } from '../auth.mjs';
import { nullLogger } from '../log.mjs';
import { createSigner } from '../../tests/fixtures/oidc.mjs';

function deferred() {
  let resolve;
  const promise = new Promise((done) => { resolve = done; });
  return { promise, resolve };
}

const SETTINGS = {
  issuer: 'https://issuer.test',
  clientId: 'client-id',
  audience: 'https://api.test',
  scope: 'openid offline_access',
};
const SIGNER = createSigner(SETTINGS.issuer, SETTINGS.clientId);
const ID_EXP = Math.floor(Date.now() / 1000) + 900;
const DISCOVERY = {
  issuer: SETTINGS.issuer,
  authorization_endpoint: `${SETTINGS.issuer}/authorize`,
  device_authorization_endpoint: `${SETTINGS.issuer}/device`,
  token_endpoint: `${SETTINGS.issuer}/token`,
  jwks_uri: `${SETTINGS.issuer}/jwks`,
  id_token_signing_alg_values_supported: ['RS256'],
  code_challenge_methods_supported: ['S256'],
  token_endpoint_auth_methods_supported: ['none'],
};
/** Serve the valid discovery/JWKS before a test's own transport. */
const oidc = (handler) => async (input, init) => {
  const url = String(input);
  if (url.endsWith('/.well-known/openid-configuration')) return json(DISCOVERY);
  if (url.endsWith('/jwks')) return json(SIGNER.jwks);
  return handler(input, init);
};

function tempDir(t) {
  const dir = mkdtempSync(join(tmpdir(), 'mistral-vibe-proxy-test-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function idToken(claims) {
  return SIGNER.sign({
    iss: SETTINGS.issuer,
    aud: SETTINGS.clientId,
    sub: 'user-1',
    iat: Math.floor(Date.now() / 1000),
    exp: ID_EXP,
    ...claims,
  });
}

function json(body, status = 200) {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
}

test('an atomic write lands, parses, and is mode 0600 on POSIX', (t) => {
  const dir = tempDir(t);
  const file = credentialPath(dir);
  writeJsonAtomic(file, { hello: 'world' });
  assert.deepEqual(readJson(file), { hello: 'world' });
  if (process.platform !== 'win32') assert.equal(statSync(file).mode & 0o777, 0o600);
  assert.equal(readFileSync(file, 'utf8').includes('world'), true);
});

test('a second write replaces the first', (t) => {
  const dir = tempDir(t);
  const file = credentialPath(dir);
  writeJsonAtomic(file, { generation: 1 });
  writeJsonAtomic(file, { generation: 2 });
  assert.deepEqual(readJson(file), { generation: 2 });
});

test('a missing file reads as undefined and a corrupt file fails without echoing it', (t) => {
  const dir = tempDir(t);
  assert.equal(readJson(join(dir, 'absent.json')), undefined);

  const file = join(dir, 'broken.json');
  writeFileSync(file, '{"secret-looking":"value"');
  assert.throws(
    () => readJson(file),
    (error) => error instanceof StoreError && !error.message.includes('secret-looking'),
  );
});

test('the data directory cannot sit inside a git worktree', (t) => {
  const dir = tempDir(t);
  const repository = join(dir, 'repo');
  mkdirSync(join(repository, '.git'), { recursive: true });
  assert.throws(() => assertOutsideRepository(repository), /git worktree/);
  assert.doesNotThrow(() => assertOutsideRepository(join(dir, 'plain')));
});

test('the lock is exclusive, honours its timeout, and steals a stale lock', async (t) => {
  const dir = tempDir(t);
  const lock = lockPath(dir);

  let released;
  const holding = withLock(lock, async () => {
    await new Promise((resolve) => {
      released = resolve;
    });
    return 'held';
  });

  await delay(30);
  await assert.rejects(() => withLock(lock, async () => 'second', { timeoutMs: 60 }), /refreshing the credential/);
  released();
  assert.equal(await holding, 'held');

  writeFileSync(lock, '999999 1 stale-token');
  const stolen = await withLock(lock, async () => 'stolen', { timeoutMs: 200 });
  assert.equal(stolen, 'stolen');
});

test('a lock wait reports a busy code, not a corrupt store', async (t) => {
  const dir = tempDir(t);
  const lock = lockPath(dir);
  let release;
  const holding = withLock(lock, async () => {
    await new Promise((resolve) => {
      release = resolve;
    });
  });
  await delay(30);

  const error = await withLock(lock, async () => 'never', { timeoutMs: 50 }).catch((caught) => caught);
  assert.ok(error instanceof StoreError);
  assert.equal(error.code, 'busy');

  release();
  await holding;
});

test('a lock holder does not remove a lock another owner took over', async (t) => {
  const dir = tempDir(t);
  const lock = lockPath(dir);
  let release;
  let entered;
  const ready = new Promise((resolve) => {
    entered = resolve;
  });
  const holding = withLock(lock, async () => {
    entered();
    await new Promise((resolve) => {
      release = resolve;
    });
  });

  await ready;
  writeFileSync(lock, `999999 ${Date.now()} other-token`);
  release();
  await holding;
  assert.equal(readFileSync(lock, 'utf8').includes('other-token'), true);
});

for (const record of ['', '123', '123 1', '123 invalid token']) {
  test(`a malformed lock ${JSON.stringify(record)} has an mtime grace period`, async (t) => {
    const lock = lockPath(tempDir(t));
    const created = 1_800_000_000_000;
    let now = created;
    t.mock.method(Date, 'now', () => now);
    writeFileSync(lock, record);
    utimesSync(lock, new Date(created), new Date(created));
    for (const age of [0, 499, 500]) {
      now = created + age;
      let entered = false;
      await assert.rejects(() => withLock(lock, async () => { entered = true; }, { timeoutMs: -1, staleMs: 500, pollMs: 0 }), { code: 'busy' });
      assert.equal(entered, false);
      assert.equal(readFileSync(lock, 'utf8'), record);
    }
    now = created + 501;
    assert.equal(await withLock(lock, async () => 'reclaimed', { timeoutMs: 100, staleMs: 500, pollMs: 0 }), 'reclaimed');
    assert.throws(() => statSync(lock), { code: 'ENOENT' });
  });
}

test('a complete dead-owner lock keeps timestamp-based stale recovery', async (t) => {
  const lock = lockPath(tempDir(t));
  const now = Date.now();
  writeFileSync(lock, `999999 ${now} dead-owner-token`);
  await assert.rejects(() => withLock(lock, async () => 'never', { timeoutMs: -1 }), { code: 'busy' });
  writeFileSync(lock, `999999 ${now - 120_001} dead-owner-token`);
  assert.equal(await withLock(lock, async () => 'reclaimed', { pollMs: 0 }), 'reclaimed');
});

test('the device grant polls through authorization_pending and returns tokens', async () => {
  let tokenCalls = 0;
  const fetchImpl = async (url) => {
    if (url.endsWith('/.well-known/openid-configuration')) {
      return json({ device_authorization_endpoint: 'https://issuer.test/device', token_endpoint: 'https://issuer.test/token' });
    }
    if (url === 'https://issuer.test/device') {
      return json({
        device_code: 'device-1',
        user_code: 'ABCD-EFGH',
        verification_uri: 'https://issuer.test/verify',
        verification_uri_complete: 'https://issuer.test/verify?code=ABCD-EFGH',
        expires_in: 60,
        interval: 1,
      });
    }
    if (url === 'https://issuer.test/token') {
      tokenCalls += 1;
      if (tokenCalls === 1) return json({ error: 'authorization_pending' });
      return json({ id_token: idToken({ sub: 'user-1' }), refresh_token: 'refresh-1', expires_in: 900 });
    }
    throw new Error(`unexpected url ${url}`);
  };

  const prompts = [];
  const tokens = await startDeviceLogin({ fetchImpl: oidc(fetchImpl), settings: SETTINGS, onDeviceCode: (prompt) => prompts.push(prompt), minIntervalMs: 1 });

  assert.equal(prompts.length, 1);
  assert.equal(prompts[0].userCode, 'ABCD-EFGH');
  assert.equal(prompts[0].expiresInSeconds, 60);
  assert.equal(tokens.subject, 'user-1');
  assert.equal(tokens.refreshToken, 'refresh-1');
  assert.equal(tokens.expiresAt, ID_EXP * 1000);
  assert.equal(tokenCalls, 2);
});

test('a 5xx during the device poll is retried, not treated as a dead grant', async () => {
  let tokenCalls = 0;
  const fetchImpl = async (url) => {
    if (url.endsWith('/.well-known/openid-configuration')) {
      return json({ device_authorization_endpoint: 'https://issuer.test/device', token_endpoint: 'https://issuer.test/token' });
    }
    if (url === 'https://issuer.test/device') {
      return json({ device_code: 'device-1', user_code: 'ABCD-EFGH', verification_uri: 'https://issuer.test/verify', expires_in: 60, interval: 1 });
    }
    if (url === 'https://issuer.test/token') {
      tokenCalls += 1;
      if (tokenCalls === 1) return new Response('<html>bad gateway</html>', { status: 520, headers: { 'content-type': 'text/html' } });
      if (tokenCalls === 2) return json({ error: 'authorization_pending' });
      return json({ id_token: idToken({ sub: 'user-1' }), refresh_token: 'refresh-1', expires_in: 900 });
    }
    throw new Error(`unexpected url ${url}`);
  };

  const tokens = await startDeviceLogin({ fetchImpl: oidc(fetchImpl), settings: SETTINGS, minIntervalMs: 1 });
  assert.equal(tokens.subject, 'user-1');
  assert.equal(tokenCalls, 3);
});

test('a rejected device grant fails with the provider error, never a token', async () => {
  const fetchImpl = async (url) => {
    if (url.endsWith('/.well-known/openid-configuration')) {
      return json({ device_authorization_endpoint: 'https://issuer.test/device', token_endpoint: 'https://issuer.test/token' });
    }
    if (url === 'https://issuer.test/device') {
      return json({ device_code: 'device-1', user_code: 'CODE', verification_uri: 'https://issuer.test/verify', expires_in: 10, interval: 1 });
    }
    return json({ error: 'access_denied', error_description: 'synthetic-vendor-secret' });
  };
  await assert.rejects(
    () => startDeviceLogin({ fetchImpl: oidc(fetchImpl), settings: SETTINGS, minIntervalMs: 1, timeoutMs: 5_000 }),
    (error) => error instanceof AuthError &&
      error.code === 'device_login_failed' &&
      /access_denied/.test(error.message) &&
      !error.message.includes('synthetic-vendor-secret'),
  );
});

test('refresh adopts the rotated id token and refresh token', async () => {
  const credential = {
    refreshToken: 'refresh-old',
    idToken: idToken({ sub: 'user-1', exp: 1_000 }),
    expiresAt: 1_000_000,
    refreshGeneration: 2,
    subject: 'user-1',
    issuer: SETTINGS.issuer,
    clientId: SETTINGS.clientId,
    audience: SETTINGS.audience,
  };
  const fetchImpl = async (url) => {
    if (url.endsWith('/.well-known/openid-configuration')) {
      return json({ device_authorization_endpoint: 'https://issuer.test/device', token_endpoint: 'https://issuer.test/token' });
    }
    return json({ id_token: idToken({ sub: 'user-1' }), refresh_token: 'refresh-new', expires_in: 900 });
  };

  const next = await refreshCredential(credential, { fetchImpl: oidc(fetchImpl), settings: SETTINGS, now: () => Date.now() });
  assert.equal(next.refreshToken, 'refresh-new');
  assert.equal(next.expiresAt, ID_EXP * 1000);
  assert.equal(next.refreshGeneration, 3);
  assert.equal(next.subject, 'user-1');
});

test('beforePost runs after discovery and before the token POST', async () => {
  let posts = 0;
  const credential = {
    refreshToken: 'refresh-old',
    idToken: idToken({ sub: 'user-1', exp: 1_000 }),
    expiresAt: 1_000_000,
    subject: 'user-1',
    issuer: SETTINGS.issuer,
    clientId: SETTINGS.clientId,
    audience: SETTINGS.audience,
  };
  await assert.rejects(
    () => refreshCredential(credential, {
      fetchImpl: oidc(async () => {
        posts += 1;
        return json({ id_token: idToken({ sub: 'user-1' }) });
      }),
      beforePost: () => { throw new Error('synthetic ledger full'); },
    }),
    /synthetic ledger full/,
  );
  assert.equal(posts, 0);
});

test('a canceled preflight never marks the credential pending', async () => {
  const controller = new AbortController();
  const issuer = `https://cancel-${Math.random().toString(16).slice(2)}.test`;
  let posts = 0;
  let hooks = 0;
  const credential = {
    refreshToken: 'refresh-old',
    idToken: idToken({ sub: 'user-1', exp: 1_000 }),
    expiresAt: 1_000_000,
    subject: 'user-1',
    issuer,
    clientId: SETTINGS.clientId,
    audience: SETTINGS.audience,
  };
  await assert.rejects(
    () => refreshCredential(credential, {
      signal: controller.signal,
      fetchImpl: async (input) => {
        const url = String(input);
        if (url.endsWith('/.well-known/openid-configuration')) {
          return json({
            ...DISCOVERY,
            issuer,
            token_endpoint: `${issuer}/token`,
            jwks_uri: `${issuer}/jwks`,
          });
        }
        if (url.endsWith('/jwks')) {
          controller.abort();
          return json(SIGNER.jwks);
        }
        posts += 1;
        return json({ id_token: idToken({ sub: 'user-1' }) });
      },
      beforePost: () => { hooks += 1; },
    }),
    (error) => error instanceof AuthError && error.code === 'refresh_cancelled',
  );
  assert.equal(hooks, 0);
  assert.equal(posts, 0);
});

test('refresh rejects a missing ID token or another subject', async () => {
  const credential = {
    refreshToken: 'refresh-old',
    idToken: idToken({ sub: 'user-1', exp: 1_000 }),
    expiresAt: 1_000_000,
    subject: 'user-1',
    issuer: SETTINGS.issuer,
    clientId: SETTINGS.clientId,
    audience: SETTINGS.audience,
  };
  const missing = async (url) => {
    if (url.endsWith('/token')) return json({ access_token: 'access', token_type: 'Bearer', expires_in: 900 });
    return undefined;
  };
  await assert.rejects(
    () => refreshCredential(credential, { fetchImpl: oidc(missing), settings: SETTINGS }),
    (error) => error instanceof AuthError && error.code === 'refresh_incomplete',
  );

  const otherSubject = async (url) => {
    if (url.endsWith('/token')) {
      return json({ id_token: idToken({ sub: 'attacker' }), refresh_token: 'next' });
    }
    return undefined;
  };
  await assert.rejects(
    () => refreshCredential(credential, { fetchImpl: oidc(otherSubject), settings: SETTINGS }),
    (error) => error instanceof AuthError && error.code === 'refresh_incomplete',
  );
});

test('refresh never replays a rotating grant: 5xx is unresolved, 4xx is rejected', async () => {
  const credential = {
    refreshToken: 'refresh-old',
    idToken: idToken({ sub: 'user-1', exp: 1_000 }),
    expiresAt: 1_000_000,
    subject: 'user-1',
    issuer: SETTINGS.issuer,
    clientId: SETTINGS.clientId,
    audience: SETTINGS.audience,
  };

  let ambiguousAttempts = 0;
  const ambiguous = async (url) => {
    if (url.endsWith('/.well-known/openid-configuration')) {
      return json({ device_authorization_endpoint: 'https://issuer.test/device', token_endpoint: 'https://issuer.test/token' });
    }
    ambiguousAttempts += 1;
    return json({ error: 'server_error' }, 503);
  };
  await assert.rejects(
    () => refreshCredential(credential, { fetchImpl: oidc(ambiguous), settings: SETTINGS, now: () => Date.now() }),
    (error) => error instanceof AuthError && error.code === 'refresh_unresolved' && error.status === 502,
  );
  assert.equal(ambiguousAttempts, 1);

  let rejectedAttempts = 0;
  const rejected = async (url) => {
    if (url.endsWith('/.well-known/openid-configuration')) {
      return json({ device_authorization_endpoint: 'https://issuer.test/device', token_endpoint: 'https://issuer.test/token' });
    }
    rejectedAttempts += 1;
    return json({ error: 'invalid_grant' }, 400);
  };
  await assert.rejects(
    () => refreshCredential(credential, { fetchImpl: oidc(rejected), settings: SETTINGS, now: () => Date.now() }),
    (error) => error instanceof AuthError && error.code === 'refresh_rejected',
  );
  assert.equal(rejectedAttempts, 1);
});

test('a dropped refresh reply is retried once, then invalid_grant deletes the record', async (t) => {
  const dir = tempDir(t);
  writeJsonAtomic(credentialPath(dir), {
    kind: 'oidc',
    idToken: idToken({ sub: 'user-1', exp: 1_000 }),
    refreshToken: 'refresh-single-use',
    expiresAt: 1_000_000,
    refreshGeneration: 1,
    subject: 'user-1',
    issuer: SETTINGS.issuer,
    clientId: SETTINGS.clientId,
    audience: SETTINGS.audience,
    tenant: { organizationId: 'org-1', workspaceId: 'ws-1' },
  });

  let posts = 0;
  const bodies = [];
  const fetchImpl = async (url, init) => {
    if (url.endsWith('/.well-known/openid-configuration')) {
      return json({ device_authorization_endpoint: 'https://issuer.test/device', token_endpoint: 'https://issuer.test/token' });
    }
    posts += 1;
    bodies.push(init.body);
    if (posts === 1) throw new TypeError('the server consumed the grant and the reply was lost');
    return json({ error: 'invalid_grant' }, 400);
  };

  const manager = new CredentialManager({ config: managerConfig(dir), fetchImpl: oidc(fetchImpl), logger: nullLogger(), now: () => 1_100_000 });
  await assert.rejects(
    () => manager.ensure(),
    (error) => error instanceof AuthError && error.code === 'refresh_rejected' && error.status === 401,
  );
  assert.equal(posts, 2);
  assert.equal(bodies[0], bodies[1]);
  assert.equal(readJson(credentialPath(dir)), undefined);
  assert.equal((await manager.status()).needsLogin, true);

  await assert.rejects(
    () => manager.ensure(),
    (error) => error instanceof AuthError && error.code === 'credential_missing',
  );
  assert.equal(posts, 2);
});

test('two ambiguous answers stop retries durably, including after restart', async (t) => {
  const dir = tempDir(t);
  writeJsonAtomic(credentialPath(dir), {
    kind: 'oidc',
    idToken: idToken({ sub: 'user-1', exp: 1_000 }),
    refreshToken: 'refresh-killed',
    expiresAt: 1_000_000,
    refreshGeneration: 1,
    subject: 'user-1',
    issuer: SETTINGS.issuer,
    clientId: SETTINGS.clientId,
    audience: SETTINGS.audience,
    tenant: { organizationId: 'org-1', workspaceId: 'ws-1' },
  });
  let posts = 0;
  const reached = deferred();
  const release = deferred();
  const fetchImpl = async (url) => {
    if (url.endsWith('/.well-known/openid-configuration')) {
      return json({ device_authorization_endpoint: 'https://issuer.test/device', token_endpoint: 'https://issuer.test/token' });
    }
    posts += 1;
    reached.resolve();
    await release.promise;
    throw new TypeError('the server consumed the grant and the reply was lost');
  };
  const manager = new CredentialManager({ config: managerConfig(dir), fetchImpl: oidc(fetchImpl), logger: nullLogger(), now: () => 1_100_000 });
  const pending = manager.ensure();
  await reached.promise;
  const record = readJson(credentialPath(dir));
  assert.equal(record.refreshPending, 1);
  assert.equal(record.refreshToken, 'refresh-killed');
  release.resolve();
  await assert.rejects(
    () => pending,
    (error) => error instanceof AuthError && error.code === 'refresh_unresolved',
  );

  const restarted = new CredentialManager({
    config: managerConfig(dir),
    fetchImpl: oidc(async () => {
      posts += 1;
      return json({ id_token: idToken({ sub: 'user-1' }) });
    }),
    logger: nullLogger(),
    now: () => 1_100_000,
  });
  await assert.rejects(
    () => restarted.ensure(),
    (error) => error instanceof AuthError && error.code === 'refresh_unresolved' && /after one retry/.test(error.message),
  );
  assert.equal(posts, 2);
  assert.equal(readJson(credentialPath(dir)).refreshPending, 2);
});

test('a 4xx refusal clears the pending marker and the same grant can later succeed', async (t) => {
  const dir = tempDir(t);
  writeJsonAtomic(credentialPath(dir), {
    kind: 'oidc',
    idToken: idToken({ sub: 'user-1', exp: 1_000 }),
    refreshToken: 'refresh-old',
    expiresAt: 1_000_000,
    subject: 'user-1',
    issuer: SETTINGS.issuer,
    clientId: SETTINGS.clientId,
    audience: SETTINGS.audience,
    tenant: { organizationId: 'org-1', workspaceId: 'ws-1' },
  });
  let posts = 0;
  const manager = new CredentialManager({
    config: managerConfig(dir),
    fetchImpl: oidc(async () => {
      if (++posts === 1) return json({ error: 'invalid_client' }, 401);
      return json({ id_token: idToken({ sub: 'user-1' }), refresh_token: 'refresh-new' });
    }),
    now: Date.now,
  });
  await assert.rejects(() => manager.ensure(), (error) =>
    error.code === 'refresh_refused' && error.status === 503 && error.retryable);
  assert.equal(posts, 1);
  assert.equal(readJson(credentialPath(dir)).refreshPending, undefined);
  assert.equal((await manager.status()).needsLogin, false);
  await manager.ensure();
  assert.equal(readJson(credentialPath(dir)).refreshToken, 'refresh-new');
  assert.equal(posts, 2);
});

function managerConfig(dir, overrides = {}) {
  return {
    apiKey: undefined,
    dataDir: dir,
    upstream: 'https://api.test/v1',
    timeoutMs: 5_000,
    issuer: SETTINGS.issuer,
    clientId: SETTINGS.clientId,
    audience: SETTINGS.audience,
    scope: SETTINGS.scope,
    workspaceId: undefined,
    organizationId: undefined,
    ...overrides,
  };
}

test('a missing credential is a typed auth error', async (t) => {
  const dir = tempDir(t);
  const manager = new CredentialManager({ config: managerConfig(dir), logger: nullLogger() });
  await assert.rejects(
    () => manager.ensure(),
    (error) => error instanceof AuthError && error.code === 'credential_missing' && error.status === 401,
  );
});

test('a static key short-circuits the store', async (t) => {
  const dir = tempDir(t);
  const manager = new CredentialManager({ config: managerConfig(dir, { apiKey: 'static-key-value' }), logger: nullLogger() });
  const credential = await manager.ensure();
  assert.equal(credential.kind, 'key');
  assert.equal(credential.bearer, 'static-key-value');
  assert.equal(credential.tenant, undefined);
});

test('timeout-ms 0 still bounds the control-plane body read', async (t) => {
  const dir = tempDir(t);
  let signal;
  const manager = new CredentialManager({
    config: managerConfig(dir, { apiKey: 'static-key-value', timeoutMs: 0 }),
    fetchImpl: async (_url, init) => {
      signal = init?.signal;
      return json({ vibe_budget: { usage_percentage: 2, initial_budget: 100 } });
    },
    logger: nullLogger(),
  });
  await manager.quota();
  assert.ok(signal instanceof AbortSignal);
  assert.equal(signal.aborted, false);
});

test('lock wait returns the credential and tenant from the same re-read', async (t) => {
  const dir = tempDir(t);
  writeJsonAtomic(credentialPath(dir), {
    kind: 'oidc',
    idToken: 'token-a',
    refreshToken: 'refresh-a',
    expiresAt: 2_000_000,
    subject: 'user-a',
    issuer: SETTINGS.issuer,
    clientId: SETTINGS.clientId,
    audience: SETTINGS.audience,
  });
  const manager = new CredentialManager({
    config: managerConfig(dir),
    fetchImpl: async () => { throw new Error('tenant discovery must not run'); },
    logger: nullLogger(),
    now: () => 1_100_000,
  });
  const held = deferred();
  const release = deferred();
  const holding = withLock(lockPath(dir), async () => {
    held.resolve();
    await release.promise;
    writeJsonAtomic(credentialPath(dir), {
      kind: 'oidc',
      idToken: 'token-b',
      refreshToken: 'refresh-b',
      expiresAt: 2_000_000,
      subject: 'user-b',
      issuer: SETTINGS.issuer,
      clientId: SETTINGS.clientId,
      audience: SETTINGS.audience,
      tenant: { organizationId: 'org-b', workspaceId: 'ws-b' },
    });
  });
  await held.promise;
  const pending = manager.ensure();
  release.resolve();
  await holding;
  const credential = await pending;
  assert.equal(credential.bearer, 'token-b');
  assert.deepEqual(credential.tenant, { organizationId: 'org-b', workspaceId: 'ws-b' });
});

test('a manager refuses a data directory inside a git worktree', (t) => {
  const dir = tempDir(t);
  const repository = join(dir, 'repo');
  mkdirSync(join(repository, '.git'), { recursive: true });
  assert.throws(
    () => new CredentialManager({ config: managerConfig(repository), logger: nullLogger() }),
    (error) => error instanceof StoreError && /git worktree/.test(error.message),
  );
});

test('a corrupt tenant cache is dropped and rediscovered', async (t) => {
  const dir = tempDir(t);
  writeJsonAtomic(credentialPath(dir), {
    kind: 'oidc',
    idToken: idToken({ sub: 'user-1' }),
    refreshToken: 'refresh-1',
    expiresAt: 2_000_000,
    subject: 'user-1',
    issuer: SETTINGS.issuer,
    clientId: SETTINGS.clientId,
    audience: SETTINGS.audience,
  });
  writeFileSync(tenantPath(dir), '{"organizationId":');

  const manager = new CredentialManager({
    config: managerConfig(dir),
    fetchImpl: async (url) => {
      if (String(url).includes('/users/me/workspaces')) {
        return json({ workspaces: [{ id: 'ws-1', organization_id: 'org-1' }] });
      }
      throw new Error(`unexpected request: ${url}`);
    },
    logger: nullLogger(),
    now: () => 1_100_000,
  });

  const credential = await manager.ensure();
  assert.deepEqual(credential.tenant, { organizationId: 'org-1', workspaceId: 'ws-1' });
  assert.deepEqual(readJson(tenantPath(dir)), {
    organizationId: 'org-1',
    workspaceId: 'ws-1',
    discoveredAt: new Date(1_100_000).toISOString(),
  });
});

test('browser sign-in stores only the minted Vibe key', async (t) => {
  const dir = tempDir(t);
  let challenge = '';
  let verifier = '';
  const fetchImpl = async (url, init) => {
    const body = typeof init?.body === 'string' ? JSON.parse(init.body) : {};
    if (url === 'https://console.mistral.ai/api/vibe/sign-in') {
      challenge = body.code_challenge;
      return json({
        process_id: 'proc-1',
        sign_in_url: 'https://console.mistral.ai/codestral/cli/authenticate?process_id=proc-1',
        poll_url: 'https://console.mistral.ai/api/vibe/sign-in/proc-1',
        expires_at: new Date(Date.now() + 60_000).toISOString(),
      });
    }
    if (url.endsWith('/proc-1')) return json({ status: 'completed', exchange_token: 'xt-1' });
    if (url.endsWith('/exchange')) {
      verifier = body.code_verifier;
      return json({ api_key: 'minted-vibe-key' });
    }
    if (url.endsWith('/models')) return json({ object: 'list', data: [] });
    if (url.includes('/billing/budget')) {
      return json({ vibe_budget: { usage_percentage: 2, initial_budget: 150, currency: 'USD' } });
    }
    throw new Error(`unexpected request: ${url}`);
  };
  const opened = [];
  const manager = new CredentialManager({
    config: managerConfig(dir),
    fetchImpl,
    logger: nullLogger(),
    onAuth: (info) => opened.push(info),
  });

  const result = await manager.loginBrowser();

  assert.equal(result.kind, 'api_key');
  assert.equal(result.quota.vibe_budget.usage_percentage, 2);
  assert.equal(createHash('sha256').update(verifier).digest('base64url'), challenge);
  assert.equal(opened[0].url, 'https://console.mistral.ai/codestral/cli/authenticate?process_id=proc-1');
  const stored = readJson(credentialPath(dir));
  assert.equal(stored.kind, 'api_key');
  assert.equal(stored.apiKey, 'minted-vibe-key');
  assert.equal(readJson(tenantPath(dir)), undefined);
  assert.deepEqual(await manager.ensure(), { kind: 'key', bearer: 'minted-vibe-key', tenant: undefined });
  assert.equal((await manager.status()).kind, 'key');
});

test('browser sign-in follows a configured console origin', async () => {
  const seen = [];
  const fetchImpl = async (url, init) => {
    seen.push(url);
    const body = typeof init?.body === 'string' ? JSON.parse(init.body) : {};
    if (url === 'https://console.example.com/api/vibe/sign-in') {
      return json({
        process_id: 'proc-1',
        sign_in_url: 'https://console.example.com/codestral/cli/authenticate?process_id=proc-1',
        poll_url: 'https://console.example.com/api/vibe/sign-in/proc-1',
        expires_at: new Date(Date.now() + 60_000).toISOString(),
      });
    }
    if (url.endsWith('/proc-1')) return json({ status: 'completed', exchange_token: 'xt-1' });
    if (url.endsWith('/exchange')) return json({ api_key: 'custom-console-key' });
    throw new Error(`unexpected request: ${url}`);
  };
  const key = await browserSignIn({ fetchImpl, onAuth: () => {}, consoleOrigin: 'https://console.example.com/' });
  assert.equal(key, 'custom-console-key');
  assert.equal(seen[0], 'https://console.example.com/api/vibe/sign-in');
});

test('browser sign-in refuses a workspace the Vibe seat cannot use', async () => {
  const fetchImpl = async (url) => {
    if (url === 'https://console.mistral.ai/api/vibe/sign-in') {
      return json({
        process_id: 'proc-1',
        sign_in_url: 'https://console.mistral.ai/codestral/cli/authenticate?process_id=proc-1',
        poll_url: 'https://console.mistral.ai/api/vibe/sign-in/proc-1',
        expires_at: new Date(Date.now() + 60_000).toISOString(),
      });
    }
    if (url.endsWith('/proc-1')) return json({ status: 'completed', exchange_token: 'xt-1' });
    if (url.endsWith('/exchange')) return json({ error_code: 9004 }, 403);
    throw new Error(`unexpected request: ${url}`);
  };
  await assert.rejects(
    () => browserSignIn({ fetchImpl, onAuth: () => {} }),
    (error) => error instanceof AuthError && error.code === 'browser_login_workspace',
  );
});

test('the sign-in exchange retries a 5xx instead of losing the approval', async () => {
  let exchanges = 0;
  const fetchImpl = async (url) => {
    if (url === 'https://console.mistral.ai/api/vibe/sign-in') {
      return json({
        process_id: 'proc-1',
        sign_in_url: 'https://console.mistral.ai/codestral/cli/authenticate?process_id=proc-1',
        poll_url: 'https://console.mistral.ai/api/vibe/sign-in/proc-1',
        expires_at: new Date(Date.now() + 60_000).toISOString(),
      });
    }
    if (url === 'https://console.mistral.ai/api/vibe/sign-in/proc-1') {
      return json({ status: 'completed', exchange_token: 'xt-1' });
    }
    if (url.endsWith('/exchange')) {
      exchanges += 1;
      if (exchanges === 1) return new Response('<html>bad gateway</html>', { status: 520, headers: { 'content-type': 'text/html' } });
      return json({ api_key: 'key-1' });
    }
    throw new Error(`unexpected url ${url}`);
  };

  const key = await browserSignIn({ fetchImpl, onAuth: () => {} });
  assert.equal(key, 'key-1');
  assert.equal(exchanges, 2);
});

test('a dead socket during device start surfaces the network error, not HTTP 0', async () => {
  const fetchImpl = async (url) => {
    if (url.endsWith('/.well-known/openid-configuration')) {
      return json({ device_authorization_endpoint: 'https://issuer.test/device', token_endpoint: 'https://issuer.test/token' });
    }
    throw new TypeError('fetch failed');
  };

  await assert.rejects(
    () => startDeviceLogin({ fetchImpl: oidc(fetchImpl), settings: SETTINGS, minIntervalMs: 1 }),
    /fetch failed/,
  );
});

test('browser sign-in refuses an off-origin poll URL before opening it', async () => {
  let opened = false;
  const fetchImpl = async (url) => {
    if (url === 'https://console.mistral.ai/api/vibe/sign-in') {
      return json({
        process_id: 'proc-1',
        sign_in_url: 'https://console.mistral.ai/codestral/cli/authenticate?process_id=proc-1',
        poll_url: 'https://console.mistral.ai/api-evil/proc-1',
        expires_at: new Date(Date.now() + 60_000).toISOString(),
      });
    }
    throw new Error('the malicious poll URL must never be requested');
  };

  await assert.rejects(
    () => browserSignIn({ fetchImpl, onAuth: () => { opened = true; } }),
    (error) => error instanceof AuthError && error.code === 'browser_login_invalid',
  );
  assert.equal(opened, false);
});

test('browser sign-in retries transient polls and caps Retry-After', async () => {
  const now = Date.now();
  const waits = [];
  const polls = [
    new TypeError('fetch failed'),
    new Response('{}', { status: 429, headers: { 'content-type': 'application/json', 'retry-after-ms': '50000' } }),
    json({ status: 'completed', exchange_token: 'xt-1' }),
  ];
  const fetchImpl = async (url) => {
    if (url === 'https://console.mistral.ai/api/vibe/sign-in') {
      return json({
        process_id: 'proc-1',
        sign_in_url: 'https://console.mistral.ai/codestral/cli/authenticate?process_id=proc-1',
        poll_url: 'https://console.mistral.ai/api/vibe/sign-in/proc-1',
        expires_at: new Date(now + 60_000).toISOString(),
      });
    }
    if (url.endsWith('/proc-1')) {
      const next = polls.shift();
      if (next instanceof Error) throw next;
      return next;
    }
    if (url.endsWith('/exchange')) return json({ api_key: 'key-1' });
    throw new Error(`unexpected request: ${url}`);
  };

  const key = await browserSignIn({
    fetchImpl,
    onAuth: () => {},
    now: () => now,
    sleep: async (milliseconds) => { waits.push(milliseconds); },
  });

  assert.equal(key, 'key-1');
  assert.deepEqual(waits, [3_000, 30_000]);
});

test('quota failures keep rejected, unavailable and missing-seat apart', async (t) => {
  const dir = tempDir(t);
  const manager = (status, body) => new CredentialManager({
    config: managerConfig(dir, { apiKey: 'static-key-value' }),
    fetchImpl: async () => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } }),
    logger: nullLogger(),
  });

  await assert.rejects(() => manager(401, { detail: 'Unauthorized' }).quota(), (error) => error.code === 'quota_rejected');
  await assert.rejects(
    () => manager(520, {}).quota(),
    (error) => error.code === 'quota_unavailable' && error.retryable === true,
  );
  await assert.rejects(
    () => manager(200, { api_budget: { usage_percentage: 0 } }).quota(),
    (error) => error.code === 'seat_missing' && error.status === 403,
  );
  await assert.rejects(
    () => manager(200, { vibe_budget: { usage_percentage: 1, initial_budget: 0 } }).quota(),
    (error) => error.code === 'seat_missing',
  );
  await assert.rejects(
    () => manager(200, { vibe_budget: { usage_percentage: 1 } }).quota(),
    (error) => error.code === 'seat_missing',
  );
});

test('a stored credential without an expiry asks for login instead of burning the grant', async (t) => {
  const dir = tempDir(t);
  writeJsonAtomic(credentialPath(dir), {
    kind: 'oidc',
    idToken: idToken({ sub: 'user-1', exp: 9_999 }),
    refreshToken: 'refresh-old',
    refreshGeneration: 1,
    subject: 'user-1',
    issuer: SETTINGS.issuer,
    clientId: SETTINGS.clientId,
    audience: SETTINGS.audience,
  });
  let tokenCalls = 0;
  const fetchImpl = async (url) => {
    if (String(url).endsWith('/token')) tokenCalls += 1;
    throw new Error(`unexpected request to ${String(url)}`);
  };
  const manager = new CredentialManager({
    config: managerConfig(dir),
    fetchImpl,
    logger: nullLogger(),
    now: () => 1_000,
  });
  await assert.rejects(() => manager.ensure(), (error) => error.code === 'credential_invalid');
  assert.equal(tokenCalls, 0);
});

test('concurrent requests refresh once and persist the rotation', async (t) => {
  const dir = tempDir(t);
  const expired = {
    kind: 'oidc',
    version: 1,
    idToken: idToken({ sub: 'user-1', exp: 1_000 }),
    refreshToken: 'refresh-old',
    expiresAt: 1_000_000,
    refreshGeneration: 1,
    subject: 'user-1',
    tenant: { organizationId: 'org-1', workspaceId: 'ws-1' },
    issuer: SETTINGS.issuer,
    clientId: SETTINGS.clientId,
    audience: SETTINGS.audience,
  };
  writeJsonAtomic(credentialPath(dir), expired);

  const fresh = idToken({ sub: 'user-1' });
  let tokenCalls = 0;
  const fetchImpl = async (url) => {
    if (url.endsWith('/.well-known/openid-configuration')) {
      return json({ device_authorization_endpoint: 'https://issuer.test/device', token_endpoint: 'https://issuer.test/token' });
    }
    tokenCalls += 1;
    return json({ id_token: fresh, refresh_token: 'refresh-new', expires_in: 900 });
  };

  const manager = new CredentialManager({ config: managerConfig(dir), fetchImpl: oidc(fetchImpl), logger: nullLogger(), now: () => Date.now() });
  const [first, second] = await Promise.all([manager.ensure(), manager.ensure()]);

  assert.equal(tokenCalls, 1);
  assert.equal(first.bearer, second.bearer);
  assert.equal(first.bearer, fresh);
  assert.deepEqual(first.tenant, { organizationId: 'org-1', workspaceId: 'ws-1' });

  const stored = readJson(credentialPath(dir));
  assert.equal(stored.refreshToken, 'refresh-new');
  assert.equal(stored.refreshGeneration, 2);
  assert.deepEqual(readJson(tenantPath(dir)).workspaceId, 'ws-1');
});

test('a rotated token survives tenant discovery failure and retries it', async (t) => {
  const dir = tempDir(t);
  writeJsonAtomic(credentialPath(dir), {
    kind: 'oidc',
    idToken: idToken({ sub: 'user-1', exp: 1_000 }),
    refreshToken: 'refresh-old',
    expiresAt: 1_000_000,
    refreshGeneration: 1,
    subject: 'user-1',
    issuer: SETTINGS.issuer,
    clientId: SETTINGS.clientId,
    audience: SETTINGS.audience,
  });

  let workspaceCalls = 0;
  const fetchImpl = async (url) => {
    if (url.endsWith('/.well-known/openid-configuration')) {
      return json({ device_authorization_endpoint: 'https://issuer.test/device', token_endpoint: 'https://issuer.test/token' });
    }
    if (url.endsWith('/token')) {
      return json({ id_token: idToken({ sub: 'user-1' }), refresh_token: 'refresh-new', expires_in: 900 });
    }
    workspaceCalls += 1;
    if (workspaceCalls === 1) return json({ error: 'unavailable' }, 500);
    return json({ workspaces: [{ id: 'ws-1', organization_id: 'org-1' }] });
  };

  const manager = new CredentialManager({ config: managerConfig(dir), fetchImpl: oidc(fetchImpl), logger: nullLogger(), now: () => Date.now() });
  await assert.rejects(
    () => manager.ensure(),
    (error) => error instanceof AuthError && error.code === 'tenant_discovery_failed',
  );
  assert.equal(readJson(credentialPath(dir)).refreshToken, 'refresh-new');

  const recovered = await manager.ensure();
  assert.deepEqual(recovered.tenant, { organizationId: 'org-1', workspaceId: 'ws-1' });
  assert.deepEqual(readJson(credentialPath(dir)).tenant, { organizationId: 'org-1', workspaceId: 'ws-1' });
});

test('a dead refresh token needs a new login and is not retried forever', async (t) => {
  const dir = tempDir(t);
  writeJsonAtomic(credentialPath(dir), {
    kind: 'oidc',
    idToken: idToken({ sub: 'user-1', exp: 1_000 }),
    refreshToken: 'refresh-old',
    expiresAt: 1_000_000,
    refreshGeneration: 1,
    subject: 'user-1',
    tenant: { organizationId: 'org-1', workspaceId: 'ws-1' },
    issuer: SETTINGS.issuer,
    clientId: SETTINGS.clientId,
    audience: SETTINGS.audience,
  });
  const fetchImpl = async (url) => {
    if (url.endsWith('/.well-known/openid-configuration')) {
      return json({ device_authorization_endpoint: 'https://issuer.test/device', token_endpoint: 'https://issuer.test/token' });
    }
    return json({ error: 'invalid_grant' }, 400);
  };
  const manager = new CredentialManager({ config: managerConfig(dir), fetchImpl: oidc(fetchImpl), logger: nullLogger(), now: () => 1_100_000 });
  await assert.rejects(
    () => manager.ensure(),
    (error) => error instanceof AuthError && error.code === 'refresh_rejected' && /login/.test(error.message),
  );
  const status = await manager.status();
  assert.equal(status.needsLogin, true);
  assert.equal(readJson(credentialPath(dir)), undefined);
});

test('browser sign-in reads Retry-After seconds and dates, and falls back for junk', async () => {
  const now = Date.parse('2026-01-01T00:00:00Z');
  const waitFor = async (headers) => {
    const waits = [];
    let polls = 0;
    const fetchImpl = async (url) => {
      if (url === 'https://console.mistral.ai/api/vibe/sign-in') {
        return json({
          process_id: 'proc-1',
          sign_in_url: 'https://console.mistral.ai/codestral/cli/authenticate?process_id=proc-1',
          poll_url: 'https://console.mistral.ai/api/vibe/sign-in/proc-1',
          expires_at: new Date(now + 600_000).toISOString(),
        });
      }
      if (url.endsWith('/proc-1')) {
        polls += 1;
        if (polls === 1) return new Response('{}', { status: 429, headers: { 'content-type': 'application/json', ...headers } });
        return json({ status: 'completed', exchange_token: 'xt-1' });
      }
      if (url.endsWith('/exchange')) return json({ api_key: 'key-1' });
      throw new Error(`unexpected request: ${url}`);
    };
    await browserSignIn({ fetchImpl, onAuth: () => {}, now: () => now, sleep: async (milliseconds) => { waits.push(milliseconds); } });
    return waits;
  };

  assert.deepEqual(await waitFor({ 'retry-after': '20' }), [20_000]);
  assert.deepEqual(await waitFor({ 'retry-after': new Date(now + 25_000).toUTCString() }), [25_000]);
  assert.deepEqual(await waitFor({}), [3_000]);
  assert.deepEqual(await waitFor({ 'retry-after': 'soon' }), [3_000]);
  assert.deepEqual(await waitFor({ 'retry-after-ms': '7000', 'retry-after': '20' }), [7_000]);
});

test('workspace discovery pages to a pinned workspace instead of falling through', async () => {
  const offsets = [];
  const firstPage = Array.from({ length: 100 }, (_, index) => ({ id: `ws-${index}`, organization_id: 'org-1' }));
  const fetchImpl = async (url) => {
    const offset = Number(new URL(url).searchParams.get('offset'));
    offsets.push(offset);
    return json({ workspaces: offset === 0 ? firstPage : [{ id: 'pinned-ws', organization_id: 'org-2' }] });
  };

  const tenant = await discoverTenant('synthetic', { baseUrl: 'https://api.test/v1', workspaceId: 'pinned-ws', fetchImpl });
  assert.deepEqual(tenant, { organizationId: 'org-2', workspaceId: 'pinned-ws' });
  assert.deepEqual(offsets, [0, 100]);
});

test('an inaccessible workspace pin fails instead of billing another workspace', async () => {
  await assert.rejects(
    () => discoverTenant('synthetic', {
      baseUrl: 'https://api.test/v1',
      workspaceId: 'pinned-missing',
      fetchImpl: async () => json({ workspaces: [{ id: 'other-workspace', organization_id: 'other-org' }] }),
    }),
    (error) => error instanceof AuthError && error.code === 'tenant_pinned_missing' && /workspace/.test(error.message),
  );
  await assert.rejects(
    () => discoverTenant('synthetic', {
      baseUrl: 'https://api.test/v1',
      organizationId: 'org-missing',
      fetchImpl: async () => json({ workspaces: [{ id: 'other-workspace', organization_id: 'other-org' }] }),
    }),
    (error) => error instanceof AuthError && error.code === 'tenant_pinned_missing' && /organization/.test(error.message),
  );
});

function browserLoginFetch(budget) {
  return async (url, init) => {
    const body = typeof init?.body === 'string' ? JSON.parse(init.body) : {};
    if (url === 'https://console.mistral.ai/api/vibe/sign-in') {
      return json({
        process_id: 'proc-1',
        sign_in_url: 'https://console.mistral.ai/codestral/cli/authenticate?process_id=proc-1',
        poll_url: 'https://console.mistral.ai/api/vibe/sign-in/proc-1',
        expires_at: new Date(Date.now() + 60_000).toISOString(),
      });
    }
    if (url.endsWith('/proc-1')) return json({ status: 'completed', exchange_token: 'xt-1' });
    if (url.endsWith('/exchange')) {
      assert.equal(typeof body.code_verifier, 'string');
      return json({ api_key: 'minted-vibe-key' });
    }
    if (url.endsWith('/models')) return json({ object: 'list', data: [] });
    if (url.includes('/billing/budget')) return json(budget);
    throw new Error(`unexpected request: ${url}`);
  };
}

test('an OIDC bearer is never sent to an upstream outside its audience origin', async (t) => {
  const dir = tempDir(t);
  writeJsonAtomic(credentialPath(dir), {
    kind: 'oidc',
    idToken: idToken({ sub: 'user-1' }),
    refreshToken: 'refresh-old',
    expiresAt: Date.now() + 3_600_000,
    refreshGeneration: 1,
    subject: 'user-1',
    issuer: SETTINGS.issuer,
    clientId: SETTINGS.clientId,
    audience: SETTINGS.audience,
  });
  let calls = 0;
  const noFetch = (async () => {
    calls += 1;
    throw new Error('the rejected server must not be reached');
  });
  const manager = new CredentialManager({
    config: managerConfig(dir, { upstream: 'https://api.eu.mistral.ai/v1' }),
    fetchImpl: noFetch,
    logger: nullLogger(),
    now: () => Date.now(),
  });
  await assert.rejects(
    () => manager.ensure(),
    (error) => error instanceof AuthError && error.code === 'credential_destination',
  );
  assert.equal(calls, 0);

  const keyDir = tempDir(t);
  writeJsonAtomic(credentialPath(keyDir), { kind: 'api_key', version: 1, apiKey: 'custom-key' });
  const keyManager = new CredentialManager({
    config: managerConfig(keyDir, { upstream: 'https://custom.test/v1' }),
    fetchImpl: noFetch,
    logger: nullLogger(),
  });
  assert.equal((await keyManager.ensure()).bearer, 'custom-key');
  assert.equal(calls, 0);

  const deviceManager = new CredentialManager({
    config: managerConfig(tempDir(t), { upstream: 'https://api.eu.mistral.ai/v1' }),
    fetchImpl: noFetch,
    logger: nullLogger(),
  });
  await assert.rejects(
    () => deviceManager.loginDeviceCode(),
    (error) => error instanceof AuthError && error.code === 'credential_destination',
  );
  assert.equal(calls, 0);
});

for (const [label, budget] of [
  ['no allowance', { vibe_budget: { usage_percentage: 1 } }],
  ['zero allowance', { vibe_budget: { usage_percentage: 1, initial_budget: 0 } }],
]) {
  test(`browser login stores an unknown-meter key for ${label}`, async (t) => {
    const dir = tempDir(t);
    const manager = new CredentialManager({
      config: managerConfig(dir),
      fetchImpl: browserLoginFetch(budget),
      logger: nullLogger(),
      onAuth: () => {},
    });
    const result = await manager.loginBrowser();
    assert.equal(result.kind, 'api_key');
    assert.deepEqual(result.quota, { vibe_budget: {} });
    assert.equal(readJson(credentialPath(dir)).apiKey, 'minted-vibe-key');
  });
}

function deviceLoginFetch(budget) {
  let tokenCalls = 0;
  return async (url) => {
    if (url.endsWith('/.well-known/openid-configuration')) {
      return json({ device_authorization_endpoint: 'https://issuer.test/device', token_endpoint: 'https://issuer.test/token' });
    }
    if (url === 'https://issuer.test/device') {
      return json({ device_code: 'device-1', user_code: 'ABCD-EFGH', verification_uri: 'https://issuer.test/verify', expires_in: 60, interval: 1 });
    }
    if (url === 'https://issuer.test/token') {
      tokenCalls += 1;
      if (tokenCalls === 1) return json({ error: 'authorization_pending' });
      return json({ id_token: idToken({ sub: 'user-1' }), refresh_token: 'refresh-1', expires_in: 900 });
    }
    if (url.endsWith('/models')) return json({ object: 'list', data: [] });
    if (url.includes('/users/me/workspaces')) return json({ workspaces: [{ id: 'ws-1', organization_id: 'org-1' }] });
    if (url.includes('/billing/budget')) return json(budget);
    throw new Error(`unexpected request: ${url}`);
  };
}

for (const [label, budget] of [
  ['no allowance', { vibe_budget: { usage_percentage: 1 } }],
  ['zero allowance', { vibe_budget: { usage_percentage: 1, initial_budget: 0 } }],
]) {
  test(`device login stores an unknown-meter grant for ${label}`, async (t) => {
    const dir = tempDir(t);
    const manager = new CredentialManager({
      config: managerConfig(dir),
      fetchImpl: oidc(deviceLoginFetch(budget)),
      logger: nullLogger(),
      now: () => Date.now(),
    });
    const result = await manager.loginDeviceCode();
    assert.deepEqual(result.quota, { vibe_budget: {} });
    assert.equal(readJson(credentialPath(dir)).kind, 'oidc');
    assert.equal(readJson(credentialPath(dir)).issuer, SETTINGS.issuer);
  });
}

test('an oversized control-plane body rejects before parsing', async () => {
  const oversized = JSON.stringify({
    padding: 'x'.repeat(2_100_000),
    process_id: 'proc-1',
    sign_in_url: 'https://console.mistral.ai/codestral/cli/authenticate?process_id=proc-1',
    poll_url: 'https://console.mistral.ai/api/vibe/sign-in/proc-1',
    expires_at: new Date(Date.now() + 60_000).toISOString(),
  });
  let exchangeCalls = 0;
  await assert.rejects(
    () => browserSignIn({
      fetchImpl: async (url) => {
        if (url === 'https://console.mistral.ai/api/vibe/sign-in') return new Response(oversized);
        exchangeCalls += 1;
        throw new Error(`unexpected request: ${url}`);
      },
      onAuth: () => {},
    }),
    (error) => error instanceof AuthError && error.code === 'control_plane_too_large',
  );
  assert.equal(exchangeCalls, 0);
});
