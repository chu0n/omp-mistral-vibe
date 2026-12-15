
import { afterEach, beforeEach, expect, test, mock } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  archOf,
  BOOTSTRAP_MODEL_ID,
  createPlanProvider,
  liveModelsEnabled,
  PLAN_PROVIDER_ID,
  projectPlanModels,
  resetRosterWarmAttempts,
  terminalOf,
  vibeMetadata,
  warmPlanRosters,
} from "../extensions/lib/provider.js";
import {
  REVIEWED_CATALOG,
  REVIEWED_MODEL_COUNT,
  catalogueBookkeepingSize,
  catalogueFromLive,
  catalogueStatus,
  fetchLiveCatalogue,
  parseCataloguePayload,
  readScopedRoster,
  resetCatalogueState,
  reviewedCatalogue,
  effortForLadder,
  thinkingFor,
} from "../extensions/lib/catalog.js";
import { browserSignIn, resolveConsoleOrigin } from "../extensions/lib/browser-signin.js";
import { shapeRequestBody } from "../extensions/lib/request.js";
import { startDeviceLogin, timingSeconds } from "../extensions/lib/device-auth.js";
import { discover, resetOidcCaches } from "../extensions/lib/oidc.mjs";
import { createSigner } from "./fixtures/oidc.mjs";
import { logoText } from "../extensions/lib/branding.js";
import { boundedSignal, MAX_CONTROL_PLANE_JSON_BYTES, readBoundedJson } from "../extensions/lib/http.js";
import {
  LOGIN_TEXT,
  loginPlan,
  planBaseUrl,
  rememberCredentialTenant,
  planHeaders,
  pruneCacheSiblings,
  resetRefreshBackoff,
  readQuota,
  refreshPlan,
  refreshQuota,
  type PlanCredentials,
} from "../extensions/lib/plan.js";
import { CATALOG as PROXY_CATALOG, effectiveMaxOutput } from "../proxy/catalog.mjs";
import { usageCredentialKey } from "../extensions/lib/usage.js";

mock.module("@oh-my-pi/pi-ai/providers/register-builtins", () => ({
  streamOpenAICompletions: () => { throw new Error("Unit tests must not invoke inference"); },
}));
mock.module("@oh-my-pi/pi-ai", () => ({
  createAssistantMessageEventStream: () => { throw new Error("Unit tests must not invoke inference"); },
}));


/** A minted Vibe key is stored as an OAuth slot with no refresh token. */
const apiKeyCredential = (access: string) => ({
  access,
  refresh: "",
  expires: Number.MAX_SAFE_INTEGER,
  mode: "api_key" as const,
});
function expectApiKey(value: unknown, access: string): void {
  expect(value).toEqual(apiKeyCredential(access));
}

/** Supply the host's cached report surface, never a real credential or meter. */
async function loadPlugin() {
  // The host-only transport module must be mocked before loading the extension.
  const extension = (await import("../extensions/index.js")).default;
  type Handler = (event: unknown, ctx: Record<string, unknown>) => unknown;
  type Command = { handler: (args: string, ctx: Record<string, unknown>) => unknown };
  type TestHost = {
    on: (event: string, handler: Handler) => void;
    registerCommand: (name: string, definition: Command) => void;
  };
  const registry = {
    getApiKeyForProvider: async () => "fixture-key",
    authStorage: {
      usage: {
        reports: async () => {
          try {
            const quota = JSON.parse(readFileSync(process.env.MISTRAL_VIBE_QUOTA!, "utf8"));
            return [{
              provider: PLAN_PROVIDER_ID, fetchedAt: quota.fetchedAt, limits: [], metadata: {
                credentialKey: usageCredentialKey("fixture-key"), vibeQuota: quota,
              }
            }];
          } catch { return []; }
        }
      }
    },
  };
  return (pi: unknown) => {
    const host = pi as TestHost;
    return extension({
      registerFlag: () => { },
      getFlag: () => undefined,
      ...host,
      on: (event: string, handler: Handler) => host.on(event, (data, ctx) =>
        handler(data, { modelRegistry: registry, ...ctx })),
      registerCommand: (name: string, definition: Command) => host.registerCommand(name, {
        ...definition,
        handler: (args, ctx) => definition.handler(args, { modelRegistry: registry, ...ctx }),
      }),
    } as never);
  };
}

const realFetch = globalThis.fetch;
/** Allocation yields before the request; let the fetch stub be reached. */
async function untilFetches(pending: unknown[], count: number): Promise<void> {
  const deadline = Date.now() + 2000;
  while (pending.length < count) {
    if (Date.now() > deadline) throw new Error("the fetch stub was not reached");
    await new Promise((resolve) => setTimeout(resolve, 1));
  }
}

const realEnv = { ...process.env };
let cacheDir: string;

beforeEach(() => {
  cacheDir = mkdtempSync(join(tmpdir(), "mistral-vibe-"));
  process.env.PI_CODING_AGENT_DIR = join(cacheDir, "agent");
  process.env.MISTRAL_VIBE_TENANT = join(cacheDir, "tenant.json");
  process.env.MISTRAL_VIBE_QUOTA = join(cacheDir, "quota.json");
  process.env.MISTRAL_VIBE_UI = join(cacheDir, "ui.json");
  process.env.MISTRAL_VIBE_CATALOG = join(cacheDir, "catalog.json");
  resetCatalogueState();
  resetOidcCaches();
  resetRefreshBackoff();
  resetRosterWarmAttempts();
});

afterEach(() => {
  globalThis.fetch = realFetch;
  rmSync(cacheDir, { recursive: true, force: true });
  for (const key of Object.keys(process.env)) {
    if (!(key in realEnv)) delete process.env[key];
  }
  Object.assign(process.env, realEnv);
});

test("warming a session's rows is bounded and never repeats a scope", async () => {
  process.env.MISTRAL_VIBE_BASE = "http://127.0.0.1:8899/v1";
  let calls = 0;
  globalThis.fetch = (async () => {
    calls += 1;
    return new Response("{}", { status: 503 });
  }) as unknown as typeof fetch;
  const row = (workspaceId: string) => ({
    access: `synthetic-${workspaceId}`,
    refresh: "synthetic-grant",
    expires: Date.now() + 3_600_000,
    issuer: "https://issuer.test",
    clientId: "client",
    audience: "https://api.mistral.ai",
    subject: "subject",
    tenant: { organizationId: "org", workspaceId },
  });
  const rows = [row("a"), row("b"), row("c"), row("d")];
  // One session warms at most its cap, so a large store must not burst.
  expect(await warmPlanRosters(rows, 2)).toBe(true);
  expect(calls).toBe(2);
  // A later session picks up the scopes it has not tried yet.
  expect(await warmPlanRosters(rows, 6)).toBe(true);
  expect(calls).toBe(4);
  // A scope is tried once per process: a failed fetch is not retried per request.
  expect(await warmPlanRosters(rows, 6)).toBe(false);
  expect(await warmPlanRosters([rows[0]!], 1)).toBe(false);
  expect(calls).toBe(4);
});

/** Force the live-models switch for one call, restoring the shell's value even on failure. */
async function withLiveModels<T>(
  value: string | undefined,
  body: () => T | Promise<T>,
): Promise<T> {
  const previous = process.env.MISTRAL_VIBE_LIVE_MODELS;
  if (value === undefined) delete process.env.MISTRAL_VIBE_LIVE_MODELS;
  else process.env.MISTRAL_VIBE_LIVE_MODELS = value;
  try {
    return await body();
  } finally {
    if (previous === undefined) delete process.env.MISTRAL_VIBE_LIVE_MODELS;
    else process.env.MISTRAL_VIBE_LIVE_MODELS = previous;
  }
}

const unitSigner = createSigner("https://auth.mistral.ai", "829da7e7-628f-4795-829a-8cca609c76d4");
const discoveryJson = (issuer = unitSigner.issuer) => ({
  issuer,
  authorization_endpoint: `${issuer}/authorize`,
  device_authorization_endpoint: `${issuer}/device`,
  token_endpoint: `${issuer}/token`,
  jwks_uri: `${issuer}/jwks`,
  id_token_signing_alg_values_supported: ["RS256"],
  code_challenge_methods_supported: ["S256"],
  token_endpoint_auth_methods_supported: ["none"],
});

/** A signed token the validator can verify with the fake issuer's JWKS. */
function idToken(subject: string, expiresAt: number, extra: Record<string, unknown> = {}): string {
  return unitSigner.sign({
    iss: unitSigner.issuer,
    aud: unitSigner.clientId,
    sub: subject,
    iat: Math.floor(Date.now() / 1_000),
    exp: expiresAt,
    ...extra,
  });
}

function oidcCredentials(overrides: Partial<PlanCredentials> = {}): PlanCredentials {
  return {
    access: "old",
    refresh: "refresh-1",
    expires: 1,
    tenant: { organizationId: "org-1", workspaceId: "ws-1" },
    issuer: unitSigner.issuer,
    clientId: unitSigner.clientId,
    audience: "https://api.mistral.ai",
    subject: "sub-1",
    ...overrides,
  };
}

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

/** Device grant, then workspaces, then the seat budget; echoes every request. */
function scriptFetch(options: {
  tokens: () => unknown;
  workspaces?: () => unknown;
  onRequest?: (url: string, body?: URLSearchParams) => void;
}) {
  return async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const url = String(input);
    const body =
      typeof init?.body === "string" ? new URLSearchParams(init.body) : undefined;
    options.onRequest?.(url, body);
    if (url.endsWith("/.well-known/openid-configuration")) {
      return json(discoveryJson());
    }
    if (url.endsWith("/jwks")) return json(unitSigner.jwks);
    if (url === "https://auth.mistral.ai/device") {
      return json({
        device_code: "device-1",
        user_code: "ABCD-1234",
        verification_uri: "https://auth.mistral.ai/device/verify",
        verification_uri_complete: "https://auth.mistral.ai/device/verify?user_code=ABCD-1234",
        expires_in: 60,
        interval: 0,
      });
    }
    if (url === "https://auth.mistral.ai/token") return json(options.tokens());
    if (url.endsWith("/models")) return json({ object: "list", data: [] });
    if (url.includes("/users/me/workspaces")) {
      return json({
        workspaces: options.workspaces?.() ?? [
          { id: "ws-1", organization_id: "org-1", name: "Spaceship" },
        ],
      });
    }
    if (url.includes("/billing/budget")) {
      return json({
        vibe_budget: {
          usage_percentage: 12.5,
          initial_budget: 150,
          currency: "USD",
          reset_at: "2027-01-01T00:00:00Z",
          payg_enabled: false,
        },
      });
    }
    if (url.includes("/billing/subscription")) {
      return json({ plan_name: "EDU", payg_enabled: false });
    }
    throw new Error(`unexpected request: ${url}`);
  };
}

test("the browser sign-in exchanges PKCE for the console's minted key", async () => {
  const seen: Array<{ url: string; body?: Record<string, unknown> }> = [];
  let startChallenge = "";
  const expiresAt = new Date(Date.now() + 60_000).toISOString();
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    const body = typeof init?.body === "string" ? JSON.parse(init.body) as Record<string, unknown> : undefined;
    seen.push({ url, body });
    if (url === "https://console.mistral.ai/api/vibe/sign-in") {
      startChallenge = String(body?.code_challenge);
      return json({
        process_id: "proc-1",
        sign_in_url: "https://console.mistral.ai/codestral/cli/authenticate?process_id=proc-1",
        poll_url: "https://console.mistral.ai/api/vibe/sign-in/proc-1",
        expires_at: expiresAt,
      });
    }
    if (url === "https://console.mistral.ai/api/vibe/sign-in/proc-1") {
      return json({ status: "completed", exchange_token: "xt-1" });
    }
    if (url === "https://console.mistral.ai/api/vibe/sign-in/proc-1/exchange") {
      return json({ api_key: "minted-vibe-key" });
    }
    throw new Error(`unexpected request: ${url}`);
  }) as unknown as typeof fetch;

  const auth: Array<{ url: string; instructions?: string }> = [];
  const key = await browserSignIn({ onAuth: (info) => auth.push(info) });

  expect(key).toBe("minted-vibe-key");
  expect(auth[0].url).toBe("https://console.mistral.ai/codestral/cli/authenticate?process_id=proc-1");
  const exchange = seen.find((entry) => entry.url.endsWith("/exchange"))!;
  const verifier = String(exchange.body?.code_verifier);
  expect(createHash("sha256").update(verifier).digest("base64url")).toBe(startChallenge);
  expect(exchange.body?.exchange_token).toBe("xt-1");
});

test("browser sign-in follows a configured console origin", async () => {
  const seen: string[] = [];
  globalThis.fetch = (async (input: string | URL | Request) => {
    const url = String(input);
    seen.push(url);
    if (url === "https://console.example.com/api/vibe/sign-in") {
      return json({
        process_id: "proc-1",
        sign_in_url: "https://console.example.com/codestral/cli/authenticate?process_id=proc-1",
        poll_url: "https://console.example.com/api/vibe/sign-in/proc-1",
        expires_at: new Date(Date.now() + 60_000).toISOString(),
      });
    }
    if (url === "https://console.example.com/api/vibe/sign-in/proc-1") {
      return json({ status: "completed", exchange_token: "xt-1" });
    }
    if (url === "https://console.example.com/api/vibe/sign-in/proc-1/exchange") {
      return json({ api_key: "custom-console-key" });
    }
    throw new Error(`unexpected request: ${url}`);
  }) as unknown as typeof fetch;

  await expect(browserSignIn({ onAuth: () => { }, consoleOrigin: "https://console.example.com/" }))
    .resolves.toBe("custom-console-key");
  expect(seen[0]).toBe("https://console.example.com/api/vibe/sign-in");
  expect(resolveConsoleOrigin(undefined)).toBe("https://console.mistral.ai");
  expect(() => resolveConsoleOrigin("https://console.example.com/base")).toThrow("without a path");
});

test("browser sign-in rejects a poll URL that only shares the /api prefix", async () => {
  globalThis.fetch = (async (input: string | URL | Request) => {
    if (String(input) === "https://console.mistral.ai/api/vibe/sign-in") {
      return json({
        process_id: "proc-1",
        sign_in_url: "https://console.mistral.ai/codestral/cli/authenticate?process_id=proc-1",
        poll_url: "https://console.mistral.ai/api-evil/proc-1",
        expires_at: new Date(Date.now() + 60_000).toISOString(),
      });
    }
    throw new Error("the malicious poll URL must never be requested");
  }) as unknown as typeof fetch;

  let opened = false;
  await expect(browserSignIn({ onAuth: () => { opened = true; } })).rejects.toThrow(
    "unexpected poll URL",
  );
  expect(opened).toBe(false);
});

test("browser sign-in rides out transient polls, honors Retry-After, and explains a denied workspace", async () => {
  const waits: number[] = [];
  const now = Date.now();
  const start = () => json({
    process_id: "proc-1",
    sign_in_url: "https://console.mistral.ai/codestral/cli/authenticate?process_id=proc-1",
    poll_url: "https://console.mistral.ai/api/vibe/sign-in/proc-1",
    expires_at: new Date(now + 60_000).toISOString(),
  });
  let polls: Array<Response | Error> = [
    new TypeError("fetch failed"),
    json({}, 502),
    json({}, 429),
    json({ status: "completed", exchange_token: "xt-1" }),
  ];
  globalThis.fetch = (async (input: string | URL | Request) => {
    const url = String(input);
    if (url.endsWith("/vibe/sign-in")) return start();
    if (url.endsWith("/proc-1")) {
      const next = polls.shift()!;
      if (next instanceof Error) throw next;
      return next;
    }
    if (url.endsWith("/exchange")) return json({ api_key: "key-1" });
    throw new Error(`unexpected request: ${url}`);
  }) as unknown as typeof fetch;

  await expect(browserSignIn({
    onAuth: () => { },
    now: () => now,
    sleep: async (milliseconds) => { waits.push(milliseconds); },
  })).resolves.toBe("key-1");
  expect(waits).toEqual([3_000, 3_000, 3_000]);

  polls = [json({ status: "completed", exchange_token: "xt-2" })];
  globalThis.fetch = (async (input: string | URL | Request) => {
    const url = String(input);
    if (url.endsWith("/vibe/sign-in")) return start();
    if (url.endsWith("/proc-1")) return polls.shift()!;
    if (url.endsWith("/exchange")) return json({ error_code: 9004 }, 403);
    throw new Error(`unexpected request: ${url}`);
  }) as unknown as typeof fetch;
  await expect(browserSignIn({
    onAuth: () => { },
    now: () => now,
    sleep: async () => { },
  })).rejects.toThrow("workspace can't be used for Mistral Vibe");
});

test("browser sign-in does not print a vendor-provided failure body", async () => {
  const marker = "synthetic-private-response";
  for (const error of [{ status: "error", message: marker }, { status: marker }]) {
    const send = (async (input: string | URL | Request) =>
      String(input).endsWith("/proc-1") ? json(error) : json({
        process_id: "proc-1",
        sign_in_url: "https://console.mistral.ai/approve",
        poll_url: "https://console.mistral.ai/api/proc-1",
        expires_at: new Date(Date.now() + 60_000).toISOString(),
      })) as unknown as typeof fetch;
    const failure = await browserSignIn({
      fetch: send, onAuth: () => { }, sleep: async () => { },
    }).catch((error) => error);
    expect(failure.message).toMatch(/^Mistral sign-in/);
    expect(failure.message).not.toContain(marker);
  }
});

test("browser sign-in parses Retry-After seconds and dates, ignoring absent or invalid headers", async () => {
  const now = Date.now();
  const cases: Array<{ headers: Record<string, string>; wait: number }> = [
    { headers: { "retry-after": "20" }, wait: 20_000 },
    { headers: { "retry-after": new Date(now + 3_600_000).toUTCString() }, wait: 30_000 },
    { headers: { "retry-after-ms": "5000", "retry-after": "20" }, wait: 5_000 },
    { headers: { "retry-after-ms": "", "retry-after": "20" }, wait: 20_000 },
    { headers: { "retry-after": "0" }, wait: 3_000 },
    { headers: {}, wait: 3_000 },
    { headers: { "retry-after": "later" }, wait: 3_000 },
  ];
  for (const { headers, wait } of cases) {
    let polls = 0;
    const waits: number[] = [];
    globalThis.fetch = (async (input: string | URL | Request) => {
      const url = String(input);
      if (url.endsWith("/vibe/sign-in")) {
        return json({
          process_id: "proc-1",
          sign_in_url: "https://console.mistral.ai/codestral/cli/authenticate?process_id=proc-1",
          poll_url: "https://console.mistral.ai/api/vibe/sign-in/proc-1",
          expires_at: new Date(now + 60_000).toISOString(),
        });
      }
      if (url.endsWith("/proc-1")) {
        polls += 1;
        return polls === 1
          ? new Response("{}", { status: 429, headers })
          : json({ status: "completed", exchange_token: "xt-1" });
      }
      if (url.endsWith("/exchange")) return json({ api_key: "key-1" });
      throw new Error(`unexpected request: ${url}`);
    }) as unknown as typeof fetch;

    await browserSignIn({
      onAuth: () => { },
      now: () => now,
      sleep: async (milliseconds) => { waits.push(milliseconds); },
    });
    expect(waits).toEqual([wait]);
  }
});

test("a 5xx during the device poll is retried instead of ending the grant", async () => {
  const token = idToken("user-1", 2_000_000_000);
  let polls = 0;
  globalThis.fetch = (async (input: string | URL | Request) => {
    const url = String(input);
    if (url.endsWith("/.well-known/openid-configuration")) {
      return json(discoveryJson());
    }
    if (url.endsWith("/jwks")) return json(unitSigner.jwks);
    if (url.endsWith("/device")) {
      return json({
        device_code: "device-1",
        user_code: "ABCD-EFGH",
        verification_uri: "https://auth.mistral.ai/verify",
        expires_in: 60,
        interval: 1,
      });
    }
    if (url.endsWith("/token")) {
      polls += 1;
      if (polls === 1) {
        return new Response("<html>bad gateway</html>", { status: 520, headers: { "content-type": "text/html" } });
      }
      if (polls === 2) return json({ error: "authorization_pending" });
      return json({ id_token: token, refresh_token: "refresh-1", expires_in: 900 });
    }
    throw new Error(`unexpected request: ${url}`);
  }) as unknown as typeof fetch;

  const result = await startDeviceLogin({ timeoutMs: 30_000 });

  expect(result.status).toBe("completed");
  expect(result.tokens?.idToken).toBe(token);
  expect(polls).toBe(3);
});

test("a device grant with junk timing fields keeps the default pacing and completes", async () => {
  const token = idToken("user-1", 2_000_000_000);
  let polls = 0;
  globalThis.fetch = (async (input: string | URL | Request) => {
    const url = String(input);
    if (url.endsWith("/.well-known/openid-configuration")) {
      return json(discoveryJson());
    }
    if (url.endsWith("/jwks")) return json(unitSigner.jwks);
    if (url.endsWith("/device")) {
      return json({
        device_code: "device-1",
        user_code: "ABCD-1234",
        verification_uri: "https://auth.mistral.ai/verify",
        expires_in: "later",
        interval: 0,
      });
    }
    if (url.endsWith("/token")) {
      polls += 1;
      return json({ id_token: token, refresh_token: "refresh-1" });
    }
    throw new Error(`unexpected request: ${url}`);
  }) as unknown as typeof fetch;

  const prompts: Array<{ expiresInSeconds: number; intervalSeconds: number }> = [];
  const result = await startDeviceLogin({
    onDeviceCode: (prompt) => prompts.push({
      expiresInSeconds: prompt.expiresInSeconds,
      intervalSeconds: prompt.intervalSeconds,
    }),
  });

  expect(result.status).toBe("completed");
  expect(result.tokens?.idToken).toBe(token);
  // The junk expiry takes the local 600s fallback instead of NaN.
  expect(prompts[0]).toEqual({ expiresInSeconds: 600, intervalSeconds: 0 });
  expect(polls).toBe(1);
});

test("device timing falls back to its documented defaults on junk values", () => {
  expect(timingSeconds("later", 600)).toBe(600);
  expect(timingSeconds("soon", 5)).toBe(5);
  expect(timingSeconds(undefined, 5)).toBe(5);
  expect(timingSeconds(0, 5)).toBe(0);
  expect(timingSeconds("120", 5)).toBe(120);
});

test("the browser exchange retries a 5xx instead of losing the approval", async () => {
  let exchanges = 0;
  globalThis.fetch = (async (input: string | URL | Request) => {
    const url = String(input);
    if (url.endsWith("/vibe/sign-in")) {
      return json({
        process_id: "proc-1",
        sign_in_url: "https://console.mistral.ai/codestral/cli/authenticate?process_id=proc-1",
        poll_url: "https://console.mistral.ai/api/vibe/sign-in/proc-1",
        expires_at: new Date(Date.now() + 60_000).toISOString(),
      });
    }
    if (url.endsWith("/proc-1")) return json({ status: "completed", exchange_token: "xt-1" });
    if (url.endsWith("/exchange")) {
      exchanges += 1;
      if (exchanges === 1) {
        return new Response("<html>bad gateway</html>", { status: 520, headers: { "content-type": "text/html" } });
      }
      return json({ api_key: "key-1" });
    }
    throw new Error(`unexpected request: ${url}`);
  }) as unknown as typeof fetch;

  const key = await browserSignIn({ onAuth: () => { }, sleep: async () => { } });

  expect(key).toBe("key-1");
  expect(exchanges).toBe(2);
});

test("browser sign-in cancellation ends the poll wait", async () => {
  const controller = new AbortController();
  const now = Date.now();
  globalThis.fetch = (async (input: string | URL | Request) => {
    const url = String(input);
    if (url.endsWith("/vibe/sign-in")) {
      return json({
        process_id: "proc-1",
        sign_in_url: "https://console.mistral.ai/codestral/cli/authenticate?process_id=proc-1",
        poll_url: "https://console.mistral.ai/api/vibe/sign-in/proc-1",
        expires_at: new Date(now + 60_000).toISOString(),
      });
    }
    if (url.endsWith("/proc-1")) return json({ status: "pending" });
    throw new Error(`unexpected request: ${url}`);
  }) as unknown as typeof fetch;

  await expect(browserSignIn({
    onAuth: () => { },
    signal: controller.signal,
    now: () => now,
    sleep: async () => {
      controller.abort();
      throw new Error("aborted");
    },
  })).rejects.toThrow("cancelled");
});

test("browser login stores only the minted key and clears an old tenant", async () => {
  writeFileSync(
    process.env.MISTRAL_VIBE_TENANT!,
    JSON.stringify({ organizationId: "org-old", workspaceId: "ws-old" }),
  );
  globalThis.fetch = (async (input: string | URL | Request) => {
    const url = String(input);
    if (url.endsWith("/vibe/sign-in")) {
      return json({
        process_id: "proc-1",
        sign_in_url: "https://console.mistral.ai/codestral/cli/authenticate?process_id=proc-1",
        poll_url: "https://console.mistral.ai/api/vibe/sign-in/proc-1",
        expires_at: new Date(Date.now() + 60_000).toISOString(),
      });
    }
    if (url.endsWith("/proc-1")) return json({ status: "completed", exchange_token: "xt-1" });
    if (url.endsWith("/exchange")) return json({ api_key: "browser-key" });
    if (url.endsWith("/models")) return json({ object: "list", data: [] });
    if (url.includes("/billing/budget")) {
      return json({ vibe_budget: { usage_percentage: 4, initial_budget: 150 } });
    }
    throw new Error(`unexpected request: ${url}`);
  }) as unknown as typeof fetch;

  const credentials = await loginPlan(
    {
      onPrompt: async (prompt) => (prompt.riskAcknowledgement ? "yes" : "1"),
      onAuth: () => { },
    },
    "browser",
  );

  expectApiKey(credentials, "browser-key");
  expect(planHeaders()).toEqual({});
  expect(readQuota("browser-key")).toMatchObject({ usedPercent: 4, budget: 150 });
});

test("browser login uses the host's injected fetch", async () => {
  globalThis.fetch = (async () => {
    throw new Error("global fetch must not be used");
  }) as unknown as typeof fetch;
  const hostFetch = (async (input: string | URL | Request) => {
    const url = String(input);
    if (url.endsWith("/vibe/sign-in")) {
      return json({
        process_id: "proc-1",
        sign_in_url: "https://console.mistral.ai/codestral/cli/authenticate?process_id=proc-1",
        poll_url: "https://console.mistral.ai/api/vibe/sign-in/proc-1",
        expires_at: new Date(Date.now() + 60_000).toISOString(),
      });
    }
    if (url.endsWith("/proc-1")) return json({ status: "completed", exchange_token: "xt-1" });
    if (url.endsWith("/exchange")) return json({ api_key: "host-key" });
    if (url.endsWith("/models")) return json({ object: "list", data: [] });
    if (url.includes("/billing/budget")) return json({ vibe_budget: { usage_percentage: 1, initial_budget: 150 } });
    throw new Error(`unexpected request: ${url}`);
  }) as unknown as typeof fetch;

  const credentials = await loginPlan(
    {
      onPrompt: async (prompt) => (prompt.riskAcknowledgement ? "yes" : "1"),
      onAuth: () => { },
      fetch: hostFetch,
    },
    "browser",
  );

  expectApiKey(credentials, "host-key");
});

/** A console that completes sign-in for whatever origin it is asked about. */
function consoleFetch(seen: string[]): typeof fetch {
  return (async (input: string | URL | Request) => {
    const url = String(input);
    seen.push(url);
    if (url.endsWith("/models")) return json({ object: "list", data: [] });
    if (url.includes("/billing/budget")) return json({ vibe_budget: { usage_percentage: 2, initial_budget: 150 } });
    const origin = new URL(url).origin;
    if (url === `${origin}/api/vibe/sign-in`) {
      return json({
        process_id: "proc-1",
        sign_in_url: `${origin}/codestral/cli/authenticate?process_id=proc-1`,
        poll_url: `${origin}/api/vibe/sign-in/proc-1`,
        expires_at: new Date(Date.now() + 60_000).toISOString(),
      });
    }
    if (url === `${origin}/api/vibe/sign-in/proc-1`) {
      return json({ status: "completed", exchange_token: "xt-1" });
    }
    if (url === `${origin}/api/vibe/sign-in/proc-1/exchange`) {
      return json({ api_key: `${origin}-key` });
    }
    throw new Error(`unexpected request: ${url}`);
  }) as unknown as typeof fetch;
}

test("the browser row asks where to sign in before any request or browser action", async () => {
  const seen: string[] = [];
  globalThis.fetch = consoleFetch(seen);
  const answers = ["yes", "2", "https://console.example.com"];
  const prompts: string[] = [];
  let opened = "";

  const credentials = await loginPlan(
    {
      onPrompt: async (prompt) => {
        prompts.push(prompt.message);
        return answers.shift()!;
      },
      onAuth: (info) => {
        opened = info.url;
      },
    },
    "browser",
  );

  expectApiKey(credentials, "https://console.example.com-key");
  expect(prompts[1]).toContain(LOGIN_TEXT.targetMistral);
  expect(prompts[1]).toContain(LOGIN_TEXT.targetOther);
  expect(prompts[2]).toContain(LOGIN_TEXT.targetOrigin);
  expect(seen[0]).toBe("https://console.example.com/api/vibe/sign-in");
  expect(opened).toBe("https://console.example.com/codestral/cli/authenticate?process_id=proc-1");
});

test("a host that cannot ask keeps the default console; a bad answer stops before the network", async () => {
  const seen: string[] = [];
  globalThis.fetch = consoleFetch(seen);

  const key = await loginPlan(
    {
      onPrompt: async (prompt) => {
        if (prompt.riskAcknowledgement) return "yes";
        throw new Error("Provider 'mistral-vibe' requires interactive prompts which are not supported in RPC mode.");
      },
      onAuth: () => { },
    },
    "browser",
  );
  expectApiKey(key, "https://console.mistral.ai-key");
  expect(seen[0]).toBe("https://console.mistral.ai/api/vibe/sign-in");

  seen.length = 0;
  await expect(
    loginPlan(
      { onPrompt: async (prompt) => (prompt.riskAcknowledgement ? "yes" : "4"), onAuth: () => { } },
      "browser",
    ),
  ).rejects.toThrow("is not 1 (Mistral AI) or 2");
  const leftovers = ["yes", "2", "https://console.example.com/base"];
  await expect(
    loginPlan({ onPrompt: async () => leftovers.shift()!, onAuth: () => { } }, "browser"),
  ).rejects.toThrow("without a path");
  expect(seen).toEqual([]);
});

test("a configured console is preselected, Enter keeps it, and 1 resets to Mistral AI", async () => {
  process.env.MISTRAL_VIBE_CONSOLE = "https://console.example.com";
  const seen: string[] = [];
  globalThis.fetch = consoleFetch(seen);
  const prompts: string[] = [];
  const ask = (answers: string[]) =>
    async (prompt: { message: string; riskAcknowledgement?: boolean }) => {
      prompts.push(prompt.message);
      return prompt.riskAcknowledgement ? "yes" : answers.shift()!;
    };

  const kept = await loginPlan(
    { onPrompt: ask([""]), onAuth: () => { } },
    "browser",
  );
  expectApiKey(kept, "https://console.example.com-key");
  expect(prompts[1]).toContain("https://console.example.com (configured)");
  expect(seen[0]).toBe("https://console.example.com/api/vibe/sign-in");

  const reset = await loginPlan(
    { onPrompt: ask(["1"]), onAuth: () => { } },
    "browser",
  );
  expectApiKey(reset, "https://console.mistral.ai-key");
  expect(seen.filter((url) => url.endsWith("/api/vibe/sign-in")).at(-1)).toBe(
    "https://console.mistral.ai/api/vibe/sign-in",
  );

  const alias = await loginPlan(
    { onPrompt: ask(["mistral ai"]), onAuth: () => { } },
    "browser",
  );
  expectApiKey(alias, "https://console.mistral.ai-key");

  const before = seen.length;
  process.env.MISTRAL_VIBE_CONSOLE = "https://console.example.com/base";
  await expect(
    loginPlan(
      { onPrompt: async (prompt) => (prompt.riskAcknowledgement ? "yes" : ""), onAuth: () => { } },
      "browser",
    ),
  ).rejects.toThrow("without a path");
  expect(seen.length).toBe(before);
});

test("a custom console completes sign-in over real HTTP", async () => {
  const server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    async fetch(request) {
      const url = new URL(request.url);
      if (request.method === "POST" && url.pathname === "/api/vibe/sign-in") {
        return Response.json({
          process_id: "proc-http",
          sign_in_url: `${url.origin}/codestral/cli/authenticate?process_id=proc-http`,
          poll_url: `${url.origin}/api/vibe/sign-in/proc-http`,
          expires_at: new Date(Date.now() + 60_000).toISOString(),
        });
      }
      if (request.method === "GET" && url.pathname === "/api/vibe/sign-in/proc-http") {
        return Response.json({ status: "completed", exchange_token: "xt-http" });
      }
      if (request.method === "POST" && url.pathname === "/api/vibe/sign-in/proc-http/exchange") {
        return Response.json({ api_key: "http-key" });
      }
      if (request.method === "GET" && url.pathname === "/v1/models") {
        return Response.json({ object: "list", data: [] });
      }
      if (request.method === "GET" && url.pathname === "/v1/billing/budget") {
        return Response.json({ vibe_budget: { usage_percentage: 3, initial_budget: 150 } });
      }
      return new Response("not found", { status: 404 });
    },
  });
  try {
    const origin = `http://127.0.0.1:${server.port}`;
    process.env.MISTRAL_VIBE_CONSOLE = origin;
    process.env.MISTRAL_VIBE_BASE = `${origin}/v1`;
    let opened = "";
    const key = await loginPlan(
      {
        onPrompt: async (prompt) => (prompt.riskAcknowledgement ? "yes" : ""),
        onAuth: (info) => {
          opened = info.url;
        },
      },
      "browser",
    );
    expectApiKey(key, "http-key");
    expect(opened).toBe(`${origin}/codestral/cli/authenticate?process_id=proc-http`);
    expect(readQuota("http-key")).toMatchObject({ usedPercent: 3, budget: 150 });
  } finally {
    server.stop(true);
  }
});

test("device-code login keeps the id token as the API key and caches the tenant", async () => {
  const token = idToken("sub-1", 2_000_000_000);
  const device: Array<{ userCode: string; verificationUri: string; copyCodeOnConfirm?: boolean }> = [];
  const auth: Array<{ url: string; instructions?: string; launchUrl?: string }> = [];
  globalThis.fetch = scriptFetch({
    tokens: () => ({
      access_token: "api-access",
      id_token: token,
      refresh_token: "refresh-1",
      expires_in: 3_600,
      token_type: "Bearer",
    }),
  }) as unknown as typeof fetch;

  const credentials = await loginPlan({
    onPrompt: async () => "yes",
    onDeviceCode: (info) => device.push(info),
    onAuth: (info) => auth.push(info),
  }, "device_code");

  expect(credentials.access).toBe(token);
  expect(credentials.refresh).toBe("refresh-1");
  expect(credentials.expires).toBe(2_000_000_000_000);
  expect(credentials.tenant).toEqual({ organizationId: "org-1", workspaceId: "ws-1" });
  expect(planHeaders(credentials.tenant)).toEqual({
    "x-external-organization-id": "org-1",
    "x-external-workspace-id": "ws-1",
  });
  expect(device[0]).toMatchObject({
    userCode: "ABCD-1234",
    verificationUri: "https://auth.mistral.ai/device/verify",
    copyCodeOnConfirm: true,
    openBrowserOnConfirm: true,
  });
  expect(auth).toHaveLength(0);
  expect(planHeaders()).toEqual({});
  // The seat meters are cached only for this credential and workspace.
  expect(readQuota(credentials.access, credentials.tenant)).toEqual({
    usedPercent: 12.5,
    budget: 150,
    currency: "USD",
    resetAt: "2027-01-01T00:00:00Z",
    payg: false,
    fetchedAt: expect.any(Number),
    planName: "EDU",
  });
});

test("API-key login keeps the pasted Vibe key and reads the meters without a tenant", async () => {
  writeFileSync(
    process.env.MISTRAL_VIBE_TENANT!,
    JSON.stringify({ organizationId: "org-old", workspaceId: "ws-old" }),
  );
  expect(planHeaders()).toEqual({});

  const seen: Array<{ url: string; headers: Headers }> = [];
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    seen.push({ url, headers: new Headers(init?.headers) });
    if (url.endsWith("/models")) return json({ object: "list", data: [] });
    if (url.includes("/billing/budget")) {
      return json({
        vibe_budget: {
          usage_percentage: 12.5,
          initial_budget: 150,
          currency: "USD",
          reset_at: "2027-01-01T00:00:00Z",
          payg_enabled: false,
        },
      });
    }
    if (url.includes("/billing/subscription")) {
      return json({ plan_name: "EDU", payg_enabled: false });
    }
    throw new Error(`unexpected request: ${url}`);
  }) as unknown as typeof fetch;

  const prompts: Array<{ message: string; placeholder?: string; riskAcknowledgement?: boolean }> = [];
  const credentials = await loginPlan(
    {
      onPrompt: async (prompt) => {
        prompts.push(prompt);
        if (prompt.riskAcknowledgement) return "yes";
        expect(prompt.message).toContain(LOGIN_TEXT.pasteKey);
        expect(prompt.secret).toBe(true);
        return "  vibe-key-1234567890  ";
      },
    },
    "api_key",
  );
  expect(prompts[0]).toMatchObject({
    placeholder: "yes",
    riskAcknowledgement: true,
  });
  expect(prompts[0].message).toContain("use at your own risk");
  expect(prompts[0].message).toContain("https://legal.mistral.ai/terms");
  expect(prompts[0].message).toContain('Type "yes"');

  expectApiKey(credentials, "vibe-key-1234567890");
  const intro = prompts[1]!.message;
  expect(intro).toContain(LOGIN_TEXT.keyTitle);
  expect(intro).toContain(LOGIN_TEXT.keyHint);
  expect(intro).toContain(LOGIN_TEXT.configUrl);
  expect(seen.map((request) => request.url)).toEqual([
    `${planBaseUrl()}/models`,
    `${planBaseUrl()}/billing/budget`,
    `${planBaseUrl()}/billing/subscription`,
  ]);
  expect(readQuota("vibe-key-1234567890")?.planName).toBe("EDU");
  for (const request of seen) {
    expect(request.headers.get("authorization")).toBe("Bearer vibe-key-1234567890");
    expect(request.headers.get("x-external-organization-id")).toBeNull();
    expect(request.headers.get("x-external-workspace-id")).toBeNull();
  }
  expect(planHeaders()).toEqual({});
  expect(readQuota("vibe-key-1234567890")).toMatchObject({ usedPercent: 12.5, budget: 150, payg: false });
});

test("API-key login stores an unknown-meter key without adopting a legacy tenant", async () => {
  writeFileSync(
    process.env.MISTRAL_VIBE_TENANT!,
    JSON.stringify({ organizationId: "org-old", workspaceId: "ws-old" }),
  );
  globalThis.fetch = (async (input: string | URL | Request) => {
    const url = String(input);
    if (url.endsWith("/models")) return json({ object: "list", data: [] });
    if (url.includes("/billing/budget")) {
      return json({ api_budget: { usage_percentage: 100, initial_budget: 15 } });
    }
    throw new Error(`unexpected request: ${url}`);
  }) as unknown as typeof fetch;

  const warnings: string[] = [];
  const credentials = await loginPlan(
    {
      onPrompt: async (prompt) => (prompt.riskAcknowledgement ? "yes" : "studio-key-123"),
      onProgress: (message) => warnings.push(message),
    },
    "api_key",
  );
  expectApiKey(credentials, "studio-key-123");
  expect(warnings.some((line) => line.includes("seat meter is unknown"))).toBe(true);
  expect(readQuota("studio-key-123")).toBeUndefined();
  expect(planHeaders()).toEqual({});
});

test("an API key is long-lived and never calls the refresh endpoint", async () => {
  let calls = 0;
  globalThis.fetch = (async () => {
    calls += 1;
    throw new Error("network must not be used");
  }) as unknown as typeof fetch;
  const before: PlanCredentials = {
    access: "vibe-key-1234567890",
    refresh: "",
    expires: 1,
    mode: "api_key",
  };

  const after = await refreshPlan(before);

  expect(calls).toBe(0);
  expect(after).toEqual({ ...before, expires: Number.MAX_SAFE_INTEGER });
});

test("an empty API key is rejected before any request", async () => {
  let calls = 0;
  globalThis.fetch = (async () => {
    calls += 1;
    return json({});
  }) as unknown as typeof fetch;

  await expect(
    loginPlan(
      {
        onPrompt: async (prompt) => (prompt.riskAcknowledgement ? "yes" : "   "),
      },
      "api_key",
    ),
  ).rejects.toThrow("Vibe API key is required");
  expect(calls).toBe(0);
});

test("risk acknowledgement gates every login method before any network or browser action", async () => {
  let calls = 0;
  let auth = 0;
  let device = 0;
  globalThis.fetch = (async () => {
    calls += 1;
    return json({});
  }) as unknown as typeof fetch;

  const callbacks = (answer: string) => ({
    onPrompt: async () => answer,
    onAuth: () => {
      auth += 1;
    },
    onDeviceCode: () => {
      device += 1;
    },
  });

  await expect(loginPlan(callbacks("no"), "browser")).rejects.toThrow(
    "risk not accepted",
  );
  await expect(loginPlan(callbacks(""), "api_key")).rejects.toThrow(
    "risk not accepted",
  );
  expect(calls).toBe(0);
  expect(auth).toBe(0);
  expect(device).toBe(0);
});

test("a host without a prompt cannot accept the risk", async () => {
  await expect(loginPlan({}, "browser")).rejects.toThrow(
    "needs an interactive host",
  );
});

test("workspace choice honors the CLI's own env override", async () => {
  process.env.VIBE_CLI_OIDC_WORKSPACE_ID = "ws-2";
  const token = idToken("sub-1", 2_000_000_000);
  globalThis.fetch = scriptFetch({
    tokens: () => ({ id_token: token, refresh_token: "refresh-1", token_type: "Bearer" }),
    workspaces: () => [
      { id: "ws-1", organization_id: "org-1" },
      { id: "ws-2", organization_id: "org-2" },
    ],
  }) as unknown as typeof fetch;

  const credentials = await loginPlan({ onPrompt: async () => "yes" }, "device_code");

  expect(credentials.tenant).toEqual({ organizationId: "org-2", workspaceId: "ws-2" });
});

test("refresh sends the refresh grant and adopts the rotated id token", async () => {
  const rotated = idToken("sub-1", 2_000_100_000);
  let sent: URLSearchParams | undefined;
  globalThis.fetch = scriptFetch({
    tokens: () => ({
      id_token: rotated,
      refresh_token: "refresh-2",
      expires_in: 3_600,
      token_type: "Bearer",
    }),
    onRequest: (_url, body) => {
      if (body) sent = body;
    },
  }) as unknown as typeof fetch;
  const before = oidcCredentials({ access: idToken("sub-1", 1_000_000_000), expires: 1_000_000_000 });

  const after = await refreshPlan(before);

  expect(sent?.get("grant_type")).toBe("refresh_token");
  expect(sent?.get("refresh_token")).toBe("refresh-1");
  expect(after.access).toBe(rotated);
  expect(after.refresh).toBe("refresh-2");
  expect(after.expires).toBe(2_000_100_000_000);
  expect(after.tenant).toEqual(before.tenant);
  expect(after.subject).toBe("sub-1");
});

test("refresh without a credential tenant discovers one before spending the refresh token", async () => {
  const access = idToken("sub-1", 1_000_000_000);
  let tokenCalls = 0;
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    if (url.includes("/users/me/workspaces")) {
      expect(new Headers(init?.headers).get("authorization")).toBe(`Bearer ${access}`);
      return json({ workspaces: [{ id: "ws-1", organization_id: "org-1" }] });
    }
    if (url === "https://auth.mistral.ai/token") {
      tokenCalls += 1;
      return json({
        id_token: idToken("sub-1", 2_000_100_000),
        refresh_token: "refresh-2",
        token_type: "Bearer",
      });
    }
    if (url.endsWith("/.well-known/openid-configuration")) {
      return json(discoveryJson());
    }
    if (url.endsWith("/jwks")) return json(unitSigner.jwks);
    if (url.includes("/billing/budget")) return json({ vibe_budget: { usage_percentage: 1, initial_budget: 150 } });
    throw new Error(`unexpected request: ${url}`);
  }) as unknown as typeof fetch;

  const after = await refreshPlan(oidcCredentials({ access, tenant: undefined }));

  expect(tokenCalls).toBe(1);
  expect(after.tenant).toEqual({ organizationId: "org-1", workspaceId: "ws-1" });
});

test("refresh without a tenant fails before spending the refresh token", async () => {
  let tokenCalls = 0;
  globalThis.fetch = (async (input: string | URL | Request) => {
    const url = String(input);
    if (url.includes("/users/me/workspaces")) return json({ detail: "Unauthorized" }, 401);
    if (url === "https://auth.mistral.ai/token") tokenCalls += 1;
    throw new Error(`unexpected request: ${url}`);
  }) as unknown as typeof fetch;

  await expect(
    refreshPlan(oidcCredentials({ access: "expired", tenant: undefined })),
  ).rejects.toThrow("the refresh token was not used");
  expect(tokenCalls).toBe(0);
});

test("refresh ignores an unbound legacy tenant cache", async () => {
  writeFileSync(
    process.env.MISTRAL_VIBE_TENANT!,
    JSON.stringify({ organizationId: "org-cache", workspaceId: "ws-cache" }),
  );
  globalThis.fetch = (async (input: string | URL | Request) => {
    const url = String(input);
    if (url.includes("/users/me/workspaces")) return json({ workspaces: [{ id: "ws-selected", organization_id: "org-selected" }] });
    if (url.endsWith("/.well-known/openid-configuration")) {
      return json(discoveryJson());
    }
    if (url.endsWith("/jwks")) return json(unitSigner.jwks);
    if (url === "https://auth.mistral.ai/token") {
      return json({
        id_token: idToken("sub-1", 2_000_100_000),
        refresh_token: "refresh-2",
        token_type: "Bearer",
      });
    }
    if (url.includes("/billing/budget")) return json({ vibe_budget: { usage_percentage: 1, initial_budget: 150 } });
    throw new Error(`discovery should not run: ${url}`);
  }) as unknown as typeof fetch;

  const after = await refreshPlan(oidcCredentials({ tenant: undefined }));

  expect(after.refresh).toBe("refresh-2");
  expect(after.tenant).toEqual({ organizationId: "org-selected", workspaceId: "ws-selected" });
});

test("refresh does not probe the budget of the expired bearer", async () => {
  const calls: string[] = [];
  globalThis.fetch = (async (input: string | URL | Request) => {
    const url = String(input);
    calls.push(url);
    if (url.includes("/billing/budget")) return json({ vibe_budget: { usage_percentage: 1, initial_budget: 150 } });
    if (url.endsWith("/.well-known/openid-configuration")) {
      return json(discoveryJson());
    }
    if (url.endsWith("/jwks")) return json(unitSigner.jwks);
    if (url === "https://auth.mistral.ai/token") {
      return json({ id_token: idToken("sub-1", 2_000_100_000), refresh_token: "refresh-2", token_type: "Bearer" });
    }
    throw new Error(`unexpected request: ${url}`);
  }) as unknown as typeof fetch;

  await refreshPlan(oidcCredentials());

  expect(calls).toContain("https://auth.mistral.ai/token");
  expect(calls.some((url) => url.includes("/billing/"))).toBe(false);
});

test("refresh tolerates a host context in the optional fetch slot", async () => {
  const token = idToken("sub-1", 2_000_100_000);
  globalThis.fetch = scriptFetch({
    tokens: () => ({ id_token: token, refresh_token: "synthetic-rotated", token_type: "Bearer" }),
  }) as unknown as typeof fetch;
  const refreshed = await refreshPlan(oidcCredentials(), undefined, "auth-recovery" as never);
  expect(refreshed.access).toBe(token);
});

test("refresh never replays an ambiguous token-endpoint failure", async () => {
  let calls = 0;
  const token = idToken("sub-1", 2_000_000_000);
  globalThis.fetch = (async (input: string | URL | Request) => {
    const url = String(input);
    if (url.endsWith("/.well-known/openid-configuration")) {
      return json(discoveryJson());
    }
    if (url.endsWith("/jwks")) return json(unitSigner.jwks);
    if (url === "https://auth.mistral.ai/token") {
      calls += 1;
      return calls === 1 ? new Response("bad gateway", { status: 520 }) : json({ id_token: token, token_type: "Bearer" });
    }
    if (url.includes("/users/me/workspaces")) {
      return json({ workspaces: [{ id: "ws-1", organization_id: "org-1" }] });
    }
    if (url.includes("/billing/budget")) return json({ vibe_budget: { usage_percentage: 1, initial_budget: 150 } });
    throw new Error(`unexpected request: ${url}`);
  }) as unknown as typeof fetch;
  await expect(refreshPlan(oidcCredentials({ tenant: undefined }))).rejects.toThrow();
  expect(calls).toBe(1);
});

test("refresh failure names the remedy", async () => {
  globalThis.fetch = scriptFetch({
    tokens: () => ({ error: "invalid_grant" }),
  }) as unknown as typeof fetch;

  await expect(refreshPlan(oidcCredentials())).rejects.toThrow(
    "/login mistral-vibe",
  );
});

test("requests carry the Vibe client identity the seat is billed on", () => {
  const metadata = vibeMetadata();
  expect(metadata.call_source).toBe("vibe_code");
  expect(metadata.client_name).toBe("vibe_client");
  expect(metadata.agent_entrypoint).toBe("cli");
  expect(metadata.session_id).toMatch(/^[0-9a-f-]{36}$/);
  expect(metadata.message_id).toMatch(/^user-turn-[0-9a-f]{32}$/);
  expect(metadata.message_id).toBe(vibeMetadata().message_id);
});

test("the terminal is named after the environment, not the platform", () => {
  expect(terminalOf({ WT_SESSION: "1" } as NodeJS.ProcessEnv)).toBe("windows_terminal");
  expect(terminalOf({ TERM_PROGRAM: "iTerm.app" } as NodeJS.ProcessEnv)).toBe("iterm2");
  expect(terminalOf({ KITTY_WINDOW_ID: "1" } as NodeJS.ProcessEnv)).toBe("kitty");
  expect(terminalOf({} as NodeJS.ProcessEnv)).toBe("unknown");
});

test("arch and platform take the CLI's Go spelling", () => {
  expect(archOf("x64")).toBe("amd64");
  expect(archOf("ia32")).toBe("386");
  expect(archOf("arm64")).toBe("arm64");
  expect(vibeMetadata().os).toBe(process.platform === "win32" ? "windows" : process.platform);
});

test("the API host can be taken over by a capture proxy", () => {
  expect(planBaseUrl()).toBe("https://api.mistral.ai/v1");
  process.env.MISTRAL_VIBE_BASE = "http://127.0.0.1:8899/v1";
  expect(planBaseUrl()).toBe("http://127.0.0.1:8899/v1");
});

test("the wordmark is present and is used as the command banner", () => {
  expect(logoText()).toContain("|__|_|_|_____|____|");
  expect(logoText().split("\n")).toHaveLength(4);
});

test("the command reports the cached seat meters", async () => {
  writeFileSync(process.env.MISTRAL_VIBE_QUOTA!, JSON.stringify({
    usedPercent: 9.05,
    budget: 150,
    currency: "USD",
    resetAt: "2027-01-01T00:00:00Z",
    payg: false,
    fetchedAt: Date.now() - 120_000,
    apiUsedPercent: 100,
    apiBudget: 15,
  }));
  await withLiveModels("0", async () => {
    const registered: Record<string, { description: string; handler: (args: string, ctx: unknown) => Promise<string> }> = {};
    const plugin = await loadPlugin();
    plugin({
      registerProvider: () => { },
      on: () => { },
      registerCommand: (name: string, def: { description: string; handler: (a: string, c: unknown) => Promise<string> }) => {
        registered[name] = def;
      },
    } as never);

    const text = await registered["mistral-vibe"].handler("", {
      hasUI: false,
      ui: { notify: () => { } },
    });

    expect(text).toStartWith(logoText());
    expect(text).toContain("Mistral Vibe · status");
    expect(text).toContain("reviewed default");
    expect(text).toContain("Vibe plan · 9.05% used · $13.58 / $150.00");
    expect(text).toContain("100.00% used · $15.00 cap");
    expect(text).toContain("2027/01/01");
    const status = await registered["mistral-vibe"].handler("status", {
      hasUI: false,
      ui: { notify: () => { } },
    });
    expect(status).toBe(text);
    const quota = await registered["mistral-vibe"].handler("quota", {
      hasUI: false,
      ui: { notify: () => { } },
    });
    expect(quota).toContain("$13.58/$150.00 (9.05% used) | Resets on 2027/01/01");
    await expect(registered["mistral-vibe"].handler("bogus", { hasUI: false, ui: { notify: () => { } } })).resolves.toContain(
      "Unknown mistral-vibe argument: bogus",
    );

    globalThis.fetch = (async () => json({ ok: true })) as unknown as typeof fetch;
    const doctor = await registered["mistral-vibe"].handler("doctor", {
      hasUI: false,
      ui: { notify: () => { } },
      modelRegistry: { getApiKeyForProvider: async () => "token-here" },
      sessionManager: { getSessionId: () => "session-xyz" },
    });
    expect(doctor).toContain("Credential present");
    expect(doctor).toContain("Billing HTTP 200 | Models HTTP 200");
    expect(doctor).toContain("Session session-");
    expect(readFileSync(process.env.MISTRAL_VIBE_QUOTA!, "utf8")).toContain("9.05");

    globalThis.fetch = (async () =>
      new Response(JSON.stringify({ detail: "Invalid API Key" }), {
        status: 401,
        headers: { "content-type": "application/json" },
      })) as unknown as typeof fetch;
    const failed = await registered["mistral-vibe"].handler("doctor", {
      hasUI: false,
      ui: { notify: () => { } },
      modelRegistry: { getApiKeyForProvider: async () => "token-here" },
      sessionManager: { getSessionId: () => "session-xyz" },
    });
    expect(failed).toContain("Billing HTTP 401 | Models HTTP 401");
  });
});

test("provider headers never load an unbound tenant", () => {
  writeFileSync(process.env.MISTRAL_VIBE_TENANT!, JSON.stringify({ organizationId: "org-live", workspaceId: "ws-live" }));
  const headers = createPlanProvider().headers;
  expect(headers["x-external-organization-id"]).toBeUndefined();
  expect(headers["x-external-workspace-id"]).toBeUndefined();
  expect(headers["user-agent"]).toContain("Mistral-Vibe");
  expect(headers["x-affinity"]).toMatch(/^[0-9a-f-]{36}$/);
});

test("the provider heals tenant headers from the credential when the cache is gone", () => {
  rmSync(process.env.MISTRAL_VIBE_TENANT!, { force: true });
  const provider = createPlanProvider();
  const access = idToken("sub-1", 2_000_000_000);

  expect(
    provider.oauth.getApiKey?.({
      access,
      refresh: "refresh-1",
      expires: 2_000_000_000_000,
      issuer: unitSigner.issuer,
      clientId: unitSigner.clientId,
      audience: "https://api.mistral.ai",
      tenant: { organizationId: "org-credential", workspaceId: "ws-credential" },
    }),
  ).toBe(access);
  expect(provider.headers["x-external-organization-id"]).toBeUndefined();
});

test("the plan name reaches status, quota and the status row", async () => {
  writeFileSync(process.env.MISTRAL_VIBE_QUOTA!, JSON.stringify({
    usedPercent: 28.92,
    budget: 150,
    currency: "USD",
    resetAt: "2027-01-01T00:00:00Z",
    payg: false,
    fetchedAt: Date.now(),
    planName: "EDU",
  }));
  const registered: Record<string, { handler: (args: string, ctx: unknown) => Promise<string> }> = {};
  const plugin = await loadPlugin();
  plugin({
    registerProvider: () => { },
    on: () => { },
    registerCommand: (name: string, def: { handler: (a: string, c: unknown) => Promise<string> }) => {
      registered[name] = def;
    },
  } as never);
  const run = (args: string, ctx: unknown) => registered["mistral-vibe"].handler(args, ctx);

  const plain = { hasUI: false, ui: {} };
  expect(await run("status", plain)).toContain("Student");
  expect(await run("quota", plain)).toContain("Student · $43.38/$150.00");
  expect(await run("status", plain)).toContain("Subscription");

  const painted: string[] = [];
  const host = {
    hasUI: true,
    ui: {
      setStatus: (_key: string, text: string | undefined) => painted.push(text ?? "(cleared)"),
      notify: () => { },
    },
    getContextUsage: () => ({ tokens: 12_345, contextWindow: 200_000 }),
    model: { contextWindow: 200_000 },
  };

  await run("display text", host);
  expect(painted.at(-1)).toContain("Mistral Vibe (Student): ");
  expect(painted.at(-1)).not.toContain("ctx ");

  await run("display ctx on", host);
  await run("display text", host);
  expect(painted.at(-1)).toContain("· ctx 12.3k/200k");

  await run("display bar", host);
  expect(painted.at(-1)).toContain("Mistral Vibe (Student): ");
  expect(painted.at(-1)).toContain("· ctx 12.3k/200k");

  expect(await run("display ctx", host)).toContain("Context line is on");

  await run("display off", host);
  expect(painted.at(-1)).toBe("(cleared)");
  expect(await run("display ctx on", host)).toContain("The row is off");

  const report = await run("display", host);
  expect(report).toContain("Status display: off");
  expect(report).toContain("context on");
});

test("the session status shows the cached seat meter", async () => {
  writeFileSync(process.env.MISTRAL_VIBE_QUOTA!, JSON.stringify({
    usedPercent: 9.05,
    budget: 150,
    currency: "USD",
    resetAt: "2027-01-01T00:00:00Z",
    payg: false,
    fetchedAt: Date.now(),
  }));
  const hooks: Record<string, (event: unknown, ctx: unknown) => unknown> = {};
  let status: string | undefined;
  let interval: number | undefined;
  let cleared: unknown;
  const plugin = await loadPlugin();
  plugin({
    registerProvider: () => { },
    on: (name: string, handler: (event: unknown, ctx: unknown) => unknown) => {
      hooks[name] = handler;
    },
    registerCommand: () => { },
    getThinkingLevel: () => "high",
  } as never);
  await hooks.session_start({}, {
    hasUI: true,
    ui: { setStatus: (_key: string, text: string) => { status = text; } },
    setInterval: (callback: () => void, ms: number) => {
      interval = ms;
      return callback;
    },
    clearTimer: (timer: unknown) => { cleared = timer; },
  });
  expect(status).toBe("● 🦊 Mistral Vibe: 9.05% ($13.58/$150.00)");
  expect(interval).toBeUndefined();
  hooks.session_shutdown({}, {});
  expect(cleared).toBeUndefined();
});

test("login falls back to onAuth when the host has no device-code callback", async () => {
  const auth: Array<{ url: string; instructions?: string }> = [];
  globalThis.fetch = scriptFetch({
    tokens: () => ({
      access_token: "api-access",
      id_token: idToken("sub-2", 2_000_000_000),
      refresh_token: "refresh-2",
      expires_in: 3_600,
      token_type: "Bearer",
    }),
  }) as unknown as typeof fetch;
  await loginPlan(
    { onPrompt: async () => " YES ", onAuth: (info) => auth.push(info) },
    "device_code",
  );
  expect(auth[0]).toEqual({
    url: "https://auth.mistral.ai/device/verify",
    instructions: "Enter code: ABCD-1234",
  });
});

test("an unwritable quota cache does not hide the live meters", async () => {
  const previous = process.env.MISTRAL_VIBE_QUOTA;
  process.env.MISTRAL_VIBE_QUOTA = join(cacheDir, "missing", "quota.json");
  globalThis.fetch = (async () =>
    json({
      vibe_budget: { usage_percentage: 4, initial_budget: 100, currency: "USD" },
    })) as unknown as typeof fetch;
  try {
    const quota = await refreshQuota("key", undefined);
    expect(quota?.usedPercent).toBe(4);
    expect(quota?.budget).toBe(100);
  } finally {
    process.env.MISTRAL_VIBE_QUOTA = previous;
  }
});

test("the display verb persists the chosen mode", async () => {
  let handler: ((args: string, ctx: unknown) => Promise<string>) | undefined;
  const plugin = await loadPlugin();
  plugin({
    registerProvider: () => { },
    on: () => { },
    registerCommand: (_name: string, options: { handler: typeof handler }) => {
      handler = options.handler;
    },
    getThinkingLevel: () => "high",
  } as never);
  const ctx = { cwd: cacheDir, hasUI: false, ui: {} };
  expect(await handler!("display bar", ctx)).toContain("bar");
  expect(JSON.parse(readFileSync(process.env.MISTRAL_VIBE_UI!, "utf8"))).toMatchObject({ mode: "bar" });
  expect(await handler!("display nope", ctx)).toContain("Unknown display argument");
});

test("display preferences live in the active profile and inherit the shared legacy file", async () => {
  delete process.env.MISTRAL_VIBE_UI;
  process.env.HOME = cacheDir;
  process.env.USERPROFILE = cacheDir;
  mkdirSync(join(cacheDir, ".omp"), { recursive: true });
  const legacy = join(cacheDir, ".omp", "mistral-vibe-ui.json");
  writeFileSync(legacy, JSON.stringify({ mode: "off", context: true }));
  let handler: ((args: string, ctx: unknown) => Promise<string>) | undefined;
  const plugin = await loadPlugin();
  plugin({
    registerProvider: () => { },
    on: () => { },
    registerCommand: (_name: string, options: { handler: typeof handler }) => {
      handler = options.handler;
    },
    getThinkingLevel: () => "high",
  } as never);
  await handler!("display bar", { cwd: cacheDir, hasUI: false, ui: {} });
  expect(JSON.parse(readFileSync(join(cacheDir, "agent", "mistral-vibe-ui.json"), "utf8")))
    .toEqual({ mode: "bar", context: true });
  expect(JSON.parse(readFileSync(legacy, "utf8"))).toEqual({ mode: "off", context: true });
});

test("mini bar shows a battery cell and compact money", async () => {
  writeFileSync(process.env.MISTRAL_VIBE_QUOTA!, JSON.stringify({
    usedPercent: 9.05,
    budget: 150,
    currency: "USD",
    resetAt: "2027-01-01T00:00:00Z",
    payg: false,
    fetchedAt: Date.now(),
  }));
  writeFileSync(process.env.MISTRAL_VIBE_UI!, JSON.stringify({ mode: "bar" }));
  process.env.MISTRAL_VIBE_BAR = "mini";
  const hooks: Record<string, (event: unknown, ctx: unknown) => unknown> = {};
  let status: string | undefined;
  const plugin = await loadPlugin();
  plugin({
    registerProvider: () => { },
    on: (name: string, handler: (event: unknown, ctx: unknown) => unknown) => {
      hooks[name] = handler;
    },
    registerCommand: () => { },
    getThinkingLevel: () => "high",
  } as never);
  await hooks.session_start({}, {
    hasUI: true,
    ui: { setStatus: (_key: string, text: string | undefined) => { status = text; } },
    getContextUsage: () => ({ tokens: 12_400, contextWindow: 400_000 }),
    setInterval: () => 1,
    clearTimer: () => { },
  });
  expect(status).toBe("● 🦊 Mistral Vibe: ▁ 9% $14/$150");
});

test("the icon can be hidden without leaving a double space", async () => {
  writeFileSync(process.env.MISTRAL_VIBE_QUOTA!, JSON.stringify({
    usedPercent: 9.05,
    budget: 150,
    currency: "USD",
    resetAt: "2027-01-01T00:00:00Z",
    payg: false,
    fetchedAt: Date.now(),
  }));
  writeFileSync(process.env.MISTRAL_VIBE_UI!, JSON.stringify({ mode: "bar" }));
  process.env.MISTRAL_VIBE_BAR = "mini";
  process.env.MISTRAL_VIBE_ICON = "-";
  const hooks: Record<string, (event: unknown, ctx: unknown) => unknown> = {};
  let status: string | undefined;
  const plugin = await loadPlugin();
  plugin({
    registerProvider: () => { },
    on: (name: string, handler: (event: unknown, ctx: unknown) => unknown) => {
      hooks[name] = handler;
    },
    registerCommand: () => { },
    getThinkingLevel: () => "high",
  } as never);
  await hooks.session_start({}, {
    hasUI: true,
    ui: { setStatus: (_key: string, text: string | undefined) => { status = text; } },
    setInterval: () => 1,
    clearTimer: () => { },
  });
  delete process.env.MISTRAL_VIBE_ICON;

  expect(status).toBe("● Mistral Vibe: ▁ 9% $14/$150");
});

test("battery fills from the bottom on the status track", async () => {
  writeFileSync(process.env.MISTRAL_VIBE_UI!, JSON.stringify({ mode: "bar" }));
  process.env.MISTRAL_VIBE_BAR = "mini";
  const hooks: Record<string, (event: unknown, ctx: unknown) => unknown> = {};
  let status: string | undefined;
  const colors: string[] = [];
  const plugin = await loadPlugin();
  plugin({
    registerProvider: () => { },
    on: (name: string, handler: (event: unknown, ctx: unknown) => unknown) => {
      hooks[name] = handler;
    },
    registerCommand: () => { },
    getThinkingLevel: () => "high",
  } as never);
  const ui = {
    setStatus: (_key: string, text: string | undefined) => { status = text; },
    theme: {
      fg: (color: string, text: string) => {
        colors.push(`fg:${color}`);
        return text;
      },
      bg: (color: string, text: string) => {
        colors.push(`bg:${color}`);
        return text;
      },
    },
  };
  const cases = [
    { usedPercent: 0, status: "● 🦊 Mistral Vibe:   0% $0/$150" },
    { usedPercent: 50, status: "● 🦊 Mistral Vibe: ▄ 50% $75/$150" },
    { usedPercent: 99, status: "● 🦊 Mistral Vibe: ▇ 99% $149/$150" },
    { usedPercent: 100, status: "● 🦊 Mistral Vibe: █ 100% $150/$150" },
  ] as const;
  for (const { usedPercent, status: expected } of cases) {
    writeFileSync(process.env.MISTRAL_VIBE_QUOTA!, JSON.stringify({
      usedPercent,
      budget: 150,
      currency: "USD",
      resetAt: "2027-01-01T00:00:00Z",
      payg: false,
      fetchedAt: Date.now(),
    }));
    status = undefined;
    await hooks.session_start({}, {
      hasUI: true,
      ui,
      setInterval: () => 1,
      clearTimer: () => { },
    });
    expect(status).toBe(expected);
  }
  expect(colors).toContain("fg:accent");
  expect(colors).toContain("bg:borderMuted");
});

test("display off clears the status row", async () => {
  writeFileSync(process.env.MISTRAL_VIBE_QUOTA!, JSON.stringify({
    usedPercent: 9.05,
    budget: 150,
    currency: "USD",
    resetAt: "2027-01-01T00:00:00Z",
    payg: false,
    fetchedAt: Date.now(),
  }));
  writeFileSync(process.env.MISTRAL_VIBE_UI!, JSON.stringify({ mode: "off" }));
  const hooks: Record<string, (event: unknown, ctx: unknown) => unknown> = {};
  let status: string | undefined = "stale";
  const plugin = await loadPlugin();
  plugin({
    registerProvider: () => { },
    on: (name: string, handler: (event: unknown, ctx: unknown) => unknown) => {
      hooks[name] = handler;
    },
    registerCommand: () => { },
    getThinkingLevel: () => "high",
  } as never);
  await hooks.session_start({}, {
    hasUI: true,
    ui: { setStatus: (_key: string, text: string | undefined) => { status = text; } },
    setInterval: () => 1,
    clearTimer: () => { },
  });
  expect(status).toBeUndefined();
});

test("argument completions cover every verb and display mode", async () => {
  let options: { getArgumentCompletions?: (prefix: string) => Array<{ value: string }> | null } | undefined;
  const plugin = await loadPlugin();
  plugin({
    registerProvider: () => { },
    on: () => { },
    registerCommand: (_name: string, value: typeof options) => {
      options = value;
    },
    getThinkingLevel: () => "high",
  } as never);
  const values = (prefix: string) => (options!.getArgumentCompletions!(prefix) ?? []).map((item) => item.value);
  expect(values("")).toEqual(["status", "quota", "display", "doctor"]);
  expect(values("d")).toEqual(["display", "doctor"]);
  expect(values("display ")).toEqual(["display text", "display bar", "display off", "display ctx"]);
  expect(values("display ctx ")).toEqual(["display ctx on", "display ctx off"]);
  expect(options!.getArgumentCompletions!("display text x")).toBeNull();
});

test("bar display draws a fixed ten-cell meter with the live context size", async () => {
  writeFileSync(process.env.MISTRAL_VIBE_QUOTA!, JSON.stringify({
    usedPercent: 9.05,
    budget: 150,
    currency: "USD",
    resetAt: "2027-01-01T00:00:00Z",
    payg: false,
    fetchedAt: Date.now(),
  }));
  writeFileSync(process.env.MISTRAL_VIBE_UI!, JSON.stringify({ mode: "bar", context: true }));
  const hooks: Record<string, (event: unknown, ctx: unknown) => unknown> = {};
  let status: string | undefined;
  const plugin = await loadPlugin();
  plugin({
    registerProvider: () => { },
    on: (name: string, handler: (event: unknown, ctx: unknown) => unknown) => {
      hooks[name] = handler;
    },
    registerCommand: () => { },
    getThinkingLevel: () => "high",
  } as never);
  await hooks.session_start({}, {
    hasUI: true,
    ui: { setStatus: (_key: string, text: string) => { status = text; } },
    getContextUsage: () => ({ tokens: 12_400, contextWindow: 400_000 }),
    setInterval: () => 1,
    clearTimer: () => { },
  });
  expect(status).toBe("● 🦊 Mistral Vibe: ▉░░░░░░░░░ 9% · ctx 12.4k/400k");
  const bar = status!.split("Mistral Vibe: ")[1].split(" 9%")[0];
  expect(bar).toHaveLength(10);
});

test("outbound calls carry a deadline", async () => {
  process.env.MISTRAL_VIBE_HTTP_TIMEOUT_MS = "5";
  const signal = boundedSignal();
  await new Promise<void>((resolve) => {
    if (signal.aborted) resolve();
    else signal.addEventListener("abort", () => resolve(), { once: true });
  });
  expect(signal.aborted).toBe(true);
});

test("control-plane JSON is rejected past the byte cap before parsing", async () => {
  const body = new TextEncoder().encode(JSON.stringify({ padding: "x".repeat(MAX_CONTROL_PLANE_JSON_BYTES) }));
  const oversized = () => new Response(new ReadableStream({
    start(stream) {
      stream.enqueue(body);
      stream.close();
    },
  }), { headers: { "content-type": "application/json" } });

  await expect(readBoundedJson(oversized())).rejects.toThrow("exceeds");

  let opened = false;
  globalThis.fetch = (async (input: string | URL | Request) => {
    if (String(input).endsWith("/vibe/sign-in")) return oversized();
    throw new Error(`unexpected request: ${String(input)}`);
  }) as unknown as typeof fetch;
  await expect(browserSignIn({ onAuth: () => { opened = true; } })).rejects.toThrow("no process id");
  expect(opened).toBe(false);
});

test("a rate-limited refresh is not retried in-call, stays usable for OMP, and still caches discovery", async () => {
  const issuer = `https://issuer-${Math.random().toString(16).slice(2)}.test`;
  const local = createSigner(issuer, unitSigner.clientId);
  let discovery = 0;
  let tokens = 0;
  const scripted = (async (input: string | URL | Request) => {
    const url = String(input);
    if (url.includes(".well-known")) {
      discovery += 1;
      return json(discoveryJson(issuer));
    }
    if (url.endsWith("/jwks")) return json(local.jwks);
    if (url.endsWith("/token")) {
      tokens += 1;
      if (tokens === 1) return new Response("", { status: 429, headers: { "retry-after": "0" } });
      return json({
        id_token: local.sign({
          iss: issuer,
          aud: local.clientId,
          sub: "sub-1",
          iat: Math.floor(Date.now() / 1_000),
          exp: Math.floor(Date.now() / 1_000) + 3_600,
        }), refresh_token: "refresh-2"
      });
    }
    if (url.includes("/billing/budget")) {
      return json({
        vibe_budget: {
          usage_percentage: 1,
          initial_budget: 10,
          currency: "USD",
          reset_at: "2027-01-01T00:00:00Z",
        },
      });
    }
    throw new Error(`unexpected ${url}`);
  }) as unknown as typeof fetch;

  const credentials: PlanCredentials = {
    access: "old",
    refresh: "refresh-1",
    expires: 1,
    tenant: { organizationId: "org", workspaceId: "workspace" },
    issuer,
    clientId: local.clientId,
    audience: "https://api.mistral.ai",
    subject: "sub-1",
  };
  await expect(refreshPlan(credentials, undefined, scripted)).rejects.toThrow("REFRESH_REJECTED");
  expect(tokens).toBe(1);
  expect(discovery).toBe(1);
  await discover(issuer, { fetch: scripted });
  expect(discovery).toBe(1);
});

test("per-call shaping carries the transcript identity and call type", () => {
  const base = { metadata: { client_name: "vibe_client", call_type: "main_call" } };
  const identity = `user-turn-${"a".repeat(32)}`;
  const other = `user-turn-${"b".repeat(32)}`;
  const first = shapeRequestBody(
    { ...base, messages: [{ role: "system" }, { role: "user" }] },
    "session-1",
    "high",
    undefined,
    undefined,
    identity,
  ) as { metadata: Record<string, string> };
  expect(first.metadata.message_id).toBe(identity);
  expect(first.metadata.call_type).toBe("main_call");
  expect((first as unknown as { temperature: number }).temperature).toBe(1);
  expect(Object.hasOwn(first, "prompt_cache_key")).toBe(false);

  const toolTurn = shapeRequestBody(
    {
      ...base,
      messages: [{ role: "system" }, { role: "user" }, { role: "assistant" }, { role: "tool" }],
    },
    "session-1",
    "high",
    undefined,
    undefined,
    identity,
  ) as { metadata: Record<string, string> };
  expect(toolTurn.metadata.call_type).toBe("secondary_call");
  expect(toolTurn.metadata.message_id).toBe(identity);

  const nextTurn = shapeRequestBody(
    { ...base, messages: [{ role: "user" }, { role: "assistant" }, { role: "user" }] },
    "session-1",
    "high",
    undefined,
    undefined,
    other,
  ) as { metadata: Record<string, string> };
  expect(nextTurn.metadata.message_id).toBe(other);

  const fresh = shapeRequestBody(
    { ...base, messages: [{ role: "user" }] },
    "session-1",
  ) as { metadata: Record<string, string> };
  expect(fresh.metadata.message_id).toMatch(/^user-turn-[0-9a-f]{32}$/);
  const again = shapeRequestBody(
    { ...base, messages: [{ role: "user" }] },
    "session-1",
  ) as { metadata: Record<string, string> };
  expect(again.metadata.message_id).not.toBe(fresh.metadata.message_id);

  const replayed = shapeRequestBody(
    {
      ...base,
      messages: [
        { role: "user" },
        { role: "assistant", reasoning_content: "old reasoning" },
        { role: "tool" },
      ],
    },
    "session-1",
    "high",
    undefined,
    undefined,
    identity,
  ) as { messages: Array<Record<string, unknown>> };
  expect(replayed.messages[1].reasoning_content).toBeUndefined();
  expect(replayed.messages[1].role).toBe("assistant");
});

test("the thinking field follows the model's own levels", () => {
  const base = { metadata: { client_name: "vibe_client" }, messages: [{ role: "user" }] };
  const large = shapeRequestBody({ ...base, model: "mistral-large-4-0" }, "s", "high") as {
    reasoning_effort?: string;
    thinking?: string;
  };
  expect(large.reasoning_effort).toBe("high");
  expect(large.thinking).toBeUndefined();
  const off = shapeRequestBody({ ...base, model: "mistral-large-4-0" }, "s", "off") as {
    reasoning_effort?: string;
  };
  expect(off.reasoning_effort).toBeUndefined();
  const mediumOff = shapeRequestBody({ ...base, model: "mistral-medium-latest" }, "s", "off") as {
    reasoning_effort?: string;
  };
  expect(mediumOff.reasoning_effort).toBe("none");
  const clamped = shapeRequestBody({ ...base, model: "mistral-medium-latest" }, "s", "low") as {
    reasoning_effort?: string;
  };
  expect(clamped.reasoning_effort).toBe("high");
  expect(thinkingFor("mistral-large-4-0", "minimal")).toBe("low");
  expect(thinkingFor("mistral-large-4-0", "xhigh")).toBe("high");
  expect(thinkingFor("mistral-large-4-0", "max")).toBe("high");
  expect(thinkingFor("zai-glm-5-3", "medium")).toBe("low");
  expect(thinkingFor("zai-glm-5-3", "xhigh")).toBe("high");
  expect(thinkingFor("zai-glm-5-3", "max")).toBe("max");
  expect(thinkingFor("deepseek-v4-1-flash-1017", "minimal")).toBe("low");
  expect(thinkingFor("deepseek-v4-1-flash-1017", "medium")).toBe("low");
  expect(thinkingFor("deepseek-v4-1-flash-1017", "xhigh")).toBe("xhigh");
  const deepseekLiveMedium = shapeRequestBody(
    { ...base, model: "deepseek-v4-1-flash-1017" },
    "s",
    "medium",
    ["low", "high", "xhigh", "max"],
  ) as { reasoning_effort?: string };
  expect(deepseekLiveMedium.reasoning_effort).toBe("low");
  const deepseekLiveXhigh = shapeRequestBody(
    { ...base, model: "deepseek-v4-1-flash-1017" },
    "s",
    "xhigh",
    ["low", "high", "xhigh", "max"],
  ) as { reasoning_effort?: string };
  expect(deepseekLiveXhigh.reasoning_effort).toBe("xhigh");
  expect(thinkingFor("mistral-medium-latest", "minimal")).toBe("high");
  expect(thinkingFor("not-a-model", "high")).toBeUndefined();
});



// OMP 19.4.9 packages/catalog/src/model-thinking.ts `clampThinkingLevelForModel`:
// a level the ladder does not serve clamps down to the nearest lower tier, else
// the lowest tier. The row declares the vendor ladder only, so the host does
// this and the plugin keeps no alias table.
function hostClamp(levels: readonly string[], requested: string): string | undefined {
  const order = ["minimal", "low", "medium", "high", "xhigh", "max"];
  const at = order.indexOf(requested);
  if (at === -1) return undefined;
  let picked: string | undefined;
  for (const level of levels) {
    if (order.indexOf(level) > at) break;
    picked = level;
  }
  return picked ?? levels[0];
}

test("the row needs no effort map: the host clamps to the tier the plugin would", () => {
  for (const ladder of [
    ["low", "medium", "high"],
    ["none", "low", "high", "max"],
    ["low", "high", "xhigh", "max"],
    ["none", "high"],
  ]) {
    const levels = ladder.filter((level) => level !== "none");
    for (const level of ["minimal", "low", "medium", "high", "xhigh", "max"]) {
      expect(hostClamp(levels, level)).toBe(effortForLadder(ladder, level));
    }
    expect(hostClamp(levels, "off")).toBeUndefined();
    expect(effortForLadder(ladder, "off")).toBe(ladder.includes("none") ? "none" : undefined);
  }
});

test("strict privacy drops the machine fingerprint only", () => {
  process.env.MISTRAL_VIBE_PRIVACY = "strict";
  const shaped = shapeRequestBody(
    {
      metadata: {
        client_name: "vibe_client",
        os: "windows",
        arch: "amd64",
        os_version: "10.0",
        terminal_emulator: "windows_terminal",
        session_id: "s",
      },
      messages: [{ role: "user" }],
    },
    "session-1",
    "high",
  ) as { metadata: Record<string, string> };
  expect(shaped.metadata.os).toBeUndefined();
  expect(shaped.metadata.terminal_emulator).toBeUndefined();
  expect(shaped.metadata.session_id).toBe("session-1");
  expect(shaped.metadata.client_name).toBe("vibe_client");
});

test("pricing is the real list price, and only the free tier is zero", async () => {
  expect(REVIEWED_MODEL_COUNT).toBe(6);
  const provider = await withLiveModels("0", () => createPlanProvider());
  const models = reviewedCatalogue().models;
  const byId = new Map(models.map((model) => [model.id, model]));
  expect(provider.oauth.name).toBe("Mistral Vibe");
  expect(provider.oauth.getApiKey({ access: "key", refresh: "", expires: 1, mode: "api_key" })).toBe("key");
  expect(provider.models.map((model) => model.id)).toEqual(models.map((model) => model.id));
  expect(provider.models[0]?.compat?.extraBody?.metadata).toMatchObject({ client_name: "vibe_client" });
  expect(provider.fetchDynamicModels).toBeUndefined();
  expect(byId.get("mistral-large-4-0")?.cost).toEqual({
    input: 0.7,
    output: 2.1,
    cacheRead: 0.07,
    cacheWrite: 0,
  });
  expect(byId.get("mistral-medium-latest")?.cost.output).toBe(7.5);
  expect(byId.get("zai-glm-5-3-flash-vibe-free")?.cost.input).toBe(0);
  expect(byId.get("zai-glm-5-3")?.maxTokens).toBe(128_000);
  expect(byId.get("mistral-large-4-0")?.thinking?.efforts).toEqual(["low", "medium", "high"]);
  expect(byId.get("deepseek-v4-1-flash-1017")?.thinking?.efforts).toEqual(["low", "high", "xhigh", "max"]);
  expect(byId.get("mistral-large-4-0")?.thinking).not.toHaveProperty("effortMap");
  for (const model of models) {
    if (model.id !== "zai-glm-5-3-flash-vibe-free") {
      expect(model.cost.input).toBeGreaterThan(0);
      expect(model.cost.output).toBeGreaterThan(0);
    }
    expect(model.reasoning).toBe(true);
    expect(model.compat?.maxTokensField).toBe("max_tokens");
    expect(model.compat?.supportsStore).toBe(false);
    expect(model.compat?.thinkingFormat).toBe("openai");
    expect(model.compat?.supportsReasoningEffort).toBe(true);
    expect(model.compat?.mistralReasoningContentParts).toBe(true);
  }
});

test("the proxy catalogue mirrors the reviewed enrichment", () => {
  const models = reviewedCatalogue().models;
  expect(PROXY_CATALOG).toHaveLength(models.length);
  for (const proxy of PROXY_CATALOG) {
    const extension = models.find((model) => model.id === proxy.id)!;
    expect(extension).toBeDefined();
    expect(proxy.name).toBe(extension.name);
    expect(proxy.contextWindow).toBe(extension.contextWindow);
    expect(proxy.vision).toBe(extension.input.includes("image"));
    expect(proxy.reasoning.filter((level) => level !== "none")).toEqual(
      extension.thinking?.efforts,
    );
    expect(effectiveMaxOutput(proxy)).toBe(proxy.maxOutput);
    if (proxy.maxOutput !== undefined) expect(effectiveMaxOutput(proxy)).toBe(extension.maxTokens);
    expect(proxy.pricing).toEqual({
      input: extension.cost.input,
      output: extension.cost.output,
      cache_read: extension.cost.cacheRead,
      cache_write: extension.cost.cacheWrite,
    });
  }
});

const liveEntry = (over: Record<string, unknown> = {}) => ({
  id: "mistral-large-4-0",
  label: "Mistral Large 4",
  max_context_length: 1_048_576,
  parameters: { reasoning: ["low", "medium", "high"] },
  capabilities: { function_calling: true, vision: true },
  ...over,
});

/** The single row live mode registers, as the host hands it to modifyModels. */
const bootstrapRow = () => ({
  provider: PLAN_PROVIDER_ID,
  id: BOOTSTRAP_MODEL_ID,
  name: "bootstrap",
  input: ["text"],
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
  reasoning: false,
});

function catalogueResponse(payload: unknown, status = 200): typeof fetch {
  return (async () =>
    new Response(JSON.stringify(payload), {
      status,
      headers: { "content-type": "application/json" },
    })) as unknown as typeof fetch;
}

test("a live catalogue payload is parsed at the boundary", () => {
  expect(parseCataloguePayload({ models: [] })).toEqual([]);
  expect(parseCataloguePayload({})).toBeNull();
  expect(parseCataloguePayload({ models: {} })).toBeNull();
  expect(parseCataloguePayload([])).toBeNull();
  expect(parseCataloguePayload(null)).toBeNull();

  const parsed = parseCataloguePayload({
    models: [
      liveEntry(),
      liveEntry({ id: "no-tools", capabilities: { function_calling: false } }),
      liveEntry({ id: "other-host", provider: "acme" }),
      liveEntry({ id: "locked", requires: { kind: "higher_plan" } }),
      liveEntry({ id: "next-model", label: "Next", max_context_length: null, parameters: {} }),
    ],
  });
  expect(parsed?.map((entry) => entry.id)).toEqual(["mistral-large-4-0", "next-model"]);
  expect(parsed?.[1]).toEqual({
    id: "next-model",
    name: "Next",
    contextWindow: undefined,
    vision: true,
    reasoning: undefined,
  });
});

test("a malformed row is skipped, and only an all-malformed payload fails", () => {
  // Every row unreadable is schema drift: the fetch fails and the reviewed
  // floor stands in, rather than publishing an empty roster.
  expect(parseCataloguePayload({ models: [null] })).toBeNull();
  expect(parseCataloguePayload({ models: [{ id: "bad id", label: "Bad" }] })).toBeNull();
  expect(parseCataloguePayload({ models: [liveEntry({ label: "" })] })).toBeNull();
  expect(parseCataloguePayload({ models: [liveEntry({ max_context_length: "huge" })] })).toBeNull();
  expect(parseCataloguePayload({ models: [liveEntry({ capabilities: "yes" })] })).toBeNull();
  // Valid row, not runnable here: an empty roster, not a failure.
  expect(parseCataloguePayload({ models: [liveEntry({ capabilities: null })] })).toEqual([]);
  expect(
    parseCataloguePayload({
      models: [liveEntry({ capabilities: { function_calling: false } })],
    }),
  ).toEqual([]);
  expect(parseCataloguePayload({ models: [] })).toEqual([]);
  expect(
    parseCataloguePayload({
      models: [null, liveEntry({ id: "kept", label: "Kept" })],
    }).map((entry) => entry.id),
  ).toEqual(["kept"]);
});

test("an unpriced id without a window is always registered", () => {
  const snapshot = catalogueFromLive([{ id: "brand-new-model", name: "Brand New", vision: false }]);
  expect(snapshot.ids).toEqual(["brand-new-model"]);
  expect(snapshot.models[0]).toMatchObject({
    id: "brand-new-model",
    cost: { input: 0, output: 0 },
    maxTokens: null,
    pricingStatus: "unknown",
  });
  expect(snapshot.models[0]?.contextWindow).toBeNull();
  expect(
    shapeRequestBody(
      { metadata: { client_name: "vibe_client" }, messages: [{ role: "user" }], model: "brand-new-model" },
      "session",
    ),
  ).toBeDefined();
});

test("live membership is the roster, not the reviewed table", () => {
  const reviewed = catalogueFromLive([
    { id: "mistral-large-4-0", name: "Large", contextWindow: 500_000, vision: false, reasoning: ["low", "max"] },
    { id: "brand-new-model", name: "Brand New", contextWindow: 200_000, vision: true },
    { id: "no-window", name: "No Window", vision: false },
  ]);
  expect(reviewed.ids).toEqual(["mistral-large-4-0", "brand-new-model", "no-window"]);

  const large = reviewed.models[0]!;
  expect(large.cost).toEqual({ input: 0.7, output: 2.1, cacheRead: 0.07, cacheWrite: 0 });
  expect(large.contextWindow).toBe(500_000);
  expect(large.input).toEqual(["text"]);
  expect(large.thinking?.efforts).toEqual(["low", "max"]);
  expect(thinkingFor("mistral-large-4-0", "medium")).toBe("medium");
  expect(
    shapeRequestBody(
      { metadata: { client_name: "vibe_client" }, messages: [{ role: "user" }], model: "mistral-large-4-0" },
      "session",
      "medium",
      ["low", "max"],
    ),
  ).toMatchObject({ reasoning_effort: "low" });

  expect(catalogueFromLive([]).models).toEqual([]);
});

test("zero rates with explicit unknown are the missing-price representation", () => {
  const free = reviewedCatalogue().models.find((model) => model.id === "zai-glm-5-3-flash-vibe-free");
  expect(free?.pricingStatus).toBe("free");
  expect(reviewedCatalogue().models.find((model) => model.id === "mistral-large-4-0")?.pricingStatus)
    .toBeUndefined();

  const live: Array<{ id: string; name: string; contextWindow: number; vision: boolean }> = [
    { id: "brand-new-model", name: "Brand New", contextWindow: 200_000, vision: false },
  ];
  expect(catalogueFromLive(live).models[0]).toMatchObject({
    id: "brand-new-model",
    contextWindow: 200_000,
    cost: { input: 0, output: 0 },
    maxTokens: null,
    pricingStatus: "unknown",
    reasoning: false,
  });
});

test("concurrent discovery ladders stay with their own rows", async () => {
  const pending: Array<(response: Response) => void> = [];
  const fetchImpl = (() =>
    new Promise<Response>((resolve) => {
      pending.push(resolve);
    })) as unknown as typeof fetch;
  const response = (reasoning: string[]) =>
    new Response(JSON.stringify({ models: [liveEntry({ parameters: { reasoning } })] }), {
      status: 200,
      headers: { "content-type": "application/json" },
    });

  const a = fetchLiveCatalogue("key-ladder-a", {}, fetchImpl);
  const b = fetchLiveCatalogue("key-ladder-b", {}, fetchImpl);
  await untilFetches(pending, 2);
  pending[1]!(response(["high"]));
  await b;
  pending[0]!(response(["low"]));
  const first = await a;

  expect(first[0]?.thinking?.efforts).toEqual(["low"]);
  expect((await b)[0]?.thinking?.efforts).toEqual(["high"]);
  // The reviewed fallback is untouched by either discovery.
  expect(thinkingFor("mistral-large-4-0", "medium")).toBe("medium");
  expect(
    shapeRequestBody(
      { metadata: { client_name: "vibe_client" }, messages: [{ role: "user" }], model: "mistral-large-4-0" },
      "session",
      "medium",
      ["low"],
    ),
  ).toMatchObject({ reasoning_effort: "low" });
});

test("a body read aborted mid-stream publishes nothing", async () => {
  resetCatalogueState();
  const controller = new AbortController();
  const stream = new ReadableStream({
    start(streamController) {
      streamController.enqueue(new TextEncoder().encode('{"models":['));
    },
    pull(streamController) {
      controller.abort();
      streamController.error(new DOMException("Aborted", "AbortError"));
    },
  });
  await expect(
    fetchLiveCatalogue("key-body-abort", {}, async () => new Response(stream), controller.signal),
  ).rejects.toThrow();
  expect(catalogueStatus("key-body-abort").outcome).toBe("unavailable");
});

test("an oversized body is cut off before it is buffered whole", async () => {
  resetCatalogueState();
  const chunk = new Uint8Array(1_000_000).fill(0x20);
  const stream = new ReadableStream({
    start(controller) {
      controller.enqueue(chunk);
      controller.enqueue(chunk);
      controller.enqueue(chunk);
      controller.close();
    },
  });
  const rows = await fetchLiveCatalogue("key-oversize", {}, async () => new Response(stream));
  expect(rows.map((row) => row.id)).toEqual(REVIEWED_CATALOG.map((row) => row.id));
  expect(catalogueStatus("key-oversize").detail).toBe("oversized response");
});

test("a reply is cached under the scope captured before the request", async () => {
  let release!: (response: Response) => void;
  const pending = new Promise<Response>((resolve) => {
    release = resolve;
  });
  const request = fetchLiveCatalogue("key-scope", {}, (() => pending) as unknown as typeof fetch);
  rememberCredentialTenant("key-scope", { organizationId: "org-captured", workspaceId: "ws-captured" });
  release(
    new Response(JSON.stringify({ models: [liveEntry()] }), {
      status: 200,
      headers: { "content-type": "application/json" },
    }),
  );
  await request;

  // A different workspace for the same access token gets no cached roster.
  rememberCredentialTenant("key-scope", { organizationId: "org-other", workspaceId: "ws-other" });
  const fallback = await fetchLiveCatalogue("key-scope", {}, catalogueResponse({ error: "down" }, 500));
  expect(fallback.map((row) => row.id)).toEqual(REVIEWED_CATALOG.map((row) => row.id));
});

test("a cancelled discovery rejects without a fallback roster", async () => {
  const controller = new AbortController();
  controller.abort();
  await expect(
    fetchLiveCatalogue("key-a", {}, catalogueResponse({ models: [] }), controller.signal),
  ).rejects.toThrow();
});

test("a cancelled rejection retires nothing", async () => {
  await fetchLiveCatalogue("key-cancel-retire", {}, catalogueResponse({ models: [liveEntry()] }));
  const controller = new AbortController();
  const stream = new ReadableStream({
    cancel() {
      controller.abort();
    },
  });
  await expect(
    fetchLiveCatalogue(
      "key-cancel-retire",
      {},
      async () => new Response(stream, { status: 401 }),
      controller.signal,
    ),
  ).rejects.toThrow();
  expect(catalogueStatus("key-cancel-retire")).toMatchObject({ outcome: "live", ids: ["mistral-large-4-0"] });
  const fallback = await fetchLiveCatalogue(
    "key-cancel-retire",
    {},
    catalogueResponse({ error: "down" }, 500),
  );
  expect(fallback.map((row) => row.id)).toEqual(["mistral-large-4-0"]);
});

test("the provider hook forwards the host abort signal", async () => {
  const provider = await withLiveModels("1", () => createPlanProvider());
  const controller = new AbortController();
  const { promise, reject } = Promise.withResolvers<Response>();
  globalThis.fetch = ((_input: string | URL | Request, init?: RequestInit) => {
    init?.signal?.addEventListener("abort", () => reject(new DOMException("Aborted", "AbortError")));
    return promise;
  }) as unknown as typeof fetch;
  const pending = provider.fetchDynamicModels!("key-a", {
    apiKey: "key-a",
    baseUrl: "https://api.mistral.ai/v1",
    signal: controller.signal,
  });
  controller.abort();
  await expect(pending).rejects.toThrow();
});

test("live discovery is the default and static is explicit opt-out", async () => {
  const live = await withLiveModels(undefined, () => createPlanProvider());
  expect(live.models.map((model) => model.id)).toEqual([BOOTSTRAP_MODEL_ID]);
  expect(live.rules).toBeUndefined();
  expect(typeof live.fetchDynamicModels).toBe("function");
  expect(liveModelsEnabled({} as NodeJS.ProcessEnv)).toBe(true);
  expect(liveModelsEnabled({ MISTRAL_VIBE_LIVE_MODELS: "0" } as NodeJS.ProcessEnv)).toBe(false);

  const staticProvider = await withLiveModels("0", () => createPlanProvider());
  expect(staticProvider.rules).toEqual({ "pricing-status": "free" });
  expect(staticProvider.fetchDynamicModels).toBeUndefined();
});

test("live projection replaces a provider-keyed host cache with the current credential's roster", async () => {
  await fetchLiveCatalogue(
    "scoped-key-b",
    {},
    catalogueResponse({ models: [liveEntry({ id: "only-b", label: "B" })] }),
  );
  const provider = await withLiveModels("1", () => createPlanProvider());
  const hostRows = [
    {
      provider: "anthropic",
      id: "claude-other",
      name: "Other provider",
      input: ["text"],
      cost: { input: 1, output: 2, cacheRead: 0, cacheWrite: 0 },
      reasoning: false,
    },
    {
      provider: PLAN_PROVIDER_ID,
      id: BOOTSTRAP_MODEL_ID,
      name: "bootstrap",
      input: ["text"],
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      reasoning: false,
    },
    {
      provider: PLAN_PROVIDER_ID,
      id: "only-a",
      name: "A",
      input: ["text"],
      cost: { input: 0.1, output: 0.2, cacheRead: 0, cacheWrite: 0 },
      reasoning: false,
    },
  ];
  const projected = provider.oauth.modifyModels!(hostRows, {
    access: "scoped-key-b",
    refresh: "",
    expires: Number.MAX_SAFE_INTEGER,
    mode: "api_key",
  });
  expect(projected.map((row) => row.id)).toEqual(["claude-other", "only-b"]);
});

test("the projection scopes by the fetch's tenant, not the credential shape", async () => {
  await fetchLiveCatalogue(
    "key-scope-source",
    {},
    catalogueResponse({ models: [liveEntry({ id: "only-scoped", label: "Scoped" })] }),
  );
  const provider = await withLiveModels("1", () => createPlanProvider());
  // The credential carries a tenant the discovery memo never saw. Both paths
  // must still resolve the same scope, or the projection loses the live rows.
  const projected = provider.oauth.modifyModels!([bootstrapRow()], {
    access: "key-scope-source",
    refresh: "",
    expires: Number.MAX_SAFE_INTEGER,
    mode: "api_key",
    tenant: { organizationId: "org-credential", workspaceId: "ws-credential" },
  });
  expect(projected.map((row) => row.id)).toEqual(["only-scoped"]);
});

test("a live fetch with an unwritable cache projects the reviewed floor", async () => {
  const blocker = join(cacheDir, "not-a-dir");
  writeFileSync(blocker, "");
  process.env.MISTRAL_VIBE_CATALOG = join(blocker, "catalog.json");
  const live = await fetchLiveCatalogue(
    "key-unwritable",
    {},
    catalogueResponse({ models: [liveEntry({ id: "only-live", label: "Live" })] }),
  );
  expect(live.map((row) => row.id)).toEqual(["only-live"]);

  const provider = await withLiveModels("1", () => createPlanProvider());
  const projected = provider.oauth.modifyModels!([bootstrapRow()], apiKeyCredential("key-unwritable"));
  // The trade-off: the host's fresh rows are discarded for one projection
  // rather than risk serving another account's provider-keyed cache.
  expect(projected.map((row) => row.id)).toEqual(REVIEWED_CATALOG.map((row) => row.id));
});

test("the modifier restamps zero-rate pricing and drops the bootstrap sentinel", () => {
  const free = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
  const rows = [
    { provider: "other", id: "other-free", cost: free },
    { provider: PLAN_PROVIDER_ID, id: "zai-glm-5-3-flash-vibe-free", cost: free },
    {
      provider: PLAN_PROVIDER_ID,
      id: "mistral-large-4-0",
      cost: { input: 0.7, output: 2.1, cacheRead: 0.07, cacheWrite: 0 },
    },
    { provider: PLAN_PROVIDER_ID, id: "brand-new-model", cost: free, maxTokens: 16384, contextWindow: 128000 },
    { provider: PLAN_PROVIDER_ID, id: BOOTSTRAP_MODEL_ID, cost: free },
  ];
  const projected = projectPlanModels(rows);
  expect(projected.map((row) => row.id)).toEqual([
    "other-free",
    "zai-glm-5-3-flash-vibe-free",
    "mistral-large-4-0",
    "brand-new-model",
  ]);
  expect(projected[0]?.pricingStatus).toBeUndefined();
  expect(projected[1]?.pricingStatus).toBe("free");
  expect(projected[2]?.pricingStatus).toBeUndefined();
  expect(projected[3]?.pricingStatus).toBe("unknown");
  expect(projected[3]?.maxTokens).toBeNull();
  expect(projected[3]?.contextWindow).toBe(128000);
  // The projection must not mutate the host's snapshot.
  expect(rows[1]?.pricingStatus).toBeUndefined();
});

test("interleaved discoveries report only their own credential outcomes", async () => {
  resetCatalogueState();
  const pending: Array<(response: Response) => void> = [];
  const fetchImpl = (() =>
    new Promise<Response>((resolve) => {
      pending.push(resolve);
    })) as unknown as typeof fetch;
  const live = () =>
    new Response(JSON.stringify({ models: [liveEntry()] }), {
      status: 200,
      headers: { "content-type": "application/json" },
    });

  const a = fetchLiveCatalogue("status-key-a", {}, fetchImpl);
  const b = fetchLiveCatalogue("status-key-b", {}, fetchImpl);
  await untilFetches(pending, 2);
  pending[1]!(live());
  await b;
  expect(catalogueStatus("status-key-a").outcome).toBe("unavailable");
  pending[0]!(new Response(JSON.stringify({ error: "down" }), { status: 500 }));
  await a;
  expect(catalogueStatus("status-key-a")).toMatchObject({ outcome: "fallback-reviewed", detail: "HTTP 500" });
  expect(catalogueStatus("status-key-b")).toMatchObject({ outcome: "live", ids: ["mistral-large-4-0"] });
});

test("a slower older discovery cannot overwrite the newer roster", async () => {
  const pending: Array<(response: Response) => void> = [];
  const fetchImpl = (() => {
    const { promise, resolve } = Promise.withResolvers<Response>();
    pending.push(resolve);
    return promise;
  }) as unknown as typeof fetch;
  const roster = (id: string, label: string) =>
    new Response(JSON.stringify({ models: [liveEntry({ id, label })] }), {
      status: 200,
      headers: { "content-type": "application/json" },
    });

  const older = fetchLiveCatalogue("key-order", {}, fetchImpl);
  const newer = fetchLiveCatalogue("key-order", {}, fetchImpl);
  await untilFetches(pending, 2);
  pending[1]!(roster("newer-model", "Newer"));
  expect((await newer).map((row) => row.id)).toEqual(["newer-model"]);
  pending[0]!(roster("older-model", "Older"));
  expect((await older).map((row) => row.id)).toEqual(["older-model"]);
  expect(catalogueStatus("key-order")).toMatchObject({ outcome: "live", ids: ["newer-model"] });

  const fallback = await fetchLiveCatalogue("key-order", {}, catalogueResponse({ error: "down" }, 500));
  expect(fallback.map((row) => row.id)).toEqual(["newer-model"]);
  expect(catalogueStatus("key-order").outcome).toBe("fallback-live");
});

test("a rejection retires rosters an older attempt could still publish", async () => {
  const pending: Array<(response: Response) => void> = [];
  const fetchImpl = (() => {
    const { promise, resolve } = Promise.withResolvers<Response>();
    pending.push(resolve);
    return promise;
  }) as unknown as typeof fetch;

  const older = fetchLiveCatalogue("key-order-reject", {}, fetchImpl);
  const newer = fetchLiveCatalogue("key-order-reject", {}, fetchImpl);
  await untilFetches(pending, 2);
  pending[1]!(new Response(JSON.stringify({ detail: "no" }), { status: 401 }));
  expect(await newer).toEqual([]);
  expect(catalogueStatus("key-order-reject").outcome).toBe("auth-rejected");
  pending[0]!(
    new Response(JSON.stringify({ models: [liveEntry({ id: "older-model", label: "Older" })] }), {
      status: 200,
    }),
  );
  // The older reply may still answer its own caller, but it cannot resurrect
  // ids the newer rejection retired.
  expect((await older).map((row) => row.id)).toEqual(["older-model"]);
  expect(catalogueStatus("key-order-reject").outcome).toBe("auth-rejected");

  // The rejection is a persisted tombstone, not a healthy empty roster.
  const file = readdirSync(cacheDir).find((name) => name.startsWith("catalog.json.") && name.endsWith(".json"))!;
  expect(JSON.parse(readFileSync(join(cacheDir, file), "utf8"))).toMatchObject({ rejected: true, entries: [] });

  const fallback = await fetchLiveCatalogue("key-order-reject", {}, catalogueResponse({ error: "down" }, 500));
  expect(fallback.map((row) => row.id)).toEqual(REVIEWED_CATALOG.map((row) => row.id));
  expect(catalogueStatus("key-order-reject").outcome).toBe("fallback-reviewed");
});

test("a stale rejection keeps a newer success and its roster", async () => {
  const pending: Array<(response: Response) => void> = [];
  const fetchImpl = (() => {
    const { promise, resolve } = Promise.withResolvers<Response>();
    pending.push(resolve);
    return promise;
  }) as unknown as typeof fetch;

  const rejected = fetchLiveCatalogue("key-stale-reject", {}, fetchImpl);
  const succeeded = fetchLiveCatalogue("key-stale-reject", {}, fetchImpl);
  await untilFetches(pending, 2);
  pending[1]!(
    new Response(JSON.stringify({ models: [liveEntry({ id: "newer-model", label: "Newer" })] }), {
      status: 200,
    }),
  );
  expect((await succeeded).map((row) => row.id)).toEqual(["newer-model"]);
  pending[0]!(new Response(JSON.stringify({ detail: "no" }), { status: 401 }));
  await rejected;
  // The newer success is authoritative, so the older rejection must not undo it.
  expect((await fetchLiveCatalogue("key-stale-reject", {}, catalogueResponse({ error: "down" }, 500)))
    .map((row) => row.id)).toEqual(["newer-model"]);
  expect(catalogueStatus("key-stale-reject").outcome).toBe("fallback-live");
});

test("a stored roster entry is revalidated at the boundary", async () => {
  await fetchLiveCatalogue("key-tamper", {}, catalogueResponse({ models: [liveEntry()] }));
  const file = readdirSync(cacheDir).find((name) => name.startsWith("catalog.json.") && name.endsWith(".json"))!;
  const path = join(cacheDir, file);
  const stored = JSON.parse(readFileSync(path, "utf8")) as { entries: Array<Record<string, unknown>> };
  stored.entries[0]!.id = "bad id";
  writeFileSync(path, JSON.stringify(stored));

  const fallback = await fetchLiveCatalogue("key-tamper", {}, catalogueResponse({ error: "down" }, 500));
  expect(fallback.map((row) => row.id)).toEqual(REVIEWED_CATALOG.map((row) => row.id));
  expect(catalogueStatus("key-tamper").outcome).toBe("fallback-reviewed");
});

test("a stored roster older than Vibe's 30-day cache is ignored", async () => {
  await fetchLiveCatalogue("key-stale", {}, catalogueResponse({ models: [liveEntry()] }));
  const file = readdirSync(cacheDir).find((name) => name.startsWith("catalog.json.") && name.endsWith(".json"))!;
  const path = join(cacheDir, file);
  const stored = JSON.parse(readFileSync(path, "utf8")) as { at: number };
  stored.at = Date.now() - 31 * 24 * 60 * 60 * 1000;
  writeFileSync(path, JSON.stringify(stored));

  const fallback = await fetchLiveCatalogue("key-stale", {}, catalogueResponse({ error: "down" }, 500));
  expect(fallback.map((row) => row.id)).toEqual(REVIEWED_CATALOG.map((row) => row.id));
  expect(catalogueStatus("key-stale").outcome).toBe("fallback-reviewed");
});

test("a stored roster stamped in the future is ignored", async () => {
  await fetchLiveCatalogue("key-future", {}, catalogueResponse({ models: [liveEntry()] }));
  const file = readdirSync(cacheDir).find((name) => name.startsWith("catalog.json.") && name.endsWith(".json"))!;
  const path = join(cacheDir, file);
  const stored = JSON.parse(readFileSync(path, "utf8")) as { at: number };
  stored.at = Date.now() + 365 * 24 * 60 * 60 * 1000;
  writeFileSync(path, JSON.stringify(stored));

  const fallback = await fetchLiveCatalogue("key-future", {}, catalogueResponse({ error: "down" }, 500));
  expect(fallback.map((row) => row.id)).toEqual(REVIEWED_CATALOG.map((row) => row.id));
  expect(catalogueStatus("key-future").outcome).toBe("fallback-reviewed");
});

test("an authoritative empty roster remains empty during a transport failure", async () => {
  await fetchLiveCatalogue("key-empty-cache", {}, catalogueResponse({ models: [] }));
  expect(catalogueStatus("key-empty-cache")).toMatchObject({ outcome: "empty", ids: [] });

  const fallback = await fetchLiveCatalogue("key-empty-cache", {}, catalogueResponse({ error: "down" }, 500));
  expect(fallback).toEqual([]);
  expect(catalogueStatus("key-empty-cache")).toMatchObject({ outcome: "fallback-live", detail: "HTTP 500", ids: [] });
});

test("a successful empty roster is membership; a legacy empty file is not", async () => {
  // 0.3.0 wrote `{entries: []}` on a transient rejection, so an unmarked empty
  // list must not empty the picker after an upgrade.
  await fetchLiveCatalogue("key-empty-shape", {}, catalogueResponse({ models: [liveEntry()] }));
  const file = readdirSync(cacheDir).find((name) => name.startsWith("catalog.json.") && name.endsWith(".json"))!;
  const path = join(cacheDir, file);
  writeFileSync(path, JSON.stringify({ at: Date.now(), entries: [] }));
  const provider = await withLiveModels("1", () => createPlanProvider());
  const legacy = provider.oauth.modifyModels!([bootstrapRow()], apiKeyCredential("key-empty-shape"));
  expect(legacy.map((row) => row.id)).toEqual(REVIEWED_CATALOG.map((row) => row.id));

  await fetchLiveCatalogue("key-empty-shape", {}, catalogueResponse({ models: [] }));
  expect(JSON.parse(readFileSync(path, "utf8"))).toMatchObject({ empty: true, entries: [] });
  const empty = provider.oauth.modifyModels!([bootstrapRow()], apiKeyCredential("key-empty-shape"));
  expect(empty.map((row) => row.id)).toEqual([]);
});

test("a roster write is atomic and a runaway payload is capped", async () => {
  await fetchLiveCatalogue("key-atomic", {}, catalogueResponse({ models: [liveEntry()] }));
  expect(readdirSync(cacheDir).filter((name) => name.endsWith(".tmp"))).toEqual([]);

  const models = Array.from({ length: 300 }, (_, index) => liveEntry({ id: `model-${index}`, label: `Model ${index}` }));
  const parsed = parseCataloguePayload({ models });
  expect(parsed).toHaveLength(256);
});

test("a catalogue whose rows are all unreadable is a failure, not an empty answer", async () => {
  expect(parseCataloguePayload({ models: [null, { id: "" }] })).toBeNull();
  const fallback = await fetchLiveCatalogue("key-schema-drift", {}, catalogueResponse({ models: [null] }));
  expect(fallback.map((row) => row.id)).toEqual(REVIEWED_CATALOG.map((row) => row.id));
  expect(catalogueStatus("key-schema-drift").outcome).toBe("fallback-reviewed");
});

test("a projected row does not inherit the template's planning state", async () => {
  const provider = await withLiveModels("1", () => createPlanProvider());
  const template = {
    ...bootstrapRow(),
    tokenizer: "o200k",
    promptCache: { read: 1 },
    promptCacheConfig: {},
    maxContextWindow: 2_000_000,
    omitMaxOutputTokens: true,
    headers: { "x-other": "1" },
    resolveHeaders: () => ({ "x-other": "1" }),
  };
  const projected = provider.oauth.modifyModels!([template], apiKeyCredential("key-template"));
  expect(projected.length).toBeGreaterThan(0);
  for (const row of projected) {
    for (const key of [
      "tokenizer",
      "promptCache",
      "promptCacheConfig",
      "maxContextWindow",
      "omitMaxOutputTokens",
      "resolveHeaders",
    ]) {
      expect(row).not.toHaveProperty(key);
    }
    expect(row.headers).toEqual(provider.headers);
    expect(row.headers).not.toHaveProperty("x-other");
  }
});

test("an attempt holding an older durable generation cannot replace the roster", async () => {
  const key = "key-cross-process";
  await fetchLiveCatalogue(key, {}, catalogueResponse({ models: [liveEntry({ id: "kept", label: "Kept" })] }));

  const pending: Array<(response: Response) => void> = [];
  const slow = (async () => {
    const { promise, resolve } = Promise.withResolvers<Response>();
    pending.push(resolve);
    return promise;
  }) as unknown as typeof fetch;
  // This attempt allocated its generation before the later write landed.
  const older = fetchLiveCatalogue(key, {}, slow);

  await fetchLiveCatalogue(key, {}, catalogueResponse({ models: [liveEntry({ id: "kept", label: "Kept" })] }));
  pending[0]!(new Response(JSON.stringify({ models: [liveEntry({ id: "late", label: "Late" })] }), {
    status: 200,
  }));
  await older;

  expect(readScopedRoster(key)?.entries.map((entry) => entry.id)).toEqual(["kept"]);
});

test("device login reports cancellation instead of a generic failure", async () => {
  const controller = new AbortController();
  controller.abort();
  const send = (async () => {
    throw new Error("unreachable");
  }) as unknown as typeof fetch;
  const result = await startDeviceLogin({ fetch: send, signal: controller.signal });
  expect(result).toMatchObject({ status: "failed", detail: "sign-in cancelled" });
});

test("rotation cache files stay bounded", () => {
  const dir = mkdtempSync(join(tmpdir(), "vibe-prune-"));
  try {
    const hash = (index: number) => index.toString(16).padStart(64, "0");
    for (let index = 0; index < 10; index += 1) {
      const file = join(dir, `catalog.json.${hash(index)}.json`);
      writeFileSync(file, "{}");
      utimesSync(file, new Date(2026, 0, 1, 0, index), new Date(2026, 0, 1, 0, index));
    }
    pruneCacheSiblings(join(dir, `catalog.json.${hash(9)}.json`));
    expect(readdirSync(dir).length).toBe(8);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("device login reports which step failed", async () => {
  const send = (async () => {
    throw new Error("synthetic discovery down");
  }) as unknown as typeof fetch;
  const result = await startDeviceLogin({ fetch: send });
  expect(result.status).toBe("failed");
  expect(result.detail).toBe("OIDC discovery did not answer");
});

// 100 scopes exceed the 64-entry bound; Windows CI measured 5.3 s.
test("discovery bookkeeping stays bounded across rotations", async () => {
  for (let index = 0; index < 100; index += 1) {
    await fetchLiveCatalogue(`rotate-${index}`, {}, catalogueResponse({ models: [liveEntry()] }));
  }
  expect(catalogueBookkeepingSize()).toBeLessThanOrEqual(64);
}, 30_000);

test("the declared ladder keeps OMP's vocabulary in ascending order", () => {
  const payload = {
    models: [
      liveEntry({ parameters: { reasoning: ["HIGH", "bogus", "low", "xhigh", "low"] } }),
    ],
  };
  expect(parseCataloguePayload(payload)?.[0]?.reasoning).toEqual(["low", "high", "xhigh"]);
  expect(
    parseCataloguePayload({ models: [liveEntry({ parameters: { reasoning: ["standard", "turbo"] } })] })?.[0]
      ?.reasoning,
  ).toBeUndefined();
});

test("a live fetch reports success, empty, and failure distinctly", async () => {
  const url = "https://api.mistral.ai/v1/model-catalog?surface=vibe-code";
  const seen: Array<{ url: string; authorization?: string }> = [];
  const ok = (async (input: string | URL | Request, init?: RequestInit) => {
    seen.push({ url: String(input), authorization: new Headers(init?.headers).get("authorization") ?? undefined });
    return new Response(JSON.stringify({ models: [liveEntry()] }), { status: 200 });
  }) as unknown as typeof fetch;

  const rows = await fetchLiveCatalogue("key-a", {}, ok);
  expect(rows.map((row) => row.id)).toEqual(["mistral-large-4-0"]);
  expect(seen[0]).toEqual({ url, authorization: "Bearer key-a" });
  expect(catalogueStatus("key-a").outcome).toBe("live");

  const empty = await fetchLiveCatalogue("key-a", {}, catalogueResponse({ models: [] }));
  expect(empty).toEqual([]);
  expect(catalogueStatus("key-a").outcome).toBe("empty");

  const missing = await fetchLiveCatalogue(undefined, {}, catalogueResponse({ models: [] }));
  expect(missing).toEqual([]);
  expect(catalogueStatus().outcome).toBe("missing-credential");

  const rejected = await fetchLiveCatalogue("key-a", {}, catalogueResponse({ detail: "no" }, 401));
  expect(rejected).toEqual([]);
  expect(catalogueStatus("key-a").outcome).toBe("auth-rejected");
});

test("a failed refresh keeps this credential's last live roster", async () => {
  const live = catalogueResponse({ models: [liveEntry()] });
  await fetchLiveCatalogue("key-a", {}, live);
  expect(catalogueStatus("key-a").outcome).toBe("live");

  const fallback = await fetchLiveCatalogue("key-a", {}, catalogueResponse({ error: "boom" }, 500));
  expect(fallback.map((row) => row.id)).toEqual(["mistral-large-4-0"]);
  expect(catalogueStatus("key-a")).toMatchObject({ outcome: "fallback-live", detail: "HTTP 500" });

  // Another credential never inherits the first credential's roster.
  const switched = await fetchLiveCatalogue("key-b", {}, catalogueResponse({ error: "boom" }, 500));
  expect(switched.map((row) => row.id)).toEqual(REVIEWED_CATALOG.map((row) => row.id));
  expect(catalogueStatus("key-b").outcome).toBe("fallback-reviewed");

  const malformed = await fetchLiveCatalogue("key-b", {}, catalogueResponse({ nope: true }));
  expect(malformed.map((row) => row.id)).toEqual(REVIEWED_CATALOG.map((row) => row.id));
  expect(catalogueStatus("key-b").detail).toBe("not a catalogue");
});

test("a rejected credential retires its stored roster", async () => {
  await fetchLiveCatalogue("key-revoked", {}, catalogueResponse({ models: [liveEntry()] }));
  expect(catalogueStatus("key-revoked").outcome).toBe("live");

  const rejected = await fetchLiveCatalogue("key-revoked", {}, catalogueResponse({ detail: "no" }, 401));
  expect(rejected).toEqual([]);
  expect(catalogueStatus("key-revoked").outcome).toBe("auth-rejected");

  // The tombstone is not membership: the picker gets the reviewed floor.
  const provider = await withLiveModels("1", () => createPlanProvider());
  const projected = provider.oauth.modifyModels!([bootstrapRow()], apiKeyCredential("key-revoked"));
  expect(projected.map((row) => row.id)).toEqual(REVIEWED_CATALOG.map((row) => row.id));

  // A later failure must not resurrect the rejected credential's roster; the
  // tombstone is not membership, so the reviewed floor stands in.
  const fallback = await fetchLiveCatalogue("key-revoked", {}, catalogueResponse({ error: "down" }, 500));
  expect(fallback.map((row) => row.id)).toEqual(REVIEWED_CATALOG.map((row) => row.id));
  expect(catalogueStatus("key-revoked").outcome).toBe("fallback-reviewed");
});

test("catalogue requests carry only the selected credential's tenant", async () => {
  rememberCredentialTenant("key-tenant", { organizationId: "org-a", workspaceId: "ws-a" });
  const seen: Array<Record<string, string>> = [];
  const capture = (async (_input: string | URL | Request, init?: RequestInit) => {
    seen.push(Object.fromEntries(new Headers(init?.headers)));
    return new Response(JSON.stringify({ models: [] }), { status: 200 });
  }) as unknown as typeof fetch;

  await fetchLiveCatalogue("key-tenant", {}, capture);
  await fetchLiveCatalogue("key-plain", {}, capture);
  expect(seen[0]).toMatchObject({
    authorization: "Bearer key-tenant",
    "x-external-organization-id": "org-a",
    "x-external-workspace-id": "ws-a",
  });
  expect(seen[1]).not.toHaveProperty("x-external-organization-id");
  expect(seen[1]).not.toHaveProperty("x-external-workspace-id");
});

test("the picker never borrows a sibling roster in the same workspace", async () => {
  const tenant = { organizationId: "same-org", workspaceId: "same-workspace" };
  rememberCredentialTenant("seat-b", tenant);
  await fetchLiveCatalogue("seat-b", {}, catalogueResponse({ models: [liveEntry({ id: "seat-b-only" })] }));
  const provider = await withLiveModels("1", () => createPlanProvider());
  const rows = provider.oauth.modifyModels!([bootstrapRow()], { access: "seat-a", refresh: "grant-a", expires: 1, tenant });
  expect(rows.map((row) => row.id)).toEqual(REVIEWED_CATALOG.map((row) => row.id));
});

test("status distinguishes the session's selected roster from the global picker", async () => {
  await fetchLiveCatalogue("key-a", {}, catalogueResponse({ models: [liveEntry()] }));
  await fetchLiveCatalogue("key-uncached", {}, catalogueResponse({ error: "boom" }, 503));
  const registered: Record<string, { handler: (args: string, ctx: unknown) => Promise<string> }> = {};
  const plugin = await loadPlugin();
  plugin({
    registerProvider: () => { },
    on: () => { },
    registerCommand: (name: string, def: { handler: (a: string, c: unknown) => Promise<string> }) => {
      registered[name] = def;
    },
  } as never);

  const live = await registered["mistral-vibe"].handler("status", {
    hasUI: false,
    ui: {},
    modelRegistry: { getApiKeyWithCredentialForProvider: async () => ({ apiKey: "key-a", credentialId: 1 }) },
    models: { list: () => REVIEWED_CATALOG.map((row) => ({ provider: PLAN_PROVIDER_ID, id: row.id })) },
  });
  expect(live).toContain("1 models · live");
  expect(live).toMatch(/Global picker\s*│ 6 models/);
  expect(live).not.toContain("HTTP 503");
  const fallback = await registered["mistral-vibe"].handler("status", {
    hasUI: false,
    ui: {},
    modelRegistry: { getApiKeyWithCredentialForProvider: async () => ({ apiKey: "key-uncached", credentialId: 2 }) },
    models: { list: () => [{ provider: PLAN_PROVIDER_ID, id: "mistral-large-4-0" }] },
  });
  expect(fallback).toContain("6 models · reviewed fallback");
  expect(fallback).toContain("HTTP 503");
  expect(fallback).not.toContain("6 models · live");
});

test("the risk gate is its own prompt, then the method menu, browser first", async () => {
  globalThis.fetch = consoleFetch([]);
  const prompts: string[] = [];

  const key = await loginPlan({
    onPrompt: async (prompt) => {
      prompts.push(prompt.message);
      return prompt.riskAcknowledgement ? "yes" : prompts.length === 2 ? "4" : "";
    },
    onAuth: () => { },
  });

  expectApiKey(key, "https://console.mistral.ai-key");
  expect(prompts).toHaveLength(3);
  expect(prompts[0]).toContain("use at your own risk");
  expect(prompts[0]).toContain("Type \"yes\" to accept the risk");
  const menu = prompts[1]!;
  expect(menu).toContain(LOGIN_TEXT.methodTitle);
  const lines = menu.split("\n");
  expect(lines.filter((line) => /^─+$/.test(line))).toHaveLength(2);
  expect(lines[0]).toMatch(/^─+$/);
  const browserOidc = menu.indexOf(LOGIN_TEXT.browserOidc);
  const api = menu.indexOf(LOGIN_TEXT.apiKey);
  const device = menu.indexOf(LOGIN_TEXT.deviceCode);
  const legacy = menu.indexOf(LOGIN_TEXT.browser);
  expect(browserOidc).toBeGreaterThan(-1);
  expect(browserOidc).toBeLessThan(api);
  expect(api).toBeLessThan(device);
  expect(device).toBeLessThan(legacy);
  expect(menu).toContain("(recommended)");
  expect(prompts[2]!).toContain(LOGIN_TEXT.targetTitle);
});

test("method 2 runs the API-key login and method 3 the device grant", async () => {
  let calls = 0;
  globalThis.fetch = (async (input: string | URL | Request) => {
    calls += 1;
    const url = String(input);
    if (url.endsWith("/models")) return json({ object: "list", data: [] });
    if (url.includes("/billing/budget")) {
      return json({ vibe_budget: { usage_percentage: 5, initial_budget: 150 } });
    }
    if (url.includes("/billing/subscription")) return json({ plan_name: "pro" });
    throw new Error(`unexpected request: ${url}`);
  }) as unknown as typeof fetch;
  const answers = ["yes", "2", "pasted-key-123456"];
  expectApiKey(
    await loginPlan({ onPrompt: async () => answers.shift()!, onAuth: () => { } }),
    "pasted-key-123456",
  );
  expect(calls).toBe(3);

  const token = idToken("sub-1", 2_000_000_000);
  globalThis.fetch = scriptFetch({
    tokens: () => ({ id_token: token, refresh_token: "refresh-1", expires_in: 3_600, token_type: "Bearer" }),
  }) as unknown as typeof fetch;
  const deviceAnswers = ["yes", "3"];
  const credentials = await loginPlan({
    onPrompt: async () => deviceAnswers.shift()!,
    onDeviceCode: () => { },
    onAuth: () => { },
  });
  expect(typeof credentials).toBe("object");
  expect((credentials as PlanCredentials).access).toBe(token);
});

test("a host that refuses the method prompt keeps the configured legacy flow", async () => {
  process.env.MISTRAL_VIBE_METHOD = "browser";
  globalThis.fetch = consoleFetch([]);
  const key = await loginPlan({
    onPrompt: async (prompt) => {
      if (prompt.riskAcknowledgement) return "yes";
      throw new Error("Provider 'mistral-vibe' requires interactive prompts which are not supported in RPC mode.");
    },
    onAuth: () => { },
  });
  expectApiKey(key, "https://console.mistral.ai-key");
});

test("a cancelled prompt stops the sign-in instead of picking a flow", async () => {
  let calls = 0;
  globalThis.fetch = (async () => {
    calls += 1;
    throw new Error("network must not be reached");
  }) as unknown as typeof fetch;

  // Cancel at the gate: no method was chosen, so nothing falls back.
  await expect(
    loginPlan({
      onPrompt: async () => {
        throw new Error("Login cancelled");
      },
      onAuth: () => { },
    }),
  ).rejects.toThrow("Login cancelled");

  // Cancel at the target prompt after choosing the browser.
  await expect(
    loginPlan({
      onPrompt: async (prompt) => {
        if (prompt.riskAcknowledgement) return "yes";
        if (prompt.message.startsWith(LOGIN_TEXT.methodTitle)) return "4";
        throw new Error("Login cancelled: stdin closed");
      },
      onAuth: () => { },
    }),
  ).rejects.toThrow("Login cancelled: stdin closed");
  expect(calls).toBe(0);
});

test("a mistyped answer is not echoed back", async () => {
  const secret = "sk-live-SECRET-abc123";
  const error = await loginPlan({
    onPrompt: async (prompt) => (prompt.riskAcknowledgement ? "yes" : secret),
    onAuth: () => { },
  }).catch((caught: Error) => caught);

  expect((error as Error).message).toBe(
    "Sign-in method is not 1 (browser OIDC), 2 (API key), 3 (device code) or 4 (legacy console)",
  );
  expect((error as Error).message).not.toContain(secret);
});

test("the method prompt accepts the documented env spellings", async () => {
  globalThis.fetch = (async (input: string | URL | Request) => {
    const url = String(input);
    if (url.endsWith("/models")) return json({ object: "list", data: [] });
    if (url.includes("/billing/budget")) {
      return json({ vibe_budget: { usage_percentage: 5, initial_budget: 150 } });
    }
    throw new Error(`unexpected request: ${url}`);
  }) as unknown as typeof fetch;
  const answers = ["yes", "api_key", "spelled-key-123456"];
  expectApiKey(
    await loginPlan({ onPrompt: async () => answers.shift()!, onAuth: () => { } }),
    "spelled-key-123456",
  );

  const token = idToken("sub-1", 2_000_000_000);
  globalThis.fetch = scriptFetch({
    tokens: () => ({ id_token: token, refresh_token: "refresh-1", expires_in: 3_600, token_type: "Bearer" }),
  }) as unknown as typeof fetch;
  const deviceAnswers = ["yes", "device_code"];
  const credentials = await loginPlan({
    onPrompt: async () => deviceAnswers.shift()!,
    onDeviceCode: () => { },
    onAuth: () => { },
  });
  expect((credentials as PlanCredentials).access).toBe(token);
});

for (const value of ["0", "false", "no", "off"]) {
  test(`VIBE_CLI_OIDC_ENABLED=${value} keeps the legacy console flow`, async () => {
    process.env.VIBE_CLI_OIDC_ENABLED = value;
    globalThis.fetch = consoleFetch([]);
    const prompts: string[] = [];
    const credentials = await loginPlan({
      onPrompt: async (prompt) => {
        prompts.push(prompt.message);
        return prompt.riskAcknowledgement ? "yes" : "";
      },
      onAuth: () => { },
    });
    expectApiKey(credentials, "https://console.mistral.ai-key");
    expect(prompts).toHaveLength(2);
    expect(prompts[1]).toContain(LOGIN_TEXT.targetTitle);
  });
}

test("VIBE_CLI_OIDC_FLOW=device selects the device grant without a method prompt", async () => {
  process.env.VIBE_CLI_OIDC_FLOW = "device";
  const token = idToken("sub-1", 2_000_000_000);
  globalThis.fetch = scriptFetch({
    tokens: () => ({ id_token: token, refresh_token: "refresh-1", expires_in: 3_600, token_type: "Bearer" }),
  }) as unknown as typeof fetch;
  const prompts: string[] = [];
  const credentials = await loginPlan({
    onPrompt: async (prompt) => {
      prompts.push(prompt.message);
      return "yes";
    },
    onDeviceCode: () => { },
    onAuth: () => { },
  });
  expect((credentials as PlanCredentials).access).toBe(token);
  expect(prompts).toHaveLength(1);
});

test("MISTRAL_VIBE_METHOD picks the method without a prompt and rejects junk", async () => {
  process.env.MISTRAL_VIBE_METHOD = "device_code";
  const token = idToken("sub-1", 2_000_000_000);
  globalThis.fetch = scriptFetch({
    tokens: () => ({ id_token: token, refresh_token: "refresh-1", expires_in: 3_600, token_type: "Bearer" }),
  }) as unknown as typeof fetch;
  const asks: string[] = [];
  const credentials = await loginPlan({
    onPrompt: async (prompt) => {
      asks.push(prompt.riskAcknowledgement ? "risk" : prompt.message);
      return "yes";
    },
    onDeviceCode: () => { },
    onAuth: () => { },
  });
  expect((credentials as PlanCredentials).access).toBe(token);
  expect(asks).toEqual(["risk"]);

  process.env.MISTRAL_VIBE_METHOD = "bogus";
  await expect(
    loginPlan({ onPrompt: async () => "yes", onAuth: () => { } }),
  ).rejects.toThrow("MISTRAL_VIBE_METHOD must be browser_oidc, api_key, device_code, or browser");
});

test("the plugin registers one provider with one login entry", async () => {
  const providers: Array<{ id: string; config: { oauth?: { name?: string; login?: unknown } } }> = [];
  const plugin = await loadPlugin();
  plugin({
    registerProvider: (id: string, config: { oauth?: { name?: string; login?: unknown } }) =>
      providers.push({ id, config }),
    on: () => { },
    registerCommand: () => { },
    getThinkingLevel: () => "high",
  } as never);

  expect(providers.map((entry) => entry.id)).toEqual(["mistral-vibe"]);
  expect(providers[0].config.oauth?.name).toBe("Mistral Vibe");
  expect(typeof providers[0].config.oauth?.login).toBe("function");
});
