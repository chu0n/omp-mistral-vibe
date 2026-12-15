/**
 * OIDC discovery, PKCE token exchange, RS256 ID-token validation and bound
 * refresh shared by the native extension and the Node proxy.
 *
 * Everything here is runtime-neutral: Node and Bun built-ins only. Errors are
 * fixed stage/code text plus an allowlisted OAuth error code; server text,
 * causes, tokens and subjects never reach a message or a log through this file.
 */

import {
  createHash,
  createPublicKey,
  randomBytes,
  timingSafeEqual,
  verify as cryptoVerify,
} from "node:crypto";
import { createServer } from "node:http";

export const DEFAULT_BINDING = Object.freeze({
  issuer: "https://auth.mistral.ai",
  clientId: "829da7e7-628f-4795-829a-8cca609c76d4",
  audience: "https://api.mistral.ai",
});

export const DEFAULT_SCOPE = "openid offline_access email profile";
export const DEFAULT_REDIRECT = "http://127.0.0.1:8766/callback";

const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "[::1]"]);

/**
 * Regional API origins the issuer mints for the same audience. Vibe's own CLI
 * registrations declare them (`vibe/setup/auth/_oidc_config.py`,
 * `regional_api_origins`), so a seat signed in for the global host is valid
 * there too. Nothing else is widened: an origin not listed here still fails.
 */
const REGIONAL_API_ORIGINS = new Map([
  ["https://api.mistral.ai", new Set(["https://api.eu.mistral.ai", "https://api.us.mistral.ai"])],
  ["https://api.globalaegis.net", new Set(["https://api.eu.globalaegis.net"])],
]);
const MAX_BODY_BYTES = 64 * 1024;
const MAX_REQUEST_LINE = 8 * 1024;
const MAX_KID_CANDIDATES = 16;
const METADATA_TTL_MS = 60 * 60 * 1_000;
const JWKS_TTL_MS = 5 * 60 * 1_000;
const DEFAULT_TIMEOUT_MS = 15_000;

/** RFC 6749 / RFC 8628 codes this client is willing to name. */
const OAUTH_ERRORS = new Set([
  "invalid_request",
  "invalid_client",
  "invalid_grant",
  "unauthorized_client",
  "unsupported_grant_type",
  "invalid_scope",
  "invalid_target",
  "access_denied",
  "authorization_pending",
  "slow_down",
  "expired_token",
  "server_error",
  "temporarily_unavailable",
]);

const TEXT = {
  PORT_IN_USE: "the loopback callback port is already in use; free the port or choose device code and try again",
  PORT_FORBIDDEN: "the loopback callback port cannot be bound",
  LISTEN_FAILED: "the loopback callback listener could not start",
  CALLBACK_REDIRECT: "the redirect URI is not a fixed loopback HTTP URI",
  CALLBACK_TIMEOUT: "the browser did not return to the callback in time",
  CALLBACK_ABORTED: "sign-in was cancelled",
  CALLBACK_DENIED: "authorization was declined",
  CALLBACK_ERROR: "the authorization server returned an error",
  CALLBACK_STATE: "the callback state did not match this attempt",
  CALLBACK_DUPLICATE: "a second callback arrived for the same attempt",
  DISCOVERY_HTTP: "OIDC discovery did not answer",
  DISCOVERY_SCHEMA: "OIDC discovery is missing a required field",
  DISCOVERY_ISSUER: "the OIDC discovery issuer does not match the configured issuer",
  DISCOVERY_ALG: "OIDC discovery does not allow RS256 ID tokens",
  DISCOVERY_PKCE: "OIDC discovery does not allow PKCE S256",
  DISCOVERY_PUBLIC_CLIENT: "OIDC discovery does not allow a public client",
  EXCHANGE_HTTP: "the token endpoint did not return a token response",
  EXCHANGE_REJECTED: "the token endpoint rejected the authorization code",
  GRANT_SPENT: "the token exchange outcome is unknown; the code was not replayed",
  TOKEN_SCHEMA: "the token response is missing or malformed",
  JWT_MALFORMED: "the ID token is malformed",
  JWT_HEADER: "the ID token header is not acceptable",
  JWT_ALG: "the ID token algorithm is not RS256",
  JWT_KID_UNKNOWN: "the ID token signing key is not in the JWKS",
  JWT_SIGNATURE: "the ID token signature is invalid",
  JWT_ISSUER: "the ID token issuer does not match",
  JWT_AUDIENCE: "the ID token audience does not match",
  JWT_AZP: "the ID token authorized party does not match",
  JWT_SUBJECT_MISMATCH: "the refreshed ID token belongs to another subject",
  JWT_KID_AMBIGUOUS: "too many JWKS keys share the ID token key id",
  JWT_NONCE: "the ID token nonce does not match this attempt",
  JWT_SUBJECT: "the ID token subject is missing",
  JWT_EXP: "the ID token has no numeric expiry",
  JWT_EXPIRED: "the ID token has expired; check your system clock and sign in again",
  JWT_NBF: "the ID token not-before claim is not numeric",
  JWT_NOT_YET_VALID: "the ID token is not valid yet; check your system clock and sign in again",
  JWT_IAT: "the ID token has no numeric issued-at claim",
  JWT_IAT_FUTURE: "the ID token was issued in the future; check your system clock and sign in again",
  JWT_AT_HASH: "the ID token access-token hash does not match",
  JWKS_HTTP: "the JWKS endpoint did not return a key set",
  JWKS_KEYS: "the JWKS response contains no usable RS256 signing key",
  REFRESH_INVALID_GRANT: "the refresh token was rejected and is no longer usable",
  REFRESH_UNKNOWN: "the refresh outcome is unknown; the refresh token was not replayed",
  REFRESH_REJECTED: "the token endpoint refused the request without using the refresh token",
  REFRESH_SCHEMA: "the refresh response is missing or malformed",
  REFRESH_STORAGE: "the refresh attempt could not be recorded safely",
  MIGRATION_RELOGIN: "this stored credential predates issuer binding and must be signed in again",
  NETWORK: "the authorization server could not be reached",
  DESTINATION: "the API base is not this OIDC audience's origin",
  BODY_TOO_LARGE: "the authorization server response was too large",
  BROWSER_FAILED: "the authorization URL could not be handed to the browser",
  NO_BROWSER: "no authorization URL consumer was supplied",
  UNEXPECTED: "sign-in failed unexpectedly",
};

export class OidcError extends Error {
  /** @param {string} code @param {string} stage @param {string} [oauthError] */
  constructor(code, stage, oauthError) {
    super(TEXT[code] ?? TEXT.UNEXPECTED);
    this.name = "OidcError";
    /** @type {string} */
    this.code = Object.hasOwn(TEXT, code) ? code : "UNEXPECTED";
    /** @type {string} */
    this.stage = stage;
    if (oauthError && OAUTH_ERRORS.has(oauthError)) this.oauthError = oauthError;
  }

  /** Everything a diagnostic channel may record. No cause, server text or token. */
  toJSON() {
    return {
      stage: this.stage,
      code: this.code,
      ...(this.oauthError ? { oauthError: this.oauthError } : {}),
    };
  }
}

/** @param {unknown} value */
export function isOAuthErrorCode(value) {
  return typeof value === "string" && OAUTH_ERRORS.has(value);
}

/** @param {string} code @param {string} stage @param {string} [oauthError] */
function oidcError(code, stage, oauthError) {
  return new OidcError(code, stage, oauthError);
}

/** Connect-phase failures (Bun and Node codes): nothing was sent. */
const UNCONNECTED = new Set([
  "ECONNREFUSED",
  "ENOTFOUND",
  "EAI_AGAIN",
  "ENETUNREACH",
  "EHOSTUNREACH",
  "ConnectionRefused",
  "FailedToOpenSocket",
]);

/** Mark a failure that happened after the single-use refresh POST started. */
function afterPost(error) {
  if (error instanceof OidcError) error.afterPost = true;
  return error;
}

/** @param {OidcError} error */
export function refreshVerdict(error) {
  if (error.code === "REFRESH_INVALID_GRANT") return "dead";
  if (error.afterPost) return "ambiguous";
  if (error.code === "MIGRATION_RELOGIN" || error.code === "JWT_SUBJECT") return "dead";
  return "unspent";
}

/**
 * Refuse to send a bound OIDC bearer to a different API origin. Loopback
 * overrides are the one exception, for capture/local fixtures; API-key flows
 * keep their own custom endpoint policy and never call this.
 *
 * @param {string} baseUrl
 * @param {string | undefined} audience
 * @returns {string} the allowed origin
 */
export function assertOidcDestination(baseUrl, audience) {
  let base;
  try {
    base = new URL(String(baseUrl));
  } catch {
    throw oidcError("DESTINATION", "destination");
  }
  if (base.username || base.password || base.search || base.hash) {
    throw oidcError("DESTINATION", "destination");
  }
  if (base.protocol !== "https:" && base.protocol !== "http:") {
    throw oidcError("DESTINATION", "destination");
  }
  const loopback = LOOPBACK_HOSTS.has(base.hostname);
  if (base.protocol === "http:" && (!loopback || base.port === "")) {
    throw oidcError("DESTINATION", "destination");
  }
  let aud;
  try {
    aud = new URL(String(audience ?? ""));
  } catch {
    throw oidcError("DESTINATION", "destination");
  }
  if (aud.protocol !== "https:" || aud.username || aud.password || aud.search || aud.hash) {
    throw oidcError("DESTINATION", "destination");
  }
  // An explicit loopback base is a capture/local override. Otherwise the base
  // is the audience's own origin, or a regional origin the issuer declares for
  // that audience; anything else would send the bearer where it is not valid.
  if (loopback) return base.origin;
  if (base.origin !== aud.origin && REGIONAL_API_ORIGINS.get(aud.origin)?.has(base.origin) !== true) {
    throw oidcError("DESTINATION", "destination");
  }
  return base.origin;
}

/** @param {AbortSignal | undefined} signal */
function aborted(signal) {
  return signal?.aborted === true;
}

/** @param {AbortSignal | undefined} signal @param {number} timeoutMs */
function deadline(signal, timeoutMs) {
  const timeout = AbortSignal.timeout(timeoutMs);
  return signal ? AbortSignal.any([signal, timeout]) : timeout;
}

/** @param {string} left @param {string} right */
function constantTimeEqual(left, right) {
  const a = Buffer.from(left);
  const b = Buffer.from(right);
  return a.length === b.length && timingSafeEqual(a, b);
}

/** @param {Response} response @param {string} stage */
async function readBounded(response, stage) {
  const reader = response.body?.getReader();
  if (!reader) return "";
  const chunks = [];
  let total = 0;
  for (; ;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > MAX_BODY_BYTES) {
      await reader.cancel().catch(() => { });
      throw oidcError("BODY_TOO_LARGE", stage);
    }
    chunks.push(Buffer.from(value));
  }
  return Buffer.concat(chunks).toString("utf8");
}

/** @typedef {{ issuer: string, authorizationEndpoint: string, tokenEndpoint: string, jwksUri: string, deviceEndpoint?: string }} OidcMetadata */

const metadataCache = new Map();
const jwksCache = new Map();

/** Tests and sign-out need a cold discovery/key cache. */
export function resetOidcCaches() {
  metadataCache.clear();
  jwksCache.clear();
}

/** HTTPS, or HTTP only on a loopback host, with no userinfo, query or fragment. */
function endpointUrl(value, code) {
  let url;
  try {
    url = new URL(String(value));
  } catch {
    throw oidcError(code, "discovery");
  }
  if (url.username || url.password || url.search || url.hash) throw oidcError(code, "discovery");
  const loopback = LOOPBACK_HOSTS.has(url.hostname);
  if (url.protocol !== "https:" && !(url.protocol === "http:" && loopback)) {
    throw oidcError(code, "discovery");
  }
  if (url.port === "" && loopback && url.protocol === "http:") throw oidcError(code, "discovery");
  return url.href;
}

function issuerUrl(value) {
  const trimmed = typeof value === "string" ? value.trim().replace(/\/+$/, "") : "";
  if (trimmed === "") throw oidcError("DISCOVERY_SCHEMA", "discovery");
  const href = endpointUrl(trimmed, "DISCOVERY_SCHEMA");
  // `URL.href` adds `/` to a bare origin; the issuer claim never carries it.
  return href.endsWith("/") ? href.slice(0, -1) : href;
}

/**
 * @param {(input: string | URL | Request, init?: RequestInit) => Promise<Response>} doFetch
 * @param {string} url
 * @param {RequestInit} init
 * @param {{ signal?: AbortSignal, timeoutMs: number, code: string, stage: string }} options
 */
async function fetchOrFail(doFetch, url, init, options) {
  let response;
  try {
    response = await doFetch(url, {
      ...init,
      redirect: "error",
      signal: deadline(options.signal, options.timeoutMs),
    });
  } catch {
    if (aborted(options.signal)) throw oidcError("CALLBACK_ABORTED", options.stage);
    throw oidcError(options.code, options.stage);
  }
  return response;
}

/**
 * Read and strictly validate the issuer's discovery document.
 *
 * @param {string} issuer
 * @param {{ fetch?: typeof fetch, signal?: AbortSignal, timeoutMs?: number, force?: boolean }} [options]
 * @returns {Promise<OidcMetadata>}
 */
export async function discover(issuer, options = {}) {
  const doFetch = options.fetch ?? fetch;
  const signal = options.signal;
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const base = issuerUrl(issuer);
  const cached = metadataCache.get(base);
  if (!options.force && cached && Date.now() - cached.at < METADATA_TTL_MS) return cached.value;

  const response = await fetchOrFail(
    doFetch,
    `${base}/.well-known/openid-configuration`,
    { headers: { accept: "application/json" } },
    { signal, timeoutMs, code: "DISCOVERY_HTTP", stage: "discovery" },
  );
  if (!response.ok) {
    await response.body?.cancel().catch(() => { });
    throw oidcError("DISCOVERY_HTTP", "discovery");
  }
  let payload;
  try {
    payload = JSON.parse(await readBounded(response, "discovery"));
  } catch (error) {
    if (error instanceof OidcError) throw error;
    throw oidcError("DISCOVERY_SCHEMA", "discovery");
  }
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
    throw oidcError("DISCOVERY_SCHEMA", "discovery");
  }
  if (payload.issuer !== base) throw oidcError("DISCOVERY_ISSUER", "discovery");
  if (
    typeof payload.authorization_endpoint !== "string" ||
    typeof payload.token_endpoint !== "string" ||
    typeof payload.jwks_uri !== "string"
  ) {
    throw oidcError("DISCOVERY_SCHEMA", "discovery");
  }
  const algs = Array.isArray(payload.id_token_signing_alg_values_supported)
    ? payload.id_token_signing_alg_values_supported
    : [];
  if (!algs.includes("RS256")) throw oidcError("DISCOVERY_ALG", "discovery");
  const pkce = Array.isArray(payload.code_challenge_methods_supported)
    ? payload.code_challenge_methods_supported
    : [];
  if (!pkce.includes("S256")) throw oidcError("DISCOVERY_PKCE", "discovery");
  const methods = Array.isArray(payload.token_endpoint_auth_methods_supported)
    ? payload.token_endpoint_auth_methods_supported
    : [];
  if (!methods.includes("none")) throw oidcError("DISCOVERY_PUBLIC_CLIENT", "discovery");

  /** @type {OidcMetadata} */
  const value = {
    issuer: base,
    authorizationEndpoint: endpointUrl(payload.authorization_endpoint, "DISCOVERY_SCHEMA"),
    tokenEndpoint: endpointUrl(payload.token_endpoint, "DISCOVERY_SCHEMA"),
    jwksUri: endpointUrl(payload.jwks_uri, "DISCOVERY_SCHEMA"),
  };
  if (typeof payload.device_authorization_endpoint === "string") {
    value.deviceEndpoint = endpointUrl(payload.device_authorization_endpoint, "DISCOVERY_SCHEMA");
  }
  metadataCache.set(base, { at: Date.now(), value });
  return value;
}

/** @param {number} [bytes] */
export function randomToken(bytes = 32) {
  return randomBytes(bytes).toString("base64url");
}

/** Vibe uses a 64-byte verifier (86 base64url chars) and SHA-256 S256. */
export function createPkce() {
  const verifier = randomToken(64);
  const challenge = createHash("sha256").update(verifier, "ascii").digest("base64url");
  return { verifier, challenge };
}

/**
 * @param {{ authorizationEndpoint: string, clientId: string, redirectUri: string, scope?: string,
 *   audience?: string, state: string, nonce: string, challenge: string }} input
 */
export function buildAuthorizationUrl(input) {
  const { authorizationEndpoint, clientId, redirectUri, state, nonce, challenge } = input;
  if (!authorizationEndpoint || !clientId || !redirectUri || !state || !nonce || !challenge) {
    throw oidcError("UNEXPECTED", "listen");
  }
  const url = new URL(authorizationEndpoint);
  url.searchParams.set("response_type", "code");
  url.searchParams.set("client_id", clientId);
  url.searchParams.set("redirect_uri", redirectUri);
  url.searchParams.set("scope", input.scope ?? DEFAULT_SCOPE);
  url.searchParams.set("state", state);
  url.searchParams.set("nonce", nonce);
  url.searchParams.set("code_challenge", challenge);
  url.searchParams.set("code_challenge_method", "S256");
  if (input.audience) url.searchParams.set("audience", input.audience);
  return url.toString();
}

const PAGE_OK =
  "<!doctype html><html><head><meta charset=\"utf-8\"><title>Sign-in received</title></head><body><p>Sign-in received. Return to your client to finish.</p></body></html>";
const PAGE_NO =
  "<!doctype html><html><head><meta charset=\"utf-8\"><title>Sign-in not completed</title></head><body><p>Sign-in was not completed. Return to your client and try again.</p></body></html>";

function pageHeaders(extra = {}) {
  return {
    "content-type": "text/html; charset=utf-8",
    "cache-control": "no-store",
    "referrer-policy": "no-referrer",
    "x-content-type-options": "nosniff",
    "content-security-policy": "default-src 'none'; frame-ancestors 'none'",
    connection: "close",
    ...extra,
  };
}

/**
 * Bind the exact registered loopback redirect. No port fallback: the vendor
 * registration names one URI, so a different port is a different redirect.
 * The listener stays open after a callback so a duplicate is answered, not
 * silently accepted; the caller closes it in `finally`.
 *
 * @param {{ redirectUri?: string }} [options]
 */
export async function startLoopback(options = {}) {
  const redirectUri = options.redirectUri ?? DEFAULT_REDIRECT;
  let parsed;
  try {
    parsed = new URL(redirectUri);
  } catch {
    throw oidcError("CALLBACK_REDIRECT", "listen");
  }
  if (parsed.protocol !== "http:" || !LOOPBACK_HOSTS.has(parsed.hostname)) {
    throw oidcError("CALLBACK_REDIRECT", "listen");
  }
  if (parsed.username || parsed.password || parsed.search || parsed.hash) {
    throw oidcError("CALLBACK_REDIRECT", "listen");
  }
  if (parsed.port === "") throw oidcError("CALLBACK_REDIRECT", "listen");

  const port = Number(parsed.port);
  const host = parsed.hostname === "[::1]" ? "::1" : "127.0.0.1";
  const pathname = parsed.pathname;
  const expectedHosts = new Set(
    [...LOOPBACK_HOSTS].map((name) => `${name}:${port}`.toLowerCase()),
  );
  const pending = {
    expectedState: null,
    started: false,
    settled: false,
    acceptedCode: null,
    duplicates: 0,
    resolve: null,
    reject: null,
    timer: null,
    onAbort: null,
    signal: null,
  };
  const sockets = new Set();
  let closed = false;

  function respond(res, status, body, extra) {
    res.writeHead(status, pageHeaders(extra));
    res.end(body);
  }

  function cleanup() {
    clearTimeout(pending.timer);
    if (pending.onAbort && pending.signal) {
      pending.signal.removeEventListener("abort", pending.onAbort);
    }
    pending.timer = null;
    pending.onAbort = null;
  }

  function settle(error, value) {
    if (pending.settled) return;
    pending.settled = true;
    cleanup();
    if (error) pending.reject?.(error);
    else pending.resolve?.(value);
  }

  function fail(code, oauthError) {
    settle(oidcError(code, "callback", oauthError));
  }

  function handle(req, res) {
    const hostHeader = String(req.headers.host ?? "").toLowerCase();
    if (!expectedHosts.has(hostHeader)) {
      respond(res, 400, PAGE_NO);
      return;
    }
    if ((req.url ?? "").length > MAX_REQUEST_LINE) {
      respond(res, 431, PAGE_NO);
      return;
    }
    if (req.method !== "GET") {
      respond(res, 405, PAGE_NO, { allow: "GET" });
      return;
    }
    const url = new URL(req.url ?? "/", `http://${hostHeader}`);
    if (url.pathname !== pathname) {
      respond(res, 404, PAGE_NO);
      return;
    }
    // One accepted callback per attempt; later ones are answered, never applied.
    if (pending.acceptedCode !== null || pending.settled) {
      pending.duplicates += 1;
      respond(res, 400, PAGE_NO);
      return;
    }
    if (pending.expectedState === null) {
      respond(res, 400, PAGE_NO);
      return;
    }
    const states = url.searchParams.getAll("state");
    if (states.length !== 1 || !constantTimeEqual(states[0], pending.expectedState)) {
      respond(res, 400, PAGE_NO);
      return;
    }
    const errors = url.searchParams.getAll("error");
    if (errors.length > 0) {
      if (errors.length !== 1) {
        respond(res, 400, PAGE_NO);
        return;
      }
      pending.acceptedCode = "";
      fail(errors[0] === "access_denied" ? "CALLBACK_DENIED" : "CALLBACK_ERROR", errors[0]);
      respond(res, 200, PAGE_NO);
      return;
    }
    const codes = url.searchParams.getAll("code");
    if (codes.length !== 1 || codes[0] === "") {
      respond(res, 400, PAGE_NO);
      return;
    }
    pending.acceptedCode = codes[0];
    settle(null, { code: codes[0] });
    respond(res, 200, PAGE_OK);
  }

  const server = createServer(handle);
  server.maxConnections = 8;
  server.on("connection", (socket) => {
    sockets.add(socket);
    socket.once("close", () => sockets.delete(socket));
  });
  server.on("clientError", (_error, socket) => {
    try {
      socket.end("HTTP/1.1 400 Bad Request\r\nconnection: close\r\n\r\n");
    } catch {
      // The socket may already be gone; nothing to answer.
    }
    socket.destroy();
  });

  try {
    await new Promise((resolve, reject) => {
      server.once("error", reject);
      server.listen({ host, port }, () => {
        server.off("error", reject);
        server.on("error", () => { });
        resolve();
      });
    });
  } catch (error) {
    const code = error?.code === "EADDRINUSE"
      ? "PORT_IN_USE"
      : error?.code === "EACCES" || error?.code === "EPERM"
        ? "PORT_FORBIDDEN"
        : "LISTEN_FAILED";
    throw oidcError(code, "listen");
  }

  function waitForCode(input = {}) {
    if (pending.started) throw oidcError("CALLBACK_DUPLICATE", "callback");
    if (aborted(input.signal)) throw oidcError("CALLBACK_ABORTED", "callback");
    pending.started = true;
    pending.expectedState = input.state;
    pending.signal = input.signal ?? null;
    return new Promise((resolve, reject) => {
      pending.resolve = resolve;
      pending.reject = reject;
      pending.timer = setTimeout(() => fail("CALLBACK_TIMEOUT"), input.timeoutMs ?? 300_000);
      if (input.signal) {
        pending.onAbort = () => fail("CALLBACK_ABORTED");
        input.signal.addEventListener("abort", pending.onAbort, { once: true });
      }
    });
  }

  function close() {
    if (closed) return;
    closed = true;
    cleanup();
    for (const socket of sockets) socket.destroy();
    server.closeAllConnections?.();
    server.close();
  }

  return {
    redirectUri,
    port,
    waitForCode,
    close,
    get duplicates() {
      return pending.duplicates;
    },
  };
}

/**
 * @param {Response} response
 * @param {string} stage
 * @param {string} failureCode
 * @returns {Promise<Record<string, unknown>>}
 */
async function readTokenPayload(response, stage, failureCode) {
  let text;
  try {
    text = await readBounded(response, stage);
  } catch {
    // The POST already ran: the single-use grant may be spent either way.
    throw oidcError(failureCode, stage);
  }
  try {
    const value = text === "" ? {} : JSON.parse(text);
    return value && typeof value === "object" && !Array.isArray(value)
      ? /** @type {Record<string, unknown>} */ (value)
      : {};
  } catch {
    return {};
  }
}

/**
 * Exchange an authorization code exactly once. An ambiguous transport answer is
 * `GRANT_SPENT`, never a retry: the code is single-use.
 *
 * @param {{ tokenEndpoint: string, clientId: string, code: string, redirectUri: string,
 *   codeVerifier: string, fetch?: typeof fetch, signal?: AbortSignal, timeoutMs?: number }} input
 */
export async function exchangeAuthorizationCode(input) {
  const doFetch = input.fetch ?? fetch;
  const body = new URLSearchParams({
    grant_type: "authorization_code",
    code: input.code,
    redirect_uri: input.redirectUri,
    client_id: input.clientId,
    code_verifier: input.codeVerifier,
  }).toString();

  let response;
  try {
    response = await doFetch(input.tokenEndpoint, {
      method: "POST",
      headers: {
        "content-type": "application/x-www-form-urlencoded",
        accept: "application/json",
      },
      body,
      redirect: "error",
      signal: deadline(input.signal, input.timeoutMs ?? 20_000),
    });
  } catch {
    if (aborted(input.signal)) throw oidcError("CALLBACK_ABORTED", "exchange");
    throw oidcError("GRANT_SPENT", "exchange");
  }

  const payload = await readTokenPayload(response, "exchange", "GRANT_SPENT");
  const oauthError = typeof payload.error === "string" ? payload.error : undefined;
  if (oauthError && (response.status === 400 || response.status === 401)) {
    throw oidcError("EXCHANGE_REJECTED", "exchange", oauthError);
  }
  if (!response.ok) throw oidcError("GRANT_SPENT", "exchange");
  if (oauthError) throw oidcError("EXCHANGE_REJECTED", "exchange", oauthError);

  if (typeof payload.access_token !== "string" || payload.access_token === "") {
    throw oidcError("TOKEN_SCHEMA", "exchange");
  }
  if (typeof payload.token_type !== "string" || payload.token_type.toLowerCase() !== "bearer") {
    throw oidcError("TOKEN_SCHEMA", "exchange");
  }
  const expiresIn = Number(payload.expires_in);
  if (!Number.isFinite(expiresIn) || expiresIn <= 0) {
    throw oidcError("TOKEN_SCHEMA", "exchange");
  }
  if (typeof payload.id_token !== "string" || payload.id_token === "") {
    throw oidcError("TOKEN_SCHEMA", "exchange");
  }

  return {
    accessToken: payload.access_token,
    accessExpiresAt: Date.now() + expiresIn * 1_000,
    idToken: payload.id_token,
    refreshToken: typeof payload.refresh_token === "string" ? payload.refresh_token : undefined,
    scope: typeof payload.scope === "string" ? payload.scope : undefined,
  };
}

/** @param {string} segment @param {string} code */
function strictBase64UrlJson(segment, code) {
  if (typeof segment !== "string" || !/^[A-Za-z0-9_-]+$/.test(segment) || segment.length % 4 === 1) {
    throw oidcError(code, "validate");
  }
  const bytes = Buffer.from(segment, "base64url");
  if (bytes.length === 0 || bytes.toString("base64url") !== segment) {
    throw oidcError(code, "validate");
  }
  let value;
  try {
    value = JSON.parse(bytes.toString("utf8"));
  } catch {
    throw oidcError(code, "validate");
  }
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw oidcError(code, "validate");
  }
  return value;
}

/**
 * @param {{ jwksUri: string, doFetch: typeof fetch, signal?: AbortSignal, timeoutMs: number, force: boolean }} options
 * @returns {Promise<Array<{ kid?: string, key: import("node:crypto").KeyObject }>>}
 */
async function loadJwks(options) {
  const cached = jwksCache.get(options.jwksUri);
  if (!options.force && cached && Date.now() - cached.at < JWKS_TTL_MS) return cached.keys;
  const response = await fetchOrFail(
    options.doFetch,
    options.jwksUri,
    { headers: { accept: "application/json" } },
    {
      signal: options.signal,
      timeoutMs: options.timeoutMs,
      code: "JWKS_HTTP",
      stage: "validate",
    },
  );
  if (!response.ok) {
    await response.body?.cancel().catch(() => { });
    throw oidcError("JWKS_HTTP", "validate");
  }
  let payload;
  try {
    payload = JSON.parse(await readBounded(response, "validate"));
  } catch (error) {
    if (error instanceof OidcError) throw error;
    throw oidcError("JWKS_HTTP", "validate");
  }
  const raw = Array.isArray(payload?.keys) ? payload.keys : [];
  const keys = [];
  for (const candidate of raw) {
    if (!candidate || typeof candidate !== "object") continue;
    if (candidate.kty !== "RSA") continue;
    if (candidate.alg !== undefined && candidate.alg !== "RS256") continue;
    if (candidate.use !== undefined && candidate.use !== "sig") continue;
    if (candidate.key_ops !== undefined) {
      if (!Array.isArray(candidate.key_ops) || !candidate.key_ops.includes("verify")) continue;
    }
    if (typeof candidate.n !== "string" || typeof candidate.e !== "string") continue;
    if (candidate.kid !== undefined && typeof candidate.kid !== "string") continue;
    let key;
    try {
      key = createPublicKey({ key: { kty: "RSA", n: candidate.n, e: candidate.e }, format: "jwk" });
    } catch {
      continue;
    }
    keys.push({ kid: candidate.kid, key });
  }
  if (keys.length === 0) throw oidcError("JWKS_KEYS", "validate");
  jwksCache.set(options.jwksUri, { at: Date.now(), keys });
  return keys;
}

/**
 * Load (or force-reload) a JWKS ahead of spending a single-use refresh token.
 *
 * @param {{ jwksUri: string, fetch?: typeof fetch, signal?: AbortSignal, timeoutMs?: number, force?: boolean }} input
 */
export function prefetchJwks(input) {
  return loadJwks({
    jwksUri: input.jwksUri,
    doFetch: input.fetch ?? fetch,
    signal: input.signal,
    timeoutMs: input.timeoutMs ?? DEFAULT_TIMEOUT_MS,
    force: input.force === true,
  });
}

/** @param {string} accessToken */
function atHashOf(accessToken) {
  return createHash("sha256")
    .update(accessToken, "ascii")
    .digest()
    .subarray(0, 16)
    .toString("base64url");
}

/**
 * Strict RS256 ID-token validation. Signature first, then claims in a fixed
 * order: iss, aud, azp, nonce, exp, nbf, iat, sub, at_hash. Skew applies only
 * to exp/nbf/iat.
 *
 * @param {{ idToken: string, issuer: string, clientId: string, nonce?: string,
 *   accessToken?: string, jwksUri: string, fetch?: typeof fetch, signal?: AbortSignal,
 *   timeoutMs?: number, clockSkewSec?: number, expectAtHash?: boolean,
 *   nonceRequired?: boolean, expectedSubject?: string, now?: () => number }} input
 */
export async function validateIdToken(input) {
  const doFetch = input.fetch ?? fetch;
  const now = input.now ?? Date.now;
  const timeoutMs = input.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const clockSkewSec = input.clockSkewSec ?? 300;
  const parts = typeof input.idToken === "string" ? input.idToken.split(".") : [];
  if (parts.length !== 3 || parts.some((part) => part === "")) {
    throw oidcError("JWT_MALFORMED", "validate");
  }
  const header = strictBase64UrlJson(parts[0], "JWT_MALFORMED");
  if (typeof header.alg !== "string" || header.crit !== undefined) {
    throw oidcError("JWT_HEADER", "validate");
  }
  if (header.alg !== "RS256") throw oidcError("JWT_ALG", "validate");
  if (header.kid !== undefined && typeof header.kid !== "string") {
    throw oidcError("JWT_HEADER", "validate");
  }
  const claims = strictBase64UrlJson(parts[1], "JWT_MALFORMED");
  const signature = Buffer.from(parts[2], "base64url");
  if (signature.length === 0) throw oidcError("JWT_MALFORMED", "validate");

  let keys = await loadJwks({
    jwksUri: input.jwksUri,
    doFetch,
    signal: input.signal,
    timeoutMs,
    force: false,
  });
  let candidates = header.kid === undefined ? keys : keys.filter((entry) => entry.kid === header.kid);
  if (candidates.length === 0) {
    keys = await loadJwks({
      jwksUri: input.jwksUri,
      doFetch,
      signal: input.signal,
      timeoutMs,
      force: true,
    });
    candidates = header.kid === undefined ? keys : keys.filter((entry) => entry.kid === header.kid);
  }
  if (candidates.length === 0) throw oidcError("JWT_KID_UNKNOWN", "validate");
  if (candidates.length > MAX_KID_CANDIDATES) throw oidcError("JWT_KID_AMBIGUOUS", "validate");

  const signingInput = Buffer.from(`${parts[0]}.${parts[1]}`, "ascii");
  let verified = false;
  for (const entry of candidates) {
    try {
      if (cryptoVerify("RSA-SHA256", signingInput, entry.key, signature)) {
        verified = true;
        break;
      }
    } catch {
      // An unusable candidate is not a verification result; try the next.
    }
  }
  if (!verified) throw oidcError("JWT_SIGNATURE", "validate");

  const seconds = Math.floor(now() / 1_000);
  const skew = Number.isFinite(clockSkewSec) ? Math.max(0, clockSkewSec) : 0;

  if (typeof claims.iss !== "string" || claims.iss !== input.issuer) {
    throw oidcError("JWT_ISSUER", "validate");
  }
  const audiences = Array.isArray(claims.aud) ? claims.aud : [claims.aud];
  if (!audiences.includes(input.clientId)) throw oidcError("JWT_AUDIENCE", "validate");
  if (audiences.length > 1 && claims.azp === undefined) throw oidcError("JWT_AZP", "validate");
  if (claims.azp !== undefined && claims.azp !== input.clientId) {
    throw oidcError("JWT_AZP", "validate");
  }
  if (input.nonce !== undefined) {
    if (claims.nonce !== undefined) {
      if (typeof claims.nonce !== "string" || !constantTimeEqual(claims.nonce, input.nonce)) {
        throw oidcError("JWT_NONCE", "validate");
      }
    } else if (input.nonceRequired === true) {
      throw oidcError("JWT_NONCE", "validate");
    }
  }
  if (typeof claims.exp !== "number" || !Number.isFinite(claims.exp)) {
    throw oidcError("JWT_EXP", "validate");
  }
  if (seconds > claims.exp + skew) throw oidcError("JWT_EXPIRED", "validate");
  if (claims.nbf !== undefined) {
    if (typeof claims.nbf !== "number" || !Number.isFinite(claims.nbf)) {
      throw oidcError("JWT_NBF", "validate");
    }
    if (seconds + skew < claims.nbf) throw oidcError("JWT_NOT_YET_VALID", "validate");
  }
  if (typeof claims.iat !== "number" || !Number.isFinite(claims.iat)) {
    throw oidcError("JWT_IAT", "validate");
  }
  if (claims.iat - skew > seconds) throw oidcError("JWT_IAT_FUTURE", "validate");
  if (typeof claims.sub !== "string" || claims.sub === "") {
    throw oidcError("JWT_SUBJECT", "validate");
  }
  if (input.expectedSubject !== undefined && !constantTimeEqual(claims.sub, input.expectedSubject)) {
    throw oidcError("JWT_SUBJECT_MISMATCH", "validate");
  }
  if (claims.at_hash !== undefined) {
    if (typeof claims.at_hash !== "string" || typeof input.accessToken !== "string" || input.accessToken === "") {
      throw oidcError("JWT_AT_HASH", "validate");
    }
    if (!constantTimeEqual(claims.at_hash, atHashOf(input.accessToken))) {
      throw oidcError("JWT_AT_HASH", "validate");
    }
  } else if (input.expectAtHash === true) {
    throw oidcError("JWT_AT_HASH", "validate");
  }

  return { header, claims };
}

/**
 * Decide how one stored row may be refreshed.
 *
 * - API-key rows are never OIDC grants.
 * - A fully bound row uses its own issuer/client/audience.
 * - An unbound or partial row must be signed in again: nothing is sent to an
 *   ambient issuer that may have changed.
 *
 * @param {{ mode?: string, issuer?: unknown, clientId?: unknown, audience?: unknown } | undefined} stored
 */
export function planRefresh(stored) {
  if (stored?.mode === "api_key") return { mode: "api_key" };
  const bound =
    typeof stored?.issuer === "string" &&
    stored.issuer !== "" &&
    typeof stored.clientId === "string" &&
    stored.clientId !== "" &&
    typeof stored.audience === "string" &&
    stored.audience !== "";
  if (!bound) return { mode: "relogin", reason: "unbound" };
  return {
    mode: "refresh",
    binding: { issuer: stored.issuer, clientId: stored.clientId, audience: stored.audience },
  };
}

/**
 * One refresh attempt with the stored binding. Discovery and JWKS load before
 * the single-use POST; after the POST starts, a bounded independent signal
 * finishes rotation even when the requesting turn is cancelled.
 *
 * @param {{ stored: Record<string, unknown>, fetch?: typeof fetch, signal?: AbortSignal,
 *   timeoutMs?: number, clockSkewSec?: number, now?: () => number,
 *   beforePost?: () => void }} input
 */
export async function refreshWithBinding(input) {
  const doFetch = input.fetch ?? fetch;
  const now = input.now ?? Date.now;
  const stored = input.stored;
  const plan = planRefresh(stored);
  if (plan.mode === "api_key") throw oidcError("UNEXPECTED", "exchange");
  if (plan.mode === "relogin") throw oidcError("MIGRATION_RELOGIN", "discovery");
  if (typeof stored.subject !== "string" || stored.subject === "") {
    throw oidcError("JWT_SUBJECT", "validate");
  }
  if (typeof stored.refreshToken !== "string" || stored.refreshToken === "") {
    throw oidcError("MIGRATION_RELOGIN", "discovery");
  }
  const binding = plan.binding;
  const meta = await discover(binding.issuer, { fetch: doFetch, signal: input.signal });
  await prefetchJwks({ jwksUri: meta.jwksUri, fetch: doFetch, signal: input.signal });

  if (aborted(input.signal)) throw oidcError("CALLBACK_ABORTED", "exchange");
  input.beforePost?.();
  const timeoutMs = input.timeoutMs ?? 20_000;
  const rotationSignal = AbortSignal.timeout(timeoutMs);
  const body = new URLSearchParams({
    grant_type: "refresh_token",
    refresh_token: stored.refreshToken,
    client_id: binding.clientId,
  }).toString();

  let response;
  try {
    response = await doFetch(meta.tokenEndpoint, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded", accept: "application/json" },
      body,
      redirect: "error",
      signal: rotationSignal,
    });
  } catch (error) {
    // No connection was made, so the grant never left this machine.
    const code = error?.code ?? error?.cause?.code;
    if (UNCONNECTED.has(code)) throw oidcError("NETWORK", "exchange");
    throw afterPost(oidcError("REFRESH_UNKNOWN", "exchange"));
  }

  // A 4xx refuses the request and issues nothing; only invalid_grant kills the grant.
  const refused = response.status >= 400 && response.status < 500;
  let payload;
  try {
    payload = await readTokenPayload(response, "exchange", "REFRESH_UNKNOWN");
  } catch (error) {
    if (refused) throw oidcError("REFRESH_REJECTED", "exchange");
    throw afterPost(error);
  }
  const oauthError = typeof payload.error === "string" ? payload.error : undefined;
  if (!response.ok || oauthError) {
    if (oauthError === "invalid_grant") {
      throw afterPost(oidcError("REFRESH_INVALID_GRANT", "exchange", oauthError));
    }
    if (refused) throw oidcError("REFRESH_REJECTED", "exchange", oauthError);
    throw afterPost(oidcError("REFRESH_UNKNOWN", "exchange"));
  }
  if (typeof payload.id_token !== "string" || payload.id_token === "") {
    throw afterPost(oidcError("REFRESH_SCHEMA", "exchange"));
  }
  const nextRefresh = typeof payload.refresh_token === "string" && payload.refresh_token !== ""
    ? payload.refresh_token
    : stored.refreshToken;

  let claims;
  try {
    ({ claims } = await validateIdToken({
      idToken: payload.id_token,
      issuer: binding.issuer,
      clientId: binding.clientId,
      nonce: typeof stored.nonce === "string" ? stored.nonce : undefined,
      nonceRequired: false,
      accessToken: typeof payload.access_token === "string" ? payload.access_token : undefined,
      jwksUri: meta.jwksUri,
      fetch: doFetch,
      signal: rotationSignal,
      clockSkewSec: input.clockSkewSec,
      expectedSubject: stored.subject,
      now,
    }));
  } catch (error) {
    throw afterPost(error);
  }

  return {
    issuer: binding.issuer,
    clientId: binding.clientId,
    audience: binding.audience,
    subject: claims.sub,
    nonce: typeof stored.nonce === "string" ? stored.nonce : undefined,
    accessToken: typeof payload.access_token === "string" ? payload.access_token : "",
    refreshToken: nextRefresh,
    idToken: payload.id_token,
    idTokenExpiresAt: claims.exp * 1_000,
    rotated: nextRefresh !== stored.refreshToken,
  };
}
