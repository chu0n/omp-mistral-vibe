/**
 * The Vibe seat as a plain OpenAI-compatible provider.
 *
 * The documented sign-in is the browser flow: the console mints an API key tied
 * to the plan's Vibe quota, so there is no OIDC token to refresh. The older OIDC
 * device grant remains a third, unsupported option: `api.mistral.ai` accepts
 * Vibe's id token once the request names the account's organization and
 * workspace (`x-external-*`). Either credential bills the seat only when the
 * request is also shaped like the Vibe client — the `user-agent`, `x-affinity`,
 * and `metadata` that `provider.ts` adds.
 */

import { createHash } from "node:crypto";
import { mkdirSync, readdirSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { browserSignIn, resolveConsoleOrigin } from "./browser-signin.js";
import { expiryOf, oidcEndpoints, oidcSettings, startDeviceLogin } from "./device-auth.js";
import { boundedSignal, readBoundedJson } from "./http.js";

export const PLAN_PROVIDER_ID = "mistral-vibe";
export const PLAN_BASE_URL = "https://api.mistral.ai/v1";

/** The API host; a capture proxy can take it over for debugging. */
export function planBaseUrl(): string {
  return process.env.MISTRAL_VIBE_BASE?.trim() || PLAN_BASE_URL;
}

/** What `/mistral-vibe quota` shows; no secrets, just the seat's meters. */
export interface PlanQuota {
  usedPercent: number;
  budget: number;
  currency: string;
  resetAt: string;
  payg?: boolean;
  fetchedAt: number;
  /** The API-credit meter beside the seat meter; it should stay put. */
  apiUsedPercent?: number;
  apiBudget?: number;
  /** The subscription name, e.g. `student`; absent when that read fails. */
  planName?: string;
}

export interface PlanTenant {
  organizationId: string;
  workspaceId: string;
}

/**
 * What OMP stores for this provider. `access` is either the minted Vibe API
 * key or, for the unsupported device grant, the OIDC id token. Only the latter
 * carries `refresh` and a real `expires`.
 */
export interface PlanCredentials {
  access: string;
  refresh: string;
  /** Epoch milliseconds: OMP compares it with `Date.now()` to decide a refresh. */
  expires: number;
  /** An API key is a long-lived credential; OMP must not try to refresh it. */
  mode?: "api_key";
  tenant?: PlanTenant;
  subject?: string;
  [key: string]: unknown;
}

/**
 * Minted Vibe keys are long-lived API keys, not refreshable grants. Store them
 * in OMP's OAuth slot with an empty refresh token so the supported
 * `oauth.modifyModels` projection can run for the normal browser/paste login;
 * `mode` keeps request shaping on the API-key path. The far-future expiry
 * prevents an attempted refresh of a credential that has none.
 */
function apiKeyCredentials(access: string): PlanCredentials {
  return { access, refresh: "", expires: Number.MAX_SAFE_INTEGER, mode: "api_key" };
}

const KEY_URL = "https://chat.mistral.ai/code/extensions?focus=key";
const TERMS_URL = "https://legal.mistral.ai/terms";
const VIBE_URL = "https://github.com/mistralai/mistral-vibe";

/**
 * The gate every sign-in method passes first. OMP's own `loginWarning` lives
 * in its provider catalogue and cannot be set by an extension provider, so the
 * same prompt shape is sent here: a warning, the relevant links, and a typed
 * answer before any browser or network action.
 *
 * The warning and the method list share one prompt. OMP's sheet keeps every
 * answered question as history and gives an extension no way to clear it, so a
 * second prompt would leave the accepted gate above a live field.
 */
const RISK_ACCEPT = "yes";
const RISK_LABEL = "at your own risk";
const RISK_CANCEL = "Mistral Vibe sign-in cancelled: risk not accepted";
const RULE = "─".repeat(44);

/** Two rules frame one prompt, so each question reads as its own panel. */
function framed(lines: string[], note?: string): string {
  return [RULE, ...lines, RULE, ...(note ? ["", note] : [])].join("\n");
}

function riskPrompt(): string {
  return framed(
    [
      `⚠ Mistral Vibe: use ${RISK_LABEL}`,
      "Billing: third-party harness use counts toward the API allowance; PAYG can charge prepaid credits.",
      "Risk: the account can be limited, locked, suspended, or banned.",
      `Terms: ${TERMS_URL}`,
    ],
    'Type "yes" to accept the risk and continue',
  );
}

/** The sign-in labels: the official wizard wording, plus our experimental fallback. */
export const LOGIN_TEXT = {
  methodTitle: "Choose your sign in method",
  browser: "Launch browser",
  browserDetail: "official console sign-in",
  targetTitle: "Choose the client to sign in to",
  targetMistral: "Mistral AI (recommended) — Sign in to Mistral AI Studio.",
  targetOther: "Other — a self-hosted or custom console.",
  targetOrigin: "Console origin (http(s), no path)",
  apiKey: "Use an API key",
  recommended: "Recommended",
  apiKeyDetail: "paste a key you already have",
  deviceCode: "Device code (experimental)",
  deviceCodeDetail: "headless fallback, undocumented",
  keyTitle: "Get your Mistral API key",
  keyHint: `Visit ${KEY_URL} to generate or copy your Vibe key`,
  pasteKey: "Paste API key",
  configTitle: "Learn more about Vibe configurations",
  configUrl: "https://github.com/mistralai/mistral-vibe?tab=readme-ov-file#configuration",
} as const;

/** What OMP hands an extension provider's `oauth.login`. */
export interface PlanLoginCallbacks {
  onAuth?(info: { url: string; launchUrl?: string; instructions?: string }): void;
  /**
   * A richer host can render the code row directly. OMP does not pass this;
   * it receives `onAuth` with `Enter code: <code>` instead.
   */
  onDeviceCode?(info: {
    userCode: string;
    verificationUri: string;
    openBrowserOnConfirm?: boolean;
    copyCodeOnConfirm?: boolean;
    intervalSeconds?: number;
    expiresInSeconds?: number;
  }): void;
  /** OMP's prompt; `secret` masks the key in hosts that support masking. */
  onPrompt?(prompt: {
    message: string;
    placeholder?: string;
    secret?: boolean;
    /** Tells OMP's RPC login path this prompt is the risk gate, not secret input. */
    riskAcknowledgement?: boolean;
  }): Promise<string>;
  onProgress?(message: string): void;
  signal?: AbortSignal;
  /** OMP's injected transport; use it so its retry/classification policy applies. */
  fetch?: typeof fetch;
}

/** The host publishes the active profile directory through PI_CODING_AGENT_DIR. */
function profileDir(): string {
  const override = process.env.PI_CODING_AGENT_DIR?.trim();
  if (override) return resolve(override.replace(/^~(?=[/\\]|$)/, homedir()));
  const root = join(homedir(), process.env.PI_CONFIG_DIR || ".omp");
  const profile = process.env.OMP_PROFILE ?? process.env.PI_PROFILE;
  return profile && profile !== "default" ? join(root, "profiles", profile, "agent") : join(root, "agent");
}

function scope(): string {
  return JSON.stringify([profileDir(), planBaseUrl()]);
}

/** Only digests reach disk; neither credentials nor unbound legacy records are stored. */
function cacheFile(env: string | undefined, name: string, access: string, tenant?: PlanTenant): string {
  const identity = createHash("sha256")
    .update(JSON.stringify([scope(), access, tenant?.organizationId, tenant?.workspaceId]))
    .digest("hex");
  return `${env?.trim() || join(profileDir(), name)}.${identity}.json`;
}

/** Rotation mints a new bearer and with it a new cache file; keep a handful. */
const CACHE_SIBLINGS_KEPT = 8;
const CACHE_FILE_PATTERN = /^(.*)\.[0-9a-f]{64}\.json$/;

/** Sibling paths rotation housekeeping would delete; empty on any failure. */
export function prunableCacheSiblings(path: string): string[] {
  try {
    const match = CACHE_FILE_PATTERN.exec(basename(path));
    if (!match) return [];
    const dir = dirname(path);
    const prefix = `${match[1]}.`;
    const current = basename(path);
    return readdirSync(dir)
      .filter((name) => name !== current && name.startsWith(prefix) && CACHE_FILE_PATTERN.exec(name)?.[1] === match[1])
      .map((name) => ({ name, at: statSync(join(dir, name)).mtimeMs }))
      .sort((a, b) => b.at - a.at)
      .slice(CACHE_SIBLINGS_KEPT - 1)
      .map((stale) => join(dir, stale.name));
  } catch {
    return [];
  }
}

/** Housekeeping only: a read-only cache must never fail a turn. */
export function pruneCacheSiblings(path: string): void {
  for (const stale of prunableCacheSiblings(path)) {
    try {
      unlinkSync(stale);
    } catch {
      // Pruning is best effort; the cache being read-only is fine.
    }
  }
}

let cacheTempSequence = 0;
const RENAME_RETRIES = 50;
const RENAME_RETRY_MS = 1;
const renameSleep = new Int32Array(new SharedArrayBuffer(4));

/**
 * Replace a cache file without ever exposing a half-written one. The target is
 * opened for truncation by `writeFileSync`, so readers racing that write could
 * parse an empty or partial file; a unique temp plus rename avoids it.
 */
export function replaceCacheFile(path: string, content: string): void {
  mkdirSync(dirname(path), { recursive: true });
  const temp = `${path}.${process.pid}.${++cacheTempSequence}.tmp`;
  try {
    writeFileSync(temp, content, { mode: 0o600 });
    for (let attempt = 0; ; attempt += 1) {
      try {
        renameSync(temp, path);
        return;
      } catch (error) {
        // Windows refuses to replace a file another process currently has
        // open. Readers close quickly; retry rather than lose the update.
        const code = (error as NodeJS.ErrnoException).code;
        if (
          (code !== "EPERM" && code !== "EACCES" && code !== "EBUSY") ||
          attempt >= RENAME_RETRIES
        ) {
          throw error;
        }
        Atomics.wait(renameSleep, 0, 0, RENAME_RETRY_MS);
      }
    }
  } finally {
    try {
      unlinkSync(temp);
    } catch {
      // Renamed away, or never created.
    }
  }
}

/** Credential- and workspace-scoped local state, for another module's cache. */
export function scopedCacheFile(
  env: string | undefined,
  name: string,
  access: string,
  tenant?: PlanTenant,
): string {
  return cacheFile(env, name, access, tenant);
}

function tenantCache(access: string): string {
  return cacheFile(process.env.MISTRAL_VIBE_TENANT, "mistral-vibe-tenant", access);
}

function quotaCache(access: string, tenant?: PlanTenant): string {
  return cacheFile(process.env.MISTRAL_VIBE_QUOTA, "mistral-vibe-quota", access, tenant);
}

/** Names the account the request acts for; the API rejects the id token without them. */
export function planHeaders(tenant?: PlanTenant) {
  return tenant
    ? {
        "x-external-organization-id": tenant.organizationId,
        "x-external-workspace-id": tenant.workspaceId,
      }
    : {};
}

/** Sign in with one explicit method; OMP registers one login row per method. */
export type LoginMethod = "browser" | "api_key" | "device_code";

export async function loginPlan(
  callbacks: PlanLoginCallbacks = {},
  method?: LoginMethod,
  doFetch?: typeof fetch,
): Promise<PlanCredentials | string> {
  // Validate an explicit method first: a bad env value fails before the gate.
  const preset = method ?? envMethod();
  // The warning is confirmed on its own prompt first, then the method is asked.
  callbacks.signal?.throwIfAborted();
  await acceptRisk(callbacks);
  const chosen = preset ?? (await chooseMethod(callbacks));
  const send = doFetch ?? callbacks.fetch ?? fetch;
  if (chosen === "api_key") return loginWithApiKey(callbacks, send);
  if (chosen === "device_code") return loginWithDeviceCode(callbacks, send);
  return loginWithBrowser(callbacks, send);
}

/** Vibe's own order: browser, then a pasted key, then the unsupported fallback. */
function methodMenu(): string {
  return framed(
    [
      LOGIN_TEXT.methodTitle,
      `1. ${LOGIN_TEXT.browser} (${LOGIN_TEXT.recommended.toLowerCase()}) — ${LOGIN_TEXT.browserDetail}`,
      `2. ${LOGIN_TEXT.apiKey} — ${LOGIN_TEXT.apiKeyDetail}`,
      `3. ${LOGIN_TEXT.deviceCode} — ${LOGIN_TEXT.deviceCodeDetail}`,
    ],
    "Press Enter for 1, or type 2 or 3.",
  );
}

/** Headless hosts pick the method up front; an explicit answer still wins. */
function envMethod(): LoginMethod | undefined {
  const value = process.env.MISTRAL_VIBE_METHOD?.trim().toLowerCase();
  if (!value) return undefined;
  if (value === "browser" || value === "api_key" || value === "device_code") return value;
  throw new Error("MISTRAL_VIBE_METHOD must be browser, api_key, or device_code");
}

/**
 * A host that refuses prompts before `onAuth` (OMP's RPC login) cannot answer
 * the target question, so the configured console is kept. A user cancel must
 * never take that path: OMP's terminal prompt aborts no signal, and only its
 * message says what happened.
 */
function promptRefused(error: unknown, signal?: AbortSignal): boolean {
  if (signal?.aborted) return false;
  return !(error instanceof Error && /cancel/i.test(error.message));
}

/**
 * The method menu. A host that refuses prompts before `onAuth` (OMP's RPC
 * login) keeps the browser default; a user cancel must never take that path.
 */
async function chooseMethod(callbacks: PlanLoginCallbacks): Promise<LoginMethod> {
  const ask = callbacks.onPrompt;
  if (!ask) return "browser";
  let answer: string;
  try {
    answer = await ask({ message: methodMenu(), placeholder: "1" });
  } catch (error) {
    if (!promptRefused(error, callbacks.signal)) throw error;
    return "browser";
  }
  const choice = (answer ?? "").trim().toLowerCase();
  if (choice === "" || choice === "1" || choice === "browser") return "browser";
  if (["2", "api", "api_key", "api key", "key"].includes(choice)) return "api_key";
  if (["3", "device", "device_code", "device code"].includes(choice)) return "device_code";
  throw new Error("Sign-in method is not 1 (browser), 2 (API key) or 3 (device code)");
}

/** Reject a pending consent prompt when its caller abort signal fires. */
function raceConsent<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return promise;
  const { promise: settled, resolve, reject } = Promise.withResolvers<T>();
  let done = false;
  const onAbort = () => {
    if (done) return;
    done = true;
    signal.removeEventListener("abort", onAbort);
    reject(signal.reason);
  };
  // Subscribe before checking an already-aborted signal: an onPrompt that
  // aborts synchronously may also return a rejected promise, and that rejection
  // still needs a handler.
  promise.then(
    (value) => {
      if (done) return;
      done = true;
      signal.removeEventListener("abort", onAbort);
      resolve(value);
    },
    (error) => {
      if (done) return;
      done = true;
      signal.removeEventListener("abort", onAbort);
      reject(error);
    },
  );
  signal.addEventListener("abort", onAbort, { once: true });
  if (signal.aborted) onAbort();
  return settled;
}

/** The typed gate: every sign-in method passes it before any browser or network action. */
async function askGate(
  callbacks: PlanLoginCallbacks,
  message: string,
  signal?: AbortSignal,
): Promise<string> {
  if (typeof callbacks.onPrompt !== "function") {
    throw new Error(
      "Mistral Vibe sign-in needs an interactive host to confirm the account risk",
    );
  }
  signal?.throwIfAborted();
  const answer = await raceConsent(
    callbacks.onPrompt({
      message,
      placeholder: RISK_ACCEPT,
      riskAcknowledgement: true,
    }),
    signal,
  );
  return typeof answer === "string" ? answer.trim().toLowerCase() : "";
}

/**
 * Vibe's wizard asks where to sign in on a sub-screen of the browser row:
 * Mistral AI, or a custom console. OMP gives one prompt, so the same choice is
 * asked here, before any request or browser action.
 *
 * OMP's RPC login refuses a prompt that is not the risk gate. That host keeps
 * the configured console (or the default), which is the behavior it had before
 * this choice existed.
 */
async function signInTarget(
  callbacks: PlanLoginCallbacks,
  configured: string | undefined,
): Promise<string | undefined> {
  const ask = callbacks.onPrompt;
  if (!ask) return configured;
  const menu = framed(
    [
      LOGIN_TEXT.targetTitle,
      `1. ${LOGIN_TEXT.targetMistral}`,
      `2. ${configured ? `${configured} (configured)` : LOGIN_TEXT.targetOther}`,
    ],
    configured
      ? "Press Enter to keep the configured console, or type 1 for Mistral AI."
      : "Press Enter for 1, or type 2.",
  );

  let answer: string;
  try {
    answer = await ask({ message: menu, placeholder: "1" });
  } catch (error) {
    if (!promptRefused(error, callbacks.signal)) throw error;
    return configured;
  }

  const choice = (answer ?? "").trim().toLowerCase();
  if (choice === "") return configured;
  if (choice === "1" || choice === "mistral" || choice === "mistral ai") return undefined;
  if (choice !== "2" && choice !== "other") {
    throw new Error("Sign-in target is not 1 (Mistral AI) or 2 (another console)");
  }

  const typed = await ask({
    message: framed([LOGIN_TEXT.targetOrigin]),
    placeholder: configured ?? resolveConsoleOrigin(),
  });
  if ((typed ?? "").trim() === "") return configured ?? resolveConsoleOrigin();
  return resolveConsoleOrigin(typed);
}

/**
 * The seat is a gate for every sign-in. An unreadable budget is not evidence
 * that the account is unentitled, but neither outcome stores a credential.
 */
function quotaGateError(noun: string, absent: string, read: QuotaRead): Error {
  if (read.outcome !== "unavailable") return new Error(absent);
  return new Error(
    `Vibe plan ${noun} sign-in could not confirm the Vibe budget (${read.detail ?? "no response"}). The credential was not stored; retry /login mistral-vibe, and run /mistral-vibe doctor if it persists. This gate checks budget visibility, not key type or future routing.`,
  );
}

/** The console flow: browser approval, then exchange for a long-lived Vibe key. */
async function loginWithBrowser(
  callbacks: PlanLoginCallbacks,
  doFetch: typeof fetch,
): Promise<PlanCredentials> {
  const raw = process.env.MISTRAL_VIBE_CONSOLE?.trim();
  const configured = raw ? resolveConsoleOrigin(raw) : undefined;
  callbacks.onProgress?.(LOGIN_TEXT.browserDetail);
  const key = await browserSignIn({
    fetch: doFetch,
    signal: callbacks.signal,
    onAuth: callbacks.onAuth,
    onProgress: callbacks.onProgress,
    consoleOrigin: await signInTarget(callbacks, configured),
  });
  const read = await requestQuota(key, undefined, doFetch, callbacks.signal);
  if (!read.quota) {
    throw quotaGateError("browser",
      "This browser sign-in returned no confirmed Vibe budget. Refusing to store it because it may bill API credits instead of the Vibe seat. This gate checks budget visibility, not key type or future routing.",
      read);
  }
  const quota = read.quota;
  if (quota.payg) {
    callbacks.onProgress?.("warning: pay-as-you-go is enabled; prepaid credits can be charged on whichever allowance the vendor bills, and the Vibe seat meter is not a spending cap");
  }
  callbacks.signal?.throwIfAborted();
  rememberCredentialTenant(key, undefined);
  return apiKeyCredentials(key);
}

/** No link is opened and no request is sent until the account holder types yes. */
async function acceptRisk(callbacks: PlanLoginCallbacks): Promise<void> {
  const answer = await askGate(callbacks, riskPrompt(), callbacks.signal);
  if (answer !== RISK_ACCEPT) {
    throw new Error(RISK_CANCEL);
  }
}

async function loginWithApiKey(
  callbacks: PlanLoginCallbacks,
  doFetch: typeof fetch,
): Promise<PlanCredentials> {
  const answer = await callbacks.onPrompt?.({
    secret: true,
    message: framed([
      LOGIN_TEXT.keyTitle,
      LOGIN_TEXT.keyHint,
      LOGIN_TEXT.configTitle,
      LOGIN_TEXT.configUrl,
      "",
      LOGIN_TEXT.pasteKey,
    ]),
  });
  if (typeof answer !== "string" || answer.trim() === "") {
    throw new Error("Vibe API key is required");
  }
  callbacks.signal?.throwIfAborted();
  const key = answer.trim();
  const response = await doFetch(`${planBaseUrl()}/models`, {
    headers: { authorization: `Bearer ${key}`, accept: "application/json" },
    signal: boundedSignal(callbacks.signal),
  });
  if (!response.ok) {
    throw new Error(`Vibe API key rejected (HTTP ${response.status})`);
  }
  await response.body?.cancel();
  // Another product-area key can authenticate too. Require the Vibe budget
  // block before storing it: that confirms visibility, not key type or future
  // routing. Keep any existing tenant if the key is rejected.
  const read = await requestQuota(key, undefined, doFetch, callbacks.signal);
  if (!read.quota) {
    throw quotaGateError("key",
      "This key has no confirmed Vibe budget. Refusing to store it because it may bill API credits instead of the Vibe seat. This gate checks budget visibility, not key type or future routing.",
      read);
  }
  const quota = read.quota;
  if (quota.payg) {
    callbacks.onProgress?.("warning: pay-as-you-go is enabled; prepaid credits can be charged on whichever allowance the vendor bills, and the Vibe seat meter is not a spending cap");
  }
  // A key works without tenant headers; drop any tenant from a prior account.
  callbacks.signal?.throwIfAborted();
  rememberCredentialTenant(key, undefined);
  return apiKeyCredentials(key);
}

async function loginWithDeviceCode(
  callbacks: PlanLoginCallbacks,
  doFetch: typeof fetch,
): Promise<PlanCredentials> {
  const result = await startDeviceLogin({
    fetch: doFetch,
    signal: callbacks.signal,
    onDeviceCode: (prompt) => {
      if (typeof callbacks.onDeviceCode === "function") {
        callbacks.onDeviceCode({
          userCode: prompt.userCode,
          verificationUri: prompt.verificationUri,
          openBrowserOnConfirm: true,
          copyCodeOnConfirm: true,
          intervalSeconds: prompt.intervalSeconds,
          expiresInSeconds: prompt.expiresInSeconds,
        });
        return;
      }
      if (typeof callbacks.onAuth === "function") {
        // Fallback for hosts without the device-code callback: OMP turns a
        // lowercase "Enter code:" line into a device row.
        callbacks.onAuth({
          url: prompt.verificationUri,
          instructions: `Enter code: ${prompt.userCode}`,
        });
        return;
      }
      callbacks.onProgress?.(`Waiting for browser authorization (code: ${prompt.userCode})…`);
    },
  });
  if (result.status !== "completed" || !result.tokens) {
    throw new Error(
      `Vibe plan sign-in ${result.status}${result.detail ? `: ${result.detail}` : ""}`,
    );
  }
  const tokens = result.tokens;
  if (!tokens.refreshToken) throw new Error("Vibe plan sign-in returned no refresh token");
  const tenant = await discoverTenant(tokens.idToken, doFetch, callbacks.signal);
  const read = await requestQuota(tokens.idToken, tenant, doFetch, callbacks.signal);
  if (!read.quota) {
    throw quotaGateError("device",
      "This device sign-in returned no confirmed Vibe budget. Refusing to store it because it may bill API credits instead of the Vibe seat. This gate checks budget visibility, not key type or future routing.",
      read);
  }
  const quota = read.quota;
  if (quota.payg) {
    callbacks.onProgress?.("warning: pay-as-you-go is enabled; prepaid credits can be charged on whichever allowance the vendor bills, and the Vibe seat meter is not a spending cap");
  }
  callbacks.signal?.throwIfAborted();
  writeTenant(tenant, tokens.idToken);
  rememberCredentialTenant(tokens.idToken, tenant);
  return {
    access: tokens.idToken,
    refresh: tokens.refreshToken,
    expires: millis(expiryOf(tokens.idToken) ?? tokens.expiresAt),
    tenant,
    subject: tokens.subject,
  };
}

/** A rotating refresh token must never be replayed after an ambiguous response. */
async function tokenRequest(
  send: typeof fetch,
  url: string,
  body: string,
  signal?: AbortSignal,
): Promise<Response> {
  signal?.throwIfAborted();
  return send(url, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body,
    signal: boundedSignal(signal),
  });
}

/** A definitive OAuth rejection, safe for the host to classify without response text. */
export class OAuthInvalidGrantError extends Error {
  readonly code = "invalid_grant";
  constructor() {
    super("Vibe plan refresh rejected (invalid_grant) — run /login mistral-vibe again");
    this.name = "OAuthInvalidGrantError";
  }
}

/** Trade the refresh token for a fresh id token; the API key is that token. */
export async function refreshPlan(
  credentials: PlanCredentials,
  signal?: AbortSignal,
  doFetch?: typeof fetch,
): Promise<PlanCredentials> {
  // A Vibe API key is long-lived; there is no refresh grant to spend it on.
  signal?.throwIfAborted();
  if (credentials.mode === "api_key") {
    rememberCredentialTenant(credentials.access, undefined);
    return { ...credentials, expires: Number.MAX_SAFE_INTEGER };
  }
  // OMP passes its refresh context ("auth-recovery") in the third-argument
  // slot; anything there that is not a function falls back to global fetch.
  const send: typeof fetch = typeof doFetch === "function" ? doFetch : fetch;
  // Resolve the tenant before the token POST. A refresh token is single-use,
  // and OMP persists the rotated pair only after this function returns; a
  // discovery failure afterwards would lose the only usable refresh token.
  // Standard org/project ids survive host refresh even without a custom tenant,
  // and win over the extension's shadow field: the host can update the selected
  // workspace while the shadow still names the previous one.
  const hostTenant = typeof credentials.orgId === "string" && typeof credentials.projectId === "string"
    ? { organizationId: credentials.orgId, workspaceId: credentials.projectId }
    : undefined;
  const tenant =
    hostTenant ??
    credentials.tenant ??
    readTenant(credentials.access) ??
      (await tenantBeforeRefresh(credentials.access, send, signal));
  // Read convenience metadata before spending the single-use refresh token.
  await refreshQuota(credentials.access, tenant, send, signal);
  const settings = oidcSettings();
  const meta = await oidcEndpoints(settings.issuer, send, signal);
  let response: Response;
  try {
    response = await tokenRequest(
      send,
      meta.tokenEndpoint,
      new URLSearchParams({
        grant_type: "refresh_token",
        client_id: settings.clientId,
        refresh_token: credentials.refresh,
      }).toString(),
      signal,
    );
  } catch {
    // A caller cancel keeps its own identity; anything else after the POST may
    // have spent the single-use grant, so never expose or replay the raw error.
    signal?.throwIfAborted();
    throw new Error(
      "Vibe plan refresh was not completed (the token endpoint did not answer); the rotating refresh token may already have been spent, so it was not replayed. Check connectivity, then run /login mistral-vibe again.",
    );
  }
  let payload: Record<string, unknown> = {};
  let bodyReadable = true;
  try {
    payload = (await readBoundedJson(response)) as Record<string, unknown>;
  } catch {
    bodyReadable = false;
  }
  signal?.throwIfAborted();
  if ((response.ok || response.status === 400 || response.status === 401) && payload?.error === "invalid_grant") {
    throw new OAuthInvalidGrantError();
  }
  if (!response.ok || typeof payload?.id_token !== "string") {
    // A reply that is neither a token nor a definitive rejection may have
    // spent the single-use grant. Say so; never replay it.
    const reason = !response.ok
      ? `HTTP ${response.status}`
      : bodyReadable
        ? "no id_token in the response"
        : "the response body could not be read";
    throw new Error(
      `Vibe plan refresh was not completed (${reason}); the rotating refresh token may already have been spent, so it was not replayed. Check connectivity, then run /login mistral-vibe again.`,
    );
  }
  const expires = millis(
    expiryOf(payload.id_token) ??
      Math.floor(Date.now() / 1_000) + (Number.isFinite(Number(payload.expires_in)) ? Number(payload.expires_in) : 3_600),
  );
  signal?.throwIfAborted();
  writeTenant(tenant, payload.id_token);
  rememberCredentialTenant(payload.id_token, tenant);
  return {
    ...credentials,
    access: payload.id_token,
    refresh: typeof payload.refresh_token === "string" ? payload.refresh_token : credentials.refresh,
    expires,
    tenant,
  };
}

/**
 * Why a budget read did or did not produce a seat meter. `unentitled` is a
 * successful answer with no `vibe_budget` or a non-positive allowance;
 * `unavailable` is a transport, HTTP, body or schema failure and says nothing
 * about the seat.
 */
export interface QuotaRead {
  outcome: "ok" | "unentitled" | "unavailable";
  quota?: PlanQuota;
  detail?: string;
}

const BUDGET_ATTEMPTS = 3;
const BUDGET_RETRY_FLOOR_MS = 250;

/** The header is the server's own pacing; the shared request signal bounds it. */
function budgetRetryMs(headers: Headers, fallback: number): number {
  const raw = headers.get("retry-after")?.trim();
  if (!raw) return fallback;
  const seconds = Number(raw);
  const parsed = Number.isFinite(seconds) ? seconds * 1_000 : Date.parse(raw) - Date.now();
  return Number.isFinite(parsed) ? Math.max(parsed, 0) : fallback;
}

/** A GET is safe to retry; the total wait stays under one request deadline. */
async function readBudget(
  headers: Record<string, string>,
  doFetch: typeof fetch,
  signal?: AbortSignal,
): Promise<{ payload?: unknown; detail: string }> {
  const readSignal = boundedSignal(signal);
  let detail = "no budget response";
  for (let attempt = 0; attempt < BUDGET_ATTEMPTS; attempt += 1) {
    try {
      const response = await doFetch(`${planBaseUrl()}/billing/budget`, {
        headers,
        signal: readSignal,
      });
      if (response.status === 429 || response.status >= 500) {
        detail = `HTTP ${response.status}`;
        if (attempt === BUDGET_ATTEMPTS - 1) break;
        await response.body?.cancel().catch(() => {});
        try {
          await delay(budgetRetryMs(response.headers, BUDGET_RETRY_FLOOR_MS * 2 ** attempt), undefined, {
            signal: readSignal,
          });
        } catch {
          break;
        }
        continue;
      }
      if (!response.ok) return { detail: `HTTP ${response.status}` };
      try {
        // Read the body inside the same deadline as the request.
        return { payload: await readBoundedJson(response) };
      } catch (error) {
        if (signal?.aborted) throw error;
        // The deadline is spent; a later attempt cannot fit inside it.
        if (readSignal.aborted) return { detail: "request timed out" };
        // A complete body that is not JSON, or one past the cap, is not a
        // transient transport loss: retrying it cannot change the answer.
        if (
          error instanceof SyntaxError ||
          (error instanceof Error && error.message.startsWith("Control-plane response exceeds"))
        ) {
          return { detail: "budget response was unreadable" };
        }
        // The socket failed after the headers: the GET is safe to retry, and
        // the interrupted body must not keep the connection alive.
        await response.body?.cancel().catch(() => {});
        detail = "network error";
        if (attempt === BUDGET_ATTEMPTS - 1) break;
        try {
          await delay(BUDGET_RETRY_FLOOR_MS * 2 ** attempt, undefined, { signal: readSignal });
        } catch {
          break;
        }
        continue;
      }
    } catch (error) {
      if (signal?.aborted) throw error;
      // A fetch error can carry a URL or credential-derived text; never pass it on.
      detail = readSignal.aborted ? "request timed out" : "network error";
      if (attempt === BUDGET_ATTEMPTS - 1) break;
      try {
        await delay(BUDGET_RETRY_FLOOR_MS * 2 ** attempt, undefined, { signal: readSignal });
      } catch {
        break;
      }
    }
  }
  return { detail };
}

/** Read the seat meters and keep the difference between absent and unreadable. */
export async function requestQuota(
  idToken: string,
  tenant: PlanTenant | undefined,
  doFetch: typeof fetch = fetch,
  signal?: AbortSignal,
): Promise<QuotaRead> {
  signal?.throwIfAborted();
  const headers: Record<string, string> = {
    authorization: `Bearer ${idToken}`,
    accept: "application/json",
  };
  if (tenant) Object.assign(headers, planHeaders(tenant));
  // The plan name is decoration; start it with the meter read so a slow
  // subscription endpoint does not serialize the sign-in.
  const [budgetRead, planName] = await Promise.all([
    readBudget(headers, doFetch, signal),
    planNameOf(headers, doFetch, signal),
  ]);
  const { payload, detail } = budgetRead;
  signal?.throwIfAborted();
  if (payload === undefined) return { outcome: "unavailable", detail };
  if (payload === null || typeof payload !== "object" || Array.isArray(payload)) {
    return { outcome: "unavailable", detail: "budget response was not an object" };
  }
  const budget = payload as { vibe_budget?: unknown; api_budget?: unknown };
  if (budget.vibe_budget === undefined) return { outcome: "unentitled" };
  const seat = budget.vibe_budget;
  if (seat === null || typeof seat !== "object" || Array.isArray(seat)) {
    return { outcome: "unavailable", detail: "vibe_budget was not an object" };
  }
  const usage = seat as Record<string, unknown>;
  // A present block with missing or malformed fields is a schema failure, not
  // a vendor saying this account has no seat.
  if (typeof usage.usage_percentage !== "number" || !Number.isFinite(usage.usage_percentage)) {
    return { outcome: "unavailable", detail: "vibe_budget usage was unreadable" };
  }
  if (typeof usage.initial_budget !== "number" || !Number.isFinite(usage.initial_budget)) {
    return { outcome: "unavailable", detail: "vibe_budget allowance was unreadable" };
  }
  // Vibe hides a budget with no positive allowance; a percentage alone is
  // not a seat meter. Match that read rather than invent a zero-budget meter.
  const usedPercent = usage.usage_percentage;
  const budgetAmount = usage.initial_budget;
  if (budgetAmount <= 0) return { outcome: "unentitled" };
  const api =
    budget.api_budget !== null &&
    typeof budget.api_budget === "object" &&
    !Array.isArray(budget.api_budget)
      ? budget.api_budget as Record<string, unknown>
      : undefined;
  const quota: PlanQuota = {
    usedPercent,
    budget: budgetAmount,
    currency: typeof usage.currency === "string" ? usage.currency : "USD",
    resetAt: typeof usage.reset_at === "string" ? usage.reset_at : "",
    payg: typeof usage.payg_enabled === "boolean" ? usage.payg_enabled : undefined,
    fetchedAt: Date.now(),
    apiUsedPercent: typeof api?.usage_percentage === "number" ? api.usage_percentage : undefined,
    apiBudget: typeof api?.initial_budget === "number" ? api.initial_budget : undefined,
    planName,
  };
  signal?.throwIfAborted();
  try {
    const path = quotaCache(idToken, tenant);
    replaceCacheFile(path, JSON.stringify(quota));
    pruneCacheSiblings(path);
  } catch {
    // The meters are valid even when the convenience cache is unwritable.
  }
  return { outcome: "ok", quota };
}

/**
 * Read and cache the seat meters. A failed read returns no quota; login rejects
 * it, while refresh treats the reading as a convenience.
 */
export async function refreshQuota(
  idToken: string,
  tenant: PlanTenant | undefined,
  doFetch: typeof fetch = fetch,
  signal?: AbortSignal,
): Promise<PlanQuota | undefined> {
  try {
    return (await requestQuota(idToken, tenant, doFetch, signal)).quota;
  } catch {
    signal?.throwIfAborted();
    return undefined;
  }
}

/**
 * The subscription name beside the meters, e.g. `student`. A failed read leaves
 * the meters intact: the name is decoration, never a gate.
 */
async function planNameOf(
  headers: Record<string, string>,
  doFetch: typeof fetch,
  signal?: AbortSignal,
): Promise<string | undefined> {
  try {
    const response = await doFetch(`${planBaseUrl()}/billing/subscription`, {
      headers,
      signal: boundedSignal(signal),
    });
    if (!response.ok) return undefined;
    const body = (await readBoundedJson(response)) as { plan_name?: unknown };
    return typeof body.plan_name === "string" && body.plan_name.trim() !== ""
      ? body.plan_name.trim()
      : undefined;
  } catch {
    return undefined;
  }
}

/** One model row from GET /models; only the fields the provider uses. */
/** Read only metadata bound to the selected credential and workspace. */
export function readQuota(access?: string, tenant?: PlanTenant): PlanQuota | undefined {
  if (access === undefined) return undefined;
  try {
    const parsed = JSON.parse(readFileSync(quotaCache(access, tenant), "utf8")) as Partial<PlanQuota>;
    return typeof parsed.usedPercent === "number" && typeof parsed.fetchedAt === "number"
      ? { ...(parsed as PlanQuota) }
      : undefined;
  } catch {
    return undefined;
  }
}

/** Token claims and `expires_in` are seconds; OMP's credential wants milliseconds. */
function millis(epochSeconds: number): number {
  return epochSeconds * 1_000;
}

/**
 * The tenant the CLI would pick: its env override, else the first workspace.
 * Vibe pages 100 at a time up to ten pages and fails when a pinned workspace is
 * absent; it never silently bills a different workspace.
 */
async function discoverTenant(idToken: string, doFetch: typeof fetch, signal?: AbortSignal): Promise<PlanTenant> {
  signal?.throwIfAborted();
  const organizationId = process.env.VIBE_CLI_OIDC_ORGANIZATION_ID?.trim() ?? "";
  const workspaceId = process.env.VIBE_CLI_OIDC_WORKSPACE_ID?.trim() ?? "";
  const headers = { authorization: `Bearer ${idToken}`, accept: "application/json" };
  let first: Record<string, unknown> | undefined;
  for (let page = 0; page < 10; page += 1) {
    signal?.throwIfAborted();
    const response = await doFetch(
      `${planBaseUrl()}/users/me/workspaces?limit=100&offset=${page * 100}`,
      { headers, signal: boundedSignal(signal) },
    );
    if (!response.ok) {
      throw new Error(`Vibe workspace discovery failed (HTTP ${response.status})`);
    }
    const payload = (await readBoundedJson(response)) as { workspaces?: Array<Record<string, unknown>> };
    signal?.throwIfAborted();
    const workspaces = Array.isArray(payload.workspaces) ? payload.workspaces : [];
    const usable = (w: Record<string, unknown>) =>
      typeof w.id === "string" && typeof w.organization_id === "string";
    first ??= workspaces.find(usable);
    // A malformed first row must not become the string "undefined" in every header.
    const chosen =
      (workspaceId && workspaces.find((w) => usable(w) && w.id === workspaceId)) ||
      (!workspaceId && organizationId &&
        workspaces.find((w) => usable(w) && w.organization_id === organizationId)) ||
      (!workspaceId && !organizationId && workspaces.find(usable));
    if (chosen) return { organizationId: String(chosen.organization_id), workspaceId: String(chosen.id) };
    if (workspaces.length < 100) break;
  }
  if (workspaceId) throw new Error("Pinned Vibe workspace is not accessible");
  if (organizationId) throw new Error("No accessible Vibe workspace in the pinned organization");
  if (first) return { organizationId: String(first.organization_id), workspaceId: String(first.id) };
  throw new Error("Vibe account has no workspace to bill");
}

/**
 * Recover a missing tenant without spending the refresh token. The old id
 * token is used while it is still valid; if it is not, the refresh fails
 * safely and the account keeps a usable refresh token for one `/login`.
 */
async function tenantBeforeRefresh(access: string, send: typeof fetch, signal?: AbortSignal): Promise<PlanTenant> {
  try {
    return await discoverTenant(access, send, signal);
  } catch (error) {
    signal?.throwIfAborted();
    const detail = error instanceof Error ? error.message : "workspace lookup failed";
    throw new Error(
      `Vibe tenant is not cached (${detail}). Run /login mistral-vibe again; the refresh token was not used.`,
    );
  }
}

/** Request tenants come only from the selected credential, never a last-account memo. */
const credentialTenants = new Map<string, PlanTenant>();
/** A rotation mints a new identity; keep the memo bounded like its files. */
const MAX_TENANT_MEMO = 32;

export function rememberCredentialTenant(access: string, tenant: PlanTenant | undefined): void {
  const identity = cacheFile(undefined, "tenant", access);
  if (typeof tenant?.organizationId !== "string" || typeof tenant.workspaceId !== "string") {
    credentialTenants.delete(identity);
    return;
  }
  credentialTenants.set(identity, { organizationId: tenant.organizationId, workspaceId: tenant.workspaceId });
  if (credentialTenants.size > MAX_TENANT_MEMO) {
    const oldest = credentialTenants.keys().next().value;
    if (oldest !== undefined) credentialTenants.delete(oldest);
  }
}

export function tenantForAccess(access: string): PlanTenant | undefined {
  return credentialTenants.get(cacheFile(undefined, "tenant", access));
}

/** The selected credential's tenant, from this process's binding or its cache. */
export function cachedTenantForAccess(access: string): PlanTenant | undefined {
  return tenantForAccess(access) ?? readTenant(access);
}

function readTenant(access: string): PlanTenant | undefined {
  try {
    const parsed = JSON.parse(readFileSync(tenantCache(access), "utf8")) as Partial<PlanTenant>;
    return typeof parsed.organizationId === "string" && typeof parsed.workspaceId === "string"
      ? { organizationId: parsed.organizationId, workspaceId: parsed.workspaceId }
      : undefined;
  } catch {
    return undefined;
  }
}

function writeTenant(tenant: PlanTenant, access: string): void {
  try {
    const path = tenantCache(access);
    replaceCacheFile(path, JSON.stringify(tenant));
    pruneCacheSiblings(path);
  } catch {
    // Credentials carry the tenant even when the metadata cache is unwritable.
  }
}
