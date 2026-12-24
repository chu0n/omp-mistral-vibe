import { afterEach, beforeEach, expect, mock, test } from "bun:test";
import { createServer } from "node:http";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  OidcError,
  assertOidcDestination,
  discover,
  exchangeAuthorizationCode,
  planRefresh,
  prefetchJwks,
  refreshWithBinding,
  resetOidcCaches,
  validateIdToken,
} from "../extensions/lib/oidc.mjs";
import { startBrowserOidcLogin } from "../extensions/lib/browser-oidc.js";
import {
  LOGIN_TEXT,
  assertPlanCredentialDestination,
  type PlanCredentials,
  loginPlan,
  refreshPlan,
  setLoginWorkspaceUi,
  tenantForAccess,
} from "../extensions/lib/plan.js";
import { startFakeIssuer } from "./fixtures/oidc.mjs";

mock.module("@oh-my-pi/pi-ai/providers/register-builtins", () => ({
  streamOpenAICompletions: () => { throw new Error("Unit tests must not invoke inference"); },
}));
mock.module("@oh-my-pi/pi-ai", () => ({
  createAssistantMessageEventStream: () => { throw new Error("Unit tests must not invoke inference"); },
}));

/** The browser and device paths return credentials; a string is a pasted API key. */
function oidcCredentials(result: PlanCredentials | string): PlanCredentials {
  if (typeof result === "string") throw new Error("expected OIDC credentials");
  return result;
}

const CLIENT_ID = "client-1";
const AUDIENCE = "https://api.test";
const settings = (issuer: string) => ({
  issuer,
  clientId: CLIENT_ID,
  audience: AUDIENCE,
  scope: "openid offline_access email profile",
});

async function freePort(): Promise<number> {
  const server = createServer();
  const listening = Promise.withResolvers<void>();
  server.once("error", listening.reject);
  server.listen(0, "127.0.0.1", listening.resolve);
  await listening.promise;
  const port = server.address().port;
  const closed = Promise.withResolvers<void>();
  server.close(closed.resolve);
  await closed.promise;
  return port;
}

function claims(issuer: { origin: string }, extra: Record<string, unknown> = {}) {
  const now = Math.floor(Date.now() / 1_000);
  return {
    iss: issuer.origin,
    aud: CLIENT_ID,
    sub: "subject-1",
    iat: now,
    exp: now + 900,
    ...extra,
  };
}

const ENV_KEYS = [
  "VIBE_CLI_OIDC_ISSUER",
  "VIBE_CLI_OIDC_CLIENT_ID",
  "VIBE_CLI_OIDC_AUDIENCE",
  "MISTRAL_VIBE_BASE",
  "MISTRAL_VIBE_TENANT",
];
const realEnv = { ...process.env };
beforeEach(() => {
  resetOidcCaches();
  setLoginWorkspaceUi(undefined);
});
afterEach(() => {
  for (const key of ENV_KEYS) {
    if (realEnv[key] === undefined) delete process.env[key];
    else process.env[key] = realEnv[key];
  }
});

test("OIDC destination policy keeps the bearer on its audience origin", () => {
  expect(assertOidcDestination("https://api.mistral.ai/v1", "https://api.mistral.ai")).toBe("https://api.mistral.ai");
  expect(assertOidcDestination("http://127.0.0.1:8899/v1", "https://api.mistral.ai")).toBe("http://127.0.0.1:8899");
  expect(assertOidcDestination("https://api.custom.test/v1", "https://api.custom.test")).toBe("https://api.custom.test");
  // Vibe's registrations declare the regional origins for the global audience.
  expect(assertOidcDestination("https://api.eu.mistral.ai/v1", "https://api.mistral.ai"))
    .toBe("https://api.eu.mistral.ai");
  expect(assertOidcDestination("https://api.us.mistral.ai/v1", "https://api.mistral.ai"))
    .toBe("https://api.us.mistral.ai");
  // Only the declared origins: a lookalike host still carries no valid bearer.
  expect(() => assertOidcDestination("https://api.foo.mistral.ai/v1", "https://api.mistral.ai"))
    .toThrow("not this OIDC audience");
  expect(() => assertOidcDestination("https://api.eu.mistral.ai/v1", "https://api.us.mistral.ai"))
    .toThrow("not this OIDC audience");
  expect(() => assertOidcDestination("http://api.mistral.ai/v1", "https://api.mistral.ai"))
    .toThrow("not this OIDC audience");
  expect(() => assertOidcDestination("https://user:pass@api.mistral.ai/v1", "https://api.mistral.ai"))
    .toThrow("not this OIDC audience");
  expect(() => assertOidcDestination("https://api.mistral.ai/v1", undefined))
    .toThrow("not this OIDC audience");
});

test("discovery rejects a mismatched issuer, missing PKCE, and non-RS256", async () => {
  const issuer = await startFakeIssuer({ clientId: CLIENT_ID });
  const okay = await discover(issuer.origin);
  expect(okay.issuer).toBe(issuer.origin);
  await issuer.close();

  const mismatched = await startFakeIssuer({ clientId: CLIENT_ID });
  const base = mismatched.discovery;
  const original = mismatched.discovery;
  mismatched.discovery = { ...original, issuer: "https://another.test" };
  await expect(discover(mismatched.origin)).rejects.toMatchObject({ code: "DISCOVERY_ISSUER" });
  mismatched.discovery = { ...original, code_challenge_methods_supported: ["plain"] };
  resetOidcCaches();
  await expect(discover(mismatched.origin)).rejects.toMatchObject({ code: "DISCOVERY_PKCE" });
  mismatched.discovery = { ...original, id_token_signing_alg_values_supported: ["HS256"] };
  resetOidcCaches();
  await expect(discover(mismatched.origin)).rejects.toMatchObject({ code: "DISCOVERY_ALG" });
  await mismatched.close();
  expect(base.issuer).toBe(mismatched.origin);
});

test("the code exchange makes exactly one POST and never retries an ambiguous reply", async () => {
  const issuer = await startFakeIssuer({ clientId: CLIENT_ID });
  const token = issuer.mint();
  issuer.tokenHandler = () => ({ body: token });
  const tokens = await exchangeAuthorizationCode({
    tokenEndpoint: `${issuer.origin}/token`,
    clientId: CLIENT_ID,
    code: "code-1",
    redirectUri: "http://127.0.0.1:8766/callback",
    codeVerifier: "v".repeat(64),
  });
  expect(tokens.idToken).toBe(token.id_token);
  expect(issuer.requests.filter((request) => request.path === "/token")).toHaveLength(1);

  issuer.tokenHandler = () => ({ status: 520, body: { error: "server_error" } });
  await expect(exchangeAuthorizationCode({
    tokenEndpoint: `${issuer.origin}/token`,
    clientId: CLIENT_ID,
    code: "code-2",
    redirectUri: "http://127.0.0.1:8766/callback",
    codeVerifier: "v".repeat(64),
  })).rejects.toMatchObject({ code: "GRANT_SPENT" });
  expect(issuer.requests.filter((request) => request.path === "/token")).toHaveLength(2);
  await issuer.close();
});

test("browser OIDC refuses an undeclared API base before any issuer or credential network", async () => {
  process.env.MISTRAL_VIBE_BASE = "https://api.foo.mistral.ai/v1";
  const issuer = await startFakeIssuer({ clientId: CLIENT_ID });
  process.env.VIBE_CLI_OIDC_ISSUER = issuer.origin;
  process.env.VIBE_CLI_OIDC_CLIENT_ID = CLIENT_ID;
  process.env.VIBE_CLI_OIDC_AUDIENCE = AUDIENCE;
  let calls = 0;
  const noFetch = (async () => {
    calls += 1;
    throw new Error("the rejected server must not be reached");
  }) as typeof fetch;
  await expect(loginPlan({
    onPrompt: async () => "yes",
    onAuth: () => { },
  }, "browser_oidc", noFetch, { oidcRedirect: "http://127.0.0.1:9876/callback" }))
    .rejects.toThrow("not this OIDC audience");
  expect(calls).toBe(0);

  process.env.MISTRAL_VIBE_BASE = "https://custom.test/v1";
  const apiKey = await loginPlan({
    onPrompt: async (prompt) => (prompt.riskAcknowledgement ? "yes" : "custom-key"),
  }, "api_key", (async (input) => {
    const url = String(input);
    if (url.endsWith("/models")) return new Response(JSON.stringify({ data: [] }));
    if (url.includes("/billing/budget")) return new Response(JSON.stringify({ vibe_budget: { usage_percentage: 1, initial_budget: 10 } }));
    if (url.includes("/billing/subscription")) return new Response(JSON.stringify({ plan_name: "Custom" }));
    throw new Error(`unexpected request: ${url}`);
  }) as typeof fetch);
  expect(apiKey).toMatchObject({ mode: "api_key", access: "custom-key" });
  expect(() => assertPlanCredentialDestination({ mode: "api_key", access: "custom-key", refresh: "", expires: 1 })).not.toThrow();
  expect(() => assertPlanCredentialDestination({
    access: "oidc",
    refresh: "refresh",
    expires: 1,
    issuer: issuer.origin,
    clientId: CLIENT_ID,
    audience: AUDIENCE,
  })).toThrow("not this OIDC audience");

  const refreshCalls = { count: 0 };
  await expect(refreshPlan({
    access: "old",
    refresh: "refresh",
    expires: 1,
    tenant: { organizationId: "org", workspaceId: "ws" },
    issuer: issuer.origin,
    clientId: CLIENT_ID,
    audience: AUDIENCE,
    subject: "subject-1",
  }, undefined, (async () => {
    refreshCalls.count += 1;
    throw new Error("the rejected server must not be reached");
  }) as typeof fetch)).rejects.toThrow("not this OIDC audience");
  expect(refreshCalls.count).toBe(0);
  await issuer.close();
});

test("ID-token validation rejects tampering, rogue keys, wrong claims, and bad at_hash", async () => {
  const issuer = await startFakeIssuer({ clientId: CLIENT_ID });
  const nonce = "nonce-1";
  const tokens = issuer.mint({ nonce });
  const valid = await validateIdToken({
    idToken: tokens.id_token,
    issuer: issuer.origin,
    clientId: CLIENT_ID,
    nonce,
    jwksUri: `${issuer.origin}/jwks`,
  });
  expect(valid.claims.sub).toBe("subject-1");

  const parts = tokens.id_token.split(".");
  const tampered = `${parts[0]}.${Buffer.from(JSON.stringify({ ...claims(issuer), sub: "attacker" })).toString("base64url")}.${parts[2]}`;
  await expect(validateIdToken({
    idToken: tampered,
    issuer: issuer.origin,
    clientId: CLIENT_ID,
    nonce,
    jwksUri: `${issuer.origin}/jwks`,
  })).rejects.toMatchObject({ code: "JWT_SIGNATURE" });

  const rogue = issuer.rogueSigner();
  const rogueToken = rogue.sign(claims(issuer, { nonce }));
  await expect(validateIdToken({
    idToken: rogueToken,
    issuer: issuer.origin,
    clientId: CLIENT_ID,
    nonce,
    jwksUri: `${issuer.origin}/jwks`,
  })).rejects.toMatchObject({ code: "JWT_KID_UNKNOWN" });

  const noNonce = issuer.mint({ sub: "subject-1" }).id_token;
  await expect(validateIdToken({
    idToken: noNonce,
    issuer: issuer.origin,
    clientId: CLIENT_ID,
    nonce,
    nonceRequired: true,
    jwksUri: `${issuer.origin}/jwks`,
  })).rejects.toMatchObject({ code: "JWT_NONCE" });

  const multiAudience = issuer.mint({ aud: [CLIENT_ID, "other"], nonce }).id_token;
  await expect(validateIdToken({
    idToken: multiAudience,
    issuer: issuer.origin,
    clientId: CLIENT_ID,
    nonce,
    jwksUri: `${issuer.origin}/jwks`,
  })).rejects.toMatchObject({ code: "JWT_AZP" });

  const badHash = issuer.mint({ nonce, at_hash: "wrong" }).id_token;
  await expect(validateIdToken({
    idToken: badHash,
    issuer: issuer.origin,
    clientId: CLIENT_ID,
    nonce,
    accessToken: "access-token",
    jwksUri: `${issuer.origin}/jwks`,
  })).rejects.toMatchObject({ code: "JWT_AT_HASH" });
  await issuer.close();
});

test("signed ID-token time errors explain clock skew without extending the tolerance", async () => {
  const issuer = await startFakeIssuer({ clientId: CLIENT_ID });
  const now = 1_800_000_000;
  const validate = (extra: Record<string, number>) => validateIdToken({
    idToken: issuer.mint({ iat: now - 600, exp: now + 600, ...extra }).id_token,
    issuer: issuer.origin,
    clientId: CLIENT_ID,
    jwksUri: `${issuer.origin}/jwks`,
    now: () => now * 1_000,
  });
  try {
    await expect(validate({ iat: now + 300, nbf: now + 300 })).resolves.toHaveProperty("claims.sub", "subject-1");
    await expect(validate({ exp: now - 300 })).resolves.toHaveProperty("claims.exp", now - 300);
    for (const [extra, code] of [
      [{ exp: now - 301 }, "JWT_EXPIRED"],
      [{ nbf: now + 301 }, "JWT_NOT_YET_VALID"],
      [{ iat: now + 301 }, "JWT_IAT_FUTURE"],
    ] as const) {
      await expect(validate(extra)).rejects.toMatchObject({ code, message: expect.stringContaining("check your system clock") });
    }
  } finally {
    await issuer.close();
  }
});

test("beforePost runs only after discovery and before the token POST", async () => {
  const issuer = await startFakeIssuer({ clientId: CLIENT_ID });
  let tokenCalls = 0;
  let hooks = 0;
  await expect(refreshWithBinding({
    stored: {
      issuer: issuer.origin,
      clientId: CLIENT_ID,
      audience: AUDIENCE,
      subject: "subject-1",
      refreshToken: "refresh-old",
    },
    fetch: (async (input) => {
      const url = String(input);
      if (url.includes("/.well-known/openid-configuration")) return new Response(JSON.stringify(issuer.discovery));
      if (url.endsWith("/jwks")) return new Response(JSON.stringify(issuer.jwks));
      tokenCalls += 1;
      return new Response(JSON.stringify(issuer.mint({ sub: "subject-1" })));
    }) as typeof fetch,
    beforePost: () => {
      hooks += 1;
      throw new Error("synthetic ledger full");
    },
  })).rejects.toThrow("synthetic ledger full");
  expect(hooks).toBe(1);
  expect(tokenCalls).toBe(0);
  await issuer.close();
});

test("JWKS filtering ignores a key that cannot verify and bounds unknown-kid refetch", async () => {
  const issuer = await startFakeIssuer({ clientId: CLIENT_ID });
  const signer = issuer.mint({ nonce: "n" });
  const original = issuer.jwks;
  issuer.jwks = { keys: [{ ...original.keys[0], key_ops: ["encrypt"] }] };
  await expect(validateIdToken({
    idToken: signer.id_token,
    issuer: issuer.origin,
    clientId: CLIENT_ID,
    nonce: "n",
    jwksUri: `${issuer.origin}/jwks`,
  })).rejects.toMatchObject({ code: "JWKS_KEYS" });

  issuer.jwks = original;
  resetOidcCaches();
  const before = issuer.requests.filter((request) => request.path === "/jwks").length;
  const rogue = issuer.rogueSigner().sign(claims(issuer, { nonce: "n" }));
  await expect(validateIdToken({
    idToken: rogue,
    issuer: issuer.origin,
    clientId: CLIENT_ID,
    nonce: "n",
    jwksUri: `${issuer.origin}/jwks`,
  })).rejects.toMatchObject({ code: "JWT_KID_UNKNOWN" });
  const after = issuer.requests.filter((request) => request.path === "/jwks").length;
  expect(after - before).toBe(2);
  await issuer.close();
});

test("refresh uses the stored binding, prefetches before POST, and refuses an unbound row", async () => {
  const issuer = await startFakeIssuer({ clientId: CLIENT_ID });
  const old = issuer.mint({ sub: "subject-1" });
  const fresh = issuer.mint({ sub: "subject-1", nonce: "login-nonce" }, { refreshToken: "refresh-new" });
  issuer.tokenHandler = () => ({ body: fresh });
  const stored = {
    issuer: issuer.origin,
    clientId: CLIENT_ID,
    audience: AUDIENCE,
    subject: "subject-1",
    nonce: "login-nonce",
    refreshToken: "refresh-old",
  };
  const next = await refreshWithBinding({ stored, fetch: fetch });
  expect(next.idToken).toBe(fresh.id_token);
  expect(next.subject).toBe("subject-1");
  expect(next.refreshToken).toBe("refresh-new");
  expect(issuer.requests.filter((request) => request.path === "/token")).toHaveLength(1);
  expect(issuer.requests.filter((request) => request.path === "/jwks").length).toBeGreaterThan(0);

  expect(planRefresh({})).toEqual({ mode: "relogin", reason: "unbound" });
  await expect(refreshWithBinding({ stored: { refreshToken: "refresh-old" }, fetch }))
    .rejects.toMatchObject({ code: "MIGRATION_RELOGIN" });
  await issuer.close();
  expect(old.id_token).toContain(".");
});

test("refresh cancels before the POST but finishes a bounded rotation after it", async () => {
  const issuer = await startFakeIssuer({ clientId: CLIENT_ID });
  const fresh = issuer.mint({ sub: "subject-1" });
  issuer.tokenHandler = () => ({ body: fresh });
  const stored = {
    issuer: issuer.origin,
    clientId: CLIENT_ID,
    audience: AUDIENCE,
    subject: "subject-1",
    refreshToken: "refresh-old",
  };

  const controller = new AbortController();
  controller.abort();
  await expect(refreshWithBinding({ stored, fetch, signal: controller.signal }))
    .rejects.toMatchObject({ code: "CALLBACK_ABORTED" });
  expect(issuer.requests.filter((request) => request.path === "/token")).toHaveLength(0);

  const after = new AbortController();
  issuer.tokenHandler = () => {
    after.abort(new Error("turn cancelled"));
    return { body: fresh };
  };
  const rotated = await refreshWithBinding({ stored, fetch, signal: after.signal });
  expect(rotated.idToken).toBe(fresh.id_token);
  expect(issuer.requests.filter((request) => request.path === "/token")).toHaveLength(1);
  await issuer.close();
});

test("refresh rejects a missing ID token or another subject, and stored binding beats ambient env", async () => {
  const issuer = await startFakeIssuer({ clientId: CLIENT_ID });
  const stored = {
    issuer: issuer.origin,
    clientId: CLIENT_ID,
    audience: AUDIENCE,
    subject: "subject-1",
    refreshToken: "refresh-old",
  };
  issuer.tokenHandler = () => ({ body: { access_token: "access", token_type: "Bearer", expires_in: 900 } });
  await expect(refreshWithBinding({ stored, fetch })).rejects.toMatchObject({ code: "REFRESH_SCHEMA" });

  issuer.tokenHandler = () => ({ body: issuer.mint({ sub: "attacker" }, { refreshToken: "next" }) });
  await expect(refreshWithBinding({ stored, fetch })).rejects.toMatchObject({ code: "JWT_SUBJECT_MISMATCH" });

  process.env.VIBE_CLI_OIDC_ISSUER = "https://other-issuer.test";
  const fresh = issuer.mint({ sub: "subject-1" }, { refreshToken: "next" });
  issuer.tokenHandler = () => ({ body: fresh });
  const next = await refreshWithBinding({ stored, fetch });
  expect(next.issuer).toBe(issuer.origin);
  expect(next.idToken).toBe(fresh.id_token);
  expect(issuer.requests.filter((request) => request.path === "/token")).toHaveLength(3);
  await issuer.close();
});

test("a prefetch failure spends no refresh token", async () => {
  const issuer = await startFakeIssuer({ clientId: CLIENT_ID });
  issuer.jwks = { keys: [] };
  const stored = {
    issuer: issuer.origin,
    clientId: CLIENT_ID,
    audience: AUDIENCE,
    subject: "subject-1",
    refreshToken: "refresh-old",
  };
  await expect(refreshWithBinding({ stored, fetch })).rejects.toBeInstanceOf(OidcError);
  expect(issuer.requests.filter((request) => request.path === "/token")).toHaveLength(0);
  await issuer.close();
});

test("browser OIDC binds the registered redirect, validates nonce, and closes the listener", async () => {
  const issuer = await startFakeIssuer({ clientId: CLIENT_ID });
  const port = await freePort();
  const redirectUri = `http://127.0.0.1:${port}/callback`;
  let nonce = "";
  let opened = 0;
  const credentials = await startBrowserOidcLogin({
    onPrompt: async () => "yes",
    onAuth: (info) => {
      opened += 1;
      const url = new URL(info.url);
      nonce = url.searchParams.get("nonce") ?? "";
      const callback = new URL(redirectUri);
      callback.searchParams.set("code", "code-1");
      callback.searchParams.set("state", url.searchParams.get("state") ?? "");
      void fetch(callback);
    },
  }, settings(issuer.origin), (async (input, init) => {
    const url = String(input);
    if (url.includes("/.well-known/openid-configuration")) return new Response(JSON.stringify(issuer.discovery));
    if (url.endsWith("/jwks")) return new Response(JSON.stringify(issuer.jwks));
    if (url.endsWith("/token")) {
      return new Response(JSON.stringify(issuer.mint({ nonce })));
    }
    throw new Error(`unexpected request: ${url}`);
  }) as typeof fetch, { redirectUri });
  expect(opened).toBe(1);
  expect(credentials.subject).toBe("subject-1");
  expect(credentials.issuer).toBe(issuer.origin);
  expect(credentials.nonce).toBe(nonce);
  await issuer.close();

  const reused = createServer();
  const relisten = Promise.withResolvers<void>();
  reused.once("error", relisten.reject);
  reused.listen(port, "127.0.0.1", relisten.resolve);
  await relisten.promise;
  const reclosed = Promise.withResolvers<void>();
  reused.close(reclosed.resolve);
  await reclosed.promise;
});

test("a callback accepted while onAuth awaits is not lost", async () => {
  const issuer = await startFakeIssuer({ clientId: CLIENT_ID });
  const port = await freePort();
  const redirectUri = `http://127.0.0.1:${port}/callback`;
  let nonce = "";
  const credentials = await startBrowserOidcLogin({
    onAuth: async (info) => {
      const url = new URL(info.url);
      nonce = url.searchParams.get("nonce") ?? "";
      const callback = new URL(redirectUri);
      callback.searchParams.set("code", "code-fast");
      callback.searchParams.set("state", url.searchParams.get("state") ?? "");
      const response = await fetch(callback);
      expect(response.ok).toBe(true);
    },
  }, settings(issuer.origin), (async (input) => {
    const url = String(input);
    if (url.includes("/.well-known/openid-configuration")) return new Response(JSON.stringify(issuer.discovery));
    if (url.endsWith("/jwks")) return new Response(JSON.stringify(issuer.jwks));
    if (url.endsWith("/token")) return new Response(JSON.stringify(issuer.mint({ nonce })));
    throw new Error(`unexpected request: ${url}`);
  }) as typeof fetch, { redirectUri });
  expect(credentials.subject).toBe("subject-1");
  expect(credentials.nonce).toBe(nonce);
  await issuer.close();
});

test("a callback denial during async onAuth is handled and stores nothing", async () => {
  const issuer = await startFakeIssuer({ clientId: CLIENT_ID });
  const port = await freePort();
  const redirectUri = `http://127.0.0.1:${port}/callback`;
  let tokenCalls = 0;
  const started = Promise.withResolvers<void>();
  const hold = Promise.withResolvers<void>();
  const pending = startBrowserOidcLogin({
    onAuth: async (info) => {
      const url = new URL(info.url);
      const callback = new URL(redirectUri);
      callback.searchParams.set("error", "access_denied");
      callback.searchParams.set("state", url.searchParams.get("state") ?? "");
      await fetch(callback);
      started.resolve();
      await hold.promise;
    },
  }, settings(issuer.origin), (async (input) => {
    const url = String(input);
    if (url.includes("/.well-known/openid-configuration")) return new Response(JSON.stringify(issuer.discovery));
    tokenCalls += 1;
    throw new Error(`unexpected request: ${url}`);
  }) as typeof fetch, { redirectUri });
  const outcome = pending.catch((caught) => caught);
  await started.promise;
  hold.resolve();
  const error = await outcome;
  expect(error).toBeInstanceOf(OidcError);
  expect(error.code).toBe("CALLBACK_DENIED");
  expect(tokenCalls).toBe(0);
  await issuer.close();
});

test("an abort during async onAuth rejects once and closes the listener", async () => {
  const issuer = await startFakeIssuer({ clientId: CLIENT_ID });
  const port = await freePort();
  const redirectUri = `http://127.0.0.1:${port}/callback`;
  const controller = new AbortController();
  const started = Promise.withResolvers<void>();
  const hold = Promise.withResolvers<void>();
  const pending = startBrowserOidcLogin({
    signal: controller.signal,
    onAuth: async () => {
      started.resolve();
      await hold.promise;
    },
  }, settings(issuer.origin), (async (input) => {
    const url = String(input);
    if (url.includes("/.well-known/openid-configuration")) return new Response(JSON.stringify(issuer.discovery));
    throw new Error(`unexpected request: ${url}`);
  }) as typeof fetch, { redirectUri });
  const outcome = pending.catch((caught) => caught);
  await started.promise;
  controller.abort();
  const error = await outcome;
  expect(error).toBeInstanceOf(OidcError);
  expect(error.code).toBe("CALLBACK_ABORTED");
  hold.resolve();
  const reused = createServer();
  const listening = Promise.withResolvers<void>();
  reused.once("error", listening.reject);
  reused.listen(port, "127.0.0.1", listening.resolve);
  await listening.promise;
  const closed = Promise.withResolvers<void>();
  reused.close(closed.resolve);
  await closed.promise;
  await issuer.close();
});

test("a timeout during async onAuth is handled", async () => {
  const issuer = await startFakeIssuer({ clientId: CLIENT_ID });
  const port = await freePort();
  const redirectUri = `http://127.0.0.1:${port}/callback`;
  const started = Promise.withResolvers<void>();
  const hold = Promise.withResolvers<void>();
  const pending = startBrowserOidcLogin({
    onAuth: async () => {
      started.resolve();
      await hold.promise;
    },
  }, settings(issuer.origin), (async (input) => {
    const url = String(input);
    if (url.includes("/.well-known/openid-configuration")) return new Response(JSON.stringify(issuer.discovery));
    throw new Error(`unexpected request: ${url}`);
  }) as typeof fetch, { redirectUri, timeoutMs: 1 });
  const outcome = pending.catch((caught) => caught);
  await started.promise;
  const error = await outcome;
  expect(error).toBeInstanceOf(OidcError);
  expect(error.code).toBe("CALLBACK_TIMEOUT");
  hold.resolve();
  await issuer.close();
});

test("a busy browser callback port recommends device code without opening a browser", async () => {
  const issuer = await startFakeIssuer({ clientId: CLIENT_ID });
  let browserOpened = false;
  try {
    await expect(startBrowserOidcLogin({
      onAuth: () => { browserOpened = true; },
    }, settings(issuer.origin), (async (input) => {
      expect(String(input)).toContain("/.well-known/openid-configuration");
      return new Response(JSON.stringify(issuer.discovery));
    }) as typeof fetch, {
      redirectUri: `${issuer.origin}/callback`,
    })).rejects.toMatchObject({
      code: "PORT_IN_USE",
      message: expect.stringContaining("choose device code"),
    });
    expect(browserOpened).toBe(false);
  } finally {
    await issuer.close();
  }
});

test("a rejecting async onAuth keeps its sanitized failure and stores nothing", async () => {
  const issuer = await startFakeIssuer({ clientId: CLIENT_ID });
  const port = await freePort();
  const redirectUri = `http://127.0.0.1:${port}/callback`;
  const error = await startBrowserOidcLogin({
    onAuth: async () => {
      throw new Error("synthetic-onauth-secret");
    },
  }, settings(issuer.origin), (async (input) => {
    const url = String(input);
    if (url.includes("/.well-known/openid-configuration")) return new Response(JSON.stringify(issuer.discovery));
    throw new Error(`unexpected request: ${url}`);
  }) as typeof fetch, { redirectUri }).catch((caught) => caught);
  expect(error).toBeInstanceOf(OidcError);
  expect(error.code).toBe("BROWSER_FAILED");
  expect(error.message).not.toContain("synthetic-onauth-secret");
  await issuer.close();
});

test("browser login accepts a hidden budget but rejects identity, catalogue and workspace failures", async () => {
  const issuer = await startFakeIssuer({ clientId: CLIENT_ID });
  process.env.VIBE_CLI_OIDC_ISSUER = issuer.origin;
  process.env.VIBE_CLI_OIDC_CLIENT_ID = CLIENT_ID;
  process.env.VIBE_CLI_OIDC_AUDIENCE = AUDIENCE;
  process.env.MISTRAL_VIBE_BASE = `${AUDIENCE}/v1`;
  const previousTenant = process.env.MISTRAL_VIBE_TENANT;
  const dir = mkdtempSync(join(tmpdir(), "vibe-oidc-"));
  process.env.MISTRAL_VIBE_TENANT = join(dir, "tenant.json");
  const port = await freePort();
  const redirectUri = `http://127.0.0.1:${port}/callback`;
  const prompts: string[] = [];

  const run = async (overrides: {
    workspaces?: unknown;
    models?: unknown;
    budget?: unknown;
    budgetStatus?: number;
    nonce?: string;
    promptAnswer?: string;
  } = {}) => {
    let nonce = "";
    const warnings: string[] = [];
    prompts.length = 0;
    return loginPlan({
      onPrompt: async (prompt) => {
        prompts.push(prompt.message);
        // The accept step after the browser needs a chosen workspace.
        return prompt.riskAcknowledgement ? "yes" : overrides.promptAnswer ?? "1";
      },
      onProgress: (message) => warnings.push(message),
      onAuth: (info) => {
        const url = new URL(info.url);
        nonce = overrides.nonce ?? url.searchParams.get("nonce") ?? "";
        const callback = new URL(redirectUri);
        callback.searchParams.set("code", "code-1");
        callback.searchParams.set("state", url.searchParams.get("state") ?? "");
        void fetch(callback);
      },
    }, "browser_oidc", (async (input) => {
      const url = String(input);
      if (url.includes("/.well-known/openid-configuration")) return new Response(JSON.stringify(issuer.discovery));
      if (url.endsWith("/jwks")) return new Response(JSON.stringify(issuer.jwks));
      if (url.endsWith("/token")) return new Response(JSON.stringify(issuer.mint({ nonce })));
      if (url.includes("/users/me/workspaces")) {
        return new Response(JSON.stringify(overrides.workspaces ?? {
          workspaces: [{ id: "ws-1", organization_id: "org-1" }],
        }));
      }
      if (url.endsWith("/models")) {
        return new Response(JSON.stringify(overrides.models ?? { data: [] }), {
          status: overrides.models === undefined ? 200 : 401,
        });
      }
      if (url.includes("/billing/budget")) {
        return new Response(JSON.stringify(overrides.budget ?? {}), {
          status: overrides.budget === undefined ? 403 : overrides.budgetStatus ?? 200,
        });
      }
      if (url.includes("/billing/subscription")) return new Response(JSON.stringify({ plan_name: "EDU" }));
      throw new Error(`unexpected request: ${url}`);
    }) as typeof fetch, { oidcRedirect: redirectUri });
  };

  const ok = await run();
  expect(ok).toMatchObject({
    issuer: issuer.origin,
    clientId: CLIENT_ID,
    subject: "subject-1",
    tenant: { organizationId: "org-1", workspaceId: "ws-1" },
  });
  expect(tenantForAccess((ok as { access: string }).access)).toEqual({
    organizationId: "org-1",
    workspaceId: "ws-1",
  });
  // The browser returns to a confirmation, not straight into a stored credential:
  // the account is named and the billed workspace is chosen.
  expect(prompts[0]).toContain("accept the risk");
  expect(prompts[1]).toContain(LOGIN_TEXT.workspaceTitle);
  expect(prompts[1]).toMatch(/Signed in as |this account/);
  expect(prompts[1]).toContain("org-1");

  await expect(run({ workspaces: { workspaces: [] } })).rejects.toThrow("no workspace");
  // Declining or mistyping the accept step ends the sign-in with nothing stored.
  await expect(run({ promptAnswer: "no" })).rejects.toThrow("no Vibe workspace was selected");
  expect(tenantForAccess((ok as { access: string }).access)).toEqual({
    organizationId: "org-1",
    workspaceId: "ws-1",
  });
  await expect(run({ models: {} })).rejects.toThrow("catalogue");
  await expect(run({ budget: { detail: "Unauthorized" }, budgetStatus: 401 })).rejects.toThrow("budget");

  // The session's picker replaces the numeric workspace prompt when the host
  // exposes one, and a host without it still gets the select dialog.
  const twoWorkspaces = {
    workspaces: [
      { id: "ws-1", organization_id: "org-1", name: "Alpha" },
      { id: "ws-2", organization_id: "org-2", name: "Beta" },
    ],
  };
  // The session handler installs the host UI; a provider login then reaches it.
  let pickerLabels: string[] = [];
  const { default: plugin } = await import("../extensions/index.js");
  const handlers = new Map<string, (...args: unknown[]) => unknown>();
  plugin({
    on: (name: string, handler: (...args: unknown[]) => unknown) => handlers.set(name, handler),
    registerProvider: () => { },
    registerCommand: () => { },
    registerFlag: () => { },
    getFlag: () => undefined,
    getThinkingLevel: () => "high",
  } as never);
  const previousLiveModels = process.env.MISTRAL_VIBE_LIVE_MODELS;
  process.env.MISTRAL_VIBE_LIVE_MODELS = "0";
  await handlers.get("session_start")!({}, {
    hasUI: true,
    ui: {
      setStatus: () => { },
      notify: () => { },
      searchSelect: async (_title: string, source: {
        search: (query: string) => Promise<{ items: Array<{ value: unknown; label: string }> }>;
      }) => {
        const page = await source.search("");
        pickerLabels = page.items.map(item => item.label);
        return page.items[1]!.value;
      },
    },
    modelRegistry: { authStorage: { credentials: { list: () => [] } } },
    cwd: process.cwd(),
  });
  if (previousLiveModels === undefined) delete process.env.MISTRAL_VIBE_LIVE_MODELS;
  else process.env.MISTRAL_VIBE_LIVE_MODELS = previousLiveModels;
  prompts.length = 0;
  const picked = await run({ workspaces: twoWorkspaces });
  expect(oidcCredentials(picked).tenant).toMatchObject({ organizationId: "org-2", workspaceId: "ws-2" });
  expect(oidcCredentials(picked).orgName).toBe("Beta");
  expect(pickerLabels).toEqual(["Alpha · org-1", "Beta · org-2"]);
  expect(prompts.some(message => message.includes(LOGIN_TEXT.workspaceTitle))).toBe(false);

  setLoginWorkspaceUi({ select: async (_title, labels) => labels[1]! });
  prompts.length = 0;
  const selected = await run({ workspaces: twoWorkspaces });
  expect(oidcCredentials(selected).tenant).toMatchObject({ organizationId: "org-2", workspaceId: "ws-2" });
  expect(prompts.some(message => message.includes(LOGIN_TEXT.workspaceTitle))).toBe(false);

  // Cancelling the picker ends the sign-in with nothing stored.
  setLoginWorkspaceUi({ searchSelect: async () => undefined });
  await expect(run({ workspaces: twoWorkspaces })).rejects.toThrow("no Vibe workspace was selected");

  // A host that refuses the picker falls back to the text prompt.
  setLoginWorkspaceUi({
    searchSelect: async () => {
      throw new Error("host refused");
    },
  });
  prompts.length = 0;
  const fallback = await run({ workspaces: twoWorkspaces, promptAnswer: "2" });
  expect(oidcCredentials(fallback).tenant).toMatchObject({ organizationId: "org-2", workspaceId: "ws-2" });
  expect(prompts.some(message => message.includes(LOGIN_TEXT.workspaceTitle))).toBe(true);
  setLoginWorkspaceUi(undefined);

  const wrongNonce = "wrong-nonce";
  await expect(run({ nonce: wrongNonce })).rejects.toThrow("nonce");

  await issuer.close();
  rmSync(dir, { recursive: true, force: true });
  if (previousTenant === undefined) delete process.env.MISTRAL_VIBE_TENANT;
  else process.env.MISTRAL_VIBE_TENANT = previousTenant;
});

test("prefetchJwks fails before a refresh POST on an unreachable key set", async () => {
  const issuer = await startFakeIssuer({ clientId: CLIENT_ID });
  await expect(prefetchJwks({ jwksUri: `${issuer.origin}/missing` })).rejects.toMatchObject({ code: "JWKS_HTTP" });
  await issuer.close();
});
