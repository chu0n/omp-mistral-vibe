/**
 * Cache replacement is shared by the catalogue, quota, and tenant files. These
 * tests pin the ordering rules that keep a slow reply from replacing fresher
 * state, the atomic replacement that keeps another process's read whole, and
 * the SQLite coordination store that orders attempts across real processes.
 */

import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import { Database } from "bun:sqlite";
import * as plan from "../extensions/lib/plan.js";
import { spawn } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  REVIEWED_CATALOG,
  catalogueBookkeepingSize,
  catalogueStatus,
  fetchLiveCatalogue,
  readScopedRoster,
  resetCatalogueState,
} from "../extensions/lib/catalog.js";
import {
  MAX_EVIDENCE_SCOPES,
  cacheStoreFile,
  cacheStoreScope,
  discardPrunedRosters,
  withStoreLock,
} from "../extensions/lib/cache-store.js";
import {
  readQuota,
  requestQuota,
  replaceCacheFile,
  scopedCacheFile,
} from "../extensions/lib/plan.js";

// Keep the timeout local to rotation tests on slow Windows filesystems.
const ROTATION_TEST_TIMEOUT_MS = 30_000;

const realEnv = { ...process.env };
let cacheDir: string;

beforeEach(() => {
  cacheDir = mkdtempSync(join(tmpdir(), "vibe-cache-prov-"));
  process.env.MISTRAL_VIBE_TENANT = join(cacheDir, "tenant.json");
  process.env.MISTRAL_VIBE_QUOTA = join(cacheDir, "quota.json");
  process.env.MISTRAL_VIBE_CATALOG = join(cacheDir, "catalog.json");
  worker = undefined;
  resetCatalogueState();
});

afterEach(() => {
  rmSync(cacheDir, { recursive: true, force: true });
  for (const key of Object.keys(process.env)) {
    if (!(key in realEnv)) delete process.env[key];
  }
  Object.assign(process.env, realEnv);
});

function responseFor(ids: string[], status = 200): Response {
  return new Response(
    JSON.stringify({
      models: ids.map((id) => ({
        id,
        label: id,
        max_context_length: 128_000,
        parameters: { reasoning: ["low"] },
        capabilities: { function_calling: true, vision: false },
      })),
    }),
    { status, headers: { "content-type": "application/json" } },
  );
}

function catalogueResponse(ids: string[], status = 200): typeof fetch {
  return (async () => responseFor(ids, status)) as unknown as typeof fetch;
}

const down: typeof fetch = (async () => {
  throw new Error("synthetic network down");
}) as unknown as typeof fetch;

const ids = (key: string) => readScopedRoster(key)?.entries.map((entry) => entry.id);
const cachePath = (key: string) =>
  scopedCacheFile(process.env.MISTRAL_VIBE_CATALOG, "mistral-vibe-catalog", key);

/** Make the coordination store unopenable while the JSON file stays writable. */
function blockStore(key: string): string {
  const store = cacheStoreFile(cachePath(key));
  rmSync(store, { force: true });
  mkdirSync(store, { recursive: true });
  return store;
}

function unblockStore(key: string): void {
  rmSync(cacheStoreFile(cachePath(key)), { recursive: true, force: true });
}

/** Evict in-memory scopes without committing filler rosters to disk. */
async function rotateScopes(prefix: string): Promise<void> {
  const previous = process.env.MISTRAL_VIBE_CATALOG;
  process.env.MISTRAL_VIBE_CATALOG = join(cacheDir, `rotate-${prefix}.json`);
  try {
    blockStore(prefix);
    const send = catalogueResponse(["filler"]);
    for (let index = 0; index < 64; index += 1) {
      await fetchLiveCatalogue(`${prefix}-${index}`, {}, send);
    }
  } finally {
    process.env.MISTRAL_VIBE_CATALOG = previous;
  }
}

test("scope eviction keeps the attempt order monotonic", async () => {
  const key = "key-evict";
  await fetchLiveCatalogue(key, {}, catalogueResponse(["old-1"]));
  expect(ids(key)).toEqual(["old-1"]);

  // A returning attempt's order must stay comparable even after unrelated
  // scopes evict this scope's in-memory entry.
  await rotateScopes("filler");
  expect(catalogueBookkeepingSize()).toBeLessThanOrEqual(64);
  expect(catalogueStatus(key).outcome).toBe("fallback-live");
  await fetchLiveCatalogue(key, {}, catalogueResponse(["new-1"]));
  expect(ids(key)).toEqual(["new-1"]);
}, ROTATION_TEST_TIMEOUT_MS);

test("a rejection after eviction still tombstones an older stored roster", async () => {
  const key = "key-retire-evict";
  await fetchLiveCatalogue(key, {}, catalogueResponse(["keep-1"]));
  await fetchLiveCatalogue(key, {}, catalogueResponse(["keep-2"]));
  await rotateScopes("retire-filler");

  await fetchLiveCatalogue(key, {}, catalogueResponse([], 401));
  expect(readScopedRoster(key)).toBeUndefined();

  const fallback = await fetchLiveCatalogue(key, {}, down);
  expect(fallback.map((row) => row.id)).toEqual(REVIEWED_CATALOG.map((row) => row.id));
  expect(catalogueStatus(key).outcome).toBe("fallback-reviewed");
}, ROTATION_TEST_TIMEOUT_MS);

const workerSource = (catalogUrl: string): string =>
  [
    'import { Database } from "bun:sqlite";',
    'import { existsSync, writeFileSync } from "node:fs";',
    'import { join } from "node:path";',
    "const [mode, dir, key, id, base, status, catalogEnv, storePath] = process.argv.slice(2);",
    "process.env.MISTRAL_VIBE_CATALOG = catalogEnv;",
    // The fixture is generated inside the temp cache dir, so its module
    // specifier is only knowable at test runtime.
    `const { fetchLiveCatalogue } = await import(${JSON.stringify(catalogUrl)});`,
    "const sleep = (ms) => {",
    "  const { promise, resolve } = Promise.withResolvers();",
    "  setTimeout(resolve, ms);",
    "  return promise;",
    "};",
    'if (mode === "hold") {',
    "  const db = new Database(storePath);",
    '  db.exec("PRAGMA busy_timeout = 0");',
    '  db.exec("BEGIN IMMEDIATE");',
    '  db.exec("UPDATE cache_sequence SET value = value + 1 WHERE id = 1");',
    '  writeFileSync(join(dir, `ready-${id}`), "");',
    "  const keep = setInterval(() => db.query(\"SELECT 1\").get(), 100);",
    "  await sleep(15000);",
    "  clearInterval(keep);",
    "  process.exit(0);",
    "}",
    "const realNow = Date.now;",
    'if (base !== "-") Date.now = () => Number(base);',
    "const code = Number(status);",
    "const response = code === 200",
    "  ? new Response(JSON.stringify({ models: [{",
    "      id: `id-${id}`,",
    "      label: id,",
    "      max_context_length: 128000,",
    '      parameters: { reasoning: ["low"] },',
    '      capabilities: { function_calling: true, vision: false },',
    "    }] }), { status: 200, headers: { \"content-type\": \"application/json\" } })",
    '  : new Response("", { status: code });',
    'const send = async () => {',
    '  if (mode === "ordered") {',
    '    writeFileSync(join(dir, `ready-${id}`), "");',
    "    while (!existsSync(join(dir, `go-${id}`))) await sleep(5);",
    "  }",
    "  return response;",
    "};",
    "const rows = await fetchLiveCatalogue(key, {}, send);",
    'writeFileSync(join(dir, `done-${id}`), JSON.stringify(rows.map((row) => row.id)));',
    "Date.now = realNow;",
  ].join("\n");

let worker: string | undefined;

function workerPath(): string {
  if (worker === undefined) {
    worker = join(cacheDir, "cache-worker.mjs");
    writeFileSync(
      worker,
      workerSource(new URL("../extensions/lib/catalog.js", import.meta.url).href),
    );
  }
  return worker;
}

function spawnWorker(argv: string[]) {
  const child = spawn(process.execPath, [workerPath(), ...argv], {
    stdio: ["ignore", "ignore", "pipe"],
  });
  let stderr = "";
  child.stderr?.on("data", (chunk: Buffer) => {
    stderr += chunk.toString();
  });
  const { promise: exited, resolve } = Promise.withResolvers<number>();
  child.on("exit", (code) => resolve(code ?? 1));
  return { child, exited, stderr: () => stderr };
}

/** File readiness comes from another process; fake timers cannot drive it. */
async function untilFile(path: string): Promise<void> {
  const deadline = Date.now() + 5000;
  const { promise, resolve, reject } = Promise.withResolvers<void>();
  const poll = () => {
    if (existsSync(path)) resolve();
    else if (Date.now() > deadline) reject(new Error(`timed out waiting for ${path}`));
    else setTimeout(poll, 5);
  };
  poll();
  await promise;
}

test("two processes started in the same millisecond keep the newer roster", async () => {
  const key = "key-proc-same-ms";
  const catalogEnv = process.env.MISTRAL_VIBE_CATALOG!;
  const base = String(Date.now());

  const older = spawnWorker(["ordered", cacheDir, key, "older", base, "200", catalogEnv, "-"]);
  await untilFile(join(cacheDir, "ready-older"));
  const newer = spawnWorker(["ordered", cacheDir, key, "newer", base, "200", catalogEnv, "-"]);
  await untilFile(join(cacheDir, "ready-newer"));

  // Reversed completion: the newer attempt lands first, the older one last.
  writeFileSync(join(cacheDir, "go-newer"), "");
  expect(await newer.exited, newer.stderr()).toBe(0);
  writeFileSync(join(cacheDir, "go-older"), "");
  expect(await older.exited, older.stderr()).toBe(0);

  expect(ids(key)).toEqual(["id-newer"]);
});

test("a rejection in one process stops a late success from another", async () => {
  const key = "key-proc-tombstone";
  const catalogEnv = process.env.MISTRAL_VIBE_CATALOG!;
  const base = String(Date.now());

  const older = spawnWorker(["ordered", cacheDir, key, "late", base, "200", catalogEnv, "-"]);
  await untilFile(join(cacheDir, "ready-late"));
  const reject = spawnWorker(["ordered", cacheDir, key, "reject", base, "401", catalogEnv, "-"]);
  await untilFile(join(cacheDir, "ready-reject"));

  // The tombstone lands first; the older success arrives after it.
  writeFileSync(join(cacheDir, "go-reject"), "");
  expect(await reject.exited, reject.stderr()).toBe(0);
  writeFileSync(join(cacheDir, "go-late"), "");
  expect(await older.exited, older.stderr()).toBe(0);

  expect(readScopedRoster(key)).toBeUndefined();
  const fallback = await fetchLiveCatalogue(key, {}, down);
  expect(fallback.map((row) => row.id)).toEqual(REVIEWED_CATALOG.map((row) => row.id));
});

test("a killed write transaction releases its lock without manual cleanup", async () => {
  const key = "key-proc-killed";
  await fetchLiveCatalogue(key, {}, catalogueResponse(["before"]));
  const path = cachePath(key);

  const holder = spawnWorker([
    "hold",
    cacheDir,
    key,
    "hold",
    "-",
    "0",
    process.env.MISTRAL_VIBE_CATALOG!,
    cacheStoreFile(path),
  ]);
  await untilFile(join(cacheDir, "ready-hold"));
  holder.child.kill();
  expect(await holder.exited).not.toBe(0);

  const started = Date.now();
  await fetchLiveCatalogue(key, {}, catalogueResponse(["after"]));
  expect(ids(key)).toEqual(["after"]);
  expect(Date.now() - started).toBeLessThan(4000);
  expect(existsSync(`${path}.lock`)).toBe(false);
});

test("a pruned tombstone still blocks a pending older success", async () => {
  const key = "prune-key-a";
  const catalogEnv = process.env.MISTRAL_VIBE_CATALOG!;

  // The old success allocates its generation, then waits.
  const older = spawnWorker(["ordered", cacheDir, key, "old-a", "-", "200", catalogEnv, "-"]);
  await untilFile(join(cacheDir, "ready-old-a"));

  // A newer rejection persists a tombstone for the same scope.
  const rejected = await fetchLiveCatalogue(key, {}, catalogueResponse([], 401));
  expect(rejected).toEqual([]);
  expect(readScopedRoster(key)).toBeUndefined();

  // Pruning uses the same catalogue prefix: enough sibling scopes delete the
  // key's tombstone, so the JSON can no longer carry the evidence.
  for (let index = 0; index < 10; index += 1) {
    await fetchLiveCatalogue(`prune-sibling-${index}`, {}, catalogueResponse(["sibling"]));
  }
  expect(existsSync(cachePath(key))).toBe(false);

  writeFileSync(join(cacheDir, "go-old-a"), "");
  expect(await older.exited, older.stderr()).toBe(0);
  expect(readScopedRoster(key)).toBeUndefined();
});

test("a pruned newer success also blocks a pending older success", async () => {
  const key = "prune-key-b";
  const catalogEnv = process.env.MISTRAL_VIBE_CATALOG!;

  const older = spawnWorker(["ordered", cacheDir, key, "old-b", "-", "200", catalogEnv, "-"]);
  await untilFile(join(cacheDir, "ready-old-b"));

  await fetchLiveCatalogue(key, {}, catalogueResponse(["newer-b"]));
  expect(ids(key)).toEqual(["newer-b"]);
  for (let index = 0; index < 10; index += 1) {
    await fetchLiveCatalogue(`prune-b-sibling-${index}`, {}, catalogueResponse(["sibling"]));
  }
  expect(existsSync(cachePath(key))).toBe(false);

  writeFileSync(join(cacheDir, "go-old-b"), "");
  expect(await older.exited, older.stderr()).toBe(0);
  expect(readScopedRoster(key)).toBeUndefined();
});

test("cap eviction of scope evidence refuses a pending old success", async () => {
  const key = "floor-cap-key";
  const catalogEnv = process.env.MISTRAL_VIBE_CATALOG!;
  const older = spawnWorker(["ordered", cacheDir, key, "old-cap", "-", "200", catalogEnv, "-"]);
  await untilFile(join(cacheDir, "ready-old-cap"));

  await fetchLiveCatalogue(key, {}, catalogueResponse([], 401));
  for (let index = 0; index < 10; index += 1) {
    await fetchLiveCatalogue(`floor-cap-sibling-${index}`, {}, catalogueResponse(["sibling"]));
  }
  expect(existsSync(cachePath(key))).toBe(false);
  const path = cachePath(key);
  const scope = cacheStoreScope(path);

  // Fill past the cap with rows younger than the tombstone's evidence; its row
  // must be the one cleanup discards.
  const db = new Database(cacheStoreFile(path));
  db.exec("BEGIN IMMEDIATE");
  db.query("UPDATE cache_scopes SET updated_at = ? WHERE scope = ?").run(Date.now() - 1000, scope);
  db.query("UPDATE cache_sequence SET value = 6000 WHERE id = 1").run();
  const insert = db.query(
    "INSERT OR REPLACE INTO cache_scopes (scope, generation, updated_at) VALUES (?, ?, ?)",
  );
  for (let index = 0; index < MAX_EVIDENCE_SCOPES + 10; index += 1) {
    insert.run(`floor-filler-${index}`, 4000 + index, Date.now());
  }
  db.exec("COMMIT");
  db.close();

  // A real publication triggers the bounded cleanup.
  await fetchLiveCatalogue("floor-cap-cleanup", {}, catalogueResponse(["cleanup"]));
  const check = new Database(cacheStoreFile(path));
  expect(check.query("SELECT scope FROM cache_scopes WHERE scope = ?").get(scope)).toBeNull();
  check.close();

  writeFileSync(join(cacheDir, "go-old-cap"), "");
  expect(await older.exited, older.stderr()).toBe(0);
  expect(readScopedRoster(key)).toBeUndefined();

  // New attempts are above the discarded floor and recover normally.
  await fetchLiveCatalogue(key, {}, catalogueResponse(["recovered"]));
  expect(ids(key)).toEqual(["recovered"]);
});

test("TTL eviction of scope evidence refuses a pending old success", async () => {
  const key = "floor-ttl-key";
  const catalogEnv = process.env.MISTRAL_VIBE_CATALOG!;
  const older = spawnWorker(["ordered", cacheDir, key, "old-ttl", "-", "200", catalogEnv, "-"]);
  await untilFile(join(cacheDir, "ready-old-ttl"));

  await fetchLiveCatalogue(key, {}, catalogueResponse([], 401));
  for (let index = 0; index < 10; index += 1) {
    await fetchLiveCatalogue(`floor-ttl-sibling-${index}`, {}, catalogueResponse(["sibling"]));
  }
  expect(existsSync(cachePath(key))).toBe(false);
  const path = cachePath(key);
  const scope = cacheStoreScope(path);
  const db = new Database(cacheStoreFile(path));
  db.query("UPDATE cache_scopes SET updated_at = 0 WHERE scope = ?").run(scope);
  db.close();

  await fetchLiveCatalogue("floor-ttl-cleanup", {}, catalogueResponse(["cleanup"]));
  writeFileSync(join(cacheDir, "go-old-ttl"), "");
  expect(await older.exited, older.stderr()).toBe(0);
  expect(readScopedRoster(key)).toBeUndefined();

  await fetchLiveCatalogue(key, {}, catalogueResponse(["recovered"]));
  expect(ids(key)).toEqual(["recovered"]);
});

test("a rollback after destructive pruning keeps durable evidence", async () => {
  const key = "fault-rollback-key";
  const catalogEnv = process.env.MISTRAL_VIBE_CATALOG!;
  const older = spawnWorker(["ordered", cacheDir, key, "old-fault", "-", "200", catalogEnv, "-"]);
  await untilFile(join(cacheDir, "ready-old-fault"));

  const path = cachePath(key);
  const scope = cacheStoreScope(path);
  // A publication wrote this JSON but never committed its evidence row.
  writeFileSync(
    path,
    JSON.stringify({ at: Date.now(), entries: [{ id: "ghost", name: "ghost" }], generation: 50 }),
  );
  await withStoreLock(path, (tx) => tx.record(scope, 50));

  let injected: unknown;
  try {
    await discardPrunedRosters(
      path,
      [{ path, scope, generation: 50 }],
      () => 50,
      undefined,
      () => {
        throw new Error("injected rollback after unlink");
      },
    );
  } catch (error) {
    injected = error;
  }
  expect(injected).toBeInstanceOf(Error);
  expect(existsSync(path)).toBe(false);

  writeFileSync(join(cacheDir, "go-old-fault"), "");
  expect(await older.exited, older.stderr()).toBe(0);
  expect(readScopedRoster(key)).toBeUndefined();
});

test("process death after destructive pruning keeps durable evidence", async () => {
  const key = "fault-death-key";
  const catalogEnv = process.env.MISTRAL_VIBE_CATALOG!;
  const older = spawnWorker(["ordered", cacheDir, key, "old-death", "-", "200", catalogEnv, "-"]);
  await untilFile(join(cacheDir, "ready-old-death"));

  const path = cachePath(key);
  const scope = cacheStoreScope(path);
  writeFileSync(
    path,
    JSON.stringify({ at: Date.now(), entries: [{ id: "ghost", name: "ghost" }], generation: 50 }),
  );
  const storeUrl = new URL("../extensions/lib/cache-store.js", import.meta.url).href;
  const script = join(cacheDir, "prune-death.mjs");
  writeFileSync(
    script,
    [
      `const { withStoreLock, discardPrunedRosters } = await import(${JSON.stringify(storeUrl)});`,
      "const [roster, scope, generation] = process.argv.slice(2);",
      "const gen = Number(generation);",
      "await withStoreLock(roster, (tx) => tx.record(scope, gen));",
      "await discardPrunedRosters(roster, [{ path: roster, scope, generation: gen }], () => gen,",
      "  undefined, () => process.exit(7));",
    ].join("\n"),
  );
  const child = spawn(process.execPath, [script, path, scope, "50"], {
    stdio: ["ignore", "ignore", "pipe"],
  });
  const { promise: exited, resolve } = Promise.withResolvers<number>();
  child.on("exit", (code) => resolve(code ?? 1));
  expect(await exited).toBe(7);
  expect(existsSync(path)).toBe(false);

  writeFileSync(join(cacheDir, "go-old-death"), "");
  expect(await older.exited, older.stderr()).toBe(0);
  expect(readScopedRoster(key)).toBeUndefined();
});

test("deleting the coordination store recreates its schema", async () => {
  const key = "store-recreate-key";
  await fetchLiveCatalogue(key, {}, catalogueResponse(["before"]));
  rmSync(cacheStoreFile(cachePath(key)), { force: true });

  await fetchLiveCatalogue(key, {}, catalogueResponse(["after"]));
  expect(ids(key)).toEqual(["after"]);
  await fetchLiveCatalogue(key, {}, catalogueResponse(["newer"]));
  expect(ids(key)).toEqual(["newer"]);
});

test("a store missing its counter rows repairs them before allocating", async () => {
  const key = "store-rows-key";
  await fetchLiveCatalogue(key, {}, catalogueResponse(["before"]));
  const damaged = new Database(cacheStoreFile(cachePath(key)));
  damaged.exec("DELETE FROM cache_sequence; DELETE FROM cache_floor");
  damaged.close();

  await fetchLiveCatalogue(key, {}, catalogueResponse(["after"]));
  await fetchLiveCatalogue(key, {}, catalogueResponse(["newer"]));
  expect(ids(key)).toEqual(["newer"]);
  const check = new Database(cacheStoreFile(cachePath(key)));
  const sequence = check.query("SELECT value FROM cache_sequence WHERE id = 1").get() as { value: number } | null;
  const floor = check.query("SELECT value FROM cache_floor WHERE id = 1").get() as { value: number } | null;
  check.close();
  expect(sequence?.value).toBeGreaterThan(1);
  expect(floor).not.toBeNull();
});

test("contended coordination yields to the event loop and honors cancellation", async () => {
  const key = "key-proc-heartbeat";
  await fetchLiveCatalogue(key, {}, catalogueResponse(["before"]));
  const holder = spawnWorker([
    "hold",
    cacheDir,
    key,
    "hold",
    "-",
    "0",
    process.env.MISTRAL_VIBE_CATALOG!,
    cacheStoreFile(cachePath(key)),
  ]);
  await untilFile(join(cacheDir, "ready-hold"));

  let ticks = 0;
  let lastTick = Date.now();
  let maxGap = 0;
  const timer = setInterval(() => {
    ticks += 1;
    const now = Date.now();
    maxGap = Math.max(maxGap, now - lastTick);
    lastTick = now;
  }, 10);
  const controller = new AbortController();
  try {
    const cancelled = fetchLiveCatalogue(
      "key-proc-cancelled",
      {},
      catalogueResponse(["never"]),
      controller.signal,
    );
    const { promise: waited, resolve } = Promise.withResolvers<void>();
    setTimeout(resolve, 300);
    await waited;
    expect(ticks).toBeGreaterThan(2);
    expect(maxGap).toBeLessThan(150);
    expect(holder.child.exitCode).toBeNull();

    const abortedAt = Date.now();
    controller.abort();
    let abortError: unknown;
    try {
      await cancelled;
    } catch (error) {
      abortError = error;
    }
    expect(abortError).toBeInstanceOf(Error);
    expect((abortError as Error).name).toBe("AbortError");
    expect(Date.now() - abortedAt).toBeLessThan(1000);

    // Without a cancel, contention is bounded and the live answer still wins;
    // no durable generation means no roster write.
    const boundedAt = Date.now();
    const bounded = await fetchLiveCatalogue(
      "key-proc-bounded",
      {},
      catalogueResponse(["live-only"]),
    );
    expect(Date.now() - boundedAt).toBeLessThan(2500);
    expect(bounded.map((row) => row.id)).toEqual(["live-only"]);
    expect(readScopedRoster("key-proc-bounded")).toBeUndefined();
  } finally {
    clearInterval(timer);
    holder.child.kill();
    await holder.exited;
  }

  // The killed holder's transaction is gone; no lock file needs deleting.
  await fetchLiveCatalogue(key, {}, catalogueResponse(["after"]));
  expect(ids(key)).toEqual(["after"]);
  expect(existsSync(`${cachePath(key)}.lock`)).toBe(false);
}, 15000);

test("scope evidence stays bounded and drops stale rows", async () => {
  const key = "key-evidence-prune";
  await fetchLiveCatalogue(key, {}, catalogueResponse(["before"]));
  const store = new Database(cacheStoreFile(cachePath(key)));
  try {
    store.exec("BEGIN IMMEDIATE");
    store
      .query("INSERT OR REPLACE INTO cache_scopes (scope, generation, updated_at) VALUES (?, ?, ?)")
      .run("ancient", 1, 0);
    const insert = store.query(
      "INSERT OR REPLACE INTO cache_scopes (scope, generation, updated_at) VALUES (?, ?, ?)",
    );
    for (let index = 0; index < MAX_EVIDENCE_SCOPES + 10; index += 1) {
      insert.run(`filler-${index}`, index + 1, Date.now());
    }
    store.exec("COMMIT");
  } finally {
    store.close();
  }

  await fetchLiveCatalogue(key, {}, catalogueResponse(["after"]));
  const check = new Database(cacheStoreFile(cachePath(key)));
  try {
    const ancient = check.query("SELECT scope FROM cache_scopes WHERE scope = ?").get("ancient");
    expect(ancient).toBeNull();
    const count = check.query("SELECT COUNT(*) AS total FROM cache_scopes").get() as {
      total: number;
    };
    expect(count.total).toBeLessThanOrEqual(MAX_EVIDENCE_SCOPES);
  } finally {
    check.close();
  }
});

test("a roster written before a restart is read and ordered after it", async () => {
  const key = "key-proc-restart";
  const writer = spawnWorker([
    "write",
    cacheDir,
    key,
    "child",
    "-",
    "200",
    process.env.MISTRAL_VIBE_CATALOG!,
    "-",
  ]);
  expect(await writer.exited, writer.stderr()).toBe(0);
  expect(ids(key)).toEqual(["id-child"]);

  await fetchLiveCatalogue(key, {}, catalogueResponse(["parent"]));
  expect(ids(key)).toEqual(["parent"]);
});

test("a leftover lock file from the old scheme no longer blocks writes", async () => {
  const key = "key-legacy-lock";
  await fetchLiveCatalogue(key, {}, catalogueResponse(["before"]));
  const path = cachePath(key);
  writeFileSync(`${path}.lock`, "");

  await fetchLiveCatalogue(key, {}, catalogueResponse(["after"]));
  expect(ids(key)).toEqual(["after"]);
  // The old marker is inert; nothing may rely on deleting it by hand.
  expect(existsSync(`${path}.lock`)).toBe(true);
});

test("an oversized roster is not served and a fresh response repairs the cache", async () => {
  const key = "oversized-roster";
  const path = cachePath(key);
  writeFileSync(path, JSON.stringify({
    at: Date.now(),
    entries: [{ id: "old", name: "Old" }],
    padding: " ".repeat(2_000_000),
  }));

  expect(ids(key)).toBeUndefined();
  const fallback = await fetchLiveCatalogue(key, {}, down);
  expect(fallback.map((row) => row.id)).toEqual(REVIEWED_CATALOG.map((row) => row.id));
  await fetchLiveCatalogue(key, {}, catalogueResponse(["fresh"]));
  expect(ids(key)).toEqual(["fresh"]);
});

test("a legacy roster without a generation is served and then upgraded", async () => {
  const key = "key-legacy-migrate";
  const path = cachePath(key);
  writeFileSync(
    path,
    JSON.stringify({ at: Date.now(), entries: [{ id: "legacy", name: "Legacy" }] }),
  );
  expect(ids(key)).toEqual(["legacy"]);

  await fetchLiveCatalogue(key, {}, catalogueResponse(["fresh"]));
  expect(ids(key)).toEqual(["fresh"]);
  const stored = JSON.parse(readFileSync(path, "utf8")) as {
    generation?: number;
    startedAt?: number;
  };
  expect(stored.generation).toBeGreaterThan(0);
  expect(stored.startedAt).toBeUndefined();
});

test("a newer roster remains usable after staging fails until a peer or rejection replaces it", async () => {
  const key = "volatile-newer";
  const path = cachePath(key);
  await fetchLiveCatalogue(key, {}, catalogueResponse(["old"]));
  const prior = readFileSync(path, "utf8");
  const original = plan.stageCacheFile;
  const stage = spyOn(plan, "stageCacheFile").mockImplementation(async (target, content) => {
    if (target === path) throw new Error("synthetic write failure");
    return original(target, content);
  });
  try {
    await fetchLiveCatalogue(key, {}, catalogueResponse(["new"]));
    expect(ids(key)).toEqual(["new"]);
    expect((await fetchLiveCatalogue(key, {}, down)).map(({ id }) => id)).toEqual(["new"]);
    await fetchLiveCatalogue(key, {}, catalogueResponse([]));
    expect(readScopedRoster(key)).toMatchObject({ empty: true, entries: [] });
    expect(await fetchLiveCatalogue(key, {}, down)).toEqual([]);
    expect(readFileSync(path, "utf8")).toBe(prior);
    const peer = JSON.parse(prior);
    peer.generation = readScopedRoster(key)!.generation! + 1;
    peer.entries[0].id = "peer";
    writeFileSync(path, JSON.stringify(peer));
    expect(ids(key)).toEqual(["peer"]);
    await fetchLiveCatalogue(key, {}, catalogueResponse(["latest"]));
    expect(ids(key)).toEqual(["latest"]);
    await fetchLiveCatalogue(key, {}, catalogueResponse([], 401));
    expect(readScopedRoster(key)).toBeUndefined();
  } finally {
    stage.mockRestore();
  }
});

test("a newer empty roster survives an older tombstone when staging fails", async () => {
  const key = "volatile-after-rejection";
  const path = cachePath(key);
  await fetchLiveCatalogue(key, {}, catalogueResponse([], 401));
  const stage = spyOn(plan, "stageCacheFile").mockRejectedValue(new Error("synthetic write failure"));
  try {
    await fetchLiveCatalogue(key, {}, catalogueResponse([]));
    expect(readScopedRoster(key)).toMatchObject({ empty: true, entries: [] });
    expect(await fetchLiveCatalogue(key, {}, down)).toEqual([]);

    const tombstone = JSON.parse(readFileSync(path, "utf8"));
    tombstone.generation = readScopedRoster(key)!.generation! + 1;
    writeFileSync(path, JSON.stringify(tombstone));
    expect(readScopedRoster(key)).toBeUndefined();
  } finally {
    stage.mockRestore();
  }
});

test("an unusable store still retires a rejected credential in memory", async () => {
  const key = "key-store-retire";
  await fetchLiveCatalogue(key, {}, catalogueResponse(["old"]));
  blockStore(key);
  try {
    const rejected = await fetchLiveCatalogue(key, {}, catalogueResponse([], 401));
    expect(rejected).toEqual([]);
    // The tombstone cannot land, but this process must not serve the old roster.
    expect(readScopedRoster(key)).toBeUndefined();
    const fallback = await fetchLiveCatalogue(key, {}, down);
    expect(fallback.map((row) => row.id)).toEqual(REVIEWED_CATALOG.map((row) => row.id));
  } finally {
    unblockStore(key);
  }
});

test("an older reply after two evictions cannot replace a newer same-ms reply", async () => {
  const realNow = Date.now;
  const base = realNow();
  Date.now = () => base;
  try {
    const pending: Array<(response: Response) => void> = [];
    const slow = (async () => {
      const { promise, resolve } = Promise.withResolvers<Response>();
      pending.push(resolve);
      return promise;
    }) as unknown as typeof fetch;
    const key = "key-generation-roster";

    const older = fetchLiveCatalogue(key, {}, slow);
    await rotateScopes("generation-a");
    await fetchLiveCatalogue(key, {}, catalogueResponse(["newer"]));
    await rotateScopes("generation-b");
    pending[0]!(responseFor(["older"]));
    await older;

    expect(ids(key)).toEqual(["newer"]);
  } finally {
    Date.now = realNow;
  }
}, ROTATION_TEST_TIMEOUT_MS);

test("an older success after two evictions cannot replace a newer same-ms tombstone", async () => {
  const realNow = Date.now;
  const base = realNow();
  Date.now = () => base;
  try {
    const pending: Array<(response: Response) => void> = [];
    const slow = (async () => {
      const { promise, resolve } = Promise.withResolvers<Response>();
      pending.push(resolve);
      return promise;
    }) as unknown as typeof fetch;
    const key = "key-generation-tombstone";

    const older = fetchLiveCatalogue(key, {}, slow);
    await rotateScopes("tombstone-generation-a");
    await fetchLiveCatalogue(key, {}, catalogueResponse([], 401));
    await rotateScopes("tombstone-generation-b");
    pending[0]!(responseFor(["late-success"]));
    await older;

    expect(readScopedRoster(key)).toBeUndefined();
    const fallback = await fetchLiveCatalogue(key, {}, down);
    expect(fallback.map((row) => row.id)).toEqual(REVIEWED_CATALOG.map((row) => row.id));
  } finally {
    Date.now = realNow;
  }
}, ROTATION_TEST_TIMEOUT_MS);

test("an unpersisted rejection survives ordering eviction", async () => {
  const key = "key-retired-evict";
  await fetchLiveCatalogue(key, {}, catalogueResponse(["old"]));
  blockStore(key);
  try {
    // The tombstone cannot land, so only memory knows the stored roster is
    // untrustworthy.
    await fetchLiveCatalogue(key, {}, catalogueResponse([], 401));
    expect(readScopedRoster(key)).toBeUndefined();

    await rotateScopes("retired-filler");
    expect(readScopedRoster(key)).toBeUndefined();
  } finally {
    unblockStore(key);
  }

  const fallback = await fetchLiveCatalogue(key, {}, down);
  expect(fallback.map((row) => row.id)).toEqual(REVIEWED_CATALOG.map((row) => row.id));
}, ROTATION_TEST_TIMEOUT_MS);

test("a retired scope refuses an older reply after ordering eviction", async () => {
  const key = "key-retire-generation";
  const pending: Array<(response: Response) => void> = [];
  const slow = (async () => {
    const { promise, resolve } = Promise.withResolvers<Response>();
    pending.push(resolve);
    return promise;
  }) as unknown as typeof fetch;
  blockStore(key);

  const older = fetchLiveCatalogue(key, {}, slow);
  try {
    // The newer rejection cannot persist while the store is unusable, so only
    // the in-memory retirement (and its order) protects the scope.
    await fetchLiveCatalogue(key, {}, catalogueResponse([], 401));
    expect(readScopedRoster(key)).toBeUndefined();
    await rotateScopes("retire-generation");
  } finally {
    unblockStore(key);
  }
  pending[0]!(responseFor(["resurrected"]));
  await older;

  expect(readScopedRoster(key)).toBeUndefined();
  const fallback = await fetchLiveCatalogue(key, {}, down);
  expect(fallback.map((row) => row.id)).toEqual(REVIEWED_CATALOG.map((row) => row.id));
}, ROTATION_TEST_TIMEOUT_MS);

test("a newer success clears an unpersisted retirement", async () => {
  const key = "key-retire-recovery";
  blockStore(key);
  try {
    await fetchLiveCatalogue(key, {}, catalogueResponse([], 401));
  } finally {
    unblockStore(key);
  }
  expect(readScopedRoster(key)).toBeUndefined();

  await fetchLiveCatalogue(key, {}, catalogueResponse(["recovered"]));
  expect(ids(key)).toEqual(["recovered"]);
  const fallback = await fetchLiveCatalogue(key, {}, down);
  expect(fallback.map((row) => row.id)).toEqual(["recovered"]);
});

test("cache replacement never exposes a partial file to a concurrent reader", async () => {
  const target = join(cacheDir, "atomic.json");
  const big = "x".repeat(256 * 1024);
  const writes = 16;
  const script = join(cacheDir, "writer.mjs");
  writeFileSync(
    script,
    [
      `import { replaceCacheFile } from ${JSON.stringify(
        new URL("../extensions/lib/plan.js", import.meta.url).href,
      )};`,
      "const [target] = process.argv.slice(2);",
      `const big = "x".repeat(${big.length});`,
      `for (let marker = 0; marker < ${writes}; marker += 1) {`,
      "  await replaceCacheFile(target, JSON.stringify({ marker, big }));",
      '  if (marker === 0) await new Promise(resolve => process.stdin.once("data", resolve));',
      "}",
    ].join("\n"),
  );

  const child = spawn(process.execPath, [script, target], { stdio: ["pipe", "ignore", "pipe"] });
  let stderr = "";
  child.stderr?.on("data", (chunk: Buffer) => {
    stderr += chunk.toString();
  });
  const { promise: exited, resolve: childExited } = Promise.withResolvers<number>();
  child.on("exit", (code) => childExited(code ?? 1));
  const readMarker = () => {
    const snapshot = JSON.parse(readFileSync(target, "utf8")) as { marker: number; big: string };
    expect(snapshot.big === big).toBe(true);
    expect(snapshot.marker).toBeGreaterThanOrEqual(0);
    expect(snapshot.marker).toBeLessThan(writes);
    return snapshot.marker;
  };
  try {
    await untilFile(target);
    expect(readMarker()).toBe(0);
    child.stdin.end("go");
    const deadline = Date.now() + 3000;
    do {
      readMarker();
      await new Promise<void>((resolve) => setImmediate(resolve));
    } while (child.exitCode === null && child.signalCode === null && Date.now() < deadline);
    expect(child.exitCode, stderr).toBe(0);
    expect(readMarker()).toBe(writes - 1);
  } finally {
    if (child.exitCode === null && child.signalCode === null) child.kill();
    await exited;
  }
});

test("cache publication reaps only old temporary files in its cache family", async () => {
  const target = join(cacheDir, "quota.json");
  const orphan = `${target}.3141.1.tmp`;
  const active = `${target}.3141.2.tmp`;
  const unrelated = join(cacheDir, "unrelated.json.3141.1.tmp");
  const old = new Date(Date.now() - 2 * 60 * 60 * 1000);
  for (const path of [orphan, active, unrelated]) writeFileSync(path, "unfinished");
  for (const path of [orphan, unrelated]) utimesSync(path, old, old);
  await replaceCacheFile(target, "{}");
  expect(existsSync(orphan)).toBe(false);
  expect(existsSync(active)).toBe(true);
  expect(existsSync(unrelated)).toBe(true);
});

test("an unwritable quota cache still returns the live meters", async () => {
  const blocker = join(cacheDir, "blocker");
  writeFileSync(blocker, "not a directory");
  const previous = process.env.MISTRAL_VIBE_QUOTA;
  process.env.MISTRAL_VIBE_QUOTA = join(blocker, "quota.json");
  const send = (async () =>
    new Response(
      JSON.stringify({ vibe_budget: { usage_percentage: 7, initial_budget: 100 } }),
      { status: 200, headers: { "content-type": "application/json" } },
    )) as unknown as typeof fetch;
  try {
    const { quota } = await requestQuota("blocked-key", undefined, send);
    expect(quota).toMatchObject({ usedPercent: 7, budget: 100 });
    expect(readQuota("blocked-key")).toBeUndefined();
  } finally {
    process.env.MISTRAL_VIBE_QUOTA = previous;
  }
});

test("quota and tenant caches stay scoped to their credential", async () => {
  const send = (async () =>
    new Response(
      JSON.stringify({ vibe_budget: { usage_percentage: 3, initial_budget: 100 } }),
      { status: 200, headers: { "content-type": "application/json" } },
    )) as unknown as typeof fetch;
  await requestQuota("scope-key-a", undefined, send);
  expect(readQuota("scope-key-a")?.usedPercent).toBe(3);
  expect(readQuota("scope-key-b")).toBeUndefined();
  await replaceCacheFile(join(cacheDir, "unrelated.json"), "{}");
  expect(readQuota("scope-key-a")?.usedPercent).toBe(3);
});
