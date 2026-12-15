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

import { closeSync, fstatSync, openSync, readdirSync, readSync, statSync, unlinkSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import {
  allocateGeneration,
  cacheStoreScope,
  discardPrunedRosters,
  withStoreLock,
  type PruneCandidate,
} from "./cache-store.js";
import { boundedSignal } from "./http.js";
import {
  CACHE_FILE_PATTERN,
  cachedTenantForAccess,
  planBaseUrl,
  planHeaders,
  prunableCacheSiblings,
  replaceCacheFile,
  profileDir,
  scopedCacheFile,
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
const MAX_RESPONSE_BYTES = 2_000_000;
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
const DISCOVERY_BUDGET_MS = 12_000;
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

/** Project reviewed metadata plus live facts into the host's model shape. */
export function modelConfig(
  entry: ReviewedModel,
  live?: LiveCatalogueEntry,
  extraBody: Record<string, unknown> = {},
): PlanModelConfig {
  const reasoning = live?.reasoning ?? entry.reasoning;
  const vision = live?.vision ?? entry.vision;
  const { input, output, cacheRead, cacheWrite } = entry.cost;
  const free = input === 0 && output === 0 && cacheRead === 0 && cacheWrite === 0;
  return {
    id: entry.id,
    name: entry.name,
    input: vision ? ["text", "image"] : ["text"],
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
      // The CLI sets this whenever tools ride along; the API ignores it otherwise.
      extraBody: {
        metadata: extraBody,
        parallel_tool_calls: true,
        ...(live?.temperature !== undefined ? { temperature: live.temperature } : {}),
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
function unpricedModelConfig(entry: LiveCatalogueEntry, extraBody: Record<string, unknown>): PlanModelConfig {
  const reasoning = entry.reasoning;
  return {
    id: entry.id,
    name: entry.name,
    input: entry.vision ? ["text", "image"] : ["text"],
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
      extraBody: {
        metadata: extraBody,
        parallel_tool_calls: true,
        ...(entry.temperature !== undefined ? { temperature: entry.temperature } : {}),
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
  const models: PlanModelConfig[] = [];
  for (const entry of entries) {
    const reviewed = REVIEWED.get(entry.id);
    models.push(reviewed ? modelConfig(reviewed, entry, extraBody) : unpricedModelConfig(entry, extraBody));
  }
  return { models, ids: models.map((model) => model.id) };
}

/** Reviewed rows for the cold-start failure policy; never the union. */
function reviewedSnapshot(extraBody: Record<string, unknown>): CatalogueSnapshot {
  const models = REVIEWED_CATALOG.map((entry) => modelConfig(entry, undefined, extraBody));
  return { models, ids: models.map((model) => model.id) };
}

/** The reviewed enrichment projected as host rows; the documented fallback. */
export function reviewedCatalogue(extraBody: Record<string, unknown> = {}): CatalogueSnapshot {
  return reviewedSnapshot(extraBody);
}

/** Stored rosters carry model facts only; the credential is a filename digest. */
interface StoredRoster {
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

/** Normalized roster writes fit the wire budget; refuse larger local files. */
function readRosterFile(path: string): Partial<StoredRoster> | undefined {
  try {
    // A directory entry can be a device or a pipe; opening one blocks the turn.
    if (!statSync(path).isFile()) return undefined;
    const fd = openSync(path, "r");
    try {
      const stat = fstatSync(fd);
      if (!stat.isFile() || stat.size === 0 || stat.size > MAX_RESPONSE_BYTES) return undefined;
      const bytes = Buffer.allocUnsafe(stat.size + 1);
      let length = 0;
      while (length < bytes.length) {
        const count = readSync(fd, bytes, length, bytes.length - length, null);
        if (count === 0) break;
        length += count;
      }
      // Atomic replacement leaves this descriptor intact. An in-place size
      // change is not a published snapshot.
      if (length !== stat.size) return undefined;
      return JSON.parse(bytes.toString("utf8", 0, length)) as Partial<StoredRoster>;
    } finally {
      closeSync(fd);
    }
  } catch {
    return undefined;
  }
}

function readRoster(path: string): StoredRoster | undefined {
  if (retiredScopes.has(path) || untrustedPaths.has(path)) return undefined;
  try {
    const parsed = readRosterFile(path);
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
  flags: { rejected?: boolean; empty?: boolean; generation: number },
  signal?: AbortSignal,
): Promise<RosterWrite> {
  try {
    const scope = cacheStoreScope(path);
    const candidates: PruneCandidate[] = [];
    const result = await withStoreLock(path, (tx): RosterWrite => {
      // The stored JSON, the durable per-scope row, and the discarded floor
      // are all evidence. The row survives sibling pruning; the JSON covers a
      // store written before that row existed; the floor covers discarded rows.
      const published = Math.max(
        storedGeneration(path),
        tx.published(scope),
        tx.floor(),
      );
      if (published > flags.generation) return "stale";
      const stored: StoredRoster = {
        at: Date.now(),
        entries: entries.slice(0, MAX_ROSTER_ENTRIES),
        generation: flags.generation,
        baseUrl: planBaseUrl(),
        ...(flags.rejected ? { rejected: true } : {}),
        ...(flags.empty ? { empty: true } : {}),
      };
      // A reader in another process may open this file at any moment; replace
      // it atomically rather than truncating the live path.
      replaceCacheFile(path, JSON.stringify(stored));
      tx.record(scope, flags.generation);
      // Record every sibling generation before any unlink. The destructive
      // pass runs in its own transaction so rollback cannot erase evidence.
      for (const sibling of prunableCacheSiblings(path)) {
        const generation = storedGeneration(sibling);
        candidates.push({ path: sibling, scope: cacheStoreScope(sibling), generation });
        tx.record(cacheStoreScope(sibling), generation);
      }
      return "written";
    }, signal);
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
  }
}

/**
 * Only a newer attempt may replace a roster another attempt already wrote for
 * this scope; a slow older reply must not resurrect ids the newer one retired.
 */
async function publishRoster(
  path: string,
  order: number,
  entries: readonly LiveCatalogueEntry[],
  generation: number | undefined,
  signal?: AbortSignal,
): Promise<void> {
  signal?.throwIfAborted();
  const state = scopeState(path);
  if (order <= state.written) return;
  // A rejection or failed write that happened after this attempt is evidence
  // this roster must not land, even when the write-order entry was evicted.
  const retired = retiredScopes.get(path);
  if (retired && order < retired.order) return;
  state.written = order;
  // Without a durable generation this attempt cannot prove it is newer than
  // another process's write; answer live but leave the cache alone.
  if (generation === undefined) return;
  const result = await writeRoster(
    path,
    entries,
    { empty: entries.length === 0, generation },
    signal,
  );
  if (result === "written") retiredScopes.delete(path);
  else if (result === "failed") retireScope(path, order);
  // "busy" and "stale": no newer evidence of our own, and the file's is not
  // ours to discard; leave the roster alone.
}

/** A rejected credential must not keep showing models on a later failure. */
async function retireRoster(
  path: string,
  order: number,
  generation: number | undefined,
  signal?: AbortSignal,
): Promise<void> {
  signal?.throwIfAborted();
  const state = scopeState(path);
  // A newer attempt's success is fresher evidence than this rejection.
  if (order < state.written) return;
  // Persist the tombstone so a later failure or a host-cache hit cannot
  // resurrect the rejected account's ids. If the write cannot land — unusable
  // store or unwritable cache — retire in memory so this process still refuses
  // the old roster.
  state.written = Math.max(state.written, order);
  if (generation === undefined) {
    retireScope(path, order);
    return;
  }
  const result = await writeRoster(path, [], { rejected: true, generation }, signal);
  if (result === "written") retiredScopes.delete(path);
  else if (result !== "stale") retireScope(path, order);
  // "stale": a later stored generation is proof enough; that file wins.
}

/**
 * The live roster for one credential and tenant, if a successful fetch has
 * already written it. The host projection uses this to replace its
 * provider-keyed cache with the current credential's own rows. A legacy file
 * with an empty list and no `empty` marker is not membership: `0.3.0` wrote
 * those on a transient rejection.
 */
export function readScopedRoster(
  apiKey: string,
  tenant: PlanTenant | undefined = cachedTenantForAccess(apiKey),
): StoredRoster | undefined {
  return readRoster(scopedCacheFile(process.env.MISTRAL_VIBE_CATALOG, "mistral-vibe-catalog", apiKey, tenant));
}

/**
 * Any fresh roster of this provider. OMP discovers with one row's key and
 * projects the catalogue for another, and the host cache is provider-keyed, so
 * a per-credential miss must fall back to the provider's newest fetched
 * membership instead of the reviewed floor.
 */
export function readNewestRoster(): StoredRoster | undefined {
  // Same spelling the scoped paths use, so a retirement recorded for one is
  // honoured by the other.
  const base = resolve(process.env.MISTRAL_VIBE_CATALOG?.trim() || join(profileDir(), "mistral-vibe-catalog"));
  const dir = dirname(base);
  const prefix = `${basename(base)}.`;
  let names: string[];
  try {
    names = readdirSync(dir);
  } catch {
    return undefined;
  }
  const newest: Array<{ path: string; at: number }> = [];
  for (const name of names) {
    if (!name.startsWith(prefix) || !CACHE_FILE_PATTERN.test(name)) continue;
    try {
      newest.push({ path: join(dir, name), at: statSync(join(dir, name)).mtimeMs });
    } catch {
      // Vanished between the listing and the stat.
    }
  }
  newest.sort((a, b) => b.at - a.at);
  for (const candidate of newest) {
    const roster = readRoster(candidate.path);
    if (roster !== undefined) return roster;
  }
  return undefined;
}

let lastStatus: CatalogueStatus = { outcome: "unavailable", at: 0, ids: [] };
/** Only the newest discovery attempt may publish status; older replies still return. */
let statusGeneration = 0;

/** The last discovery attempt, for `/mistral-vibe status`; no credentials. */
export function catalogueStatus(): CatalogueStatus {
  return lastStatus;
}

/** Tests and diagnostics only; never printed with a credential value. */
/** Test hook: the number of scopes the in-memory ordering holds. */
export function catalogueBookkeepingSize(): number {
  return Math.max(catalogueScopes.size, retiredScopes.size);
}

export function resetCatalogueState(): void {
  ++statusGeneration;
  lastStatus = { outcome: "unavailable", at: 0, ids: [] };
  catalogueScopes.clear();
  retiredScopes.clear();
  untrustedPaths.clear();
  attemptOrder = 0;
}

function setStatus(
  generation: number,
  outcome: CatalogueOutcome,
  snapshot: CatalogueSnapshot,
  detail?: string,
  rosterAt?: number,
): void {
  if (generation !== statusGeneration) return;
  lastStatus = {
    outcome,
    at: Date.now(),
    ids: snapshot.ids,
    ...(detail ? { detail } : {}),
    ...(rosterAt ? { rosterAt } : {}),
  };
}

/** Read a response without letting it allocate past the cap first. */
async function readBoundedText(response: Response, signal?: AbortSignal): Promise<string> {
  const body = response.body;
  if (!body) return "";
  const reader = body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (; ;) {
      signal?.throwIfAborted();
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > MAX_RESPONSE_BYTES) {
        await reader.cancel().catch(() => { });
        throw new Error("oversized");
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  return Buffer.concat(chunks).toString("utf8");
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
): Promise<PlanModelConfig[]> {
  const generation = ++statusGeneration;
  if (typeof apiKey !== "string" || apiKey === "") {
    setStatus(generation, "missing-credential", { models: [], ids: [] }, "no credential");
    return [];
  }
  signal?.throwIfAborted();
  // Capture identity and cache path before any await: a login or tenant change
  // that lands mid-flight must not redirect this reply to another scope.
  const baseUrl = planBaseUrl();
  const tenant = cachedTenantForAccess(apiKey);
  const cachePath = scopedCacheFile(
    process.env.MISTRAL_VIBE_CATALOG,
    "mistral-vibe-catalog",
    apiKey,
    tenant,
  );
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
  const rosterGeneration = await allocateGeneration(
    cachePath,
    storedGeneration(cachePath),
    signal,
  );
  // Allocation yields; an abort that landed there must stop before the fetch,
  // where a bounded signal is already aborted and may never reject on its own.
  signal?.throwIfAborted();

  let response: Response;
  try {
    response = await doFetch(`${baseUrl}/model-catalog?surface=vibe-code`, {
      headers,
      signal: boundedSignal(signal, DISCOVERY_BUDGET_MS),
    });
  } catch {
    signal?.throwIfAborted();
    return failureRoster(cachePath, extraBody, "unreachable", signal, generation);
  }
  if (response.status === 401 || response.status === 403) {
    await response.body?.cancel().catch(() => { });
    signal?.throwIfAborted();
    await retireRoster(cachePath, rosterOrder, rosterGeneration, signal);
    signal?.throwIfAborted();
    const empty: CatalogueSnapshot = { models: [], ids: [] };
    setStatus(generation, "auth-rejected", empty, `HTTP ${response.status}`);
    return [];
  }
  if (!response.ok) {
    await response.body?.cancel().catch(() => { });
    signal?.throwIfAborted();
    return failureRoster(cachePath, extraBody, `HTTP ${response.status}`, signal, generation);
  }

  let text: string;
  try {
    text = await readBoundedText(response, signal);
  } catch (error) {
    signal?.throwIfAborted();
    return failureRoster(
      cachePath,
      extraBody,
      error instanceof Error && error.message === "oversized" ? "oversized response" : "invalid body",
      signal,
      generation,
    );
  }
  signal?.throwIfAborted();
  let payload: unknown;
  try {
    payload = JSON.parse(text);
  } catch {
    return failureRoster(cachePath, extraBody, "invalid JSON", signal, generation);
  }
  const entries = parseCataloguePayload(payload);
  if (entries === null) return failureRoster(cachePath, extraBody, "not a catalogue", signal, generation);

  const snapshot = catalogueFromLive(entries, extraBody);
  signal?.throwIfAborted();
  await publishRoster(cachePath, rosterOrder, entries, rosterGeneration, signal);
  signal?.throwIfAborted();
  setStatus(generation, snapshot.models.length > 0 ? "live" : "empty", snapshot, undefined, Date.now());
  return snapshot.models;
}

/** Last scoped live roster, else the reviewed rows; both are explicit states. */
function failureRoster(
  cachePath: string,
  extraBody: Record<string, unknown>,
  detail: string,
  signal: AbortSignal | undefined,
  generation: number,
): PlanModelConfig[] {
  signal?.throwIfAborted();
  const stored = readRoster(cachePath);
  // An empty roster answers the moment it was fetched; on a later failure the
  // reviewed floor is better membership than a zero-row live fallback.
  if (stored && stored.entries.length > 0) {
    const snapshot = catalogueFromLive(stored.entries, extraBody);
    signal?.throwIfAborted();
    setStatus(generation, "fallback-live", snapshot, detail, stored.at);
    return snapshot.models;
  }
  const snapshot = reviewedSnapshot(extraBody);
  signal?.throwIfAborted();
  setStatus(generation, "fallback-reviewed", snapshot, detail);
  return snapshot.models;
}
