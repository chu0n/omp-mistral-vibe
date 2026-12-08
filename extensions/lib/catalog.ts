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

import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { boundedSignal } from "./http.js";
import {
  cachedTenantForAccess,
  planBaseUrl,
  planHeaders,
  pruneCacheSiblings,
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
  };
}

/** One entry of the vendor's live catalogue, after boundary validation. */
export interface LiveCatalogueEntry {
  id: string;
  name: string;
  contextWindow?: number;
  vision: boolean;
  reasoning?: string[];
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
      // The CLI sets this whenever tools ride along; the API ignores it otherwise.
      extraBody: { metadata: extraBody, parallel_tool_calls: true },
    },
  };
}

/** A validated numeric context window, or undefined when the catalogue is silent. */
function contextWindowOf(value: unknown): number | undefined {
  return Number.isInteger(value) && (value as number) > 0 && (value as number) <= MAX_CONTEXT
    ? (value as number)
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
      extraBody: { metadata: extraBody, parallel_tool_calls: true },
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
  /** When the attempt that wrote this file started; orders attempts across processes. */
  startedAt?: number;
  /** An auth rejection is a tombstone, never membership. */
  rejected?: boolean;
  /** The vendor answered with no ids; distinct from a legacy empty file. */
  empty?: boolean;
}

function readRoster(path: string): StoredRoster | undefined {
  if (retiredRosters.has(path)) return undefined;
  try {
    const parsed = JSON.parse(readFileSync(path, "utf8")) as Partial<StoredRoster>;
    if (parsed.rejected === true) return undefined;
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
      });
    }
    return { at: parsed.at as number, entries, ...(parsed.empty === true ? { empty: true } : {}) };
  } catch {
    return undefined;
  }
}

type RosterWrite = "written" | "stale" | "failed";

/** One rotation mints one scope; the bookkeeping must not grow with them. */
const MAX_CATALOGUE_SCOPES = 64;

function boundScope(store: Map<string, number> | Set<string>): void {
  while (store.size > MAX_CATALOGUE_SCOPES) {
    const oldest = store.keys().next().value;
    if (oldest === undefined) break;
    store.delete(oldest);
  }
}

/** The attempt stamp already on disk, or 0 for a file written before stamps. */
function storedStamp(path: string): number {
  try {
    const parsed = JSON.parse(readFileSync(path, "utf8")) as Partial<StoredRoster>;
    return typeof parsed.startedAt === "number" && Number.isFinite(parsed.startedAt) ? parsed.startedAt : 0;
  } catch {
    return 0;
  }
}

function writeRoster(
  path: string,
  entries: readonly LiveCatalogueEntry[],
  flags: { rejected?: boolean; empty?: boolean; startedAt: number },
): RosterWrite {
  try {
    // Another process shares this scope. An attempt that started earlier must
    // not replace the file a later attempt owns, even if it lands last.
    if (storedStamp(path) > flags.startedAt) return "stale";
    mkdirSync(dirname(path), { recursive: true });
    const stored: StoredRoster = {
      at: Date.now(),
      entries: entries.slice(0, MAX_ROSTER_ENTRIES),
      startedAt: flags.startedAt,
      ...(flags.rejected ? { rejected: true } : {}),
      ...(flags.empty ? { empty: true } : {}),
    };
    // A second process may read this file at any moment; rename, never truncate.
    const temp = `${path}.${process.pid}.tmp`;
    writeFileSync(temp, JSON.stringify(stored), { mode: 0o600 });
    renameSync(temp, path);
    pruneCacheSiblings(path);
    return "written";
  } catch {
    // A live roster is valid even when the convenience cache is unwritable.
    return "failed";
  }
}

/**
 * Only a newer attempt may replace a roster another attempt already wrote for
 * this scope; a slow older reply must not resurrect ids the newer one retired.
 */
function publishRoster(
  path: string,
  order: number,
  entries: readonly LiveCatalogueEntry[],
  startedAt: number,
): void {
  if (order <= (rosterWrites.get(path) ?? 0)) return;
  rosterWrites.set(path, order);
  boundScope(rosterWrites);
  const result = writeRoster(path, entries, { empty: entries.length === 0, startedAt });
  if (result === "written") retiredRosters.delete(path);
  else if (result === "failed") {
    retiredRosters.add(path);
    boundScope(retiredRosters);
  }
  // "stale": a later attempt in another process owns the file; leave it alone.
}

/** A rejected credential must not keep showing models on a later failure. */
function retireRoster(path: string, order: number, startedAt: number): void {
  const written = rosterWrites.get(path) ?? 0;
  // A newer attempt's success is fresher evidence than this rejection.
  if (order < written) return;
  // Persist the tombstone so a later failure or a host-cache hit cannot
  // resurrect the rejected account's ids. If the cache is unwritable, keep the
  // retirement in memory so this process still refuses the stale roster.
  rosterWrites.set(path, Math.max(written, order));
  boundScope(rosterWrites);
  const result = writeRoster(path, [], { rejected: true, startedAt });
  if (result === "written") retiredRosters.delete(path);
  else if (result === "failed") {
    retiredRosters.add(path);
    boundScope(retiredRosters);
  }
  // "stale": this rejection started before a later attempt; that file wins.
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

let lastStatus: CatalogueStatus = { outcome: "unavailable", at: 0, ids: [] };
/** Only the newest discovery attempt may publish status; older replies still return. */
let statusGeneration = 0;
/** Per-scope attempt order and the newest order that actually wrote a roster. */
const rosterAttempts = new Map<string, number>();
const rosterWrites = new Map<string, number>();
const retiredRosters = new Set<string>();

/** The last discovery attempt, for `/mistral-vibe status`; no credentials. */
export function catalogueStatus(): CatalogueStatus {
  return lastStatus;
}

/** Tests and diagnostics only; never printed with a credential value. */
/** Test hook: the number of scopes the in-memory ordering holds. */
export function catalogueBookkeepingSize(): number {
  return Math.max(rosterAttempts.size, rosterWrites.size, retiredRosters.size);
}

export function resetCatalogueState(): void {
  ++statusGeneration;
  lastStatus = { outcome: "unavailable", at: 0, ids: [] };
  rosterAttempts.clear();
  rosterWrites.clear();
  retiredRosters.clear();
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
    for (;;) {
      signal?.throwIfAborted();
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > MAX_RESPONSE_BYTES) {
        await reader.cancel().catch(() => {});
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
  const rosterOrder = (rosterAttempts.get(cachePath) ?? 0) + 1;
  rosterAttempts.set(cachePath, rosterOrder);
  boundScope(rosterAttempts);
  // Attempt start, not write time: the file must know which evidence is newer.
  const startedAt = Date.now();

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
    await response.body?.cancel().catch(() => {});
    signal?.throwIfAborted();
    retireRoster(cachePath, rosterOrder, startedAt);
    const empty: CatalogueSnapshot = { models: [], ids: [] };
    setStatus(generation, "auth-rejected", empty, `HTTP ${response.status}`);
    return [];
  }
  if (!response.ok) {
    await response.body?.cancel().catch(() => {});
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
  publishRoster(cachePath, rosterOrder, entries, startedAt);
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
