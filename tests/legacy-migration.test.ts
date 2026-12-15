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
const { migrateLegacyKey, reconcileRowIdentities } = await import("../extensions/index.js");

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

function context(fake: FixtureStore, key: string | (() => Promise<string | undefined>) = "fixture-key", id = 1) {
  return {
    modelRegistry: {
      authStorage: { credentials: fake },
      getApiKeyWithCredentialForProvider: async () => ({
        apiKey: typeof key === "function" ? await key() : key,
        credentialId: id,
      }),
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

test("does not move an older rotating grant outside the host refresh lease", async () => {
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
  expect(fake.calls).toEqual({ upserted: [], removed: [] });
  expect(fake.rows[0]?.credential).toMatchObject({ accountId: "subject-1", refresh: "grant" });
});

test("migration never copies an override or another pool row into the stored key", async () => {
  const first = { id: 1, credential: { type: "api_key", key: "legacy" } };
  const lone = store([first]);
  await migrateLegacyKey(context(lone, "override", 9));
  expect(lone.calls).toEqual({ upserted: [], removed: [] });

  const pool = store([first, { id: 2, credential: { type: "api_key", key: "other" } }]);
  await migrateLegacyKey(context(pool, "legacy"));
  expect(pool.calls).toEqual({ upserted: [], removed: [] });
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

const seat = (extra: Record<string, unknown>) => ({
  type: "oauth",
  access: "id-token",
  refresh: "grant",
  expires: 1,
  subject: "subject-1",
  tenant: { organizationId: "org", workspaceId: "ws" },
  ...extra,
});

test("a pre-workspace duplicate row is dropped once the qualified row exists", async () => {
  const fake = store([
    { id: 1, credential: seat({ accountId: "subject-1" }) },
    { id: 2, credential: seat({ accountId: "subject-1:ws" }) },
  ]);
  await reconcileRowIdentities(context(fake));
  expect(fake.calls.removed).toEqual([1]);
  // Removing the duplicate must never write a row: that would copy the grant.
  expect(fake.calls.upserted).toEqual([]);
  expect(fake.rows.map((row) => row.credential?.accountId)).toEqual(["subject-1:ws"]);
});

test("a pre-workspace row with no qualified twin is kept so its refresh can rekey it", async () => {
  const fake = store([{ id: 1, credential: seat({ accountId: "subject-1" }) }]);
  await reconcileRowIdentities(context(fake));
  expect(fake.calls).toEqual({ upserted: [], removed: [] });
});

test("another workspace's qualified row does not orphan a legacy row", async () => {
  const fake = store([
    { id: 1, credential: seat({ accountId: "subject-1", tenant: { organizationId: "org", workspaceId: "ws-a" } }) },
    { id: 2, credential: seat({ accountId: "subject-1:ws-b", tenant: { organizationId: "org", workspaceId: "ws-b" } }) },
  ]);
  await reconcileRowIdentities(context(fake));
  expect(fake.calls).toEqual({ upserted: [], removed: [] });
  expect(fake.rows).toHaveLength(2);
});

test("reconciliation leaves an already-qualified store untouched", async () => {
  const fake = store([
    { id: 1, credential: seat({ accountId: "subject-1:ws" }) },
    { id: 2, credential: seat({ accountId: "subject-2:ws" }) },
  ]);
  await reconcileRowIdentities(context(fake));
  expect(fake.calls).toEqual({ upserted: [], removed: [] });
});

test("a row another writer replaced during the key read is left alone", async () => {
  const fake = store([{ id: 1, credential: { type: "api_key", key: "legacy" } }]);
  await migrateLegacyKey(context(fake, async () => {
    fake.rows = [{ id: 1, credential: { type: "api_key", key: "replacement" } }];
    return "legacy";
  }));
  expect(fake.calls.upserted).toEqual([]);
  expect(fake.calls.removed).toEqual([]);
  expect(fake.rows[0]?.credential).toMatchObject({ type: "api_key", key: "replacement" });
});
