/**
 * Vibe plan (OIDC) sign-in through the device grant.
 *
 * The browser grant Vibe 3.2.1 implements is rejected by the authorization
 * server (`invalid_client` after sign-in), but the same public client works on
 * the device endpoint: the user approves a short code and this exchanges it for
 * OIDC tokens. The caller keeps the tokens, so nothing here needs Vibe
 * installed.
 */

import { setTimeout as delay } from "node:timers/promises";
import { boundedSignal, httpTimeoutMs, readBoundedJson } from "./http.js";

const DEFAULT_ISSUER = "https://auth.mistral.ai";
const DEFAULT_CLIENT_ID = "829da7e7-628f-4795-829a-8cca609c76d4";
const DEFAULT_AUDIENCE = "https://api.mistral.ai";
const DEFAULT_SCOPE = "openid offline_access email profile";

/** What a client shows the user while the device grant waits for approval. */
export interface DeviceCodePrompt {
  userCode: string;
  /** Verification page without the code; `/login` appends nothing to it. */
  verificationUri: string;
  /** Verification page with the code pre-filled, when the server offers one. */
  completeUri: string;
  expiresInSeconds: number;
  intervalSeconds: number;
}

export interface DeviceLoginOptions {
  fetch?: typeof fetch;
  timeoutMs?: number;
  signal?: AbortSignal;
  onDeviceCode?: (prompt: DeviceCodePrompt) => void;
}

export interface DeviceTokens {
  issuer: string;
  clientId: string;
  audience: string;
  subject: string;
  refreshToken?: string;
  idToken: string;
  expiresAt: number;
}

export interface DeviceLoginResult {
  status: "completed" | "failed" | "timeout";
  detail?: string;
  subject?: string;
  /** Present on success: the tokens the caller keeps. */
  tokens?: DeviceTokens;
}

interface OidcMetadata {
  deviceEndpoint: string;
  tokenEndpoint: string;
}

/** Read the OIDC settings Vibe itself would use, so tokens stay interchangeable. */
export function oidcSettings(env: NodeJS.ProcessEnv = process.env): {
  issuer: string;
  clientId: string;
  audience: string;
  scope: string;
} {
  return {
    issuer: env.VIBE_CLI_OIDC_ISSUER?.trim() || DEFAULT_ISSUER,
    clientId: env.VIBE_CLI_OIDC_CLIENT_ID?.trim() || DEFAULT_CLIENT_ID,
    audience: env.VIBE_CLI_OIDC_AUDIENCE?.trim() || DEFAULT_AUDIENCE,
    scope: env.VIBE_CLI_OIDC_SCOPE?.trim() || DEFAULT_SCOPE,
  };
}

/** The endpoints the device grant and the refresh use; discovery changes rarely. */
const metadataCache = new Map<string, { at: number; value: OidcMetadata }>();
const METADATA_TTL_MS = 60 * 60 * 1_000;

export async function oidcEndpoints(
  issuer: string,
  doFetch: typeof fetch = fetch,
  signal?: AbortSignal,
): Promise<OidcMetadata> {
  signal?.throwIfAborted();
  const cached = metadataCache.get(issuer);
  if (cached && Date.now() - cached.at < METADATA_TTL_MS) return cached.value;

  let response: Response | undefined;
  let lastError: unknown;
  for (let attempt = 0; attempt < 3; attempt += 1) {
    try {
      response = await doFetch(`${issuer}/.well-known/openid-configuration`, {
        signal: boundedSignal(signal),
      });
      if (response.status < 500 && response.status !== 429) break;
      lastError = new Error(`HTTP ${response.status}`);
      await response.body?.cancel();
    } catch (error) {
      signal?.throwIfAborted();
      lastError = error;
    }
    if (attempt < 2) await delay(400 * 2 ** attempt, undefined, { signal });
  }
  if (!response) {
    throw lastError instanceof Error ? lastError : new Error("OIDC discovery unreachable");
  }
  if (!response.ok) throw new Error(`OIDC discovery failed (HTTP ${response.status})`);
  const payload = (await readBoundedJson(response)) as {
    device_authorization_endpoint?: unknown;
    token_endpoint?: unknown;
  };
  signal?.throwIfAborted();
  if (
    typeof payload.device_authorization_endpoint !== "string" ||
    typeof payload.token_endpoint !== "string"
  ) {
    throw new Error("OIDC discovery does not advertise a device grant");
  }
  const value = {
    deviceEndpoint: payload.device_authorization_endpoint,
    tokenEndpoint: payload.token_endpoint,
  };
  metadataCache.set(issuer, { at: Date.now(), value });
  return value;
}

/** Sign in with the device grant and persist the resulting tokens. */
/**
 * Junk timing fields must not become NaN: a NaN expiry ends the grant at once,
 * and a NaN poll delay spins the token endpoint with no wait.
 */
export function timingSeconds(value: unknown, fallback: number): number {
  const parsed = Number(value ?? fallback);
  return Number.isFinite(parsed) ? parsed : fallback;
}

/** `Retry-After` is a lower bound for the next poll, in seconds or a date. */
function retryAfterMs(headers: Headers): number {
  const raw = headers.get("retry-after")?.trim();
  if (!raw) return 0;
  const seconds = Number(raw);
  if (Number.isFinite(seconds)) return Math.max(0, seconds * 1_000);
  const at = Date.parse(raw);
  return Number.isFinite(at) ? Math.max(0, at - Date.now()) : 0;
}

export async function startDeviceLogin(options: DeviceLoginOptions = {}): Promise<DeviceLoginResult> {
  const doFetch = options.fetch ?? fetch;
  const settings = oidcSettings();
  try {
    const meta = await oidcEndpoints(settings.issuer, doFetch, options.signal);
    const { payload: started } = await postFormRetry(doFetch, meta.deviceEndpoint, {
      client_id: settings.clientId,
      scope: settings.scope,
      audience: settings.audience,
    }, options.signal);
    const deviceCode = started.device_code;
    const userCode = started.user_code;
    const baseUri = started.verification_uri;
    const url = started.verification_uri_complete ?? baseUri;
    if (
      typeof deviceCode !== "string" ||
      typeof userCode !== "string" ||
      typeof url !== "string"
    ) {
      return { status: "failed", detail: "device authorization returned no code" };
    }
    // A non-positive lifetime cannot be polled. The 600s fallback is this
    // client's own policy; RFC 8628 does not define one.
    const expiresIn = Math.max(0, timingSeconds(started.expires_in, 600)) || 600;
    const intervalSeconds = Math.max(0, timingSeconds(started.interval, 5));
    options.onDeviceCode?.({
      userCode,
      verificationUri: typeof baseUri === "string" ? baseUri : url,
      completeUri: url,
      expiresInSeconds: expiresIn,
      intervalSeconds,
    });

    const lifetimeMs = expiresIn * 1_000;
    const requestedMs =
      options.timeoutMs !== undefined && Number.isFinite(options.timeoutMs) && options.timeoutMs > 0
        ? options.timeoutMs
        : lifetimeMs;
    // A caller may shorten the wait but never extend the issuer's grant.
    const deadline = Date.now() + Math.min(requestedMs, lifetimeMs);
    let intervalMs = Math.max(1_000, intervalSeconds * 1_000);
    for (;;) {
      if (options.signal?.aborted) return { status: "failed", detail: "sign-in cancelled" };
      const remaining = deadline - Date.now();
      if (remaining <= 0) break;
      // Never sleep past the grant: the last wait ends at the deadline.
      try {
        await delay(Math.min(intervalMs, remaining), undefined, { signal: options.signal });
      } catch {
        return { status: "failed", detail: "sign-in cancelled" };
      }
      if (options.signal?.aborted) return { status: "failed", detail: "sign-in cancelled" };
      if (Date.now() >= deadline) break;
      let result: { response: Response; payload: Record<string, unknown> };
      try {
        // One poll per interval. RFC 8628 requires this spacing, so a retry
        // must not jump ahead of the server's requested interval.
        result = await postForm(doFetch, meta.tokenEndpoint, {
          grant_type: "urn:ietf:params:oauth:grant-type:device_code",
          device_code: deviceCode,
          client_id: settings.clientId,
        }, options.signal, deadline);
      } catch (error) {
        if (options.signal?.aborted) return { status: "failed", detail: "sign-in cancelled" };
        if (Date.now() >= deadline) break;
        // RFC 8628: a connection timeout also increases the poll interval.
        intervalMs += 5_000;
        continue;
      }
      const poll = result.payload;
      // The HTTP status decides transient transport failures before the body
      // can look like an OAuth error.
      if (result.response.status === 429 || result.response.status >= 500) {
        intervalMs = Math.max(intervalMs, retryAfterMs(result.response.headers));
        continue;
      }
      // Any other non-OK answer is definitive unless the body names one of
      // the two retryable OAuth errors; this stops 401/403 and detail-only 4xx.
      if (
        !result.response.ok &&
        poll.error !== "authorization_pending" &&
        poll.error !== "slow_down"
      ) {
        return { status: "failed", detail: "device authorization was rejected" };
      }
      if (poll.error === "authorization_pending") continue;
      if (poll.error === "slow_down") {
        intervalMs += 5_000;
        continue;
      }
      if (poll.error) {
        return { status: "failed", detail: "device authorization was rejected" };
      }
      const tokens = readTokens(poll, settings);
      if (!tokens) return { status: "failed", detail: "token response lacked an id_token" };
      options.signal?.throwIfAborted();
      return { status: "completed", subject: tokens.subject, tokens };
    }
    return { status: "timeout", detail: "device approval did not finish in time" };
  } catch (error) {
    // Tell the user which step died; an aborted flow is not a failure of ours.
    const detail = options.signal?.aborted
      ? "sign-in cancelled"
      : error instanceof Error && error.message !== ""
        ? error.message
        : "device sign-in failed";
    return { status: "failed", detail };
  }
}

async function postForm(
  doFetch: typeof fetch,
  url: string,
  fields: Record<string, string>,
  signal?: AbortSignal,
  deadline?: number,
): Promise<{ response: Response; payload: Record<string, unknown> }> {
  signal?.throwIfAborted();
  const response = await doFetch(url, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams(fields).toString(),
    signal: boundedSignal(
      signal,
      deadline === undefined
        ? undefined
        : Math.min(httpTimeoutMs(), Math.max(1, deadline - Date.now())),
    ),
  });
  const payload = (await readBoundedJson(response).catch(() => ({}))) as Record<string, unknown>;
  signal?.throwIfAborted();
  return { response, payload };
}

/**
 * A 5xx or a dropped socket means the request never completed: retry it instead
 * of discarding an approval the account holder already gave.
 */
async function postFormRetry(
  doFetch: typeof fetch,
  url: string,
  fields: Record<string, string>,
  signal?: AbortSignal,
): Promise<{ response: Response | undefined; payload: Record<string, unknown> }> {
  let last: { response: Response; payload: Record<string, unknown> } | undefined;
  let lastError: unknown;
  for (let attempt = 0; attempt < 3; attempt += 1) {
    if (signal?.aborted) throw new Error("device sign-in cancelled");
    try {
      last = await postForm(doFetch, url, fields, signal);
      if (last.response.status < 500 && last.response.status !== 429) return last;
    } catch (error) {
      if (signal?.aborted) throw error;
      lastError = error;
    }
    if (attempt < 2) await delay(400 * 2 ** attempt, undefined, { signal });
  }
  // A dead socket is not an HTTP answer: surface the real failure.
  if (!last) throw lastError instanceof Error ? lastError : new Error("device endpoint unreachable");
  return last;
}

function readTokens(
  payload: Record<string, unknown>,
  settings: { issuer: string; clientId: string; audience: string },
): DeviceTokens | undefined {
  const idToken = payload.id_token;
  if (typeof idToken !== "string") return undefined;
  const subject = subjectOf(idToken);
  if (!subject) return undefined;
  const expiresIn = Number(payload.expires_in ?? 3_600);
  return {
    issuer: settings.issuer,
    clientId: settings.clientId,
    audience: settings.audience,
    subject,
    refreshToken: typeof payload.refresh_token === "string" ? payload.refresh_token : undefined,
    idToken,
    expiresAt: Math.floor(Date.now() / 1_000) + (Number.isFinite(expiresIn) ? expiresIn : 3_600),
  };
}

/** The `exp` claim of an id_token, in epoch seconds. */
export function expiryOf(idToken: string): number | undefined {
  const part = idToken.split(".")[1];
  if (!part) return undefined;
  try {
    const payload = JSON.parse(Buffer.from(part, "base64url").toString("utf8")) as {
      exp?: unknown;
    };
    return typeof payload.exp === "number" ? payload.exp : undefined;
  } catch {
    return undefined;
  }
}

/** The `sub` claim of an id_token, or undefined when it cannot be read. */
export function subjectOf(idToken: string): string | undefined {
  const part = idToken.split(".")[1];
  if (!part) return undefined;
  try {
    const payload = JSON.parse(Buffer.from(part, "base64url").toString("utf8")) as {
      sub?: unknown;
    };
    return typeof payload.sub === "string" ? payload.sub : undefined;
  } catch {
    return undefined;
  }
}
