/**
 * The live Vibe model catalogue, with the reviewed table as enrichment.
 *
 * Vibe's `/model-catalog?surface=vibe-code` response is the membership: an id
 * it omits is gone, and a successful empty response means an empty picker.
 * The reviewed rows here carry what the vendor schema does not — prices and
 * output caps — and are the explicit fallback when no live roster exists yet.
 *
 * A live id with no reviewed price is still registered: zero rates with
 * `pricingStatus: "unknown"` are the honest representation. Stock 19.4.8
 * ignores the field, but its cost readout already treats a zero-rate card as
 * unknown rather than free.
 */

import { renameSync, unlinkSync } from "node:fs";
import { resolve } from "node:path";
import {
  allocateGeneration,
  cacheStoreScope,
  discardPrunedRosters,
  withStoreLock,
  type PruneCandidate,
} from "./cache-store.js";
import { boundedSignal, readBoundedFileJson, readBoundedText } from "./http.js";
import { cachedModelCards } from "./model-cards.js";
import {
  cachedTenantForAccess,
  discardCacheTemp,
  planBaseUrl,
  planHeaders,
  prunableCacheSiblings,
  retryCacheRename,
  scopedCacheFile,
  stageCacheFile,
  STANDARD_BASE,
  type PlanTenant,
} from "./plan.js";

export interface ReviewedModel {
  id: string;
  name: string;
  contextWindow: number;
  vision: boolean;
  cost: { input: number; output: number; cacheRead: number; cacheWrite: number };
  reasoning: string[];
  maxOutput?: number;
}

export interface PlanModelConfig {
  id: string;
  name: string;
  input: ("text" | "image")[];
  imageCountBudget?: number;
  cost: { input: number; output: number; cacheRead: number; cacheWrite: number };
  /** Null asks the host to plan without a known window, rather than guess. */
  contextWindow?: number | null;
  maxTokens?: number | null;
  /** Explicit price state for a row whose rates alone would lie. */
  pricingStatus?: "free" | "included" | "variable" | "unknown";
  reasoning: boolean;
  /** OMP 19.4.1 reads this projection for the picker. */
  thinking?: { mode: "effort"; efforts: string[] };
  compat?: {
    extraBody?: Record<string, unknown>;
    samplingParameters?: readonly ("temperature" | "top_p" | "top_k")[];
    supportsStore?: boolean;
    supportsReasoningEffort?: boolean;
    thinkingFormat?: "openai";
    reasoningDisableMode?: "none-effort";
    maxTokensField?: "max_tokens";
    mistralReasoningContentParts?: boolean;
    reasoningEffortMap?: Record<string, string>;
    /** Use the row's published output cap instead of the host's 64k default. */
    clampOutputToModelMax?: boolean;
  };
}

/** One entry of the vendor's live catalogue, after boundary validation. */
export interface LiveCatalogueEntry {
  id: string;
  name: string;
  contextWindow?: number;
  vision: boolean;
  reasoning?: string[];
  temperature?: number;
}

export interface CatalogueSnapshot {
  models: PlanModelConfig[];
  ids: string[];
}

export type CatalogueOutcome =
  | "live"
  | "empty"
  | "fallback-live"
  | "fallback-reviewed"
  | "auth-rejected"
  | "missing-credential"
  | "unavailable";

export interface CatalogueStatus {
  outcome: CatalogueOutcome;
  at: number;
  ids: string[];
  detail?: string;
  /** When a fallback roster was last fetched successfully. */
  rosterAt?: number;
}

/**
 * The reviewed rows: wire ids and display names, context windows and vision
 * flags from the seat catalogue, reasoning levels from the vendor cards, and
 * list prices from the vendor price list. Only the free tier is zero.
 */
export const REVIEWED_CATALOG: readonly ReviewedModel[] = [
  {
    id: "mistral-large-4-0",
    name: "Mistral Large 4",
    contextWindow: 1_048_576,
    vision: true,
    cost: { input: 0.7, output: 2.1, cacheRead: 0.07, cacheWrite: 0 },
    reasoning: ["low", "medium", "high"],
  },
  {
    id: "mistral-5-0-flash",
    name: "Mistral 5 Flash (Preview)",
    contextWindow: 1_048_576,
    vision: true,
    cost: { input: 0.21, output: 0.60, cacheRead: 0.025, cacheWrite: 0 },
    reasoning: ["low", "high", "max"],
    maxOutput: 256_000,
  },
  {
    id: "mistral-5-0-nano",
    name: "Mistral 5 Nano (Preview)",
    contextWindow: 1_048_576,
    vision: true,
    cost: { input: 0.105, output: 0.30, cacheRead: 0.0125, cacheWrite: 0 },
    reasoning: ["low", "high", "max"],
    maxOutput: 256_000,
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
    reasoning: ["none", "low", "high", "xhigh", "max"],
    maxOutput: 128_000,
  },
];

/** Enrichment length, not live membership; status reads the host's list. */
export const REVIEWED_MODEL_COUNT = REVIEWED_CATALOG.length;

const REVIEWED = new Map(REVIEWED_CATALOG.map((entry) => [entry.id, entry]));


/** The CLI's planning budget for reviewed ids without a published cap. */
const DEFAULT_MAX_OUTPUT = 32_000;

// Vibe's catalog cache lives 30 days; a roster older than this may name retired ids.
const ROSTER_TTL_MS = 30 * 24 * 60 * 60 * 1000;
const MAX_ID_LENGTH = 128;
const MAX_LABEL_LENGTH = 200;
const MAX_CONTEXT = 100_000_000;
const MAX_REASONING_VALUES = 32;
/** A live roster is a handful of rows; cap anything larger on read and parse. */
const MAX_ROSTER_ENTRIES = 256;
/**
 * OMP hard-times a runtime discovery at 15 s but drops the signal it creates
 * (`model-provider-discovery.ts`, `withModelDiscoveryTimeout`), so nothing
 * aborts the socket. Finish first: the rejection is ours and the fetch is
 * actually cancelled, instead of racing the host's timer.
 */
export const DISCOVERY_BUDGET_MS = 12_000;
const ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:@+-]*$/;

/** OMP's ladder, lowest compute first; Mistral's `none` is the lowest. */
const LEVEL_ORDER = ["none", "minimal", "low", "medium", "high", "xhigh", "max"] as const;

function clampEffort(reasoning: readonly string[], level: string): string | undefined {
  if (level === "off") return reasoning.includes("none") ? "none" : undefined;
  if (reasoning.includes(level)) return level;
  const rankOf = (value: string) => LEVEL_ORDER.indexOf(value as (typeof LEVEL_ORDER)[number]);
  const wanted = rankOf(level);
  let best: string | undefined;
  let lowest: string | undefined;
  for (const candidate of reasoning) {
    // `none` is the off state, never a downgrade for a level that asks to think.
    if (candidate === "none") continue;
    const rank = rankOf(candidate);
    if (rank < 0) continue;
    if (lowest === undefined || rank < rankOf(lowest)) lowest = candidate;
    // Round down: never ask for more reasoning than the requested level.
    if (rank <= wanted && (best === undefined || rank > rankOf(best))) best = candidate;
  }
  return best ?? lowest ?? (reasoning.includes("none") ? "none" : undefined);
}

/** Clamp one level against an explicit ladder; no process-wide state. */
export function effortForLadder(reasoning: readonly string[] | undefined, level: string): string | undefined {
  return reasoning ? clampEffort(reasoning, level) : undefined;
}

/**
 * The reviewed fallback clamp. A live request passes its own row's ladder to
 * `shapeRequestBody`, so concurrent credentials never alter each other.
 */
export function thinkingFor(modelId: string, level: string): string | undefined {
  return effortForLadder(REVIEWED.get(modelId)?.reasoning, level);
}

const SERVER_SAMPLED_IDS = new Set([
  "mistral-large-4-0", "mistral-large-4",
  "mistral-5-flash", "mistral-5-0-flash", "mistral-flash-5-0", "mistral-flash-5-0-2",
  "mistral-5-nano", "mistral-5-0-nano", "mistral-nano-5-0", "mistral-nano-5-0-2",
]);

const IMAGE_COUNT_BUDGETS = new Map<string, number>([
  ["deepseek-v4-1-flash-1017", 20],
  ["ministral-8b-2512", 85],
]);

for (const id of SERVER_SAMPLED_IDS) IMAGE_COUNT_BUDGETS.set(id, 100);

/** Project reviewed metadata plus live facts into the host's model shape. */
export function modelConfig(
  entry: ReviewedModel,
  live?: LiveCatalogueEntry,
  extraBody: Record<string, unknown> = {},
  standardBase = STANDARD_BASE.test(planBaseUrl()),
): PlanModelConfig {
  const reasoning = live?.reasoning ?? entry.reasoning;
  const vision = live?.vision ?? entry.vision;
  const serverSampling = standardBase && SERVER_SAMPLED_IDS.has(entry.id);
  const imageCountBudget = standardBase && vision ? IMAGE_COUNT_BUDGETS.get(entry.id) : undefined;
  const { input, output, cacheRead, cacheWrite } = entry.cost;
  const free = input === 0 && output === 0 && cacheRead === 0 && cacheWrite === 0;
  return {
    id: entry.id,
    name: entry.name,
    input: vision ? ["text", "image"] : ["text"],
    ...(imageCountBudget === undefined ? {} : { imageCountBudget }),
    cost: entry.cost,
    contextWindow: live?.contextWindow ?? entry.contextWindow,
    maxTokens: entry.maxOutput ?? DEFAULT_MAX_OUTPUT,
    ...(free ? { pricingStatus: "free" as const } : {}),
    reasoning: true,
    // OMP 19.x reads this projection; `thinkingLevelMap` exists only in pi.
    // The ladder is the vendor's own list. OMP clamps an unserved level down to
    // the nearest lower tier itself (catalog/model-thinking.ts), so no effort
    // map is needed and the picker shows exactly what the vendor publishes.
    thinking: {
      mode: "effort",
      efforts: reasoning.filter((level) => level !== "none"),
    },
    compat: {
      // The API rejects OpenAI's `store` field; OMP adds it for unknown hosts.
      supportsStore: false,
      // Mistral's Chat Completions field is OpenAI's reasoning_effort; a
      // `thinking` field is rejected with 422 extra_forbidden.
      thinkingFormat: "openai",
      supportsReasoningEffort: true,
      maxTokensField: "max_tokens",
      ...(reasoning.includes("none") ? { reasoningDisableMode: "none-effort" as const } : {}),
      // Mistral streams thinking as typed content parts, not reasoning_content.
      mistralReasoningContentParts: true,
      // Preserve reviewed output policy instead of imposing the host's generic
      // 64k ceiling on an explicit request, including published 128k caps.
      clampOutputToModelMax: true,
      ...(serverSampling ? { samplingParameters: [] } : {}),
      extraBody: {
        metadata: extraBody,
        ...(!serverSampling && live?.temperature !== undefined ? { temperature: live.temperature } : {}),
      },
    },
  };
}

/** A validated numeric context window, or undefined when the catalogue is silent. */
function contextWindowOf(value: unknown): number | undefined {
  return Number.isInteger(value) && (value as number) > 0 && (value as number) <= MAX_CONTEXT
    ? (value as number)
    : undefined;
}

function catalogueTemperature(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 && value <= 1.5
    ? value
    : undefined;
}

/** Validated wire reasoning values; empty or malformed becomes "client decides". */
function reasoningOf(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const levels: string[] = [];
  for (const raw of value.slice(0, MAX_REASONING_VALUES)) {
    if (typeof raw !== "string") continue;
    const level = raw.trim().toLowerCase();
    if (level === "" || levels.includes(level)) continue;
    // Only OMP's own vocabulary may reach the row. An unknown vendor value
    // would show in the picker and be sent verbatim, which the API rejects.
    if (!LEVEL_ORDER.includes(level as (typeof LEVEL_ORDER)[number])) continue;
    levels.push(level);
  }
  // OMP clamps by walking this list in order (`catalog/model-thinking.ts`),
  // so a ladder that arrives out of order would round to the wrong tier.
  const rank = (level: string) => LEVEL_ORDER.indexOf(level as (typeof LEVEL_ORDER)[number]);
  levels.sort((a, b) => rank(a) - rank(b));
  return levels.length > 0 ? levels : undefined;
}

/** Apply Vibe's own runnability rules, then validate the fields OMP consumes. */
type EntryClassification =
  | { kind: "entry"; entry: LiveCatalogueEntry }
  | { kind: "ineligible" }
  | { kind: "malformed" };

function classifyLiveEntry(raw: unknown): EntryClassification {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return { kind: "malformed" };
  const entry = raw as Record<string, unknown>;
  const id = typeof entry.id === "string" ? entry.id.trim() : "";
  const label = typeof entry.label === "string" ? entry.label.trim() : "";
  if (id === "" || id.length > MAX_ID_LENGTH || !ID_PATTERN.test(id)) return { kind: "malformed" };
  if (label === "" || label.length > MAX_LABEL_LENGTH) return { kind: "malformed" };
  if (entry.capabilities !== undefined && entry.capabilities !== null) {
    if (typeof entry.capabilities !== "object" || Array.isArray(entry.capabilities)) {
      return { kind: "malformed" };
    }
  }
  const contextWindow =
    entry.max_context_length === undefined || entry.max_context_length === null
      ? undefined
      : contextWindowOf(entry.max_context_length);
  if (entry.max_context_length !== undefined && entry.max_context_length !== null && contextWindow === undefined) {
    return { kind: "malformed" };
  }

  const capabilities =
    typeof entry.capabilities === "object" && entry.capabilities !== null
      ? (entry.capabilities as Record<string, unknown>)
      : {};
  // Valid but not runnable here: no tool calls, another provider's model, or
  // a plan lock this client cannot upsell.
  if (capabilities.function_calling !== true) return { kind: "ineligible" };
  if (entry.provider !== undefined && entry.provider !== null && entry.provider !== "mistral") {
    return { kind: "ineligible" };
  }
  if (entry.requires !== undefined && entry.requires !== null) return { kind: "ineligible" };

  const parameters =
    typeof entry.parameters === "object" && entry.parameters !== null
      ? (entry.parameters as Record<string, unknown>)
      : {};
  return {
    kind: "entry",
    entry: {
      id,
      name: label,
      contextWindow,
      vision: capabilities.vision === true,
      reasoning: reasoningOf(parameters.reasoning),
      temperature: catalogueTemperature(parameters.temperature),
    },
  };
}

/**
 * Parse a `/model-catalog` body. `null` means the payload is not a catalogue
 * (a failure); an empty array is a successful empty catalogue.
 */
export function parseCataloguePayload(payload: unknown): LiveCatalogueEntry[] | null {
  if (typeof payload !== "object" || payload === null || Array.isArray(payload)) return null;
  const rawModels = (payload as Record<string, unknown>).models;
  if (!Array.isArray(rawModels)) return null;
  const entries: LiveCatalogueEntry[] = [];
  let malformed = 0;
  for (const raw of rawModels) {
    const result = classifyLiveEntry(raw);
    // Vibe's own schema tolerates one bad entry: skip it, keep the roster.
    if (result.kind === "entry") entries.push(result.entry);
    else if (result.kind === "malformed") malformed += 1;
    if (entries.length >= MAX_ROSTER_ENTRIES) break;
  }
  // Every row unreadable is a schema change, not a vendor saying "no models":
  // fail the fetch so the reviewed floor stands in instead of an empty picker.
  if (rawModels.length > 0 && entries.length === 0 && malformed === rawModels.length) return null;
  return entries;
}

/** A live id with no reviewed price: vendor facts, explicit unknown pricing. */
function unpricedModelConfig(entry: LiveCatalogueEntry, extraBody: Record<string, unknown>, standardBase: boolean): PlanModelConfig {
  const reasoning = entry.reasoning;
  const serverSampling = standardBase && SERVER_SAMPLED_IDS.has(entry.id);
  const imageCountBudget = standardBase && entry.vision ? IMAGE_COUNT_BUDGETS.get(entry.id) : undefined;
  return {
    id: entry.id,
    name: entry.name,
    input: entry.vision ? ["text", "image"] : ["text"],
    ...(imageCountBudget === undefined ? {} : { imageCountBudget }),
    // Stock 19.4.8 treats a zero-rate card without `pricingStatus` as unknown.
    // The explicit field is harmless there and truthful on a patched host.
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    // No reviewed fact and no live window: null lets the host plan without
    // inventing a limit. The modifier restamps pricingStatus after the host
    // drops it.
    contextWindow: entry.contextWindow ?? null,
    maxTokens: null,
    pricingStatus: "unknown",
    reasoning: reasoning !== undefined,
    ...(reasoning
      ? {
        thinking: {
          mode: "effort" as const,
          efforts: reasoning.filter((level) => level !== "none"),
        },
      }
      : {}),
    compat: {
      supportsStore: false,
      thinkingFormat: "openai",
      supportsReasoningEffort: reasoning !== undefined,
      maxTokensField: "max_tokens",
      ...(reasoning?.includes("none") ? { reasoningDisableMode: "none-effort" as const } : {}),
      mistralReasoningContentParts: true,
      ...(serverSampling ? { samplingParameters: [] } : {}),
      extraBody: {
        metadata: extraBody,
        ...(!serverSampling && entry.temperature !== undefined ? { temperature: entry.temperature } : {}),
      },
    },
  };
}

/**
 * Successful membership is the live roster. A reviewed id keeps its reviewed
 * price and display name; an unreviewed id is registered with zero rates and
 * an explicit unknown pricing state.
 */
export function catalogueFromLive(
  entries: readonly LiveCatalogueEntry[],
  extraBody: Record<string, unknown> = {},
): CatalogueSnapshot {
  const standardBase = STANDARD_BASE.test(planBaseUrl());
  const models: PlanModelConfig[] = [];
  for (const entry of entries) {
    const reviewed = REVIEWED.get(entry.id);
    models.push(reviewed
      ? modelConfig(reviewed, entry, extraBody, standardBase)
      : unpricedModelConfig(entry, extraBody, standardBase));
  }
  return { models, ids: models.map((model) => model.id) };
}

/** Public facts enrich live membership; reviewed policy always wins. */
export function applyModelCards(models: PlanModelConfig[], baseUrl: string): void {
  if (!models.some(({ id }) => !REVIEWED.has(id))) return;
  const cards = cachedModelCards(baseUrl);
  for (const model of models) {
    if (REVIEWED.has(model.id)) continue;
    const card = cards.get(model.id);
    if (card?.cost) {
      model.cost = { ...card.cost };
      delete model.pricingStatus;
    }
    if (card?.maxOutput && (model.contextWindow == null || card.maxOutput <= model.contextWindow)) {
      model.maxTokens = card.maxOutput;
      model.compat = { ...model.compat, clampOutputToModelMax: true };
    }
  }
}

/** Reviewed rows for the cold-start failure policy; never the union. */
function reviewedSnapshot(extraBody: Record<string, unknown>): CatalogueSnapshot {
  const standardBase = STANDARD_BASE.test(planBaseUrl());
  const models = REVIEWED_CATALOG.map((entry) => modelConfig(entry, undefined, extraBody, standardBase));
  return { models, ids: models.map((model) => model.id) };
}

/** The reviewed enrichment projected as host rows; the documented fallback. */
export function reviewedCatalogue(extraBody: Record<string, unknown> = {}): CatalogueSnapshot {
  return reviewedSnapshot(extraBody);
}

/** Stored rosters carry model facts only; the credential is a filename digest. */
export interface StoredRoster {
  at: number;
  entries: LiveCatalogueEntry[];
  /** The API origin that answered; absent on files written before this field. */
  baseUrl?: string;
  /** Durable attempt order; absent on files written before the SQLite store. */
  generation?: number;
  /** An auth rejection is a tombstone, never membership. */
  rejected?: boolean;
  /** The vendor answered with no ids; distinct from a legacy empty file. */
  empty?: boolean;
}

function readRosterFile(path: string): Partial<StoredRoster> | undefined {
  return readBoundedFileJson<Partial<StoredRoster>>(path);
}
function readRoster(path: string): StoredRoster | undefined {
  const parsed = readRosterFile(path);
  const state = catalogueScopes.get(path);
  const fallback = state?.volatile;
  if (fallback && ((parsed?.generation ?? 0) >= (fallback.generation ?? Infinity)
    || (parsed?.rejected === true && (fallback.generation === undefined || !Number.isFinite(parsed.generation)))
    || fallback.baseUrl !== planBaseUrl() || fallback.at > Date.now() || Date.now() - fallback.at > ROSTER_TTL_MS)) {
    state.volatile = undefined;
  }
  if (retiredScopes.has(path) || untrustedPaths.has(path)) return state?.volatile;
  const disk = validateRoster(parsed);
  if (state?.volatile?.generation !== undefined) return state.volatile;
  if (disk && state) state.volatile = undefined;
  return disk ?? state?.volatile;
}

function validateRoster(parsed: Partial<StoredRoster> | undefined): StoredRoster | undefined {
  try {
    if (!parsed) return undefined;
    if (parsed.rejected === true) return undefined;
    // A roster fetched from another API origin describes another seat's models.
    if (parsed.baseUrl !== undefined && parsed.baseUrl !== planBaseUrl()) return undefined;
    if (!Number.isFinite(parsed.at) || !Array.isArray(parsed.entries)) return undefined;
    // A future stamp would otherwise never age out after a clock rollback.
    if ((parsed.at as number) > Date.now()) return undefined;
    if (Date.now() - (parsed.at as number) > ROSTER_TTL_MS) return undefined;
    const entries: LiveCatalogueEntry[] = [];
    for (const raw of parsed.entries.slice(0, MAX_ROSTER_ENTRIES)) {
      if (typeof raw !== "object" || raw === null) continue;
      const entry = raw as Partial<LiveCatalogueEntry>;
      if (typeof entry.id !== "string" || typeof entry.name !== "string") continue;
      if (entry.id.length > MAX_ID_LENGTH || !ID_PATTERN.test(entry.id)) continue;
      if (entry.name === "" || entry.name.length > MAX_LABEL_LENGTH) continue;
      if (
        entry.contextWindow !== undefined &&
        entry.contextWindow !== null &&
        contextWindowOf(entry.contextWindow) === undefined
      ) {
        continue;
      }
      const contextWindow = entry.contextWindow === null ? undefined : contextWindowOf(entry.contextWindow);
      const reasoning = reasoningOf(entry.reasoning);
      entries.push({
        id: entry.id,
        name: entry.name,
        contextWindow,
        vision: entry.vision === true,
        reasoning,
        temperature: catalogueTemperature(entry.temperature),
      });
    }
    if (entries.length === 0 && parsed.empty !== true) return undefined;
    return {
      at: parsed.at as number,
      entries,
      ...(parsed.empty === true ? { empty: true } : {}),
      ...(typeof parsed.generation === "number" && Number.isFinite(parsed.generation)
        ? { generation: parsed.generation }
        : {}),
    };
  } catch {
    return undefined;
  }
}

type RosterWrite = "written" | "stale" | "busy" | "failed";

/** One rotation mints one scope; the bookkeeping must not grow with them. */
const MAX_CATALOGUE_SCOPES = 64;

/**
 * The newest attempt order that reached one scope. The order comes from a
 * process-wide counter, so an attempt's value stays comparable after its scope
 * entry is evicted; the durable generation is what peers compare.
 */
interface ScopeState {
  written: number;
  volatile?: StoredRoster;
  status?: { order: number; value: CatalogueStatus };
}

const catalogueScopes = new Map<string, ScopeState>();
/**
 * Scopes whose cached roster this process must never serve again, with the
 * attempt order that proved it. The order has to outlive the scope's ordering
 * entry: a rejection that could not be persisted is still newer evidence than
 * an in-flight reply whose write-order entry was evicted.
 */
const retiredScopes = new Map<string, { order: number }>();
/**
 * A retirement that could not remove its file makes only that file suspect, so
 * one account's locked file cannot blank every account's membership.
 */
const untrustedPaths = new Set<string>();
let attemptOrder = 0;
let resetOrder = 0;

function boundScopes(): void {
  while (catalogueScopes.size > MAX_CATALOGUE_SCOPES) {
    const oldest = catalogueScopes.keys().next().value;
    if (oldest === undefined) break;
    catalogueScopes.delete(oldest);
  }
}

function scopeState(path: string): ScopeState {
  let state = catalogueScopes.get(path);
  if (!state) {
    state = { written: 0 };
    catalogueScopes.set(path, state);
    boundScopes();
  }
  return state;
}


/**
 * Remember that a scope's file must not be served, and from which attempt
 * order on. Eviction is safe: the file it guarded is removed first, and a file
 * that cannot be removed makes the whole cache untrusted rather than letting
 * an old roster return.
 */
function retireScope(path: string, order: number): void {
  const prior = retiredScopes.get(path)?.order ?? 0;
  retiredScopes.delete(path);
  retiredScopes.set(path, { order: Math.max(prior, order) });
  while (retiredScopes.size > MAX_CATALOGUE_SCOPES) {
    const oldest = retiredScopes.keys().next().value;
    if (oldest === undefined) break;
    retiredScopes.delete(oldest);
    untrustedPaths.delete(oldest);
    try {
      unlinkSync(oldest);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") untrustedPaths.add(oldest);
    }
  }
}

/** The durable attempt order already on disk, or 0 for a pre-store file. */
function storedGeneration(path: string): number {
  const generation = readRosterFile(path)?.generation;
  return typeof generation === "number" && Number.isFinite(generation) ? generation : 0;
}

async function writeRoster(
  path: string,
  entries: readonly LiveCatalogueEntry[],
  flags: { rejected?: boolean; empty?: boolean; generation: number; baseUrl: string; at: number },
  signal?: AbortSignal,
): Promise<RosterWrite> {
  let temp: string | undefined;
  try {
    const scope = cacheStoreScope(path);
    const stored: StoredRoster = {
      entries: entries.slice(0, MAX_ROSTER_ENTRIES),
      ...flags,
    };
    temp = await stageCacheFile(path, JSON.stringify(stored));
    const prepared = temp;
    const candidates: PruneCandidate[] = prunableCacheSiblings(path).map((sibling) => ({
      path: sibling, scope: cacheStoreScope(sibling), generation: storedGeneration(sibling),
    }));
    const result = await retryCacheRename(() => withStoreLock(path, (tx): RosterWrite => {
      const published = Math.max(storedGeneration(path), tx.published(scope), tx.floor());
      if (published > flags.generation) return "stale";
      renameSync(prepared, path);
      tx.record(scope, flags.generation);
      // Commit discard evidence before a separate transaction can unlink files.
      for (const candidate of candidates) tx.record(candidate.scope, candidate.generation);
      return "written";
    }, signal), signal);
    if (result !== "written") return result ?? "busy";
    try {
      await discardPrunedRosters(path, candidates, storedGeneration, signal);
    } catch (error) {
      signal?.throwIfAborted();
      // Evidence is already durable; a failed unlink is housekeeping only.
    }
    return "written";
  } catch (error) {
    // Cancellation publishes nothing; do not misreport it as a failed write.
    signal?.throwIfAborted();
    // A live roster is valid even when the convenience cache is unwritable.
    return "failed";
  } finally {
    if (temp) discardCacheTemp(temp);
  }
}

/**
 * Only a newer attempt may replace a roster another attempt already wrote for
 * this scope; a slow older reply must not resurrect ids the newer one retired.
 */
async function publishRoster(
  path: string,
  order: number,
  roster: StoredRoster & { baseUrl: string },
  allocation: number | "failed" | undefined,
  diskBefore: number,
  signal?: AbortSignal,
): Promise<void> {
  signal?.throwIfAborted();
  if (order <= resetOrder) return;
  const state = scopeState(path);
  if (order <= state.written) return;
  // A rejection or failed write that happened after this attempt is evidence
  // this roster must not land, even when the write-order entry was evicted.
  const retired = retiredScopes.get(path);
  if (retired && order < retired.order) return;
  state.written = order;
  const { entries, at, empty, generation, baseUrl } = roster;
  const result = generation === undefined ? allocation === "failed" ? "failed" : "busy" : await writeRoster(
    path, entries, { at, empty, generation, baseUrl }, signal,
  );
  signal?.throwIfAborted();
  if (order <= resetOrder || catalogueScopes.get(path) !== state || order !== state.written) return;
  if (result === "written") {
    retiredScopes.delete(path);
    untrustedPaths.delete(path);
    state.volatile = undefined;
  } else if (result === "failed") {
    if (generation !== undefined) {
      const scope = cacheStoreScope(path);
      let current = false;
      await withStoreLock(path, (tx) => {
        current = Math.max(tx.published(scope), tx.floor()) <= generation;
      }, signal).catch(() => { });
      signal?.throwIfAborted();
      if (!current || order <= resetOrder || catalogueScopes.get(path) !== state || order !== state.written) return;
    }
    const disk = readRosterFile(path);
    const diskGeneration = disk?.generation ?? 0;
    if (generation === undefined
      ? disk?.rejected !== true && diskGeneration <= diskBefore && !validateRoster(disk)
      : diskGeneration < generation && (disk?.rejected !== true || Number.isFinite(disk.generation))) {
      state.volatile = roster;
    }
  }
}

/** A rejected credential must not keep showing models on a later failure. */
async function retireRoster(
  path: string,
  order: number,
  generation: number | undefined,
  baseUrl: string,
  signal?: AbortSignal,
): Promise<void> {
  signal?.throwIfAborted();
  const state = scopeState(path);
  // A newer attempt's success is fresher evidence than this rejection.
  if (order <= resetOrder || order < state.written) return;
  state.volatile = undefined;
  // Persist the tombstone so a later failure or a host-cache hit cannot
  // resurrect the rejected account's ids. If the write cannot land — unusable
  // store or unwritable cache — retire in memory so this process still refuses
  // the old roster.
  state.written = Math.max(state.written, order);
  if (generation === undefined) {
    retireScope(path, order);
    return;
  }
  const result = await writeRoster(path, [], { rejected: true, generation, baseUrl, at: Date.now() }, signal);
  if (order <= resetOrder || catalogueScopes.get(path) !== state || order !== state.written) return;
  if (result === "written") retiredScopes.delete(path);
  else if (result !== "stale") retireScope(path, order);
  // "stale": a later stored generation is proof enough; that file wins.
}

export function rosterPath(apiKey: string, tenant: PlanTenant | undefined): string {
  return resolve(scopedCacheFile(process.env.MISTRAL_VIBE_CATALOG, "mistral-vibe-catalog", apiKey, tenant));
}

export function readScopedRoster(
  apiKey: string,
  tenant: PlanTenant | null | undefined = cachedTenantForAccess(apiKey),
): StoredRoster | undefined {
  const roster = readRoster(rosterPath(apiKey, tenant ?? undefined));
  return roster?.entries.length || roster?.empty === true ? roster : undefined;
}

export function catalogueStatus(
  apiKey?: string,
  tenant: PlanTenant | null | undefined = apiKey ? cachedTenantForAccess(apiKey) : undefined,
): CatalogueStatus {
  if (!apiKey) return { outcome: "missing-credential", at: 0, ids: [] };
  const path = rosterPath(apiKey, tenant ?? undefined);
  const status = catalogueScopes.get(path)?.status?.value;
  if (status) return status;
  const stored = readRoster(path);
  if (stored && (stored.entries.length || stored.empty === true)) {
    return { outcome: "fallback-live", at: stored.at, rosterAt: stored.at, ids: stored.entries.map((entry) => entry.id) };
  }
  const disk = readRosterFile(path);
  if (retiredScopes.has(path) || disk?.rejected === true) {
    const at = disk?.at;
    return { outcome: "auth-rejected", at: typeof at === "number" && at <= Date.now() ? at : 0, ids: [] };
  }
  return { outcome: "unavailable", at: 0, ids: [] };
}

/** Tests and diagnostics only; never printed with a credential value. */
/** Test hook: the number of scopes the in-memory ordering holds. */
export function catalogueBookkeepingSize(): number {
  return Math.max(catalogueScopes.size, retiredScopes.size);
}

export function resetCatalogueState(): void {
  resetOrder = attemptOrder;
  catalogueScopes.clear();
  retiredScopes.clear();
  untrustedPaths.clear();
}

function setStatus(
  path: string,
  order: number,
  outcome: CatalogueOutcome,
  snapshot: CatalogueSnapshot,
  detail?: string,
  rosterAt?: number,
): void {
  if (order <= resetOrder || order < (retiredScopes.get(path)?.order ?? 0)) return;
  const state = scopeState(path);
  if (order < state.written || order < (state.status?.order ?? 0)) return;
  state.status = {
    order,
    value: {
      outcome,
      at: Date.now(),
      ids: snapshot.ids,
      ...(detail ? { detail } : {}),
      ...(rosterAt ? { rosterAt } : {}),
    },
  };
}

/**
 * Fetch the live catalogue. Network, HTTP, and parse failures fall back to the
 * last usable roster stored for this exact profile, base URL, credential, and
 * tenant; with none, the reviewed rows stand in. Authentication rejection
 * persists an explicit tombstone and returns an empty roster instead: a
 * revoked credential must not keep showing models, and the tombstone is never
 * served as membership. A cancellation publishes nothing.
 */
export async function fetchLiveCatalogue(
  apiKey: string | undefined,
  extraBody: Record<string, unknown> = {},
  doFetch: typeof fetch = fetch,
  signal?: AbortSignal,
  tenant: PlanTenant | null | undefined = apiKey ? cachedTenantForAccess(apiKey) : undefined,
): Promise<PlanModelConfig[]> {
  if (!apiKey) return [];
  signal?.throwIfAborted();
  const started = performance.now();
  // Capture identity and cache path before any await: a login or tenant change
  // that lands mid-flight must not redirect this reply to another scope.
  const baseUrl = planBaseUrl();
  const cachePath = rosterPath(apiKey, tenant ?? undefined);
  const headers: Record<string, string> = {
    authorization: `Bearer ${apiKey}`,
    accept: "application/json",
  };
  if (tenant) Object.assign(headers, planHeaders(tenant));
  // The local order keeps this process's attempts comparable after eviction;
  // the durable generation is what another process compares against.
  const rosterOrder = ++attemptOrder;
  // Allocated before the request, so a slow attempt keeps the older number.
  // Contention retries on a timer, so the event loop and cancel keep running.
  const diskBefore = storedGeneration(cachePath);
  const allocation = await allocateGeneration(cachePath, diskBefore, signal);
  const rosterGeneration = typeof allocation === "number" ? allocation : undefined;
  // Allocation yields; an abort that landed there must stop before the fetch,
  // where a bounded signal is already aborted and may never reject on its own.
  signal?.throwIfAborted();

  const seatSignal = boundedSignal(signal, Math.max(1, Math.floor(DISCOVERY_BUDGET_MS - (performance.now() - started))));
  let response: Response;
  try {
    response = await doFetch(`${baseUrl}/model-catalog?surface=vibe-code`, {
      headers,
      redirect: "error",
      signal: seatSignal,
    });
    seatSignal.throwIfAborted();
  } catch {
    signal?.throwIfAborted();
    return failureRoster(cachePath, extraBody, "unreachable", signal, rosterOrder);
  }
  if (response.status === 401 || response.status === 403) {
    await response.body?.cancel().catch(() => { });
    signal?.throwIfAborted();
    await retireRoster(cachePath, rosterOrder, rosterGeneration, baseUrl, signal);
    signal?.throwIfAborted();
    const empty: CatalogueSnapshot = { models: [], ids: [] };
    setStatus(cachePath, rosterOrder, "auth-rejected", empty, `HTTP ${response.status}`);
    return [];
  }
  if (!response.ok) {
    await response.body?.cancel().catch(() => { });
    signal?.throwIfAborted();
    return failureRoster(cachePath, extraBody, `HTTP ${response.status}`, signal, rosterOrder);
  }

  let text: string;
  try {
    text = await readBoundedText(response, seatSignal);
  } catch (error) {
    signal?.throwIfAborted();
    return failureRoster(
      cachePath,
      extraBody,
      error instanceof Error && error.message === "oversized" ? "oversized response" : "invalid body",
      signal,
      rosterOrder,
    );
  }
  signal?.throwIfAborted();
  let payload: unknown;
  try {
    payload = JSON.parse(text);
  } catch {
    return failureRoster(cachePath, extraBody, "invalid JSON", signal, rosterOrder);
  }
  const entries = parseCataloguePayload(payload);
  if (entries === null) return failureRoster(cachePath, extraBody, "not a catalogue", signal, rosterOrder);

  const snapshot = catalogueFromLive(entries, extraBody);
  signal?.throwIfAborted();
  const at = Date.now();
  await publishRoster(cachePath, rosterOrder, {
    at, entries, generation: rosterGeneration, baseUrl, empty: entries.length === 0,
  }, allocation, diskBefore, signal);
  signal?.throwIfAborted();
  setStatus(cachePath, rosterOrder, snapshot.models.length > 0 ? "live" : "empty", snapshot, undefined, at);
  return snapshot.models;
}

/** Last scoped live roster, else the reviewed rows; both are explicit states. */
function failureRoster(
  cachePath: string,
  extraBody: Record<string, unknown>,
  detail: string,
  signal: AbortSignal | undefined,
  order: number,
): PlanModelConfig[] {
  signal?.throwIfAborted();
  const stored = readRoster(cachePath);
  if (stored && (stored.entries.length > 0 || stored.empty === true)) {
    const snapshot = catalogueFromLive(stored.entries, extraBody);
    setStatus(cachePath, order, "fallback-live", snapshot, detail, stored.at);
    return snapshot.models;
  }
  const snapshot = reviewedSnapshot(extraBody);
  setStatus(cachePath, order, "fallback-reviewed", snapshot, detail);
  return snapshot.models;
}
