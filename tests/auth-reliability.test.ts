import { afterEach, beforeEach, expect, jest, mock, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startDeviceLogin } from "../extensions/lib/device-auth.js";
import {
  loginPlan,
  PLAN_PROVIDER_ID,
  readQuota,
  refreshPlan,
  refreshQuota,
  requestQuota,
  tenantForAccess,
  type PlanCredentials,
} from "../extensions/lib/plan.js";
import { usageCredentialKey } from "../extensions/lib/usage.js";

mock.module("@oh-my-pi/pi-ai/providers/register-builtins", () => ({
  streamOpenAICompletions: () => { throw new Error("No inference allowed in offline tests"); },
}));

const envKeys = ["HOME", "USERPROFILE", "PI_CODING_AGENT_DIR", "PI_PROFILE", "OMP_PROFILE",
  "MISTRAL_VIBE_TENANT", "MISTRAL_VIBE_QUOTA", "MISTRAL_VIBE_BASE", "MISTRAL_VIBE_HTTP_TIMEOUT_MS",
  "VIBE_CLI_OIDC_ISSUER"];
let root: string;
let saved: Array<string | undefined>;

beforeEach(() => {
  saved = envKeys.map((key) => process.env[key]);
  root = mkdtempSync(join(tmpdir(), "vibe-reliability-"));
  for (const key of envKeys) delete process.env[key];
  process.env.HOME = root;
  process.env.USERPROFILE = root;
  process.env.PI_CODING_AGENT_DIR = join(root, "profile");
  process.env.MISTRAL_VIBE_BASE = "https://synthetic-api.test/v1";
  process.env.VIBE_CLI_OIDC_ISSUER = `https://issuer-${root.split(/[\\/]/).pop()}.test`;
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
  envKeys.forEach((key, index) => {
    if (saved[index] === undefined) delete process.env[key];
    else process.env[key] = saved[index];
  });
});

const json = (body: unknown, status = 200, headers?: HeadersInit) =>
  new Response(JSON.stringify(body), { status, headers });
const token = (subject: string) => `header.${Buffer.from(JSON.stringify({ sub: subject })).toString("base64url")}.signature`;
const tenant = { organizationId: "synthetic-org", workspaceId: "synthetic-workspace" };

function deviceTransport(overrides: {
  device?: Record<string, unknown>;
  onToken: (call: number, init?: RequestInit) => Response | Promise<Response>;
  onBudget?: (call: number) => Response;
}) {
  let polls = 0;
  let budgetCalls = 0;
  const send = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    if (url.endsWith("/.well-known/openid-configuration")) {
      return json({
        device_authorization_endpoint: "https://synthetic-issuer.test/device",
        token_endpoint: "https://synthetic-issuer.test/token",
      });
    }
    if (url.endsWith("/device")) {
      return json({
        device_code: "synthetic-device",
        user_code: "TEST",
        verification_uri: "https://synthetic-issuer.test/approve",
        ...overrides.device,
      });
    }
    if (url.endsWith("/token")) {
      polls += 1;
      return overrides.onToken(polls, init);
    }
    if (url.includes("/users/me/workspaces")) {
      return json({ workspaces: [{ id: tenant.workspaceId, organization_id: tenant.organizationId }] });
    }
    if (url.endsWith("/billing/budget")) {
      budgetCalls += 1;
      return overrides.onBudget?.(budgetCalls) ?? json({ vibe_budget: { usage_percentage: 5, initial_budget: 100 } });
    }
    if (url.endsWith("/billing/subscription")) return json({ plan_name: "EDU" });
    throw new Error(`unexpected synthetic request: ${url}`);
  }) as typeof fetch;
  return { send, counts: () => ({ polls, budgetCalls }) };
}

// The device tests below exercise the platform delay and abort path on purpose;
// fake timers do not cover node:timers/promises combined with AbortSignal.
test("device login never polls after its deadline", async () => {
  const transport = deviceTransport({
    device: { expires_in: 60, interval: 1 },
    onToken: () => json({ id_token: token("late"), refresh_token: "synthetic-refresh" }),
  });
  const started = Date.now();
  const result = await startDeviceLogin({ fetch: transport.send, timeoutMs: 50 });
  expect(result.status).toBe("timeout");
  expect(transport.counts().polls).toBe(0);
  expect(Date.now() - started).toBeLessThan(500);
});

test("device login aborts a pending wait promptly", async () => {
  const transport = deviceTransport({
    device: { expires_in: 60, interval: 60 },
    onToken: () => json({ id_token: token("never"), refresh_token: "synthetic-refresh" }),
  });
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 20);
  const started = Date.now();
  try {
    const result = await startDeviceLogin({ fetch: transport.send, signal: controller.signal });
    expect(result).toMatchObject({ status: "failed", detail: "sign-in cancelled" });
    expect(transport.counts().polls).toBe(0);
    expect(Date.now() - started).toBeLessThan(1_000);
  } finally {
    clearTimeout(timer);
  }
});

test("a nonsensical device expiry keeps the local fallback window instead of ending at once", async () => {
  const transport = deviceTransport({
    device: { expires_in: 0, interval: 0 },
    onToken: () => json({ id_token: token("rfc"), refresh_token: "synthetic-refresh" }),
  });
  const prompts: Array<{ expiresInSeconds: number }> = [];
  const result = await startDeviceLogin({
    fetch: transport.send,
    onDeviceCode: (prompt) => prompts.push({ expiresInSeconds: prompt.expiresInSeconds }),
  });
  expect(result.status).toBe("completed");
  expect(prompts[0]?.expiresInSeconds).toBe(600);
  expect(transport.counts().polls).toBe(1);
});

test("an exhausted 5xx poll keeps the grant alive instead of ending it", async () => {
  const polledAt: number[] = [];
  const transport = deviceTransport({
    device: { expires_in: 60, interval: 1 },
    onToken: (call) => {
      polledAt.push(Date.now());
      return call < 3
        ? new Response("bad gateway", { status: 520 })
        : json({ id_token: token("resilient"), refresh_token: "synthetic-refresh" });
    },
  });
  const result = await startDeviceLogin({ fetch: transport.send, timeoutMs: 10_000 });
  expect(result.status).toBe("completed");
  expect(result.subject).toBe("resilient");
  expect(transport.counts().polls).toBe(3);
  for (let index = 1; index < polledAt.length; index += 1) {
    expect(polledAt[index]! - polledAt[index - 1]!).toBeGreaterThanOrEqual(950);
  }
});

for (const [label, status, body, headers, minGap] of [
  ["503 server_error", 503, { error: "server_error" }, undefined, 950],
  ["429 rate_limit with Retry-After", 429, { error: "rate_limit" }, { "retry-after": "2" }, 1_900],
] as const) {
  test(`a ${label} poll recovers after the required spacing`, async () => {
    const polledAt: number[] = [];
    const transport = deviceTransport({
      device: { expires_in: 60, interval: 1 },
      onToken: (call) => {
        polledAt.push(Date.now());
        if (call === 1) return json(body, status, headers);
        return json({ id_token: token("recovered"), refresh_token: "synthetic-refresh" });
      },
    });
    const result = await startDeviceLogin({ fetch: transport.send, timeoutMs: 30_000 });
    expect(result.status).toBe("completed");
    expect(result.subject).toBe("recovered");
    expect(transport.counts().polls).toBe(2);
    expect(polledAt[1]! - polledAt[0]!).toBeGreaterThanOrEqual(minGap);
  });
}

for (const status of [401, 403] as const) {
  test(`a ${status} poll without an OAuth error stops after one request`, async () => {
    const transport = deviceTransport({
      device: { expires_in: 60, interval: 1 },
      onToken: () => json({ detail: "no oauth error" }, status),
    });
    const started = Date.now();
    const result = await startDeviceLogin({ fetch: transport.send, timeoutMs: 30_000 });
    expect(result).toMatchObject({ status: "failed", detail: "device authorization was rejected" });
    expect(transport.counts().polls).toBe(1);
    expect(Date.now() - started).toBeLessThan(2_500);
  });
}

test("a 400 access_denied still stops after one poll", async () => {
  const transport = deviceTransport({
    device: { expires_in: 60, interval: 1 },
    onToken: () => json({ error: "access_denied" }, 400),
  });
  const result = await startDeviceLogin({ fetch: transport.send, timeoutMs: 30_000 });
  expect(result).toMatchObject({ status: "failed", detail: "device authorization was rejected" });
  expect(transport.counts().polls).toBe(1);
});

test("a 400 slow_down adds five seconds before the next poll", async () => {
  jest.useFakeTimers();
  try {
    const polledAt: number[] = [];
    const transport = deviceTransport({
      device: { expires_in: 60, interval: 1 },
      onToken: (call) => {
        polledAt.push(Date.now());
        return call === 1
          ? json({ error: "slow_down" }, 400)
          : json({ id_token: token("slower"), refresh_token: "synthetic-refresh" });
      },
    });
    const pending = startDeviceLogin({ fetch: transport.send });
    for (let tick = 0; tick < 50; tick += 1) await Promise.resolve();
    jest.advanceTimersByTime(1_000);
    for (let tick = 0; tick < 50; tick += 1) await Promise.resolve();
    expect(polledAt).toHaveLength(1);
    jest.advanceTimersByTime(5_000);
    for (let tick = 0; tick < 50; tick += 1) await Promise.resolve();
    expect(polledAt).toHaveLength(1);
    jest.advanceTimersByTime(1_000);
    for (let tick = 0; tick < 50; tick += 1) await Promise.resolve();
    expect(polledAt).toHaveLength(2);
    expect(polledAt[1]! - polledAt[0]!).toBeGreaterThanOrEqual(6_000);
    expect((await pending).status).toBe("completed");
  } finally {
    jest.useRealTimers();
  }
});

test("token polls keep the interval and back off after a connection timeout", async () => {
  jest.useFakeTimers();
  try {
    const polledAt: number[] = [];
    const transport = deviceTransport({
      device: { expires_in: 60, interval: 1 },
      onToken: (call) => {
        polledAt.push(Date.now());
        if (call === 1) throw new Error("connection reset");
        return json({ id_token: token("spaced"), refresh_token: "synthetic-refresh" });
      },
    });
    const pending = startDeviceLogin({ fetch: transport.send });
    for (let tick = 0; tick < 50; tick += 1) await Promise.resolve();
    jest.advanceTimersByTime(1_000);
    for (let tick = 0; tick < 50; tick += 1) await Promise.resolve();
    expect(polledAt).toHaveLength(1);
    // A connection timeout adds five seconds, so 5 s is not yet a new poll.
    jest.advanceTimersByTime(5_000);
    for (let tick = 0; tick < 50; tick += 1) await Promise.resolve();
    expect(polledAt).toHaveLength(1);
    jest.advanceTimersByTime(1_000);
    for (let tick = 0; tick < 50; tick += 1) await Promise.resolve();
    expect(polledAt).toHaveLength(2);
    expect(polledAt[1]! - polledAt[0]!).toBeGreaterThanOrEqual(6_000);
    expect((await pending).status).toBe("completed");
  } finally {
    jest.useRealTimers();
  }
});

test("a hanging poll is bounded by the request timeout, not the grant window", async () => {
  process.env.MISTRAL_VIBE_HTTP_TIMEOUT_MS = "80";
  const controller = new AbortController();
  const aborted = Promise.withResolvers<number>();
  let requestStart = 0;
  const transport = deviceTransport({
    device: { expires_in: 60, interval: 0 },
    onToken: (_call, init) => {
      requestStart = Date.now();
      const hang = Promise.withResolvers<Response>();
      init?.signal?.addEventListener("abort", () => {
        aborted.resolve(Date.now());
        hang.reject(new Error("synthetic poll aborted"));
      });
      return hang.promise;
    },
  });
  const pending = startDeviceLogin({
    fetch: transport.send,
    signal: controller.signal,
    timeoutMs: 60_000,
  });
  const abortedAt = await aborted.promise;
  expect(requestStart).toBeGreaterThan(0);
  expect(abortedAt - requestStart).toBeLessThan(500);
  controller.abort();
  expect(await pending).toMatchObject({ status: "failed", detail: "sign-in cancelled" });
  expect(transport.counts().polls).toBe(1);
});

test("a caller timeout longer than the issuer lifetime cannot extend the grant", async () => {
  const transport = deviceTransport({
    device: { expires_in: 0.2, interval: 0 },
    onToken: () => json({ id_token: token("late"), refresh_token: "synthetic-refresh" }),
  });
  const started = Date.now();
  const result = await startDeviceLogin({ fetch: transport.send, timeoutMs: 60_000 });
  expect(result.status).toBe("timeout");
  expect(transport.counts().polls).toBe(0);
  expect(Date.now() - started).toBeLessThan(1_000);
});

for (const [label, body, outcome, detail] of [
  ["JSON null", null, "unavailable", "budget response was not an object"],
  ["a JSON array", [], "unavailable", "budget response was not an object"],
  ["a JSON string", "not-an-object", "unavailable", "budget response was not an object"],
  ["a null seat", { vibe_budget: null }, "unavailable", "vibe_budget was not an object"],
  ["an array seat", { vibe_budget: [] }, "unavailable", "vibe_budget was not an object"],
  ["a seat without usage", { vibe_budget: { initial_budget: 100 } }, "unavailable", "vibe_budget usage was unreadable"],
  ["a seat without allowance", { vibe_budget: { usage_percentage: 5 } }, "unavailable", "vibe_budget allowance was unreadable"],
  ["a non-numeric usage", { vibe_budget: { usage_percentage: "5", initial_budget: 100 } }, "unavailable", "vibe_budget usage was unreadable"],
  ["no seat block", {}, "unentitled", undefined],
  ["a zero allowance", { vibe_budget: { usage_percentage: 5, initial_budget: 0 } }, "unentitled", undefined],
  ["a complete seat", { vibe_budget: { usage_percentage: 4, initial_budget: 100 } }, "ok", undefined],
] as const) {
  test(`budget schema: ${label}`, async () => {
    const read = await requestQuota("synthetic-key", undefined, (async (input: string | URL | Request) =>
      String(input).endsWith("/billing/budget")
        ? json(body)
        : json({ plan_name: "EDU" })) as typeof fetch);
    expect(read.outcome).toBe(outcome);
    expect(read.detail).toBe(detail);
    if (outcome !== "ok") expect(read.quota).toBeUndefined();
  });
}

test("a stalled budget body is bounded by the same request deadline", async () => {
  process.env.MISTRAL_VIBE_HTTP_TIMEOUT_MS = "80";
  let calls = 0;
  const started = Date.now();
  const read = await requestQuota("synthetic-key", undefined, (async (input: string | URL | Request, init?: RequestInit) => {
    if (String(input).endsWith("/billing/budget")) {
      calls += 1;
      const body = new ReadableStream({
        start(controller) {
          init?.signal?.addEventListener("abort", () => controller.error(new Error("aborted body")));
        },
      });
      return new Response(body, { status: 200, headers: { "content-type": "application/json" } });
    }
    return json({ plan_name: "EDU" });
  }) as typeof fetch);
  expect(read).toMatchObject({ outcome: "unavailable", detail: "request timed out" });
  expect(calls).toBe(1);
  expect(Date.now() - started).toBeLessThan(1_000);
});

test("a stalled plan-name body is bounded without failing the meter", async () => {
  process.env.MISTRAL_VIBE_HTTP_TIMEOUT_MS = "80";
  const started = Date.now();
  const read = await requestQuota("synthetic-key", undefined, (async (input: string | URL | Request, init?: RequestInit) => {
    if (String(input).endsWith("/billing/budget")) {
      return json({ vibe_budget: { usage_percentage: 5, initial_budget: 100 } });
    }
    const body = new ReadableStream({
      start(controller) {
        init?.signal?.addEventListener("abort", () => controller.error(new Error("aborted body")));
      },
    });
    return new Response(body, { status: 200, headers: { "content-type": "application/json" } });
  }) as typeof fetch);
  expect(read.outcome).toBe("ok");
  expect(read.quota?.planName).toBeUndefined();
  expect(Date.now() - started).toBeLessThan(1_000);
});

test("refreshQuota stays undefined for a malformed budget", async () => {
  const quota = await refreshQuota("synthetic-key", undefined, (async (input: string | URL | Request) =>
    String(input).endsWith("/billing/budget")
      ? json(null)
      : json({ plan_name: "EDU" })) as typeof fetch);
  expect(quota).toBeUndefined();
});

test("raw fetch errors never reach the budget detail", async () => {
  let calls = 0;
  const read = await requestQuota("synthetic-key", undefined, (async (input: string | URL | Request) => {
    if (String(input).endsWith("/billing/budget")) {
      calls += 1;
      throw new Error("failed https://api.mistral.ai/v1?token=SECRET");
    }
    return json({ plan_name: "EDU" });
  }) as typeof fetch);
  expect(read).toEqual({ outcome: "unavailable", detail: "network error" });
  expect(calls).toBe(3);
});

function apiKeyTransport(budget: unknown): typeof fetch {
  return (async (input: string | URL | Request) => {
    const url = String(input);
    if (url.endsWith("/models")) return json({ data: [] });
    if (url.endsWith("/billing/budget")) return json(budget);
    if (url.endsWith("/billing/subscription")) return json({ plan_name: "EDU" });
    throw new Error(`unexpected synthetic request: ${url}`);
  }) as typeof fetch;
}

test("a malformed budget fails the API-key gate with the schema detail", async () => {
  const error = await loginPlan({
    onPrompt: async (prompt) => (prompt.riskAcknowledgement ? "yes" : "synthetic-key"),
  }, "api_key", apiKeyTransport(null)).catch((caught) => caught);
  expect(error.message).toBe(
    "Vibe plan key sign-in could not confirm the Vibe budget (budget response was not an object). The credential was not stored; retry /login mistral-vibe, and run /mistral-vibe doctor if it persists. This gate checks budget visibility, not key type or future routing.",
  );
  expect(readQuota("synthetic-key")).toBeUndefined();
});

test("a valid no-seat budget fails the API-key gate with the absent message", async () => {
  const error = await loginPlan({
    onPrompt: async (prompt) => (prompt.riskAcknowledgement ? "yes" : "synthetic-key"),
  }, "api_key", apiKeyTransport({})).catch((caught) => caught);
  expect(error.message).toBe(
    "This key has no confirmed Vibe budget. Refusing to store it because it may bill API credits instead of the Vibe seat. This gate checks budget visibility, not key type or future routing.",
  );
  expect(readQuota("synthetic-key")).toBeUndefined();
});

test("budget reads distinguish an unreadable service from an absent entitlement", async () => {
  let budgetCalls = 0;
  const unreadable = await requestQuota("synthetic-key", undefined, (async (input: string | URL | Request) => {
    if (String(input).endsWith("/billing/budget")) {
      budgetCalls += 1;
      return new Response("down", { status: 503, headers: { "retry-after": "0" } });
    }
    return new Response("down", { status: 503 });
  }) as typeof fetch);
  expect(unreadable).toMatchObject({ outcome: "unavailable", detail: "HTTP 503" });
  expect(budgetCalls).toBe(3);

  const absent = await requestQuota("synthetic-key", undefined, (async () => json({
    api_budget: { usage_percentage: 100, initial_budget: 15 },
  })) as typeof fetch);
  expect(absent.outcome).toBe("unentitled");
});

test("a device sign-in with an unreadable budget names the cause and stores nothing", async () => {
  const transport = deviceTransport({
    device: { expires_in: 60, interval: 0 },
    onToken: () => json({ id_token: token("unconfirmed"), refresh_token: "synthetic-refresh" }),
    onBudget: () => new Response("down", { status: 503, headers: { "retry-after": "0" } }),
  });
  await expect(loginPlan({
    onPrompt: async () => "yes",
    onDeviceCode: () => {},
    onAuth: () => {},
  }, "device_code", transport.send)).rejects.toThrow("could not confirm the Vibe budget");
  expect(transport.counts().budgetCalls).toBe(3);
  expect(tenantForAccess(token("unconfirmed"))).toBeUndefined();
});

test("a 429 budget read honors Retry-After and then succeeds", async () => {
  let calls = 0;
  const read = await requestQuota("synthetic-key", undefined, (async (input: string | URL | Request) => {
    if (String(input).endsWith("/billing/budget")) {
      calls += 1;
      if (calls === 1) return new Response("slow down", { status: 429, headers: { "retry-after": "0" } });
    }
    return json({ vibe_budget: { usage_percentage: 9, initial_budget: 100 } });
  }) as typeof fetch);
  expect(read.outcome).toBe("ok");
  expect(read.quota?.usedPercent).toBe(9);
  expect(calls).toBe(2);
});

test("an ambiguous refresh reply names the spent-token risk without replaying", async () => {
  let tokenCalls = 0;
  const send = (async (input: string | URL | Request) => {
    const url = String(input);
    if (url.endsWith("/billing/budget")) return json({ vibe_budget: { usage_percentage: 5, initial_budget: 100 } });
    if (url.endsWith("/billing/subscription")) return json({ plan_name: "EDU" });
    if (url.endsWith("/.well-known/openid-configuration")) {
      return json({
        device_authorization_endpoint: "https://synthetic-issuer.test/device",
        token_endpoint: "https://synthetic-issuer.test/token",
      });
    }
    if (url.endsWith("/token")) {
      tokenCalls += 1;
      return new Response("{", { status: 200 });
    }
    throw new Error(`unexpected synthetic request: ${url}`);
  }) as typeof fetch;
  const before: PlanCredentials = {
    access: "old-access",
    refresh: "synthetic-refresh",
    expires: 1,
    tenant,
  };
  const error = await refreshPlan(before, undefined, send).catch((caught) => caught);
  expect(error).toBeInstanceOf(Error);
  expect(error.message).toContain("could not be read");
  expect(error.message).toContain("may already have been spent");
  expect(error.message).toContain("/login mistral-vibe");
  expect(tokenCalls).toBe(1);
});

test("native status gives credential and report one composed display deadline", async () => {
  // Static import would load the host-only transport before mock.module applies.
  const plugin = (await import("../extensions/index.js")).default;
  let command: ((args: string, ctx: unknown) => Promise<string>) | undefined;
  let status: string | undefined = "old account meter";
  let reportReads = 0;
  plugin({
    registerProvider: () => {},
    registerCommand: (_name: string, definition: { handler: typeof command }) => { command = definition.handler; },
    on: () => {},
  } as never);
  const ctx = {
    hasUI: true,
    ui: { setStatus: (_key: string, value: string | undefined) => { status = value; }, notify: () => {} },
    modelRegistry: {
      getApiKeyForProvider: async () => {
        const gate = Promise.withResolvers<void>();
        setTimeout(gate.resolve, 1_600);
        await gate.promise;
        return "selected-key";
      },
      authStorage: { usage: { reports: async () => {
        reportReads += 1;
        const gate = Promise.withResolvers<void>();
        setTimeout(gate.resolve, 1_600);
        await gate.promise;
        return [{ metadata: {
          credentialKey: usageCredentialKey("selected-key"),
          vibeQuota: { usedPercent: 99, budget: 150, currency: "USD", resetAt: "", fetchedAt: Date.now() },
        } }];
      } } },
    },
  };
  jest.useFakeTimers();
  try {
    void command!("quota", ctx);
    jest.advanceTimersByTime(1_600);
    for (let tick = 0; tick < 8; tick += 1) await Promise.resolve();
    expect(reportReads).toBe(1);
    // The second step gets only the 400 ms left in the one 2 s display budget.
    jest.advanceTimersByTime(400);
    for (let tick = 0; tick < 8; tick += 1) await Promise.resolve();
    expect(status).toBeUndefined();
  } finally {
    jest.useRealTimers();
  }
});

test("a meter read with a passed reset date says the reading is stale", async () => {
  // Static import would load the host-only transport before mock.module applies.
  const plugin = (await import("../extensions/index.js")).default;
  let command: ((args: string, ctx: unknown) => Promise<string>) | undefined;
  plugin({
    registerProvider: () => {},
    registerCommand: (_name: string, definition: { handler: typeof command }) => { command = definition.handler; },
    on: () => {},
  } as never);
  const report = {
    provider: PLAN_PROVIDER_ID,
    limits: [],
    fetchedAt: Date.now(),
    metadata: {
      credentialKey: usageCredentialKey("selected-key"),
      vibeQuota: {
        usedPercent: 40,
        budget: 100,
        currency: "USD",
        resetAt: "2000-01-01T00:00:00Z",
        fetchedAt: Date.now(),
      },
    },
  };
  const ctx = {
    hasUI: true,
    ui: { setStatus: () => {}, notify: () => {} },
    modelRegistry: {
      getApiKeyForProvider: async () => "selected-key",
      authStorage: { usage: { reports: async () => [report] } },
    },
  };
  expect(await command!("quota", ctx)).toContain("reset date has passed");
});
