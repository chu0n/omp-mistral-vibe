/**
 * Registers the Vibe seat as a normal OMP provider: OpenAI-style chat against
 * `api.mistral.ai`, authenticated by a minted Vibe API key (or the unsupported
 * OIDC id token from the device-grant fallback).
 *
 * Membership comes from the host's `fetchDynamicModels` hook: a successful
 * `/model-catalog` response is the roster, so a retired id disappears. The
 * reviewed table in `catalog.ts` supplies prices and output policy, and is the
 * explicit fallback when no live roster is reachable.
 *
 * The client identity in `vibeMetadata()` mirrors what the Vibe CLI sends
 * (docs/protocol.md): the API bills the seat on it, so nothing here is
 * invented — every value is either captured from the CLI or derived from the
 * machine this runs on.
 */

import { createHash, randomUUID } from "node:crypto";
import { release } from "node:os";
import {
  PLAN_BASE_URL,
  PLAN_PROVIDER_ID,
  cachedTenantForAccess,
  loginPlan,
  profileCacheScope,
  planBaseUrl,
  rememberCredentialTenant,
  refreshPlan,
  type PlanCredentials,
  type PlanLoginCallbacks,
} from "./plan.js";
import type { ProviderHooks } from "@oh-my-pi/pi-ai/provider-hooks";
import { createPlanStream } from "./native.js";
import { planUsageProvider } from "./usage.js";
import {
  fetchLiveCatalogue,
  setHostPricingSupport,
  setHostScopedDiscoverySupport,
  type PlanModelConfig,
} from "./catalog.js";

/** The exact discovery context a patched host supplies; 19.4.8 passes none. */
export interface CatalogueDiscoveryContext {
  apiKey: string | undefined;
  baseUrl: string;
  signal: AbortSignal;
}

/** The Vibe build the requests claim to be; overridable to track the CLI. */
const VIBE_VERSION = process.env.MISTRAL_VIBE_VERSION?.trim() || "3.2.1";
/** Stable client affinity; selected-credential tenant headers belong to the stream. */
const SESSION_ID = randomUUID();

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
}



interface PlanProviderConfig {
  name: string;
  api: string;
  baseUrl: string;
  headers: Record<string, string>;
  models: PlanModelConfig[];
  oauth: PlanOAuthConfig;
  /** Host namespaces its model cache by provider + base URL + this scope. */
  dynamicModelsCacheScope?:
    | string
    | ((apiKey: string | undefined) => string | undefined | Promise<string | undefined>);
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
    message_id: `user-turn-${createHash("sha256").update(`${SESSION_ID}:1`).digest("hex").slice(0, 32)}-1`,
  };
}

export function createPlanProvider(
  nativeStream?: Parameters<typeof createPlanStream>[0],
  capabilities?: { perModelPricing?: boolean; scopedDiscoveryCache?: boolean },
): PlanProviderConfig {
  setHostPricingSupport(capabilities?.perModelPricing === true);
  setHostScopedDiscoverySupport(capabilities?.scopedDiscoveryCache === true);
  return {
    name: "Mistral Vibe",
    api: "openai-completions",
    baseUrl: planBaseUrl(),
    ...(nativeStream ? { stream: createPlanStream(nativeStream) } : {}),
    usage: planUsageProvider,
    headers: {
      "user-agent": `mistral-client-python/Mistral-Vibe/${VIBE_VERSION}`,
      "x-affinity": SESSION_ID,
    },
    // Membership is the live catalogue; static rows only come back through a
    // failed fetch inside the hook, never as a host-side union.
    models: [],
    fetchDynamicModels: (apiKey, context) =>
      fetchLiveCatalogue(apiKey, vibeMetadata(), fetch, context?.signal),
    // Pure identity callback; the host uses it for every cache read.
    dynamicModelsCacheScope: (apiKey) => catalogueCacheScope(apiKey),
    oauth: {
      name: "Mistral Vibe",
      // Support both host callback signatures without changing the login entry.
      login: async (providerOrCallbacks, maybeCallbacks) => {
        const credentials = await loginPlan((maybeCallbacks ?? providerOrCallbacks) as PlanLoginCallbacks);
        return identifyCredential(credentials);
      },
      refreshToken: async (credentials, signal) => identifyCredential(await refreshPlan(credentials, signal)) as PlanCredentials,
      // Both plans authenticate with the `access` value: an OIDC id token or a
      // Vibe API key. The API key stays inside OMP's OAuth credential store.
      // Record only this selected access token's tenant; never ambient state.
      // Host-normalized OAuth rows may carry only the standard org/project ids.
      getApiKey: (credentials) => {
        const tenant = credentials.mode === "api_key"
          ? undefined
          : credentials.tenant ?? (
              typeof credentials.orgId === "string" && typeof credentials.projectId === "string"
                ? { organizationId: credentials.orgId, workspaceId: credentials.projectId }
                : undefined
            );
        rememberCredentialTenant(credentials.access, tenant);
        return credentials.access;
      },
    },
  };
}

/** Stable discovery-cache identity; the host hashes it again and never logs it. */
export function catalogueCacheScope(apiKey: string | undefined): string | undefined {
  if (typeof apiKey !== "string" || apiKey === "") return undefined;
  const tenant = cachedTenantForAccess(apiKey);
  return createHash("sha256")
    .update(JSON.stringify([
      profileCacheScope(),
      planBaseUrl(),
      apiKey,
      tenant?.organizationId,
      tenant?.workspaceId,
    ]))
    .digest("hex");
}

/** Standard host identity exists only for the OAuth device credential. */
function identifyCredential<T extends PlanCredentials | string>(credentials: T): T {
  if (typeof credentials === "string" || credentials.mode === "api_key") return credentials;
  return {
    ...credentials,
    ...(credentials.subject ? { accountId: credentials.subject } : {}),
    ...(credentials.tenant ? {
      orgId: credentials.tenant.organizationId,
      projectId: credentials.tenant.workspaceId,
    } : {}),
  };
}

/** The session identity the requests carry; the hook stamps it per call. */
export function planSessionId(): string {
  return SESSION_ID;
}

export { PLAN_BASE_URL, PLAN_PROVIDER_ID };
