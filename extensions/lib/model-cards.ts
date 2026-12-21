import { renameSync, statSync } from "node:fs";
import { join } from "node:path";
import type { PlanModelConfig } from "./catalog.js";
import { boundedSignal, readBoundedFileJson, readBoundedText } from "./http.js";
import { allocateGeneration, cacheStoreScope, withStoreLock, type StoreTransaction } from "./cache-store.js";
import { discardCacheTemp, profileDir, retryCacheRename, stageCacheFile, STANDARD_BASE } from "./plan.js";

export type PublicCard = { cost?: PlanModelConfig["cost"]; maxOutput?: number };
const MODEL_ID = /^[a-zA-Z0-9][a-zA-Z0-9._:@+-]{0,127}$/;
const PRICE_FIELDS = ["Input", "Cached input", "Output"];

export function parseModelCards(text: string): Map<string, PublicCard> {
  const cards = new Map<string, PublicCard>();
  const conflicts = new Set<string>();
  let card: string[] = [];
  let fence: string | undefined;
  for (const line of text.split(/\r?\n/)) {
    const marker = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(line);
    if (fence) {
      if (marker && marker[1].startsWith(fence) && marker[2].trim() === "") fence = undefined;
      continue;
    }
    if (marker) {
      fence = marker[1];
      continue;
    }
    if (line.startsWith("# ")) {
      addCard(card);
      card = [];
    }
    card.push(line.trimEnd());
  }
  addCard(card);
  return cards;

  function addCard(lines: string[]): void {
    if (!lines[0]?.startsWith("# ")) return;
    let source = 1;
    while (lines[source] === "") source++;
    if (!/^Source: \/models\/[^\s/]+$/.test(lines[source] ?? "")) return;
    const fields = new Map<string, string[]>();
    const prices = new Map<string, number[]>();
    let section = "";
    let table: "header" | "rows" | undefined;
    for (const line of lines) {
      if (line.startsWith("## ")) {
        section = line.slice(3);
        table = undefined;
      } else if (section === "Overview") {
        const field = /^- \*\*(Status|API model IDs|Max output tokens):\*\* (.+)$/.exec(line);
        if (field) {
          const values = fields.get(field[1]);
          if (values) values.push(field[2]);
          else fields.set(field[1], [field[2]]);
        }
      } else if (section === "Pricing") {
        if (!line.startsWith("|") || !line.endsWith("|")) {
          table = undefined;
          continue;
        }
        const cells = line.slice(1, -1).split("|").map((cell) => cell.trim());
        if (cells.join("|") === "Type|USD|EUR|Unit") table = "header";
        else if (table === "header") {
          table = cells.length === 4 && cells.every((value) => /^:?-{3,}:?$/.test(value)) ? "rows" : undefined;
        } else if (table === "rows") {
          const type = cells[0] === "Cached" ? "Cached input" : cells[0];
          if (!PRICE_FIELDS.includes(type)) continue;
          const price = cells.length === 4 && cells[3] === "/M Tokens" && /^\$\d+(?:\.\d+)?$/.test(cells[1])
            ? Number(cells[1].slice(1)) : NaN;
          const rates = prices.get(type);
          if (rates) rates.push(price);
          else prices.set(type, [price]);
        }
      }
    }
    const statuses = fields.get("Status");
    const ids = fields.get("API model IDs");
    if (ids?.length !== 1 || !/^`[^`]+`(?:,\s*`[^`]+`)*$/.test(ids[0])) return;
    const active = statuses?.length === 1 && (statuses[0] === "GA" || statuses[0] === "Public Preview");
    const values = PRICE_FIELDS.map((field) => {
      const rates = prices.get(field);
      return rates?.length === 1 && Number.isFinite(rates[0]) ? rates[0] : NaN;
    });
    const [input, cacheRead, output] = values;
    const facts: PublicCard = {};
    if (input > 0 && output > 0 && cacheRead >= 0 && cacheRead <= input) {
      facts.cost = { input, output, cacheRead, cacheWrite: 0 };
    }
    const caps = fields.get("Max output tokens");
    const cap = caps?.length === 1 ? /^(\d+)(K)? tokens$/.exec(caps[0]) : null;
    if (cap) {
      const maxOutput = Number(cap[1]) * (cap[2] ? 1_000 : 1);
      if (Number.isSafeInteger(maxOutput) && maxOutput > 0 && maxOutput <= 100_000_000) facts.maxOutput = maxOutput;
    }
    for (const [, id] of ids[0].matchAll(/`([^`]+)`/g)) {
      if (!MODEL_ID.test(id) || conflicts.has(id)) continue;
      const previous = cards.get(id);
      if (!active || (previous && JSON.stringify(previous) !== JSON.stringify(facts))) {
        cards.delete(id);
        conflicts.add(id);
      } else {
        cards.set(id, facts);
      }
    }
  }
}

const FEED = "https://docs.mistral.ai/llms/models/llms-full.txt";
const FRESH_MS = 600_000;
const EXPIRY_MS = 30 * 24 * 60 * 60 * 1_000;
const NO_CARDS: ReadonlyMap<string, PublicCard> = new Map();

interface Snapshot {
  at: number;
  generation?: number;
  cards: ReadonlyMap<string, PublicCard>;
}

interface Download {
  controller: AbortController;
  waiters: number;
  done: Promise<void>;
}

let active: { path: string; stamp?: string; snapshot?: Snapshot; pending?: Download; retryAt?: number } | undefined;

function readSnapshot(path: string): Snapshot | undefined {
  const file = readBoundedFileJson<{ at?: number; generation?: number; cards?: (PublicCard & { id: string })[] }>(path);
  if (!file || !validTimestamp(file.at) || !Array.isArray(file.cards) || !file.cards.length) return;
  const generation = file.generation;
  if (generation !== undefined && (!Number.isSafeInteger(generation) || generation <= 0)) return;
  const cards = new Map<string, PublicCard>();
  for (const row of file.cards) {
    if (!row || typeof row.id !== "string" || !MODEL_ID.test(row.id) || cards.has(row.id)) return;
    const { cost, maxOutput } = row;
    if (cost !== undefined && (!cost || !Number.isFinite(cost.input) || !Number.isFinite(cost.output)
      || !Number.isFinite(cost.cacheRead) || cost.input <= 0 || cost.output <= 0
      || cost.cacheRead < 0 || cost.cacheRead > cost.input || cost.cacheWrite !== 0)) return;
    if (maxOutput !== undefined && (!Number.isSafeInteger(maxOutput) || maxOutput <= 0 || maxOutput > 100_000_000)) return;
    cards.set(row.id, {
      ...(cost && { cost: { input: cost.input, output: cost.output, cacheRead: cost.cacheRead, cacheWrite: 0 } }),
      ...(maxOutput && { maxOutput }),
    });
  }
  return { at: file.at, generation, cards };
}

function current(baseUrl: string) {
  if (/^(0|false|no|off)$/i.test(process.env.MISTRAL_VIBE_LIVE_MODELS?.trim() ?? "") || !STANDARD_BASE.test(baseUrl)) return;
  const path = join(profileDir(), "mistral-vibe-model-cards.json");
  if (active?.path !== path) {
    active?.pending?.controller.abort();
    active = { path };
  }
  if (active.snapshot && !validTimestamp(active.snapshot.at)) active.snapshot = undefined;
  let stamp: string | undefined;
  try {
    const info = statSync(path, { bigint: true, throwIfNoEntry: false });
    if (info?.isFile()) stamp = `${info.dev}:${info.ino}:${info.size}:${info.mtimeNs}:${info.ctimeNs}`;
  } catch {
    // The optional file can be temporarily unavailable.
  }
  if (stamp !== active.stamp) {
    active.stamp = stamp;
    const disk = stamp && readSnapshot(path);
    const memory = active.snapshot;
    if (disk && (!memory || (disk.generation ?? 0) > (memory.generation ?? 0) ||
      (disk.generation === memory.generation && disk.at > memory.at))) active.snapshot = disk;
  }
  return active;
}

function validTimestamp(at: unknown): at is number {
  const now = Date.now();
  return typeof at === "number" && Number.isSafeInteger(at) && at > 0 && at <= now && now - at <= EXPIRY_MS;
}

export function cachedModelCards(baseUrl: string): ReadonlyMap<string, PublicCard> {
  return current(baseUrl)?.snapshot?.cards ?? NO_CARDS;
}

export function modelCardsRevision(baseUrl: string): string {
  const snapshot = current(baseUrl)?.snapshot;
  return snapshot ? `${snapshot.generation ?? 0}:${snapshot.at}` : "";
}

async function publishSnapshot(path: string, snapshot: Snapshot & { generation: number }, signal: AbortSignal): Promise<boolean> {
  const { generation } = snapshot;
  const scope = cacheStoreScope(path);
  const canPublish = (tx: StoreTransaction) =>
    generation > tx.floor() && generation >= Math.max(tx.published(scope), readSnapshot(path)?.generation ?? 0);
  let temp: string | undefined;
  try {
    const prepared = await stageCacheFile(path, JSON.stringify({
      at: snapshot.at, generation, cards: Array.from(snapshot.cards, ([id, facts]) => ({ id, ...facts })),
    }));
    temp = prepared;
    return await retryCacheRename(() => withStoreLock(path, (tx) => {
      if (!canPublish(tx)) return false;
      renameSync(prepared, path);
      tx.record(scope, generation);
      return true;
    }, signal), signal) === true;
  } catch {
    signal.throwIfAborted();
    // A failed file write can still inform this process if no peer won.
    return await withStoreLock(path, canPublish, signal) === true;
  } finally {
    if (temp) discardCacheTemp(temp);
  }
}

export async function refreshModelCards(baseUrl: string, signal: AbortSignal, doFetch: typeof fetch = fetch): Promise<void> {
  if (signal.aborted) return;
  const state = current(baseUrl);
  if (!state || (state.snapshot && Date.now() - state.snapshot.at < FRESH_MS)
    || Date.now() < (state.retryAt ?? 0)) return;
  if (!state.pending || state.pending.controller.signal.aborted) {
    const controller = new AbortController();
    const pending: Download = {
      controller, waiters: 0,
      done: Promise.resolve().then(async () => {
        const deadline = boundedSignal(controller.signal, 2_000);
        try {
          const allocation = await allocateGeneration(state.path, state.snapshot?.generation ?? 0, deadline);
          deadline.throwIfAborted();
          const response = await doFetch(FEED, { credentials: "omit", redirect: "error", signal: deadline });
          deadline.throwIfAborted();
          if (!response.ok) {
            await response.body?.cancel().catch(() => { });
            return;
          }
          const cards = parseModelCards(await readBoundedText(response, deadline));
          for (const [id, facts] of cards) if (!facts.cost && !facts.maxOutput) cards.delete(id);
          deadline.throwIfAborted();
          if (cards.size === 0 || active !== state) return;
          const generation = typeof allocation === "number" ? allocation : undefined;
          const snapshot = { at: Date.now(), cards };
          const accepted = generation !== undefined && await publishSnapshot(state.path, { ...snapshot, generation }, deadline);
          deadline.throwIfAborted();
          if (active !== state) return;
          current(baseUrl);
          if (accepted && generation !== undefined && (state.snapshot?.generation ?? 0) <= generation) {
            state.snapshot = { ...snapshot, generation };
          }
          else if (generation === undefined && !state.snapshot) state.snapshot = snapshot;
        } catch {
          // Optional public metadata must never affect seat membership.
        } finally {
          if (state.pending === pending) {
            state.pending = undefined;
            if (!controller.signal.aborted) state.retryAt = Date.now() + 30_000;
          }
        }
      }),
    };
    state.pending = pending;
  }
  const pending = state.pending;
  pending.waiters++;
  const deadline = boundedSignal(signal, 2_000);
  const { promise, resolve } = Promise.withResolvers<void>();
  const detach = () => {
    deadline.removeEventListener("abort", detach);
    if (--pending.waiters === 0 && state.pending === pending) {
      if (deadline.aborted && !signal.aborted) state.retryAt = Date.now() + 30_000;
      pending.controller.abort();
    }
    resolve();
  };
  deadline.addEventListener("abort", detach, { once: true });
  await Promise.race([pending.done.then(() => {
    if (!deadline.aborted) detach();
  }), promise]);
}
