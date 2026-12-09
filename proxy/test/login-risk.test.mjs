import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { spawn } from 'node:child_process';
import { mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const MAIN = fileURLToPath(new URL('../main.mjs', import.meta.url));
const PROMPT = 'Type "yes" to continue:';
const CANCELLED = 'login cancelled: no billing and account-risk consent';

function cleanEnv() {
  const env = { ...process.env };
  for (const key of Object.keys(env)) {
    if (key.startsWith('MISTRAL_') || key === 'VIBE_API_KEY' || key === 'VIBE_CLI_OIDC_ISSUER') delete env[key];
  }
  return env;
}

function workspace(t) {
  const dir = mkdtempSync(join(tmpdir(), 'mistral-vibe-login-risk-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

/** Run the real CLI login with the given stdin; undefined means EOF. */
function runLogin(t, args, input) {
  t.after(() => { /* child is awaited below */ });
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [MAIN, 'login', ...args], {
      env: cleanEnv(),
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', (chunk) => { stdout += chunk; });
    child.stderr.on('data', (chunk) => { stderr += chunk; });
    const timer = setTimeout(() => {
      child.kill();
      reject(new Error('the login CLI did not finish'));
    }, 20_000);
    child.on('error', (error) => {
      clearTimeout(timer);
      reject(error);
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      resolve({ code, stdout, stderr });
    });
    child.stdin.end(input);
  });
}

function token() {
  const encode = (value) => Buffer.from(JSON.stringify(value)).toString('base64url');
  return `${encode({ alg: 'none', typ: 'JWT' })}.${encode({ sub: 'user@example.test', exp: Math.floor(Date.now() / 1000) + 3_600 })}.signature`;
}

async function startStub(t) {
  const hits = [];
  const server = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    hits.push({ method: req.method, url: req.url, body: Buffer.concat(chunks).toString('utf8') });
    const base = `http://127.0.0.1:${server.address().port}`;
    const json = (value, status = 200) => {
      res.writeHead(status, { 'content-type': 'application/json' });
      res.end(JSON.stringify(value));
    };

    if (req.method === 'POST' && req.url === '/api/vibe/sign-in') {
      json({
        process_id: 'p1',
        sign_in_url: `${base}/signin/p1`,
        poll_url: `${base}/api/vibe/sign-in/p1/status`,
        expires_at: new Date(Date.now() + 60_000).toISOString(),
      });
      return;
    }
    if (req.method === 'GET' && req.url === '/api/vibe/sign-in/p1/status') {
      json({ status: 'completed', exchange_token: 'exchange-1' });
      return;
    }
    if (req.method === 'POST' && req.url === '/api/vibe/sign-in/p1/exchange') {
      json({ api_key: 'vibe-key-browser' });
      return;
    }
    if (req.method === 'GET' && req.url.startsWith('/v1/billing/budget')) {
      json({
        vibe_budget: { usage_percentage: 5, initial_budget: 10, currency: 'USD', payg_enabled: true },
        api_budget: { usage_percentage: 0 },
      });
      return;
    }
    if (req.method === 'GET' && req.url.startsWith('/v1/users/me/workspaces')) {
      json({ workspaces: [{ id: 'workspace-1', organization_id: 'org-1' }] });
      return;
    }
    if (req.method === 'GET' && req.url === '/.well-known/openid-configuration') {
      json({ device_authorization_endpoint: `${base}/device`, token_endpoint: `${base}/token` });
      return;
    }
    if (req.method === 'POST' && req.url === '/device') {
      json({
        device_code: 'device-1',
        user_code: 'ABCD-EFGH',
        verification_uri: `${base}/verify`,
        expires_in: 30,
        interval: 1,
      });
      return;
    }
    if (req.method === 'POST' && req.url === '/token') {
      json({ id_token: token(), refresh_token: 'refresh-1', expires_in: 3_600 });
      return;
    }
    json({ detail: 'unknown stub route' }, 404);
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
  return { base, hits };
}

function browserArgs(stub, dataDir) {
  return ['--console', stub.base, '--upstream', `${stub.base}/v1`, '--data-dir', dataDir];
}

function deviceArgs(stub, dataDir) {
  return [
    '--device-code',
    '--issuer', stub.base,
    '--client-id', 'client-id',
    '--audience', 'https://api.test',
    '--upstream', `${stub.base}/v1`,
    '--data-dir', dataDir,
  ];
}

function assertRiskWarning(text) {
  assert.match(text, /API\/PAYG billing/);
  assert.match(text, /limit/i);
  assert.match(text, /lock/i);
  assert.match(text, /suspend/i);
  assert.match(text, /ban/i);
  assert.match(text, /Type "yes" to continue:/);
}

test('declined login prompts, warns, and has no effects', async (t) => {
  const stub = await startStub(t);
  for (const [label, input] of [['no', 'no\n'], ['blank', '\n'], ['EOF', undefined]]) {
    const dataDir = workspace(t);
    const result = await runLogin(t, browserArgs(stub, dataDir), input);
    assert.equal(result.code, 1, `${label}: refused login exits non-zero`);
    assertRiskWarning(result.stderr + result.stdout);
    assert.match(result.stderr, new RegExp(CANCELLED));
    assert.deepEqual(readdirSync(dataDir), [], `${label}: no credential, tenant, or lock file`);
  }
  assert.equal(stub.hits.length, 0);
});

test('each explicit login reprompts; consent is not remembered', async (t) => {
  const stub = await startStub(t);
  const dataDir = workspace(t);
  for (let run = 0; run < 2; run += 1) {
    const result = await runLogin(t, browserArgs(stub, dataDir), 'no\n');
    assert.equal(result.code, 1);
    assert.equal(result.stdout.includes(PROMPT), true);
    assert.match(result.stderr, new RegExp(CANCELLED));
  }
  assert.deepEqual(readdirSync(dataDir), []);
  assert.equal(stub.hits.length, 0);
});

test('a typed yes continues browser sign-in, and PAYG names the billed allowance', async (t) => {
  const stub = await startStub(t);
  const dataDir = workspace(t);
  const result = await runLogin(t, browserArgs(stub, dataDir), 'yes\n');

  assert.equal(result.code, 0, result.stderr + result.stdout);
  assertRiskWarning(result.stderr + result.stdout);
  assert.match(result.stdout, /Signed in; the Vibe API key does not expire/);
  assert.match(result.stderr, /API\/PAYG credits on whichever allowance Mistral bills/);
  assert.match(result.stderr, /does not guarantee continued Vibe-seat billing/);
  const stored = JSON.parse(readFileSync(join(dataDir, 'credentials.json'), 'utf8'));
  assert.equal(stored.kind, 'api_key');
  assert.equal(stored.apiKey, 'vibe-key-browser');
  assert.ok(stub.hits.some((hit) => hit.url === '/api/vibe/sign-in'));
});

test('a typed yes continues the device path', async (t) => {
  const stub = await startStub(t);
  const dataDir = workspace(t);
  const result = await runLogin(t, deviceArgs(stub, dataDir), 'yes\n');

  assert.equal(result.code, 0, result.stderr + result.stdout);
  assert.match(result.stdout, /Signed in \(account/);
  assert.match(result.stderr, /does not guarantee continued Vibe-seat billing/);
  const stored = JSON.parse(readFileSync(join(dataDir, 'credentials.json'), 'utf8'));
  assert.equal(stored.kind, 'oidc');
  assert.ok(stub.hits.some((hit) => hit.url === '/.well-known/openid-configuration'));
});
