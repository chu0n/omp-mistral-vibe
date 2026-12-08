import { expect, test } from "bun:test";
import { migrateLegacyKey } from "../extensions/index.js";
import { PLAN_PROVIDER_ID } from "../extensions/lib/provider.js";

type Credential = { type: "api_key"; key: string } | { type: "oauth"; access: string; refresh: string; expires: number; mode: string };
type Row = { id?: number; credential?: Credential };

function context(store: {
  rows: Row[];
  getOAuth?: (provider: string) => unknown;
  list?: (provider: string) => Row[];
  upsertOAuth?: (provider: string, credential: unknown) => Promise<unknown>;
}, key: string | (() => Promise<string | undefined>) = "fixture-key") {
  return {
    modelRegistry: {
      authStorage: { credentials: store },
      getApiKeyForProvider: async () =>
        typeof key === "function" ? key() : key,
    },
  } as never;
}

function store(rows: Row[]) {
  const calls: unknown[] = [];
  return {
    rows,
    calls,
    getOAuth() {
      return this.rows.find((row) => row.credential?.type === "oauth")?.credential;
    },
    list() {
      return this.rows;
    },
    async upsertOAuth(_provider: string, credential: unknown) {
      calls.push(credential);
      this.rows = this.rows.filter((row) => row.credential?.type !== "api_key");
      this.rows.push({ id: 2, credential: credential as Credential });
    },
  };
}

test("migrates one legacy API key through the atomic OAuth upsert", async () => {
  const fake = store([{ id: 1, credential: { type: "api_key", key: "legacy" } }]);
  await migrateLegacyKey(context(fake, "legacy"));
  expect(fake.calls).toEqual([
    { type: "oauth", access: "legacy", refresh: "", expires: Number.MAX_SAFE_INTEGER, mode: "api_key" },
  ]);
  expect(fake.rows.map((row) => row.credential?.type)).toEqual(["oauth"]);
});

test("does not migrate over an existing OAuth login", async () => {
  const fake = store([
    { id: 1, credential: { type: "api_key", key: "legacy" } },
    { id: 2, credential: { type: "oauth", access: "new", refresh: "r", expires: 1, mode: "oauth" } },
  ]);
  await migrateLegacyKey(context(fake));
  expect(fake.calls).toEqual([]);
});

test("does not migrate a multi-account store", async () => {
  const fake = store([
    { id: 1, credential: { type: "api_key", key: "a" } },
    { id: 2, credential: { type: "api_key", key: "b" } },
  ]);
  await migrateLegacyKey(context(fake));
  expect(fake.calls).toEqual([]);
});

test("skips a host without the atomic OAuth upsert", async () => {
  const fake = { rows: [{ id: 1, credential: { type: "api_key" as const, key: "legacy" } }] };
  await migrateLegacyKey(context(fake));
  expect(fake.rows[0]?.credential?.type).toBe("api_key");
});

test("a login completing during the key read wins", async () => {
  const fake = store([{ id: 1, credential: { type: "api_key", key: "legacy" } }]);
  await migrateLegacyKey(context(fake, async () => {
    fake.rows = [{ id: 9, credential: { type: "oauth", access: "fresh", refresh: "r", expires: 1, mode: "oauth" } }];
    return "legacy";
  }));
  expect(fake.calls).toEqual([]);
  const credential = fake.rows[0]?.credential;
  expect(credential?.type).toBe("oauth");
  expect(credential?.type === "oauth" ? credential.access : undefined).toBe("fresh");
});

test("swallows an upsert rejection and keeps the legacy row", async () => {
  const fake = store([{ id: 1, credential: { type: "api_key", key: "legacy" } }]);
  fake.upsertOAuth = async () => {
    throw new Error("host failure");
  };
  await migrateLegacyKey(context(fake));
  expect(fake.rows[0]?.credential?.type).toBe("api_key");
});
