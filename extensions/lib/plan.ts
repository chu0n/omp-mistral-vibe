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

import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { browserSignIn, resolveConsoleOrigin } from "./browser-signin.js";
import { expiryOf, oidcEndpoints, oidcSettings, startDeviceLogin } from "./device-auth.js";
import { boundedSignal } from "./http.js";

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
  payg: boolean;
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
      "Personal seat, not an API plan: another harness can look like unexpected traffic.",
      "The account can be limited, suspended, or closed.",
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

/** A cache path, or the default under `~/.omp`. */
function cacheFile(env: string | undefined, name: string): string {
  return env?.trim() || join(homedir(), ".omp", name);
}

/** Registrations read the last discovered tenant so headers exist before login. */
function tenantCache(): string {
  return cacheFile(process.env.MISTRAL_VIBE_TENANT, "mistral-vibe-tenant.json");
}

function quotaCache(): string {
  return cacheFile(process.env.MISTRAL_VIBE_QUOTA, "mistral-vibe-quota.json");
}

/** Names the account the request acts for; the API rejects the id token without them. */
export function planHeaders(tenant: PlanTenant | undefined = readTenant()) {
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

/** The typed gate: every sign-in method passes it before any browser or network action. */
async function askGate(callbacks: PlanLoginCallbacks, message: string): Promise<string> {
  if (typeof callbacks.onPrompt !== "function") {
    throw new Error(
      "Mistral Vibe sign-in needs an interactive host to confirm the account risk",
    );
  }
  const answer = await callbacks.onPrompt({
    message,
    placeholder: RISK_ACCEPT,
    riskAcknowledgement: true,
  });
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

/** The console flow: browser approval, then exchange for a long-lived Vibe key. */
async function loginWithBrowser(
  callbacks: PlanLoginCallbacks,
  doFetch: typeof fetch,
): Promise<string> {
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
  const quota = await refreshQuota(key, undefined, doFetch);
  if (!quota) {
    throw new Error(
      "This browser sign-in returned no confirmed Vibe budget. Refusing to store it because it may bill API credits instead of the Vibe seat.",
    );
  }
  if (quota.payg) {
    callbacks.onProgress?.("warning: pay-as-you-go is enabled, so usage above the Vibe allowance is billed");
  }
  clearTenant();
  return key;
}

/** No link is opened and no request is sent until the account holder types yes. */
async function acceptRisk(callbacks: PlanLoginCallbacks): Promise<void> {
  const answer = await askGate(callbacks, riskPrompt());
  if (answer !== RISK_ACCEPT) {
    throw new Error(RISK_CANCEL);
  }
}

async function loginWithApiKey(
  callbacks: PlanLoginCallbacks,
  doFetch: typeof fetch,
): Promise<string> {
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
  const key = answer.trim();
  const response = await doFetch(`${planBaseUrl()}/models`, {
    headers: { authorization: `Bearer ${key}`, accept: "application/json" },
    signal: boundedSignal(callbacks.signal),
  });
  if (!response.ok) {
    throw new Error(`Vibe API key rejected (HTTP ${response.status})`);
  }
  await response.body?.cancel();
  // A normal Studio key authenticates too, but it bills the API allowance.
  // Require the Vibe budget block before storing it, and keep any existing
  // tenant if the key is rejected.
  const quota = await refreshQuota(key, undefined, doFetch);
  if (!quota) {
    throw new Error(
      "This key has no confirmed Vibe budget. Refusing to store it because it may bill API credits instead of the Vibe seat.",
    );
  }
  if (quota.payg) {
    callbacks.onProgress?.("warning: pay-as-you-go is enabled, so usage above the Vibe allowance is billed");
  }
  // A key works without tenant headers; drop any tenant from a prior account.
  clearTenant();
  return key;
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
  const tenant = await discoverTenant(tokens.idToken, doFetch);
  writeTenant(tenant);
  const quota = await refreshQuota(tokens.idToken, tenant, doFetch);
  if (quota?.payg) {
    callbacks.onProgress?.("warning: pay-as-you-go is enabled, so usage above the Vibe allowance is billed");
  }
  return {
    access: tokens.idToken,
    refresh: tokens.refreshToken,
    expires: millis(expiryOf(tokens.idToken) ?? tokens.expiresAt),
    tenant,
    subject: tokens.subject,
  };
}

/**
 * One token POST, retried on the failures that mean "try again", never on a
 * 4xx: a Cloudflare 520 or a dropped socket should not block the seat, while
 * an invalid_grant must fail at once. OMP turns any throw into a credential
 * block, so the retries happen here.
 */
/** The server's Retry-After wins, capped so a block is not extended blindly. */
function retryDelayMs(response: Response | undefined, attempt: number): number {
  const header = response?.headers.get("retry-after");
  if (header) {
    const seconds = Number(header);
    if (Number.isFinite(seconds)) return Math.min(Math.max(seconds * 1_000, 0), 5_000);
    const date = Date.parse(header);
    if (Number.isFinite(date)) return Math.min(Math.max(date - Date.now(), 0), 5_000);
  }
  return 400 * 2 ** attempt;
}

async function tokenRequest(
  send: typeof fetch,
  url: string,
  body: string,
  signal?: AbortSignal,
): Promise<Response> {
  let lastError: unknown;
  let lastResponse: Response | undefined;
  for (let attempt = 0; attempt < 3; attempt += 1) {
    if (signal?.aborted) throw new Error("token request cancelled");
    try {
      const response = await send(url, {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body,
        signal: boundedSignal(signal),
      });
      if (response.status < 500 && response.status !== 429) return response;
      lastResponse = response;
      lastError = new Error(`HTTP ${response.status}`);
      await response.body?.cancel();
    } catch (error) {
      lastError = error;
    }
    if (attempt < 2) {
      await new Promise((resolve) => setTimeout(resolve, retryDelayMs(lastResponse, attempt)));
    }
  }
  throw lastError instanceof Error ? lastError : new Error("token endpoint unreachable");
}

/** Trade the refresh token for a fresh id token; the API key is that token. */
export async function refreshPlan(
  credentials: PlanCredentials,
  signal?: AbortSignal,
  doFetch?: typeof fetch,
): Promise<PlanCredentials> {
  // A Vibe API key is long-lived; there is no refresh grant to spend it on.
  if (credentials.mode === "api_key") {
    clearTenant();
    return { ...credentials, expires: Number.MAX_SAFE_INTEGER };
  }
  // OMP passes its refresh context ("auth-recovery") in the third-argument
  // slot; anything there that is not a function falls back to global fetch.
  const send: typeof fetch = typeof doFetch === "function" ? doFetch : fetch;
  // Resolve the tenant before the token POST. A refresh token is single-use,
  // and OMP persists the rotated pair only after this function returns; a
  // discovery failure afterwards would lose the only usable refresh token.
  const tenant =
    credentials.tenant ?? readTenant() ?? (await tenantBeforeRefresh(credentials.access, send));
  writeTenant(tenant);
  // The refresh token is single-use and OMP persists the rotated pair only
  // after this function returns. Read the convenience quota now, with the
  // token still in hand, so nothing runs after the rotation can lose it.
  await refreshQuota(credentials.access, tenant, send);
  const settings = oidcSettings();
  const meta = await oidcEndpoints(settings.issuer, send, signal);
  const response = await tokenRequest(
    send,
    meta.tokenEndpoint,
    new URLSearchParams({
      grant_type: "refresh_token",
      client_id: settings.clientId,
      refresh_token: credentials.refresh,
    }).toString(),
    signal,
  );
  const payload = (await response.json().catch(() => ({}))) as Record<string, unknown>;
  if (!response.ok || typeof payload.id_token !== "string") {
    throw new Error(`Vibe plan refresh failed (HTTP ${response.status}) — run /login mistral-vibe again`);
  }
  const expires = millis(
    expiryOf(payload.id_token) ??
      Math.floor(Date.now() / 1_000) + Number(payload.expires_in ?? 0),
  );
  return {
    ...credentials,
    access: payload.id_token,
    refresh: typeof payload.refresh_token === "string" ? payload.refresh_token : credentials.refresh,
    expires,
    tenant,
  };
}

/**
 * Read the seat's meters and cache them for `/mistral-vibe quota`. A failure here
 * never fails the login or refresh that calls it: the quota is a convenience.
 */
export async function refreshQuota(
  idToken: string,
  tenant: PlanTenant | undefined,
  doFetch: typeof fetch = fetch,
): Promise<PlanQuota | undefined> {
  try {
    const headers: Record<string, string> = {
      authorization: `Bearer ${idToken}`,
      accept: "application/json",
    };
    if (tenant) Object.assign(headers, planHeaders(tenant));
    const [response, planName] = await Promise.all([
      doFetch(`${planBaseUrl()}/billing/budget`, {
        headers,
        signal: boundedSignal(),
      }),
      planNameOf(headers, doFetch),
    ]);
    if (!response.ok) return undefined;
    const budget = (await response.json()) as {
      vibe_budget?: Record<string, unknown>;
      api_budget?: Record<string, unknown>;
    };
    const seat = budget.vibe_budget;
    if (typeof seat?.usage_percentage !== "number") return undefined;
    const quota: PlanQuota = {
      usedPercent: seat.usage_percentage,
      budget: typeof seat.initial_budget === "number" ? seat.initial_budget : 0,
      currency: typeof seat.currency === "string" ? seat.currency : "USD",
      resetAt: typeof seat.reset_at === "string" ? seat.reset_at : "",
      payg: seat.payg_enabled === true,
      fetchedAt: Date.now(),
      apiUsedPercent:
        typeof budget.api_budget?.usage_percentage === "number"
          ? budget.api_budget.usage_percentage
          : undefined,
      apiBudget:
        typeof budget.api_budget?.initial_budget === "number"
          ? budget.api_budget.initial_budget
          : undefined,
      planName,
    };
    try {
      writeFileSync(quotaCache(), JSON.stringify(quota), { mode: 0o600 });
    } catch {
      // The meters are valid even when the convenience cache is unwritable.
    }
    return quota;
  } catch {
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
): Promise<string | undefined> {
  try {
    const response = await doFetch(`${planBaseUrl()}/billing/subscription`, {
      headers,
      signal: boundedSignal(),
    });
    if (!response.ok) return undefined;
    const body = (await response.json()) as { plan_name?: unknown };
    return typeof body.plan_name === "string" && body.plan_name.trim() !== ""
      ? body.plan_name.trim()
      : undefined;
  } catch {
    return undefined;
  }
}

/** One model row from GET /models; only the fields the provider uses. */
/** The last cached meters, for the command that cannot hold a token. */
export function readQuota(): PlanQuota | undefined {
  try {
    const parsed = JSON.parse(readFileSync(quotaCache(), "utf8")) as Partial<PlanQuota>;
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

/** The tenant the CLI would pick: its env override, else the first workspace. */
async function discoverTenant(idToken: string, doFetch: typeof fetch): Promise<PlanTenant> {
  const organizationId = process.env.VIBE_CLI_OIDC_ORGANIZATION_ID?.trim() ?? "";
  const workspaceId = process.env.VIBE_CLI_OIDC_WORKSPACE_ID?.trim() ?? "";
  const response = await doFetch(`${planBaseUrl()}/users/me/workspaces?limit=100&offset=0`, {
    headers: { authorization: `Bearer ${idToken}`, accept: "application/json" },
    signal: boundedSignal(),
  });
  if (!response.ok) {
    throw new Error(`Vibe workspace discovery failed (HTTP ${response.status})`);
  }
  const payload = (await response.json()) as { workspaces?: Array<Record<string, unknown>> };
  const workspaces = payload.workspaces ?? [];
  const chosen =
    (workspaceId && workspaces.find((w) => w.id === workspaceId)) ||
    (organizationId && workspaces.find((w) => w.organization_id === organizationId)) ||
    workspaces[0];
  if (typeof chosen?.id !== "string" || typeof chosen?.organization_id !== "string") {
    throw new Error("Vibe account has no workspace to bill");
  }
  return { organizationId: chosen.organization_id, workspaceId: chosen.id };
}

/**
 * Recover a missing tenant without spending the refresh token. The old id
 * token is used while it is still valid; if it is not, the refresh fails
 * safely and the account keeps a usable refresh token for one `/login`.
 */
async function tenantBeforeRefresh(access: string, send: typeof fetch): Promise<PlanTenant> {
  try {
    return await discoverTenant(access, send);
  } catch (error) {
    const detail = error instanceof Error ? error.message : "workspace lookup failed";
    throw new Error(
      `Vibe tenant is not cached (${detail}). Run /login mistral-vibe again; the refresh token was not used.`,
    );
  }
}

/** Registrations read the last discovered tenant so headers exist before login. */
let tenantMemory: { path: string; tenant: PlanTenant | undefined } | undefined;

/**
 * OMP hands the selected credential to `getApiKey` before it resolves headers.
 * Mirror a tenant stored on that credential into the process memo, so a
 * missing cache file cannot break requests for a credential that has one.
 */
export function rememberTenant(tenant: PlanTenant | undefined): void {
  if (typeof tenant?.organizationId !== "string" || typeof tenant.workspaceId !== "string") {
    return;
  }
  tenantMemory = {
    path: tenantCache(),
    tenant: { organizationId: tenant.organizationId, workspaceId: tenant.workspaceId },
  };
}

export function readTenant(): PlanTenant | undefined {
  const path = tenantCache();
  if (tenantMemory?.path === path) return tenantMemory.tenant;
  try {
    const parsed = JSON.parse(readFileSync(path, "utf8")) as Partial<PlanTenant>;
    const tenant =
      typeof parsed.organizationId === "string" && typeof parsed.workspaceId === "string"
        ? { organizationId: parsed.organizationId, workspaceId: parsed.workspaceId }
        : undefined;
    tenantMemory = { path, tenant };
    return tenant;
  } catch {
    tenantMemory = { path, tenant: undefined };
    return undefined;
  }
}

function writeTenant(tenant: PlanTenant): void {
  tenantMemory = { path: tenantCache(), tenant };
  try {
    mkdirSync(dirname(tenantCache()), { recursive: true });
    writeFileSync(tenantCache(), JSON.stringify(tenant), { mode: 0o600 });
  } catch {
    // The in-memory memo serves this process; a later start can recover the
    // tenant at sign-in or during the pre-refresh lookup.
  }
}

/** An API-key credential has no tenant; do not keep the previous account's. */
function clearTenant(): void {
  tenantMemory = { path: tenantCache(), tenant: undefined };
  try {
    rmSync(tenantCache(), { force: true });
  } catch {
    // The in-memory reset still stops the stale headers for this process.
  }
}
