/**
 * Host cancellation and lifecycle tests. Stock OMP 19.4.9 calls
 * `fetchDynamicModels` without a signal and never cancels a running discovery
 * on session switch/shutdown, so the plugin cancels the attempt it can see.
 * These tests use a real loopback socket: an abort must close it, and a late
 * reply must not reach the roster or the status.
 */

import { afterEach, beforeEach, expect, mock, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  catalogueStatus,
  fetchLiveCatalogue,
  readScopedRoster,
  resetCatalogueState,
} from "../extensions/lib/catalog.js";
import { createPlanProvider } from "../extensions/lib/provider.js";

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
}> {
  let config: RegisteredProvider | undefined;
  const hooks: Record<string, (event: unknown, ctx: unknown) => unknown> = {};
  const plugin = (await import("../extensions/index.js")).default;
  plugin({
    registerProvider: (_id: string, value: RegisteredProvider) => {
      config = value;
    },
    on: (name: string, handler: (event: unknown, ctx: unknown) => unknown) => {
      hooks[name] = handler;
    },
    registerCommand: () => {},
    registerFlag: () => {},
    getFlag: () => undefined,
    getThinkingLevel: () => "high",
  } as never);
  return {
    registered: () => {
      if (!config) throw new Error("provider was not registered");
      return config;
    },
    hooks,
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
        void registered().fetchDynamicModels!("key-current").catch(() => {});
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
        void registered().fetchDynamicModels!("key-current").catch(() => {});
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
