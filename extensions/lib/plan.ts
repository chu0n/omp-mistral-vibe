/**
 * The Vibe seat as a plain OpenAI-compatible provider.
 *
 * `api.mistral.ai` accepts Vibe's OIDC **id token** as the bearer once the
 * request names the account's organization and workspace (`x-external-*`), and
 * rejects it as an invalid API key without them. The seat, not the API budget,
 * is billed only when the request is also shaped like the Vibe client — the
 * `user-agent`, `x-affinity`, and `metadata` that `provider.ts` adds. No
 * child process, Python, or keyring slot is involved.
 */

import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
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
}

export interface PlanTenant {
  organizationId: string;
  workspaceId: string;
}

/**
 * What OMP stores for this provider. `access` is the OIDC id token, because
 * that is the value the API authenticates; `refresh` rotates it before its
 * ~15-minute life ends.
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

/** The two methods the official setup wizard offers, in its own words. */
export const LOGIN_TEXT = {
  methodTitle: "Welcome to Mistral Vibe — Choose your sign in method",
  browser: "Launch browser (Recommended) — Sign in to Mistral AI Studio and finish setup automatically.",
  apiKey: "Use an API key — Already have a key? Paste it manually instead.",
  keyTitle: "Get your Mistral API key",
  keyHint: "Visit Mistral Vibe to generate or copy your Vibe key",
  keyUrl: "https://chat.mistral.ai/code/extensions?focus=key",
  pasteKey: "Paste API key",
  configTitle: "Learn more about Vibe configurations",
  configUrl: "https://github.com/mistralai/mistral-vibe?tab=readme-ov-file#configuration",
} as const;

/** What OMP hands an extension provider's `oauth.login`. */
export interface PlanLoginCallbacks {
  onAuth?(info: { url: string; launchUrl?: string; instructions?: string }): void;
  /**
   * OMP's device-code prompt: the link is shown above the code, Enter copies
   * the code and opens the browser. Preferred over `onAuth`, which cannot
   * make the code copyable.
   */
  onDeviceCode?(info: {
    userCode: string;
    verificationUri: string;
    openBrowserOnConfirm?: boolean;
    copyCodeOnConfirm?: boolean;
    intervalSeconds?: number;
    expiresInSeconds?: number;
  }): void;
  /** OMP's login dialog selector; labels carry the official descriptions. */
  onSelect?(prompt: {
    message: string;
    options: Array<{ id: string; label: string }>;
  }): Promise<string | undefined>;
  /** OMP's prompt; terminal hosts honor `type: "secret"` and mask the key. */
  onPrompt?(prompt: {
    type?: "secret";
    message: string;
    placeholder?: string;
  }): Promise<string>;
  onProgress?(message: string): void;
  signal?: AbortSignal;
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

/** Sign in with the official method picker, then the chosen credential. */
export async function loginPlan(
  callbacks: PlanLoginCallbacks = {},
  doFetch: typeof fetch = fetch,
): Promise<PlanCredentials> {
  const method = await chooseLoginMethod(callbacks);
  return method === "api_key"
    ? loginWithApiKey(callbacks, doFetch)
    : loginWithDeviceCode(callbacks, doFetch);
}

async function chooseLoginMethod(
  callbacks: PlanLoginCallbacks,
): Promise<"browser" | "api_key"> {
  if (typeof callbacks.onSelect !== "function") return "browser";
  const choice = await callbacks.onSelect({
    message: LOGIN_TEXT.methodTitle,
    options: [
      { id: "browser", label: LOGIN_TEXT.browser },
      { id: "api_key", label: LOGIN_TEXT.apiKey },
    ],
  });
  if (choice === "browser" || choice === "api_key") return choice;
  throw new Error("Login cancelled");
}

async function loginWithApiKey(
  callbacks: PlanLoginCallbacks,
  doFetch: typeof fetch,
): Promise<PlanCredentials> {
  callbacks.onProgress?.(LOGIN_TEXT.keyTitle);
  callbacks.onProgress?.(LOGIN_TEXT.keyHint);
  callbacks.onProgress?.(LOGIN_TEXT.keyUrl);
  callbacks.onProgress?.(LOGIN_TEXT.configTitle);
  callbacks.onProgress?.(LOGIN_TEXT.configUrl);
  const answer = await callbacks.onPrompt?.({
    type: "secret",
    message: LOGIN_TEXT.pasteKey,
    placeholder: "Mistral Vibe API key",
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
  // A key works without tenant headers; this also warms the meter cache.
  await refreshQuota(key, undefined, doFetch);
  return {
    access: key,
    refresh: "",
    expires: Number.MAX_SAFE_INTEGER,
    mode: "api_key",
  };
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
  await refreshQuota(tokens.idToken, tenant, doFetch);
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
    return { ...credentials, expires: Number.MAX_SAFE_INTEGER };
  }
  // OMP passes its refresh context ("auth-recovery") in the third-argument
  // slot; anything there that is not a function falls back to global fetch.
  const send: typeof fetch = typeof doFetch === "function" ? doFetch : fetch;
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
  const tenant = credentials.tenant ?? (await discoverTenant(payload.id_token, send));
  writeTenant(tenant);
  await refreshQuota(payload.id_token, tenant, send);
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
    const response = await doFetch(`${planBaseUrl()}/billing/budget`, {
      headers,
      signal: boundedSignal(),
    });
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
    };
    writeFileSync(quotaCache(), JSON.stringify(quota), { mode: 0o600 });
    return quota;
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

/** Registrations read the last discovered tenant so headers exist before login. */
let tenantMemory: { path: string; tenant: PlanTenant | undefined } | undefined;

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
    // Headers still ride on the credential; the cache only covers next start.
  }
}
