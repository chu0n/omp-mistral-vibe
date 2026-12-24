import { afterEach, beforeEach, expect, mock, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { UsageReport } from "@oh-my-pi/pi-ai";
import { PLAN_PROVIDER_ID } from "../extensions/lib/provider.js";
import { usageCredentialKey } from "../extensions/lib/usage.js";

// The plugin's provider hook is host-only: an accidental dispatch must fail here.
mock.module("@oh-my-pi/pi-ai/providers/register-builtins", () => ({
  streamOpenAICompletions: () => { throw new Error("No inference allowed in offline tests"); },
}));
mock.module("@oh-my-pi/pi-ai", () => ({
  createAssistantMessageEventStream: () => { throw new Error("No inference allowed in offline tests"); },
}));

const envKeys = ["HOME", "USERPROFILE", "PI_CODING_AGENT_DIR", "MISTRAL_VIBE_BASE",
  "MISTRAL_VIBE_QUOTA", "MISTRAL_VIBE_TENANT", "MISTRAL_VIBE_UI", "MISTRAL_VIBE_BAR",
  "MISTRAL_VIBE_STATUS", "MISTRAL_VIBE_CONTEXT", "MISTRAL_VIBE_ICON"];
let root: string;
let saved: Array<string | undefined>;

beforeEach(() => {
  saved = envKeys.map((key) => process.env[key]);
  root = mkdtempSync(join(tmpdir(), "vibe-race-"));
  for (const key of envKeys) delete process.env[key];
  process.env.HOME = root;
  process.env.USERPROFILE = root;
  process.env.PI_CODING_AGENT_DIR = join(root, "profile-a");
  process.env.MISTRAL_VIBE_BASE = "https://synthetic-api.test/v1";
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
  envKeys.forEach((key, index) => {
    if (saved[index] === undefined) delete process.env[key];
    else process.env[key] = saved[index];
  });
});

type Handlers = Record<string, (event: unknown, ctx: unknown) => Promise<unknown>>;

async function loadPlugin(handlers: Handlers): Promise<void> {
  // Dynamic import: the host-only stream module must be mocked before the plugin loads.
  const plugin = (await import("../extensions/index.js")).default;
  plugin({
    registerProvider: () => { },
    registerCommand: () => { },
    registerFlag: () => { },
    getFlag: () => undefined,
    on: (event: string, handler: Handlers[string]) => { handlers[event] = handler; },
  } as never);
}

const quota = (usedPercent: number) => ({
  usedPercent, budget: 100, currency: "USD", resetAt: "", payg: false, fetchedAt: 1,
});

test("a usage read that lands after an account switch never paints the old meter", async () => {
  const handlers: Handlers = {};
  let status: string | undefined;
  let resolutions = 0;
  let selected = { apiKey: "account-a-bearer", credentialId: 1 as number | undefined };
  const started = Promise.withResolvers<void>();
  const reports = Promise.withResolvers<UsageReport[]>();
  await loadPlugin(handlers);
  const ctx = {
    hasUI: true,
    ui: { setStatus: (_key: string, text: string | undefined) => { status = text; } },
    modelRegistry: {
      getApiKeyWithCredentialForProvider: async () => {
        resolutions += 1;
        return selected;
      },
      authStorage: { usage: { reports: () => { started.resolve(); return reports.promise; } } },
    },
  };
  const painting = handlers.turn_end({}, ctx);
  await started.promise;
  // The account switches while the meter read is still awaiting upstream.
  selected = { apiKey: "account-b-bearer", credentialId: 2 };
  reports.resolve([{
    provider: PLAN_PROVIDER_ID, limits: [], fetchedAt: 1,
    metadata: {
      credentialId: 1,
      credentialKey: usageCredentialKey("account-a-bearer"),
      credentialScope: usageCredentialKey(""),
      vibeQuota: quota(11),
    },
  }]);
  await painting;
  expect(status).toBeUndefined();
  expect(resolutions).toBe(2);
});

test("a merged report from a sibling row of the same account paints the pinned row", async () => {
  const handlers: Handlers = {};
  let status: string | undefined;
  await loadPlugin(handlers);
  const metadata: Record<string, unknown> = {
    credentialId: 41,
    credentialIds: [41, 42],
    credentialKey: usageCredentialKey("sibling-bearer"),
    credentialScope: usageCredentialKey(""),
    vibeQuota: quota(25),
  };
  const ctx = {
    hasUI: true,
    ui: { setStatus: (_key: string, text: string | undefined) => { status = text; } },
    modelRegistry: {
      getApiKeyWithCredentialForProvider: async () => ({ apiKey: "pinned-bearer", credentialId: 42 }),
      authStorage: {
        usage: {
          reports: async () => [{
            provider: PLAN_PROVIDER_ID, limits: [], fetchedAt: 1, metadata,
          }]
        }
      },
    },
  };
  await handlers.turn_end({}, ctx);
  expect(status).toContain("25.00%");

  // The same report naming a different row must not be borrowed.
  status = undefined;
  metadata.credentialIds = [41, 43];
  await handlers.turn_end({}, ctx);
  expect(status).toBeUndefined();
});

test("the footer clears when the resolver's row is disabled and the report is untagged", async () => {
  const handlers: Handlers = {};
  let status: string | undefined;
  await loadPlugin(handlers);
  const ctx = {
    hasUI: true,
    ui: { setStatus: (_key: string, text: string | undefined) => { status = text; } },
    modelRegistry: {
      getApiKeyWithCredentialForProvider: async () => ({ apiKey: "pinned-bearer", credentialId: 7 }),
      authStorage: {
        usage: {
          reports: async () => [{
            provider: PLAN_PROVIDER_ID, limits: [], fetchedAt: 1,
            metadata: { credentialKey: usageCredentialKey("pinned-bearer"), vibeQuota: quota(40) },
          }]
        }
      },
    },
  };
  await handlers.turn_end({}, ctx);
  expect(status).toContain("40.00%");
  await handlers.credential_disabled({ provider: PLAN_PROVIDER_ID, credentialId: 7 }, ctx);
  expect(status).toBeUndefined();
});

test("native credential generation clears the footer on logout but not refresh", async () => {
  const handlers: Handlers = {};
  let status: string | undefined;
  let rows = [{ id: 7, credential: { type: "oauth", access: "pinned-bearer" } }];
  let generation: ((generation: number) => void) | undefined;
  let disposed = 0;
  await loadPlugin(handlers);
  const ctx = {
    hasUI: true,
    ui: { setStatus: (_key: string, text: string | undefined) => { status = text; } },
    modelRegistry: {
      getApiKeyWithCredentialForProvider: async () => ({ apiKey: "pinned-bearer", credentialId: 7 }),
      authStorage: {
        usage: {
          reports: async () => [{
            provider: PLAN_PROVIDER_ID, limits: [], fetchedAt: 1,
            metadata: {
              credentialId: 7,
              credentialKey: usageCredentialKey("pinned-bearer"),
              credentialScope: usageCredentialKey(""),
              vibeQuota: quota(40),
            },
          }]
        },
        credentials: {
          list: () => rows,
          onGeneration: (listener: (generation: number) => void) => {
            generation = listener;
            return () => { disposed += 1; };
          },
        },
      },
    },
  };
  await handlers.session_start({}, ctx);
  expect(status).toContain("40.00%");

  // Access rotation keeps the row id and must keep the selected meter.
  generation!(1);
  expect(status).toContain("40.00%");

  // /logout removes the row without credential_disabled.
  rows = [];
  generation!(2);
  expect(status).toBeUndefined();
  await handlers.session_shutdown({}, ctx);
  expect(disposed).toBe(1);
});

test("doctor probes the session's selected credential", async () => {
  let sessionId: string | undefined;
  let modelId: string | undefined;
  let command: ((args: string, ctx: unknown) => Promise<string>) | undefined;
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async () => new Response("{}", { status: 200 })) as typeof fetch;
  try {
    // Dynamic import: same mock boundary as loadPlugin.
    const plugin = (await import("../extensions/index.js")).default;
    plugin({
      registerProvider: () => { },
      on: () => { },
      registerFlag: () => { },
      getFlag: () => undefined,
      registerCommand: (_name: string, definition: { handler: typeof command }) => { command = definition.handler; },
    } as never);
    await command!("doctor", {
      hasUI: false,
      ui: {},
      model: { provider: PLAN_PROVIDER_ID, id: "synthetic-model" },
      sessionManager: { getSessionId: () => "synthetic-session" },
      modelRegistry: {
        getApiKeyWithCredentialForProvider: async (_provider: string, session?: string, options?: { modelId?: string }) => {
          sessionId = session;
          modelId = options?.modelId;
          return { apiKey: "synthetic-key" };
        },
      },
    });
    expect(sessionId).toBe("synthetic-session");
    expect(modelId).toBe("synthetic-model");
  } finally {
    globalThis.fetch = originalFetch;
  }
});
