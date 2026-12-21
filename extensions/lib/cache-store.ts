/**
 * Cross-process coordination for the catalogue roster cache.
 *
 * The roster rows stay in their JSON file; this SQLite file holds a global
 * generation counter, the publication lock, and the last generation published
 * for each scope. The per-scope rows are the evidence that survives pruning:
 * a slow attempt is refused even when a newer tombstone's JSON file is gone.
 * When bounded cleanup discards evidence, a global floor records the highest
 * discarded generation; attempts at or below it are refused conservatively, so
 * losing a row can never make an older in-flight reply look newest. New
 * allocations are always above the floor and recover normally.
 *
 * SQLite releases an abandoned transaction when its process dies, so a writer
 * killed mid-write cannot strand the cache the way a hand-created lock file
 * did. Lock attempts never wait and retry on a timer, so contention cannot
 * block the host event loop or cancellation.
 */

import { Database } from "bun:sqlite";
import { mkdirSync, unlinkSync } from "node:fs";
import { basename, dirname, join } from "node:path";

/**
 * No SQLite busy wait: every lock attempt returns at once and contention is
 * retried with a timer, so no call can park the host event loop.
 */
const BUSY_TIMEOUT_MS = 0;
/** Total time one operation may spend contending before giving up honestly. */
const CONTENTION_BUDGET_MS = 500;
const RETRY_MS = 10;
/** Evidence outlives every attempt by a wide margin; rows also have a cap. */
const EVIDENCE_TTL_MS = 24 * 60 * 60 * 1000;
/** Upper bound on retained per-scope publication evidence. */
export const MAX_EVIDENCE_SCOPES = 1024;

/** `scopedCacheFile` names: `<env>.<64-hex identity>.json`. */
const IDENTITY_SUFFIX = /^(.*)\.([0-9a-f]{64})\.json$/;

/** The coordination file shared by every scope under one cache prefix. */
export function cacheStoreFile(path: string): string {
  const match = IDENTITY_SUFFIX.exec(basename(path));
  return match ? join(dirname(path), `${match[1]}.sqlite`) : `${path}.sqlite`;
}

/** The scope a roster path belongs to, stable across JSON pruning. */
export function cacheStoreScope(path: string): string {
  const match = IDENTITY_SUFFIX.exec(basename(path));
  return match ? match[2] : basename(path);
}

/**
 * Create missing tables and singleton rows on every open where they are
 * absent, so deleting the store file or dying between its setup statements
 * recovers on the next write. A healthy store is only read here.
 */
function ensureSchema(db: Database): void {
  const present = db
    .query(
      "SELECT name FROM sqlite_master WHERE type = 'table' " +
      "AND name IN ('cache_sequence', 'cache_scopes', 'cache_floor')",
    )
    .all() as Array<{ name: string }>;
  if (present.length === 3) {
    const rows = db
      .query("SELECT (SELECT count(*) FROM cache_sequence) + (SELECT count(*) FROM cache_floor) AS n")
      .get() as { n: number };
    if (rows.n === 2) return;
  }
  db.exec(
    "CREATE TABLE IF NOT EXISTS cache_sequence (id INTEGER PRIMARY KEY CHECK (id = 1), value INTEGER NOT NULL)",
  );
  db.exec("INSERT OR IGNORE INTO cache_sequence (id, value) VALUES (1, 0)");
  db.exec(
    "CREATE TABLE IF NOT EXISTS cache_scopes (scope TEXT PRIMARY KEY, generation INTEGER NOT NULL, updated_at INTEGER NOT NULL)",
  );
  db.exec(
    "CREATE TABLE IF NOT EXISTS cache_floor (id INTEGER PRIMARY KEY CHECK (id = 1), value INTEGER NOT NULL)",
  );
  db.exec("INSERT OR IGNORE INTO cache_floor (id, value) VALUES (1, 0)");
}

function openStore(path: string): Database {
  const file = cacheStoreFile(path);
  mkdirSync(dirname(file), { recursive: true });
  const db = new Database(file);
  try {
    db.exec(`PRAGMA busy_timeout = ${BUSY_TIMEOUT_MS}`);
    ensureSchema(db);
    return db;
  } catch (error) {
    db.close();
    throw error;
  }
}

function busy(error: unknown): boolean {
  const code = (error as { code?: string } | null)?.code;
  if (code === "SQLITE_BUSY" || code === "SQLITE_LOCKED") return true;
  return /database is locked|database table is locked|busy/i.test(String(error));
}

function pause(ms: number, signal?: AbortSignal): Promise<void> {
  signal?.throwIfAborted();
  const { promise, resolve } = Promise.withResolvers<void>();
  setTimeout(resolve, ms);
  return promise.then(() => signal?.throwIfAborted());
}

/**
 * Take the write lock in non-blocking attempts. `undefined` means contention
 * outlived the budget; callers answer without persisting rather than stall.
 */
async function acquire(
  path: string,
  signal?: AbortSignal,
): Promise<Database | "failed" | undefined> {
  const deadline = performance.now() + CONTENTION_BUDGET_MS;
  for (; ;) {
    signal?.throwIfAborted();
    let db: Database | undefined;
    try {
      db = openStore(path);
      db.exec("BEGIN IMMEDIATE");
      return db;
    } catch (error) {
      db?.close();
      if (!busy(error)) return "failed";
      if (performance.now() >= deadline) return undefined;
      await pause(RETRY_MS, signal);
    }
  }
}

/**
 * Reserve an attempt generation before its request starts. `floor` folds in a
 * stored roster's generation so a deleted store cannot hand a stale file's
 * number out again. The counter always exceeds the discarded-evidence floor,
 * so a new attempt recovers even after cleanup.
 */
export async function allocateGeneration(
  path: string,
  floor = 0,
  signal?: AbortSignal,
): Promise<number | "failed" | undefined> {
  const db = await acquire(path, signal);
  if (db === undefined || db === "failed") return db;
  try {
    const row = db.query("SELECT value FROM cache_sequence WHERE id = 1").get() as
      | { value: number }
      | null;
    const discarded = db.query("SELECT value FROM cache_floor WHERE id = 1").get() as
      | { value: number }
      | null;
    const next = Math.max(row?.value ?? 0, floor, discarded?.value ?? 0) + 1;
    db.query("UPDATE cache_sequence SET value = ? WHERE id = 1").run(next);
    db.exec("COMMIT");
    return next;
  } catch {
    try {
      db.exec("ROLLBACK");
    } catch {
      // No transaction open.
    }
    return undefined;
  } finally {
    db.close();
  }
}

/** What a publication transaction may read and record. */
export interface StoreTransaction {
  /** The newest generation already published for a scope, 0 when unknown. */
  published(scope: string): number;
  /** The highest generation whose per-scope evidence has been discarded. */
  floor(): number;
  /** Record a publication (or a generation found in a file about to be pruned). */
  record(scope: string, generation: number): void;
}

/** A sibling file this publication would delete after its evidence commits. */
export interface PruneCandidate {
  path: string;
  scope: string;
  generation: number;
}

/**
 * Run a conditional publication under SQLite's write lock. `undefined` means
 * contention outlived the budget. The lock is released by SQLite when a dead
 * holder's process exits, with no file to inspect or remove.
 *
 * Bounded cleanup runs here: the highest generation it discards is raised into
 * the durable floor before any row is deleted.
 */
export async function withStoreLock<T>(
  path: string,
  run: (tx: StoreTransaction) => T,
  signal?: AbortSignal,
): Promise<T | undefined> {
  const db = await acquire(path, signal);
  if (db === undefined || db === "failed") return undefined;
  const now = Date.now();
  const tx: StoreTransaction = {
    published(scope) {
      const row = db.query("SELECT generation FROM cache_scopes WHERE scope = ?").get(scope) as
        | { generation: number }
        | null;
      return row?.generation ?? 0;
    },
    floor() {
      const row = db.query("SELECT value FROM cache_floor WHERE id = 1").get() as
        | { value: number }
        | null;
      return row?.value ?? 0;
    },
    record(scope, generation) {
      db.query(
        "INSERT INTO cache_scopes (scope, generation, updated_at) VALUES (?, ?, ?) " +
        "ON CONFLICT(scope) DO UPDATE SET generation = MAX(cache_scopes.generation, excluded.generation), " +
        "updated_at = excluded.updated_at",
      ).run(scope, generation, now);
    },
  };
  try {
    signal?.throwIfAborted();
    const value = run(tx);

    const expired = db
      .query("SELECT MAX(generation) AS value FROM cache_scopes WHERE updated_at < ?")
      .get(now - EVIDENCE_TTL_MS) as { value: number | null };
    let discarded = expired.value ?? 0;
    const total = db.query("SELECT COUNT(*) AS value FROM cache_scopes").get() as {
      value: number;
    };
    if (total.value > MAX_EVIDENCE_SCOPES) {
      // Which rows tie at the cap boundary is unspecified; floor the whole
      // table rather than risk discarding a generation without recording it.
      const newest = db.query("SELECT MAX(generation) AS value FROM cache_scopes").get() as {
        value: number | null;
      };
      discarded = Math.max(discarded, newest.value ?? 0);
    }
    if (discarded > 0) {
      db.query("UPDATE cache_floor SET value = MAX(value, ?) WHERE id = 1").run(discarded);
    }
    db.query("DELETE FROM cache_scopes WHERE updated_at < ?").run(now - EVIDENCE_TTL_MS);
    db.query(
      "DELETE FROM cache_scopes WHERE scope IN " +
      "(SELECT scope FROM cache_scopes ORDER BY updated_at DESC LIMIT -1 OFFSET ?)",
    ).run(MAX_EVIDENCE_SCOPES);

    db.exec("COMMIT");
    return value;
  } catch (error) {
    try {
      db.exec("ROLLBACK");
    } catch {
      // The transaction is already gone.
    }
    throw error;
  } finally {
    db.close();
  }
}

/**
 * Delete recorded siblings after their generations are durable. This runs in a
 * second transaction so a rollback or process death after an unlink cannot
 * erase the evidence. Files newer than the recorded generation are kept.
 * `afterDiscard` exists for fault-injection tests.
 */
export async function discardPrunedRosters(
  path: string,
  candidates: readonly PruneCandidate[],
  currentGeneration: (path: string) => number,
  signal?: AbortSignal,
  afterDiscard?: () => void,
): Promise<void> {
  if (candidates.length === 0) return;
  await withStoreLock(
    path,
    (tx) => {
      for (const candidate of candidates) {
        if (tx.published(candidate.scope) > candidate.generation) continue;
        if (currentGeneration(candidate.path) > candidate.generation) continue;
        try {
          unlinkSync(candidate.path);
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
        }
      }
      afterDiscard?.();
    },
    signal,
  );
}
