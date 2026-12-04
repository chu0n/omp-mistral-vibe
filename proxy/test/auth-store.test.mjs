import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import {
  StoreError,
  assertOutsideRepository,
  credentialPath,
  fileMode,
  lockPath,
  readJson,
  tenantPath,
  withLock,
  writeJsonAtomic,
} from '../store.mjs';
import { AuthError, CredentialManager, refreshCredential, startDeviceLogin } from '../auth.mjs';
import { nullLogger } from '../log.mjs';

const SETTINGS = {
  issuer: 'https://issuer.test',
  clientId: 'client-id',
  audience: 'https://api.test',
  scope: 'openid offline_access',
};

function tempDir(t) {
  const dir = mkdtempSync(join(tmpdir(), 'mistral-vibe-proxy-test-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function idToken(claims) {
  const encode = (value) => Buffer.from(JSON.stringify(value)).toString('base64url');
  return `${encode({ alg: 'none', typ: 'JWT' })}.${encode(claims)}.signature`;
}

function json(body, status = 200) {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
}

test('an atomic write lands, parses, and is mode 0600 on POSIX', (t) => {
  const dir = tempDir(t);
  const file = credentialPath(dir);
  writeJsonAtomic(file, { hello: 'world' });
  assert.deepEqual(readJson(file), { hello: 'world' });
  if (process.platform !== 'win32') assert.equal(fileMode(file), 0o600);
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

  writeFileSync(lock, '999999 1');
  const stolen = await withLock(lock, async () => 'stolen', { timeoutMs: 200 });
  assert.equal(stolen, 'stolen');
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
      return json({ id_token: idToken({ sub: 'user-1', exp: 2_000 }), refresh_token: 'refresh-1', expires_in: 900 });
    }
    throw new Error(`unexpected url ${url}`);
  };

  const prompts = [];
  const tokens = await startDeviceLogin({ fetchImpl, settings: SETTINGS, onDeviceCode: (prompt) => prompts.push(prompt), minIntervalMs: 1 });

  assert.equal(prompts.length, 1);
  assert.equal(prompts[0].userCode, 'ABCD-EFGH');
  assert.equal(prompts[0].expiresInSeconds, 60);
  assert.equal(tokens.subject, 'user-1');
  assert.equal(tokens.refreshToken, 'refresh-1');
  assert.equal(tokens.expiresAt, 2_000_000);
  assert.equal(tokenCalls, 2);
});

test('a rejected device grant fails with the provider error, never a token', async () => {
  const fetchImpl = async (url) => {
    if (url.endsWith('/.well-known/openid-configuration')) {
      return json({ device_authorization_endpoint: 'https://issuer.test/device', token_endpoint: 'https://issuer.test/token' });
    }
    if (url === 'https://issuer.test/device') {
      return json({ device_code: 'device-1', user_code: 'CODE', verification_uri: 'https://issuer.test/verify', expires_in: 10, interval: 1 });
    }
    return json({ error: 'access_denied', error_description: 'the user refused' });
  };
  await assert.rejects(
    () => startDeviceLogin({ fetchImpl, settings: SETTINGS, minIntervalMs: 1, timeoutMs: 5_000 }),
    (error) => error instanceof AuthError && error.code === 'device_login_failed' && /access_denied/.test(error.message),
  );
});

test('refresh adopts the rotated id token and refresh token', async () => {
  const credential = {
    refreshToken: 'refresh-old',
    idToken: idToken({ sub: 'user-1', exp: 1_000 }),
    expiresAt: 1_000_000,
    refreshGeneration: 2,
    subject: 'user-1',
  };
  const fetchImpl = async (url) => {
    if (url.endsWith('/.well-known/openid-configuration')) {
      return json({ device_authorization_endpoint: 'https://issuer.test/device', token_endpoint: 'https://issuer.test/token' });
    }
    return json({ id_token: idToken({ sub: 'user-1', exp: 2_000 }), refresh_token: 'refresh-new', expires_in: 900 });
  };

  const next = await refreshCredential(credential, { fetchImpl, settings: SETTINGS, now: () => 1_000_000 });
  assert.equal(next.refreshToken, 'refresh-new');
  assert.equal(next.expiresAt, 2_000_000);
  assert.equal(next.refreshGeneration, 3);
  assert.equal(next.subject, 'user-1');
});

test('refresh retries a 5xx and fails a 4xx at once', async () => {
  const credential = { refreshToken: 'refresh-old', idToken: idToken({ sub: 'user-1', exp: 1_000 }), expiresAt: 1_000_000 };

  let attempts = 0;
  const flaky = async (url) => {
    if (url.endsWith('/.well-known/openid-configuration')) {
      return json({ device_authorization_endpoint: 'https://issuer.test/device', token_endpoint: 'https://issuer.test/token' });
    }
    attempts += 1;
    if (attempts === 1) return json({ error: 'server_error' }, 503);
    return json({ id_token: idToken({ sub: 'user-1', exp: 2_000 }), expires_in: 900 });
  };
  const recovered = await refreshCredential(credential, { fetchImpl: flaky, settings: SETTINGS, now: () => 1_000_000 });
  assert.equal(attempts, 2);
  assert.equal(recovered.expiresAt, 2_000_000);

  let rejectedAttempts = 0;
  const rejected = async (url) => {
    if (url.endsWith('/.well-known/openid-configuration')) {
      return json({ device_authorization_endpoint: 'https://issuer.test/device', token_endpoint: 'https://issuer.test/token' });
    }
    rejectedAttempts += 1;
    return json({ error: 'invalid_grant' }, 400);
  };
  await assert.rejects(
    () => refreshCredential(credential, { fetchImpl: rejected, settings: SETTINGS, now: () => 1_000_000 }),
    (error) => error instanceof AuthError && error.code === 'refresh_rejected',
  );
  assert.equal(rejectedAttempts, 1);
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
  };
  writeJsonAtomic(credentialPath(dir), expired);

  let tokenCalls = 0;
  const fetchImpl = async (url) => {
    if (url.endsWith('/.well-known/openid-configuration')) {
      return json({ device_authorization_endpoint: 'https://issuer.test/device', token_endpoint: 'https://issuer.test/token' });
    }
    tokenCalls += 1;
    return json({ id_token: idToken({ sub: 'user-1', exp: 2_000 }), refresh_token: 'refresh-new', expires_in: 900 });
  };

  const manager = new CredentialManager({ config: managerConfig(dir), fetchImpl, logger: nullLogger(), now: () => 1_100_000 });
  const [first, second] = await Promise.all([manager.ensure(), manager.ensure()]);

  assert.equal(tokenCalls, 1);
  assert.equal(first.bearer, second.bearer);
  assert.equal(first.bearer, idToken({ sub: 'user-1', exp: 2_000 }));
  assert.deepEqual(first.tenant, { organizationId: 'org-1', workspaceId: 'ws-1' });

  const stored = readJson(credentialPath(dir));
  assert.equal(stored.refreshToken, 'refresh-new');
  assert.equal(stored.refreshGeneration, 2);
  assert.deepEqual(readJson(tenantPath(dir)).workspaceId, 'ws-1');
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
  });
  const fetchImpl = async (url) => {
    if (url.endsWith('/.well-known/openid-configuration')) {
      return json({ device_authorization_endpoint: 'https://issuer.test/device', token_endpoint: 'https://issuer.test/token' });
    }
    return json({ error: 'invalid_grant' }, 400);
  };
  const manager = new CredentialManager({ config: managerConfig(dir), fetchImpl, logger: nullLogger(), now: () => 1_100_000 });
  await assert.rejects(
    () => manager.ensure(),
    (error) => error instanceof AuthError && error.code === 'credential_expired' && /login/.test(error.message),
  );
  const status = await manager.status();
  assert.equal(status.needsLogin, true);
});
