import assert from 'node:assert/strict';
import test from 'node:test';
import { ConfigError, resolveConfig } from '../config.mjs';

const base = { env: { MISTRAL_VIBE_PROXY_HOME: 'C:/tmp/mistral-vibe-proxy-test' }, platform: 'win32', home: 'C:/tmp' };

test('ambient MISTRAL_API_KEY is ignored; VIBE_API_KEY is explicit', () => {
  const ignored = resolveConfig({}, { ...base, env: { ...base.env, MISTRAL_API_KEY: 'studio-key' } });
  assert.equal(ignored.apiKey, undefined);

  const explicit = resolveConfig({}, { ...base, env: { ...base.env, VIBE_API_KEY: 'vibe-key' } });
  assert.equal(explicit.apiKey, 'vibe-key');
});

test('a non-loopback bind refuses to start without a client token', () => {
  assert.throws(
    () => resolveConfig({ host: '0.0.0.0' }, base),
    (error) => error instanceof ConfigError && /non-loopback/.test(error.message),
  );
  const allowed = resolveConfig({ host: '0.0.0.0', token: 'client-token' }, base);
  assert.equal(allowed.token, 'client-token');
});
