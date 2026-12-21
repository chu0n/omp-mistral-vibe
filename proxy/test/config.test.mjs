import assert from 'node:assert/strict';
import test from 'node:test';
import { ConfigError, parseArgv, resolveConfig } from '../config.mjs';

const base = { env: { MISTRAL_VIBE_PROXY_HOME: 'C:/tmp/mistral-vibe-proxy-test' }, platform: 'win32', home: 'C:/tmp' };

test('the browser console origin is configurable', () => {
  assert.equal(resolveConfig({}, base).console, 'https://console.mistral.ai');
  assert.equal(resolveConfig({}, { ...base, env: { ...base.env, MISTRAL_VIBE_CONSOLE: 'http://localhost:8080' } }).console, 'http://localhost:8080');
  assert.equal(resolveConfig({ console: 'https://console.example.com' }, base).console, 'https://console.example.com');
});

test('ambient MISTRAL_API_KEY is ignored; VIBE_API_KEY is explicit', () => {
  const ignored = resolveConfig({}, { ...base, env: { ...base.env, MISTRAL_API_KEY: 'studio-key' } });
  assert.equal(ignored.apiKey, undefined);

  const explicit = resolveConfig({}, { ...base, env: { ...base.env, VIBE_API_KEY: 'vibe-key' } });
  assert.equal(explicit.apiKey, 'vibe-key');
});

test('credential sources prefer CLI over environment, and direct keys within a tier', () => {
  const env = { ...base.env, VIBE_API_KEY: 'env-key', MISTRAL_VIBE_PROXY_API_KEY_FILE: 'env-file' };
  for (const [options, vars, key, file] of [
    [{ apiKeyFile: 'cli-file' }, env, undefined, 'cli-file'],
    [{ apiKey: 'cli-key' }, { ...env, VIBE_API_KEY: '' }, 'cli-key', undefined],
    [{ apiKey: 'cli-key', apiKeyFile: 'cli-file' }, env, 'cli-key', undefined],
    [{}, env, 'env-key', undefined],
    [{}, base.env, undefined, undefined],
  ]) {
    const config = resolveConfig(options, { ...base, env: vars });
    assert.equal(config.apiKey, key);
    assert.equal(config.apiKeyFile, file);
  }
});

test('a non-loopback bind refuses to start without a client token', () => {
  assert.throws(
    () => resolveConfig({ host: '0.0.0.0' }, base),
    (error) => error instanceof ConfigError && /non-loopback/.test(error.message),
  );
  const allowed = resolveConfig({ host: '0.0.0.0', token: 'client-token' }, base);
  assert.equal(allowed.token, 'client-token');
});

test('negated flags are accepted only for known flags', () => {
  assert.deepEqual(parseArgv(['serve', '--no-allow-anonymous']).options, { allowAnonymous: false });
  assert.throws(
    () => parseArgv(['serve', '--no-such-option']),
    (error) => error instanceof ConfigError && /Unknown flag/.test(error.message),
  );
  const env = { ...base.env, MISTRAL_VIBE_PROXY_ALLOW_ANONYMOUS: '1' };
  assert.equal(resolveConfig({ allowAnonymous: false }, { ...base, env }).allowAnonymous, false);
  assert.equal(resolveConfig({}, { ...base, env }).allowAnonymous, true);
});

test('boolean flags and environment values reject typos instead of guessing', () => {
  assert.deepEqual(parseArgv(['serve', '--allow-anonymous=0']).options, { allowAnonymous: false });
  assert.deepEqual(parseArgv(['serve', '--allow-anonymous=yes']).options, { allowAnonymous: true });
  assert.deepEqual(parseArgv(['login', '--device-code']).options, { deviceCode: true });
  assert.throws(
    () => parseArgv(['serve', '--allow-anonymous=maybe']),
    (error) => error instanceof ConfigError && /must be true or false/.test(error.message),
  );
  assert.throws(
    () => parseArgv(['serve', '--no-allow-anonymous=true']),
    (error) => error instanceof ConfigError && /does not take a value/.test(error.message),
  );

  const off = { ...base.env, MISTRAL_VIBE_PROXY_ALLOW_ANONYMOUS: 'off' };
  assert.equal(resolveConfig({}, { ...base, env: off }).allowAnonymous, false);
  const typo = { ...base.env, MISTRAL_VIBE_PROXY_ALLOW_ANONYMOUS: 'tru' };
  assert.throws(
    () => resolveConfig({}, { ...base, env: typo }),
    (error) => error instanceof ConfigError && /must be true or false/.test(error.message),
  );
});
