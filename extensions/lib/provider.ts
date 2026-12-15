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
 * The client identity in `vibeMetadata()` mirrors what the Vibe CLI sends
 * (docs/protocol.md). These fields reproduce the client contract; the vendor
 * still decides which allowance pays for a request.
 */

import { createHash, randomUUID } from "node:crypto";
import { release } from "node:os";
import {
  API_KEY_ACCOUNT_PREFIX,
  PLAN_BASE_URL,
  PLAN_PROVIDER_ID,
  assertPlanCredentialDestination,
  loginPlan,
  planBaseUrl,
  rememberCredentialTenant,
  refreshPlan,
  type PlanCredentials,
  type PlanLoginCallbacks,
} from "./plan.js";
import type { ProviderHooks } from "@oh-my-pi/pi-ai/provider-hooks";
import { planUsageProvider } from "./usage.js";
import {
  REVIEWED_CATALOG,
  catalogueFromLive,
  fetchLiveCatalogue,
  readNewestRoster,
  readScopedRoster,
  reviewedCatalogue,
  type PlanModelConfig,
} from "./catalog.js";
import { cachedTenantForAccess } from "./plan.js";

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
}

/** The Vibe build the requests claim to be; overridable to track the CLI. */
const VIBE_VERSION = process.env.MISTRAL_VIBE_VERSION?.trim() || "3.2.2";
/** Stable client affinity; selected-credential tenant headers belong to the stream. */
const SESSION_ID = randomUUID();
/** Static fallback identity; every shaped request replaces it with the turn's. */
const STATIC_MESSAGE_ID = `user-turn-${randomUUID().replaceAll("-", "")}`;
/** Provider-wide identity for every live and static row. */
const PLAN_REQUEST_HEADERS: Record<string, string> = {
  "user-agent": `mistral-client-python/Mistral-Vibe/${VIBE_VERSION}`,
  "x-affinity": SESSION_ID,
};
/**
 * Live discovery is the default: membership follows the seat catalogue. Its
 * roster cache is keyed by provider, not credential, and the host passes its
 * fetch no abort signal; `projectLiveModels` replaces the cached rows with the
 * current credential's scoped roster. Set `MISTRAL_VIBE_LIVE_MODELS=0` for the
 * deterministic reviewed table.
 */
const LIVE_MODELS_ENV = "MISTRAL_VIBE_LIVE_MODELS";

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
 * Replace the host's provider-keyed cached rows with the current credential's
 * own scoped roster. The host discovery cache cannot be keyed by credential,
 * but this projection runs after that cache and can discard rows that belong
 * to another account. A cold or offline scope falls back to reviewed rows, and
 * so does a rejection tombstone: a revoked credential keeps the reviewed floor
 * while `/mistral-vibe status` still reports `auth-rejected`.
 */
export function projectLiveModels<T extends ModelRow>(models: T[], credentials: PlanCredentials): T[] {
  const template = models.find(
    (model) => model.provider === PLAN_PROVIDER_ID && model.id === BOOTSTRAP_MODEL_ID,
  ) ?? models.find((model) => model.provider === PLAN_PROVIDER_ID);
  if (!template) return models;
  // Use the same tenant resolution as discovery; otherwise the projection can
  // read a different cache file than the fetch just wrote.
  const scoped = readScopedRoster(credentials.access, cachedTenantForAccess(credentials.access)) ??
    readNewestRoster();
  // A missing roster of any kind uses the reviewed floor, not the host's fresh
  // rows: the host cache is provider-keyed, so those rows may be another
  // account's. A marked empty answer is membership (none). An unmarked empty
  // file is not: 0.3.0 wrote one on a transient rejection, and 0.3.1 wrote one
  // on a real empty answer, so an upgrade cannot tell them apart and uses the
  // reviewed floor until the next fetch rewrites the file.
  const usable = scoped !== undefined && (scoped.entries.length > 0 || scoped.empty === true);
  const configs = usable
    ? catalogueFromLive(scoped!.entries, vibeMetadata()).models
    : reviewedCatalogue(vibeMetadata()).models;
  // The template is the host-built bootstrap row. Its per-model planning state
  // belongs to that row, so a copy must not carry another model's tokenizer,
  // cache policy, extended window, or header hooks.
  const inherited = [
    "tokenizer",
    "promptCache",
    "promptCacheConfig",
    "maxContextWindow",
    "contextWindowAuthoritative",
    "longContextWindowUncapped",
    "omitMaxOutputTokens",
    "headers",
    "resolveHeaders",
    "imageCountBudget",
    "snapcompactShape",
    "accountAccess",
    "requestModelId",
  ] as const;
  const rows = configs.map((config) => {
    const row: Record<string, unknown> = {
      ...template,
      id: config.id,
      name: config.name,
      input: config.input,
      cost: config.cost,
      contextWindow: config.contextWindow,
      maxTokens: config.maxTokens,
      pricingStatus: config.pricingStatus,
      reasoning: config.reasoning,
      thinking: config.thinking,
      compatConfig: config.compat,
    };
    for (const key of inherited) delete row[key];
    // The host applies provider headers through a resolver that this projection
    // replaces; keep the existing identity on every live row.
    row.headers = { ...PLAN_REQUEST_HEADERS };
    return row as T;
  });
  const live = projectPlanModels(rows);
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

/** The CLI names its terminal; the same names, derived from the environment. */
export function terminalOf(env: NodeJS.ProcessEnv): string {
  if (env.WT_SESSION) return "windows_terminal";
  if (env.JETBRAINS_IDE) return "jetbrains";
  if (env.KITTY_WINDOW_ID) return "kitty";
  if (env.WEZTERM_PANE) return "wezterm";
  if (env.GHOSTTY_RESOURCES_DIR) return "ghostty";
  if (env.ALACRITTY_LOG) return "alacritty";
  switch (env.TERM_PROGRAM) {
    case "vscode":
      return "vscode";
    case "iTerm.app":
      return "iterm2";
    case "Apple_Terminal":
      return "apple_terminal";
    case "Hyper":
      return "hyper";
    case "Cursor":
      return "cursor";
    default:
      return "unknown";
  }
}

/** Node's arch names, in the Go spelling the CLI's metadata uses. */
export function archOf(arch: string): string {
  return { x64: "amd64", ia32: "386" }[arch] ?? arch;
}

/** Node's platform names, in the spelling the CLI's metadata uses. */
export function platformOf(platform: string): string {
  return { win32: "windows" }[platform] ?? platform;
}

/**
 * What the Vibe CLI sends about itself; the API bills the seat on it.
 *
 * `session_id` is this process's stable identity. Per-request fields
 * (`message_id`, `call_type`) are rewritten by `request.ts` for each call.
 */
export function vibeMetadata(): Record<string, string> {
  return {
    agent_entrypoint: "cli",
    agent_version: VIBE_VERSION,
    client_name: "vibe_client",
    client_version: VIBE_VERSION,
    os: platformOf(process.platform),
    arch: archOf(process.arch),
    os_version: release(),
    version: VIBE_VERSION,
    terminal_emulator: terminalOf(process.env),
    session_id: SESSION_ID,
    call_type: "main_call",
    call_source: "vibe_code",
    host_kind: "local",
    message_id: STATIC_MESSAGE_ID,
  };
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
    models: live ? [BOOTSTRAP_MODEL] : reviewedCatalogue(vibeMetadata()).models,
    // Static membership has exactly one zero-rate row. A provider-wide free
    // state makes that row render correctly even for a legacy API-key login,
    // where OMP skips the OAuth-only modifier. Live mode must not use this:
    // an unreviewed zero-rate id would be mislabelled free.
    ...(live ? {} : { rules: { "pricing-status": "free" } }),
    ...(live
      ? {
        fetchDynamicModels: (apiKey: string | undefined, context?: CatalogueDiscoveryContext) => {
          // Snapshot the epoch first: a switch creates the next one.
          const lifecycle = lifecycleDiscovery;
          const signal = context?.signal
            ? AbortSignal.any([context.signal, lifecycle.signal])
            : lifecycle.signal;
          return fetchLiveCatalogue(apiKey, vibeMetadata(), fetch, signal);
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
          : identifyCredential(await refreshPlan(credentials, signal)) as PlanCredentials,
      modifyModels: (models, credentials) =>
        live ? projectLiveModels(models, credentials) : projectPlanModels(models),
      // Record only this selected access token's tenant; never ambient state.
      // Standard org/project ids win over the custom shadow, so a host-updated
      // workspace cannot disagree with the stream's request headers.
      getApiKey: (credentials) => {
        assertPlanCredentialDestination(credentials);
        const tenant = credentials.mode === "api_key"
          ? undefined
          : typeof credentials.orgId === "string" && typeof credentials.projectId === "string"
            ? { organizationId: credentials.orgId, workspaceId: credentials.projectId }
            : credentials.tenant;
        rememberCredentialTenant(credentials.access, tenant);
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
