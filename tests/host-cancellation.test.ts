/**
 * Host cancellation and lifecycle tests. Stock OMP 19.4.9 calls
 * `fetchDynamicModels` without a signal and never cancels a running discovery
 * on session switch/shutdown, so the plugin cancels the attempt it can see.
 * These tests use a real loopback socket: an abort must close it, and a late
 * reply must not reach the roster or the status.
 */

import { afterEach, beforeEach, expect, mock, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  catalogueStatus,
  fetchLiveCatalogue,
  readScopedRoster,
  resetCatalogueState,
} from "../extensions/lib/catalog.js";
import { cachedAudienceForAccess, forgetCredentialBindings, rememberCredentialTenant } from "../extensions/lib/plan.js";
import { BOOTSTRAP_MODEL_ID, PLAN_PROVIDER_ID, createPlanProvider, resetRosterWarmAttempts, warmPlanRosters } from "../extensions/lib/provider.js";
import { planUsageProvider } from "../extensions/lib/usage.js";

type RegisteredProvider = {
  fetchDynamicModels?: (
    apiKey: string | undefined,
    context?: { apiKey?: string; baseUrl?: string; signal?: AbortSignal },
  ) => Promise<unknown>;
};

mock.module("@oh-my-pi/pi-ai/providers/register-builtins", () => ({
  streamOpenAICompletions: () => { throw new Error("Cancellation tests must not invoke inference"); },
}));
mock.module("@oh-my-pi/pi-ai", () => ({
  createAssistantMessageEventStream: () => { throw new Error("Cancellation tests must not invoke inference"); },
}));

type Stub = {
  server: Server;
  baseUrl: string;
  requestCount: () => number;
  nextRequest: () => Promise<void>;
  closed: () => Promise<void>;
  close: () => Promise<void>;
};

/** A catalogue endpoint that never answers, so only an abort can settle it. */
async function hangingCatalogue(): Promise<Stub> {
  let requests = 0;
  let closedCount = 0;
  const requestWaiters: Array<() => void> = [];
  const closeWaiters: Array<() => void> = [];
  const server = createServer((req, res) => {
    if (!String(req.url).includes("/model-catalog")) {
      res.writeHead(404).end();
      return;
    }
    requests += 1;
    for (const waiter of requestWaiters.splice(0)) waiter();
    res.on("close", () => {
      if (res.writableEnded) return;
      closedCount += 1;
      for (const waiter of closeWaiters.splice(0)) waiter();
    });
  });
  const listening = Promise.withResolvers<void>();
  server.once("error", listening.reject);
  server.listen(0, "127.0.0.1", listening.resolve);
  await listening.promise;
  const address = server.address();
  if (typeof address !== "object" || address === null) throw new Error("stub server has no port");
  return {
    server,
    baseUrl: `http://127.0.0.1:${address.port}/v1`,
    requestCount: () => requests,
    nextRequest: () => {
      if (requests > 0) return Promise.resolve();
      const { promise, resolve } = Promise.withResolvers<void>();
      requestWaiters.push(resolve);
      return promise;
    },
    closed: () => {
      if (closedCount > 0) return Promise.resolve();
      const { promise, resolve } = Promise.withResolvers<void>();
      closeWaiters.push(resolve);
      return promise;
    },
    close: () => {
      const { promise, resolve } = Promise.withResolvers<void>();
      server.closeAllConnections?.();
      server.close(() => resolve());
      return promise;
    },
  };
}

const realEnv = { ...process.env };
let home: string;
let stub: Stub | undefined;

beforeEach(async () => {
  home = mkdtempSync(join(tmpdir(), "vibe-cancel-"));
  process.env.PI_CODING_AGENT_DIR = home;
  process.env.MISTRAL_VIBE_CATALOG = join(home, "catalog.json");
  process.env.MISTRAL_VIBE_TENANT = join(home, "tenant.json");
  process.env.MISTRAL_VIBE_QUOTA = join(home, "quota.json");
  process.env.MISTRAL_VIBE_UI = join(home, "ui.json");
  process.env.MISTRAL_VIBE_LIVE_MODELS = "1";
  resetCatalogueState();
  resetRosterWarmAttempts();
  stub = await hangingCatalogue();
  process.env.MISTRAL_VIBE_BASE = stub.baseUrl;
});

afterEach(async () => {
  await stub?.close();
  stub = undefined;
  rmSync(home, { recursive: true, force: true });
  for (const key of Object.keys(process.env)) {
    if (!(key in realEnv)) delete process.env[key];
  }
  Object.assign(process.env, realEnv);
});

/** Load the extension after the host-only transport mock is installed. */
async function loadProviderConfig(): Promise<{
  registered: () => RegisteredProvider;
  hooks: Record<string, (event: unknown, ctx: unknown) => unknown>;
  status: (ctx: unknown) => Promise<string>;
}> {
  let config: RegisteredProvider | undefined;
  let status: (args: string, ctx: unknown) => Promise<string>;
  const hooks: Record<string, (event: unknown, ctx: unknown) => unknown> = {};
  const plugin = (await import("../extensions/index.js")).default;
  plugin({
    registerProvider: (_id: string, value: RegisteredProvider) => {
      config = value;
    },
    on: (name: string, handler: (event: unknown, ctx: unknown) => unknown) => {
      hooks[name] = handler;
    },
    registerCommand: (_name: string, command: { handler: typeof status }) => { status = command.handler; },
    registerFlag: () => { },
    getFlag: () => undefined,
    getThinkingLevel: () => "high",
  } as never);
  return {
    registered: () => {
      if (!config) throw new Error("provider was not registered");
      return config;
    },
    hooks,
    status: (ctx) => status("status", ctx),
  };
}

test("the provider closes the socket when the host supplies an abort signal", async () => {
  const provider = createPlanProvider();
  const controller = new AbortController();
  const pending = provider.fetchDynamicModels!("key-host-signal", {
    apiKey: "key-host-signal",
    baseUrl: stub!.baseUrl,
    signal: controller.signal,
  });
  await stub!.nextRequest();
  controller.abort();

  await expect(pending).rejects.toThrow();
  await stub!.closed();
  expect(readScopedRoster("key-host-signal")).toBeUndefined();
  expect(catalogueStatus("key-host-signal").outcome).toBe("unavailable");
});

test("a session switch aborts discovery and leaves the roster and status alone", async () => {
  await fetchLiveCatalogue(
    "key-switch",
    {},
    async () => new Response(JSON.stringify({
      models: [{
        id: "kept-model",
        label: "Kept",
        max_context_length: 128_000,
        capabilities: { function_calling: true },
        parameters: { reasoning: ["low"] },
      }],
    }), { status: 200, headers: { "content-type": "application/json" } }),
  );
  expect(readScopedRoster("key-switch")?.entries.map((entry) => entry.id)).toEqual(["kept-model"]);

  const { registered, hooks } = await loadProviderConfig();
  const pending = registered().fetchDynamicModels!("key-switch");
  await stub!.nextRequest();
  await hooks.session_switch!({}, {
    hasUI: false,
    modelRegistry: {},
  });

  await expect(pending).rejects.toThrow();
  await stub!.closed();
  // The aborted attempt wrote neither a fallback roster nor a fallback status.
  expect(readScopedRoster("key-switch")?.entries.map((entry) => entry.id)).toEqual(["kept-model"]);
  expect(catalogueStatus("key-switch")).toMatchObject({ outcome: "live", ids: ["kept-model"] });
});

test("a session shutdown aborts discovery and writes nothing", async () => {
  const { registered, hooks } = await loadProviderConfig();
  const pending = registered().fetchDynamicModels!("key-shutdown");
  await stub!.nextRequest();
  await hooks.session_shutdown!({}, {});

  await expect(pending).rejects.toThrow();
  await stub!.closed();
  expect(readScopedRoster("key-shutdown")).toBeUndefined();
  expect(catalogueStatus("key-shutdown").outcome).toBe("unavailable");
});

test("session start persists a legacy row's audience for a cold usage reader", async () => {
  process.env.MISTRAL_VIBE_LIVE_MODELS = "0";
  process.env.MISTRAL_VIBE_BASE = "https://bound-api.test/v1";
  const tenant = { organizationId: "org-legacy", workspaceId: "ws-legacy" };
  const row = (id: string, audience: string) => ({
    credential: {
      type: "oauth", access: `synthetic-${id}`, expires: Date.now() + 900_000,
      accountId: id, issuer: "https://issuer.test", clientId: "client", audience, tenant,
    },
  });
  const rows = [
    row("allowed", "https://bound-api.test"),
    row("elsewhere", "https://other-api.test"),
  ];
  const access = rows[0]!.credential.access;
  const { hooks } = await loadProviderConfig();
  await hooks.session_start!({}, {
    hasUI: false,
    modelRegistry: { authStorage: { credentials: { list: () => rows } } },
  });
  // The contract is that a later process can read the binding, not that a
  // particular number of cache files exists. Session start writes it on a
  // bounded background budget, so poll rather than assume it has landed.
  for (let attempt = 0; attempt < 200; attempt += 1) {
    forgetCredentialBindings();
    if (cachedAudienceForAccess(access, { accountId: "allowed" })) break;
    await Bun.sleep(10);
  }
  forgetCredentialBindings();
  expect(cachedAudienceForAccess(access, { accountId: "allowed" })).toBe("https://bound-api.test");
  expect(cachedAudienceForAccess(access)).toBe("https://bound-api.test");
  // A different process will have no bearer bindings in memory.
  for (let index = 0; index < 64; index++) rememberCredentialTenant(`evict-${index}`, undefined);
  const requests: string[] = [];
  const send = (async (url: string, init?: RequestInit) => {
    requests.push(url);
    expect(new Headers(init?.headers).get("x-external-workspace-id")).toBe(tenant.workspaceId);
    return Response.json({ vibe_budget: { usage_percentage: 25, initial_budget: 100 } });
  }) as unknown as typeof fetch;
  const probe = (index: number) => {
    const { accountId, access } = rows[index]!.credential;
    return planUsageProvider.fetchUsage({
      provider: PLAN_PROVIDER_ID,
      credential: { type: "oauth", accountId, accessToken: access },
    }, { fetch: send });
  };
  expect((await probe(0))?.metadata?.vibeQuota).toMatchObject({ usedPercent: 25 });
  expect(requests).toHaveLength(2);
  expect(await probe(1)).toBeNull();
  expect(requests).toHaveLength(2);
});

test("roster warming skips fresh rows, continues after failure, and uses one deadline", async () => {
  const catalogue = (id: string) => Response.json({
    models: [{ id, label: id, max_context_length: 16_000, capabilities: { function_calling: true } }],
  });
  await fetchLiveCatalogue("fresh", {}, async () => catalogue("fresh-roster"));
  await fetchLiveCatalogue("stale", {}, async () => catalogue("old-roster"));
  for (const name of readdirSync(home).filter((entry) => entry.startsWith("catalog.json.") && entry.endsWith(".json"))) {
    const path = join(home, name);
    const content = JSON.parse(readFileSync(path, "utf8"));
    if (content.entries?.[0]?.id === "old-roster") {
      writeFileSync(path, JSON.stringify({ ...content, at: Date.now() - 3 * 60 * 60_000 }));
    }
  }
  const turn = (access: string) => ({
    access, refresh: "", expires: Number.MAX_SAFE_INTEGER, mode: "api_key" as const,
  });
  const controller = new AbortController();
  const first = Promise.withResolvers<Response>();
  const entered = Promise.withResolvers<void>();
  const hanging = Promise.withResolvers<void>();
  const requests: string[] = [];
  const realFetch = globalThis.fetch;
  const realTimeout = AbortSignal.timeout;
  let wholePass = true;
  AbortSignal.timeout = (ms) => {
    if (!wholePass || ms !== 12_000) return realTimeout(ms);
    wholePass = false;
    return controller.signal;
  };
  globalThis.fetch = (async (_url: unknown, init?: RequestInit) => {
    const key = new Headers(init?.headers).get("authorization")!.slice(7);
    requests.push(key);
    if (key === "stale") {
      entered.resolve();
      return first.promise;
    }
    if (key === "failed") return new Response(null, { status: 502 });
    hanging.resolve();
    const pending = Promise.withResolvers<Response>();
    init?.signal?.addEventListener("abort", () => pending.reject(init.signal!.reason), { once: true });
    return pending.promise;
  }) as unknown as typeof fetch;
  try {
    const warm = warmPlanRosters(["fresh", "stale", "failed", "cold", "past-deadline"].map(turn));
    await entered.promise;
    expect(requests).toEqual(["stale"]);
    first.resolve(catalogue("new-roster"));
    await hanging.promise;
    expect(readScopedRoster("stale")?.entries.map((entry) => entry.id)).toEqual(["new-roster"]);
    controller.abort();
    await warm;
    expect(requests).toEqual(["stale", "failed", "cold"]);
    expect(readScopedRoster("cold")).toBeUndefined();
  } finally {
    controller.abort();
    globalThis.fetch = realFetch;
    AbortSignal.timeout = realTimeout;
  }
});

test("session start never warms stored rows when live models are disabled", async () => {
  process.env.MISTRAL_VIBE_LIVE_MODELS = "0";
  const { hooks, status } = await loadProviderConfig();
  const realFetch = globalThis.fetch;
  let requests = 0;
  let online = 0;
  globalThis.fetch = (async () => {
    requests += 1;
    return Response.json({ models: [] });
  }) as unknown as typeof fetch;
  try {
    const ctx = {
      hasUI: false, ui: {},
      modelRegistry: {
        getApiKeyForProvider: async () => "cold-key",
        refreshDiscoverableProviders: async () => { online++; },
        authStorage: {
          usage: { reports: async () => [] }, credentials: {
            list: () => [
              { credential: { type: "oauth", access: "cold-key", mode: "api_key", expires: Number.MAX_SAFE_INTEGER } },
            ]
          }
        },
      },
    };
    await hooks.session_start!({}, ctx);
    hooks.resources_discover!({ reason: "reload" }, ctx);
    await status(ctx);
    expect(online).toBe(0);
    expect(requests).toBe(0);
    expect(readScopedRoster("cold-key")).toBeUndefined();
  } finally {
    globalThis.fetch = realFetch;
  }
});

test("discovery refreshes on activity, backs off transient failures and forces reload", async () => {
  const { registered, hooks, status } = await loadProviderConfig();
  const realFetch = globalThis.fetch;
  const realNow = Date.now;
  let now = realNow();
  let id = "roster-a";
  let fail = false;
  let requests = 0;
  let online = 0;
  Date.now = () => now;
  globalThis.fetch = (async () => {
    requests++;
    return fail ? new Response(null, { status: 503 }) : Response.json({
      models: [{ id, label: id, capabilities: { function_calling: true } }],
    });
  }) as typeof fetch;
  const ctx = {
    hasUI: false, ui: {},
    modelRegistry: {
      getApiKeyForProvider: async () => "activity-key",
      refreshDiscoverableProviders: async (providers: string[], strategy: string) => {
        expect(providers).toEqual([PLAN_PROVIDER_ID]);
        expect(strategy).toBe("online");
        online++;
        await registered().fetchDynamicModels!("activity-key");
      },
    },
  };
  const activity = async () => {
    void hooks.turn_end!({}, ctx);
    await status(ctx);
  };
  const roster = () => readScopedRoster("activity-key")?.entries.map(({ id }) => id);
  try {
    await hooks.session_start!({}, ctx);
    await status(ctx);
    expect(roster()).toEqual(["roster-a"]);
    now += 599_999;
    await activity();
    expect(requests).toBe(1);
    id = "roster-b";
    now++;
    expect(requests).toBe(1);
    await activity();
    expect(roster()).toEqual(["roster-b"]);
    expect(requests).toBe(2);

    fail = true;
    now += 600_000;
    await activity();
    expect(roster()).toEqual(["roster-b"]);
    expect(requests).toBe(3);
    now += 29_999;
    await activity();
    expect(requests).toBe(3);
    now++;
    await activity();
    expect(requests).toBe(4);
    now += 59_999;
    await activity();
    expect(requests).toBe(4);
    now++;
    fail = false;
    id = "roster-c";
    await activity();
    expect(roster()).toEqual(["roster-c"]);
    expect(requests).toBe(5);

    id = "roster-reload";
    void hooks.resources_discover!({ reason: "startup" }, ctx);
    await status(ctx);
    expect(requests).toBe(5);
    void hooks.resources_discover!({ reason: "reload" }, ctx);
    await Promise.all([status(ctx), status(ctx)]);
    expect(roster()).toEqual(["roster-reload"]);
    expect(requests).toBe(6);
    expect(online).toBe(requests);

    // A success resets the next transient delay to 30 seconds.
    fail = true;
    now += 600_000;
    await activity();
    now += 30_000;
    await activity();
    expect(requests).toBe(8);
  } finally {
    hooks.session_shutdown!({}, {});
    Date.now = realNow;
    globalThis.fetch = realFetch;
  }
});

test("a stale expired picker row does not bypass the selected row's discovery backoff", async () => {
  const { registered, hooks, status } = await loadProviderConfig();
  const expired = {
    type: "oauth", mode: "api_key", access: "expired-picker", refresh: "", expires: Date.now() - 1,
  };
  const realFetch = globalThis.fetch;
  const requests: string[] = [];
  globalThis.fetch = (async (_url, init) => {
    requests.push(new Headers(init?.headers).get("authorization")!);
    return new Response(null, { status: 503 });
  }) as typeof fetch;
  const online = mock(async () => { await registered().fetchDynamicModels!("selected-key"); });
  const ctx = {
    hasUI: false, ui: {},
    modelRegistry: {
      authStorage: { credentials: { getOAuth: () => expired } },
      getApiKeyForProvider: async () => "selected-key",
      refreshDiscoverableProviders: online,
    },
  };
  try {
    for (let turn = 0; turn < 2; turn++) {
      void hooks.turn_end!({}, ctx);
      await status(ctx);
    }
    expect(online).not.toHaveBeenCalled();
    expect(requests).toEqual(["Bearer selected-key"]);
  } finally {
    hooks.session_shutdown!({}, {});
    globalThis.fetch = realFetch;
  }
});

test("picker discovery joins key warming, isolates same-bearer tenants, and does not wait for cold siblings", async () => {
  const { hooks, status } = await loadProviderConfig();
  const provider = createPlanProvider();
  const a = {
    type: "oauth", access: "same-bearer", refresh: "grant", expires: Number.MAX_SAFE_INTEGER,
    issuer: "https://issuer.test", clientId: "fixture-client", audience: "https://api.mistral.ai",
    accountId: "row-a", orgId: "test-org", projectId: "ws-a",
  };
  const b = { ...a, accountId: "row-b", projectId: "ws-b" };
  const sibling = { ...a, accountId: "row-c", access: "cold-sibling", projectId: "ws-c" };
  const realFetch = globalThis.fetch;
  const requests: string[] = [];
  const siblingStarted = Promise.withResolvers<void>();
  const siblingClosed = Promise.withResolvers<void>();
  globalThis.fetch = (async (_url, init) => {
    const workspace = new Headers(init?.headers).get("x-external-workspace-id")!;
    requests.push(workspace);
    if (workspace === "ws-c") {
      siblingStarted.resolve();
      const pending = Promise.withResolvers<Response>();
      init?.signal?.addEventListener("abort", () => {
        siblingClosed.resolve();
        pending.reject(init.signal!.reason);
      }, { once: true });
      return pending.promise;
    }
    return Response.json({ models: [{ id: workspace, label: workspace, capabilities: { function_calling: true } }] });
  }) as typeof fetch;
  const ctx = {
    hasUI: false, ui: {},
    modelRegistry: {
      authStorage: {
        usage: { reports: async () => [] },
        credentials: { getOAuth: () => a, list: () => [a, b, sibling].map((credential) => ({ credential })) },
      },
      getApiKeyWithCredentialForProvider: async () => ({
        apiKey: provider.oauth.getApiKey(b), oauthIdentity: { accountId: b.accountId },
      }),
      refreshDiscoverableProviders: async () => {
        const key = provider.oauth.getApiKey(a);
        const first = provider.fetchDynamicModels!(key);
        expect(provider.fetchDynamicModels!(key)).toBe(first);
        await first;
      },
    },
  };
  try {
    await hooks.session_start!({}, ctx);
    await status(ctx);
    await siblingStarted.promise;
    expect(requests.slice().sort()).toEqual(["ws-a", "ws-b", "ws-c"]);
    expect(readScopedRoster(a.access, { organizationId: a.orgId, workspaceId: a.projectId })?.entries[0]?.id).toBe("ws-a");
    expect(readScopedRoster(b.access, { organizationId: b.orgId, workspaceId: b.projectId })?.entries[0]?.id).toBe("ws-b");
    hooks.session_shutdown!({}, {});
    await siblingClosed.promise;
  } finally {
    hooks.session_shutdown!({}, {});
    globalThis.fetch = realFetch;
  }
});

test("a newer scoped generation with the same membership reapplies offline once", async () => {
  const { hooks, status } = await loadProviderConfig();
  const provider = createPlanProvider();
  const credential = { access: "peer-roster", refresh: "", mode: "api_key" as const, expires: Number.MAX_SAFE_INTEGER };
  const template = { provider: PLAN_PROVIDER_ID, id: BOOTSTRAP_MODEL_ID };
  const project = () => provider.oauth.modifyModels!([template], credential);
  const publish = (contextWindow: number) => fetchLiveCatalogue(credential.access, {}, async () => Response.json({
    models: [{
      id: "same-model", label: "Same Model", max_context_length: contextWindow,
      capabilities: { function_calling: true }
    }],
  }));
  await publish(100_000);
  let models = project();
  expect(models[0]).toHaveProperty("contextWindow", 100_000);
  let online = 0;
  let offline = 0;
  const ctx = {
    hasUI: false, ui: {},
    modelRegistry: {
      getApiKeyForProvider: async () => credential.access,
      refreshDiscoverableProviders: async () => { online++; },
      reapplyModelPolicies: async () => { offline++; models = project(); },
    },
  };
  await publish(200_000);
  await status(ctx);
  await status(ctx);
  expect(online).toBe(0);
  expect(offline).toBe(1);
  expect(models[0]).toHaveProperty("contextWindow", 200_000);
  hooks.session_shutdown!({}, {});
});

/** Let the scheduled credential-lookup continuations run without a timer. */
async function flushMicrotasks(): Promise<void> {
  for (let i = 0; i < 8; i += 1) await Promise.resolve();
}

test("a credential lookup resolving after shutdown starts no refresh or socket", async () => {
  const { registered, hooks } = await loadProviderConfig();
  const oldKey = Promise.withResolvers<string | undefined>();
  const lookupStarted = Promise.withResolvers<void>();
  const refreshes: string[] = [];
  const host = (sessionId: string, key: string | Promise<string | undefined>) => ({
    hasUI: false,
    sessionManager: { getSessionId: () => sessionId },
    modelRegistry: {
      getApiKeyForProvider: () => {
        if (sessionId === "old") lookupStarted.resolve();
        return typeof key === "string" ? Promise.resolve(key) : key;
      },
      refreshDiscoverableProviders: async (_providers: string[], strategy: string) => {
        refreshes.push(strategy);
        void registered().fetchDynamicModels!("key-current").catch(() => { });
      },
    },
  });

  await hooks.session_start!({}, host("old", oldKey.promise));
  await lookupStarted.promise;
  await hooks.session_shutdown!({}, {});
  oldKey.resolve("key-old");
  await flushMicrotasks();
  expect(refreshes).toEqual([]);
  expect(stub!.requestCount()).toBe(0);

  await hooks.session_start!({}, host("new", "key-new"));
  await stub!.nextRequest();
  expect(refreshes).toEqual(["online"]);
  await hooks.session_shutdown!({}, {});
});

test("a credential lookup resolving after switch starts only the new session's refresh", async () => {
  const { registered, hooks } = await loadProviderConfig();
  const oldKey = Promise.withResolvers<string | undefined>();
  const lookupStarted = Promise.withResolvers<void>();
  const refreshes: string[] = [];
  const host = (sessionId: string, key: string | Promise<string | undefined>) => ({
    hasUI: false,
    sessionManager: { getSessionId: () => sessionId },
    modelRegistry: {
      getApiKeyForProvider: () => {
        if (sessionId === "old") lookupStarted.resolve();
        return typeof key === "string" ? Promise.resolve(key) : key;
      },
      refreshDiscoverableProviders: async (_providers: string[], strategy: string) => {
        refreshes.push(strategy);
        void registered().fetchDynamicModels!("key-current").catch(() => { });
      },
    },
  });

  await hooks.session_start!({}, host("old", oldKey.promise));
  await lookupStarted.promise;
  await hooks.session_switch!({}, host("new", "key-new"));
  await stub!.nextRequest();
  expect(refreshes).toEqual(["online"]);

  oldKey.resolve("key-old");
  await flushMicrotasks();
  expect(refreshes).toEqual(["online"]);
  expect(stub!.requestCount()).toBe(1);
  await hooks.session_shutdown!({}, {});
});
