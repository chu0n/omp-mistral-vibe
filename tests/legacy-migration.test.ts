import { expect, mock, test } from "bun:test";

type Credential = Record<string, unknown> & { type?: string };
type Row = { id?: number; credential?: Credential };

interface FixtureStore {
  rows: Row[];
  calls: { upserted: Credential[]; removed: number[] };
  list(): Row[];
  upsert(provider: string, credential: unknown): Promise<void>;
  removeById(provider: string, id: number): Promise<boolean>;
}

// extensions/index.ts imports the host provider module, so it cannot be imported
// statically here: the stubs must be installed before it loads.
mock.module("@oh-my-pi/pi-ai/providers/register-builtins", () => ({
  streamOpenAICompletions: () => { throw new Error("No inference allowed in offline tests"); },
}));
mock.module("@oh-my-pi/pi-ai", () => ({
  createAssistantMessageEventStream: () => { throw new Error("No inference allowed in offline tests"); },
}));
const { migrateLegacyKey } = await import("../extensions/index.js");

/** The `CredentialsApi` subset the migration uses. */
function store(rows: Row[]): FixtureStore {
  const calls: { upserted: Credential[]; removed: number[] } = { upserted: [], removed: [] };
  const api: FixtureStore = {
    rows,
    calls,
    list() {
      return this.rows;
    },
    async upsert(_provider: string, credential: unknown) {
      const next = credential as Credential;
      calls.upserted.push(next);
      this.rows.push({ id: 100 + calls.upserted.length, credential: next });
    },
    async removeById(_provider: string, id: number) {
      calls.removed.push(id);
      this.rows = this.rows.filter((row) => row.id !== id);
      return true;
    },
  };
  return api;
}

function context(fake: FixtureStore, key: string | (() => Promise<string | undefined>) = "fixture-key") {
  return {
    modelRegistry: {
      authStorage: { credentials: fake },
      getApiKeyForProvider: async () => (typeof key === "function" ? key() : key),
    },
  } as never;
}

test("migrates one legacy API key to the OAuth shape the projection reads", async () => {
  const fake = store([{ id: 1, credential: { type: "api_key", key: "legacy" } }]);
  await migrateLegacyKey(context(fake, "legacy"));
  expect(fake.calls.upserted).toHaveLength(1);
  const [credential] = fake.calls.upserted;
  expect(credential).toMatchObject({ type: "oauth", access: "legacy", refresh: "", mode: "api_key" });
  expect(String(credential.accountId)).toMatch(/^api-key:[0-9a-f]{16}$/);
  expect(credential).not.toHaveProperty("key");
  expect(fake.calls.removed).toEqual([1]);
  expect(fake.rows.map((row) => row.credential?.type)).toEqual(["oauth"]);
});

test("keeps the source and email of the migrated key row", async () => {
  const fake = store([{
    id: 1,
    credential: { type: "api_key", key: "legacy", source: "login", email: "a@b.c" },
  }]);
  await migrateLegacyKey(context(fake, "legacy"));
  expect(fake.calls.upserted[0]).toMatchObject({ source: "login", email: "a@b.c" });
});

test("rekeys a row whose account id predates the workspace", async () => {
  const fake = store([{
    id: 3,
    credential: {
      type: "oauth",
      access: "id-token",
      refresh: "grant",
      expires: 1,
      subject: "subject-1",
      tenant: { organizationId: "org", workspaceId: "ws" },
      accountId: "subject-1",
    },
  }]);
  await migrateLegacyKey(context(fake));
  expect(fake.calls.upserted).toHaveLength(1);
  expect(fake.calls.upserted[0]).toMatchObject({
    accountId: "subject-1:ws",
    access: "id-token",
    refresh: "grant",
    orgId: "org",
    projectId: "ws",
  });
  expect(fake.calls.removed).toEqual([3]);
});

test("uses the standard ids when a row carries no tenant shadow", async () => {
  const fake = store([{
    id: 4,
    credential: {
      type: "oauth",
      access: "id-token",
      refresh: "grant",
      subject: "subject-1",
      orgId: "org",
      projectId: "ws",
      accountId: "subject-1",
    },
  }]);
  await migrateLegacyKey(context(fake));
  expect(fake.calls.upserted[0]).toMatchObject({ accountId: "subject-1:ws" });
});

test("leaves an up-to-date row alone", async () => {
  const fake = store([{
    id: 5,
    credential: {
      type: "oauth",
      access: "id-token",
      refresh: "grant",
      subject: "subject-1",
      tenant: { organizationId: "org", workspaceId: "ws" },
      accountId: "subject-1:ws",
    },
  }]);
  await migrateLegacyKey(context(fake));
  expect(fake.calls).toEqual({ upserted: [], removed: [] });
});

test("leaves a row the plugin did not write alone", async () => {
  const fake = store([{ id: 6, credential: { type: "oauth", access: "x", refresh: "y", expires: 1 } }]);
  await migrateLegacyKey(context(fake));
  expect(fake.calls).toEqual({ upserted: [], removed: [] });
});

for (const missing of ["list", "upsert", "removeById"] as const) {
  test(`silently skips an older host without ${missing}`, async () => {
    const fake = store([{ id: 1, credential: { type: "api_key", key: "legacy" } }]);
    delete (fake as unknown as Record<string, unknown>)[missing];
    await migrateLegacyKey(context(fake));
    expect(fake.calls.upserted).toEqual([]);
    expect(fake.rows[0]?.credential?.type).toBe("api_key");
  });
}

test("does not migrate when the host resolves no key", async () => {
  const fake = store([{ id: 1, credential: { type: "api_key", key: "legacy" } }]);
  await migrateLegacyKey(context(fake, async () => undefined));
  expect(fake.calls.upserted).toEqual([]);
});

test("does not migrate when the host resolves an empty key", async () => {
  const fake = store([{ id: 1, credential: { type: "api_key", key: "legacy" } }]);
  await migrateLegacyKey(context(fake, ""));
  expect(fake.calls.upserted).toEqual([]);
});

test("swallows an upsert rejection and keeps the legacy row", async () => {
  const fake = store([{ id: 1, credential: { type: "api_key", key: "legacy" } }]);
  fake.upsert = async () => {
    throw new Error("host failure");
  };
  await migrateLegacyKey(context(fake));
  expect(fake.rows[0]?.credential?.type).toBe("api_key");
});

test("a row another writer replaced during the key read is left alone", async () => {
  const fake = store([{ id: 1, credential: { type: "api_key", key: "legacy" } }]);
  await migrateLegacyKey(context(fake, async () => {
    fake.rows = [{ id: 1, credential: { type: "oauth", access: "fresh", refresh: "r", mode: "api_key" } }];
    return "legacy";
  }));
  expect(fake.calls.upserted).toEqual([]);
  expect(fake.calls.removed).toEqual([]);
  expect(fake.rows[0]?.credential).toMatchObject({ type: "oauth", access: "fresh" });
});
