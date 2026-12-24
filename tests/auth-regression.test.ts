import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DEFAULT_BINDING } from "../extensions/lib/oidc.mjs";
import { createSigner } from "./fixtures/oidc.mjs";
import { createPlanProvider, identifyCredential, PLAN_PROVIDER_ID } from "../extensions/lib/provider.js";
import {
  cachedTenantForAccess, forgetCredentialBindings, loginPlan, OAuthInvalidGrantError, persistPlanAudience,
  planHeaders, readQuota, refreshPlan, requestQuota, rememberCredentialTenant, resetRefreshBackoff,
  tenantForAccess, type LoginMethod,
} from "../extensions/lib/plan.js";
import { planUsageProvider, usageCredentialKey } from "../extensions/lib/usage.js";

let root: string;
const envKeys = ["HOME", "USERPROFILE", "PI_CODING_AGENT_DIR", "OMP_PROFILE", "PI_PROFILE",
  "MISTRAL_VIBE_TENANT", "MISTRAL_VIBE_QUOTA", "MISTRAL_VIBE_BASE", "MISTRAL_VIBE_CONSOLE",
  "VIBE_CLI_OIDC_ISSUER", "VIBE_CLI_OIDC_AUDIENCE", "VIBE_CLI_OIDC_WORKSPACE_ID", "VIBE_CLI_OIDC_ORGANIZATION_ID"];
interface TestSigner {
  issuer: string;
  clientId: string;
  jwks: unknown;
  sign(claims: Record<string, unknown>, header?: Record<string, unknown>): string;
}
let saved: Array<string | undefined>;
let signer: TestSigner;
const tenant = { organizationId: "synthetic-org", workspaceId: "synthetic-workspace" };
const budget = { vibe_budget: { usage_percentage: 12, initial_budget: 100 } };
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });

function tokenBody(claims: Record<string, unknown> = {}, extra: Record<string, unknown> = {}) {
  const issuedAt = Math.floor(Date.now() / 1_000);
  return {
    access_token: "synthetic-access",
    token_type: "Bearer",
    expires_in: 3_600,
    id_token: signer.sign({
      iss: signer.issuer,
      aud: signer.clientId,
      sub: "synthetic-subject",
      iat: issuedAt,
      exp: issuedAt + 3_600,
      ...claims,
    }),
    refresh_token: "synthetic-refresh",
    ...extra,
  };
}

function credentials(overrides: Record<string, unknown> = {}) {
  return {
    access: "synthetic-access",
    refresh: "synthetic-refresh",
    expires: 1,
    tenant,
    issuer: signer.issuer,
    clientId: signer.clientId,
    audience: "https://synthetic-api.test",
    subject: "synthetic-subject",
    ...overrides,
  };
}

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
  resetRefreshBackoff();
  root = mkdtempSync(join(import.meta.dir, "auth-fixture-"));
  for (const key of envKeys) delete process.env[key];
  process.env.HOME = root;
  process.env.USERPROFILE = root;
  process.env.PI_CODING_AGENT_DIR = join(root, "profile-a");
  process.env.MISTRAL_VIBE_BASE = "https://synthetic-api.test/v1";
  process.env.VIBE_CLI_OIDC_AUDIENCE = "https://synthetic-api.test";
  process.env.VIBE_CLI_OIDC_ISSUER = `https://synthetic-issuer-${root.split(/[\\/]/).pop()?.toLowerCase()}.test`;
  signer = createSigner(process.env.VIBE_CLI_OIDC_ISSUER, DEFAULT_BINDING.clientId);
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
  envKeys.forEach((key, index) => {
    if (saved[index] === undefined) delete process.env[key];
    else process.env[key] = saved[index];
  });
});

/** OMP's own test for a refresh failure it disables instead of retrying (auth/error/auth-classify.ts). */
const HOST_DEFINITIVE = /invalid_grant|invalid_token|unauthorized_client|\brevoked\b|refresh[\s_]?token.*expired/i;

function refreshQuarantineFiles(): string[] {
  try {
    return readdirSync(join(root, "profile-a"))
      .filter((name) => name.startsWith("mistral-vibe-refresh-quarantine."));
  } catch {
    return [];
  }
}

function transport(handler?: (url: string, init?: RequestInit) => Response | undefined): typeof fetch {
  return (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    const response = handler?.(url, init);
    if (response) return response;
    if (url.endsWith("/models")) return json({ data: [] });
    if (url.endsWith("/billing/budget")) return json(budget);
    if (url.endsWith("/billing/subscription")) return json({ plan_name: "synthetic-plan" });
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
    if (url.endsWith("/device")) return json({ device_code: "synthetic-device", user_code: "TEST", verification_uri: `${signer.issuer}/approve`, interval: 0 });
    if (url.endsWith("/token")) return json(tokenBody());
    if (url.includes("/users/me/workspaces")) return json({ workspaces: [{ id: tenant.workspaceId, organization_id: tenant.organizationId }] });
    if (url.endsWith("/api/vibe/sign-in")) return json({ process_id: "synthetic-process", sign_in_url: "https://console.mistral.ai/approve", poll_url: "https://console.mistral.ai/api/poll", expires_at: new Date(Date.now() + 60_000).toISOString() });
    if (url.endsWith("/api/poll")) return json({ status: "completed", exchange_token: "synthetic-exchange" });
    if (url.endsWith("/exchange")) return json({ api_key: "synthetic-key" });
    throw new Error("Unexpected synthetic request");
  }) as typeof fetch;
}

for (const method of ["api_key", "device_code"] satisfies LoginMethod[]) {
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
      await expect(loginPlan({
        signal: controller.signal, onAuth() { },
        onPrompt: async (prompt) => prompt.riskAcknowledgement ? "yes" : method === "api_key" ? "synthetic-key" : "",
      }, method, send)).rejects.toThrow("synthetic cancellation");
      expect(sawBudget).toBe(true);
      expect(sawSubscription).toBe(true);
      expect(readdirSync(root)).toEqual([]);
    });
  }
}

test("device sign-in stores the grant when the budget block is absent", async () => {
  const warning: string[] = [];
  const send = transport((url) => {
    if (url.endsWith("/billing/budget")) {
      return json({ api_budget: { usage_percentage: 100, initial_budget: 15 } });
    }
    if (url.endsWith("/token")) return json(tokenBody());
    return undefined;
  });
  const credentials = await loginPlan({
    onPrompt: async () => "yes",
    onProgress: (message) => warning.push(message),
    onDeviceCode: () => { },
    onAuth: () => { },
  }, "device_code", send);
  expect(credentials).toMatchObject({
    issuer: signer.issuer,
    clientId: signer.clientId,
    subject: "synthetic-subject",
  });
  expect(tenantForAccess(credentials.access)).toEqual(tenant);
  expect(warning.some((line) => line.includes("seat meter is unknown"))).toBe(true);
});

test("host-normalized credentials recover the tenant from standard org and project ids", () => {
  const provider = createPlanProvider();
  const access = "synthetic-normalized-access";
  provider.oauth.getApiKey?.({
    access,
    refresh: "synthetic-refresh",
    expires: 1,
    issuer: signer.issuer,
    clientId: signer.clientId,
    audience: "https://synthetic-api.test",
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
  const next = await refreshPlan(credentials({ access: "synthetic-page-old", tenant: undefined }), undefined, send);
  expect(next.tenant).toEqual({ organizationId: "org-2", workspaceId: "ws-page-2" });
  expect(offsets).toEqual([0, 100]);
});

test("one duplicate refresh inherits the failure without delaying the next attempt", async () => {
  let tokenCalls = 0;
  const failing = transport((url) => {
    if (!url.endsWith("/token")) return undefined;
    tokenCalls += 1;
    return new Response("{}", { status: 503 });
  });
  const first = await refreshPlan(credentials(), undefined, failing).catch((caught) => caught);
  expect(first.message).toContain("may already have been spent");
  expect(tokenCalls).toBe(1);
  const second = await refreshPlan(credentials(), undefined, failing).catch((caught) => caught);
  expect(second).toBe(first);
  expect(tokenCalls).toBe(1);
  const healed = await refreshPlan(
    credentials(),
    undefined,
    transport((url) => url.endsWith("/token")
      ? json(tokenBody({}, { refresh_token: "synthetic-rotated" }))
      : undefined),
  );
  expect(healed.refresh).toBe("synthetic-rotated");
  expect(tokenCalls).toBe(1);
});

test("a missed failure handoff cannot delay a later attempt", async () => {
  let posts = 0;
  const send = transport((url) => url.endsWith("/token")
    ? (++posts === 1 ? json({}, 503) : json(tokenBody({}, { refresh_token: "synthetic-next" })))
    : undefined);
  await expect(refreshPlan(credentials(), undefined, send)).rejects.toThrow("may already have been spent");
  const now = Date.now;
  try {
    Date.now = () => now() + 5_001;
    expect((await refreshPlan(credentials(), undefined, send)).refresh).toBe("synthetic-next");
    expect(posts).toBe(2);
  } finally {
    Date.now = now;
  }
});

test("a pre-POST failure does not arm the retry memo", async () => {
  let tokenCalls = 0;
  const jwksDown = transport((url) => {
    if (url.endsWith("/jwks")) return new Response("{}", { status: 503 });
    if (url.endsWith("/token")) tokenCalls += 1;
    return undefined;
  });
  const first = await refreshPlan(credentials(), undefined, jwksDown).catch((caught) => caught);
  expect(first.message).toContain("not sent");
  expect(tokenCalls).toBe(0);
  // The issuer may be back by the next attempt; nothing about the grant changed.
  const second = await refreshPlan(credentials(), undefined, transport((url) => {
    if (url.endsWith("/token")) tokenCalls += 1;
    return undefined;
  }));
  expect(second.refresh).toBe("synthetic-refresh");
  expect(tokenCalls).toBe(1);
});

test("a binding persisted at session start is visible to discovery, which has no row identity", async () => {
  const credential = credentials({ expires: Date.now() + 3_600_000, accountId: "synthetic-subject:synthetic-workspace" });
  await persistPlanAudience(credential, new AbortController().signal);
  // Discovery resolves a tenant from the bearer alone, so the cache name must
  // not depend on the row that happened to write it.
  forgetCredentialBindings();
  expect(cachedTenantForAccess(credential.access)).toEqual(tenant);
});

test("a rotation keeps the row's workspace on the credential", async () => {
  const next = await refreshPlan(
    credentials({ orgId: "synthetic-org", projectId: "synthetic-workspace" }),
    undefined,
    transport((url) => url.endsWith("/token")
      ? json(tokenBody({}, { refresh_token: "synthetic-next" }))
      : undefined),
  );
  expect(next).toMatchObject({
    refresh: "synthetic-next",
    orgId: "synthetic-org",
    projectId: "synthetic-workspace",
    tenant,
  });
  expect(refreshQuarantineFiles()).toHaveLength(0);
});

test("two workspaces of one account are two pooled rows", () => {
  const workspaceA = identifyCredential({
    ...credentials({ refresh: "synthetic-a" }),
    tenant: { organizationId: "synthetic-org", workspaceId: "workspace-a" },
  });
  const workspaceB = identifyCredential({
    ...credentials({ refresh: "synthetic-b" }),
    tenant: { organizationId: "synthetic-org", workspaceId: "workspace-b" },
  });
  expect(workspaceA).toMatchObject({ accountId: "synthetic-subject:workspace-a", projectId: "workspace-a" });
  expect(workspaceB).toMatchObject({ accountId: "synthetic-subject:workspace-b", projectId: "workspace-b" });
  // The same workspace signs in again: one row, updated in place.
  expect(identifyCredential({ ...workspaceA, access: "rotated" }).accountId).toBe("synthetic-subject:workspace-a");
  // A pasted key has no subject; its digest names the row, so a re-paste replaces it.
  const key = identifyCredential({ access: "synthetic-pasted-key", refresh: "", mode: "api_key", expires: 1 });
  expect(key.accountId).toMatch(/^api-key:[0-9a-f]{16}$/);
  expect(identifyCredential({ access: "synthetic-pasted-key", refresh: "", mode: "api_key", expires: 1 }).accountId)
    .toBe(key.accountId);
  expect(identifyCredential({ access: "other-pasted-key", refresh: "", mode: "api_key", expires: 1 }).accountId)
    .not.toBe(key.accountId);
});

for (const [label, reply] of [
  ["a 429", () => json({}, 429)],
  ["an HTML 403", () => new Response("<html>blocked</html>", { status: 403 })],
  ["an invalid_request 400", () => json({ error: "invalid_request" }, 400)],
] as const) {
  test(`${label} refusal keeps the grant usable for OMP's next retry`, async () => {
    let tokenCalls = 0;
    const error = await refreshPlan(credentials(), undefined, transport((url) => {
      if (!url.endsWith("/token")) return undefined;
      tokenCalls += 1;
      return reply();
    })).catch((caught) => caught);
    expect(error).not.toBeInstanceOf(OAuthInvalidGrantError);
    expect(error.message).not.toMatch(HOST_DEFINITIVE);
    expect(error.message).toContain("not sent");
    if (label === "an invalid_request 400") {
      // The issuer's own refusal code survives, so a retired client is visible.
      expect(error.message).toContain("REFRESH_REJECTED; invalid_request");
    }
    // OMP blocks the row and tries it again after that block; a later rotation
    // of the same account is a new grant and is sent.
    await refreshPlan(credentials({ refresh: `synthetic-${label}` }), undefined, transport((url) => {
      if (url.endsWith("/token")) tokenCalls += 1;
      return undefined;
    }));
    expect(tokenCalls).toBe(2);
  });
}

test("a refused connection keeps the grant usable for OMP's next retry", async () => {
  const error = await refreshPlan(credentials(), undefined, transport((url) => {
    if (url.endsWith("/token")) throw Object.assign(new TypeError("Unable to connect"), { code: "ECONNREFUSED" });
    return undefined;
  })).catch((caught) => caught);
  expect(error.message).toContain("not sent");
  expect(error.message).not.toMatch(HOST_DEFINITIVE);
  expect(OAuthInvalidGrantError.prototype.isPrototypeOf(error)).toBe(false);
});

test("refresh takes its lifetime from the validated id token", async () => {
  const send = transport();
  const next = await refreshPlan(credentials({ access: "synthetic-no-exp" }), undefined, send);
  const hours = (next.expires - Date.now()) / 3_600_000;
  expect(hours).toBeGreaterThan(0.99);
  expect(hours).toBeLessThan(1.01);
});

test("workspace discovery skips a malformed first row", async () => {
  const send = transport((url) => url.includes("/users/me/workspaces")
    ? json({ workspaces: [null, 0, { id: " ", organization_id: "org-1" }, { id: "ws-good", organization_id: "org-good" }] })
    : undefined);
  const next = await refreshPlan(credentials({ access: "synthetic-malformed-old", tenant: undefined }), undefined, send);
  expect(next.tenant).toEqual({ organizationId: "org-good", workspaceId: "ws-good" });
});

test("an empty workspace envelope or all-invalid rows cannot spend the grant", async () => {
  for (const payload of [null, { workspaces: [null, {}, { id: "ws", organization_id: "" }] }]) {
    let posts = 0;
    const send = transport((url) => {
      if (url.includes("/users/me/workspaces")) return json(payload);
      if (url.endsWith("/token")) posts++;
      return undefined;
    });
    await expect(refreshPlan(credentials({ access: "no-workspaces", tenant: undefined }), undefined, send))
      .rejects.toThrow("no workspace");
    expect(posts).toBe(0);
  }
});

test("refresh refuses an inaccessible pinned workspace instead of billing another", async () => {
  process.env.VIBE_CLI_OIDC_WORKSPACE_ID = "ws-missing";
  const send = transport((url) => url.includes("/users/me/workspaces")
    ? json({ workspaces: [{ id: "ws-other", organization_id: "org-1" }] })
    : undefined);
  await expect(refreshPlan(credentials({ access: "synthetic-missing-old", tenant: undefined }), undefined, send))
    .rejects.toThrow("Pinned Vibe workspace is not accessible");
});

test("refresh reuses the credential's standard tenant without workspace discovery", async () => {
  let workspaceCalls = 0;
  const send = transport((url) => {
    if (url.includes("/users/me/workspaces")) workspaceCalls += 1;
    return undefined;
  });
  const next = await refreshPlan(credentials({
    access: "synthetic-normalized-old",
    orgId: tenant.organizationId,
    projectId: tenant.workspaceId,
  }), undefined, send);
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
      await requestQuota(key, tenant, send);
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
  await expect(refreshPlan(credentials({
    access: "synthetic-expired",
    tenant: undefined,
    issuer: undefined,
    clientId: undefined,
    audience: undefined,
    subject: undefined,
  }), undefined,
    transport((url) => {
      if (url.endsWith("/token")) tokenCalls += 1;
      return undefined;
    }))).rejects.toThrow("invalid_grant: this stored credential has no issuer/client binding");
  expect(tokenCalls).toBe(0);
});

for (const status of [400, 401, 403, 500]) {
  test(`refresh classifies invalid_grant at HTTP ${status} without response secrets or retries`, async () => {
    let tokenCalls = 0;
    rememberCredentialTenant("synthetic-access", tenant);
    const error = await refreshPlan(credentials(), undefined,
      transport((url) => {
        if (!url.endsWith("/token")) return undefined;
        tokenCalls += 1;
        return json({ error: "invalid_grant", error_description: "synthetic-secret-response" }, status);
      })).catch((error) => error);
    expect(error).toBeInstanceOf(Error);
    expect(error instanceof OAuthInvalidGrantError).toBe(true);
    expect(error.message).not.toContain("synthetic-secret-response");
    expect(tokenCalls).toBe(1);
    expect(tenantForAccess("synthetic-access")).toEqual(tenant);
  });
}

test("refresh cancellation during JWKS validation never spends rotating token", async () => {
  const controller = new AbortController();
  let tokenCalls = 0;
  const send = transport((url) => {
    if (url.endsWith("/jwks")) return abortingJson(controller, signer.jwks);
    if (url.endsWith("/token")) tokenCalls += 1;
    return undefined;
  });
  await expect(refreshPlan(credentials(), controller.signal, send)).rejects.toThrow("synthetic cancellation");
  expect(tokenCalls).toBe(0);
  expect(readdirSync(root)).toEqual([]);
});

test("a dropped rotating response keeps the grant for OMP's next attempt", async () => {
  let tokenCalls = 0;
  const error = await refreshPlan(credentials(), undefined,
    transport((url) => {
      if (url.endsWith("/token")) { tokenCalls += 1; throw new Error("synthetic dropped response"); }
      return undefined;
    })).catch((error) => error);
  // OMP retries the row after its block; if the POST did spend the grant, the
  // issuer answers invalid_grant then, which is the only verdict that disables.
  expect(error).not.toBeInstanceOf(OAuthInvalidGrantError);
  expect(error.message).toBe(
    "Vibe plan refresh failed (the token endpoint gave no usable answer); the rotating refresh token may already have been spent. OMP retries this credential after its block, and the issuer's answer then decides it.",
  );
  expect(error.message).not.toMatch(HOST_DEFINITIVE);
  expect(error.message).not.toContain("synthetic dropped response");
  expect(tokenCalls).toBe(1);
});

test("refresh finishes a bounded rotation after the POST starts, even when the turn is cancelled", async () => {
  const controller = new AbortController();
  const rotated = tokenBody();
  const send = transport((url) => {
    if (!url.endsWith("/token")) return undefined;
    return abortingJson(controller, rotated);
  });
  const next = await refreshPlan(credentials(), controller.signal, send);
  expect(next.access).toBe(rotated.id_token);
  expect(next.issuer).toBe(signer.issuer);
});

for (const [label, fields, expected] of [
  ["true", { payg_enabled: true }, true],
  ["false", { payg_enabled: false }, false],
  ["missing", {}, undefined],
  ["nonboolean", { payg_enabled: "false" }, undefined],
] as const) {
  test(`quota preserves ${label} PAYG state in live and cached metadata`, async () => {
    const { quota } = await requestQuota("synthetic-payg-key", tenant, transport((url) =>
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
    const { quota } = await requestQuota("synthetic-no-seat-key", tenant, transport((url) =>
      url.endsWith("/billing/budget")
        ? json({ vibe_budget: { usage_percentage: 12, ...budget } })
        : undefined));
    expect(quota).toBeUndefined();
  }
});

test("usage reads a legacy OAuth row through its own tenant binding", async () => {
  const access = "synthetic-legacy-oauth-access";
  createPlanProvider().oauth.getApiKey?.(credentials({ access, accountId: "synthetic-subject" }));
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

test("a pasted key is probed without a workspace and reports no account grouping", async () => {
  const access = "synthetic-pasted-key";
  const headers: Headers[] = [];
  const report = await planUsageProvider.fetchUsage({
    provider: PLAN_PROVIDER_ID,
    credential: {
      type: "oauth",
      accessToken: access,
      refreshToken: "",
      accountId: `api-key:${"0".repeat(16)}`,
    },
  }, { fetch: transport((_url, init) => { headers.push(new Headers(init?.headers)); return undefined; }) });
  expect(report?.metadata?.vibeQuota).toMatchObject({ usedPercent: 12 });
  for (const header of headers) {
    expect(header.get("x-external-organization-id")).toBeNull();
    expect(header.get("x-external-workspace-id")).toBeNull();
  }
});

test("a usage report names the account, never the workspace OMP groups by", async () => {
  createPlanProvider().oauth.getApiKey?.(credentials({
    access: "synthetic-grouped-access",
    accountId: "synthetic-subject:workspace-a",
    orgId: tenant.organizationId,
    projectId: tenant.workspaceId,
  }));
  const report = await planUsageProvider.fetchUsage({
    provider: PLAN_PROVIDER_ID,
    credential: {
      type: "oauth",
      accessToken: "synthetic-grouped-access",
      refreshToken: "synthetic-grouped-grant",
      accountId: "synthetic-subject:workspace-a",
      orgId: tenant.organizationId,
      projectId: tenant.workspaceId,
    },
  }, { fetch: transport() });
  // Two accounts in one workspace must not merge into one column.
  expect(report?.metadata?.projectId).toBeUndefined();
  expect(report?.limits[0]?.scope?.projectId).toBeUndefined();
  expect(report?.metadata?.accountId).toBe("synthetic-subject:workspace-a");
  expect(report?.metadata?.workspaceId).toBe(tenant.workspaceId);
});

test("a usage report carries the formal account name and workspace display", async () => {
  createPlanProvider().oauth.getApiKey?.(credentials({
    access: "synthetic-formal-access",
    accountId: "synthetic-subject:workspace-a",
    orgId: tenant.organizationId,
    projectId: tenant.workspaceId,
    orgName: "Mistral Studio",
    email: "dev@example.test",
  }));
  const report = await planUsageProvider.fetchUsage({
    provider: PLAN_PROVIDER_ID,
    credential: {
      type: "oauth",
      accessToken: "synthetic-formal-access",
      refreshToken: "synthetic-formal-grant",
      accountId: "synthetic-subject:workspace-a",
      orgId: tenant.organizationId,
      projectId: tenant.workspaceId,
      orgName: "Mistral Studio",
      email: "dev@example.test",
    },
  }, { fetch: transport() });
  expect(report?.metadata?.email).toBe("dev@example.test");
  expect(report?.metadata?.orgName).toBe("Mistral Studio");
});

test("usage never sends a legacy bearer to an origin not established by its row", async () => {
  const access = "synthetic-legacy-moved-access";
  rememberCredentialTenant(access, tenant);
  const probe = (send: typeof fetch) => planUsageProvider.fetchUsage({
    provider: PLAN_PROVIDER_ID,
    credential: { type: "oauth", accessToken: access, orgId: tenant.organizationId, projectId: tenant.workspaceId },
  }, { fetch: send });
  let calls = 0;
  process.env.MISTRAL_VIBE_BASE = "https://elsewhere.invalid/v1";
  const send = transport(() => { calls += 1; return undefined; });
  expect(await probe(send)).toBeNull();
  expect(calls).toBe(0);

  process.env.MISTRAL_VIBE_BASE = "https://synthetic-api.test/v1";
  createPlanProvider().oauth.getApiKey?.(credentials({ access, orgId: tenant.organizationId, projectId: tenant.workspaceId }));
  expect((await probe(send))?.metadata?.vibeQuota).toMatchObject({ usedPercent: 12 });
  expect(calls).toBe(2);
  process.env.MISTRAL_VIBE_BASE = "https://elsewhere.invalid/v1";
  expect(await probe(send)).toBeNull();
  expect(calls).toBe(2);
});

test("a bound bearer is not probed once the API base leaves its audience", async () => {
  // A rotation records the audience beside the tenant, so the probe can check it.
  const rotated = await refreshPlan(credentials(), undefined, transport());
  expect(rotated.audience).toBe("https://synthetic-api.test");
  let calls = 0;
  const counting = (async () => { calls += 1; throw new Error("must not fetch"); }) as unknown as typeof fetch;
  process.env.MISTRAL_VIBE_BASE = "https://elsewhere.invalid/v1";
  expect(await planUsageProvider.fetchUsage({
    provider: PLAN_PROVIDER_ID,
    credential: {
      type: "oauth",
      accessToken: rotated.access,
      refreshToken: rotated.refresh,
      accountId: "synthetic-subject:workspace-a",
      orgId: tenant.organizationId,
      projectId: tenant.workspaceId,
    },
  }, { fetch: counting })).toBeNull();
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
  const next = await refreshPlan(credentials({
    access: "synthetic-conflict-old",
    tenant: stale,
    orgId: tenant.organizationId,
    projectId: tenant.workspaceId,
  }), undefined, transport((url) => {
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
