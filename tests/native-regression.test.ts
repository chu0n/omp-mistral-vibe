import { afterEach, beforeEach, expect, jest, mock, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { streamOpenAICompletions } from "@oh-my-pi/pi-ai/providers/register-builtins";
import type {
  AssistantMessage,
  AssistantMessageEvent,
  AssistantMessageEventStream,
} from "@oh-my-pi/pi-ai";
import { testStream } from "./native-stream-fixture.js";
import { DEFAULT_BINDING } from "../extensions/lib/oidc.mjs";
import { createPlanStream } from "../extensions/lib/native.js";
import {
  BOOTSTRAP_MODEL_ID,
  createPlanProvider,
  PLAN_PROVIDER_ID,
  projectLiveModels,
  projectPlanModels,
} from "../extensions/lib/provider.js";
import { catalogueFromLive, reviewedCatalogue } from "../extensions/lib/catalog.js";
import { readQuota, rememberCredentialTenant, rememberPlanCredential, tenantForAccess } from "../extensions/lib/plan.js";
import { shapeRequestBody, userTurnId } from "../extensions/lib/request.js";
import { planUsageProvider, usageCredentialKey } from "../extensions/lib/usage.js";

mock.module("@oh-my-pi/pi-ai/providers/register-builtins", () => ({
  streamOpenAICompletions: () => { throw new Error("No inference allowed in offline tests"); },
}));
mock.module("@oh-my-pi/pi-ai", () => ({
  createAssistantMessageEventStream: testStream,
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
  // Captured from Vibe 3.2.4: 13 tools, no parallel_tool_calls in the body.
  expect(shapeRequestBody({ ...body("low"), tools: [tool], parallel_tool_calls: true }, "session"))
    .not.toHaveProperty("parallel_tool_calls");
  expect(shapeRequestBody({ ...body("low"), parallel_tool_calls: true }, "session"))
    .not.toHaveProperty("parallel_tool_calls");
  // Captured from Vibe 3.2.4: stream_options.include_usage is always sent.
  expect(shapeRequestBody({ ...body("low") }, "session"))
    .toHaveProperty("stream_options", { include_usage: true });
  expect(shapeRequestBody({ ...body("low"), stream_options: { include_usage: false } }, "session"))
    .toHaveProperty("stream_options", { include_usage: false });
});

test("shaping preserves the host's tools, images, tool calls and structured output", () => {
  const image = { type: "image_url", image_url: { url: "data:image/png;base64,AAAA" } };
  const tools = [{ type: "function", function: { name: "bash", parameters: { type: "object" } } }];
  const toolCalls = [{ id: "call-1", type: "function", function: { name: "bash", arguments: "{}" } }];
  const payload = {
    ...body("low"),
    thinking: { type: "enabled" },
    min_p: 0.1,
    repetition_penalty: 1.1,
    presence_penalty: 0.5,
    frequency_penalty: 0.5,
    top_k: 10,
    tools,
    tool_choice: "auto",
    response_format: { type: "json_object" },
    messages: [
      { role: "user", content: [{ type: "text", text: "look" }, image] },
      { role: "assistant", content: "", tool_calls: toolCalls, reasoning_content: "drop me" },
      { role: "tool", tool_call_id: "call-1", content: "ok" },
    ],
  };
  const shaped = shapeRequestBody(payload, "session") as typeof payload;
  expect(shaped.tools).toEqual(tools);
  expect(shaped.tool_choice).toBe("auto");
  expect(shaped.response_format).toEqual({ type: "json_object" });
  expect(shaped.messages[0]!.content[1]).toEqual(image);
  expect(shaped.messages[1]!.tool_calls).toEqual(toolCalls);
  expect(shaped.messages[1]).not.toHaveProperty("reasoning_content");
  expect(shaped).not.toHaveProperty("thinking");
  // The vendor rejects these two outright; the other extensions are accepted.
  expect(shaped).not.toHaveProperty("min_p");
  expect(shaped).not.toHaveProperty("repetition_penalty");
  expect(shaped).toHaveProperty("presence_penalty", 0.5);
  expect(shaped).toHaveProperty("frequency_penalty", 0.5);
  expect(shaped).toHaveProperty("top_k", 10);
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
  provider.oauth.getApiKey?.({ ...DEFAULT_BINDING, access: "oauth-a", refresh: "r-a", expires: 1, tenant: tenantA });
  provider.oauth.getApiKey?.({ ...DEFAULT_BINDING, access: "oauth-b", refresh: "r-b", expires: 1, tenant: tenantB });
  const captured: Array<Parameters<typeof streamOpenAICompletions>> = [];
  // The fake adapter records a native dispatch without parsing or opening a stream.
  const native: typeof streamOpenAICompletions = (...args) => {
    captured.push(args);
    return testStream();
  };
  const stream = createPlanStream(native, testStream);
  const model = {
    ...reviewedCatalogue().models[0]!, provider: PLAN_PROVIDER_ID, api: "openai-completions", baseUrl: "http://127.0.0.1:8000/v1",
    headers: { ...provider.headers, "X-External-Organization-Id": "wrong", "x-external-workspace-id": "wrong" },
  } as Parameters<typeof native>[0];
  const context = { messages: [] };
  let payloadCalls = 0;
  for (const key of ["oauth-a", "oauth-b", "plain-key"]) {
    stream(model, context, {
      apiKey: key, sessionId: "native-session", cacheRetention: "none", onPayload: () => {
        payloadCalls++;
        return { ...body("low"), messages: [{ role: "user" }, { role: "assistant", reasoning_content: "strip" }] };
      }
    });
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
    expect(options?.headers?.["x-affinity"]).toBe("native-session");
  }
  expect(payloadCalls).toBe(3);
  expect(tenantForAccess("plain-key")).toBeUndefined();
});

test("a native attempt uses its own row's tenant even if a sibling has the same bearer", () => {
  const provider = createPlanProvider();
  const access = "oauth-shared-bearer";
  provider.oauth.getApiKey?.({
    ...DEFAULT_BINDING, accountId: "subject:ws-a", orgId: tenantA.organizationId,
    access, refresh: "r-a", expires: 1, projectId: tenantA.workspaceId,
  });
  provider.oauth.getApiKey?.({
    ...DEFAULT_BINDING, accountId: "subject:ws-b", orgId: tenantB.organizationId,
    access, refresh: "r-b", expires: 1, projectId: tenantB.workspaceId,
  });
  const requests: Array<Record<string, string> | undefined> = [];
  const native: typeof streamOpenAICompletions = (_model, _ctx, options) => {
    requests.push(options?.headers);
    return testStream();
  };
  const model = { ...reviewedCatalogue().models[0]!, baseUrl: DEFAULT_BINDING.audience } as Parameters<typeof native>[0];
  const stream = createPlanStream(native, testStream);
  rememberPlanCredential({
    accountId: "subject:unbound", orgId: tenantB.organizationId, projectId: tenantB.workspaceId,
    access, refresh: "r-unbound", expires: 1,
  });
  for (const accountId of ["subject:missing", "subject:unbound"]) {
    expect(() => stream(model, { messages: [] }, { apiKey: access, oauthIdentity: { accountId } }))
      .toThrow("Mistral Vibe workspace unavailable. Run /login mistral-vibe again.");
  }
  expect(() => stream({ ...model, baseUrl: "https://moved.example/v1" }, { messages: [] }, {
    apiKey: access, oauthIdentity: { accountId: "subject:ws-a" },
  })).toThrow();
  expect(requests).toEqual([]);

  for (const accountId of ["subject:ws-a", "subject:ws-b"]) {
    stream(model, { messages: [] }, { apiKey: access, oauthIdentity: { accountId } });
  }
  const key = { mode: "api_key" as const, accountId: "api-key:plain", access: "plain-key", refresh: "", expires: 1 };
  stream(model, { messages: [] }, { apiKey: provider.oauth.getApiKey?.(key), oauthIdentity: { accountId: key.accountId } });
  expect(requests[0]).toMatchObject({ "x-external-organization-id": "org-a", "x-external-workspace-id": "ws-a" });
  expect(requests[1]).toMatchObject({ "x-external-organization-id": "org-b", "x-external-workspace-id": "ws-b" });
  expect(requests[2]).not.toHaveProperty("x-external-organization-id");
  expect(requests[2]).not.toHaveProperty("x-external-workspace-id");
});

test("conflicting tenant fields bind native requests and usage to the standard workspace", async () => {
  const provider = createPlanProvider();
  const access = "oauth-conflict";
  const stale = { organizationId: "old-org", workspaceId: "old-ws" };
  provider.oauth.getApiKey?.({
    ...DEFAULT_BINDING, access, refresh: "r", expires: 1, tenant: stale,
    orgId: tenantA.organizationId, projectId: tenantA.workspaceId,
  });
  expect(tenantForAccess(access)).toEqual(tenantA);

  const captured: Array<Parameters<typeof streamOpenAICompletions>> = [];
  const native: typeof streamOpenAICompletions = (...args) => {
    captured.push(args);
    return testStream();
  };
  const model = {
    ...reviewedCatalogue().models[0]!, provider: PLAN_PROVIDER_ID, api: "openai-completions",
    baseUrl: "http://127.0.0.1:8000/v1", headers: provider.headers,
  } as Parameters<typeof native>[0];
  createPlanStream(native, testStream)(model, { messages: [] }, {
    apiKey: access,
    sessionId: "conflict-session",
  });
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
  // The workspace is named in metadata, never as `projectId`: OMP merges
  // reports that share one, and two accounts can share a workspace.
  expect(report?.limits[0].scope).toMatchObject({ orgId: tenantA.organizationId });
  expect(report?.limits[0].scope?.projectId).toBeUndefined();
  expect(report?.metadata?.workspaceId).toBe(tenantA.workspaceId);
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

test("weekly usage gates a seat only with PAYG off and an upcoming reset", async () => {
  const nextReset = new Date(Date.now() + 86_400_000).toISOString();
  const pastReset = new Date(Date.now() - 86_400_000).toISOString();
  for (const [payg, reset] of [
    [false, nextReset], [true, nextReset], [undefined, nextReset], [false, null], [false, pastReset],
  ] as const) {
    const report = await planUsageProvider.fetchUsage({
      provider: PLAN_PROVIDER_ID, credential: { type: "api_key", apiKey: "synthetic-key" },
    }, {
      fetch: (async (input: string | URL | Request) => Response.json(
        String(input).endsWith("/billing/subscription") ? { vibe_payg_enabled: payg } : {
          vibe_budget: {
            included: true, usage_percentage: 42, windows: [
              { name: "week", usage_percentage: "invalid" },
              { name: "day", usage_percentage: 100 },
              { name: "week", usage_percentage: 100, resets_at: reset },
            ]
          },
        },
      )) as typeof fetch
    });
    expect(report?.metadata?.vibeQuota).toMatchObject({
      usedPercent: 42, weekly: { usedPercent: 100, ...(reset ? { resetsAt: Date.parse(reset) } : {}) },
    });
    expect(report?.metadata?.vibeQuota).not.toHaveProperty("budget");
    if (payg === false && reset === nextReset) {
      expect(report?.limits).toMatchObject([
        { status: "ok", window: { id: "monthly" }, amount: { used: 42 } },
        { status: "exhausted", window: { id: "weekly", resetsAt: Date.parse(reset) }, amount: { used: 100 } },
      ]);
    } else {
      expect(report?.limits.map((limit) => limit.window?.id)).toEqual(payg === false ? ["monthly"] : []);
      expect(report?.notes).toContain("Vibe weekly: 100.00% used.");
    }
  }
});

test("confirmed loss of entitlement clears only that seat's usage limits", async () => {
  const probe = (apiKey: string, budget: () => Response) => planUsageProvider.fetchUsage({
    provider: PLAN_PROVIDER_ID, credential: { type: "api_key", apiKey },
  }, {
    fetch: async (input) => String(input).endsWith("/billing/subscription")
      ? Response.json({ vibe_payg_enabled: false })
      : budget()
  });
  const included = () => Response.json({ vibe_budget: { included: true, usage_percentage: 100 } });
  const exhausted = await probe("affected-key", included);
  expect(exhausted?.limits).toMatchObject([{ status: "exhausted" }]);
  await probe("other-key", included);
  expect(await probe("affected-key", () => new Response(null, { status: 403 }))).toBeNull();
  expect(readQuota("affected-key")?.usedPercent).toBe(100);
  const excluded = await probe("affected-key", () => Response.json({ vibe_budget: { included: false } }));
  expect(excluded).toMatchObject({
    limits: [], metadata: { credentialKey: exhausted?.metadata?.credentialKey },
  });
  expect(excluded?.metadata).not.toHaveProperty("vibeQuota");
  expect(readQuota("affected-key")).toBeUndefined();
  expect(readQuota("other-key")?.usedPercent).toBe(100);
  const payg = await probe("affected-key", () => Response.json({
    vibe_budget: { included: true, usage_percentage: 100, payg_enabled: true },
  }));
  expect(payg?.limits).toEqual([]);
  expect(payg?.metadata?.vibeQuota).toMatchObject({ payg: true });
});

test("usage probes every pooled row and keeps its last good report", () => {
  // Per-row probes: OMP routes between accounts, so each seat needs its own meter.
  expect(planUsageProvider.usesRequestKey).toBeUndefined();
  expect(planUsageProvider.retainLastGoodOnFailure).toBe(true);
});

test("OAuth usage scopes identity and never substitutes an ambient tenant", async () => {
  rememberCredentialTenant("oauth-other", tenantB);
  const provider = createPlanProvider();
  provider.oauth.getApiKey?.({
    ...DEFAULT_BINDING, access: "oauth-selected", refresh: "r", expires: 1,
    accountId: "account-a", orgId: tenantA.organizationId, projectId: tenantA.workspaceId,
  });
  const headers: Headers[] = [];
  const report = await planUsageProvider.fetchUsage({
    provider: PLAN_PROVIDER_ID, credential: {
      type: "oauth", accessToken: "oauth-selected", accountId: "account-a", orgId: "org-a", projectId: "ws-a",
    }
  }, { fetch: usageFetch(false, headers) });
  expect(report?.limits[0].scope).toMatchObject({ accountId: "account-a", orgId: "org-a" });
  expect(report?.limits[0].scope?.projectId).toBeUndefined();
  expect(report?.metadata?.workspaceId).toBe("ws-a");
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
  expect(await planUsageProvider.fetchUsage({
    provider: PLAN_PROVIDER_ID, baseUrl: "http://127.0.0.1:2/v1", credential: {
      type: "api_key", apiKey: "synthetic-key",
    }
  }, { fetch: noFetch })).toBeNull();
  await expect(planUsageProvider.fetchUsage({
    provider: PLAN_PROVIDER_ID, signal: AbortSignal.abort(), credential: {
      type: "api_key", apiKey: "synthetic-key",
    }
  }, { fetch: noFetch })).rejects.toThrow();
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
  plugin({
    registerProvider: () => { }, registerFlag: () => { }, getFlag: () => undefined, registerCommand: () => { }, on: (event: string, handler: typeof handlers[string]) => {
      handlers[event] = handler;
    }
  } as never);
  const ctx = {
    hasUI: true, ui: { setStatus: (_key: string, text: string | undefined) => { status = text; } }, modelRegistry: {
      getApiKeyForProvider: async () => selected,
      authStorage: {
        usage: {
          reports: async () => {
            reportsRead++; return [{
              provider: PLAN_PROVIDER_ID, limits: [], fetchedAt: 1, metadata: {
                credentialId: 42, credentialKey: usageCredentialKey("selected-key"), vibeQuota: quota,
              }
            }];
          }
        }
      },
    }
  };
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
    registerProvider: () => { }, registerFlag: () => { }, getFlag: () => undefined, registerCommand: () => { },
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

test("a pending usage read cannot paint a workspace that the same credential just left", async () => {
  // Load after the mock for the host-only adapter is registered.
  const plugin = (await import("../extensions/index.js")).default;
  const handlers: Record<string, (event: unknown, ctx: unknown) => unknown> = {};
  const access = "workspace-switch-during-usage";
  let status: string | undefined;
  let switchDuringRead = false;
  const report = {
    provider: PLAN_PROVIDER_ID, limits: [], fetchedAt: 1,
    metadata: {
      credentialId: 42,
      credentialScope: usageCredentialKey("", tenantA),
      vibeQuota: { usedPercent: 25, budget: 100, currency: "USD", resetAt: "", payg: false, fetchedAt: 1 },
    },
  };
  plugin({
    registerProvider: () => { }, registerFlag: () => { }, getFlag: () => undefined, registerCommand: () => { },
    on: (event: string, handler: typeof handlers[string]) => { handlers[event] = handler; },
  } as never);
  const ctx = {
    hasUI: true,
    ui: { setStatus: (_key: string, value: string | undefined) => { status = value; } },
    modelRegistry: {
      getApiKeyWithCredentialForProvider: async () => ({ apiKey: access, credentialId: 42 }),
      authStorage: {
        usage: {
          reports: async () => {
            if (switchDuringRead) rememberCredentialTenant(access, tenantB);
            return [report];
          }
        }
      },
    },
  };
  rememberCredentialTenant(access, tenantA);
  try {
    await handlers.turn_end({}, ctx);
    expect(status).toContain("25.00%");
    switchDuringRead = true;
    await handlers.turn_end({}, ctx);
    expect(status).toBeUndefined();
  } finally {
    rememberCredentialTenant(access, undefined);
  }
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
      registerProvider: () => { }, registerFlag: () => { }, getFlag: () => undefined,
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
    const reportsStarted = Promise.withResolvers<void>();
    plugin({
      registerProvider: () => { }, registerFlag: () => { }, getFlag: () => undefined,
      registerCommand: (_name: string, definition: { handler: typeof command }) => { command = definition.handler; },
      on: () => { },
    } as never);
    const ctx = {
      hasUI: true,
      ui: { setStatus: (_key: string, value: string | undefined) => { status = value; }, notify: () => { } },
      modelRegistry: {
        getApiKeyForProvider: () => stalled === "credential" ? key.promise : Promise.resolve("selected-key"),
        authStorage: {
          usage: {
            reports: () => {
              reportReads++;
              reportsStarted.resolve();
              return reports.promise;
            }
          }
        },
      },
    };
    jest.useFakeTimers();
    try {
      const pending = command!("quota", ctx);
      if (stalled === "reports") await reportsStarted.promise;
      jest.advanceTimersByTime(2_000);
      expect(await pending).toContain("meters unknown");
    } finally {
      jest.useRealTimers();
    }
    expect(status).toBeUndefined();
    expect(reportReads).toBe(stalled === "reports" ? 1 : 0);
    key.resolve("selected-key");
    reports.resolve([{
      metadata: {
        credentialKey: usageCredentialKey("selected-key"), vibeQuota: {
          usedPercent: 99, budget: 150, currency: "USD", resetAt: "", fetchedAt: Date.now(),
        }
      }
    }]);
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
      registerProvider: () => { }, registerFlag: () => { }, getFlag: () => undefined,
      registerCommand: (_name: string, definition: { handler: typeof command }) => { command = definition.handler; },
      on: () => { },
    } as never);
    const ctx = {
      hasUI: true,
      ui: {
        notify: () => { },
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
    registerProvider: () => { }, registerFlag: () => { }, getFlag: () => undefined,
    registerCommand: (_name: string, definition: { handler: typeof command }) => { command = definition.handler; },
    on: () => { },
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
  const model = { ...wireModel("mistral-large-4-0"), maxTokens: 32_000 };
  for (const [field, cap, maxTokensExplicit] of [
    ["max_tokens", 32_000, false],
    ["max_completion_tokens", 16_384, undefined],
    ["max_tokens", 64, true],
    ["max_tokens", 128_000, true],
  ] as const) {
    const [, , options] = dispatched(model, {
      maxTokens: cap, maxTokensExplicit,
      onPayload: () => ({ ...body("low"), [field]: cap }),
    });
    expect(await options?.onPayload?.(body("low"))).toHaveProperty(field, cap);
  }
});

const billing = {
  client_name: "vibe_client",
  call_source: "vibe_code",
  host_kind: "local",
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
    return testStream();
  };
  createPlanStream(native, testStream)(model, { messages: [] }, {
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
  expect(dropped.metadata.message_id).toMatch(/^user-turn-[0-9a-f]{32}$/);

  const nonObjectOptions = dispatched(wireModel("zai-glm-5-3"), {
    onPayload: (value: unknown) => ({ ...(value as object), metadata: "not-an-object" }),
  })[2];
  const nonObject = await nonObjectOptions?.onPayload?.(payload) as { metadata: Record<string, unknown> };
  expect(nonObject.metadata.client_name).toBe("vibe_client");
  expect(nonObject.metadata.session_id).toBe("wire-session");
  expect(Object.keys(nonObject.metadata)).not.toContain("0");
});

test("implicit output caps are never sent, matching Vibe; explicit caller caps survive", () => {
  for (const id of ["zai-glm-5-3", "mistral-large-4-0", "mistral-medium-latest"]) {
    const implicit = dispatched(wireModel(id))[0];
    expect(implicit.maxTokens).toBeNull();
    expect(implicit.omitMaxOutputTokens).toBe(true);
    // Reviewed rows publish an output cap the host may use instead of its 64k.
    expect(implicit.compat.clampOutputToModelMax).toBe(true);
  }
  const explicit = dispatched(wireModel("mistral-large-4-0"), {
    maxTokens: 128_000, maxTokensExplicit: true,
  })[0];
  expect(explicit.maxTokens).toBe(128_000);
  expect(explicit.omitMaxOutputTokens).toBe(false);
});

test("explicit CLI cap is validated, caps dispatch, and never mutates the row", () => {
  const model = wireModel("mistral-large-4-0");
  const original = { maxTokens: model.maxTokens, omit: model.omitMaxOutputTokens };
  const captured: Array<Parameters<typeof streamOpenAICompletions>> = [];
  const native: typeof streamOpenAICompletions = (...args) => {
    captured.push(args);
    return testStream();
  };
  const dispatch = (flag: string | boolean | undefined, options: Record<string, unknown> = {}) => {
    captured.length = 0;
    createPlanStream(native, testStream, () => flag)(model, { messages: [] }, {
      apiKey: "plain-key",
      sessionId: "flag-session",
      maxTokens: model.maxTokens ?? undefined,
      maxTokensExplicit: false,
      ...options,
    });
    return captured[0]!;
  };

  const [absentModel, , absentOptions] = dispatch(undefined);
  expect(absentModel.maxTokens).toBeNull();
  expect(absentModel.omitMaxOutputTokens).toBe(true);
  expect(absentOptions?.maxTokensExplicit).toBe(false);

  const [flagModel, , flagOptions] = dispatch("4096");
  expect(flagModel.maxTokens).toBe(4096);
  expect(flagModel.omitMaxOutputTokens).toBe(false);
  expect(flagOptions?.maxTokens).toBe(4096);
  expect(flagOptions?.maxTokensExplicit).toBe(true);

  const [smallerModel, , smallerOptions] = dispatch("4096", { maxTokens: 1024, maxTokensExplicit: true });
  expect(smallerModel.maxTokens).toBe(1024);
  expect(smallerOptions?.maxTokens).toBe(1024);

  const [largerModel, , largerOptions] = dispatch("4096", { maxTokens: 128_000, maxTokensExplicit: true });
  expect(largerModel.maxTokens).toBe(4096);
  expect(largerOptions?.maxTokens).toBe(4096);

  const message = "--mistral-vibe-max-tokens must be a positive integer";
  for (const invalid of ["0", "-5", "1.5", "NaN", "Infinity", "", " 4096", "4096x", true]) {
    let error: unknown;
    try {
      dispatch(invalid);
    } catch (thrown) {
      error = thrown;
    }
    expect(error).toBeInstanceOf(Error);
    expect((error as Error).message).toBe(message);
    if (typeof invalid === "string" && invalid !== "") expect((error as Error).message).not.toContain(invalid);
  }

  expect({ maxTokens: model.maxTokens, omit: model.omitMaxOutputTokens }).toEqual(original);
});

test("native wrapper forwards lifecycle controls and reuses one composed payload hook", async () => {
  const provider = createPlanProvider();
  const captured: Array<Parameters<typeof streamOpenAICompletions>> = [];
  const native: typeof streamOpenAICompletions = (...args) => {
    captured.push(args);
    return testStream();
  };
  const stream = createPlanStream(native, testStream);
  const model = {
    id: "mistral-large-4-0", name: "Mistral Large 4", provider: PLAN_PROVIDER_ID,
    api: "openai-completions", baseUrl: "http://127.0.0.1/v1", maxTokens: 32_000,
    thinking: { mode: "effort", efforts: ["low", "medium", "high"] },
    headers: { ...provider.headers },
  } as Parameters<typeof native>[0];
  const abort = new AbortController();
  const stall = new AbortController();
  let responses = 0;
  const onResponse = () => { responses += 1; };
  const onProviderRetry = () => { };
  stream(model, { messages: [] }, {
    apiKey: "plain-key", sessionId: "lifecycle", signal: abort.signal, stallSignal: stall.signal,
    onResponse, onProviderRetry, maxHttpAttempts: 2,
  });
  const [, , options] = captured[0];
  expect(options?.signal).toBe(abort.signal);
  expect(options?.stallSignal).toBe(stall.signal);
  options?.onResponse?.({ headers: new Headers() } as never, undefined, undefined);
  expect(responses).toBe(1);
  expect(options?.onProviderRetry).toBe(onProviderRetry);
  expect(options?.maxHttpAttempts).toBe(2);
  const first = await options?.onPayload?.(body("low"));
  const second = await options?.onPayload?.(body("low"));
  expect(second).toEqual(first);
});

test("sampling stays the host's choice except an omitted top_p under greedy", () => {
  const shaped = (fields: Record<string, unknown>) =>
    shapeRequestBody({ ...body("low"), ...fields }, "sample-session") as Record<string, unknown>;
  for (const top_p of [undefined, null]) {
    expect(shaped({ temperature: 0, top_p })).toHaveProperty("top_p", 1);
  }
  for (const top_p of [0.9, 1, 0]) {
    expect(shaped({ temperature: 0, top_p })).toHaveProperty("top_p", top_p);
  }
  expect(shaped({ temperature: 1, top_p: 0.9 })).toHaveProperty("top_p", 0.9);
  expect(shaped({ temperature: 0.5 })).toHaveProperty("temperature", 0.5);
  expect(shaped({ temperature: 0.5 })).not.toHaveProperty("top_p");
  // -1 maps to an omitted temperature upstream; do not invent one.
  expect(shaped({})).not.toHaveProperty("temperature");
  expect(shaped({})).not.toHaveProperty("top_p");
});

test("turn identity follows the newest user message instead of a call count", () => {
  const text = (timestamp: number, value: string) => ({
    role: "user", timestamp, content: [{ type: "text", text: value }],
  });
  const image = (timestamp: number, mimeType: string, data: string) => ({
    role: "user", timestamp, content: [{ type: "image", mimeType, data }],
  });
  const first = userTurnId([text(10, "hi")], "identity-session");
  expect(first).toMatch(/^user-turn-[0-9a-f]{32}$/);
  expect(userTurnId([text(10, "hi"), { role: "assistant" }, { role: "tool" }], "identity-session")).toBe(first);
  expect(userTurnId([text(10, "hi")], "identity-session")).toBe(first);
  expect(userTurnId([text(10, "hi"), { role: "assistant" }, text(11, "hi")], "identity-session")).not.toBe(first);
  expect(userTurnId([text(10, "hi!")], "identity-session")).not.toBe(first);
  expect(userTurnId([image(10, "image/png", "AAAA")], "identity-session"))
    .not.toBe(userTurnId([image(10, "image/png", "BBBB")], "identity-session"));
  expect(userTurnId([image(10, "image/png", "AAAA")], "identity-session"))
    .not.toBe(userTurnId([image(10, "image/jpeg", "AAAA")], "identity-session"));
  expect(userTurnId([{
    role: "user", timestamp: 10, content: [
      { type: "text", text: "ab" }, { type: "text", text: "c" },
    ]
  }], "identity-session"))
    .not.toBe(userTurnId([{
      role: "user", timestamp: 10, content: [
        { type: "text", text: "a" }, { type: "text", text: "bc" },
      ]
    }], "identity-session"));
  expect(userTurnId([{ role: "user", timestamp: 20, synthetic: true, content: "summary a" }], "identity-session"))
    .not.toBe(userTurnId([{ role: "user", timestamp: 20, synthetic: true, content: "summary b" }], "identity-session"));
  expect(userTurnId([text(10, "hi")], "other-session")).not.toBe(first);
  const fresh = userTurnId([], "identity-session");
  expect(fresh).toMatch(/^user-turn-[0-9a-f]{32}$/);
  expect(userTurnId([], "identity-session")).not.toBe(fresh);
});

test("the native stream carries one identity per request and derives it from the transcript", async () => {
  const captured: Array<Parameters<typeof streamOpenAICompletions>> = [];
  const native: typeof streamOpenAICompletions = (...args) => {
    captured.push(args);
    return testStream();
  };
  const stream = createPlanStream(native, testStream);
  const model = {
    id: "mistral-large-4-0", name: "Mistral Large 4", provider: PLAN_PROVIDER_ID,
    api: "openai-completions", baseUrl: "http://127.0.0.1/v1",
    thinking: { mode: "effort", efforts: ["low", "high"] }, headers: {},
  } as Parameters<typeof native>[0];
  const request = async (messages: unknown[], sessionId = "native-identity") => {
    stream(model, { messages } as never, { apiKey: "plain-key", sessionId } as never);
    const options = captured.at(-1)![2];
    const shaped = await options?.onPayload?.(body("low")) as { metadata: Record<string, string> };
    return shaped.metadata.message_id;
  };
  const user = { role: "user", timestamp: 700, content: "hello" };
  const first = await request([user]);
  expect(await request([user, { role: "assistant" }, { role: "tool" }])).toBe(first);
  expect(await request([{ role: "user", timestamp: 701, content: "hello" }])).not.toBe(first);
  const fresh = await request([]);
  expect(fresh).not.toBe(await request([]));
  stream(model, { messages: [] } as never, { apiKey: "plain-key" });
  const noUser = captured.at(-1)![2];
  const one = await noUser?.onPayload?.(body("low")) as { metadata: Record<string, string> };
  const two = await noUser?.onPayload?.(body("low")) as { metadata: Record<string, string> };
  expect(two.metadata.message_id).toBe(one.metadata.message_id);
});

test("public Large 4 leaves sampling to the server even after a payload replacement", async () => {
  process.env.MISTRAL_VIBE_BASE = "https://api.eu.mistral.ai/v1";
  for (const id of ["mistral-large-4-0", "mistral-large-4"]) {
    const config = catalogueFromLive([{ id, name: id, vision: true, temperature: 0.6 }]).models[0]!;
    const model = {
      ...config, provider: PLAN_PROVIDER_ID, api: "openai-completions",
      baseUrl: process.env.MISTRAL_VIBE_BASE, headers: {}, compatConfig: config.compat,
    } as Parameters<typeof streamOpenAICompletions>[0];
    const payload = { ...body("high"), model: id, frequency_penalty: 0.4, presence_penalty: 0.2, max_tokens: 8192 };
    const [, , defaultOptions] = dispatched(model, { maxTokens: 8192, maxTokensExplicit: true });
    const [projected, , explicitOptions] = dispatched(model, {
      temperature: 0, topP: 0.5, maxTokens: 8192, maxTokensExplicit: true,
      onPayload: (original: unknown) => ({ ...original as object, temperature: 0, top_p: 0.5 }),
    });
    expect(projected.maxTokens).toBe(8192);
    const defaultPayload = await defaultOptions?.onPayload?.({ ...payload, temperature: 0.6 });
    const explicitPayload = await explicitOptions?.onPayload?.(payload);
    for (const shaped of [defaultPayload, explicitPayload]) {
      expect(shaped).toMatchObject({ frequency_penalty: 0.4, presence_penalty: 0.2, max_tokens: 8192 });
      expect(shaped).not.toHaveProperty("temperature");
      expect(shaped).not.toHaveProperty("top_p");
    }
  }
});

test("preview planning caps are not implicit wire caps", async () => {
  process.env.MISTRAL_VIBE_BASE = "https://api.mistral.ai/v1";
  for (const id of ["mistral-5-0-flash", "mistral-5-0-nano"]) {
    const { models } = catalogueFromLive([{ id, name: id, vision: true, temperature: 1 }]);
    const config = models[0]!;
    const model = {
      ...config, provider: PLAN_PROVIDER_ID, api: "openai-completions",
      baseUrl: process.env.MISTRAL_VIBE_BASE, compatConfig: config.compat,
    } as Parameters<typeof streamOpenAICompletions>[0];
    let options: Parameters<typeof streamOpenAICompletions>[2];
    const native: typeof streamOpenAICompletions = (projected, _context, received) => {
      expect(projected.maxTokens).toBeNull();
      expect(projected.omitMaxOutputTokens).toBe(true);
      options = received;
      return testStream();
    };
    createPlanStream(native, testStream)(model, { messages: [] }, {
      apiKey: "preview-key", temperature: 0.75,
      onPayload: () => ({ ...body("high"), temperature: 0.75, top_p: 0.9 }),
    });
    const shaped = await options?.onPayload?.({ ...body("high"), temperature: 1, top_p: 0.8 });
    expect(config.maxTokens).toBe(256_000);
    expect(config.input).toEqual(["text", "image"]);
    expect(shaped).not.toHaveProperty("temperature");
    expect(shaped).not.toHaveProperty("top_p");
    expect(shaped).toHaveProperty("reasoning_effort", "high");
    expect(shaped).toHaveProperty("metadata.call_source", "vibe_code");
    expect(shaped).not.toHaveProperty("max_tokens");
  }
});

test("reviewed rows publish their output cap; unknown rows keep the host ceiling", () => {
  const published = reviewedCatalogue().models.find((model) => model.id === "deepseek-v4-1-flash-1017")!;
  expect(published.maxTokens).toBe(128_000);
  expect(published.compat?.clampOutputToModelMax).toBe(true);
  const unknown = catalogueFromLive([{
    id: "vendor-uncapped", name: "Uncapped", contextWindow: 1_000, vision: false,
  }]).models[0]!;
  expect(unknown.maxTokens).toBeNull();
  expect(unknown.compat?.clampOutputToModelMax).toBeUndefined();
});

test("unreviewed live rows keep their validated window and unknown pricing", () => {
  const free = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
  const zero = projectPlanModels([{
    provider: PLAN_PROVIDER_ID, id: "vendor-unpriced", cost: free,
    contextWindow: 123_456, maxTokens: 4_096,
  }]);
  expect(zero[0]).toMatchObject({ contextWindow: 123_456, maxTokens: null, pricingStatus: "unknown" });
  const paid = projectPlanModels([{
    provider: PLAN_PROVIDER_ID, id: "vendor-paid", cost: { ...free, input: 1 },
    contextWindow: 654_321, maxTokens: 8_192,
  }]);
  expect(paid[0]).toMatchObject({ contextWindow: 654_321, maxTokens: null });
  expect(paid[0].pricingStatus).toBeUndefined();
  const reviewed = reviewedCatalogue().models.find((model) => model.id === "mistral-large-4-0")!;
  const kept = projectPlanModels([{
    provider: PLAN_PROVIDER_ID, id: reviewed.id, cost: reviewed.cost,
    contextWindow: reviewed.contextWindow, maxTokens: reviewed.maxTokens,
  }] as never);
  expect(kept[0]).toMatchObject({ contextWindow: reviewed.contextWindow, maxTokens: reviewed.maxTokens });
});

test("live projection never inherits another row's account fields", () => {
  const template = {
    provider: PLAN_PROVIDER_ID, id: BOOTSTRAP_MODEL_ID,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 0, maxTokens: 0,
    accountAccess: "other-account", requestModelId: "other-model",
  };
  const rows = projectLiveModels([template] as never, { access: "projection-key", refresh: "", expires: 1 });
  expect(rows.length).toBeGreaterThan(0);
  for (const row of rows) {
    expect(row).not.toHaveProperty("accountAccess");
    expect(row).not.toHaveProperty("requestModelId");
  }
});

test("a key-shaped probe never borrows a memoized tenant", async () => {
  const access = "oidc-probe-bearer";
  rememberCredentialTenant(access, tenantA);
  rememberCredentialTenant("other-probe-bearer", tenantB);
  // OMP hands a long-lived key as `api_key`; it has no workspace to name, and
  // another credential's memo must not supply one.
  const headers: Headers[] = [];
  const report = await planUsageProvider.fetchUsage({
    provider: PLAN_PROVIDER_ID, credential: { type: "api_key", apiKey: access },
  }, { fetch: usageFetch(false, headers) });
  expect(report?.metadata?.credentialKey).toBe(usageCredentialKey(access, undefined));
  expect(report?.limits[0].scope?.orgId).toBeUndefined();
  expect(report?.metadata?.workspaceId).toBeUndefined();
  for (const header of headers) {
    expect(header.get("x-external-organization-id")).toBeNull();
    expect(header.get("x-external-workspace-id")).toBeNull();
  }
  const plain: Headers[] = [];
  const plainReport = await planUsageProvider.fetchUsage({
    provider: PLAN_PROVIDER_ID, credential: { type: "api_key", apiKey: "plain-real-key" },
  }, { fetch: usageFetch(false, plain) });
  expect(plainReport?.metadata?.credentialKey).toBe(usageCredentialKey("plain-real-key"));
  for (const header of plain) expect(header.get("x-external-organization-id")).toBeNull();
});

const tokenUsage = (input: number, output: number): AssistantMessage["usage"] => ({
  input, output, cacheRead: 0, cacheWrite: 0, totalTokens: input + output,
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
});

function assistantMessage(overrides: Partial<AssistantMessage> = {}): AssistantMessage {
  return {
    role: "assistant", content: [], api: "openai-completions", provider: PLAN_PROVIDER_ID,
    model: "mistral-large-4-0", usage: tokenUsage(0, 0), stopReason: "stop", ...overrides,
  } as AssistantMessage;
}

/** Native adapter stub that reports one frame batch per HTTP response attempt. */
function forwardHarness(attempts: string[][], final: AssistantMessage, options: Record<string, unknown> = {}) {
  let inner: AssistantMessageEventStream | undefined;
  const native: typeof streamOpenAICompletions = (...args) => {
    inner = testStream();
    for (const frames of attempts) {
      args[2]?.onResponse?.({ headers: new Headers() } as never, args[0], undefined);
      for (const data of frames) args[2]?.onSseEvent?.({ event: null, data, raw: [] }, args[0]);
    }
    return inner;
  };
  const stream = createPlanStream(native, testStream);
  const model = {
    id: "mistral-large-4-0", name: "Mistral Large 4", provider: PLAN_PROVIDER_ID,
    api: "openai-completions", baseUrl: "http://127.0.0.1/v1",
    thinking: { mode: "effort", efforts: ["low", "high"] }, headers: {},
  } as Parameters<typeof native>[0];
  const outer = stream(model, { messages: [{ role: "user", timestamp: 5, content: "hi" }] } as never, {
    apiKey: "plain-key", sessionId: "forward-session", ...options,
  } as never);
  return { outer, push: (event: Parameters<AssistantMessageEventStream["push"]>[0]) => inner!.push(event) };
}

async function drain(stream: AssistantMessageEventStream) {
  const events: AssistantMessageEvent[] = [];
  for await (const event of stream) events.push(event);
  return events;
}

test("the outer stream comes from the injected factory, never the inner constructor", async () => {
  const message = assistantMessage();
  const inner = testStream();
  // The fixture constructor needs its argument: copying it cannot build the outer stream.
  expect(() => new (inner.constructor as new () => AssistantMessageEventStream)()).toThrow();
  let builds = 0;
  const native = (() => inner) as unknown as typeof streamOpenAICompletions;
  const stream = createPlanStream(native, () => {
    builds++;
    return testStream();
  });
  const outer = stream({
    id: "mistral-large-4-0", provider: PLAN_PROVIDER_ID, api: "openai-completions",
    baseUrl: "http://127.0.0.1/v1", headers: {},
  } as never, { messages: [] } as never, { apiKey: "plain-key", sessionId: "pin-session" } as never);
  expect(builds).toBe(1);
  expect(outer).not.toBe(inner);
  inner.push({ type: "done", reason: "stop", message });
  await drain(outer);
});

test("a completed native stream forwards events and keeps reported usage", async () => {
  const message = assistantMessage({ content: [{ type: "text", text: "ok" }], usage: tokenUsage(11, 2) });
  const harness = forwardHarness([[
    JSON.stringify({ choices: [{ finish_reason: "stop" }], usage: { prompt_tokens: 11, completion_tokens: 2 } }),
    "[DONE]",
  ]], message);
  harness.push({ type: "done", reason: "stop", message });
  const events = await drain(harness.outer);
  expect(events.at(-1)).toMatchObject({ type: "done", message: { usage: { input: 11, output: 2 } } });
  expect(message.usage.tokensMissing).toBeUndefined();
});

test("a successful final without a usage frame is marked unknown, never zero", async () => {
  const message = assistantMessage({ content: [{ type: "text", text: "ok" }] });
  const harness = forwardHarness([[JSON.stringify({ choices: [{ finish_reason: "stop" }] }), "[DONE]"]], message);
  harness.push({ type: "done", reason: "stop", message });
  const events = await drain(harness.outer);
  expect(events.at(-1)?.type).toBe("done");
  expect(message.usage).toMatchObject({ input: 0, output: 0, tokensMissing: true });
});

test("a final that saw only [DONE] stays complete but reports unknown usage", async () => {
  const message = assistantMessage({ content: [{ type: "text", text: "ok" }] });
  const harness = forwardHarness([["[DONE]"]], message);
  harness.push({ type: "done", reason: "stop", message });
  const events = await drain(harness.outer);
  expect(events.at(-1)?.type).toBe("done");
  expect(message.usage.tokensMissing).toBe(true);
});

test("a zero-byte successful EOF becomes an incomplete-stream error", async () => {
  const message = assistantMessage();
  const harness = forwardHarness([[]], message);
  harness.push({ type: "done", reason: "stop", message });
  const events = await drain(harness.outer);
  expect(events.at(-1)).toMatchObject({
    type: "error",
    error: { stopReason: "error", errorMessage: "stream closed before finish_reason or [DONE]" },
  });
});

test("the caller's SSE observer still runs and aborts are forwarded unchanged", async () => {
  const seen: string[] = [];
  const aborted = assistantMessage({ stopReason: "aborted" });
  const harness = forwardHarness([["[DONE]"]], aborted, {
    onSseEvent: (event: { data: string }) => { seen.push(event.data); },
  });
  harness.push({ type: "error", reason: "aborted", error: aborted });
  const events = await drain(harness.outer);
  expect(seen).toEqual(["[DONE]"]);
  expect(events.at(-1)).toMatchObject({ type: "error", reason: "aborted", error: { stopReason: "aborted" } });
  expect(aborted.usage.tokensMissing).toBeUndefined();
});

test("empty, null and invalid usage frames do not report known counts", async () => {
  const message = assistantMessage({ content: [{ type: "text", text: "ok" }] });
  const harness = forwardHarness([[
    JSON.stringify({ usage: {} }),
    JSON.stringify({ usage: null }),
    JSON.stringify({ usage: { prompt_tokens: "12", completion_tokens: -1 } }),
    JSON.stringify({ choices: [{ finish_reason: "stop" }] }),
    "[DONE]",
  ]], message);
  harness.push({ type: "done", reason: "stop", message });
  await drain(harness.outer);
  expect(message.usage.tokensMissing).toBe(true);
});

test("explicitly reported zero counters are known counts", async () => {
  const message = assistantMessage({ content: [{ type: "text", text: "ok" }] });
  const harness = forwardHarness([[
    JSON.stringify({
      choices: [{ finish_reason: "stop" }],
      usage: { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 },
    }),
    "[DONE]",
  ]], message);
  harness.push({ type: "done", reason: "stop", message });
  await drain(harness.outer);
  expect(message.usage.tokensMissing).toBeUndefined();
  expect(message.usage).toMatchObject({ input: 0, output: 0 });
});

test("total-only and one-sided usage frames are not complete counts", async () => {
  for (const usage of [
    { total_tokens: 9 },
    { prompt_tokens: 9 },
    { completion_tokens: 9 },
  ]) {
    const message = assistantMessage({ content: [{ type: "text", text: "ok" }] });
    const harness = forwardHarness([[
      JSON.stringify({ choices: [{ finish_reason: "stop" }], usage }),
      "[DONE]",
    ]], message);
    harness.push({ type: "done", reason: "stop", message });
    await drain(harness.outer);
    expect(message.usage.tokensMissing).toBe(true);
  }
});

test("a later partial usage object unsets an earlier complete marker", async () => {
  const message = assistantMessage({
    content: [{ type: "text", text: "ok" }],
    usage: tokenUsage(5, 0),
  });
  const harness = forwardHarness([[
    JSON.stringify({ choices: [{ finish_reason: "stop" }], usage: { prompt_tokens: 5, completion_tokens: 0 } }),
    JSON.stringify({ usage: { prompt_tokens: 5 } }),
    "[DONE]",
  ]], message);
  harness.push({ type: "done", reason: "stop", message });
  await drain(harness.outer);
  expect(message.usage.tokensMissing).toBe(true);
  // Host-parsed numbers stand; the marker never invents the missing side.
  expect(message.usage).toMatchObject({ input: 5, output: 0 });
});

test("a null usage frame does not unset an earlier complete marker", async () => {
  const message = assistantMessage({ content: [{ type: "text", text: "ok" }], usage: tokenUsage(5, 1) });
  const harness = forwardHarness([[
    JSON.stringify({ choices: [{ finish_reason: "stop" }], usage: { prompt_tokens: 5, completion_tokens: 1 } }),
    JSON.stringify({ usage: null }),
    "[DONE]",
  ]], message);
  harness.push({ type: "done", reason: "stop", message });
  await drain(harness.outer);
  expect(message.usage.tokensMissing).toBeUndefined();
});

test("an earlier attempt's frames cannot bless a zero-byte final attempt", async () => {
  const message = assistantMessage();
  const harness = forwardHarness([[
    JSON.stringify({ choices: [{ finish_reason: "stop" }], usage: { prompt_tokens: 5 } }),
    "[DONE]",
  ], []], message);
  harness.push({ type: "done", reason: "stop", message });
  const events = await drain(harness.outer);
  expect(events.at(-1)).toMatchObject({ type: "error", error: { stopReason: "error" } });
});

test("an earlier attempt's usage cannot bless a later attempt without counts", async () => {
  const seen: number[] = [];
  const message = assistantMessage({ content: [{ type: "text", text: "ok" }] });
  const harness = forwardHarness([[
    JSON.stringify({ usage: { prompt_tokens: 5, completion_tokens: 1 } }),
    "[DONE]",
  ], [
    JSON.stringify({ choices: [{ finish_reason: "stop" }] }),
  ]], message, { onResponse: () => { seen.push(1); } });
  harness.push({ type: "done", reason: "stop", message });
  await drain(harness.outer);
  expect(seen).toHaveLength(2);
  expect(message.usage.tokensMissing).toBe(true);
});

test("an earlier empty attempt does not hide a later reported usage", async () => {
  const message = assistantMessage({ content: [{ type: "text", text: "ok" }], usage: tokenUsage(7, 1) });
  const harness = forwardHarness([[], [
    JSON.stringify({ choices: [{ finish_reason: "stop" }], usage: { prompt_tokens: 7, completion_tokens: 1 } }),
    "[DONE]",
  ]], message);
  harness.push({ type: "done", reason: "stop", message });
  await drain(harness.outer);
  expect(message.usage.tokensMissing).toBeUndefined();
  expect(message.usage).toMatchObject({ input: 7, output: 1 });
});
