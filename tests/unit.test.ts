 
import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  archOf,
  createPlanApiKeyProvider,
  createPlanProvider,
  PLAN_API_KEY_PROVIDER_ID,
  PLAN_MODEL_COUNT,
  PLAN_PROVIDER_ID,
  terminalOf,
  thinkingFor,
  vibeMetadata,
} from "../extensions/lib/provider.js";
import { shapeRequestBody } from "../extensions/lib/request.js";
import { expiryOf, oidcEndpoints } from "../extensions/lib/device-auth.js";
import { logoText } from "../extensions/lib/branding.js";
import { installLoginGroup } from "../extensions/lib/login-group.js";
import { boundedSignal } from "../extensions/lib/http.js";
import {
  LOGIN_GROUP_LABELS,
  LOGIN_METHOD_NAMES,
  LOGIN_TEXT,
  loginPlan,
  planBaseUrl,
  planHeaders,
  readQuota,
  refreshPlan,
  type PlanCredentials,
} from "../extensions/lib/plan.js";

const realFetch = globalThis.fetch;
const realEnv = { ...process.env };
let cacheDir: string;

beforeEach(() => {
  cacheDir = mkdtempSync(join(tmpdir(), "mistral-vibe-"));
  process.env.MISTRAL_VIBE_TENANT = join(cacheDir, "tenant.json");
  process.env.MISTRAL_VIBE_QUOTA = join(cacheDir, "quota.json");
  process.env.MISTRAL_VIBE_UI = join(cacheDir, "ui.json");
});

afterEach(() => {
  globalThis.fetch = realFetch;
  rmSync(cacheDir, { recursive: true, force: true });
  for (const key of Object.keys(process.env)) {
    if (!(key in realEnv)) delete process.env[key];
  }
  Object.assign(process.env, realEnv);
});

/** A token the CLI and the API both read claims from; only `sub`/`exp` matter. */
function idToken(subject: string, expiresAt: number): string {
  const payload = Buffer.from(JSON.stringify({ sub: subject, exp: expiresAt })).toString(
    "base64url",
  );
  return `${Buffer.from('{"alg":"RS256"}').toString("base64url")}.${payload}.sig`;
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
      return json({
        device_authorization_endpoint: "https://auth.mistral.ai/device",
        token_endpoint: "https://auth.mistral.ai/token",
      });
    }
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
    throw new Error(`unexpected request: ${url}`);
  };
}

test("login keeps the id token as the API key and caches the tenant", async () => {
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
  });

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
  expect(JSON.parse(readFileSync(process.env.MISTRAL_VIBE_TENANT!, "utf8"))).toEqual({
    organizationId: "org-1",
    workspaceId: "ws-1",
  });
  // The provider reads the cache before any credential exists.
  expect(planHeaders()).toEqual({
    "x-external-organization-id": "org-1",
    "x-external-workspace-id": "ws-1",
  });
  // The seat meters are cached while the token is in hand.
  expect(readQuota()).toEqual({
    usedPercent: 12.5,
    budget: 150,
    currency: "USD",
    resetAt: "2027-01-01T00:00:00Z",
    payg: false,
    fetchedAt: expect.any(Number),
  });
});

test("API-key login keeps the pasted Vibe key and reads the meters without a tenant", async () => {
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
    throw new Error(`unexpected request: ${url}`);
  }) as unknown as typeof fetch;

  const progress: string[] = [];
  const prompts: Array<{ message: string; placeholder?: string; riskAcknowledgement?: boolean }> = [];
  const credentials = await loginPlan(
    {
      onPrompt: async (prompt) => {
        prompts.push(prompt);
        if (prompt.riskAcknowledgement) return "yes";
        expect(prompt.message).toBe(LOGIN_TEXT.pasteKey);
        expect(prompt.secret).toBe(true);
        return "  vibe-key-1234567890  ";
      },
      onProgress: (message) => progress.push(message),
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

  expect(credentials).toEqual({
    access: "vibe-key-1234567890",
    refresh: "",
    expires: Number.MAX_SAFE_INTEGER,
    mode: "api_key",
  });
  expect(progress).toContain(LOGIN_TEXT.keyHint);
  expect(seen.map((request) => request.url)).toEqual([
    `${planBaseUrl()}/models`,
    `${planBaseUrl()}/billing/budget`,
  ]);
  for (const request of seen) {
    expect(request.headers.get("authorization")).toBe("Bearer vibe-key-1234567890");
    expect(request.headers.get("x-external-organization-id")).toBeNull();
    expect(request.headers.get("x-external-workspace-id")).toBeNull();
  }
  expect(readQuota()).toMatchObject({ usedPercent: 12.5, budget: 150, payg: false });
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

test("risk acknowledgement gates both methods before any network or browser action", async () => {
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

  const credentials = await loginPlan({ onPrompt: async () => "yes" });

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
  const before: PlanCredentials = {
    access: idToken("sub-1", 1_000_000_000),
    refresh: "refresh-1",
    expires: 1_000_000_000,
    tenant: { organizationId: "org-1", workspaceId: "ws-1" },
  };

  const after = await refreshPlan(before);

  expect(sent?.get("grant_type")).toBe("refresh_token");
  expect(sent?.get("refresh_token")).toBe("refresh-1");
  expect(after.access).toBe(rotated);
  expect(after.refresh).toBe("refresh-2");
  expect(after.expires).toBe(2_000_100_000_000);
  expect(after.tenant).toEqual(before.tenant);
  expect(after.subject).toBeUndefined();
});

test("refresh without a credential tenant discovers one", async () => {
  globalThis.fetch = scriptFetch({
    tokens: () => ({ id_token: idToken("sub-1", 2_000_100_000), token_type: "Bearer" }),
  }) as unknown as typeof fetch;

  const after = await refreshPlan({ access: "old", refresh: "refresh-1", expires: 1 });

  expect(after.tenant).toEqual({ organizationId: "org-1", workspaceId: "ws-1" });
});

test("refresh survives OMP's refresh context in the fetch slot", async () => {
  const token = idToken("sub-1", 2_000_100_000);
  globalThis.fetch = scriptFetch({
    tokens: () => ({ id_token: token, token_type: "Bearer" }),
  }) as unknown as typeof fetch;
  const before: PlanCredentials = {
    access: "old",
    refresh: "refresh-1",
    expires: 1,
    tenant: { organizationId: "org-1", workspaceId: "ws-1" },
  };

  const after = await refreshPlan(before, undefined, "auth-recovery" as never);

  expect(after.access).toBe(token);
});

test("refresh retries a transient token-endpoint failure", async () => {
  let calls = 0;
  const token = idToken("sub-1", 2_000_000_000);
  globalThis.fetch = (async (input: string | URL | Request) => {
    const url = String(input);
    if (url.endsWith("/.well-known/openid-configuration")) {
      return json({
        device_authorization_endpoint: "https://auth.mistral.ai/device",
        token_endpoint: "https://auth.mistral.ai/token",
      });
    }
    if (url === "https://auth.mistral.ai/token") {
      calls += 1;
      return calls === 1 ? new Response("bad gateway", { status: 520 }) : json({ id_token: token, token_type: "Bearer" });
    }
    if (url.includes("/users/me/workspaces")) {
      return json({ workspaces: [{ id: "ws-1", organization_id: "org-1" }] });
    }
    if (url.includes("/billing/budget")) return json({ vibe_budget: { usage_percentage: 1 } });
    throw new Error(`unexpected request: ${url}`);
  }) as unknown as typeof fetch;
  const after = await refreshPlan({ access: "old", refresh: "refresh-1", expires: 1 });
  expect(calls).toBe(2);
  expect(after.access).toBe(token);
});

test("refresh failure names the remedy", async () => {
  globalThis.fetch = scriptFetch({
    tokens: () => ({ error: "invalid_grant" }),
  }) as unknown as typeof fetch;

  await expect(refreshPlan({ access: "old", refresh: "refresh-1", expires: 1 })).rejects.toThrow(
    "/login mistral-vibe",
  );
});

test("requests carry the Vibe client identity the seat is billed on", () => {
  const metadata = vibeMetadata();
  expect(metadata.call_source).toBe("vibe_code");
  expect(metadata.client_name).toBe("vibe_client");
  expect(metadata.agent_entrypoint).toBe("cli");
  expect(metadata.session_id).toMatch(/^[0-9a-f-]{36}$/);
  expect(metadata.message_id).toMatch(/^user-turn-[0-9a-f]{32}-1$/);
  expect(metadata.message_id).not.toBe(vibeMetadata().message_id);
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
  const registered: Record<string, { description: string; handler: (args: string, ctx: unknown) => Promise<string> }> = {};
  const plugin = (await import("../extensions/index.js")).default;
  plugin({
    registerProvider: () => {},
    on: () => {},
    registerCommand: (name: string, def: { description: string; handler: (a: string, c: unknown) => Promise<string> }) => {
      registered[name] = def;
    },
  } as never);

  const text = await registered["mistral-vibe"].handler("", {
    hasUI: false,
    ui: { notify: () => {} },
  });

  expect(text).toStartWith(logoText());
  expect(text).toContain("Mistral Vibe · status");
  expect(text).toContain("mistral-vibe · 6 models");
  expect(text).toContain("Vibe plan · 9.05% used · $13.58 / $150.00");
  expect(text).toContain("100.00% used · $15.00 cap");
  expect(text).toContain("2027/01/01");
  const status = await registered["mistral-vibe"].handler("status", {
    hasUI: false,
    ui: { notify: () => {} },
  });
  expect(status).toBe(text);
  const quota = await registered["mistral-vibe"].handler("quota", {
    hasUI: false,
    ui: { notify: () => {} },
  });
  expect(quota).toContain("$13.58/$150.00 (9.05% used) | Resets on 2027/01/01");
  await expect(registered["mistral-vibe"].handler("bogus", { hasUI: false, ui: { notify: () => {} } })).resolves.toContain(
    "Unknown mistral-vibe argument: bogus",
  );

  globalThis.fetch = (async () => json({ ok: true })) as unknown as typeof fetch;
  const doctor = await registered["mistral-vibe"].handler("doctor", {
    hasUI: false,
    ui: { notify: () => {} },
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
    ui: { notify: () => {} },
    modelRegistry: { getApiKeyForProvider: async () => "token-here" },
    sessionManager: { getSessionId: () => "session-xyz" },
  });
  expect(failed).toContain("HTTP 401 (Invalid API Key)");
});

test("the provider resolves tenant headers per request", () => {
  writeFileSync(
    process.env.MISTRAL_VIBE_TENANT!,
    JSON.stringify({ organizationId: "org-live", workspaceId: "ws-live" }),
  );
  const headers = createPlanProvider().headers();
  expect(headers["x-external-organization-id"]).toBe("org-live");
  expect(headers["x-external-workspace-id"]).toBe("ws-live");
  expect(headers["user-agent"]).toContain("Mistral-Vibe");
  expect(headers["x-affinity"]).toMatch(/^[0-9a-f-]{36}$/);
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
  const plugin = (await import("../extensions/index.js")).default;
  plugin({
    registerProvider: () => {},
    on: (name: string, handler: (event: unknown, ctx: unknown) => unknown) => {
      hooks[name] = handler;
    },
    registerCommand: () => {},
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
  expect(interval).toBe(600_000);
  hooks.session_shutdown({}, {});
  expect(cleared).toBeDefined();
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
  await loginPlan({ onPrompt: async () => " YES ", onAuth: (info) => auth.push(info) });
  expect(auth[0]).toEqual({
    url: "https://auth.mistral.ai/device/verify",
    instructions: "Enter code: ABCD-1234",
  });
});

test("the display verb persists the chosen mode", async () => {
  let handler: ((args: string, ctx: unknown) => Promise<string>) | undefined;
  const plugin = (await import("../extensions/index.js")).default;
  plugin({
    registerProvider: () => {},
    on: () => {},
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
  const plugin = (await import("../extensions/index.js")).default;
  plugin({
    registerProvider: () => {},
    on: (name: string, handler: (event: unknown, ctx: unknown) => unknown) => {
      hooks[name] = handler;
    },
    registerCommand: () => {},
    getThinkingLevel: () => "high",
  } as never);
  await hooks.session_start({}, {
    hasUI: true,
    ui: { setStatus: (_key: string, text: string | undefined) => { status = text; } },
    getContextUsage: () => ({ tokens: 12_400, contextWindow: 400_000 }),
    setInterval: () => 1,
    clearTimer: () => {},
  });
  expect(status).toBe("● 🦊 Mistral Vibe: ▁ 9% $14/$150");
});

test("battery fills from the bottom on the status track", async () => {
  writeFileSync(process.env.MISTRAL_VIBE_UI!, JSON.stringify({ mode: "bar" }));
  process.env.MISTRAL_VIBE_BAR = "mini";
  const hooks: Record<string, (event: unknown, ctx: unknown) => unknown> = {};
  let status: string | undefined;
  const colors: string[] = [];
  const plugin = (await import("../extensions/index.js")).default;
  plugin({
    registerProvider: () => {},
    on: (name: string, handler: (event: unknown, ctx: unknown) => unknown) => {
      hooks[name] = handler;
    },
    registerCommand: () => {},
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
      clearTimer: () => {},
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
  const plugin = (await import("../extensions/index.js")).default;
  plugin({
    registerProvider: () => {},
    on: (name: string, handler: (event: unknown, ctx: unknown) => unknown) => {
      hooks[name] = handler;
    },
    registerCommand: () => {},
    getThinkingLevel: () => "high",
  } as never);
  await hooks.session_start({}, {
    hasUI: true,
    ui: { setStatus: (_key: string, text: string | undefined) => { status = text; } },
    setInterval: () => 1,
    clearTimer: () => {},
  });
  expect(status).toBeUndefined();
});

test("argument completions cover every verb and display mode", async () => {
  let options: { getArgumentCompletions?: (prefix: string) => Array<{ value: string }> | null } | undefined;
  const plugin = (await import("../extensions/index.js")).default;
  plugin({
    registerProvider: () => {},
    on: () => {},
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
  const plugin = (await import("../extensions/index.js")).default;
  plugin({
    registerProvider: () => {},
    on: (name: string, handler: (event: unknown, ctx: unknown) => unknown) => {
      hooks[name] = handler;
    },
    registerCommand: () => {},
    getThinkingLevel: () => "high",
  } as never);
  await hooks.session_start({}, {
    hasUI: true,
    ui: { setStatus: (_key: string, text: string) => { status = text; } },
    getContextUsage: () => ({ tokens: 12_400, contextWindow: 400_000 }),
    setInterval: () => 1,
    clearTimer: () => {},
  });
  expect(status).toBe("● 🦊 Mistral Vibe: ▉░░░░░░░░░ 9% · ctx 12.4k/400k");
  const bar = status!.split("Mistral Vibe: ")[1].split(" 9%")[0];
  expect(bar).toHaveLength(10);
});

test("expiryOf reads exp and tolerates junk", () => {
  expect(expiryOf(idToken("sub-1", 1_700_000_000))).toBe(1_700_000_000);
  expect(expiryOf("not-a-token")).toBeUndefined();
  expect(expiryOf("a.!!!.c")).toBeUndefined();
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

test("the token retry honors Retry-After and caches discovery", async () => {
  const issuer = `https://issuer-${Math.random().toString(16).slice(2)}.test`;
  process.env.VIBE_CLI_OIDC_ISSUER = issuer;
  let discovery = 0;
  let tokens = 0;
  const scripted = (async (input: string | URL | Request) => {
    const url = String(input);
    if (url.includes(".well-known")) {
      discovery += 1;
      return json({
        device_authorization_endpoint: `${issuer}/device`,
        token_endpoint: `${issuer}/token`,
      });
    }
    if (url.endsWith("/token")) {
      tokens += 1;
      if (tokens === 1) return new Response("", { status: 429, headers: { "retry-after": "0" } });
      return json({
        id_token: idToken("sub-1", Math.floor(Date.now() / 1_000) + 3_600),
        refresh_token: "refresh-2",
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
  };
  const refreshed = await refreshPlan(credentials, undefined, scripted);
  expect(refreshed.refresh).toBe("refresh-2");
  expect(tokens).toBe(2);
  expect(discovery).toBe(1);
  await oidcEndpoints(issuer, scripted);
  expect(discovery).toBe(1);
});

test("per-call shaping mirrors the CLI's message id and call type", () => {
  const base = { metadata: { client_name: "vibe_client", call_type: "main_call" } };
  const first = shapeRequestBody(
    { ...base, messages: [{ role: "system" }, { role: "user" }] },
    "session-1",
    "high",
  ) as { metadata: Record<string, string> };
  expect(first.metadata.message_id).toMatch(/^user-turn-[0-9a-f]{32}-1$/);
  expect(first.metadata.call_type).toBe("main_call");
  expect((first as unknown as { temperature: number }).temperature).toBe(1);
  expect((first as unknown as { prompt_cache_key: string }).prompt_cache_key).toBe("session-1");

  const toolTurn = shapeRequestBody(
    {
      ...base,
      messages: [{ role: "system" }, { role: "user" }, { role: "assistant" }, { role: "tool" }],
    },
    "session-1",
    "high",
  ) as { metadata: Record<string, string> };
  expect(toolTurn.metadata.call_type).toBe("secondary_call");
  expect(toolTurn.metadata.message_id).toBe(first.metadata.message_id);

  const nextTurn = shapeRequestBody(
    { ...base, messages: [{ role: "user" }, { role: "assistant" }, { role: "user" }] },
    "session-1",
    "high",
  ) as { metadata: Record<string, string> };
  expect(nextTurn.metadata.message_id).toMatch(/-2$/);
  expect(nextTurn.metadata.message_id).not.toBe(first.metadata.message_id);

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
  expect(thinkingFor("zai-glm-5-3", "max")).toBe("max");
  expect(thinkingFor("not-a-model", "high")).toBeUndefined();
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

test("pricing is the real list price, and only the free tier is zero", () => {
  expect(PLAN_MODEL_COUNT).toBe(6);
  const provider = createPlanProvider();
  const byId = new Map(provider.models.map((model) => [model.id, model]));
  expect(provider.oauth.name).toBe(LOGIN_METHOD_NAMES.browser);
  expect(provider.oauth.getApiKey({ access: "key", refresh: "", expires: 1 })).toBe("key");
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
  expect(byId.get("mistral-large-4-0")?.thinking?.effortMap).toEqual({
    minimal: "low",
    low: "low",
    medium: "medium",
    high: "high",
    xhigh: "high",
    max: "high",
  });
  for (const model of provider.models) {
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

test("the API-key login is a second OAuth row stored in the model provider", () => {
  const alias = createPlanApiKeyProvider();
  expect(PLAN_API_KEY_PROVIDER_ID).toBe("mistral-vibe-api-key");
  expect(alias.oauth.name).toBe(LOGIN_METHOD_NAMES.apiKey);
  expect(alias.oauth.storeCredentialsAs).toBe("mistral-vibe");
  expect(alias.oauth.name).toContain(LOGIN_TEXT.apiKey);
});

test("the two OAuth ids share one nested /login group", () => {
  installLoginGroup();
  const browser = { id: PLAN_PROVIDER_ID, name: LOGIN_METHOD_NAMES.browser };
  const key = { id: PLAN_API_KEY_PROVIDER_ID, name: LOGIN_METHOD_NAMES.apiKey };
  const other = { id: "openai-codex", name: "OpenAI" };

  expect(browser.loginGroup).toEqual({
    title: "Mistral Vibe",
    label: "Mistral Vibe (Launch browser or API key)",
    order: 1,
  });
  expect(key.loginGroup).toMatchObject({ title: "Mistral Vibe", order: 2 });
  expect(other.loginGroup).toBeUndefined();
  expect(browser.name).toBe(LOGIN_GROUP_LABELS.browser);
  expect(key.name).toBe(LOGIN_GROUP_LABELS.apiKey);
  expect(LOGIN_METHOD_NAMES.browser).toContain("at your own risk");
  expect(LOGIN_METHOD_NAMES.apiKey).toContain("at your own risk");
  expect(LOGIN_GROUP_LABELS.browser).toContain("at your own risk");
  expect(LOGIN_GROUP_LABELS.apiKey).toContain("at your own risk");
  expect(other.name).toBe("OpenAI");
  expect(Object.keys(browser)).toEqual(["id", "name"]);
});

test("the plugin registers both login rows", async () => {
  const providers: Array<{ id: string; config: { oauth?: { storeCredentialsAs?: string } } }> = [];
  const plugin = (await import("../extensions/index.js")).default;
  plugin({
    registerProvider: (id: string, config: { oauth?: { storeCredentialsAs?: string } }) =>
      providers.push({ id, config }),
    on: () => {},
    registerCommand: () => {},
    getThinkingLevel: () => "high",
  } as never);

  expect(providers.map((entry) => entry.id)).toEqual(["mistral-vibe", "mistral-vibe-api-key"]);
  expect(providers[1].config.oauth?.storeCredentialsAs).toBe("mistral-vibe");
});
