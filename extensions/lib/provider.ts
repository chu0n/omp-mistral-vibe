/**
 * Registers the Vibe seat as a normal OMP provider: OpenAI-style chat against
 * `api.mistral.ai`, authenticated by a minted Vibe API key (or the unsupported
 * OIDC id token from the device-grant fallback).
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
  loginPlan,
  planBaseUrl,
  rememberCredentialTenant,
  refreshPlan,
  type PlanCredentials,
  type PlanLoginCallbacks,
} from "./plan.js";
import type { ProviderHooks } from "@oh-my-pi/pi-ai/provider-hooks";
import { createPlanStream } from "./native.js";
import { planUsageProvider } from "./usage.js";

/** The Vibe build the requests claim to be; overridable to track the CLI. */
const VIBE_VERSION = process.env.MISTRAL_VIBE_VERSION?.trim() || "3.2.1";
/** Stable client affinity; selected-credential tenant headers belong to the stream. */
const SESSION_ID = randomUUID();

const MAX_TOKENS = 32_000;

interface PlanModelConfig {
  id: string;
  name: string;
  input: ("text" | "image")[];
  cost: { input: number; output: number; cacheRead: number; cacheWrite: number };
  contextWindow: number;
  maxTokens: number;
  reasoning: boolean;
  /** OMP 19.4.1 reads this projection for the picker. */
  thinking?: { mode: "effort"; efforts: string[]; effortMap: Record<string, string> };
  compat?: {
    extraBody?: Record<string, unknown>;
    supportsStore?: boolean;
    supportsReasoningEffort?: boolean;
    thinkingFormat?: "openai";
    supportsPromptCacheKey?: boolean;
    reasoningDisableMode?: "none-effort";
    maxTokensField?: "max_tokens";
    mistralReasoningContentParts?: boolean;
    reasoningEffortMap?: Record<string, string>;
  };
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
}

interface PlanProviderConfig {
  name: string;
  api: string;
  baseUrl: string;
  headers: Record<string, string>;
  models: PlanModelConfig[];
  oauth: PlanOAuthConfig;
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

/**
 * The seat's catalogue: wire ids, context windows, vision flags and reasoning
 * levels mirrored from the account's live model list
 * (`~/.vibe/model_catalog_cache.json`), prices from Mistral's API price list
 * (docs/pricing.md). The free tier is the one model whose price is zero.
 */
const CATALOG: readonly {
  id: string;
  name: string;
  contextWindow: number;
  vision: boolean;
  cost: { input: number; output: number; cacheRead: number; cacheWrite: number };
  reasoning: string[];
  maxOutput?: number;
}[] = [
  {
    id: "mistral-large-4-0",
    name: "Mistral Large 4",
    contextWindow: 1_048_576,
    vision: true,
    cost: { input: 0.7, output: 2.1, cacheRead: 0.07, cacheWrite: 0 },
    reasoning: ["low", "medium", "high"],
  },
  {
    id: "mistral-medium-latest",
    name: "Mistral Medium 3.5 (deprecated)",
    contextWindow: 262_144,
    vision: true,
    cost: { input: 1.5, output: 7.5, cacheRead: 0.15, cacheWrite: 0 },
    reasoning: ["none", "high"],
  },
  {
    id: "zai-glm-5-3",
    name: "GLM 5.3 (Mistral Hosted)",
    contextWindow: 1_048_576,
    vision: false,
    cost: { input: 1.4, output: 4.4, cacheRead: 0.14, cacheWrite: 0 },
    reasoning: ["low", "high", "max"],
    maxOutput: 128_000,
  },
  {
    id: "zai-glm-5-3-flash",
    name: "GLM 5.3 Flash",
    contextWindow: 1_048_576,
    vision: true,
    cost: { input: 0.15, output: 0.5, cacheRead: 0.03, cacheWrite: 0 },
    reasoning: ["low", "high", "max"],
    maxOutput: 128_000,
  },
  {
    id: "zai-glm-5-3-flash-vibe-free",
    name: "GLM 5.3 Flash (Vibe free)",
    contextWindow: 262_144,
    vision: true,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    reasoning: ["low", "high", "max"],
  },
  {
    id: "deepseek-v4-1-flash-1017",
    name: "DeepSeek V4.1 Flash",
    contextWindow: 1_048_576,
    vision: true,
    cost: { input: 0.3, output: 1.2, cacheRead: 0.007, cacheWrite: 0 },
    reasoning: ["none", "low", "high", "max"],
    maxOutput: 128_000,
  },
];

/** Status text and tests read the count, so a catalogue edit cannot mislabel it. */
export const PLAN_MODEL_COUNT = CATALOG.length;

/** OMP's ladder, lowest compute first; Mistral's `none` is the lowest. */
const LEVEL_ORDER = ["none", "minimal", "low", "medium", "high", "xhigh", "max"] as const;

/**
 * The effort to send for a model, or undefined to omit the field. An
 * unsupported level clamps to the nearest accepted one, so OMP's wider picker
 * never produces a rejected request.
 */
export function thinkingFor(modelId: string, level: string): string | undefined {
  const entry = CATALOG.find((model) => model.id === modelId);
  if (!entry) return undefined;
  if (level === "off") return entry.reasoning.includes("none") ? "none" : undefined;
  if (entry.reasoning.includes(level)) return level;
  const rankOf = (value: string) => LEVEL_ORDER.indexOf(value as (typeof LEVEL_ORDER)[number]);
  const wanted = rankOf(level);
  let best: string | undefined;
  let bestDistance = Number.POSITIVE_INFINITY;
  for (const candidate of entry.reasoning) {
    const distance = Math.abs(rankOf(candidate) - wanted);
    const tie = distance === bestDistance && best !== undefined && rankOf(candidate) > rankOf(best);
    if (distance < bestDistance || tie) {
      best = candidate;
      bestDistance = distance;
    }
  }
  return best;
}

/** OMP resolves a level through this map before it reaches the wire. */
function effortMapOf(entry: (typeof CATALOG)[number]): Record<string, string> {
  const map: Record<string, string> = {};
  for (const level of ["minimal", "low", "medium", "high", "xhigh", "max"]) {
    const value = thinkingFor(entry.id, level);
    if (value) map[level] = value;
  }
  return map;
}

function modelConfig(entry: (typeof CATALOG)[number]): PlanModelConfig {
  const vision = entry.vision;
  return {
    id: entry.id,
    name: entry.name,
    input: vision ? ["text", "image"] : ["text"],
    cost: entry.cost,
    contextWindow: entry.contextWindow,
    maxTokens: entry.maxOutput ?? MAX_TOKENS,
    reasoning: true,
    // OMP 19.x reads this projection; `thinkingLevelMap` exists only in pi.
    thinking: {
      mode: "effort",
      efforts: entry.reasoning.filter((level) => level !== "none"),
      effortMap: effortMapOf(entry),
    },
    compat: {
      // The API rejects OpenAI's `store` field; OMP adds it for unknown hosts.
      supportsStore: false,
      // Mistral's Chat Completions field is OpenAI's reasoning_effort; a
      // `thinking` field is rejected with 422 extra_forbidden.
      thinkingFormat: "openai",
      supportsReasoningEffort: true,
      maxTokensField: "max_tokens",
      supportsPromptCacheKey: true,
      ...(entry.reasoning.includes("none") ? { reasoningDisableMode: "none-effort" as const } : {}),
      // Mistral streams thinking as typed content parts, not reasoning_content.
      mistralReasoningContentParts: true,
      // The CLI sets this whenever tools ride along; the API ignores it otherwise.
      extraBody: { metadata: vibeMetadata(), parallel_tool_calls: true },
    },
  };
}

function models(): PlanModelConfig[] {
  return CATALOG.map((entry) => modelConfig(entry));
}

export function createPlanProvider(nativeStream?: Parameters<typeof createPlanStream>[0]): PlanProviderConfig {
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
    models: models(),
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
