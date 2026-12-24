/**
 * Vibe plan (OIDC) sign-in through the device grant.
 *
 * The browser OIDC flow is the default; this device grant stays as an explicit
 * headless alternative. The user approves a short code and the same public
 * client exchanges it for OIDC tokens. The caller keeps the validated tokens,
 * so nothing here needs Vibe installed.
 */

import { boundedSignal, httpTimeoutMs, readBoundedJson } from "./http.js";
import { OidcError, discover, validateIdToken } from "./oidc.mjs";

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

/** Sign in with the device grant and persist the resulting tokens. */
/**
 * Junk timing fields must not become NaN: a NaN expiry ends the grant at once,
 * and a NaN poll delay spins the token endpoint with no wait.
 */
export function timingSeconds(value: unknown, fallback: number): number {
  const parsed = Number(value ?? fallback);
  return Number.isFinite(parsed) ? parsed : fallback;
}

/** Sleep for one poll interval, waking early on cancellation. */
function pause(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) return Promise.reject(signal.reason ?? new Error("aborted"));
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal?.reason ?? new Error("aborted"));
    };
    signal?.addEventListener("abort", onAbort, { once: true });
  });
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
    const meta = await discover(settings.issuer, { fetch: doFetch, signal: options.signal });
    if (!meta.deviceEndpoint) {
      return { status: "failed", detail: "device authorization is not advertised" };
    }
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
    // RFC 8628 does not specify a fallback when the issuer omits the lifetime.
    const expiresIn = started.expires_in === undefined ? 600 : timingSeconds(started.expires_in ?? 0, 600);
    if (expiresIn <= 0) return { status: "timeout", detail: "device approval did not finish in time" };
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
    for (; ;) {
      if (options.signal?.aborted) return { status: "failed", detail: "sign-in cancelled" };
      const remaining = deadline - Date.now();
      if (remaining <= 0) break;
      // Never sleep past the grant: the last wait ends at the deadline.
      try {
        await pause(Math.min(intervalMs, remaining), options.signal);
      } catch {
        return { status: "failed", detail: "sign-in cancelled" };
      }
      if (options.signal?.aborted) return { status: "failed", detail: "sign-in cancelled" };
      if (Date.now() >= deadline) break;
      let result: { response: Response; payload?: Record<string, unknown> };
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
      // The HTTP status decides transient transport failures before the body
      // can look like an OAuth error.
      if (result.response.status === 429 || result.response.status >= 500) {
        intervalMs = Math.max(intervalMs, retryAfterMs(result.response.headers));
        continue;
      }
      if (result.response.ok && !result.payload) {
        // A successful response may have consumed the code even though its grant was lost.
        return { status: "failed", detail: "device token response was unreadable; start a new sign-in" };
      }
      const poll = result.payload ?? {};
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
      const tokens = await readTokens(poll, settings, meta.jwksUri, doFetch, options.signal);
      if (!tokens) return { status: "failed", detail: "token response lacked an id_token" };
      options.signal?.throwIfAborted();
      return { status: "completed", subject: tokens.subject, tokens };
    }
    return { status: "timeout", detail: "device approval did not finish in time" };
  } catch (error) {
    // Tell the user which step died without echoing a transport or server string.
    const detail = options.signal?.aborted
      ? "sign-in cancelled"
      : error instanceof OidcError
        ? error.message
        : "the authorization server could not be reached";
    return { status: "failed", detail };
  }
}

async function postForm(
  doFetch: typeof fetch,
  url: string,
  fields: Record<string, string>,
  signal?: AbortSignal,
  deadline?: number,
): Promise<{ response: Response; payload?: Record<string, unknown> }> {
  signal?.throwIfAborted();
  const response = await doFetch(url, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams(fields).toString(),
    redirect: "error",
    signal: boundedSignal(
      signal,
      deadline === undefined
        ? undefined
        : Math.min(httpTimeoutMs(), Math.max(1, deadline - Date.now())),
    ),
  });
  const body = await readBoundedJson(response).catch(() => undefined);
  signal?.throwIfAborted();
  const payload = body && typeof body === "object" && !Array.isArray(body)
    ? body as Record<string, unknown>
    : undefined;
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
      const { response, payload } = await postForm(doFetch, url, fields, signal);
      last = { response, payload: payload ?? {} };
      if (last.response.status < 500 && last.response.status !== 429) return last;
    } catch (error) {
      if (signal?.aborted) throw error;
      lastError = error;
    }
    if (attempt < 2) await pause(400 * 2 ** attempt, signal);
  }
  // A dead socket is not an HTTP answer: surface the real failure.
  if (!last) throw lastError instanceof Error ? lastError : new Error("device endpoint unreachable");
  return last;
}

async function readTokens(
  payload: Record<string, unknown>,
  settings: { issuer: string; clientId: string; audience: string },
  jwksUri: string,
  doFetch: typeof fetch,
  signal?: AbortSignal,
): Promise<DeviceTokens | undefined> {
  const idToken = payload.id_token;
  if (typeof idToken !== "string") return undefined;
  const { claims } = await validateIdToken({
    idToken,
    issuer: settings.issuer,
    clientId: settings.clientId,
    jwksUri,
    fetch: doFetch,
    signal,
    accessToken: typeof payload.access_token === "string" ? payload.access_token : undefined,
    nonceRequired: false,
  });
  const expiresIn = Number(payload.expires_in ?? 3_600);
  return {
    issuer: settings.issuer,
    clientId: settings.clientId,
    audience: settings.audience,
    subject: claims.sub,
    refreshToken: typeof payload.refresh_token === "string" ? payload.refresh_token : undefined,
    idToken,
    expiresAt: claims.exp,
  };
}
