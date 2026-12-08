import { afterEach, beforeEach, expect, mock, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { streamOpenAICompletions } from "@oh-my-pi/pi-ai/providers/register-builtins";
import type { AssistantMessageEventStream } from "@oh-my-pi/pi-ai";
import { createPlanStream } from "../extensions/lib/native.js";
import { createPlanProvider, PLAN_PROVIDER_ID } from "../extensions/lib/provider.js";
import { reviewedCatalogue } from "../extensions/lib/catalog.js";
import { readQuota, rememberCredentialTenant, tenantForAccess } from "../extensions/lib/plan.js";
import { shapeRequestBody } from "../extensions/lib/request.js";
import { planUsageProvider, usageCredentialKey } from "../extensions/lib/usage.js";

mock.module("@oh-my-pi/pi-ai/providers/register-builtins", () => ({
  streamOpenAICompletions: () => { throw new Error("No inference allowed in offline tests"); },
}));

const originalEnv = { ...process.env };
let home: string;
beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "vibe-native-"));
  process.env.PI_CODING_AGENT_DIR = home;
  process.env.MISTRAL_VIBE_QUOTA = join(home, "quota");
  process.env.MISTRAL_VIBE_TENANT = join(home, "tenant");
  process.env.MISTRAL_VIBE_UI = join(home, "ui");
});
afterEach(() => {
  rmSync(home, { recursive: true, force: true });
  for (const key of Object.keys(process.env)) if (!(key in originalEnv)) delete process.env[key];
  Object.assign(process.env, originalEnv);
});

const tenantA = { organizationId: "org-a", workspaceId: "ws-a" };
const tenantB = { organizationId: "org-b", workspaceId: "ws-b" };
const body = (effort?: string) => ({
  model: "mistral-large-4-0", metadata: { client_name: "vibe_client", call_source: "vibe_code" },
  messages: [{ role: "user" }], ...(effort ? { reasoning_effort: effort } : {}),
});

test("request effort wins over session effort and shaping leaves native cache policy alone", () => {
  const shaped = shapeRequestBody(body("low"), "session", "high");
  expect(shaped).toMatchObject({ reasoning_effort: "low", metadata: { call_source: "vibe_code" } });
  expect(shaped).not.toHaveProperty("prompt_cache_key");
  expect(shapeRequestBody({ ...body("low"), prompt_cache_key: "caller-cache" }, "session", "high"))
    .not.toHaveProperty("prompt_cache_key");
  const tool = { type: "function", function: { name: "x", parameters: {} } };
  expect(shapeRequestBody({ ...body("low"), tools: [tool], parallel_tool_calls: true }, "session"))
    .toHaveProperty("parallel_tool_calls", true);
  expect(shapeRequestBody({ ...body("low"), parallel_tool_calls: true }, "session"))
    .not.toHaveProperty("parallel_tool_calls");
  expect(shapeRequestBody({ ...body("low"), stream_options: { include_usage: true } }, "session"))
    .not.toHaveProperty("stream_options");
});

test("only reviewed none-capable models opt into native none-effort disable mode", () => {
  const provider = createPlanProvider();
  for (const model of reviewedCatalogue().models) {
    expect(model.compat?.reasoningDisableMode).toBe(
      ["mistral-medium-latest", "deepseek-v4-1-flash-1017"].includes(model.id) ? "none-effort" : undefined,
    );
  }
  expect(shapeRequestBody({ ...body("none"), model: "mistral-medium-latest" }, "s"))
    .toHaveProperty("reasoning_effort", "none");
  for (const model of reviewedCatalogue().models) {
    expect(model.contextWindow).toBe(
      ["mistral-medium-latest", "zai-glm-5-3-flash-vibe-free"].includes(model.id) ? 262_144 : 1_048_576,
    );
  }
});

test("native wrapper delegates once, composes onPayload, and keeps each selected OAuth tenant", async () => {
  const provider = createPlanProvider();
  provider.oauth.getApiKey?.({ access: "oauth-a", refresh: "r-a", expires: 1, tenant: tenantA });
  provider.oauth.getApiKey?.({ access: "oauth-b", refresh: "r-b", expires: 1, tenant: tenantB });
  const captured: Array<Parameters<typeof streamOpenAICompletions>> = [];
  // The fake adapter records a native dispatch without parsing or opening a stream.
  const native: typeof streamOpenAICompletions = (...args) => {
    captured.push(args);
    return {} as AssistantMessageEventStream;
  };
  const stream = createPlanStream(native);
  const model = {
    ...reviewedCatalogue().models[0]!, provider: PLAN_PROVIDER_ID, api: "openai-completions", baseUrl: "http://127.0.0.1/v1",
    headers: { ...provider.headers, "X-External-Organization-Id": "wrong", "x-external-workspace-id": "wrong" },
  } as Parameters<typeof native>[0];
  const context = { messages: [] };
  let payloadCalls = 0;
  for (const key of ["oauth-a", "oauth-b", "plain-key"]) {
    stream(model, context, { apiKey: key, sessionId: "native-session", cacheRetention: "none", onPayload: () => {
      payloadCalls++;
      return { ...body("low"), messages: [{ role: "user" }, { role: "assistant", reasoning_content: "strip" }] };
    } });
  }
  expect(captured).toHaveLength(3);
  for (const [index, [, , options]] of captured.entries()) {
    expect(options?.cacheRetention).toBe("none");
    const shaped = await options?.onPayload?.(body("high"));
    expect(shaped).toMatchObject({ reasoning_effort: "low", metadata: { session_id: "native-session", call_source: "vibe_code" } });
    expect(shaped).not.toHaveProperty("prompt_cache_key");
    expect(shaped).toHaveProperty("messages.1.role", "assistant");
    expect(shaped).not.toHaveProperty("messages.1.reasoning_content");
    expect(options?.headers?.["X-External-Organization-Id"]).toBeUndefined();
    expect(options?.headers?.["x-external-organization-id"]).toBe(index === 0 ? "org-a" : index === 1 ? "org-b" : undefined);
    expect(options?.headers?.["x-external-workspace-id"]).toBe(index === 0 ? "ws-a" : index === 1 ? "ws-b" : undefined);
    expect(options?.headers?.["user-agent"]).toBe(provider.headers["user-agent"]);
    expect(options?.headers?.["x-affinity"]).toBe("native-session");
  }
  expect(payloadCalls).toBe(3);
  expect(tenantForAccess("plain-key")).toBeUndefined();
});

test("conflicting tenant fields bind native requests and usage to the standard workspace", async () => {
  const provider = createPlanProvider();
  const access = "oauth-conflict";
  const stale = { organizationId: "old-org", workspaceId: "old-ws" };
  provider.oauth.getApiKey?.({
    access, refresh: "r", expires: 1, tenant: stale,
    orgId: tenantA.organizationId, projectId: tenantA.workspaceId,
  });
  expect(tenantForAccess(access)).toEqual(tenantA);

  const captured: Array<Parameters<typeof streamOpenAICompletions>> = [];
  const native: typeof streamOpenAICompletions = (...args) => {
    captured.push(args);
    return {} as AssistantMessageEventStream;
  };
  const model = {
    ...reviewedCatalogue().models[0]!, provider: PLAN_PROVIDER_ID, api: "openai-completions",
    baseUrl: "http://127.0.0.1/v1", headers: provider.headers,
  } as Parameters<typeof native>[0];
  createPlanStream(native)(model, { messages: [] }, { apiKey: access, sessionId: "conflict-session" });
  expect(captured[0]![2]?.headers?.["x-external-organization-id"]).toBe(tenantA.organizationId);
  expect(captured[0]![2]?.headers?.["x-external-workspace-id"]).toBe(tenantA.workspaceId);

  const seen: Headers[] = [];
  const report = await planUsageProvider.fetchUsage({
    provider: PLAN_PROVIDER_ID,
    credential: {
      type: "oauth", accessToken: access,
      orgId: tenantA.organizationId, projectId: tenantA.workspaceId,
    },
  }, { fetch: usageFetch(false, seen) });
  expect(report?.limits[0].scope).toMatchObject({
    orgId: tenantA.organizationId, projectId: tenantA.workspaceId,
  });
  for (const header of seen) {
    expect(header.get("x-external-organization-id")).toBe(tenantA.organizationId);
    expect(header.get("x-external-workspace-id")).toBe(tenantA.workspaceId);
  }
});

function usageFetch(payg: unknown, seen: Headers[]) {
  return (async (input: string | URL | Request, init?: RequestInit) => {
    seen.push(new Headers(init?.headers));
    if (String(input).endsWith("/billing/subscription")) return Response.json({ plan_name: "EDU" });
    return Response.json({
      vibe_budget: { usage_percentage: 100, initial_budget: 150, reset_at: "2027-01-01T00:00:00Z", ...(payg === undefined ? {} : { payg_enabled: payg }) },
      api_budget: { usage_percentage: 100, initial_budget: 15 },
    });
  }) as typeof fetch;
}

for (const payg of [false, true, undefined, "false"]) {
  test(`native usage enforces seat only for explicit PAYG false: ${String(payg)}`, async () => {
    const headers: Headers[] = [];
    const report = await planUsageProvider.fetchUsage({
      provider: PLAN_PROVIDER_ID, credential: { type: "api_key", apiKey: "synthetic-key" },
    }, { fetch: usageFetch(payg, headers) });
    expect(report?.limits).toHaveLength(payg === false ? 1 : 0);
    if (payg === false) expect(report?.limits[0]).toMatchObject({ id: "vibe-seat", status: "exhausted", amount: { usedFraction: 1 } });
    expect(report?.metadata?.apiUsedPercent).toBe(100);
    expect(report?.notes).toContain("API guard is informational; it does not gate Vibe seat requests.");
    expect(report?.limits.some((limit) => limit.id.includes("api"))).toBe(false);
    for (const header of headers) expect(header.get("x-external-organization-id")).toBeNull();
  });
}

test("usage opts into request-key aggregation and last-good retention", () => {
  expect(planUsageProvider.usesRequestKey).toBe(true);
  expect(planUsageProvider.retainLastGoodOnFailure).toBe(true);
});

test("OAuth usage scopes identity and never substitutes an ambient tenant", async () => {
  rememberCredentialTenant("oauth-other", tenantB);
  const headers: Headers[] = [];
  const report = await planUsageProvider.fetchUsage({ provider: PLAN_PROVIDER_ID, credential: {
    type: "oauth", accessToken: "oauth-selected", accountId: "account-a", orgId: "org-a", projectId: "ws-a",
  } }, { fetch: usageFetch(false, headers) });
  expect(report?.limits[0].scope).toMatchObject({ accountId: "account-a", orgId: "org-a", projectId: "ws-a" });
  for (const header of headers) expect(header.get("x-external-organization-id")).toBe("org-a");
  let calls = 0;
  const noFetch = async () => { calls++; throw new Error("must not fetch"); };
  for (const credential of [{ type: "api_key" as const }, { type: "oauth" as const, accessToken: "no-tenant" }]) {
    expect(await planUsageProvider.fetchUsage({ provider: PLAN_PROVIDER_ID, credential }, { fetch: noFetch })).toBeNull();
  }
  expect(calls).toBe(0);
});

test("usage respects abort and endpoint/profile identity changes", async () => {
  const key = usageCredentialKey("synthetic-key");
  process.env.PI_CODING_AGENT_DIR = join(home, "second-profile");
  expect(usageCredentialKey("synthetic-key")).not.toBe(key);
  process.env.MISTRAL_VIBE_BASE = "http://127.0.0.1:1/v1";
  expect(usageCredentialKey("synthetic-key")).not.toBe(key);
  let calls = 0;
  const noFetch = async () => { calls++; throw new Error("must not fetch"); };
  expect(await planUsageProvider.fetchUsage({ provider: PLAN_PROVIDER_ID, baseUrl: "http://127.0.0.1:2/v1", credential: {
    type: "api_key", apiKey: "synthetic-key",
  } }, { fetch: noFetch })).toBeNull();
  await expect(planUsageProvider.fetchUsage({ provider: PLAN_PROVIDER_ID, signal: AbortSignal.abort(), credential: {
    type: "api_key", apiKey: "synthetic-key",
  } }, { fetch: noFetch })).rejects.toThrow();
  expect(calls).toBe(0);
});

test("footer reads native cache, invalidates only matching disabled credential, and clears after missing login", async () => {
  // Delayed loading exercises the extension boundary after mocking its host-only import.
  const plugin = (await import("../extensions/index.js")).default;
  const handlers: Record<string, (event: unknown, ctx: unknown) => unknown> = {};
  let status: string | undefined;
  let selected: string | undefined = "selected-key";
  let reportsRead = 0;
  const quota = { usedPercent: 25, budget: 100, currency: "USD", resetAt: "", payg: false, fetchedAt: 1 };
  plugin({ registerProvider: () => {}, registerCommand: () => {}, on: (event: string, handler: typeof handlers[string]) => {
    handlers[event] = handler;
  } } as never);
  const ctx = { hasUI: true, ui: { setStatus: (_key: string, text: string | undefined) => { status = text; } }, modelRegistry: {
    getApiKeyForProvider: async () => selected,
    authStorage: { usage: { reports: async () => { reportsRead++; return [{ provider: PLAN_PROVIDER_ID, limits: [], fetchedAt: 1, metadata: {
      credentialId: 42, credentialKey: usageCredentialKey("selected-key"), vibeQuota: quota,
    } }]; } } },
  } };
  await handlers.session_start({}, ctx);
  expect(status).toContain("25.00%");
  await handlers.credential_disabled({ provider: PLAN_PROVIDER_ID, credentialId: 99 }, ctx);
  expect(status).toContain("25.00%");
  await handlers.credential_disabled({ provider: PLAN_PROVIDER_ID, credentialId: 42 }, ctx);
  expect(status).toBeUndefined();
  selected = undefined;
  await handlers.turn_end({}, ctx);
  expect(status).toBeUndefined();
  expect(reportsRead).toBe(1);
});

test("cached usage survives access rotation only for the selected credential and scope", async () => {
  const plugin = (await import("../extensions/index.js")).default;
  const handlers: Record<string, (event: unknown, ctx: unknown) => unknown> = {};
  let status: string | undefined;
  let credentialId = 42;
  let requestedSession: string | undefined;
  let requestedModel: string | undefined;
  const report = {
    provider: PLAN_PROVIDER_ID, limits: [], fetchedAt: 1,
    metadata: {
      credentialId: 42, credentialKey: usageCredentialKey("old-access"),
      credentialScope: usageCredentialKey(""),
      vibeQuota: { usedPercent: 25, budget: 100, currency: "USD", resetAt: "", payg: false, fetchedAt: 1 },
    },
  };
  plugin({
    registerProvider: () => {}, registerCommand: () => {},
    on: (event: string, handler: typeof handlers[string]) => { handlers[event] = handler; },
  } as never);
  const ctx = {
    hasUI: true, model: { provider: PLAN_PROVIDER_ID, id: "deepseek-v4-1-flash-1017" },
    sessionManager: { getSessionId: () => "selected-session" },
    ui: { setStatus: (_key: string, text: string | undefined) => { status = text; } },
    modelRegistry: {
      getApiKeyWithCredentialForProvider: async (_provider: string, sessionId?: string, options?: { modelId?: string }) => {
        requestedSession = sessionId;
        requestedModel = options?.modelId;
        return { apiKey: "rotated-access", credentialId };
      },
      authStorage: { usage: { reports: async () => [report] } },
    },
  };
  await handlers.turn_end({}, ctx);
  expect(status).toContain("25.00%");
  expect(requestedSession).toBe("selected-session");
  expect(requestedModel).toBe("deepseek-v4-1-flash-1017");
  credentialId = 43;
  await handlers.turn_end({}, ctx);
  expect(status).toBeUndefined();
  credentialId = 42;
  process.env.MISTRAL_VIBE_BASE = "http://127.0.0.1:1/v1";
  await handlers.turn_end({}, ctx);
  expect(status).toBeUndefined();
});

test("empty native reports never bypass host refresh policy or revive scoped disk quota", async () => {
  const access = "refresh-off-fixture-key";
  const cached = await planUsageProvider.fetchUsage({
    provider: PLAN_PROVIDER_ID, credential: { type: "api_key", apiKey: access },
  }, { fetch: usageFetch(true, []) });
  expect(cached?.metadata?.vibeQuota).toBeDefined();
  expect(readQuota(access)?.usedPercent).toBe(100);

  // Load after the host-only native transport import has been mocked.
  const plugin = (await import("../extensions/index.js")).default;
  const hooks: Record<string, (event: unknown, ctx: unknown) => unknown> = {};
  let command: ((args: string, ctx: unknown) => Promise<string>) | undefined;
  let status: string | undefined = "previous meter";
  let reportReads = 0;
  let directFetches = 0;
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async () => {
    directFetches++;
    throw new Error("Native empty-report policy must not trigger a direct fetch");
  }) as typeof fetch;
  try {
    plugin({
      registerProvider: () => {},
      registerCommand: (_name: string, definition: { handler: typeof command }) => { command = definition.handler; },
      on: (event: string, handler: typeof hooks[string]) => { hooks[event] = handler; },
    } as never);
    const ctx = {
      hasUI: true,
      ui: { setStatus: (_key: string, text: string | undefined) => { status = text; } },
      modelRegistry: {
        getApiKeyForProvider: async () => access,
        authStorage: { usage: { reports: async () => { reportReads++; return []; } } },
      },
    };
    await hooks.session_start({}, ctx);
    expect(status).toBeUndefined();
    expect(await command!("status", ctx)).toContain("unknown — run /login");
    expect(reportReads).toBe(2);
    expect(directFetches).toBe(0);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("foreign usage providers never probe even when their endpoint and key match", async () => {
  let fetches = 0;
  const noFetch = async () => { fetches++; throw new Error("Foreign credentials must not reach billing"); };
  for (const credential of [
    { type: "api_key" as const, apiKey: "synthetic-key" },
    { type: "oauth" as const, accessToken: "synthetic-oauth", orgId: "org-a", projectId: "ws-a" },
  ]) {
    const request = { provider: "mistral", baseUrl: "https://api.mistral.ai/v1", credential };
    expect(planUsageProvider.supports?.(request)).toBe(false);
    expect(await planUsageProvider.fetchUsage(request, { fetch: noFetch })).toBeNull();
    expect(planUsageProvider.supports?.({ ...request, provider: PLAN_PROVIDER_ID })).toBe(true);
  }
  expect(fetches).toBe(0);
});

for (const stalled of ["credential", "reports"] as const) {
  test(`status bounds a stalled ${stalled} read and ignores its late result`, async () => {
    // Load after the host-only native transport mock.
    const plugin = (await import("../extensions/index.js")).default;
    let command: ((args: string, ctx: unknown) => Promise<string>) | undefined;
    let status: string | undefined = "old account meter";
    let reportReads = 0;
    const key = Promise.withResolvers<string>();
    const reports = Promise.withResolvers<unknown[]>();
    plugin({
      registerProvider: () => {},
      registerCommand: (_name: string, definition: { handler: typeof command }) => { command = definition.handler; },
      on: () => {},
    } as never);
    const ctx = {
      hasUI: true,
      ui: { setStatus: (_key: string, value: string | undefined) => { status = value; }, notify: () => {} },
      modelRegistry: {
        getApiKeyForProvider: () => stalled === "credential" ? key.promise : Promise.resolve("selected-key"),
        authStorage: { usage: { reports: () => { reportReads++; return reports.promise; } } },
      },
    };
    expect(await command!("quota", ctx)).toContain("meters unknown");
    expect(status).toBeUndefined();
    expect(reportReads).toBe(stalled === "reports" ? 1 : 0);
    key.resolve("selected-key");
    reports.resolve([{ metadata: { credentialKey: usageCredentialKey("selected-key"), vibeQuota: {
      usedPercent: 99, budget: 150, currency: "USD", resetAt: "", fetchedAt: Date.now(),
    } } }]);
    await Promise.resolve();
    await Promise.resolve();
    expect(status).toBeUndefined();
  });
}

for (const style of ["mini", "full"]) {
  test(`unknown PAYG stays neutral and marked in ${style} status rendering`, async () => {
    // Load after the host-only native transport mock.
    const plugin = (await import("../extensions/index.js")).default;
    let command: ((args: string, ctx: unknown) => Promise<string>) | undefined;
    let status: string | undefined;
    const colors: Array<[string, string]> = [];
    const quota = { usedPercent: 100, budget: 150, currency: "USD", resetAt: "", fetchedAt: Date.now(), payg: undefined as boolean | undefined };
    process.env.MISTRAL_VIBE_BAR = style;
    plugin({
      registerProvider: () => {},
      registerCommand: (_name: string, definition: { handler: typeof command }) => { command = definition.handler; },
      on: () => {},
    } as never);
    const ctx = {
      hasUI: true,
      ui: {
        notify: () => {},
        setStatus: (_key: string, value: string | undefined) => { status = value; },
        theme: { fg: (color: string, value: string) => { colors.push([color, value]); return value; } },
      },
      modelRegistry: {
        getApiKeyForProvider: async () => "selected-key",
        authStorage: { usage: { reports: async () => [{ metadata: { credentialKey: usageCredentialKey("selected-key"), vibeQuota: quota } }] } },
      },
    };
    for (const payg of [undefined, false, true]) {
      quota.payg = payg;
      colors.length = 0;
      await command!("display bar", ctx);
      expect(status?.includes("PAYG ?")).toBe(payg === undefined);
      const bar = style === "mini" ? "█" : "██████████";
      expect(colors).toContainEqual([payg === undefined ? "muted" : style === "mini" && payg === false ? "error" : "accent", bar]);
      await command!("display text", ctx);
      expect(status?.includes("PAYG ?")).toBe(payg === undefined);
    }
  });
}

test("doctor reports status codes without echoing upstream bodies or identifiers", async () => {
  // Load after the host-only native transport mock.
  const plugin = (await import("../extensions/index.js")).default;
  let command: ((args: string, ctx: unknown) => Promise<string>) | undefined;
  plugin({
    registerProvider: () => {},
    registerCommand: (_name: string, definition: { handler: typeof command }) => { command = definition.handler; },
    on: () => {},
  } as never);
  const originalFetch = globalThis.fetch;
  try {
    for (const body of [
      "synthetic-private-identifier",
      "<html>synthetic-private-identifier</html>",
      JSON.stringify({ detail: "synthetic-private-identifier" }),
      JSON.stringify({ detail: [{ msg: "synthetic-private-identifier" }] }),
      JSON.stringify({ request_id: "synthetic-private-identifier" }),
    ]) {
      globalThis.fetch = (async () => new Response(body, { status: 401 })) as typeof fetch;
      const reply = await command!("doctor", {
        hasUI: false, ui: {}, modelRegistry: { getApiKeyForProvider: async () => "synthetic-private-credential" },
      });
      expect(reply).toContain("Billing HTTP 401 | Models HTTP 401");
      expect(reply).not.toContain("synthetic-private");
    }
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("caller payload overrides survive even when equal to local planning defaults", async () => {
  const provider = createPlanProvider();
  const captured: Array<Parameters<typeof streamOpenAICompletions>> = [];
  const native: typeof streamOpenAICompletions = (...args) => {
    captured.push(args);
    return {} as AssistantMessageEventStream;
  };
  const stream = createPlanStream(native);
  const model = {
    id: "mistral-large-4-0", name: "Mistral Large 4", provider: PLAN_PROVIDER_ID,
    api: "openai-completions", baseUrl: "http://127.0.0.1/v1", maxTokens: 32_000,
    thinking: { mode: "effort", efforts: ["low", "medium", "high"] },
    headers: { ...provider.headers },
  } as Parameters<typeof native>[0];
  const context = { messages: [] };
  stream(model, context, { apiKey: "plain-key", sessionId: "cap-session", onPayload: () => ({
    ...body("low"), max_tokens: model.maxTokens,
  }) });
  stream(model, context, { apiKey: "plain-key", sessionId: "cap-session", onPayload: () => ({
    ...body("low"), max_tokens: 64,
  }) });
  stream(model, context, { apiKey: "plain-key", sessionId: "cap-session", onPayload: () => ({
    ...body("low"), max_tokens: 128_000,
  }) });
  const policyOverride = await captured[0][2]?.onPayload?.(body("low"));
  const explicit = await captured[1][2]?.onPayload?.(body("low"));
  const published = await captured[2][2]?.onPayload?.(body("low"));
  expect(policyOverride).toHaveProperty("max_tokens", model.maxTokens);
  expect(explicit).toHaveProperty("max_tokens", 64);
  expect(published).toHaveProperty("max_tokens", 128_000);
  for (const field of ["max_tokens", "max_completion_tokens"]) {
    for (const cap of [16_384, 32_000]) {
      for (const maxTokensExplicit of [true, false, undefined]) {
        const options = {
          apiKey: "plain-key", maxTokens: cap, maxTokensExplicit,
          onPayload: () => ({ ...body("low"), [field]: cap }),
        };
        stream(model, context, options);
        const shaped = await captured.at(-1)?.[2]?.onPayload?.(body("low"));
        expect(shaped).toHaveProperty(field, cap);
      }
    }
  }
  for (const maxTokens of [16_000, 64_000]) {
    const configuredModel = { ...model, maxTokens };
    stream(configuredModel, context, {
      apiKey: "plain-key", onPayload: () => ({ ...body("low"), max_tokens: maxTokens }),
    });
    const shaped = await captured.at(-1)?.[2]?.onPayload?.(body("low"));
    expect(shaped).toHaveProperty("max_tokens", maxTokens);
  }
});

const billing = {
  client_name: "vibe_client",
  call_source: "vibe_code",
  host_kind: "local",
  os: "windows",
  arch: "amd64",
  os_version: "10.0",
  terminal_emulator: "windows_terminal",
};

function wireModel(id: string) {
  const spec = reviewedCatalogue(billing).models.find((entry) => entry.id === id)!;
  return {
    ...spec,
    provider: PLAN_PROVIDER_ID,
    api: "openai-completions",
    baseUrl: "https://api.mistral.ai/v1",
    headers: {},
    contextWindow: spec.contextWindow ?? 1_000_000,
  } as Parameters<typeof streamOpenAICompletions>[0];
}

/** The request-local model the wrapper hands to native dispatch. */
function dispatched(model: ReturnType<typeof wireModel>, options: Record<string, unknown> = {}) {
  const captured: Array<Parameters<typeof streamOpenAICompletions>> = [];
  const native: typeof streamOpenAICompletions = (...args) => {
    captured.push(args);
    return {} as AssistantMessageEventStream;
  };
  createPlanStream(native)(model, { messages: [] }, {
    apiKey: "plain-key",
    sessionId: "wire-session",
    maxTokens: model.maxTokens ?? undefined,
    maxTokensExplicit: false,
    ...options,
  });
  return captured.at(-1)!;
}

test("a caller payload replacement cannot erase the plan seat identity", async () => {
  const payload = { ...body("low"), metadata: billing, messages: [{ role: "user" }] };
  const dropMetadata = (value: unknown) => {
    const { metadata: _metadata, ...rest } = value as Record<string, unknown>;
    return rest;
  };
  const droppedOptions = dispatched(wireModel("zai-glm-5-3"), { onPayload: dropMetadata })[2];
  const dropped = await droppedOptions?.onPayload?.(payload) as { metadata: Record<string, unknown> };
  expect(dropped.metadata).toMatchObject({
    client_name: "vibe_client",
    call_source: "vibe_code",
    host_kind: "local",
    session_id: "wire-session",
    call_type: "main_call",
  });
  expect(dropped.metadata.message_id).toMatch(/^user-turn-[0-9a-f]{32}-1$/);

  const nonObjectOptions = dispatched(wireModel("zai-glm-5-3"), {
    onPayload: (value: unknown) => ({ ...(value as object), metadata: "not-an-object" }),
  })[2];
  const nonObject = await nonObjectOptions?.onPayload?.(payload) as { metadata: Record<string, unknown> };
  expect(nonObject.metadata.client_name).toBe("vibe_client");
  expect(nonObject.metadata.session_id).toBe("wire-session");
  expect(Object.keys(nonObject.metadata)).not.toContain("0");

  process.env.MISTRAL_VIBE_PRIVACY = "strict";
  const strictOptions = dispatched(wireModel("zai-glm-5-3"), { onPayload: dropMetadata })[2];
  const strict = await strictOptions?.onPayload?.(payload) as { metadata: Record<string, unknown> };
  expect(strict.metadata.client_name).toBe("vibe_client");
  expect(strict.metadata.call_source).toBe("vibe_code");
  for (const field of ["os", "arch", "os_version", "terminal_emulator"]) {
    expect(strict.metadata[field]).toBeUndefined();
  }
});

test("implicit output caps are never sent, matching Vibe; explicit caller caps survive", () => {
  for (const id of ["zai-glm-5-3", "mistral-large-4-0", "mistral-medium-latest"]) {
    const implicit = dispatched(wireModel(id))[0];
    expect(implicit.maxTokens).toBeNull();
    expect(implicit.omitMaxOutputTokens).toBe(true);
    expect((implicit.compat as { clampOutputToModelMax?: boolean }).clampOutputToModelMax).toBeUndefined();
  }
  const explicit = dispatched(wireModel("mistral-large-4-0"), {
    maxTokens: 128_000, maxTokensExplicit: true,
  })[0];
  expect(explicit.maxTokens).toBe(128_000);
  expect(explicit.omitMaxOutputTokens).toBe(false);
});

test("native wrapper forwards lifecycle controls and reuses one composed payload hook", async () => {
  const provider = createPlanProvider();
  const captured: Array<Parameters<typeof streamOpenAICompletions>> = [];
  const native: typeof streamOpenAICompletions = (...args) => {
    captured.push(args);
    return {} as AssistantMessageEventStream;
  };
  const stream = createPlanStream(native);
  const model = {
    id: "mistral-large-4-0", name: "Mistral Large 4", provider: PLAN_PROVIDER_ID,
    api: "openai-completions", baseUrl: "http://127.0.0.1/v1", maxTokens: 32_000,
    thinking: { mode: "effort", efforts: ["low", "medium", "high"] },
    headers: { ...provider.headers },
  } as Parameters<typeof native>[0];
  const abort = new AbortController();
  const stall = new AbortController();
  const onResponse = () => {};
  const onProviderRetry = () => {};
  stream(model, { messages: [] }, {
    apiKey: "plain-key", sessionId: "lifecycle", signal: abort.signal, stallSignal: stall.signal,
    onResponse, onProviderRetry, maxHttpAttempts: 2,
  });
  const [, , options] = captured[0];
  expect(options?.signal).toBe(abort.signal);
  expect(options?.stallSignal).toBe(stall.signal);
  expect(options?.onResponse).toBe(onResponse);
  expect(options?.onProviderRetry).toBe(onProviderRetry);
  expect(options?.maxHttpAttempts).toBe(2);
  const first = await options?.onPayload?.(body("low"));
  const second = await options?.onPayload?.(body("low"));
  expect(second).toEqual(first);
});
