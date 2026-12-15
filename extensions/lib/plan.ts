/**
 * The Vibe seat as a plain OpenAI-compatible provider.
 *
 * The default sign-in is browser OIDC with PKCE: the id token is the API bearer
 * and the refresh grant is bound to the stored issuer/client/audience/nonce.
 * The legacy console browser flow mints a long-lived API key, the device grant
 * remains an explicit headless option, and a pasted API key is the second menu
 * row. `api.mistral.ai` accepts Vibe's id token once the request names the
 * account's organization and workspace (`x-external-*`). Every credential bills
 * the seat only when the request is also shaped like the Vibe client — the
 * `user-agent`, `x-affinity`, and `metadata` that `provider.ts` adds.
 */

import { createHash } from "node:crypto";
import { accessSync, constants as fsConstants, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { startBrowserOidcLogin } from "./browser-oidc.js";
import { browserSignIn, resolveConsoleOrigin } from "./browser-signin.js";
import { oidcSettings, startDeviceLogin } from "./device-auth.js";
import { boundedSignal, readBoundedJson } from "./http.js";
import { OidcError, assertOidcDestination, planRefresh, refreshWithBinding } from "./oidc.mjs";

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
  /** The exact issuer the grant was issued by; refresh never uses ambient env. */
  issuer?: string;
  /** The public client the grant belongs to. */
  clientId?: string;
  /** The API audience requested at login. */
  audience?: string;
  /** Login nonce; a refreshed ID token may omit it but must repeat it when present. */
  nonce?: string;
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
  browserOidc: "Sign in with browser",
  browserOidcDetail: "Mistral account approval (OIDC + PKCE)",
  browser: "Launch browser (legacy console key)",
  browserDetail: "official console sign-in; mints a long-lived API key",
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
export function profileDir(): string {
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

/**
 * A POST that may spend a rotating grant is fenced before it is sent: one file
 * per grant, named by a digest of the grant and its binding, never the token.
 * The file sits in the profile it protects, so the name leaves out the profile
 * path and the workspace: however the tenant resolves, one grant has one fence.
 */
const FENCE_PREFIX = "mistral-vibe-refresh-quarantine";
const DIGEST = /^[0-9a-f]{64}$/;

interface Fence {
  version: 2;
  reason: string;
  /** The sign-in this grant belongs to, so a fresh sign-in can retire it. */
  account: string;
  /** Digest of the grant a successful rotation returned. */
  next?: string;
}

function digest(parts: unknown[]): string {
  return createHash("sha256").update(JSON.stringify(parts)).digest("hex");
}

type GrantBinding = { issuer?: unknown; clientId?: unknown; audience?: unknown; subject?: unknown };

function grantDigest(credentials: GrantBinding, refresh: string): string {
  return digest([credentials.issuer, credentials.clientId, credentials.audience, credentials.subject, refresh]);
}

function accountDigest(credentials: PlanCredentials, tenant: PlanTenant | undefined): string {
  return digest([
    credentials.issuer,
    credentials.clientId,
    credentials.audience,
    credentials.subject,
    tenant?.organizationId ?? null,
    tenant?.workspaceId ?? null,
  ]);
}

function fencePath(grant: string): string {
  return join(profileDir(), `${FENCE_PREFIX}.${grant}.json`);
}

/** Earlier builds kept one file per account and workspace, holding the attempted grant's digest. */
function legacyFence(credentials: PlanCredentials, tenant: PlanTenant | undefined): { path: string; grant: string } {
  const account = digest([
    profileDir(),
    credentials.issuer,
    credentials.clientId,
    credentials.audience,
    credentials.subject,
    tenant?.organizationId ?? null,
    tenant?.workspaceId ?? null,
  ]);
  return {
    path: join(profileDir(), `${FENCE_PREFIX}.${account}.json`),
    grant: digest([account, credentials.refresh]),
  };
}

function isFence(value: unknown): value is Fence {
  const fence = value as Partial<Fence> | null;
  return (
    fence?.version === 2 &&
    typeof fence.reason === "string" &&
    typeof fence.account === "string" &&
    DIGEST.test(fence.account) &&
    (fence.next === undefined || (typeof fence.next === "string" && DIGEST.test(fence.next)))
  );
}

function refreshStateUnreadable(): Error {
  return new Error(
    "Vibe plan refresh state is unreadable; no token was sent. Make the profile readable and writable, then run /login mistral-vibe again.",
  );
}

/** A fence file's JSON, or undefined when it does not exist. */
function readFence(path: string): unknown {
  let raw: string;
  try {
    raw = readFileSync(path, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw refreshStateUnreadable();
  }
  try {
    return JSON.parse(raw);
  } catch {
    throw refreshStateUnreadable();
  }
}

function refreshFenced(credentials: PlanCredentials, tenant: PlanTenant | undefined): boolean {
  const current = readFence(fencePath(grantDigest(credentials, credentials.refresh)));
  if (current !== undefined) {
    if (!isFence(current)) throw refreshStateUnreadable();
    return true;
  }
  const legacy = legacyFence(credentials, tenant);
  const old = readFence(legacy.path) as { version?: unknown; grant?: unknown; reason?: unknown } | undefined;
  if (old === undefined) return false;
  if (old?.version !== 1 || typeof old.reason !== "string") throw refreshStateUnreadable();
  // Pre-release builds wrote no digest; such a record cannot clear this grant.
  if (!("grant" in old)) return true;
  if (typeof old.grant !== "string" || !DIGEST.test(old.grant)) throw refreshStateUnreadable();
  return old.grant === legacy.grant;
}

/** Fences matching `retire`, removed best effort: a leftover only keeps a dead grant fenced. */
function retireFences(retire: (fence: Fence) => boolean): void {
  const dir = profileDir();
  let names: string[];
  try {
    names = readdirSync(dir);
  } catch {
    return;
  }
  for (const name of names) {
    if (!name.startsWith(`${FENCE_PREFIX}.`) || !CACHE_FILE_PATTERN.test(name)) continue;
    try {
      const fence = JSON.parse(readFileSync(join(dir, name), "utf8"));
      if (isFence(fence) && retire(fence)) unlinkSync(join(dir, name));
    } catch {
      // Unreadable or already gone: leave it to the sibling cap.
    }
  }
}

/** Refuse to spend the grant unless a write-ahead attempt can be persisted. */
function assertRefreshQuarantineWritable(): void {
  try {
    // Check the nearest existing ancestor without creating the profile: a
    // cancelled refresh must leave no filesystem side effect.
    let probe = profileDir();
    while (!existsSync(probe)) {
      const parent = dirname(probe);
      if (parent === probe) break;
      probe = parent;
    }
    accessSync(probe, fsConstants.W_OK);
  } catch {
    throw new Error(
      "Vibe plan refresh needs a writable profile to record the attempt before it is sent; the refresh token was not used. Make the profile writable, then run /login mistral-vibe again.",
    );
  }
}

/**
 * The pre-POST write must succeed; otherwise the grant is never sent.
 * shortcut: the newest 8 fences are kept, so 8 later unconfirmed grants evict an
 * older fence; that grant may then be sent once more, and a spent one is
 * refused by the issuer, which OMP turns into a disabled credential anyway.
 */
function writeFence(
  credentials: PlanCredentials,
  tenant: PlanTenant | undefined,
  reason: string,
  next?: string,
): void {
  const path = fencePath(grantDigest(credentials, credentials.refresh));
  const fence: Fence = { version: 2, reason, account: accountDigest(credentials, tenant), ...(next ? { next } : {}) };
  replaceCacheFile(path, JSON.stringify(fence));
  pruneCacheSiblings(path);
}

/** After a POST, keep the existing pending fence even if this update fails. */
function updateFence(
  credentials: PlanCredentials,
  tenant: PlanTenant | undefined,
  reason: string,
  next?: string,
): void {
  try {
    writeFence(credentials, tenant, reason, next);
  } catch {
    // The pre-POST fence already blocks replay; a read-only update cannot
    // improve it, and the original outcome remains the useful diagnostic.
  }
}

/** The grant was not spent, or came back unchanged: nothing left to guard. */
function dropFence(credentials: PlanCredentials): void {
  try {
    unlinkSync(fencePath(grantDigest(credentials, credentials.refresh)));
  } catch {
    // Already absent; an unremovable fence fails the next refresh closed.
  }
}

/** A fresh sign-in replaced this account's grant; its old fences guard nothing. */
function clearAccountFences(credentials: PlanCredentials, tenant: PlanTenant | undefined): void {
  const account = accountDigest(credentials, tenant);
  retireFences((fence) => fence.account === account);
  try {
    unlinkSync(legacyFence(credentials, tenant).path);
  } catch {
    // Absent, or unremovable: an unreadable profile fails the next refresh closed.
  }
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
export type LoginMethod = "browser_oidc" | "browser" | "api_key" | "device_code";

export interface PlanLoginOptions {
  /** Test seam: a loopback redirect other than the registered Vibe one. */
  oidcRedirect?: string;
}

export async function loginPlan(
  callbacks: PlanLoginCallbacks = {},
  method?: LoginMethod,
  doFetch?: typeof fetch,
  options: PlanLoginOptions = {},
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
  if (chosen === "browser") return loginWithBrowser(callbacks, send);
  return loginWithBrowserOidc(callbacks, send, options);
}

/** Vibe's own order: browser, then a pasted key, then the unsupported fallback. */
function methodMenu(): string {
  return framed(
    [
      LOGIN_TEXT.methodTitle,
      `1. ${LOGIN_TEXT.browserOidc} (${LOGIN_TEXT.recommended.toLowerCase()}) — ${LOGIN_TEXT.browserOidcDetail}`,
      `2. ${LOGIN_TEXT.apiKey} — ${LOGIN_TEXT.apiKeyDetail}`,
      `3. ${LOGIN_TEXT.deviceCode} — ${LOGIN_TEXT.deviceCodeDetail}`,
      `4. ${LOGIN_TEXT.browser} — ${LOGIN_TEXT.browserDetail}`,
    ],
    "Press Enter for 1, or type 2, 3 or 4.",
  );
}

/** Headless hosts pick the method up front; an explicit answer still wins. */
function envMethod(): LoginMethod | undefined {
  const value = process.env.MISTRAL_VIBE_METHOD?.trim().toLowerCase();
  if (value) {
    if (value === "browser_oidc" || value === "api_key" || value === "device_code") return value;
    // `browser` keeps the legacy console-key behavior it had before OIDC.
    if (value === "browser") return "browser";
    throw new Error("MISTRAL_VIBE_METHOD must be browser_oidc, api_key, device_code, or browser");
  }
  if (process.env.VIBE_CLI_OIDC_FLOW?.trim().toLowerCase() === "device") return "device_code";
  const enabled = process.env.VIBE_CLI_OIDC_ENABLED?.trim().toLowerCase();
  if (enabled && ["0", "false", "no", "off"].includes(enabled)) return "browser";
  return undefined;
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
  if (!ask) return "browser_oidc";
  let answer: string;
  try {
    answer = await ask({ message: methodMenu(), placeholder: "1" });
  } catch (error) {
    if (!promptRefused(error, callbacks.signal)) throw error;
    return "browser_oidc";
  }
  const choice = (answer ?? "").trim().toLowerCase();
  if (choice === "" || choice === "1" || ["browser_oidc", "browser oidc", "oidc"].includes(choice)) {
    return "browser_oidc";
  }
  if (["2", "api", "api_key", "api key", "key"].includes(choice)) return "api_key";
  if (["3", "device", "device_code", "device code"].includes(choice)) return "device_code";
  if (["4", "browser", "legacy", "console", "console_key", "console key"].includes(choice)) {
    return "browser";
  }
  throw new Error("Sign-in method is not 1 (browser OIDC), 2 (API key), 3 (device code) or 4 (legacy console)");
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
 * The authenticated model catalogue is the server-side proof for a credential.
 * A non-200 here is a real rejection; the budget is only a convenience meter.
 */
async function requireCatalogueAccess(
  access: string,
  tenant: PlanTenant | undefined,
  doFetch: typeof fetch,
  signal: AbortSignal | undefined,
  noun: string,
): Promise<void> {
  signal?.throwIfAborted();
  const headers: Record<string, string> = {
    authorization: `Bearer ${access}`,
    accept: "application/json",
  };
  if (tenant) Object.assign(headers, planHeaders(tenant));
  const response = await doFetch(`${planBaseUrl()}/models`, {
    headers,
    signal: boundedSignal(signal),
  });
  await response.body?.cancel().catch(() => { });
  if (!response.ok) {
    throw new Error(
      `Vibe plan ${noun} sign-in was rejected by the authenticated model catalogue (HTTP ${response.status}). The credential was not stored.`,
    );
  }
}

const METER_UNKNOWN_WARNING =
  "warning: the Vibe budget is not visible (HTTP 403, 404, or an unreadable body); the seat meter is unknown. That is not proof this account has no Vibe seat, and it does not claim a key type or seat billing.";

/** A 401 is an auth failure; a hidden budget is only an unknown meter. */
function noteMeter(callbacks: PlanLoginCallbacks, read: QuotaRead, noun: string): void {
  if (read.rejected) {
    throw new Error(
      `Vibe plan ${noun} sign-in was rejected while reading the budget (HTTP 401). The credential was not stored.`,
    );
  }
  if (read.quota?.payg) {
    callbacks.onProgress?.("warning: pay-as-you-go is enabled; prepaid credits can be charged on whichever allowance the vendor bills, and the Vibe seat meter is not a spending cap");
    return;
  }
  if (!read.quota) callbacks.onProgress?.(METER_UNKNOWN_WARNING);
}

/** Browser OIDC: validated grant, authenticated tenant and catalogue. */
async function loginWithBrowserOidc(
  callbacks: PlanLoginCallbacks,
  doFetch: typeof fetch,
  options: PlanLoginOptions,
): Promise<PlanCredentials> {
  const settings = oidcSettings();
  assertOidcDestination(planBaseUrl(), settings.audience);
  const credentials = await startBrowserOidcLogin(callbacks, settings, doFetch, {
    redirectUri: options.oidcRedirect,
  });
  const tenant = await discoverTenant(credentials.access, doFetch, callbacks.signal);
  await requireCatalogueAccess(credentials.access, tenant, doFetch, callbacks.signal, "browser");
  const read = await requestQuota(credentials.access, tenant, doFetch, callbacks.signal);
  noteMeter(callbacks, read, "browser");
  callbacks.signal?.throwIfAborted();
  writeTenant(tenant, credentials.access);
  rememberCredentialTenant(credentials.access, tenant);
  const stored = { ...credentials, tenant };
  clearAccountFences(stored, stored.tenant);
  return stored;
}

/** The legacy console flow: browser approval, then a long-lived Vibe key. */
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
  await requireCatalogueAccess(key, undefined, doFetch, callbacks.signal, "browser");
  const read = await requestQuota(key, undefined, doFetch, callbacks.signal);
  noteMeter(callbacks, read, "browser");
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
  // The catalogue authenticates the key; the budget block only reports a meter.
  await requireCatalogueAccess(key, undefined, doFetch, callbacks.signal, "key");
  const read = await requestQuota(key, undefined, doFetch, callbacks.signal);
  noteMeter(callbacks, read, "key");
  // A key works without tenant headers; drop any tenant from a prior account.
  callbacks.signal?.throwIfAborted();
  rememberCredentialTenant(key, undefined);
  return apiKeyCredentials(key);
}

async function loginWithDeviceCode(
  callbacks: PlanLoginCallbacks,
  doFetch: typeof fetch,
): Promise<PlanCredentials> {
  const settings = oidcSettings();
  assertOidcDestination(planBaseUrl(), settings.audience);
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
  await requireCatalogueAccess(tokens.idToken, tenant, doFetch, callbacks.signal, "device");
  const read = await requestQuota(tokens.idToken, tenant, doFetch, callbacks.signal);
  noteMeter(callbacks, read, "device");
  callbacks.signal?.throwIfAborted();
  writeTenant(tenant, tokens.idToken);
  rememberCredentialTenant(tokens.idToken, tenant);
  const stored = {
    access: tokens.idToken,
    refresh: tokens.refreshToken,
    expires: millis(tokens.expiresAt),
    tenant,
    subject: tokens.subject,
    issuer: tokens.issuer,
    clientId: tokens.clientId,
    audience: tokens.audience,
  };
  clearAccountFences(stored, stored.tenant);
  return stored;
}

/**
 * The stored grant can never be used again: the issuer rejected it, or an
 * earlier POST may have spent it. OMP classifies the `invalid_grant` text as
 * definitive, so it disables the row and asks for a sign-in instead of
 * retrying the same dead grant every five minutes.
 */
export class OAuthInvalidGrantError extends Error {
  readonly code = "invalid_grant";
  constructor(reason?: string) {
    super(
      reason
        ? `Vibe plan refresh token cannot be used (invalid_grant: ${reason}) — run /login mistral-vibe again`
        : "Vibe plan refresh rejected (invalid_grant) — run /login mistral-vibe again",
    );
    this.name = "OAuthInvalidGrantError";
  }
}

const UNBOUND = "this stored credential has no issuer/client binding or subject; the refresh token was not used";

/** Refuse an existing OIDC credential when the API base left its audience origin. */
export function assertPlanCredentialDestination(credentials: PlanCredentials): void {
  if (credentials.mode === "api_key") return;
  if (
    typeof credentials.issuer !== "string" ||
    typeof credentials.clientId !== "string" ||
    typeof credentials.audience !== "string"
  ) {
    throw refreshNeedsLogin();
  }
  assertOidcDestination(planBaseUrl(), credentials.audience);
}

function refreshNeedsLogin(): Error {
  return new Error(
    "Vibe plan refresh needs a fresh /login mistral-vibe: this stored credential has no issuer/client binding or subject. The refresh token was not used.",
  );
}

/** Trade the stored grant for a fresh, validated id token; the API key is that token. */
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
  const plan = planRefresh(credentials);
  if (
    plan.mode !== "refresh" ||
    typeof credentials.subject !== "string" ||
    credentials.subject === "" ||
    typeof credentials.refresh !== "string" ||
    credentials.refresh === ""
  ) {
    throw new OAuthInvalidGrantError(UNBOUND);
  }
  assertOidcDestination(planBaseUrl(), credentials.audience);
  // Resolve the tenant before the token POST. A refresh token is single-use,
  // and OMP persists the rotated pair only after this function returns; a
  // discovery failure afterwards would lose the only usable refresh token.
  // Standard org/project ids survive host refresh even without a custom tenant,
  // and win over the extension's shadow field: the host can update the selected
  // workspace while the shadow still names the previous one. This normalized
  // workspace only names the sign-in in the fence; the fence itself is per grant.
  const hostTenant = typeof credentials.orgId === "string" && typeof credentials.projectId === "string"
    ? { organizationId: credentials.orgId, workspaceId: credentials.projectId }
    : undefined;
  const tenant =
    hostTenant ??
    credentials.tenant ??
    readTenant(credentials.access) ??
    (await tenantBeforeRefresh(credentials.access, send, signal));
  if (refreshFenced(credentials, tenant)) {
    throw new OAuthInvalidGrantError("an earlier refresh may have spent it and was not confirmed, so it is not sent again");
  }
  assertRefreshQuarantineWritable();
  // Read convenience metadata before spending the single-use refresh token.
  await refreshQuota(credentials.access, tenant, send, signal);
  let next;
  try {
    next = await refreshWithBinding({
      stored: {
        issuer: credentials.issuer,
        clientId: credentials.clientId,
        audience: credentials.audience,
        subject: credentials.subject,
        nonce: credentials.nonce,
        refreshToken: credentials.refresh,
      },
      fetch: send,
      signal,
      beforePost: () => {
        try {
          writeFence(credentials, tenant, "refresh_pending");
        } catch {
          throw new OidcError("REFRESH_STORAGE", "exchange");
        }
      },
    });
  } catch (error) {
    if (error instanceof OidcError) {
      // Any failure the shared module marked after POST may have spent the old
      // rotating grant even though no rotation was returned.
      const spent = (error as OidcError & { afterPost?: boolean }).afterPost === true;
      if (spent) updateFence(credentials, tenant, error.code);
      // A pre-POST cancellation keeps its host identity; after the POST starts
      // the accepted outcome is the bounded rotation result, not the cancel.
      if (error.code === "CALLBACK_ABORTED") signal?.throwIfAborted();
      if (error.code === "REFRESH_INVALID_GRANT") throw new OAuthInvalidGrantError();
      if (!spent && (error.code === "MIGRATION_RELOGIN" || error.code === "JWT_SUBJECT")) {
        throw new OAuthInvalidGrantError(UNBOUND);
      }
      if (error.code === "REFRESH_STORAGE") {
        throw new Error("Vibe plan refresh could not record the attempt safely; no token was sent. Make the profile writable, then run /login mistral-vibe again.");
      }
      const detail = error.code === "JWT_EXPIRED" || error.code === "JWT_NOT_YET_VALID" || error.code === "JWT_IAT_FUTURE"
        ? `${error.code}; ${error.message}`
        : error.code === "REFRESH_UNKNOWN"
          ? "the token endpoint gave no usable answer"
          : error.code === "REFRESH_SCHEMA"
            ? "the response was missing a usable id_token"
            : error.code;
      // The grant may be spent; replaying it could trip reuse detection.
      if (spent) throw new OAuthInvalidGrantError(`${detail}; the token may already be spent, so it is not sent again`);
      dropFence(credentials);
      throw new Error(`Vibe plan refresh failed (${detail}); the refresh token was not consumed, so OMP retries it later.`);
    }
    throw error;
  }
  writeTenant(tenant, next.idToken);
  rememberCredentialTenant(next.idToken, tenant);
  // The host persists a rotated result only after this hook returns: a rotated
  // grant keeps its fence, pointing at its successor, until that one refreshes.
  if (next.refreshToken === credentials.refresh) {
    dropFence(credentials);
  } else {
    updateFence(credentials, tenant, "rotated", grantDigest(next, next.refreshToken));
  }
  const used = grantDigest(credentials, credentials.refresh);
  retireFences((fence) => fence.next === used);
  return {
    ...credentials,
    access: next.idToken,
    refresh: next.refreshToken,
    expires: next.idTokenExpiresAt,
    tenant,
    subject: next.subject,
    issuer: next.issuer,
    clientId: next.clientId,
    audience: next.audience,
    nonce: next.nonce,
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
  /** The budget endpoint itself rejected the credential (HTTP 401). */
  rejected?: true;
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
): Promise<{ payload?: unknown; detail: string; rejected?: true }> {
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
        await response.body?.cancel().catch(() => { });
        try {
          await delay(budgetRetryMs(response.headers, BUDGET_RETRY_FLOOR_MS * 2 ** attempt), undefined, {
            signal: readSignal,
          });
        } catch {
          break;
        }
        continue;
      }
      if (!response.ok) {
        return response.status === 401
          ? { detail: "HTTP 401", rejected: true }
          : { detail: `HTTP ${response.status}` };
      }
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
        await response.body?.cancel().catch(() => { });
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
  if (payload === undefined) {
    return budgetRead.rejected
      ? { outcome: "unavailable", detail, rejected: true }
      : { outcome: "unavailable", detail };
  }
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
