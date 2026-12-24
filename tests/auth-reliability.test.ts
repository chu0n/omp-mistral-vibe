import { afterEach, beforeEach, expect, jest, mock, test } from "bun:test";
import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startDeviceLogin } from "../extensions/lib/device-auth.js";
import { DEFAULT_BINDING } from "../extensions/lib/oidc.mjs";
import { createSigner } from "./fixtures/oidc.mjs";
import {
  loginPlan,
  PLAN_PROVIDER_ID,
  readQuota,
  refreshPlan,
  requestQuota,
  tenantForAccess,
  type PlanCredentials,
} from "../extensions/lib/plan.js";
import { usageCredentialKey } from "../extensions/lib/usage.js";

mock.module("@oh-my-pi/pi-ai/providers/register-builtins", () => ({
  streamOpenAICompletions: () => { throw new Error("No inference allowed in offline tests"); },
}));
mock.module("@oh-my-pi/pi-ai", () => ({
  createAssistantMessageEventStream: () => { throw new Error("No inference allowed in offline tests"); },
}));

const envKeys = ["HOME", "USERPROFILE", "PI_CODING_AGENT_DIR", "PI_PROFILE", "OMP_PROFILE",
  "MISTRAL_VIBE_TENANT", "MISTRAL_VIBE_QUOTA", "MISTRAL_VIBE_BASE", "MISTRAL_VIBE_HTTP_TIMEOUT_MS",
  "VIBE_CLI_OIDC_ISSUER", "VIBE_CLI_OIDC_AUDIENCE"];
interface TestSigner {
  issuer: string;
  clientId: string;
  jwks: unknown;
  sign(claims: Record<string, unknown>, header?: Record<string, unknown>): string;
}
let root: string;
let saved: Array<string | undefined>;
let signer: TestSigner;

beforeEach(() => {
  saved = envKeys.map((key) => process.env[key]);
  root = mkdtempSync(join(tmpdir(), "vibe-reliability-"));
  for (const key of envKeys) delete process.env[key];
  process.env.HOME = root;
  process.env.USERPROFILE = root;
  process.env.PI_CODING_AGENT_DIR = join(root, "profile");
  process.env.MISTRAL_VIBE_BASE = "https://synthetic-api.test/v1";
  process.env.VIBE_CLI_OIDC_AUDIENCE = "https://synthetic-api.test";
  process.env.VIBE_CLI_OIDC_ISSUER = `https://issuer-${root.split(/[\\/]/).pop()?.toLowerCase()}.test`;
  signer = createSigner(process.env.VIBE_CLI_OIDC_ISSUER, DEFAULT_BINDING.clientId);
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
const token = (subject: string) => {
  const issuedAt = Math.floor(Date.now() / 1_000);
  return signer.sign({
    iss: signer.issuer,
    aud: signer.clientId,
    sub: subject,
    iat: issuedAt,
    exp: issuedAt + 3_600,
  });
};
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
        issuer: signer.issuer,
        authorization_endpoint: `${signer.issuer}/authorize`,
        device_authorization_endpoint: `${signer.issuer}/device`,
        token_endpoint: `${signer.issuer}/token`,
        jwks_uri: `${signer.issuer}/jwks`,
        id_token_signing_alg_values_supported: ["RS256"],
        code_challenge_methods_supported: ["S256"],
        token_endpoint_auth_methods_supported: ["none"],
      });
    }
    if (url.endsWith("/jwks")) return json(signer.jwks);
    if (url.endsWith("/device")) {
      return json({
        device_code: "synthetic-device",
        user_code: "TEST",
        verification_uri: `${signer.issuer}/approve`,
        ...overrides.device,
      });
    }
    if (url.endsWith("/token")) {
      polls += 1;
      return overrides.onToken(polls, init);
    }
    if (url.endsWith("/models")) return json({ data: [] });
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

test("an omitted or unreadable device expiry uses the 600-second client window", async () => {
  for (const expires_in of [undefined, "unknown"]) {
    const transport = deviceTransport({
      device: { interval: 0, expires_in },
      onToken: () => json({ id_token: token("rfc"), refresh_token: "synthetic-refresh" }),
    });
    const prompts: Array<{ expiresInSeconds: number; intervalSeconds: number }> = [];
    const result = await startDeviceLogin({
      fetch: transport.send,
      onDeviceCode: ({ expiresInSeconds, intervalSeconds }) => prompts.push({ expiresInSeconds, intervalSeconds }),
    });
    expect(result.status).toBe("completed");
    expect(prompts).toEqual([{ expiresInSeconds: 600, intervalSeconds: 0 }]);
    expect(transport.counts().polls).toBe(1);
  }
});

test("device polling survives repeated 5xx responses and pending approval without speeding up", async () => {
  // Exercise real pacing: Bun's fake clock does not drive the platform delay.
  const polledAt: number[] = [];
  const transport = deviceTransport({
    device: { expires_in: 60, interval: 1 },
    onToken: (call) => {
      polledAt.push(Date.now());
      if (call < 3) return new Response("<html>bad gateway</html>", { status: 520 });
      if (call === 3) return json({ error: "authorization_pending" });
      return json({ id_token: token("resilient"), refresh_token: "synthetic-refresh" });
    },
  });
  const result = await startDeviceLogin({ fetch: transport.send, timeoutMs: 10_000 });
  expect(result.status).toBe("completed");
  expect(result.subject).toBe("resilient");
  expect(transport.counts().polls).toBe(4);
  for (let index = 1; index < polledAt.length; index += 1) {
    expect(polledAt[index]! - polledAt[index - 1]!).toBeGreaterThanOrEqual(950);
  }
}, 12_000);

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

test("an unreadable successful device poll requires fresh approval without replay", async () => {
  const transport = deviceTransport({
    device: { expires_in: 60, interval: 1 },
    onToken: () => new Response("truncated{", { status: 200 }),
  });
  expect(await startDeviceLogin({ fetch: transport.send })).toEqual({
    status: "failed", detail: "device token response was unreadable; start a new sign-in",
  });
  expect(transport.counts().polls).toBe(1);
});

test("an explicitly expired device code is never shown or polled", async () => {
  for (const expires_in of [0, -1, null]) {
    const transport = deviceTransport({
      device: { expires_in, interval: 1 },
      onToken: () => json({}),
    });
    let shown = false;
    const result = await startDeviceLogin({ fetch: transport.send, onDeviceCode: () => { shown = true; } });
    expect(result.status).toBe("timeout");
    expect(shown).toBe(false);
    expect(transport.counts().polls).toBe(0);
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
  ["explicit exclusion overrides a legacy amount", { vibe_budget: { usage_percentage: 5, included: false, initial_budget: 100 } }, "unentitled", undefined],
  ["explicit exclusion needs no usage percentage", { vibe_budget: { included: false } }, "unentitled", undefined],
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

for (const budget of [null, {}]) {
  test(`API-key login stores the key when the budget is ${budget === null ? "unreadable" : "absent"}`, async () => {
    const warnings: string[] = [];
    const credentials = await loginPlan({
      onPrompt: async (prompt) => (prompt.riskAcknowledgement ? "yes" : "synthetic-key"),
      onProgress: (message) => warnings.push(message),
    }, "api_key", apiKeyTransport(budget));
    expect(credentials).toMatchObject({ mode: "api_key", access: "synthetic-key" });
    expect(warnings.some((line) => line.includes("seat meter is unknown"))).toBe(true);
    expect(readQuota("synthetic-key")).toBeUndefined();
  });
}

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

test("a device sign-in with an unreadable budget stores the grant and warns", async () => {
  const access = token("unconfirmed");
  const warnings: string[] = [];
  const transport = deviceTransport({
    device: { expires_in: 60, interval: 0 },
    onToken: () => json({ id_token: access, refresh_token: "synthetic-refresh" }),
    onBudget: () => new Response("down", { status: 503, headers: { "retry-after": "0" } }),
  });
  const credentials = await loginPlan({
    onPrompt: async () => "yes",
    onProgress: (message) => warnings.push(message),
    onDeviceCode: () => { },
    onAuth: () => { },
  }, "device_code", transport.send);
  expect(credentials).toMatchObject({ access, subject: "unconfirmed" });
  expect(transport.counts().budgetCalls).toBe(3);
  expect(tenantForAccess(access)).toEqual(tenant);
  expect(warnings.some((line) => line.includes("seat meter is unknown"))).toBe(true);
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
        issuer: signer.issuer,
        authorization_endpoint: `${signer.issuer}/authorize`,
        device_authorization_endpoint: `${signer.issuer}/device`,
        token_endpoint: `${signer.issuer}/token`,
        jwks_uri: `${signer.issuer}/jwks`,
        id_token_signing_alg_values_supported: ["RS256"],
        code_challenge_methods_supported: ["S256"],
        token_endpoint_auth_methods_supported: ["none"],
      });
    }
    if (url.endsWith("/jwks")) return json(signer.jwks);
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
    issuer: signer.issuer,
    clientId: signer.clientId,
    audience: "https://synthetic-api.test",
    subject: "old-subject",
  };
  const error = await refreshPlan(before, undefined, send).catch((caught) => caught);
  expect(error).toBeInstanceOf(Error);
  expect(error.message).toContain("missing a usable id_token");
  expect(error.message).toContain("may already have been spent");
  expect(error.message).not.toContain("invalid_grant");
  expect(tokenCalls).toBe(1);
  expect(readdirSync(root)).toEqual([]);

  const retried = await refreshPlan(before, undefined, send).catch((caught) => caught);
  expect(retried).toBe(error);
  expect(tokenCalls).toBe(1);
});

test("native status gives credential and report one composed display deadline", async () => {
  // Static import would load the host-only transport before mock.module applies.
  const plugin = (await import("../extensions/index.js")).default;
  let command: ((args: string, ctx: unknown) => Promise<string>) | undefined;
  let status: string | undefined = "old account meter";
  let reportReads = 0;
  plugin({
    registerProvider: () => { },
    registerCommand: (_name: string, definition: { handler: typeof command }) => { command = definition.handler; },
    registerFlag: () => { },
    getFlag: () => undefined,
    on: () => { },
  } as never);
  const ctx = {
    hasUI: true,
    ui: { setStatus: (_key: string, value: string | undefined) => { status = value; }, notify: () => { } },
    modelRegistry: {
      getApiKeyForProvider: async () => {
        const gate = Promise.withResolvers<void>();
        setTimeout(gate.resolve, 1_600);
        await gate.promise;
        return "selected-key";
      },
      authStorage: {
        usage: {
          reports: async () => {
            reportReads += 1;
            const gate = Promise.withResolvers<void>();
            setTimeout(gate.resolve, 1_600);
            await gate.promise;
            return [{
              metadata: {
                credentialKey: usageCredentialKey("selected-key"),
                vibeQuota: { usedPercent: 99, budget: 150, currency: "USD", resetAt: "", fetchedAt: Date.now() },
              }
            }];
          }
        }
      },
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
    registerProvider: () => { },
    registerCommand: (_name: string, definition: { handler: typeof command }) => { command = definition.handler; },
    registerFlag: () => { },
    getFlag: () => undefined,
    on: () => { },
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
    ui: { setStatus: () => { }, notify: () => { } },
    modelRegistry: {
      getApiKeyForProvider: async () => "selected-key",
      authStorage: { usage: { reports: async () => [report] } },
    },
  };
  expect(await command!("quota", ctx)).toContain("reset date has passed");
  const quota = report.metadata.vibeQuota as typeof report.metadata.vibeQuota & { weekly?: unknown };
  quota.resetAt = "2099-01-01T00:00:00Z";
  quota.weekly = { usedPercent: 81, resetsAt: 0 };
  expect(await command!("quota", ctx)).toContain("Weekly: 81.00% used · reset date has passed");
  quota.weekly = { usedPercent: 81, resetsAt: 1e20 };
  expect(await command!("quota", ctx)).toContain("Weekly: 81.00% used.");
  quota.weekly = { usedPercent: "invalid" };
  const text = await command!("quota", ctx);
  expect(text).toContain("40.00%");
  expect(text).not.toContain("Weekly:");
});
