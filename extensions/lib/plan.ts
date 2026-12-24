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
 * `x-affinity` and `metadata` used by the provider.
 * Attribution follows `metadata.call_source`, not the user agent; the dated
 * measurement is in docs/evidence.md R40.
 */

import { createHash, randomUUID } from "node:crypto";
import { readdirSync, readFileSync, renameSync, statSync, unlinkSync } from "node:fs";
import { mkdir, readFile, stat, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { startBrowserOidcLogin } from "./browser-oidc.js";
import { oidcSettings, startDeviceLogin } from "./device-auth.js";
import { boundedSignal, readBoundedJson } from "./http.js";
import { OidcError, assertOidcDestination, planRefresh, refreshVerdict, refreshWithBinding } from "./oidc.mjs";

export const PLAN_PROVIDER_ID = "mistral-vibe";
/**
 * A pasted or console-minted key has no subject, so its row is named by the
 * key's digest. The prefix also tells a usage probe, which OMP hands only a
 * fixed projection of the row, that this credential has no workspace to send.
 */
export const API_KEY_ACCOUNT_PREFIX = "api-key:";
export const PLAN_BASE_URL = "https://api.mistral.ai/v1";
export const STANDARD_BASE = /^https:\/\/api(?:\.eu|\.us)?\.mistral\.ai\/v1\/*$/;

/** The API host; a capture proxy can take it over for debugging. */
export function planBaseUrl(): string {
  return process.env.MISTRAL_VIBE_BASE?.trim() || PLAN_BASE_URL;
}

/** What `/mistral-vibe quota` shows; no secrets, just the seat's meters. */
export interface PlanQuota {
  usedPercent: number;
  budget?: number;
  weekly?: { usedPercent: number; resetsAt?: number };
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
  /** The signed-in account, shown by the host and by the workspace accept step. */
  email?: string;
  /** Workspace display name for OMP's usage account header. */
  orgName?: string;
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
 * The method prompt stays inside OMP's login sheet. Opening an extension dialog
 * here would replace that sheet, so the browser link would disappear before it
 * could be opened.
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

/** The sign-in labels: Vibe 3.2.4's two methods, plus the headless device code. */
export const LOGIN_TEXT = {
  methodTitle: "Choose your sign in method",
  browserOidc: "Sign in with your Mistral account",
  browserOidcDetail: "browser approval with OIDC + PKCE",
  apiKey: "Use an API key",
  recommended: "Recommended",
  apiKeyDetail: "paste a key you already have",
  deviceCode: "Device code",
  deviceCodeDetail: "headless fallback; also `MISTRAL_VIBE_METHOD=device_code`",
  workspaceTitle: "Choose organization & workspace",
  workspaceHint: "Vibe uses the selected workspace for sign-in, models and meters.",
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

/**
 * The configuration root that holds shared profile state.
 *
 * A default or named profile keeps it beside `agent/`. An explicit
 * `PI_CODING_AGENT_DIR` is its own root, so a test or a relocated agent does
 * not read the invoking user's home directory.
 */
export function configRoot(): string {
  const override = process.env.PI_CODING_AGENT_DIR?.trim();
  if (override) {
    const dir = resolve(override.replace(/^~(?=[/\\]|$)/, homedir()));
    return basename(dir) === "agent" ? dirname(dir) : dir;
  }
  return join(homedir(), process.env.PI_CONFIG_DIR || ".omp");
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

// Usage and request auth can each ask once before a row's block lands.
const REFRESH_HANDOFF_MS = 5_000;
const refreshFailures = new Map<string, { until: number; error: Error }>();

/** Identity of the grant a POST would spend; neither token ever reaches a name. */
function grantKey(credentials: PlanCredentials): string {
  return createHash("sha256").update(JSON.stringify([credentials.issuer, credentials.refresh])).digest("hex");
}

/** The grant was never sent: OMP blocks the row and tries it later. */
function refreshDeferred(detail: string): Error {
  return new Error(
    `Vibe plan refresh failed (${detail}); the refresh token was not sent, so OMP retries it later.`,
  );
}

/** The exchange ran but its outcome is unknown: the grant may already be spent. */
function refreshSpent(detail: string): Error {
  return new Error(
    `Vibe plan refresh failed (${detail}); the rotating refresh token may already have been spent. OMP retries this credential after its block, and the issuer's answer then decides it.`,
  );
}

/** Test seam: forget in-process bindings so a read must come from the cache. */
export function forgetCredentialBindings(): void {
  credentialBindings.clear();
}

export function resetRefreshBackoff(): void {
  refreshFailures.clear();
}

/** Rotation mints a new bearer and with it a new cache file; keep a handful. */
const CACHE_SIBLINGS_KEPT = 8;
export const CACHE_FILE_PATTERN = /^(.*)\.[0-9a-f]{64}\.json$/;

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

const CACHE_TEMP_PATTERN = /^(.*)\.\d+\.(?:\d+|[0-9a-f-]{36})\.tmp$/;
const CACHE_TEMP_MAX_AGE = 60 * 60 * 1_000;

export function discardCacheTemp(path: string): void {
  try {
    unlinkSync(path);
  } catch {
    // Already renamed, missing, or locked by another process.
  }
}

export async function stageCacheFile(path: string, content: string): Promise<string> {
  const dir = dirname(path);
  await mkdir(dir, { recursive: true });
  const name = basename(path);
  const family = CACHE_FILE_PATTERN.exec(name)?.[1];
  const cutoff = Date.now() - CACHE_TEMP_MAX_AGE;
  for (const sibling of readdirSync(dir)) {
    const target = CACHE_TEMP_PATTERN.exec(sibling)?.[1];
    if (target !== name && (!family || !target || CACHE_FILE_PATTERN.exec(target)?.[1] !== family)) continue;
    const candidate = join(dir, sibling);
    if ((statSync(candidate, { throwIfNoEntry: false })?.mtimeMs ?? Infinity) < cutoff) discardCacheTemp(candidate);
  }
  const temp = `${path}.${process.pid}.${randomUUID()}.tmp`;
  try {
    await writeFile(temp, content, { mode: 0o600, flag: "wx" });
    return temp;
  } catch (error) {
    discardCacheTemp(temp);
    throw error;
  }
}

/** A Windows reader can briefly prevent replacing the target. Do not hold a lock between tries. */
export async function retryCacheRename<T>(publish: () => T | Promise<T>, signal?: AbortSignal): Promise<T> {
  for (let attempt = 0; ; attempt += 1) {
    signal?.throwIfAborted();
    try {
      return await publish();
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (attempt >= 10 || (code !== "EPERM" && code !== "EACCES" && code !== "EBUSY")) throw error;
      await delay(5, undefined, { signal });
    }
  }
}

export async function replaceCacheFile(path: string, content: string, signal?: AbortSignal): Promise<void> {
  signal?.throwIfAborted();
  const temp = await stageCacheFile(path, content);
  try {
    await retryCacheRename(() => renameSync(temp, path), signal);
  } finally {
    discardCacheTemp(temp);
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

/**
 * The sign-in's own binding, not the endpoint's answer: the base is left out of
 * the name so a capture or a moved base still finds the audience that decides
 * whether a bound bearer may be sent there.
 */
function tenantCache(access: string, row?: BindingIdentity): string {
  const parts = [profileDir(), access];
  if (row?.accountId || row?.orgId) parts.push(row.accountId ?? "", row.orgId ?? "");
  const identity = createHash("sha256").update(JSON.stringify(parts)).digest("hex");
  return `${process.env.MISTRAL_VIBE_TENANT?.trim() || join(profileDir(), "mistral-vibe-tenant")}.${identity}.json`;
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
export type LoginMethod = "browser_oidc" | "api_key" | "device_code";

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
  return loginWithBrowserOidc(callbacks, send, options);
}

/**
 * Vibe 3.2.4 offers two methods and steers users to the account. The headless
 * device code stays reachable through `MISTRAL_VIBE_METHOD`, but it is not a
 * menu row: the previous builds' console-key flow minted a long-lived key and
 * is gone with the API-key wizard it belonged to.
 */
function methodMenu(): string {
  return framed(
    [
      LOGIN_TEXT.methodTitle,
      `1. ${LOGIN_TEXT.browserOidc} (${LOGIN_TEXT.recommended.toLowerCase()}) — ${LOGIN_TEXT.browserOidcDetail}`,
      `2. ${LOGIN_TEXT.apiKey} — ${LOGIN_TEXT.apiKeyDetail}`,
    ],
    "Press Enter for 1, or type 2.",
  );
}

/** Headless hosts pick the method up front; an explicit answer still wins. */
function envMethod(): LoginMethod | undefined {
  const value = process.env.MISTRAL_VIBE_METHOD?.trim().toLowerCase();
  if (value) {
    if (value === "browser_oidc" || value === "api_key" || value === "device_code") return value;
    throw new Error("MISTRAL_VIBE_METHOD must be browser_oidc, api_key or device_code");
  }
  if (process.env.VIBE_CLI_OIDC_FLOW?.trim().toLowerCase() === "device") return "device_code";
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
  throw new Error("Sign-in method is not 1 (Mistral account) or 2 (API key)");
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
    redirect: "error",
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
  "warning: the Vibe budget is not visible (HTTP 403, 404, or an unreadable body); the seat meter is unknown. A 403 usually means the credential lacks the see_org_inference_usage permission. That is not proof this account has no Vibe seat, and it does not claim a key type or seat billing.";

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
  const selected = await chooseLoginWorkspace(callbacks, credentials, doFetch);
  const tenant: PlanTenant = {
    organizationId: selected.organizationId,
    workspaceId: selected.workspaceId,
  };
  await requireCatalogueAccess(credentials.access, tenant, doFetch, callbacks.signal, "browser");
  const read = await requestQuota(credentials.access, tenant, doFetch, callbacks.signal);
  noteMeter(callbacks, read, "browser");
  callbacks.signal?.throwIfAborted();
  await writeTenant(tenant, credentials.access, credentials.audience);
  callbacks.signal?.throwIfAborted();
  return {
    ...credentials,
    tenant,
    orgName: selected.workspaceName ?? selected.organizationId,
  };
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
  await writeTenant(tenant, tokens.idToken, tokens.audience);
  callbacks.signal?.throwIfAborted();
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
  return stored;
}

/**
 * The stored grant can never be used again: the issuer refused it, or the stored
 * credential cannot address a grant at all. OMP reads the `invalid_grant` text as
 * definitive, so it disables that row and asks for a sign-in instead of retrying
 * the same dead grant every five minutes. Nothing else may use this class: a
 * failure that could still succeed with the same grant would otherwise cost the
 * user a sign-in.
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
  transport?: typeof fetch,
): Promise<PlanCredentials> {
  // Some OMP versions pass a refresh context in the transport slot.
  const doFetch = typeof transport === "function" ? transport : fetch;
  // A Vibe API key is long-lived; there is no refresh grant to spend it on.
  signal?.throwIfAborted();
  if (credentials.mode === "api_key") {
    rememberCredentialTenant(credentials.access, undefined);
    return { ...credentials, expires: Number.MAX_SAFE_INTEGER };
  }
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
  // workspace while the shadow still names the previous one.
  const tenant = credentialTenant(credentials) ?? await tenantBeforeRefresh(credentials.access, doFetch, signal);
  const key = grantKey(credentials);
  const prior = refreshFailures.get(key);
  if (prior) {
    refreshFailures.delete(key);
    if (prior.until > Date.now()) throw prior.error;
  }
  return exchangeGrant(credentials, tenant, doFetch, signal, key);
}

async function exchangeGrant(
  credentials: PlanCredentials,
  tenant: PlanTenant,
  send: typeof fetch,
  signal: AbortSignal | undefined,
  grant: string,
): Promise<PlanCredentials> {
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
    });
  } catch (error) {
    if (!(error instanceof OidcError)) throw error;
    // A pre-POST cancellation keeps its host identity.
    if (error.code === "CALLBACK_ABORTED") signal?.throwIfAborted();
    const verdict = refreshVerdict(error);
    // A refusal keeps the issuer's own code when it names one: `invalid_client`
    // and `unauthorized_client` say what a generic code cannot, and both are
    // short tokens rather than free text.
    const refusal = (error as OidcError & { oauthError?: unknown }).oauthError;
    const detail = error.code === "JWT_EXPIRED" || error.code === "JWT_NOT_YET_VALID" || error.code === "JWT_IAT_FUTURE"
      ? `${error.code}; ${error.message}`
      : error.code === "REFRESH_UNKNOWN"
        ? "the token endpoint gave no usable answer"
        : error.code === "REFRESH_SCHEMA"
          ? "the response was missing a usable id_token"
          : error.code === "REFRESH_REJECTED" && typeof refusal === "string" && /^[a-z_]{1,40}$/.test(refusal)
            ? `REFRESH_REJECTED; ${refusal}`
            : error.code;
    const failure = verdict === "dead"
      ? new OAuthInvalidGrantError(error.code === "REFRESH_INVALID_GRANT" ? "the token endpoint rejected the stored grant" : UNBOUND)
      : verdict === "ambiguous" ? refreshSpent(detail) : refreshDeferred(detail);
    if (verdict !== "unspent" || error.code === "REFRESH_REJECTED") {
      if (refreshFailures.size >= 32) refreshFailures.delete(refreshFailures.keys().next().value!);
      refreshFailures.set(grant, { until: Date.now() + REFRESH_HANDOFF_MS, error: failure });
    }
    throw failure;
  }
  await writeTenant(tenant, next.idToken, next.audience);
  // The host persists the rotation only after this hook returns, and its role
  // fields follow the row: a workspace in the credential keeps its own row.
  return {
    ...credentials,
    access: next.idToken,
    refresh: next.refreshToken,
    expires: next.idTokenExpiresAt,
    tenant,
    orgId: tenant.organizationId,
    projectId: tenant.workspaceId,
    subject: next.subject,
    issuer: next.issuer,
    clientId: next.clientId,
    audience: next.audience,
    nonce: next.nonce,
  };
}

/**
 * Why a budget read did or did not produce a seat meter. `unentitled` is a
 * successful answer with no `vibe_budget` or no included allowance;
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
        redirect: "error",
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
  // The subscription supplies the plan name and fallback PAYG setting.
  const [budgetRead, subscription] = await Promise.all([
    readBudget(headers, doFetch, signal),
    readSubscription(headers, doFetch, signal),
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
  function unentitled(): QuotaRead {
    try { unlinkSync(quotaCache(idToken, tenant)); } catch { /* Best-effort cache cleanup. */ }
    return { outcome: "unentitled" };
  }

  const budget = payload as { vibe_budget?: unknown; api_budget?: unknown };
  if (budget.vibe_budget === undefined) return unentitled();
  const seat = budget.vibe_budget;
  if (seat === null || typeof seat !== "object" || Array.isArray(seat)) {
    return { outcome: "unavailable", detail: "vibe_budget was not an object" };
  }
  const usage = seat as Record<string, unknown>;
  if (usage.included === false) return unentitled();
  // A present block with missing or malformed fields is a schema failure, not
  // a vendor saying this account has no seat.
  if (typeof usage.usage_percentage !== "number" || !Number.isFinite(usage.usage_percentage)) {
    return { outcome: "unavailable", detail: "vibe_budget usage was unreadable" };
  }
  const amount = typeof usage.initial_budget === "number" && Number.isFinite(usage.initial_budget)
    ? usage.initial_budget : undefined;
  // Billing is removing initial_budget; included is the authoritative flag.
  if (usage.included == null && amount !== undefined && amount <= 0) return unentitled();
  if (usage.included !== true && (usage.included != null || amount === undefined)) {
    return { outcome: "unavailable", detail: "vibe_budget allowance was unreadable" };
  }
  let weekly: PlanQuota["weekly"];
  if (Array.isArray(usage.windows)) {
    for (const item of usage.windows) {
      if (item?.name !== "week" || !Number.isFinite(item.usage_percentage)) continue;
      const resetsAt = typeof item.resets_at === "string" ? Date.parse(item.resets_at) : NaN;
      weekly = {
        usedPercent: Math.max(0, item.usage_percentage),
        ...(Number.isFinite(resetsAt) ? { resetsAt } : {}),
      };
      break;
    }
  }
  const payg = usage.payg_enabled ?? subscription?.payg;
  const api =
    budget.api_budget !== null &&
      typeof budget.api_budget === "object" &&
      !Array.isArray(budget.api_budget)
      ? budget.api_budget as Record<string, unknown>
      : undefined;
  const quota: PlanQuota = {
    usedPercent: Math.max(0, usage.usage_percentage),
    ...(amount !== undefined && amount > 0 ? { budget: amount } : {}),
    ...(weekly ? { weekly } : {}),
    currency: typeof usage.currency === "string" ? usage.currency : "USD",
    resetAt: typeof usage.reset_at === "string" ? usage.reset_at : "",
    payg: typeof payg === "boolean" ? payg : undefined,
    fetchedAt: Date.now(),
    apiUsedPercent: typeof api?.usage_percentage === "number" ? api.usage_percentage : undefined,
    apiBudget: typeof api?.initial_budget === "number" ? api.initial_budget : undefined,
    planName: subscription?.name,
  };
  signal?.throwIfAborted();
  try {
    const path = quotaCache(idToken, tenant);
    await replaceCacheFile(path, JSON.stringify(quota));
    pruneCacheSiblings(path);
  } catch {
    // The meters are valid even when the convenience cache is unwritable.
  }
  return { outcome: "ok", quota };
}

/**
 * Subscription name and fallback PAYG setting. A failed read leaves the
 * budget intact and cannot imply PAYG is off.
 */
async function readSubscription(
  headers: Record<string, string>,
  doFetch: typeof fetch,
  signal?: AbortSignal,
): Promise<{ name?: string; payg?: boolean } | undefined> {
  try {
    const response = await doFetch(`${planBaseUrl()}/billing/subscription`, {
      headers,
      redirect: "error",
      signal: boundedSignal(signal),
    });
    if (!response.ok) {
      await response.body?.cancel().catch(() => { });
      return undefined;
    }
    const body = (await readBoundedJson(response)) as { plan_name?: unknown; vibe_payg_enabled?: unknown };
    return {
      name: typeof body.plan_name === "string" ? body.plan_name.trim() || undefined : undefined,
      payg: typeof body.vibe_payg_enabled === "boolean" ? body.vibe_payg_enabled : undefined,
    };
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
interface PlanWorkspace extends PlanTenant {
  /** The workspace's display name, when the listing returns one. */
  workspaceName?: string;
}

/** Every workspace the bearer can reach, up to the issuer's own page limit. */
async function listPlanWorkspaces(
  idToken: string,
  doFetch: typeof fetch,
  signal?: AbortSignal,
): Promise<PlanWorkspace[]> {
  const headers = { authorization: `Bearer ${idToken}`, accept: "application/json" };
  const found: PlanWorkspace[] = [];
  for (let page = 0; page < 10; page += 1) {
    signal?.throwIfAborted();
    const response = await doFetch(
      `${planBaseUrl()}/users/me/workspaces?limit=100&offset=${page * 100}`,
      { headers, redirect: "error", signal: boundedSignal(signal) },
    );
    if (!response.ok) {
      throw new Error(`Vibe workspace discovery failed (HTTP ${response.status})`);
    }
    const payload = (await readBoundedJson(response)) as { workspaces?: unknown } | null;
    signal?.throwIfAborted();
    const rows: unknown[] = Array.isArray(payload?.workspaces) ? payload.workspaces : [];
    for (const value of rows) {
      if (!value || typeof value !== "object") continue;
      const row = value as Record<string, unknown>;
      if (typeof row.id !== "string" || !row.id.trim() ||
        typeof row.organization_id !== "string" || !row.organization_id.trim()) continue;
      found.push({
        organizationId: row.organization_id,
        workspaceId: row.id,
        ...(typeof row.name === "string" ? { workspaceName: row.name } : {}),
      });
    }
    if (rows.length < 100) break;
  }
  return found;
}

function pinnedWorkspace(workspaces: PlanWorkspace[]): PlanWorkspace | undefined {
  const organizationId = process.env.VIBE_CLI_OIDC_ORGANIZATION_ID?.trim() ?? "";
  const workspaceId = process.env.VIBE_CLI_OIDC_WORKSPACE_ID?.trim() ?? "";
  if (workspaceId) {
    const match = workspaces.find((w) => w.workspaceId === workspaceId);
    if (!match) throw new Error("Pinned Vibe workspace is not accessible");
    return match;
  }
  if (organizationId) {
    const match = workspaces.find((w) => w.organizationId === organizationId);
    if (!match) throw new Error("No accessible Vibe workspace in the pinned organization");
    return match;
  }
  return undefined;
}

/**
 * The host UI the workspace accept step can use. A provider login receives only
 * prompts, so the session handlers install their UI here; the type stays
 * structural so the extension does not depend on a host package at runtime.
 */
export interface LoginWorkspaceUi {
  searchSelect?: (
    title: string,
    source: {
      noun?: string;
      placeholder?: string;
      minQueryLength?: number;
      search: (query: string) => Promise<{
        items: Array<{ value: PlanWorkspace; label: string; description?: string }>;
      }>;
    },
    options?: { signal?: AbortSignal },
  ) => Promise<PlanWorkspace | undefined>;
  select?: (
    title: string,
    options: string[],
    dialogOptions?: { signal?: AbortSignal },
  ) => Promise<string | undefined>;
}

let loginWorkspaceUi: LoginWorkspaceUi | undefined;

/** Install or clear the session UI used by the sign-in accept step. */
export function setLoginWorkspaceUi(ui: LoginWorkspaceUi | undefined): void {
  loginWorkspaceUi = ui;
}

/**
 * The accept step Vibe's wizard shows after the browser returns: which account
 * was approved, and which organization and workspace to bill. Without it, a
 * link click silently adopts whichever account the browser holds.
 */
async function chooseLoginWorkspace(
  callbacks: PlanLoginCallbacks,
  credentials: PlanCredentials,
  doFetch: typeof fetch,
): Promise<PlanWorkspace> {
  const workspaces = await listPlanWorkspaces(credentials.access, doFetch, callbacks.signal);
  if (workspaces.length === 0) throw new Error("Vibe account has no workspace to bill");
  const pinned = pinnedWorkspace(workspaces);
  if (pinned) return pinned;
  const ui = loginWorkspaceUi;
  const who = credentials.email ?? credentials.subject ?? "this account";
  const labels = workspaces.map((w) => `${w.workspaceName ?? w.workspaceId} · ${w.organizationId}`);
  if (ui?.searchSelect) {
    try {
      const picked = await ui.searchSelect(
        `Signed in as ${who}. ${LOGIN_TEXT.workspaceTitle}`,
        {
          noun: "Vibe workspaces",
          placeholder: "Search workspaces",
          minQueryLength: 0,
          search: async (query) => {
            const needle = query.trim().toLowerCase();
            const items = workspaces
              .map((workspace, index) => ({ workspace, label: labels[index]! }))
              .filter(({ label }) => needle === "" || label.toLowerCase().includes(needle))
              .map(({ workspace, label }) => ({
                value: workspace,
                label,
                description: workspace.workspaceId,
              }));
            return { items };
          },
        },
        { signal: callbacks.signal },
      );
      if (picked) return picked;
      throw new Error("Sign-in cancelled: no Vibe workspace was selected");
    } catch (error) {
      if (!promptRefused(error, callbacks.signal)) throw error;
    }
  } else if (ui?.select && workspaces.length > 1) {
    try {
      const answer = await ui.select(`Signed in as ${who}. ${LOGIN_TEXT.workspaceTitle}`, labels, {
        signal: callbacks.signal,
      });
      if (answer === undefined) throw new Error("Sign-in cancelled: no Vibe workspace was selected");
      const index = labels.indexOf(answer);
      if (index >= 0) return workspaces[index]!;
    } catch (error) {
      if (!promptRefused(error, callbacks.signal)) throw error;
    }
  }
  const ask = callbacks.onPrompt;
  const first = workspaces[0]!;
  if (!ask) return first;
  // One line per row: the workspace name when the listing has one, and the
  // organisation id that scopes it. No extra request just to decorate a label.
  const lines = workspaces.map((w, index) =>
    `${index + 1}. ${w.workspaceName ?? w.workspaceId} · ${w.organizationId}`);
  let answer: string;
  try {
    answer = await ask({
      message: framed(
        [`Signed in as ${who}.`, LOGIN_TEXT.workspaceTitle, ...lines, LOGIN_TEXT.workspaceHint],
        `Press Enter for 1, or type a number (1-${workspaces.length}).`,
      ),
      placeholder: "1",
    });
  } catch (error) {
    if (!promptRefused(error, callbacks.signal)) throw error;
    return first;
  }
  const choice = (answer ?? "").trim();
  if (choice === "") return first;
  const index = Number.parseInt(choice, 10);
  if (!Number.isInteger(index) || index < 1 || index > workspaces.length) {
    throw new Error("Sign-in cancelled: no Vibe workspace was selected");
  }
  return workspaces[index - 1]!;
}

async function discoverTenant(idToken: string, doFetch: typeof fetch, signal?: AbortSignal): Promise<PlanTenant> {
  const workspaces = await listPlanWorkspaces(idToken, doFetch, signal);
  const pinned = pinnedWorkspace(workspaces);
  if (pinned) return { organizationId: pinned.organizationId, workspaceId: pinned.workspaceId };
  const first = workspaces[0];
  if (first) return { organizationId: first.organizationId, workspaceId: first.workspaceId };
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

export function credentialTenant(credentials: PlanCredentials): PlanTenant | undefined {
  if (credentials.mode === "api_key") return undefined;
  return typeof credentials.orgId === "string" && typeof credentials.projectId === "string"
    ? { organizationId: credentials.orgId, workspaceId: credentials.projectId }
    : credentials.tenant ?? readTenantBinding(credentials.access, credentialIdentity(credentials))?.tenant
    ?? readTenantBinding(credentials.access)?.tenant;
}

type BindingIdentity = { accountId?: string; orgId?: string };
type StoredTenantBinding = { tenant: PlanTenant; audience?: string };
const credentialBindings = new Map<string, { tenant?: PlanTenant; audience?: string }>();

function bindingKey(path: string, identity: BindingIdentity | undefined): string {
  if (identity?.accountId) return JSON.stringify([path, identity.accountId]);
  return identity?.orgId
    ? JSON.stringify([path, identity.accountId, identity.orgId])
    : path;
}

function rememberBinding(key: string, binding: { tenant?: PlanTenant; audience?: string }): void {
  credentialBindings.delete(key);
  credentialBindings.set(key, binding);
  if (credentialBindings.size > 64) credentialBindings.delete(credentialBindings.keys().next().value!);
}

export function rememberCredentialTenant(access: string, tenant: PlanTenant | undefined, audience?: string): void {
  rememberBinding(tenantCache(access), { tenant, audience });
}

function credentialIdentity(credential: PlanCredentials): BindingIdentity {
  return {
    accountId: typeof credential.accountId === "string" ? credential.accountId : undefined,
    orgId: typeof credential.orgId === "string" ? credential.orgId : undefined,
  };
}

export function rememberPlanCredential(credential: PlanCredentials): void {
  const path = tenantCache(credential.access);
  const binding = { tenant: credentialTenant(credential), audience: credential.audience };
  rememberBinding(path, binding);
  const key = bindingKey(path, credentialIdentity(credential));
  if (key !== path) rememberBinding(key, binding);
}

export async function persistPlanAudience(credential: PlanCredentials, signal: AbortSignal): Promise<void> {
  const { access, audience } = credential;
  if (signal.aborted || credential.mode === "api_key" || !audience) return;
  const tenant = credentialTenant(credential);
  if (!tenant) return;
  // One canonical name per bearer. A row-identity suffix would make this write
  // invisible to discovery, which resolves the tenant without a row.
  const path = tenantCache(access);
  const info = await stat(path).catch(() => undefined);
  if (info) {
    if (!info.isFile() || info.size > 4_096) return;
    const text = await readFile(path, { encoding: "utf8", signal }).catch(() => undefined);
    const existing = text ? parseTenantBinding(text) : undefined;
    if (existing?.audience === audience &&
      existing.tenant.organizationId === tenant.organizationId && existing.tenant.workspaceId === tenant.workspaceId) return;
  }
  try {
    await replaceCacheFile(path, JSON.stringify({ ...tenant, audience }), signal);
    pruneCacheSiblings(path);
  } catch {
    // OMP still has the authoritative binding if this cache cannot be written.
  }
}

export function tenantForAccess(access: string, identity?: BindingIdentity): PlanTenant | undefined {
  return credentialBindings.get(bindingKey(tenantCache(access), identity))?.tenant;
}

/** The selected credential's tenant, from this process's binding or its cache. */
export function cachedTenantForAccess(access: string, identity?: BindingIdentity): PlanTenant | undefined {
  const path = tenantCache(access);
  const key = bindingKey(path, identity);
  const binding = credentialBindings.get(key);
  return binding ? binding.tenant : readTenantBinding(access, identity)?.tenant;
}

/**
 * The audience the stored bearer was minted for, when a login or refresh
 * recorded it. A reader that must not send a bound token to another origin
 * cannot recover it from the credential projection OMP hands a usage probe.
 */
export function cachedAudienceForAccess(access: string, identity?: BindingIdentity, tenant?: PlanTenant): string | undefined {
  const path = tenantCache(access);
  const remembered = credentialBindings.get(bindingKey(path, identity))?.audience;
  if (remembered) return remembered;
  const exact = readTenantBinding(access, identity);
  if (exact?.audience && (!tenant ||
    (exact.tenant.organizationId === tenant.organizationId && exact.tenant.workspaceId === tenant.workspaceId))) {
    return exact.audience;
  }
  if ((!identity?.accountId && !identity?.orgId) || !tenant) return undefined;
  const legacy = readTenantBinding(access);
  return legacy?.tenant.organizationId === tenant.organizationId && legacy.tenant.workspaceId === tenant.workspaceId
    ? legacy.audience
    : undefined;
}

function readTenantBinding(access: string, identity?: BindingIdentity): StoredTenantBinding | undefined {
  const exact = tenantCache(access, identity);
  const plain = tenantCache(access);
  for (const path of exact === plain ? [plain] : [exact, plain]) {
    try {
      return parseTenantBinding(readFileSync(path, "utf8"));
    } catch {
      // Older builds named this file after the row; try the canonical name.
    }
  }
  return undefined;
}

function parseTenantBinding(text: string): StoredTenantBinding | undefined {
  try {
    const parsed = JSON.parse(text) as (Partial<PlanTenant> & { audience?: unknown }) | null;
    if (typeof parsed?.organizationId !== "string" || typeof parsed.workspaceId !== "string") return undefined;
    return {
      tenant: { organizationId: parsed.organizationId, workspaceId: parsed.workspaceId },
      ...(typeof parsed.audience === "string" && parsed.audience !== "" ? { audience: parsed.audience } : {}),
    };
  } catch {
    return undefined;
  }
}

async function writeTenant(tenant: PlanTenant, access: string, audience?: string): Promise<void> {
  rememberCredentialTenant(access, tenant, audience);
  try {
    const path = tenantCache(access);
    const binding = typeof audience === "string" && audience !== "" ? { ...tenant, audience } : tenant;
    await replaceCacheFile(path, JSON.stringify(binding));
    pruneCacheSiblings(path);
  } catch {
    // Credentials carry the tenant even when the metadata cache is unwritable.
  }
}
