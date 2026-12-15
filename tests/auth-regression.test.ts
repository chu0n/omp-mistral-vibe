import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DEFAULT_BINDING } from "../extensions/lib/oidc.mjs";
import { createSigner } from "./fixtures/oidc.mjs";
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

test("a refresh killed after the POST leaves one account-scoped pending marker", async () => {
  const reached = Promise.withResolvers<void>();
  let tokenCalls = 0;
  const stalled = transport((url) => {
    if (!url.endsWith("/token")) return undefined;
    tokenCalls += 1;
    reached.resolve();
    return new Promise<Response>(() => { }) as unknown as Response;
  });
  const pending = refreshPlan(credentials(), undefined, stalled);
  await reached.promise;
  expect(refreshQuarantineFiles()).toHaveLength(1);

  const retried = await refreshPlan(credentials(), undefined, transport((url) => {
    if (url.endsWith("/token")) tokenCalls += 1;
    return undefined;
  })).catch((caught) => caught);
  expect(retried.message).toContain("previous rotation outcome was unconfirmed");
  expect(tokenCalls).toBe(1);
  void pending;
});

test("a stale marker permits a non-rotating success and clears that marker", async () => {
  const ambiguous = transport((url) => url.endsWith("/token")
    ? new Response("{", { status: 200 })
    : undefined);
  await refreshPlan(credentials(), undefined, ambiguous).catch(() => { });
  expect(refreshQuarantineFiles()).toHaveLength(1);
  await refreshPlan(credentials({ refresh: "synthetic-second" }), undefined, ambiguous).catch(() => { });
  expect(refreshQuarantineFiles()).toHaveLength(1);

  const next = await refreshPlan(
    credentials({ refresh: "synthetic-rotated" }),
    undefined,
    transport((url) => url.endsWith("/token")
      ? json(tokenBody({}, { refresh_token: "synthetic-rotated" }))
      : undefined),
  );
  expect(next.refresh).toBe("synthetic-rotated");
  expect(refreshQuarantineFiles()).toHaveLength(0);
});

test("a successful rotation fences the old grant until the host stores its replacement", async () => {
  let tokenCalls = 0;
  const send = (refresh: string) => transport((url) => {
    if (!url.endsWith("/token")) return undefined;
    tokenCalls += 1;
    return json(tokenBody({}, { refresh_token: refresh }));
  });
  const original = credentials();
  const next = await refreshPlan(original, undefined, send("synthetic-next"));
  expect(next.refresh).toBe("synthetic-next");
  expect(refreshQuarantineFiles()).toHaveLength(1);

  // The hook returned, but a crashed host may still hold the original row.
  await expect(refreshPlan(original, undefined, send("must-not-be-issued")))
    .rejects.toThrow("previous rotation outcome was unconfirmed");
  expect(tokenCalls).toBe(1);

  const newer = await refreshPlan(next, undefined, send("synthetic-newer"));
  expect(newer.refresh).toBe("synthetic-newer");
  expect(tokenCalls).toBe(2);
  expect(refreshQuarantineFiles()).toHaveLength(1);
});

test("one subject's workspace markers stay independent and bounded", async () => {
  const tenantB = { organizationId: "synthetic-org", workspaceId: "synthetic-workspace-b" };
  const ambiguous = transport((url) => url.endsWith("/token")
    ? new Response("{", { status: 200 })
    : undefined);
  await refreshPlan(credentials(), undefined, ambiguous).catch(() => { });
  const [fileA] = refreshQuarantineFiles();
  expect(fileA).toBeString();

  await refreshPlan(credentials({
    tenant,
    orgId: tenantB.organizationId,
    projectId: tenantB.workspaceId,
    refresh: "synthetic-b",
  }), undefined, ambiguous).catch(() => { });
  const afterBoth = refreshQuarantineFiles();
  expect(afterBoth).toHaveLength(2);
  expect(afterBoth).toContain(fileA as string);

  await refreshPlan(
    credentials({
      tenant,
      orgId: tenantB.organizationId,
      projectId: tenantB.workspaceId,
      refresh: "synthetic-b-rotated",
    }),
    undefined,
    transport((url) => url.endsWith("/token")
      ? json(tokenBody({}, { refresh_token: "synthetic-b-rotated" }))
      : undefined),
  );
  const afterB = refreshQuarantineFiles();
  expect(afterB).toEqual([fileA]);
});

test("malformed pending state fails closed without a token POST", async () => {
  const ambiguous = transport((url) => url.endsWith("/token")
    ? new Response("{", { status: 200 })
    : undefined);
  await refreshPlan(credentials(), undefined, ambiguous).catch(() => { });
  const [file] = refreshQuarantineFiles();
  expect(file).toBeString();
  const malformed = [
    "{",
    ...["", "not-a-digest", "f".repeat(63), "g".repeat(64), "F".repeat(64)].map(
      (grant) => JSON.stringify({ version: 1, grant, reason: "refresh_pending" }),
    ),
  ];
  for (const raw of malformed) {
    writeFileSync(join(root, "profile-a", file as string), raw);
    let tokenCalls = 0;
    const error = await refreshPlan(credentials({ refresh: "synthetic-other" }), undefined, transport((url) => {
      if (url.endsWith("/token")) tokenCalls += 1;
      return undefined;
    })).catch((caught) => caught);
    expect(error.message).toContain("refresh state is unreadable");
    expect(tokenCalls).toBe(0);
  }
});

test("a digest-less marker from a pre-release build blocks refresh until sign-in", async () => {
  const ambiguous = transport((url) => url.endsWith("/token")
    ? new Response("{", { status: 200 })
    : undefined);
  await refreshPlan(credentials(), undefined, ambiguous).catch(() => { });
  const [file] = refreshQuarantineFiles();
  writeFileSync(join(root, "profile-a", file as string), JSON.stringify({ version: 1, reason: "REFRESH_UNKNOWN" }));
  let tokenCalls = 0;
  await expect(refreshPlan(credentials({ refresh: "synthetic-other" }), undefined, transport((url) => {
    if (url.endsWith("/token")) tokenCalls += 1;
    return undefined;
  }))).rejects.toThrow("previous rotation outcome was unconfirmed");
  expect(tokenCalls).toBe(0);

  await loginPlan({
    onPrompt: async () => "yes",
    onProgress: () => { },
    onDeviceCode: () => { },
    onAuth: () => { },
  }, "device_code", transport());
  expect(refreshQuarantineFiles()).toHaveLength(0);
});

test("fresh sign-in clears the account's pending marker", async () => {
  const ambiguous = transport((url) => url.endsWith("/token")
    ? new Response("{", { status: 200 })
    : undefined);
  await refreshPlan(credentials(), undefined, ambiguous).catch(() => { });
  expect(refreshQuarantineFiles()).toHaveLength(1);

  const signedIn = await loginPlan({
    onPrompt: async () => "yes",
    onProgress: () => { },
    onDeviceCode: () => { },
    onAuth: () => { },
  }, "device_code", transport());
  expect(signedIn.subject).toBe("synthetic-subject");
  expect(refreshQuarantineFiles()).toHaveLength(0);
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
    ? json({ workspaces: [{ organization_id: "org-1" }, { id: "ws-good", organization_id: "org-good" }] })
    : undefined);
  const next = await refreshPlan(credentials({ access: "synthetic-malformed-old", tenant: undefined }), undefined, send);
  expect(next.tenant).toEqual({ organizationId: "org-good", workspaceId: "ws-good" });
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
    }))).rejects.toThrow("needs a fresh /login");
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

test("refresh cancellation during budget validation never spends rotating token", async () => {
  const controller = new AbortController();
  let tokenCalls = 0;
  const send = transport((url) => {
    if (url.endsWith("/billing/budget")) return abortingJson(controller, budget);
    if (url.endsWith("/token")) tokenCalls += 1;
    return undefined;
  });
  await expect(refreshPlan(credentials(), controller.signal, send)).rejects.toThrow("synthetic cancellation");
  expect(tokenCalls).toBe(0);
  expect(readdirSync(root)).toEqual([]);
});

test("browser exchange never returns a key after response-body cancellation", async () => {
  const controller = new AbortController();
  await expect(browserSignIn({
    signal: controller.signal, onAuth() { }, fetch: transport((url) => {
      if (!url.endsWith("/exchange")) return undefined;
      return abortingJson(controller, { api_key: "synthetic-key" });
    })
  })).rejects.toThrow("synthetic cancellation");
});

test("refresh never replays a rotating token after a dropped response", async () => {
  let tokenCalls = 0;
  const error = await refreshPlan(credentials(), undefined,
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
