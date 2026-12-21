/**
 * Registers the Vibe seat as a normal OMP provider: OpenAI-style chat against
 * `api.mistral.ai`, authenticated by a validated browser/device OIDC ID token
 * or an explicitly selected API key.
 *
 * Membership comes from the host's `fetchDynamicModels` hook and the modifier's
 * credential-scoped roster: a successful `/model-catalog` response is the
 * roster, so a retired id disappears. The reviewed table in `catalog.ts`
 * supplies prices and output policy, and is the explicit fallback when no live
 * roster is reachable.
 *
 * Keep the measured Vibe routing fields; the vendor decides which allowance
 * pays for a request.
 */

import { createHash, randomUUID } from "node:crypto";
import {
  API_KEY_ACCOUNT_PREFIX,
  PLAN_BASE_URL,
  PLAN_PROVIDER_ID,
  assertPlanCredentialDestination,
  cachedTenantForAccess,
  credentialTenant,
  loginPlan,
  planBaseUrl,
  rememberPlanCredential,
  refreshPlan,
  type PlanCredentials,
  type PlanLoginCallbacks,
  type PlanTenant,
} from "./plan.js";
import type { ProviderHooks } from "@oh-my-pi/pi-ai/provider-hooks";
import { planUsageProvider } from "./usage.js";
import { boundedSignal } from "./http.js";
import { modelCardsRevision, refreshModelCards } from "./model-cards.js";
import {
  DISCOVERY_BUDGET_MS,
  REVIEWED_CATALOG,
  applyModelCards,
  catalogueFromLive,
  catalogueStatus,
  fetchLiveCatalogue,
  readScopedRoster,
  reviewedCatalogue,
  rosterPath,
  type PlanModelConfig,
  type StoredRoster,
} from "./catalog.js";

/** Discovery context a newer host may supply; stock 19.4.9 calls the hook with only the key. */
export interface CatalogueDiscoveryContext {
  apiKey: string | undefined;
  baseUrl: string;
  signal: AbortSignal;
}

/**
 * Plugin-local cancellation for the host lifecycle the extension can observe.
 * Stock 19.4.9 neither forwards its discovery timeout signal nor cancels a
 * running discovery on a session switch or shutdown, so an old attempt could
 * still return another session's rows. This is not host-request cancellation:
 * a host that supplies `context.signal` is honored alongside it.
 */
let lifecycleDiscovery = new AbortController();

export function cancelPlanDiscovery(): void {
  const current = lifecycleDiscovery;
  lifecycleDiscovery = new AbortController();
  current.abort(new Error("Mistral Vibe discovery cancelled by session lifecycle"));
  for (const state of rosterRefreshes.values()) state.pending = undefined;
  trimRosterRefreshes();
}

/** Stable fallback if OMP supplies no session id. */
const SESSION_ID = randomUUID();
const PLAN_REQUEST_HEADERS = { "x-affinity": SESSION_ID };
const PLAN_METADATA = {
  client_name: "vibe_client",
  call_source: "vibe_code",
  host_kind: "local",
};
/**
 * Live discovery is the default: membership follows the seat catalogue. Its
 * roster cache is keyed by provider, not credential, and the host passes its
 * fetch no abort signal; `projectLiveModels` replaces the cached rows with the
 * current credential's scoped roster. Set `MISTRAL_VIBE_LIVE_MODELS=0` for the
 * deterministic reviewed table.
 */
const LIVE_MODELS_ENV = "MISTRAL_VIBE_LIVE_MODELS";
const ROSTER_REFRESH_MS = 600_000;
const MAX_SESSION_WARMS = 6;
const MAX_SETTLED_REFRESHES = 64;

interface RosterFlight {
  controller: AbortController;
  promise: Promise<PlanModelConfig[]>;
  warmers: number;
  host: boolean;
}

interface RosterRefresh {
  pending?: RosterFlight;
  failures: number;
  retryAt: number;
  failedAt: number;
}

const rosterRefreshes = new Map<string, RosterRefresh>();
let projectedPicker: string | undefined;

function trimRosterRefreshes(): void {
  let excess = -MAX_SETTLED_REFRESHES;
  for (const entry of rosterRefreshes.values()) if (!entry.pending) excess++;
  for (const [key, entry] of rosterRefreshes) {
    if (excess <= 0) break;
    if (!entry.pending) {
      rosterRefreshes.delete(key);
      excess--;
    }
  }
}

export function resetRosterWarmAttempts(): void {
  cancelPlanDiscovery();
  rosterRefreshes.clear();
  projectedPicker = undefined;
}

export function planRosterNeedsRefresh(access: string, tenant: PlanTenant | undefined): boolean {
  const state = rosterRefreshes.get(rosterPath(access, tenant));
  if (state?.pending && !state.pending.controller.signal.aborted) return true;
  const now = Date.now();
  const roster = readScopedRoster(access, tenant ?? null);
  if (roster && now - roster.at < ROSTER_REFRESH_MS) return false;
  const status = catalogueStatus(access, tenant ?? null);
  if (status.outcome === "auth-rejected" && now - status.at < ROSTER_REFRESH_MS) return false;
  return !state || now >= state.retryAt || (roster !== undefined && roster.at > state.failedAt);
}

async function discoverPlanRoster(
  access: string, tenant: PlanTenant | undefined, signal: AbortSignal,
): Promise<PlanModelConfig[]> {
  const baseUrl = planBaseUrl();
  const started = performance.now();
  const rows = await fetchLiveCatalogue(access, PLAN_METADATA, fetch, signal, tenant ?? null);
  signal.throwIfAborted();
  const status = catalogueStatus(access, tenant ?? null);
  if (status.outcome === "live" && rows.some(({ id }) => !REVIEWED_BY_ID.has(id))) {
    const remaining = Math.floor(DISCOVERY_BUDGET_MS - (performance.now() - started));
    if (remaining > 0) await refreshModelCards(baseUrl, boundedSignal(signal, remaining));
  }
  signal.throwIfAborted();
  applyModelCards(rows, baseUrl);
  return rows;
}

function rosterFlight(access: string, tenant: PlanTenant | undefined): RosterFlight {
  const path = rosterPath(access, tenant);
  const existing = rosterRefreshes.get(path);
  if (existing?.pending && !existing.pending.controller.signal.aborted) return existing.pending;
  const state = existing ?? { failures: 0, retryAt: 0, failedAt: 0 };
  rosterRefreshes.delete(path);
  rosterRefreshes.set(path, state);
  const controller = new AbortController();
  const signal = AbortSignal.any([controller.signal, lifecycleDiscovery.signal]);
  const flight: RosterFlight = {
    controller, warmers: 0, host: false,
    promise: discoverPlanRoster(access, tenant, signal).then((rows) => {
      if (signal.aborted || state.pending !== flight) return rows;
      const { outcome } = catalogueStatus(access, tenant ?? null);
      const now = Date.now();
      if (outcome === "live" || outcome === "empty") {
        state.failures = 0;
        state.retryAt = 0;
      } else if (outcome === "auth-rejected") {
        state.failures = 0;
        state.retryAt = now + ROSTER_REFRESH_MS;
      } else {
        state.failures = Math.min(6, state.failures + 1);
        state.retryAt = now + Math.min(30_000 * 2 ** (state.failures - 1), ROSTER_REFRESH_MS);
        state.failedAt = now;
      }
      return rows;
    }).finally(() => {
      if (state.pending !== flight) return;
      state.pending = undefined;
      trimRosterRefreshes();
    }),
  };
  state.pending = flight;
  return flight;
}

export async function refreshPlanRoster(
  access: string, tenant: PlanTenant | undefined, signal = lifecycleDiscovery.signal,
): Promise<boolean> {
  if (!liveModelsEnabled() || signal.aborted || !planRosterNeedsRefresh(access, tenant)) return false;
  const flight = rosterFlight(access, tenant);
  flight.warmers++;
  const { promise, resolve } = Promise.withResolvers<void>();
  const onAbort = () => resolve();
  signal.addEventListener("abort", onAbort, { once: true });
  try {
    await Promise.race([flight.promise, promise]);
  } finally {
    signal.removeEventListener("abort", onAbort);
    if (--flight.warmers === 0 && !flight.host && signal.aborted) flight.controller.abort();
  }
  return true;
}

export async function warmPlanRosters(
  rows: readonly PlanCredentials[],
  limit = MAX_SESSION_WARMS,
): Promise<boolean> {
  if (!liveModelsEnabled()) return false;
  const signal = boundedSignal(lifecycleDiscovery.signal, DISCOVERY_BUDGET_MS);
  let attempted = false;
  let tried = 0;
  for (const row of rows) {
    if (signal.aborted || tried >= limit) break;
    if (!row.access || !(row.expires > Date.now())) continue;
    try {
      assertPlanCredentialDestination(row);
      const tenant = credentialTenant(row);
      if (row.mode !== "api_key" && !tenant) continue;
      if (await refreshPlanRoster(row.access, tenant, signal)) {
        tried += 1;
        attempted = true;
      }
    } catch {
      // Warming is advisory; a failed row must not block other accounts.
    }
  }
  return attempted;
}

/** Prime one row's own roster in the background when the session first uses it. */
export function warmPlanRoster(credential: PlanCredentials): void {
  void warmPlanRosters([credential], 1).catch(() => { });
}

export function liveModelsEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  const value = env[LIVE_MODELS_ENV]?.trim().toLowerCase();
  // Live membership is the default. Set the env var to 0/false/no/off for the
  // deterministic reviewed table, for example when another account owns the
  // provider-keyed host cache or no network refresh is wanted.
  return value === undefined || value === "" || !/^(0|false|no|off)$/i.test(value);
}

interface PlanOAuthConfig {
  name: string;
  /**
   * OMP maps this alias to the model provider's credential slot.
   * It is read at runtime but absent from the extension type in 19.4.4.
   */
  storeCredentialsAs?: string;
  login(
    providerOrCallbacks: string | PlanLoginCallbacks,
    maybeCallbacks?: PlanLoginCallbacks,
  ): Promise<PlanCredentials | string>;
  refreshToken?(credentials: PlanCredentials, signal?: AbortSignal): Promise<PlanCredentials>;
  getApiKey?(credentials: PlanCredentials): string;
  /** Whole-catalog projection; the host rebuilds this provider's rows it returns. */
  modifyModels?: <T extends ModelRow>(models: T[], credentials: PlanCredentials) => T[];
}

/** The row fields the projection reads; concrete host models carry the rest. */
interface ModelRow {
  provider: string;
  id: string;
  cost: { input: number; output: number; cacheRead: number; cacheWrite: number };
  contextWindow?: number | null;
  maxTokens?: number | null;
  pricingStatus?: "free" | "included" | "variable" | "unknown";
  headers?: Record<string, string>;
}

/** Reserved bootstrap id; the projection drops it after the host rebuilds the catalog. */
export const BOOTSTRAP_MODEL_ID = "mistral-vibe-bootstrap";
const BOOTSTRAP_MODEL: PlanModelConfig = {
  id: BOOTSTRAP_MODEL_ID,
  // Before a credential exists this is the only row the picker can show, so the
  // label says what to do instead of pretending to be a model.
  name: "Mistral Vibe (sign in)",
  input: ["text"],
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
  pricingStatus: "unknown",
  reasoning: false,
};

const REVIEWED_BY_ID = new Map(REVIEWED_CATALOG.map((entry) => [entry.id, entry]));
const FREE_MODEL_IDS = new Set(
  REVIEWED_CATALOG.filter(
    (entry) =>
      entry.cost.input === 0 && entry.cost.output === 0 && entry.cost.cacheRead === 0 && entry.cost.cacheWrite === 0,
  ).map((entry) => entry.id),
);

/**
 * The host drops `pricingStatus` when it finalizes custom and discovered rows,
 * so a zero-rate card reads as an unknown price. Stamp it again here, where
 * the host rebuilds the row: a reviewed free row is free; any other zero-rate
 * row is honestly unknown.
 */
export function projectPlanModels<T extends ModelRow>(models: T[]): T[] {
  const projected: T[] = [];
  for (const model of models) {
    if (model.provider !== PLAN_PROVIDER_ID) {
      projected.push(model);
      continue;
    }
    if (model.id === BOOTSTRAP_MODEL_ID) continue;
    const zero =
      model.cost.input === 0 && model.cost.output === 0 && model.cost.cacheRead === 0 && model.cost.cacheWrite === 0;
    const reviewed = REVIEWED_BY_ID.get(model.id);
    if (zero) {
      projected.push({
        ...model,
        ...(reviewed ? {} : { maxTokens: null }),
        pricingStatus: FREE_MODEL_IDS.has(model.id) ? "free" : "unknown",
      });
    } else if (!reviewed) {
      // An unreviewed row keeps its validated live window; no reviewed cap or
      // price exists, so a null cap keeps the host's planning honest.
      projected.push({ ...model, maxTokens: null });
    } else {
      projected.push(model);
    }
  }
  return projected;
}

/**
 * OMP projects one shared picker against its first OAuth row, not the session's
 * row. Its cached or freshly fetched models can belong to a different account.
 */
function pickerGeneration(access: string, tenant: PlanTenant | undefined, roster: StoredRoster | undefined): string {
  const cards = roster?.entries.some(({ id }) => !REVIEWED_BY_ID.has(id)) ? modelCardsRevision(planBaseUrl()) : 0;
  return JSON.stringify([rosterPath(access, tenant), roster?.generation, roster?.at, cards]);
}

export function planPickerNeedsProjection(access: string, tenant: PlanTenant | undefined): boolean {
  return projectedPicker !== undefined
    && projectedPicker !== pickerGeneration(access, tenant, readScopedRoster(access, tenant ?? null));
}

export function projectLiveModels<T extends ModelRow>(models: T[], credentials: PlanCredentials): T[] {
  const baseUrl = planBaseUrl();
  const tenant = credentialTenant(credentials);
  const scoped = readScopedRoster(credentials.access, tenant ?? null);
  projectedPicker = pickerGeneration(credentials.access, tenant, scoped);
  const configs = scoped
    ? catalogueFromLive(scoped.entries, PLAN_METADATA).models
    : reviewedCatalogue(PLAN_METADATA).models;
  if (scoped) applyModelCards(configs, baseUrl);
  const live = configs.map((config) => ({
    ...config,
    provider: PLAN_PROVIDER_ID,
    api: "openai-completions",
    baseUrl,
    headers: { ...PLAN_REQUEST_HEADERS },
  }) as unknown as T);
  // modifyModels receives and must return the whole provider catalog. Replace
  // this provider's block in place; every other provider's rows pass through.
  const projected: T[] = [];
  let placed = false;
  for (const model of models) {
    if (model.provider !== PLAN_PROVIDER_ID) {
      projected.push(model);
    } else if (!placed) {
      projected.push(...live);
      placed = true;
    }
  }
  if (!placed) projected.push(...live);
  return projected;
}


interface PlanProviderConfig {
  name: string;
  api: string;
  baseUrl: string;
  headers: Record<string, string>;
  models: PlanModelConfig[];
  /** Provider-wide catalog policy; the static table has one zero-rate row. */
  rules?: Record<string, unknown>;
  oauth: PlanOAuthConfig;
  fetchDynamicModels?: (
    apiKey: string | undefined,
    context?: CatalogueDiscoveryContext,
  ) => Promise<PlanModelConfig[]>;
  stream?: ProviderHooks["stream"];
  usage: typeof planUsageProvider;
}

export function createPlanProvider(stream?: NonNullable<ProviderHooks["stream"]>): PlanProviderConfig {
  const live = liveModelsEnabled();
  return {
    name: "Mistral Vibe",
    api: "openai-completions",
    baseUrl: planBaseUrl(),
    ...(stream ? { stream } : {}),
    usage: planUsageProvider,
    headers: { ...PLAN_REQUEST_HEADERS },
    // A bootstrap row makes the supported `modifyModels` hook register; the
    // projection removes it. Live membership is the default; the static opt-out
    // registers the reviewed rows instead.
    models: live ? [BOOTSTRAP_MODEL] : reviewedCatalogue(PLAN_METADATA).models,
    // Static membership has exactly one zero-rate row. A provider-wide free
    // state makes that row render correctly even for a legacy API-key login,
    // where OMP skips the OAuth-only modifier. Live mode must not use this:
    // an unreviewed zero-rate id would be mislabelled free.
    ...(live ? {} : { rules: { "pricing-status": "free" } }),
    ...(live
      ? {
        fetchDynamicModels: (apiKey: string | undefined, context?: CatalogueDiscoveryContext) => {
          if (!apiKey) return Promise.resolve([]);
          const tenant = cachedTenantForAccess(apiKey);
          if (context?.signal) {
            return discoverPlanRoster(apiKey, tenant, AbortSignal.any([context.signal, lifecycleDiscovery.signal]));
          }
          const flight = rosterFlight(apiKey, tenant);
          flight.host = true;
          return flight.promise;
        },
      }
      : {}),
    oauth: {
      name: "Mistral Vibe",
      // Support both host callback signatures without changing the login entry.
      login: async (providerOrCallbacks, maybeCallbacks) => {
        const credentials = await loginPlan((maybeCallbacks ?? providerOrCallbacks) as PlanLoginCallbacks);
        return identifyCredential(credentials);
      },
      refreshToken: async (credentials, signal) =>
        credentials.mode === "api_key"
          ? credentials
          : identifyCredential(await refreshPlan(credentials, signal)),
      modifyModels: (models, credentials) => {
        rememberPlanCredential(credentials);
        return live ? projectLiveModels(models, credentials) : projectPlanModels(models);
      },
      // Record only this selected access token's tenant; never ambient state.
      // Standard org/project ids win over the custom shadow, so a host-updated
      // workspace cannot disagree with the stream's request headers.
      getApiKey: (credentials) => {
        assertPlanCredentialDestination(credentials);
        rememberPlanCredential(credentials);
        // A row the session is about to use with no fresh roster of its own.
        if (live) warmPlanRoster(credentials);
        return credentials.access;
      },
    },
  };
}

/**
 * OMP pools credentials of one provider by row and keys a row by `accountId`
 * (only a catalog policy can make it organization-scoped). The workspace
 * therefore belongs in that id: two workspaces of one account become two rows
 * OMP can route between, and signing in again to the same workspace replaces
 * its row instead of rebinding another workspace's. A pasted key has no
 * subject, so the key's digest names it and a second paste replaces it.
 */
export function identifyCredential<T extends PlanCredentials | string>(credentials: T): T {
  // A fresh host signature may hand the login a bare key; it has no row identity.
  if (typeof credentials === "string") return credentials;
  const stored = credentials as PlanCredentials;
  const accountId = stored.mode === "api_key"
    ? `${API_KEY_ACCOUNT_PREFIX}${createHash("sha256").update(stored.access).digest("hex").slice(0, 16)}`
    : typeof stored.subject === "string" && stored.subject !== ""
      ? stored.tenant?.workspaceId
        ? `${stored.subject}:${stored.tenant.workspaceId}`
        : stored.subject
      : undefined;
  return {
    ...stored,
    ...(accountId ? { accountId } : {}),
    ...(stored.tenant ? {
      orgId: stored.tenant.organizationId,
      projectId: stored.tenant.workspaceId,
    } : {}),
  } as T;
}

/** The session identity the requests carry; the hook stamps it per call. */
export function planSessionId(): string {
  return SESSION_ID;
}

export { PLAN_BASE_URL, PLAN_PROVIDER_ID };
