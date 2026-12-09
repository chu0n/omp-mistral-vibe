import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { browserSignIn } from "../extensions/lib/browser-signin.js";
import { createPlanProvider, PLAN_PROVIDER_ID } from "../extensions/lib/provider.js";
import {
  loginPlan, OAuthInvalidGrantError, planHeaders, readQuota, refreshPlan, refreshQuota,
  rememberCredentialTenant, tenantForAccess, type LoginMethod,
} from "../extensions/lib/plan.js";
import { planUsageProvider, usageCredentialKey } from "../extensions/lib/usage.js";

let root: string;
const envKeys = ["HOME", "USERPROFILE", "PI_CODING_AGENT_DIR", "OMP_PROFILE", "PI_PROFILE",
  "MISTRAL_VIBE_TENANT", "MISTRAL_VIBE_QUOTA", "MISTRAL_VIBE_BASE", "MISTRAL_VIBE_CONSOLE",
  "VIBE_CLI_OIDC_ISSUER", "VIBE_CLI_OIDC_WORKSPACE_ID", "VIBE_CLI_OIDC_ORGANIZATION_ID"];
let saved: Array<string | undefined>;
const tenant = { organizationId: "synthetic-org", workspaceId: "synthetic-workspace" };
const budget = { vibe_budget: { usage_percentage: 12, initial_budget: 100 } };
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });

/** Abort during the body read, the point the bounded control-plane reader reaches. */
function abortingJson(controller: AbortController, body: unknown): Response {
  return new Response(new ReadableStream({
    start(stream) {
      controller.abort(new Error("synthetic cancellation"));
      stream.enqueue(new TextEncoder().encode(JSON.stringify(body)));
      stream.close();
    },
  }), { headers: { "content-type": "application/json" } });
}

beforeEach(() => {
  saved = envKeys.map((key) => process.env[key]);
  root = mkdtempSync(join(import.meta.dir, "auth-fixture-"));
  for (const key of envKeys) delete process.env[key];
  process.env.HOME = root;
  process.env.USERPROFILE = root;
  process.env.PI_CODING_AGENT_DIR = join(root, "profile-a");
  process.env.MISTRAL_VIBE_BASE = "https://synthetic-api.test/v1";
  process.env.VIBE_CLI_OIDC_ISSUER = `https://synthetic-issuer-${root.split(/[\\/]/).pop()}.test`;
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
  envKeys.forEach((key, index) => {
    if (saved[index] === undefined) delete process.env[key];
    else process.env[key] = saved[index];
  });
});

function transport(handler?: (url: string, init?: RequestInit) => Response | undefined): typeof fetch {
  return (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    const response = handler?.(url, init);
    if (response) return response;
    if (url.endsWith("/models")) return json({ data: [] });
    if (url.endsWith("/billing/budget")) return json(budget);
    if (url.endsWith("/billing/subscription")) return json({ plan_name: "synthetic-plan" });
    if (url.endsWith("/.well-known/openid-configuration")) {
      return json({ device_authorization_endpoint: "https://synthetic-issuer.test/device", token_endpoint: "https://synthetic-issuer.test/token" });
    }
    if (url.endsWith("/device")) return json({ device_code: "synthetic-device", user_code: "TEST", verification_uri: "https://synthetic-issuer.test/approve", interval: 0 });
    if (url.endsWith("/token")) return json({ id_token: "header.eyJzdWIiOiJzeW50aGV0aWMtc3ViamVjdCJ9.signature", refresh_token: "synthetic-refresh" });
    if (url.includes("/users/me/workspaces")) return json({ workspaces: [{ id: tenant.workspaceId, organization_id: tenant.organizationId }] });
    if (url.endsWith("/api/vibe/sign-in")) return json({ process_id: "synthetic-process", sign_in_url: "https://console.mistral.ai/approve", poll_url: "https://console.mistral.ai/api/poll", expires_at: new Date(Date.now() + 60_000).toISOString() });
    if (url.endsWith("/api/poll")) return json({ status: "completed", exchange_token: "synthetic-exchange" });
    if (url.endsWith("/exchange")) return json({ api_key: "synthetic-key" });
    throw new Error("Unexpected synthetic request");
  }) as typeof fetch;
}

for (const method of ["api_key", "browser", "device_code"] satisfies LoginMethod[]) {
  for (const finalResponse of ["budget", "subscription"]) {
    test(`${method} cancellation during final ${finalResponse} rejects without metadata writes`, async () => {
      const controller = new AbortController();
      let sawBudget = false;
      let sawSubscription = false;
      const send = transport((url, init) => {
        if (url.includes("/billing/")) {
          expect(init?.signal).toBeInstanceOf(AbortSignal);
          if (url.endsWith("/budget")) sawBudget = true;
          else sawSubscription = true;
        }
        if (!url.endsWith(`/billing/${finalResponse}`)) return undefined;
        return abortingJson(controller, finalResponse === "budget" ? budget : { plan_name: "synthetic-plan" });
      });
      await expect(loginPlan({ signal: controller.signal, onAuth() {},
        onPrompt: async (prompt) => prompt.riskAcknowledgement ? "yes" : method === "api_key" ? "synthetic-key" : "",
      }, method, send)).rejects.toThrow("synthetic cancellation");
      expect(sawBudget).toBe(true);
      expect(sawSubscription).toBe(true);
      expect(readdirSync(root)).toEqual([]);
    });
  }
}

test("device sign-in refuses a credential without a confirmed Vibe budget", async () => {
  const token = "header.eyJzdWIiOiJzeW50aGV0aWMtZGV2aWNlIn0.signature";
  const send = transport((url) => {
    if (url.endsWith("/billing/budget")) {
      return json({ api_budget: { usage_percentage: 100, initial_budget: 15 } });
    }
    if (url.endsWith("/token")) {
      return json({ id_token: token, refresh_token: "synthetic-refresh", expires_in: 3_600 });
    }
    return undefined;
  });
  await expect(loginPlan({
    onPrompt: async () => "yes",
    onDeviceCode: () => {},
    onAuth: () => {},
  }, "device_code", send)).rejects.toThrow("no confirmed Vibe budget");
  expect(tenantForAccess(token)).toBeUndefined();
  expect(readdirSync(root)).toEqual([]);
});

test("host-normalized credentials recover the tenant from standard org and project ids", () => {
  const provider = createPlanProvider();
  const access = "synthetic-normalized-access";
  provider.oauth.getApiKey?.({
    access,
    refresh: "synthetic-refresh",
    expires: 1,
    orgId: tenant.organizationId,
    projectId: tenant.workspaceId,
  });
  expect(tenantForAccess(access)).toEqual(tenant);
  expect(planHeaders(tenantForAccess(access))).toEqual({
    "x-external-organization-id": tenant.organizationId,
    "x-external-workspace-id": tenant.workspaceId,
  });

  const plain = "synthetic-normalized-key";
  provider.oauth.getApiKey?.({
    access: plain,
    refresh: "",
    expires: Number.MAX_SAFE_INTEGER,
    mode: "api_key",
    orgId: "stale-org",
    projectId: "stale-workspace",
  });
  expect(tenantForAccess(plain)).toBeUndefined();
});

test("refresh pages workspace discovery and honors a pinned workspace", async () => {
  process.env.VIBE_CLI_OIDC_WORKSPACE_ID = "ws-page-2";
  const offsets: number[] = [];
  const send = transport((url) => {
    if (!url.includes("/users/me/workspaces")) return undefined;
    const offset = Number(new URL(url).searchParams.get("offset"));
    offsets.push(offset);
    const workspaces = offset === 0
      ? Array.from({ length: 100 }, (_, index) => ({ id: `ws-${index}`, organization_id: "org-1" }))
      : [{ id: "ws-page-2", organization_id: "org-2" }];
    return json({ workspaces });
  });
  const next = await refreshPlan({ access: "synthetic-page-old", refresh: "synthetic-refresh", expires: 1 }, undefined, send);
  expect(next.tenant).toEqual({ organizationId: "org-2", workspaceId: "ws-page-2" });
  expect(offsets).toEqual([0, 100]);
});

test("refresh without exp or expires_in keeps a one-hour lifetime", async () => {
  const send = transport();
  const before = Date.now();
  const next = await refreshPlan({ access: "synthetic-no-exp", refresh: "synthetic-refresh", expires: 1 }, undefined, send);
  const hours = (next.expires - before) / 3_600_000;
  // The default token response carries no exp claim and no expires_in; a zero
  // default would make every later call refresh again and spend the grant.
  expect(hours).toBeGreaterThan(0.99);
  expect(hours).toBeLessThan(1.01);
});

test("workspace discovery skips a malformed first row", async () => {
  const send = transport((url) => url.includes("/users/me/workspaces")
    ? json({ workspaces: [{ organization_id: "org-1" }, { id: "ws-good", organization_id: "org-good" }] })
    : undefined);
  const next = await refreshPlan({ access: "synthetic-malformed-old", refresh: "synthetic-refresh", expires: 1 }, undefined, send);
  expect(next.tenant).toEqual({ organizationId: "org-good", workspaceId: "ws-good" });
});

test("refresh refuses an inaccessible pinned workspace instead of billing another", async () => {
  process.env.VIBE_CLI_OIDC_WORKSPACE_ID = "ws-missing";
  const send = transport((url) => url.includes("/users/me/workspaces")
    ? json({ workspaces: [{ id: "ws-other", organization_id: "org-1" }] })
    : undefined);
  await expect(refreshPlan({ access: "synthetic-missing-old", refresh: "synthetic-refresh", expires: 1 }, undefined, send))
    .rejects.toThrow("Pinned Vibe workspace is not accessible");
});

test("refresh reuses the credential's standard tenant without workspace discovery", async () => {
  let workspaceCalls = 0;
  const send = transport((url) => {
    if (url.includes("/users/me/workspaces")) workspaceCalls += 1;
    return undefined;
  });
  const next = await refreshPlan({
    access: "synthetic-normalized-old",
    refresh: "synthetic-refresh",
    expires: 1,
    orgId: tenant.organizationId,
    projectId: tenant.workspaceId,
  }, undefined, send);
  expect(next.tenant).toEqual(tenant);
  expect(workspaceCalls).toBe(0);
  expect(tenantForAccess(next.access)).toEqual(tenant);
});

test("quota binds two profiles, two keys, endpoint and workspace without plaintext credentials", async () => {
  const send = transport();
  process.env.MISTRAL_VIBE_QUOTA = join(root, "shared-quota");
  for (const profile of ["profile-a", "profile-b"]) {
    process.env.PI_CODING_AGENT_DIR = join(root, profile);
    for (const key of ["synthetic-key-a", "synthetic-key-b"]) {
      expect(readQuota(key, tenant)).toBeUndefined();
      await refreshQuota(key, tenant, send);
      expect(readQuota(key, tenant)?.usedPercent).toBe(12);
      expect(readQuota(key)).toBeUndefined();
      expect(readQuota(key, { ...tenant, workspaceId: "other-workspace" })).toBeUndefined();
    }
  }
  expect(readQuota()).toBeUndefined();
  expect(readQuota("unknown-key", tenant)).toBeUndefined();
  process.env.MISTRAL_VIBE_BASE = "https://other-synthetic-api.test/v1";
  expect(readQuota("synthetic-key-a", tenant)).toBeUndefined();
  const files = readdirSync(root);
  expect(files).toHaveLength(4);
  for (const file of files) {
    expect(file).not.toContain("synthetic-key");
    expect(readFileSync(join(root, file), "utf8")).not.toContain("synthetic-key");
  }
});

test("account switches never graft an old tenant onto plain keys or another profile", () => {
  rememberCredentialTenant("synthetic-oauth-a", tenant);
  expect(tenantForAccess("synthetic-oauth-a")).toEqual(tenant);
  rememberCredentialTenant("synthetic-key-b", undefined);
  expect(tenantForAccess("synthetic-key-b")).toBeUndefined();
  expect(planHeaders()).toEqual({});
  expect(planHeaders(tenantForAccess("synthetic-key-b"))).toEqual({});
  rememberCredentialTenant("synthetic-oauth-a", undefined);
  expect(tenantForAccess("synthetic-oauth-a")).toBeUndefined();
  rememberCredentialTenant("synthetic-oauth-a", tenant);
  process.env.PI_CODING_AGENT_DIR = join(root, "profile-b");
  expect(tenantForAccess("synthetic-oauth-a")).toBeUndefined();
});

test("legacy unbound caches never migrate into an account or profile", async () => {
  process.env.MISTRAL_VIBE_TENANT = join(root, "legacy-tenant.json");
  process.env.MISTRAL_VIBE_QUOTA = join(root, "legacy-quota.json");
  writeFileSync(process.env.MISTRAL_VIBE_TENANT, JSON.stringify(tenant));
  writeFileSync(process.env.MISTRAL_VIBE_QUOTA, JSON.stringify({ usedPercent: 99, fetchedAt: 1 }));
  expect(readQuota("synthetic-key")).toBeUndefined();
  expect(tenantForAccess("synthetic-key")).toBeUndefined();
  let tokenCalls = 0;
  await expect(refreshPlan({ access: "synthetic-expired", refresh: "synthetic-refresh", expires: 1 }, undefined,
    transport((url) => {
      if (url.includes("/users/me/workspaces")) return json({}, 403);
      if (url.endsWith("/token")) tokenCalls += 1;
      return undefined;
    }))).rejects.toThrow("the refresh token was not used");
  expect(tokenCalls).toBe(0);
});

for (const status of [400, 401, 403, 500]) {
  test(`refresh classifies invalid_grant at HTTP ${status} without response secrets or retries`, async () => {
    let tokenCalls = 0;
    rememberCredentialTenant("synthetic-access", tenant);
    const error = await refreshPlan({ access: "synthetic-access", refresh: "synthetic-refresh", expires: 1, tenant }, undefined,
      transport((url) => {
        if (!url.endsWith("/token")) return undefined;
        tokenCalls += 1;
        return json({ error: "invalid_grant", error_description: "synthetic-secret-response" }, status);
      })).catch((error) => error);
    expect(error).toBeInstanceOf(Error);
    expect(error instanceof OAuthInvalidGrantError).toBe(status === 400 || status === 401);
    expect(error.message).not.toContain("synthetic-secret-response");
    expect(tokenCalls).toBe(1);
    expect(tenantForAccess("synthetic-access")).toEqual(tenant);
  });
}

test("refresh cancellation during budget validation never spends rotating token", async () => {
  const controller = new AbortController();
  let tokenCalls = 0;
  const send = transport((url) => {
    if (url.endsWith("/billing/budget")) return abortingJson(controller, budget);
    if (url.endsWith("/token")) tokenCalls += 1;
    return undefined;
  });
  await expect(refreshPlan({ access: "synthetic-access", refresh: "synthetic-refresh", expires: 1, tenant }, controller.signal, send)).rejects.toThrow("synthetic cancellation");
  expect(tokenCalls).toBe(0);
  expect(readdirSync(root)).toEqual([]);
});

test("browser exchange never returns a key after response-body cancellation", async () => {
  const controller = new AbortController();
  await expect(browserSignIn({ signal: controller.signal, onAuth() {}, fetch: transport((url) => {
    if (!url.endsWith("/exchange")) return undefined;
    return abortingJson(controller, { api_key: "synthetic-key" });
  }) })).rejects.toThrow("synthetic cancellation");
});

test("refresh never replays a rotating token after a dropped response", async () => {
  let tokenCalls = 0;
  const error = await refreshPlan({ access: "synthetic-access", refresh: "synthetic-refresh", expires: 1, tenant }, undefined,
    transport((url) => {
      if (url.endsWith("/token")) { tokenCalls += 1; throw new Error("synthetic dropped response"); }
      return undefined;
    })).catch((error) => error);
  expect(error.message).toBe(
    "Vibe plan refresh was not completed (the token endpoint did not answer); the rotating refresh token may already have been spent, so it was not replayed. Check connectivity, then run /login mistral-vibe again.",
  );
  expect(error.message).not.toContain("synthetic dropped response");
  expect(tokenCalls).toBe(1);
});

test("refresh never returns rotated credentials after response-body cancellation", async () => {
  const controller = new AbortController();
  const send = transport((url) => {
    if (!url.endsWith("/token")) return undefined;
    return abortingJson(controller, { id_token: "synthetic-rotated-access", refresh_token: "synthetic-rotated-refresh" });
  });
  await expect(refreshPlan({ access: "synthetic-access", refresh: "synthetic-refresh", expires: 1, tenant }, controller.signal, send)).rejects.toThrow("synthetic cancellation");
  expect(tenantForAccess("synthetic-rotated-access")).toBeUndefined();
});

for (const [label, fields, expected] of [
  ["true", { payg_enabled: true }, true],
  ["false", { payg_enabled: false }, false],
  ["missing", {}, undefined],
  ["nonboolean", { payg_enabled: "false" }, undefined],
] as const) {
  test(`quota preserves ${label} PAYG state in live and cached metadata`, async () => {
    const quota = await refreshQuota("synthetic-payg-key", tenant, transport((url) =>
      url.endsWith("/billing/budget")
        ? json({ vibe_budget: { usage_percentage: 12, initial_budget: 150, ...fields } })
        : undefined));
    expect(quota?.usedPercent).toBe(12);
    expect(quota?.payg).toBe(expected);
    expect(readQuota("synthetic-payg-key", tenant)?.payg).toBe(expected);
  });
}

test("a budget without a positive initial allowance is not a seat meter", async () => {
  for (const budget of [{}, { initial_budget: 0 }, { initial_budget: -1 }, { initial_budget: "150" }]) {
    const quota = await refreshQuota("synthetic-no-seat-key", tenant, transport((url) =>
      url.endsWith("/billing/budget")
        ? json({ vibe_budget: { usage_percentage: 12, ...budget } })
        : undefined));
    expect(quota).toBeUndefined();
  }
});

test("usage reads a legacy OAuth row through its own tenant binding", async () => {
  const access = "synthetic-legacy-oauth-access";
  rememberCredentialTenant(access, tenant);
  const headers: Headers[] = [];
  const report = await planUsageProvider.fetchUsage({
    provider: PLAN_PROVIDER_ID,
    credential: { type: "oauth", accessToken: access, accountId: "synthetic-subject" },
  }, { fetch: transport((_url, init) => { headers.push(new Headers(init?.headers)); return undefined; }) });
  expect(report?.metadata?.vibeQuota).toMatchObject({ usedPercent: 12 });
  expect(report?.metadata?.credentialScope).toBe(usageCredentialKey("", tenant));
  expect(headers).toHaveLength(2);
  for (const header of headers) {
    expect(header.get("x-external-organization-id")).toBe(tenant.organizationId);
    expect(header.get("x-external-workspace-id")).toBe(tenant.workspaceId);
  }
  // An unbound token never borrows another account's tenant or sends a request.
  let calls = 0;
  const noFetch = (async () => { calls += 1; throw new Error("must not fetch"); }) as unknown as typeof fetch;
  expect(await planUsageProvider.fetchUsage({
    provider: PLAN_PROVIDER_ID,
    credential: { type: "oauth", accessToken: "synthetic-unbound-oauth-access" },
  }, { fetch: noFetch })).toBeNull();
  expect(calls).toBe(0);
});

test("usage keeps the credential's cached plan name when the secondary read fails", async () => {
  const report = await planUsageProvider.fetchUsage({
    provider: PLAN_PROVIDER_ID,
    credential: { type: "api_key", apiKey: "synthetic-plan-name-key" },
  }, {
    fetch: transport((url) => url.endsWith("/billing/subscription") ? json({}, 500) : undefined),
    previousReport: {
      provider: PLAN_PROVIDER_ID,
      fetchedAt: 1,
      limits: [],
      metadata: { subscriptionPlan: "EDU" },
    },
  });
  expect(report?.metadata?.vibeQuota).toMatchObject({ usedPercent: 12 });
  expect(report?.metadata?.subscriptionPlan).toBe("EDU");
});

test("refresh prefers host-normalized org and project ids over a stale shadow tenant", async () => {
  let workspaceCalls = 0;
  const stale = { organizationId: "stale-org", workspaceId: "stale-workspace" };
  const next = await refreshPlan({
    access: "synthetic-conflict-old",
    refresh: "synthetic-refresh",
    expires: 1,
    tenant: stale,
    orgId: tenant.organizationId,
    projectId: tenant.workspaceId,
  }, undefined, transport((url) => {
    if (url.includes("/users/me/workspaces")) workspaceCalls += 1;
    return undefined;
  }));
  expect(next.tenant).toEqual(tenant);
  expect(next.orgId).toBe(tenant.organizationId);
  expect(next.projectId).toBe(tenant.workspaceId);
  expect(workspaceCalls).toBe(0);
  expect(tenantForAccess(next.access)).toEqual(tenant);
  expect(tenantForAccess("synthetic-conflict-old")).toBeUndefined();
});
