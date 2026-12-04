/**
 * OIDC device grant, token refresh, tenant discovery, and the credential
 * manager that ties them to the store.
 *
 * The bearer is the OIDC id token, not an API key: the API accepts it once the
 * request names the account's organization and workspace. Refresh tokens are
 * single-use, so a refresh must persist the rotated value before the new access
 * token is used, and only one refresh may run at a time across processes.
 */

import { setTimeout as delay } from 'node:timers/promises';
import { credentialPath, lockPath, readJson, removeFile, tenantPath, withLock, writeJsonAtomic } from './store.mjs';

const REFRESH_SKEW_MS = 120_000;
const REQUEST_TIMEOUT_MS = 15_000;

/** The caller's signal plus a per-request deadline; a dead socket must not hang login. */
function bounded(signal) {
  const deadline = AbortSignal.timeout(REQUEST_TIMEOUT_MS);
  return signal ? AbortSignal.any([signal, deadline]) : deadline;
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

export function settingsFor(config) {
  return {
    issuer: config.issuer,
    clientId: config.clientId,
    audience: config.audience,
    scope: config.scope,
  };
}

function decodeClaims(token) {
  if (typeof token !== 'string') return undefined;
  const part = token.split('.')[1];
  if (!part) return undefined;
  try {
    return JSON.parse(Buffer.from(part, 'base64url').toString('utf8'));
  } catch {
    return undefined;
  }
}

export function expiryOf(token) {
  const claims = decodeClaims(token);
  return typeof claims?.exp === 'number' ? claims.exp : undefined;
}

export function subjectOf(token) {
  const claims = decodeClaims(token);
  return typeof claims?.sub === 'string' ? claims.sub : undefined;
}

export async function oidcEndpoints(issuer, fetchImpl = fetch, signal) {
  const response = await fetchImpl(`${issuer}/.well-known/openid-configuration`, {
    headers: { accept: 'application/json' },
    signal: bounded(signal),
  });
  if (!response.ok) throw new AuthError('oidc_discovery_failed', `OIDC discovery answered HTTP ${response.status}.`, { status: 502, retryable: true });
  const payload = await response.json().catch(() => undefined);
  if (typeof payload?.device_authorization_endpoint !== 'string' || typeof payload?.token_endpoint !== 'string') {
    throw new AuthError('oidc_discovery_incomplete', 'OIDC discovery does not advertise a device grant.', { status: 502 });
  }
  return { deviceEndpoint: payload.device_authorization_endpoint, tokenEndpoint: payload.token_endpoint };
}

async function postForm(fetchImpl, url, fields, signal) {
  const response = await fetchImpl(url, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded', accept: 'application/json' },
    body: new URLSearchParams(fields).toString(),
    signal: bounded(signal),
  });
  const payload = await response.json().catch(() => ({}));
  return { response, payload };
}

function readTokenResponse(payload, settings, now) {
  const idToken = payload?.id_token;
  if (typeof idToken !== 'string') return undefined;
  const subject = subjectOf(idToken);
  if (!subject) return undefined;
  const expiresIn = Number(payload.expires_in);
  const expiresAt = expiryOf(idToken) ?? Math.floor(now() / 1000) + (Number.isFinite(expiresIn) ? expiresIn : 3_600);
  return {
    issuer: settings.issuer,
    clientId: settings.clientId,
    audience: settings.audience,
    subject,
    idToken,
    refreshToken: typeof payload.refresh_token === 'string' ? payload.refresh_token : undefined,
    expiresAt: expiresAt * 1000,
  };
}

/**
 * Run the device grant. `onDeviceCode` receives the code and the verification
 * URLs so a caller can print them; nothing here writes a token to stdout.
 */
export async function startDeviceLogin({ fetchImpl = fetch, settings, onDeviceCode, timeoutMs, signal, now = Date.now, minIntervalMs = 1_000 } = {}) {
  const meta = await oidcEndpoints(settings.issuer, fetchImpl, signal);
  const { response: started, payload: startPayload } = await postForm(fetchImpl, meta.deviceEndpoint, {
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
    await delay(intervalMs);
    const { payload: poll } = await postForm(fetchImpl, meta.tokenEndpoint, {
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
      const detail = typeof poll.error_description === 'string' ? `${poll.error}: ${poll.error_description}` : String(poll.error);
      throw new AuthError('device_login_failed', detail);
    }
    const tokens = readTokenResponse(poll, settings, now);
    if (!tokens) throw new AuthError('device_login_incomplete', 'The token response carried no id token.');
    return tokens;
  }

  throw new AuthError('device_login_timeout', 'Device approval did not finish in time.');
}

/**
 * Trade the refresh token for a fresh id token. 5xx, 429 and network errors are
 * retried three times; a 4xx fails at once because the grant is dead.
 */
export async function refreshCredential(current, { fetchImpl = fetch, settings, now = Date.now, signal } = {}) {
  if (!current?.refreshToken) throw new AuthError('credential_expired', 'The stored credential has no refresh token. Run `mistral-vibe-proxy login` again.');
  const meta = await oidcEndpoints(settings.issuer, fetchImpl, signal);
  const body = new URLSearchParams({
    grant_type: 'refresh_token',
    client_id: settings.clientId,
    refresh_token: current.refreshToken,
  }).toString();

  let lastError;
  for (let attempt = 0; attempt < 3; attempt += 1) {
    let response;
    try {
      response = await fetchImpl(meta.tokenEndpoint, {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded', accept: 'application/json' },
        body,
        signal: bounded(signal),
      });
    } catch (error) {
      lastError = new AuthError('refresh_unavailable', 'The token endpoint could not be reached.', { status: 503, retryable: true });
      if (attempt < 2) await delay(400 * 2 ** attempt);
      continue;
    }

    const payload = await response.json().catch(() => ({}));
    if (response.status >= 500 || response.status === 429) {
      lastError = new AuthError('refresh_unavailable', `The token endpoint answered HTTP ${response.status}.`, { status: 503, retryable: true });
      if (attempt < 2) await delay(400 * 2 ** attempt);
      continue;
    }
    if (!response.ok) throw new AuthError('refresh_rejected', `The token endpoint rejected the refresh (HTTP ${response.status}).`, { status: 401 });

    const tokens = readTokenResponse(payload, settings, now);
    if (!tokens) throw new AuthError('refresh_incomplete', 'The refresh response carried no id token.', { status: 401 });
    return {
      ...current,
      idToken: tokens.idToken,
      refreshToken: tokens.refreshToken ?? current.refreshToken,
      expiresAt: tokens.expiresAt,
      refreshGeneration: (Number(current.refreshGeneration) || 0) + 1,
      updatedAt: new Date(now()).toISOString(),
    };
  }

  throw lastError ?? new AuthError('refresh_unavailable', 'The token endpoint could not be reached.', { status: 503, retryable: true });
}

/** The tenant the CLI would pick: the env override, else the first workspace. */
export async function discoverTenant(idToken, { fetchImpl = fetch, baseUrl, workspaceId, organizationId, signal } = {}) {
  const response = await fetchImpl(`${baseUrl}/users/me/workspaces?limit=100&offset=0`, {
    headers: { authorization: `Bearer ${idToken}`, accept: 'application/json' },
    signal: bounded(signal),
  });
  if (!response.ok) throw new AuthError('tenant_discovery_failed', `Workspace discovery answered HTTP ${response.status}.`, { status: 502, retryable: true });
  const payload = await response.json().catch(() => undefined);
  const workspaces = Array.isArray(payload?.workspaces) ? payload.workspaces : [];
  const chosen =
    (workspaceId && workspaces.find((workspace) => workspace?.id === workspaceId)) ||
    (organizationId && workspaces.find((workspace) => workspace?.organization_id === organizationId)) ||
    workspaces[0];
  if (typeof chosen?.id !== 'string' || typeof chosen?.organization_id !== 'string') {
    throw new AuthError('tenant_missing', 'This account has no workspace to bill.');
  }
  return { organizationId: chosen.organization_id, workspaceId: chosen.id };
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
  #refreshing;
  #needsLogin = false;

  constructor({ config, fetchImpl = fetch, logger, now = Date.now, onDeviceCode } = {}) {
    this.#config = config;
    this.#fetch = fetchImpl;
    this.#logger = logger;
    this.#now = now;
    this.#onDeviceCode = onDeviceCode;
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
    if (typeof record.idToken !== 'string') return undefined;
    if (!record.tenant) {
      const tenant = readJson(this.paths.tenant);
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

  /** A bearer and, for OIDC, the tenant headers the API requires. */
  async ensure() {
    if (this.#config.apiKey) return { kind: 'key', bearer: this.#config.apiKey, tenant: undefined };

    const record = this.#read();
    if (!record) {
      this.#needsLogin = true;
      throw new AuthError('credential_missing', 'No credential found. Run `mistral-vibe-proxy login` (or set --api-key).', { status: 401 });
    }
    if (record.expiresAt - this.#now() > REFRESH_SKEW_MS) {
      return { kind: 'oidc', bearer: record.idToken, tenant: record.tenant };
    }

    if (!this.#refreshing) {
      this.#refreshing = this.#refresh(record).finally(() => {
        this.#refreshing = undefined;
      });
    }
    return this.#refreshing;
  }

  async #refresh(record) {
    const settings = settingsFor(this.#config);

    return withLock(this.paths.lock, async () => {
      // Another process may have refreshed while this one waited for the lock.
      const current = this.#read();
      if (current && current.expiresAt - this.#now() > REFRESH_SKEW_MS) {
        return { kind: 'oidc', bearer: current.idToken, tenant: current.tenant };
      }
      const usable = current ?? record;
      if (!usable?.refreshToken) {
        this.#needsLogin = true;
        throw new AuthError('credential_expired', 'The credential has expired. Run `mistral-vibe-proxy login` again.', { status: 401 });
      }

      let next;
      try {
        next = await refreshCredential(usable, { fetchImpl: this.#fetch, settings, now: this.#now });
      } catch (error) {
        if (error instanceof AuthError && error.retryable) throw error;
        this.#needsLogin = true;
        throw new AuthError('credential_expired', 'The credential could not be refreshed. Run `mistral-vibe-proxy login` again.', { status: 401 });
      }

      const tenant = next.tenant ?? usable.tenant ?? (await discoverTenant(next.idToken, {
        fetchImpl: this.#fetch,
        baseUrl: this.#config.upstream,
        workspaceId: this.#config.workspaceId,
        organizationId: this.#config.organizationId,
      }));

      const stored = { ...next, kind: 'oidc', version: 1, tenant };
      this.#write(stored);
      this.#needsLogin = false;
      this.#logger?.info?.('credential.refreshed', { generation: stored.refreshGeneration });
      return { kind: 'oidc', bearer: stored.idToken, tenant };
    });
  }

  async login() {
    const settings = settingsFor(this.#config);
    const tokens = await startDeviceLogin({
      fetchImpl: this.#fetch,
      settings,
      onDeviceCode: this.#onDeviceCode,
      now: this.#now,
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
      refreshGeneration: 0,
      tenant,
      updatedAt: new Date(this.#now()).toISOString(),
    };
    this.#write(stored);
    this.#needsLogin = false;
    this.#logger?.info?.('credential.stored', { kind: 'oidc' });
    return {
      subject: tokens.subject,
      subjectPrefix: tokens.subject.slice(0, 8),
      expiresAt: tokens.expiresAt,
      tenant,
      tenantPrefix: tenantPrefix(tenant),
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
    return {
      kind: 'oidc',
      needsLogin: this.#needsLogin,
      subject: typeof record.subject === 'string' ? record.subject.slice(0, 8) : undefined,
      expiresInSeconds: Math.max(0, Math.round((record.expiresAt - this.#now()) / 1000)),
      tenantPrefix: tenantPrefix(record.tenant),
    };
  }

  /** Both seats meters, read through the credential the proxy already holds. */
  async quota() {
    const credential = await this.ensure();
    const headers = { accept: 'application/json', authorization: `Bearer ${credential.bearer}` };
    if (credential.tenant) {
      headers['x-external-organization-id'] = credential.tenant.organizationId;
      headers['x-external-workspace-id'] = credential.tenant.workspaceId;
    }
    let response;
    try {
      const signal = this.#config.timeoutMs > 0 ? AbortSignal.timeout(this.#config.timeoutMs) : undefined;
      response = await this.#fetch(`${this.#config.upstream}/billing/budget`, { headers, signal });
    } catch {
      throw new AuthError('quota_unavailable', 'The budget endpoint could not be reached.', { status: 503, retryable: true });
    }
    if (!response.ok) {
      throw new AuthError('quota_unavailable', `The budget endpoint answered HTTP ${response.status}.`, { status: 503, retryable: true });
    }
    const payload = await response.json().catch(() => undefined);
    const seat = payload?.vibe_budget;
    if (!seat || typeof seat.usage_percentage !== 'number') {
      throw new AuthError('quota_unavailable', 'The budget endpoint returned no seat meter.', { status: 503 });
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

  clear() {
    removeFile(this.paths.credentials);
    removeFile(this.paths.tenant);
    removeFile(this.paths.lock);
  }
}
