/**
 * OIDC device grant, token refresh, tenant discovery, and the credential
 * manager that ties them to the store.
 *
 * The bearer is the OIDC id token, not an API key: the API accepts it once the
 * request names the account's organization and workspace. Refresh tokens are
 * single-use, so a refresh must persist the rotated value before the new access
 * token is used, and only one refresh may run at a time across processes.
 */

import { createHash, randomBytes } from 'node:crypto';
import { accessSync, constants as fsConstants } from 'node:fs';
import { setTimeout as delay } from 'node:timers/promises';
import { OidcError, assertOidcDestination, discover, isOAuthErrorCode, prefetchJwks, validateIdToken } from '../extensions/lib/oidc.mjs';
import { assertOutsideRepository, credentialPath, lockPath, readJson, removeFile, tenantPath, withLock, writeJsonAtomic } from './store.mjs';

const REFRESH_SKEW_MS = 120_000;
const REQUEST_TIMEOUT_MS = 15_000;
const QUOTA_TIMEOUT_MS = 15_000;
const DEFAULT_CONSOLE_ORIGIN = 'https://console.mistral.ai';
const CONSOLE_API_PATH = '/api';
const SIGNIN_TIMEOUT_MS = 30_000;
const SIGNIN_POLL_MS = 3_000;
const SIGNIN_MAX_FAILURES = 3;
const SIGNIN_MAX_RETRY_MS = 30_000;
const MAX_CONTROL_PLANE_BYTES = 2_000_000;

/** The caller's signal plus a per-request deadline; a dead socket must not hang login. */
function bounded(signal) {
  const deadline = AbortSignal.timeout(REQUEST_TIMEOUT_MS);
  return signal ? AbortSignal.any([signal, deadline]) : deadline;
}

/** The configured browser console; an origin only, so the /api split stays fixed. */
function resolveConsoleOrigin(value) {
  const raw = typeof value === 'string' && value.trim() !== '' ? value.trim() : DEFAULT_CONSOLE_ORIGIN;
  const withScheme = /^[a-z][a-z0-9+.-]*:\/\//i.test(raw) ? raw : `https://${raw}`;
  let url;
  try {
    url = new URL(withScheme);
  } catch {
    throw new AuthError('browser_login_invalid', 'The configured console must be an http(s) origin.');
  }
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.pathname !== '/' || url.search || url.hash) {
    throw new AuthError('browser_login_invalid', 'The configured console must be an http(s) origin without a path.');
  }
  return url.origin;
}

export class AuthError extends Error {
  constructor(code, message, { status = 401, retryable = false } = {}) {
    super(message);
    this.name = 'AuthError';
    this.code = code;
    this.status = status;
    this.retryable = retryable;
  }
}

/**
 * A control-plane answer is small. Read it under a byte cap before parsing so
 * an oversized vendor or relay body cannot exhaust memory; the inference
 * stream never passes through here.
 */
async function readBoundedJson(response, limit = MAX_CONTROL_PLANE_BYTES) {
  const body = response.body;
  if (!body) return undefined;
  const reader = body.getReader();
  const chunks = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > limit) {
        await reader.cancel().catch(() => {});
        throw new AuthError('control_plane_too_large', 'The control-plane response exceeded the size limit.', { status: 502 });
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } catch {
    return undefined;
  }
}

/** Retry-After is either seconds or an HTTP-date; a missing ms header must not win. */
function retryAfterMs(headers, floorMs, nowMs) {
  const milliseconds = headers.get('retry-after-ms');
  if (milliseconds !== null && milliseconds.trim() !== '') {
    const parsed = Number(milliseconds);
    if (Number.isFinite(parsed) && parsed >= 0) return Math.min(Math.max(parsed, floorMs), SIGNIN_MAX_RETRY_MS);
  }
  const raw = headers.get('retry-after');
  if (raw !== null && raw.trim() !== '') {
    const text = raw.trim();
    const seconds = Number(text);
    const parsed = Number.isFinite(seconds) ? seconds * 1_000 : Date.parse(text) - nowMs;
    if (Number.isFinite(parsed)) return Math.min(Math.max(parsed, floorMs), SIGNIN_MAX_RETRY_MS);
  }
  return floorMs;
}

export function settingsFor(config) {
  return {
    issuer: config.issuer,
    clientId: config.clientId,
    audience: config.audience,
    scope: config.scope,
  };
}

/** The shared validator's fixed codes map to the proxy's own closed surface. */
function authFromOidc(error, fallback) {
  if (!(error instanceof OidcError)) return error;
  if (error.code === 'CALLBACK_ABORTED') return new AuthError('device_login_cancelled', 'Sign-in was cancelled.');
  return new AuthError(fallback.code, fallback.message, fallback.options);
}

/** Refuse an OIDC bearer for a configured upstream outside its audience origin. */
function assertUpstream(upstream, audience) {
  try {
    assertOidcDestination(upstream, audience);
  } catch {
    throw new AuthError('credential_destination', 'The configured upstream is not this OIDC audience origin; the bearer was not sent.', { status: 401 });
  }
}

export async function oidcEndpoints(issuer, fetchImpl = fetch, signal) {
  try {
    const meta = await discover(issuer, { fetch: fetchImpl, signal });
    if (!meta.deviceEndpoint) {
      throw new AuthError('oidc_discovery_incomplete', 'OIDC discovery does not advertise a device grant.', { status: 502 });
    }
    return { deviceEndpoint: meta.deviceEndpoint, tokenEndpoint: meta.tokenEndpoint, jwksUri: meta.jwksUri };
  } catch (error) {
    if (error instanceof AuthError) throw error;
    throw new AuthError('oidc_discovery_failed', 'OIDC discovery failed.', { status: 502, retryable: true });
  }
}

async function postForm(fetchImpl, url, fields, signal) {
  const response = await fetchImpl(url, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded', accept: 'application/json' },
    body: new URLSearchParams(fields).toString(),
    redirect: 'error',
    signal: bounded(signal),
  });
  const payload = (await readBoundedJson(response)) ?? {};
  return { response, payload };
}

/**
 * A 5xx or a dropped socket leaves the request unsettled rather than answered, so
 * a device poll or a sign-in exchange retries it instead of discarding an
 * approval; the issuer rejects a spent one-time code with a 4xx, not a retry.
 */
async function postFormRetry(fetchImpl, url, fields, signal) {
  let last;
  let lastError;
  for (let attempt = 0; attempt < 3; attempt += 1) {
    try {
      last = await postForm(fetchImpl, url, fields, signal);
      if (last.response.status < 500 && last.response.status !== 429) return last;
    } catch (error) {
      if (signal?.aborted) throw error;
      lastError = error;
    }
    if (attempt < 2) await delay(400 * 2 ** attempt);
  }
  // A dead socket is not an HTTP answer: surface the real failure.
  if (!last) throw lastError ?? new AuthError('device_unreachable', 'The sign-in service could not be reached.', { status: 503, retryable: true });
  return last;
}

async function readTokenResponse(payload, binding, now, jwksUri, fetchImpl, signal) {
  const idToken = payload?.id_token;
  if (typeof idToken !== 'string') return undefined;
  let claims;
  try {
    ({ claims } = await validateIdToken({
      idToken,
      issuer: binding.issuer,
      clientId: binding.clientId,
      jwksUri,
      fetch: fetchImpl,
      signal,
      accessToken: typeof payload.access_token === 'string' ? payload.access_token : undefined,
      nonceRequired: false,
      now,
    }));
  } catch (error) {
    throw authFromOidc(error, {
      code: 'device_token_invalid',
      message: 'The sign-in token could not be verified.',
      options: { status: 401 },
    });
  }
  return {
    issuer: binding.issuer,
    clientId: binding.clientId,
    audience: binding.audience,
    subject: claims.sub,
    idToken,
    refreshToken: typeof payload.refresh_token === 'string' ? payload.refresh_token : undefined,
    expiresAt: claims.exp * 1000,
    nonce: typeof binding.nonce === 'string' ? binding.nonce : undefined,
  };
}

/**
 * Run the device grant. `onDeviceCode` receives the code and the verification
 * URLs so a caller can print them; nothing here writes a token to stdout.
 */
export async function startDeviceLogin({ fetchImpl = fetch, settings, onDeviceCode, timeoutMs, signal, now = Date.now, minIntervalMs = 1_000 } = {}) {
  const meta = await oidcEndpoints(settings.issuer, fetchImpl, signal);
  const { response: started, payload: startPayload } = await postFormRetry(fetchImpl, meta.deviceEndpoint, {
    client_id: settings.clientId,
    scope: settings.scope,
    audience: settings.audience,
  }, signal);
  if (!started.ok) throw new AuthError('device_authorization_failed', `Device authorization answered HTTP ${started.status}.`, { status: 502 });

  const deviceCode = startPayload.device_code;
  const userCode = startPayload.user_code;
  const verificationUri = startPayload.verification_uri;
  if (typeof deviceCode !== 'string' || typeof userCode !== 'string' || typeof verificationUri !== 'string') {
    throw new AuthError('device_authorization_incomplete', 'Device authorization returned no code.');
  }

  const expiresIn = Number(startPayload.expires_in) || 600;
  const completeUri = typeof startPayload.verification_uri_complete === 'string' ? startPayload.verification_uri_complete : verificationUri;
  onDeviceCode?.({
    userCode,
    verificationUri,
    completeUri,
    expiresInSeconds: expiresIn,
    intervalSeconds: Number(startPayload.interval) || 5,
  });

  const deadline = now() + (timeoutMs ?? expiresIn * 1_000);
  let intervalMs = Math.max(minIntervalMs, (Number(startPayload.interval) || 5) * 1_000);

  while (now() < deadline) {
    if (signal?.aborted) throw new AuthError('device_login_cancelled', 'Sign-in was cancelled.');
    try {
      await delay(intervalMs, undefined, { signal });
    } catch {
      throw new AuthError('device_login_cancelled', 'Sign-in was cancelled.');
    }
    const { payload: poll } = await postFormRetry(fetchImpl, meta.tokenEndpoint, {
      grant_type: 'urn:ietf:params:oauth:grant-type:device_code',
      device_code: deviceCode,
      client_id: settings.clientId,
    }, signal);
    if (poll.error === 'authorization_pending') continue;
    if (poll.error === 'slow_down') {
      intervalMs += 5_000;
      continue;
    }
    if (poll.error) {
      const code = isOAuthErrorCode(poll.error) ? poll.error : 'authorization_error';
      throw new AuthError('device_login_failed', `The authorization server rejected device sign-in (${code}).`);
    }
    const tokens = await readTokenResponse(poll, settings, now, meta.jwksUri, fetchImpl, signal);
    if (!tokens) throw new AuthError('device_login_incomplete', 'The token response carried no id token.');
    return tokens;
  }

  throw new AuthError('device_login_timeout', 'Device approval did not finish in time.');
}

/**
 * The console browser sign-in used by the Vibe CLI and OMP's native Mistral
 * provider. The exchange mints a normal API key tied to the Vibe plan, so no
 * refresh token or OIDC tenant is involved.
 */
export async function browserSignIn({
  fetchImpl = fetch,
  onAuth,
  signal,
  now = Date.now,
  sleep = delay,
  pollIntervalMs = SIGNIN_POLL_MS,
  consoleOrigin = DEFAULT_CONSOLE_ORIGIN,
} = {}) {
  if (typeof onAuth !== 'function') {
    throw new AuthError('browser_login_no_host', 'Browser sign-in needs a host that can show the approval URL.');
  }
  const sleepFor = async (milliseconds) => {
    if (signal?.aborted) throw new AuthError('browser_login_cancelled', 'Sign-in was cancelled.');
    await sleep(milliseconds, undefined, { signal });
  };
  const request = async (url, init) => {
    if (signal?.aborted) throw new AuthError('browser_login_cancelled', 'Sign-in was cancelled.');
    const timeout = AbortSignal.timeout(SIGNIN_TIMEOUT_MS);
    const combined = signal ? AbortSignal.any([signal, timeout]) : timeout;
    try {
      const response = await fetchImpl(url, { ...init, signal: combined });
      const payload = await readBoundedJson(response);
      return { response, payload };
    } catch (error) {
      if (error instanceof AuthError) throw error;
      if (signal?.aborted) throw new AuthError('browser_login_cancelled', 'Sign-in was cancelled.');
      if (error?.name === 'TimeoutError') throw new AuthError('browser_login_timeout', 'The sign-in request timed out.');
      throw new AuthError('browser_login_unreachable', 'The sign-in service could not be reached.', { status: 503, retryable: true });
    }
  };
  consoleOrigin = resolveConsoleOrigin(consoleOrigin);
  const consoleUrl = (value, basePath, label) => {
    let url;
    try {
      url = new URL(String(value));
    } catch {
      throw new AuthError('browser_login_invalid', `The sign-in service returned an invalid ${label}.`);
    }
    if (url.origin !== consoleOrigin || (url.pathname !== basePath && !url.pathname.startsWith(`${basePath}/`))) {
      throw new AuthError('browser_login_invalid', `The sign-in service returned an unexpected ${label}.`);
    }
    return url.href;
  };

  const verifier = randomBytes(64).toString('base64url');
  const challenge = createHash('sha256').update(verifier).digest('base64url');
  const started = await request(`${consoleOrigin}${CONSOLE_API_PATH}/vibe/sign-in`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ code_challenge: challenge, code_challenge_method: 'S256' }),
  });
  if (!started.response.ok) {
    throw new AuthError('browser_login_start_failed', `The sign-in could not start (HTTP ${started.response.status}).`, { status: 502, retryable: started.response.status >= 500 });
  }
  const processId = started.payload?.process_id;
  const signInUrl = consoleUrl(started.payload?.sign_in_url, '', 'sign-in URL');
  const pollUrl = consoleUrl(started.payload?.poll_url, CONSOLE_API_PATH, 'poll URL');
  const expiresAt = Date.parse(started.payload?.expires_at);
  if (typeof processId !== 'string' || processId === '' || !Number.isFinite(expiresAt)) {
    throw new AuthError('browser_login_invalid', 'The sign-in service returned an incomplete process.');
  }
  if (expiresAt <= now()) throw new AuthError('browser_login_expired', 'The sign-in expired before it started.');

  onAuth?.({ url: signInUrl, instructions: 'Sign in with your Mistral account and approve Mistral Vibe.' });

  let failures = 0;
  let exchangeToken;
  while (now() < expiresAt) {
    let response;
    let payload;
    try {
      const polled = await request(pollUrl, { headers: { accept: 'application/json' } });
      response = polled.response;
      payload = polled.payload;
    } catch (error) {
      if (error instanceof AuthError && (error.code === 'browser_login_cancelled' || error.code === 'control_plane_too_large')) throw error;
      failures += 1;
      if (failures >= SIGNIN_MAX_FAILURES) {
        throw new AuthError('browser_login_unavailable', 'The sign-in status stayed unavailable.');
      }
      const remaining = expiresAt - now();
      if (remaining <= 0) break;
      await sleepFor(Math.min(pollIntervalMs, remaining));
      continue;
    }

    if (response.status === 410) throw new AuthError('browser_login_expired', 'The sign-in expired; run `login` again.');
    if (response.status === 429) {
      failures = 0;
      const waitMs = retryAfterMs(response.headers, pollIntervalMs, now());
      const remaining = expiresAt - now();
      if (remaining <= 0) break;
      await sleepFor(Math.min(waitMs, remaining));
      continue;
    }
    if (!response.ok) {
      failures += 1;
      if (failures >= SIGNIN_MAX_FAILURES) {
        throw new AuthError('browser_login_unavailable', `The sign-in status is unavailable (HTTP ${response.status}).`);
      }
      const remaining = expiresAt - now();
      if (remaining <= 0) break;
      await sleepFor(Math.min(pollIntervalMs, remaining));
      continue;
    }
    const status = payload?.status;
    if (typeof status !== 'string') {
      failures += 1;
      if (failures >= SIGNIN_MAX_FAILURES) {
        throw new AuthError('browser_login_unavailable', 'The sign-in status is unreadable.');
      }
      const remaining = expiresAt - now();
      if (remaining <= 0) break;
      await sleepFor(Math.min(pollIntervalMs, remaining));
      continue;
    }
    failures = 0;
    if (status === 'pending') {
      const remaining = expiresAt - now();
      if (remaining <= 0) break;
      await sleepFor(Math.min(pollIntervalMs, remaining));
      continue;
    }
    if (status === 'completed') {
      if (typeof payload?.exchange_token !== 'string' || payload.exchange_token === '') {
        throw new AuthError('browser_login_incomplete', 'The sign-in completed without an exchange token.');
      }
      exchangeToken = payload.exchange_token;
      break;
    }
    if (status === 'expired') throw new AuthError('browser_login_expired', 'The sign-in expired; run `login` again.');
    if (status === 'denied') throw new AuthError('browser_login_denied', 'The sign-in was denied.');
    if (status === 'error') {
      throw new AuthError('browser_login_failed', typeof payload?.message === 'string' && payload.message ? payload.message : 'The sign-in failed.');
    }
    throw new AuthError('browser_login_invalid', `The sign-in returned an unknown state (${String(status).slice(0, 32)}).`);
  }
  if (!exchangeToken) throw new AuthError('browser_login_expired', 'The sign-in expired; run `login` again.');

  const exchangeUrl = `${consoleOrigin}${CONSOLE_API_PATH}/vibe/sign-in/${encodeURIComponent(processId)}/exchange`;
  const exchangeInit = {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ exchange_token: exchangeToken, code_verifier: verifier }),
  };
  let exchanged;
  for (let attempt = 0; ; attempt += 1) {
    try {
      exchanged = await request(exchangeUrl, exchangeInit);
      if (exchanged.response.status < 500 && exchanged.response.status !== 429) break;
    } catch (error) {
      if (error instanceof AuthError && error.code === 'control_plane_too_large') throw error;
      if (signal?.aborted || attempt >= 2) throw error;
    }
    if (attempt >= 2) break;
    await sleepFor(400 * 2 ** attempt);
  }
  if (exchanged.response.status === 403 && exchanged.payload?.error_code === 9004) {
    throw new AuthError('browser_login_workspace', "This workspace can't be used for Mistral Vibe; sign in again and pick another workspace.");
  }
  if (!exchanged.response.ok) {
    throw new AuthError('browser_login_exchange_failed', `The sign-in exchange failed (HTTP ${exchanged.response.status}).`, { status: 502 });
  }
  if (typeof exchanged.payload?.api_key !== 'string' || exchanged.payload.api_key === '') {
    throw new AuthError('browser_login_incomplete', 'The sign-in exchange returned no API key.');
  }
  return exchanged.payload.api_key;
}

/**
 * Trade the refresh token for a fresh id token. The refresh grant is single-use
 * and rotation is not transactional: a dropped reply or 5xx may already have
 * spent it, so this makes exactly one attempt. A replay would trip reuse
 * detection, so an ambiguous result is reported as unresolved and needs a new
 * login. Discovery and device polling keep their own retries.
 */
export async function refreshCredential(current, { fetchImpl = fetch, now = Date.now, signal, beforePost } = {}) {
  if (!current?.refreshToken) throw new AuthError('credential_expired', 'The stored credential has no refresh token. Run `mistral-vibe-proxy login` again.');
  if (
    typeof current.issuer !== 'string' ||
    current.issuer === '' ||
    typeof current.clientId !== 'string' ||
    current.clientId === '' ||
    typeof current.audience !== 'string' ||
    current.audience === '' ||
    typeof current.subject !== 'string' ||
    current.subject === ''
  ) {
    throw new AuthError('credential_unbound', 'The stored credential predates issuer binding. Run `mistral-vibe-proxy login` again; the refresh token was not used.', { status: 401 });
  }
  const binding = { issuer: current.issuer, clientId: current.clientId, audience: current.audience, nonce: current.nonce };
  let meta;
  try {
    meta = await discover(binding.issuer, { fetch: fetchImpl, signal });
    // Prefetch before the single-use POST: an unreachable JWKS must not spend it.
    await prefetchJwks({ jwksUri: meta.jwksUri, fetch: fetchImpl, signal });
  } catch (error) {
    if (signal?.aborted) throw new AuthError('refresh_cancelled', 'Sign-in was cancelled.');
    throw new AuthError('refresh_unresolved', 'OIDC discovery or the JWKS could not be read; the refresh token was not used.', { status: 502, retryable: true });
  }
  if (signal?.aborted) throw new AuthError('refresh_cancelled', 'Sign-in was cancelled.');
  beforePost?.();

  const body = new URLSearchParams({
    grant_type: 'refresh_token',
    client_id: binding.clientId,
    refresh_token: current.refreshToken,
  }).toString();

  let response;
  try {
    // Once sent, finish the bounded rotation even if the caller cancels.
    response = await fetchImpl(meta.tokenEndpoint, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded', accept: 'application/json' },
      body,
      redirect: 'error',
      signal: AbortSignal.timeout(20_000),
    });
  } catch {
    throw new AuthError('refresh_unresolved', 'The token endpoint did not answer; the refresh grant may have been consumed. Run `mistral-vibe-proxy login` again.', { status: 401 });
  }

  const payload = (await readBoundedJson(response)) ?? {};
  if (response.status >= 500 || response.status === 429) {
    throw new AuthError('refresh_unresolved', `The token endpoint answered HTTP ${response.status}; the refresh grant may have been consumed. Run \`mistral-vibe-proxy login\` again.`, { status: 401 });
  }
  if (payload?.error === 'invalid_grant') {
    throw new AuthError('refresh_rejected', 'The refresh token was rejected. Run `mistral-vibe-proxy login` again.', { status: 401 });
  }
  if (!response.ok) throw new AuthError('refresh_rejected', `The token endpoint rejected the refresh (HTTP ${response.status}).`, { status: 401 });
  if (typeof payload?.id_token !== 'string' || payload.id_token === '') {
    throw new AuthError('refresh_incomplete', 'The refresh response carried no id token.', { status: 401 });
  }

  let claims;
  try {
    ({ claims } = await validateIdToken({
      idToken: payload.id_token,
      issuer: binding.issuer,
      clientId: binding.clientId,
      nonce: binding.nonce,
      nonceRequired: false,
      accessToken: typeof payload.access_token === 'string' ? payload.access_token : undefined,
      jwksUri: meta.jwksUri,
      fetch: fetchImpl,
      signal: AbortSignal.timeout(20_000),
      expectedSubject: current.subject,
      now,
    }));
  } catch {
    throw new AuthError('refresh_incomplete', 'The refresh response carried an ID token that failed validation.', { status: 401 });
  }
  return {
    ...current,
    issuer: binding.issuer,
    clientId: binding.clientId,
    audience: binding.audience,
    subject: claims.sub,
    idToken: payload.id_token,
    refreshToken: typeof payload.refresh_token === 'string' && payload.refresh_token !== ''
      ? payload.refresh_token
      : current.refreshToken,
    expiresAt: claims.exp * 1000,
    refreshGeneration: (Number(current.refreshGeneration) || 0) + 1,
    updatedAt: new Date(now()).toISOString(),
  };
}

/**
 * The tenant the CLI would pick: the env override, else the first workspace.
 * Vibe pages 100 at a time up to ten pages and fails when a pinned workspace or
 * organization is absent; it never silently bills a different workspace.
 */
export async function discoverTenant(idToken, { fetchImpl = fetch, baseUrl, workspaceId, organizationId, signal } = {}) {
  const headers = { authorization: `Bearer ${idToken}`, accept: 'application/json' };
  let first;
  for (let page = 0; page < 10; page += 1) {
    const response = await fetchImpl(`${baseUrl}/users/me/workspaces?limit=100&offset=${page * 100}`, {
      headers,
      signal: bounded(signal),
    });
    if (!response.ok) throw new AuthError('tenant_discovery_failed', `Workspace discovery answered HTTP ${response.status}.`, { status: 502, retryable: true });
    const payload = await readBoundedJson(response);
    const listed = Array.isArray(payload?.workspaces) ? payload.workspaces : [];
    const workspaces = listed.filter(
      (workspace) => typeof workspace?.id === 'string' && typeof workspace?.organization_id === 'string',
    );
    first ??= workspaces[0];
    const chosen =
      (workspaceId && workspaces.find((workspace) => workspace.id === workspaceId)) ||
      (!workspaceId && organizationId && workspaces.find((workspace) => workspace.organization_id === organizationId)) ||
      (!workspaceId && !organizationId && workspaces[0]);
    if (chosen) return { organizationId: chosen.organization_id, workspaceId: chosen.id };
    if (listed.length < 100) break;
  }
  if (workspaceId) throw new AuthError('tenant_pinned_missing', 'The pinned Vibe workspace is not accessible.', { status: 403 });
  if (organizationId) throw new AuthError('tenant_pinned_missing', 'No accessible Vibe workspace in the pinned organization.', { status: 403 });
  if (first) return { organizationId: first.organization_id, workspaceId: first.id };
  throw new AuthError('tenant_missing', 'This account has no workspace to bill.');
}

function tenantPrefix(tenant) {
  if (!tenant?.workspaceId) return undefined;
  return tenant.workspaceId.slice(0, 8);
}

/**
 * Owns the credential: static key or OIDC, refresh-on-demand, single-flight
 * within the process and serialised across processes by a lock file.
 */
export class CredentialManager {
  #config;
  #fetch;
  #logger;
  #now;
  #onDeviceCode;
  #onAuth;
  #refreshing;
  #needsLogin = false;

  constructor({ config, fetchImpl = fetch, logger, now = Date.now, onDeviceCode, onAuth } = {}) {
    assertOutsideRepository(config.dataDir);
    this.#config = config;
    this.#fetch = fetchImpl;
    this.#logger = logger;
    this.#now = now;
    this.#onDeviceCode = onDeviceCode;
    this.#onAuth = onAuth;
  }

  get paths() {
    return {
      credentials: credentialPath(this.#config.dataDir),
      tenant: tenantPath(this.#config.dataDir),
      lock: lockPath(this.#config.dataDir),
    };
  }

  #read() {
    const record = readJson(this.paths.credentials);
    if (!record || typeof record !== 'object') return undefined;
    if (record.kind === 'api_key') {
      return typeof record.apiKey === 'string' && record.apiKey !== '' ? record : undefined;
    }
    if (typeof record.idToken !== 'string') return undefined;
    if (!record.tenant) {
      // The tenant file is a cache, not the credential. A damaged copy must not
      // brick every request; drop it and let discovery find the tenant again.
      let tenant;
      try {
        tenant = readJson(this.paths.tenant);
      } catch {
        try {
          removeFile(this.paths.tenant);
        } catch {
          // Read-only or missing parent: ignore the cache and continue.
        }
      }
      if (tenant && typeof tenant.organizationId === 'string' && typeof tenant.workspaceId === 'string') {
        record.tenant = { organizationId: tenant.organizationId, workspaceId: tenant.workspaceId };
      }
    }
    return record;
  }

  #write(record) {
    writeJsonAtomic(this.paths.credentials, record);
    if (record.tenant) {
      writeJsonAtomic(this.paths.tenant, {
        organizationId: record.tenant.organizationId,
        workspaceId: record.tenant.workspaceId,
        discoveredAt: new Date(this.#now()).toISOString(),
      });
    }
  }

  #assertBound(record) {
    if (
      typeof record.issuer !== 'string' ||
      typeof record.clientId !== 'string' ||
      typeof record.audience !== 'string'
    ) {
      this.#needsLogin = true;
      throw new AuthError('credential_unbound', 'The stored credential predates issuer binding. Run `mistral-vibe-proxy login` again.', { status: 401 });
    }
  }

  #quarantineReason(record) {
    if (typeof record.refreshQuarantineReason === 'string') return record.refreshQuarantineReason;
    return record.refreshPending === true ? 'refresh_pending' : undefined;
  }

  #isQuarantined(record) {
    // A pending flag that is present but not exactly false is malformed and
    // must fail closed rather than let a torn record replay the grant.
    if (record.refreshPending !== undefined && record.refreshPending !== false) return true;
    return record.refreshQuarantined === true;
  }

  #assertStoreWritable() {
    try {
      accessSync(this.#config.dataDir, fsConstants.W_OK);
    } catch {
      throw new AuthError(
        'credential_expired',
        'The proxy credential store is not writable, so a refresh attempt cannot be recorded; the refresh token was not used. Make the data directory writable, then log in again.',
        { status: 401 },
      );
    }
  }

  #markRefreshPending(record) {
    try {
      writeJsonAtomic(this.paths.credentials, {
        ...record,
        refreshPending: true,
        refreshPendingAt: new Date(this.#now()).toISOString(),
      });
    } catch {
      this.#needsLogin = true;
      throw new AuthError(
        'credential_expired',
        'The refresh attempt could not be recorded safely; the refresh token was not used. Make the data directory writable, then run `mistral-vibe-proxy login` again.',
        { status: 401 },
      );
    }
  }

  #quarantine(record, reason) {
    try {
      this.#write({
        ...record,
        refreshPending: true,
        refreshQuarantined: true,
        refreshQuarantineReason: reason,
        quarantinedAt: new Date(this.#now()).toISOString(),
      });
    } catch {
      // The durable pending marker was written before the POST; it already
      // blocks replay if this best-effort reason update fails.
    }
  }

  #quarantineError(record) {
    const reason = this.#quarantineReason(record);
    const detail = reason === 'refresh_rejected'
      ? 'the refresh token was rejected'
      : reason === 'refresh_incomplete'
        ? 'the refresh response was incomplete'
        : reason === 'refresh_pending'
          ? 'the refresh attempt was interrupted'
          : 'the refresh outcome was ambiguous';
    return new AuthError(
      'credential_expired',
      `The credential could not be refreshed safely (${detail}) and was not retried. Run \`mistral-vibe-proxy login\` again.`,
      { status: 401 },
    );
  }

  async #resolveCurrent() {
    return withLock(this.paths.lock, async () => {
      const current = this.#read();
      if (!current) {
        this.#needsLogin = true;
        throw new AuthError('credential_missing', 'No credential found. Run `mistral-vibe-proxy login` (or set --api-key).', { status: 401 });
      }
      if (current.kind === 'api_key') {
        this.#needsLogin = false;
        return { kind: 'key', bearer: current.apiKey, tenant: undefined };
      }
      this.#assertBound(current);
      assertUpstream(this.#config.upstream, current.audience);
      if (!Number.isFinite(current.expiresAt)) {
        // Refreshing a record with no expiry would spend the single-use grant on
        // every request; make the damaged store a clear re-login instead.
        this.#needsLogin = true;
        throw new AuthError('credential_invalid', 'The stored credential has no expiry. Run `mistral-vibe-proxy login` again.', { status: 401 });
      }
      if (this.#isQuarantined(current)) {
        this.#needsLogin = true;
        throw this.#quarantineError(current);
      }
      if (current.expiresAt - this.#now() <= REFRESH_SKEW_MS) return { refresh: true };
      let tenant = current.tenant;
      if (!tenant) {
        tenant = await discoverTenant(current.idToken, {
          fetchImpl: this.#fetch,
          baseUrl: this.#config.upstream,
          workspaceId: this.#config.workspaceId,
          organizationId: this.#config.organizationId,
        });
        this.#write({ ...current, tenant });
      }
      this.#needsLogin = false;
      return { kind: 'oidc', bearer: current.idToken, tenant };
    });
  }

  /** A bearer and, for OIDC, the tenant headers the API requires. */
  async ensure() {
    if (this.#config.apiKey) return { kind: 'key', bearer: this.#config.apiKey, tenant: undefined };
    const record = this.#read();
    if (
      record?.kind === 'oidc' &&
      typeof record.issuer === 'string' &&
      typeof record.clientId === 'string' &&
      typeof record.audience === 'string' &&
      Number.isFinite(record.expiresAt) &&
      record.expiresAt - this.#now() > REFRESH_SKEW_MS &&
      record.tenant &&
      !this.#isQuarantined(record)
    ) {
      assertUpstream(this.#config.upstream, record.audience);
      this.#needsLogin = false;
      return { kind: 'oidc', bearer: record.idToken, tenant: record.tenant };
    }
    const current = await this.#resolveCurrent();
    if (!current.refresh) return current;
    if (!this.#refreshing) {
      this.#refreshing = this.#refresh().finally(() => {
        this.#refreshing = undefined;
      });
    }
    return this.#refreshing;
  }

  async #refresh() {
    return withLock(this.paths.lock, async () => {
      // Another process may have refreshed or logged out while this one waited.
      const current = this.#read();
      if (current?.kind === 'api_key') {
        this.#needsLogin = false;
        return { kind: 'key', bearer: current.apiKey, tenant: undefined };
      }
      if (!current) {
        this.#needsLogin = true;
        throw new AuthError('credential_missing', 'No credential found. Run `mistral-vibe-proxy login` (or set --api-key).', { status: 401 });
      }
      this.#assertBound(current);
      assertUpstream(this.#config.upstream, current.audience);
      if (!Number.isFinite(current.expiresAt)) {
        this.#needsLogin = true;
        throw new AuthError('credential_invalid', 'The stored credential has no expiry. Run `mistral-vibe-proxy login` again.', { status: 401 });
      }
      if (this.#isQuarantined(current)) {
        this.#needsLogin = true;
        throw this.#quarantineError(current);
      }
      if (current.expiresAt - this.#now() > REFRESH_SKEW_MS) {
        let tenant = current.tenant;
        if (!tenant) {
          tenant = await discoverTenant(current.idToken, {
            fetchImpl: this.#fetch,
            baseUrl: this.#config.upstream,
            workspaceId: this.#config.workspaceId,
            organizationId: this.#config.organizationId,
          });
          this.#write({ ...current, tenant });
        }
        this.#needsLogin = false;
        return { kind: 'oidc', bearer: current.idToken, tenant };
      }
      if (!current.refreshToken) {
        this.#needsLogin = true;
        throw new AuthError('credential_expired', 'The credential has expired. Run `mistral-vibe-proxy login` again.', { status: 401 });
      }
      this.#assertStoreWritable();

      let next;
      try {
        next = await refreshCredential(current, {
          fetchImpl: this.#fetch,
          now: this.#now,
          beforePost: () => this.#markRefreshPending(current),
        });
      } catch (error) {
        // A discovery failure retries before the POST; anything else may have
        // spent the single-use grant, so quarantine it before returning.
        if (error instanceof AuthError && error.retryable) throw error;
        this.#needsLogin = true;
        if (
          error instanceof AuthError &&
          ['refresh_unresolved', 'refresh_incomplete', 'refresh_rejected'].includes(error.code)
        ) {
          this.#quarantine(current, error.code);
        }
        if (
          error instanceof AuthError &&
          ['refresh_unresolved', 'refresh_incomplete', 'refresh_rejected', 'credential_unbound', 'refresh_cancelled', 'credential_expired'].includes(error.code)
        ) throw error;
        throw new AuthError('credential_expired', 'The credential could not be refreshed. Run `mistral-vibe-proxy login` again.', { status: 401 });
      }

      const tenant = next.tenant ?? current.tenant;
      const stored = { ...next, kind: 'oidc', version: 1, ...(tenant ? { tenant } : {}) };
      // The refresh token is single-use: persist the rotation before any
      // tenant lookup that could fail.
      try {
        this.#write(stored);
      } catch {
        this.#needsLogin = true;
        this.#quarantine(current, 'refresh_unresolved');
        throw new AuthError('credential_expired', 'The rotated credential could not be stored safely and was not retried. Run `mistral-vibe-proxy login` again.', { status: 401 });
      }
      const resolved = tenant ?? (await discoverTenant(next.idToken, {
        fetchImpl: this.#fetch,
        baseUrl: this.#config.upstream,
        workspaceId: this.#config.workspaceId,
        organizationId: this.#config.organizationId,
      }));
      if (resolved !== tenant) this.#write({ ...stored, tenant: resolved });

      this.#needsLogin = false;
      this.#logger?.info?.('credential.refreshed', { generation: stored.refreshGeneration });
      return { kind: 'oidc', bearer: stored.idToken, tenant: resolved };
    });
  }

  /** Store the console's long-lived Vibe key after the catalogue authenticates it. */
  async loginBrowser({ signal } = {}) {
    const apiKey = await browserSignIn({ fetchImpl: this.#fetch, onAuth: this.#onAuth, signal, consoleOrigin: this.#config.console });
    await this.#catalogueFor(apiKey, undefined);
    const quota = await this.#meterFor(apiKey, undefined);
    const stored = {
      kind: 'api_key',
      version: 1,
      apiKey,
      updatedAt: new Date(this.#now()).toISOString(),
    };
    await withLock(this.paths.lock, async () => {
      this.#write(stored);
      removeFile(this.paths.tenant);
    });
    this.#needsLogin = false;
    this.#logger?.info?.('credential.stored', { kind: 'api_key' });
    return { kind: 'api_key', quota };
  }

  /** The undocumented OIDC fallback; kept for hosts where the browser cannot run. */
  async loginDeviceCode({ signal } = {}) {
    const settings = settingsFor(this.#config);
    assertUpstream(this.#config.upstream, settings.audience);
    const tokens = await startDeviceLogin({
      fetchImpl: this.#fetch,
      settings,
      onDeviceCode: this.#onDeviceCode,
      now: this.#now,
      signal,
    });
    if (!tokens.refreshToken) {
      throw new AuthError('login_no_refresh_token', 'The sign-in response carried no refresh token.');
    }
    const tenant = await discoverTenant(tokens.idToken, {
      fetchImpl: this.#fetch,
      baseUrl: this.#config.upstream,
      workspaceId: this.#config.workspaceId,
      organizationId: this.#config.organizationId,
    });
    // The authenticated catalogue is the server-side proof; the budget is a meter.
    await this.#catalogueFor(tokens.idToken, tenant);
    const quota = await this.#meterFor(tokens.idToken, tenant);
    const stored = {
      kind: 'oidc',
      version: 1,
      issuer: tokens.issuer,
      clientId: tokens.clientId,
      audience: tokens.audience,
      subject: tokens.subject,
      idToken: tokens.idToken,
      refreshToken: tokens.refreshToken,
      expiresAt: tokens.expiresAt,
      nonce: tokens.nonce,
      refreshGeneration: 0,
      tenant,
      updatedAt: new Date(this.#now()).toISOString(),
    };
    await withLock(this.paths.lock, async () => {
      this.#write(stored);
    });
    this.#needsLogin = false;
    this.#logger?.info?.('credential.stored', { kind: 'oidc' });
    return {
      subject: tokens.subject,
      subjectPrefix: tokens.subject.slice(0, 8),
      expiresAt: tokens.expiresAt,
      tenant,
      tenantPrefix: tenantPrefix(tenant),
      quota,
    };
  }

  async status() {
    if (this.#config.apiKey) return { kind: 'key', needsLogin: false };
    let record;
    try {
      record = this.#read();
    } catch (error) {
      return { kind: 'unreadable', needsLogin: true, detail: error instanceof Error ? error.code ?? 'store_error' : 'store_error' };
    }
    if (!record) return { kind: 'none', needsLogin: true };
    if (record.kind === 'api_key') return { kind: 'key', needsLogin: this.#needsLogin };
    const quarantined = this.#isQuarantined(record);
    return {
      kind: 'oidc',
      needsLogin: this.#needsLogin || quarantined,
      subject: typeof record.subject === 'string' ? record.subject.slice(0, 8) : undefined,
      expiresInSeconds: Math.max(0, Math.round((record.expiresAt - this.#now()) / 1000)),
      tenantPrefix: tenantPrefix(record.tenant),
    };
  }

  /** Both seats meters, read through the credential the proxy already holds. */
  async quota() {
    const credential = await this.ensure();
    return this.#quotaFor(credential.bearer, credential.tenant);
  }

  /** A 200 catalogue proves the credential; nothing else is accepted. */
  async #catalogueFor(bearer, tenant) {
    const headers = { accept: 'application/json', authorization: `Bearer ${bearer}` };
    if (tenant) {
      headers['x-external-organization-id'] = tenant.organizationId;
      headers['x-external-workspace-id'] = tenant.workspaceId;
    }
    let response;
    try {
      response = await this.#fetch(`${this.#config.upstream}/models`, { headers, signal: AbortSignal.timeout(QUOTA_TIMEOUT_MS) });
    } catch {
      throw new AuthError('catalogue_unavailable', 'The model catalogue could not be reached.', { status: 503, retryable: true });
    }
    await response.body?.cancel().catch(() => {});
    if (!response.ok) {
      throw new AuthError('catalogue_rejected', `The model catalogue rejected the credential (HTTP ${response.status}).`, { status: 401 });
    }
  }

  /**
   * A hidden or unreadable budget leaves the meter unknown; it is not proof the
   * account has no seat. A 401 is still an auth failure.
   */
  async #meterFor(bearer, tenant) {
    try {
      return await this.#quotaFor(bearer, tenant);
    } catch (error) {
      if (error instanceof AuthError && error.code === 'quota_rejected') throw error;
      this.#logger?.warn?.('credential.meter_unknown', { code: error instanceof AuthError ? error.code : 'meter_error' });
      // No numbers: the caller can print an unknown meter without dereferencing
      // a missing quota, and nothing here claims a seat or an allowance.
      return { vibe_budget: {} };
    }
  }

  async #quotaFor(bearer, tenant) {
    const headers = { accept: 'application/json', authorization: `Bearer ${bearer}` };
    if (tenant) {
      headers['x-external-organization-id'] = tenant.organizationId;
      headers['x-external-workspace-id'] = tenant.workspaceId;
    }
    let response;
    try {
      const timeout = this.#config.timeoutMs > 0 ? Math.min(this.#config.timeoutMs, QUOTA_TIMEOUT_MS) : QUOTA_TIMEOUT_MS;
      const signal = AbortSignal.timeout(timeout);
      response = await this.#fetch(`${this.#config.upstream}/billing/budget`, { headers, signal });
    } catch {
      throw new AuthError('quota_unavailable', 'The budget endpoint could not be reached.', { status: 503, retryable: true });
    }
    if (!response.ok) {
      if (response.status === 401) {
        throw new AuthError('quota_rejected', 'The budget endpoint rejected the credential (HTTP 401).', { status: 401 });
      }
      if (response.status === 403 || response.status === 404) {
        throw new AuthError('quota_hidden', `The budget endpoint does not expose a meter (HTTP ${response.status}).`, { status: response.status });
      }
      throw new AuthError('quota_unavailable', `The budget endpoint answered HTTP ${response.status}.`, { status: 503, retryable: response.status >= 500 || response.status === 429 });
    }
    const payload = await readBoundedJson(response);
    const seat = payload?.vibe_budget;
    // Vibe hides a budget with no positive allowance; a percentage alone is not
    // a seat meter. Match that read rather than invent a zero-budget meter.
    if (
      !seat ||
      typeof seat.usage_percentage !== 'number' ||
      typeof seat.initial_budget !== 'number' ||
      seat.initial_budget <= 0
    ) {
      throw new AuthError('seat_missing', 'The budget endpoint returned no positive seat allowance; this key would bill API credits.', { status: 403 });
    }
    const pickNumbers = (source, keys) => {
      const out = {};
      for (const key of keys) {
        if (typeof source?.[key] === 'number' || typeof source?.[key] === 'string' || typeof source?.[key] === 'boolean') out[key] = source[key];
      }
      return out;
    };
    return {
      vibe_budget: pickNumbers(seat, ['usage_percentage', 'initial_budget', 'currency', 'reset_at', 'payg_enabled']),
      api_budget: pickNumbers(payload?.api_budget, ['usage_percentage', 'initial_budget', 'currency', 'reset_at']),
    };
  }

  async clear() {
    await withLock(this.paths.lock, async () => {
      removeFile(this.paths.credentials);
      removeFile(this.paths.tenant);
      this.#needsLogin = true;
    });
  }
}
