import { expect, mock, test } from "bun:test";
import { PLAN_PROVIDER_ID } from "../extensions/lib/provider.js";

type ApiKeyCredential = {
  type: "api_key";
  key: string;
  source?: string;
  accountId?: string;
  email?: string;
};
type OAuthCredential = { type: "oauth"; access: string; refresh: string; expires: number; mode: string };
type Credential = ApiKeyCredential | OAuthCredential;
type Row = { id?: number; credential?: Credential };

// extensions/index.ts imports the host provider module; offline tests must stub it.
mock.module("@oh-my-pi/pi-ai/providers/register-builtins", () => ({
  streamOpenAICompletions: () => { throw new Error("No inference allowed in offline tests"); },
}));
mock.module("@oh-my-pi/pi-ai", () => ({
  createAssistantMessageEventStream: () => { throw new Error("No inference allowed in offline tests"); },
}));
const { migrateLegacyKey } = await import("../extensions/index.js");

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
  expect(fake.rows).toHaveLength(1);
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

for (const missing of ["getOAuth", "list", "upsertOAuth"] as const) {
  test(`silently skips an older host without ${missing}`, async () => {
    const fake = store([{ id: 1, credential: { type: "api_key", key: "legacy" } }]);
    delete (fake as unknown as Record<string, unknown>)[missing];
    await migrateLegacyKey(context(fake));
    expect(fake.calls).toEqual([]);
    expect(fake.rows[0]?.credential?.type).toBe("api_key");
  });
}

test("does not migrate when the host resolves no key", async () => {
  const fake = store([{ id: 1, credential: { type: "api_key", key: "legacy" } }]);
  await migrateLegacyKey(context(fake, async () => undefined));
  expect(fake.calls).toEqual([]);
});

test("does not migrate when the host resolves an empty key", async () => {
  const fake = store([{ id: 1, credential: { type: "api_key", key: "legacy" } }]);
  await migrateLegacyKey(context(fake, ""));
  expect(fake.calls).toEqual([]);
});

test("swallows an upsert rejection and keeps the legacy row", async () => {
  const fake = store([{ id: 1, credential: { type: "api_key", key: "legacy" } }]);
  fake.upsertOAuth = async () => {
    throw new Error("host failure");
  };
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

test("keeps the legacy row identity", async () => {
  const fake = store([{
    id: 1,
    credential: { type: "api_key", key: "legacy", source: "login", accountId: "acct-42", email: "a@b.c" },
  }]);
  await migrateLegacyKey(context(fake, "legacy"));
  expect(fake.calls).toEqual([{
    type: "oauth",
    source: "login",
    accountId: "acct-42",
    email: "a@b.c",
    access: "legacy",
    refresh: "",
    expires: Number.MAX_SAFE_INTEGER,
    mode: "api_key",
  }]);
  expect(fake.rows[0]?.credential).toMatchObject({ source: "login", accountId: "acct-42", email: "a@b.c" });
  expect(fake.rows[0]?.credential).not.toHaveProperty("key");
});
