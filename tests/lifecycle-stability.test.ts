/**
 * Lifecycle and network-failure recovery over real loopback sockets.
 *
 * These paths were previously pinned with injected fetch doubles, which cannot
 * prove that an abort, a reset, or a request deadline actually releases the
 * socket. Every request here goes through the runtime's own `fetch`; the server
 * counts connections and the assertions read the consumer's exact outcome.
 *
 * Short real waits are intentional: socket teardown, abort propagation, and
 * Retry-After pacing are the subject, and fake time cannot exercise the
 * platform's real socket behavior.
 */

import { afterEach, beforeEach, expect, mock, test } from "bun:test";
import {
  createServer,
  type IncomingMessage,
  type Server,
  type ServerResponse,
} from "node:http";
import type { AddressInfo, Socket } from "node:net";
import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { UsageReport } from "@oh-my-pi/pi-ai";
import {
  catalogueStatus,
  fetchLiveCatalogue,
  readScopedRoster,
  resetCatalogueState,
} from "../extensions/lib/catalog.js";
import {
  PLAN_PROVIDER_ID,
  readQuota,
  refreshPlan,
  requestQuota,
  type PlanCredentials,
  type PlanTenant,
} from "../extensions/lib/plan.js";
import { usageCredentialKey } from "../extensions/lib/usage.js";
import { createSigner } from "./fixtures/oidc.mjs";

// The plugin imports the host transport; an accidental inference dispatch must fail.
mock.module("@oh-my-pi/pi-ai/providers/register-builtins", () => ({
  streamOpenAICompletions: () => {
    throw new Error("No inference allowed in offline tests");
  },
}));
mock.module("@oh-my-pi/pi-ai", () => ({
  createAssistantMessageEventStream: () => {
    throw new Error("No inference allowed in offline tests");
  },
}));

const envKeys = [
  "HOME", "USERPROFILE", "PI_CODING_AGENT_DIR", "PI_PROFILE", "OMP_PROFILE",
  "MISTRAL_VIBE_BASE", "MISTRAL_VIBE_QUOTA", "MISTRAL_VIBE_TENANT", "MISTRAL_VIBE_CATALOG",
  "MISTRAL_VIBE_HTTP_TIMEOUT_MS", "VIBE_CLI_OIDC_ISSUER",
  "VIBE_CLI_OIDC_ORGANIZATION_ID", "VIBE_CLI_OIDC_WORKSPACE_ID",
];
let root: string;
let saved: Array<string | undefined>;
const servers: Server[] = [];

beforeEach(() => {
  saved = envKeys.map((key) => process.env[key]);
  root = mkdtempSync(join(tmpdir(), "vibe-lifecycle-"));
  for (const key of envKeys) delete process.env[key];
  process.env.HOME = root;
  process.env.USERPROFILE = root;
  process.env.PI_CODING_AGENT_DIR = join(root, "profile");
  process.env.MISTRAL_VIBE_QUOTA = join(root, "quota.json");
  process.env.MISTRAL_VIBE_TENANT = join(root, "tenant.json");
  process.env.MISTRAL_VIBE_CATALOG = join(root, "catalog.json");
  resetCatalogueState();
});

afterEach(async () => {
  for (const server of servers.splice(0)) {
    server.closeAllConnections();
    const closed = Promise.withResolvers<void>();
    server.close(() => closed.resolve());
    await closed.promise;
  }
  rmSync(root, { recursive: true, force: true });
  envKeys.forEach((key, index) => {
    if (saved[index] === undefined) delete process.env[key];
    else process.env[key] = saved[index];
  });
});

interface Loopback {
  origin: string;
  base: string;
  sockets: Set<Socket>;
  requests: string[];
}

const JSON_HEADERS = { "content-type": "application/json", connection: "close" } as const;

/** A real HTTP server; every response closes, so an idle keep-alive socket cannot hide. */
async function loopback(
  handler: (url: string, res: ServerResponse, req: IncomingMessage) => void,
): Promise<Loopback> {
  const sockets = new Set<Socket>();
  const requests: string[] = [];
  const server = createServer((req, res) => {
    requests.push(`${req.method} ${req.url}`);
    handler(req.url ?? "", res, req);
  });
  server.on("connection", (socket) => {
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
    socket.on("error", () => { });
  });
  servers.push(server);
  const listening = Promise.withResolvers<void>();
  server.listen(0, "127.0.0.1", listening.resolve);
  await listening.promise;
  const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return { origin, base: `${origin}/v1`, sockets, requests };
}

/** A completed or aborted request must not leave its socket behind. */
async function expectSocketsReleased(loop: Loopback): Promise<void> {
  const deadline = Date.now() + 2_000;
  while (loop.sockets.size > 0 && Date.now() < deadline) {
    const tick = Promise.withResolvers<void>();
    setTimeout(tick.resolve, 10);
    await tick.promise;
  }
  expect(loop.sockets.size).toBe(0);
}

function json(res: ServerResponse, body: unknown, status = 200): void {
  res.writeHead(status, JSON_HEADERS);
  res.end(JSON.stringify(body));
}

function catalogueBody(ids: string[]): string {
  return JSON.stringify({
    models: ids.map((id) => ({
      id,
      label: id,
      max_context_length: 128_000,
      parameters: { reasoning: ["low"] },
      capabilities: { function_calling: true, vision: false },
    })),
  });
}

const ids = (key: string) => readScopedRoster(key)?.entries.map((entry) => entry.id);

/** A body that starts as JSON and never finishes; the socket stays open. */
function stallBody(res: ServerResponse): void {
  res.writeHead(200, JSON_HEADERS);
  res.flushHeaders();
  res.write('{"vibe_budget":');
}

function resetBody(res: ServerResponse): void {
  res.writeHead(200, JSON_HEADERS);
  res.flushHeaders();
  res.write('{"vibe_budget":');
  // Real reset after the partial body reached the client.
  setTimeout(() => res.socket?.destroy(), 5);
}

const budget = (usedPercent: number) => ({
  vibe_budget: { usage_percentage: usedPercent, initial_budget: 100 },
});

test("an abort while waiting for headers releases the socket and caches nothing", async () => {
  const budgetSeen = Promise.withResolvers<void>();
  const loop = await loopback((url, res) => {
    if (url.endsWith("/billing/budget")) {
      res.writeHead(200, JSON_HEADERS);
      budgetSeen.resolve();
      return;
    }
    if (url.endsWith("/billing/subscription")) return json(res, { plan_name: "EDU" });
    json(res, {}, 404);
  });
  process.env.MISTRAL_VIBE_BASE = loop.base;

  const controller = new AbortController();
  const pending = requestQuota("abort-header-key", undefined, fetch, controller.signal);
  await budgetSeen.promise;
  const started = Date.now();
  controller.abort();
  const error = await pending.then(
    () => { throw new Error("a cancelled read must not resolve"); },
    (caught) => caught as Error,
  );
  expect(error.name).toBe("AbortError");
  expect(Date.now() - started).toBeLessThan(1_000);
  expect(readQuota("abort-header-key")).toBeUndefined();
  expect(loop.requests.filter((line) => line.endsWith("/billing/budget"))).toHaveLength(1);
  await expectSocketsReleased(loop);
});

test("an abort mid-body stops before any cache write and releases the socket", async () => {
  const budgetSeen = Promise.withResolvers<void>();
  const loop = await loopback((url, res) => {
    if (url.endsWith("/billing/budget")) {
      stallBody(res);
      budgetSeen.resolve();
      return;
    }
    if (url.endsWith("/billing/subscription")) return json(res, { plan_name: "EDU" });
    json(res, {}, 404);
  });
  process.env.MISTRAL_VIBE_BASE = loop.base;

  const controller = new AbortController();
  const pending = requestQuota("abort-body-key", undefined, fetch, controller.signal);
  await budgetSeen.promise;
  // Abort while the platform body stream is open.
  setTimeout(() => controller.abort(), 30);
  const error = await pending.then(
    () => { throw new Error("a cancelled read must not resolve"); },
    (caught) => caught as Error,
  );
  expect(error.name).toBe("AbortError");
  expect(readQuota("abort-body-key")).toBeUndefined();
  await expectSocketsReleased(loop);
});

test("a stalled body is cut by the request deadline and reports a timeout", async () => {
  process.env.MISTRAL_VIBE_HTTP_TIMEOUT_MS = "80";
  const loop = await loopback((url, res) => {
    if (url.endsWith("/billing/budget")) return stallBody(res);
    if (url.endsWith("/billing/subscription")) return json(res, { plan_name: "EDU" });
    json(res, {}, 404);
  });
  process.env.MISTRAL_VIBE_BASE = loop.base;

  const started = Date.now();
  const read = await requestQuota("deadline-key", undefined, fetch);
  expect(read).toEqual({ outcome: "unavailable", detail: "request timed out" });
  expect(Date.now() - started).toBeLessThan(1_500);
  expect(readQuota("deadline-key")).toBeUndefined();
  expect(loop.requests.filter((line) => line.endsWith("/billing/budget"))).toHaveLength(1);
  await expectSocketsReleased(loop);
});

test("a reset mid-body retries the safe GET and returns the live meter", async () => {
  let budgetCalls = 0;
  const loop = await loopback((url, res) => {
    if (url.endsWith("/billing/budget")) {
      budgetCalls += 1;
      if (budgetCalls === 1) return resetBody(res);
      return json(res, budget(12));
    }
    if (url.endsWith("/billing/subscription")) return json(res, { plan_name: "EDU" });
    json(res, {}, 404);
  });
  process.env.MISTRAL_VIBE_BASE = loop.base;

  const started = Date.now();
  const read = await requestQuota("reset-retry-key", undefined, fetch);
  expect(read.outcome).toBe("ok");
  expect(read.quota?.usedPercent).toBe(12);
  expect(read.quota?.planName).toBe("EDU");
  expect(budgetCalls).toBe(2);
  expect(Date.now() - started).toBeGreaterThanOrEqual(240);
  expect(readQuota("reset-retry-key")?.usedPercent).toBe(12);
  await expectSocketsReleased(loop);
});

test("a cancel during the body retry stops it and caches nothing", async () => {
  let budgetCalls = 0;
  const retried = Promise.withResolvers<void>();
  const loop = await loopback((url, res) => {
    if (url.endsWith("/billing/budget")) {
      budgetCalls += 1;
      if (budgetCalls === 1) return resetBody(res);
      stallBody(res);
      retried.resolve();
      return;
    }
    if (url.endsWith("/billing/subscription")) return json(res, { plan_name: "EDU" });
    json(res, {}, 404);
  });
  process.env.MISTRAL_VIBE_BASE = loop.base;

  const controller = new AbortController();
  const pending = requestQuota("cancel-retry-key", undefined, fetch, controller.signal);
  await retried.promise;
  controller.abort();
  const error = await pending.then(
    () => { throw new Error("a cancelled retry must not resolve"); },
    (caught) => caught as Error,
  );
  expect(error.name).toBe("AbortError");
  expect(budgetCalls).toBe(2);
  expect(readQuota("cancel-retry-key")).toBeUndefined();
  await expectSocketsReleased(loop);
});

test("a complete but invalid budget is not retried", async () => {
  let budgetCalls = 0;
  const loop = await loopback((url, res) => {
    if (url.endsWith("/billing/budget")) {
      budgetCalls += 1;
      res.writeHead(200, JSON_HEADERS);
      res.end('{"vibe_budget":');
      return;
    }
    if (url.endsWith("/billing/subscription")) return json(res, { plan_name: "EDU" });
    json(res, {}, 404);
  });
  process.env.MISTRAL_VIBE_BASE = loop.base;

  const read = await requestQuota("invalid-json-key", undefined, fetch);
  expect(read).toEqual({ outcome: "unavailable", detail: "budget response was unreadable" });
  expect(budgetCalls).toBe(1);
  expect(readQuota("invalid-json-key")).toBeUndefined();
  await expectSocketsReleased(loop);
});

test("an oversized budget is not retried", async () => {
  let budgetCalls = 0;
  const loop = await loopback((url, res) => {
    if (url.endsWith("/billing/budget")) {
      budgetCalls += 1;
      const body = "x".repeat(70 * 1024);
      res.writeHead(200, { ...JSON_HEADERS, "content-length": String(body.length) });
      res.end(body);
      return;
    }
    if (url.endsWith("/billing/subscription")) return json(res, { plan_name: "EDU" });
    json(res, {}, 404);
  });
  process.env.MISTRAL_VIBE_BASE = loop.base;

  const read = await requestQuota("oversized-key", undefined, fetch);
  expect(read).toEqual({ outcome: "unavailable", detail: "budget response was unreadable" });
  expect(budgetCalls).toBe(1);
  expect(readQuota("oversized-key")).toBeUndefined();
  await expectSocketsReleased(loop);
});

test("a 503 then 429 honors Retry-After and returns the live meter", async () => {
  let budgetCalls = 0;
  const loop = await loopback((url, res) => {
    if (url.endsWith("/billing/budget")) {
      budgetCalls += 1;
      if (budgetCalls === 1) {
        res.writeHead(503, { ...JSON_HEADERS, "retry-after": "0.05" });
        res.end('{"error":"down"}');
        return;
      }
      if (budgetCalls === 2) {
        res.writeHead(429, { ...JSON_HEADERS, "retry-after": "0.05" });
        res.end('{"error":"slow"}');
        return;
      }
      return json(res, budget(21));
    }
    if (url.endsWith("/billing/subscription")) return json(res, { plan_name: "Pro" });
    json(res, {}, 404);
  });
  process.env.MISTRAL_VIBE_BASE = loop.base;

  const started = Date.now();
  const read = await requestQuota("retry-after-key", undefined, fetch);
  expect(read.outcome).toBe("ok");
  expect(read.quota?.usedPercent).toBe(21);
  expect(budgetCalls).toBe(3);
  expect(Date.now() - started).toBeGreaterThanOrEqual(80);
  expect(readQuota("retry-after-key")?.usedPercent).toBe(21);
  await expectSocketsReleased(loop);
});

test("an abort during the Retry-After wait stops the retry", async () => {
  let budgetCalls = 0;
  const retrySeen = Promise.withResolvers<void>();
  const loop = await loopback((url, res) => {
    if (url.endsWith("/billing/budget")) {
      budgetCalls += 1;
      res.writeHead(429, { ...JSON_HEADERS, "retry-after": "5" });
      res.end('{"error":"slow"}');
      retrySeen.resolve();
      return;
    }
    if (url.endsWith("/billing/subscription")) return json(res, { plan_name: "EDU" });
    json(res, {}, 404);
  });
  process.env.MISTRAL_VIBE_BASE = loop.base;

  const controller = new AbortController();
  const started = Date.now();
  const pending = requestQuota("abort-wait-key", undefined, fetch, controller.signal);
  await retrySeen.promise;
  controller.abort();
  const error = await pending.then(
    () => { throw new Error("a cancelled retry must not resolve"); },
    (caught) => caught as Error,
  );
  expect(error.name).toBe("AbortError");
  expect(budgetCalls).toBe(1);
  expect(Date.now() - started).toBeLessThan(1_000);
  expect(readQuota("abort-wait-key")).toBeUndefined();
  await expectSocketsReleased(loop);
});

test("a reset mid-body falls back to the exact cached roster and keeps it", async () => {
  let catalogCalls = 0;
  const loop = await loopback((url, res) => {
    if (!url.includes("/model-catalog")) return json(res, {}, 404);
    catalogCalls += 1;
    if (catalogCalls === 1) {
      res.writeHead(200, JSON_HEADERS);
      res.end(catalogueBody(["cached-a"]));
      return;
    }
    resetBody(res);
  });
  process.env.MISTRAL_VIBE_BASE = loop.base;

  const first = await fetchLiveCatalogue("catalog-reset-key");
  expect(first.map((row) => row.id)).toEqual(["cached-a"]);
  const fallback = await fetchLiveCatalogue("catalog-reset-key");
  expect(fallback.map((row) => row.id)).toEqual(["cached-a"]);
  expect(catalogueStatus("catalog-reset-key")).toMatchObject({
    outcome: "fallback-live",
    detail: "invalid body",
    ids: ["cached-a"],
  });
  expect(ids("catalog-reset-key")).toEqual(["cached-a"]);
  await expectSocketsReleased(loop);
});

test("an interleaved account switch returns each account's own rows", async () => {
  const loop = await loopback((url, res, req) => {
    if (!url.includes("/model-catalog")) return json(res, {}, 404);
    if ((req.headers.authorization ?? "") === "Bearer slow-key") {
      // Real ordering: the older account replies after the newer one started.
      setTimeout(() => {
        res.writeHead(200, JSON_HEADERS);
        res.end(catalogueBody(["slow-model"]));
      }, 60);
      return;
    }
    res.writeHead(200, JSON_HEADERS);
    res.end(catalogueBody(["fast-model"]));
  });
  process.env.MISTRAL_VIBE_BASE = loop.base;

  const [slowRows, fastRows] = await Promise.all([
    fetchLiveCatalogue("slow-key"),
    fetchLiveCatalogue("fast-key"),
  ]);
  expect(slowRows.map((row) => row.id)).toEqual(["slow-model"]);
  expect(fastRows.map((row) => row.id)).toEqual(["fast-model"]);
  expect(catalogueStatus("slow-key")).toMatchObject({ outcome: "live", ids: ["slow-model"] });
  expect(catalogueStatus("fast-key")).toMatchObject({ outcome: "live", ids: ["fast-model"] });
  expect(ids("slow-key")).toEqual(["slow-model"]);
  expect(ids("fast-key")).toEqual(["fast-model"]);
  await expectSocketsReleased(loop);
});

test("rotating identities keep every cache family bounded and leave no temp files", async () => {
  const tenant: PlanTenant = { organizationId: "org-rotation", workspaceId: "ws-rotation" };
  const signer = createSigner("https://placeholder.test", "829da7e7-628f-4795-829a-8cca609c76d4");
  const issued: string[] = [];
  let tokenSequence = 0;
  const loop = await loopback((url, res) => {
    if (url.endsWith("/billing/budget")) return json(res, budget(5));
    if (url.endsWith("/billing/subscription")) return json(res, { plan_name: "EDU" });
    if (url.endsWith("/.well-known/openid-configuration")) {
      return json(res, {
        issuer: loop.origin,
        authorization_endpoint: `${loop.origin}/authorize`,
        device_authorization_endpoint: `${loop.origin}/device`,
        token_endpoint: `${loop.origin}/token`,
        jwks_uri: `${loop.origin}/jwks`,
        id_token_signing_alg_values_supported: ["RS256"],
        code_challenge_methods_supported: ["S256"],
        token_endpoint_auth_methods_supported: ["none"],
      });
    }
    if (url.endsWith("/jwks")) return json(res, signer.jwks);
    if (url.endsWith("/token")) {
      tokenSequence += 1;
      const now = Math.floor(Date.now() / 1_000);
      const idToken = signer.sign({
        iss: loop.origin,
        aud: signer.clientId,
        sub: "rotated",
        iat: now,
        exp: now + 900,
        marker: tokenSequence,
      });
      issued.push(idToken);
      return json(res, { id_token: idToken, refresh_token: "next-refresh" });
    }
    if (url.includes("/model-catalog")) return json(res, JSON.parse(catalogueBody(["rotation-model"])));
    json(res, {}, 404);
  });
  process.env.MISTRAL_VIBE_BASE = loop.base;
  process.env.VIBE_CLI_OIDC_ISSUER = loop.origin;

  const iterations = 40;
  const started = Date.now();
  for (let index = 0; index < iterations; index += 1) {
    const credentials: PlanCredentials = {
      access: `old-access-${index}`,
      refresh: `refresh-${index}`,
      expires: 1,
      tenant,
      issuer: loop.origin,
      clientId: signer.clientId,
      audience: "https://api.mistral.ai",
      subject: "rotated",
    };
    const rotated = await refreshPlan(credentials);
    expect(rotated.refresh).toBe("next-refresh");
    expect(rotated.access).toBe(issued[index]);
    await requestQuota(rotated.access, tenant);
    await fetchLiveCatalogue(`catalog-${index}`);
  }
  const wallMs = Date.now() - started;

  const family = (name: string) =>
    readdirSync(root).filter((file) => file.startsWith(`${name}.`) && file.endsWith(".json"));
  expect(family("quota").length).toBe(8);
  expect(family("tenant").length).toBe(8);
  expect(family("catalog").length).toBe(8);
  expect(readdirSync(root).filter((file) => file.endsWith(".tmp"))).toEqual([]);
  expect(wallMs).toBeLessThan(10_000);
  await expectSocketsReleased(loop);
}, 15_000);

test("a reset on the rotating POST is attempted once and never replayed", async () => {
  let tokenCalls = 0;
  const tenant: PlanTenant = { organizationId: "org-reset", workspaceId: "ws-reset" };
  const signer = createSigner("https://placeholder.test", "829da7e7-628f-4795-829a-8cca609c76d4");
  const loop = await loopback((url, res) => {
    if (url.endsWith("/billing/budget")) return json(res, budget(5));
    if (url.endsWith("/billing/subscription")) return json(res, { plan_name: "EDU" });
    if (url.endsWith("/.well-known/openid-configuration")) {
      return json(res, {
        issuer: loop.origin,
        authorization_endpoint: `${loop.origin}/authorize`,
        device_authorization_endpoint: `${loop.origin}/device`,
        token_endpoint: `${loop.origin}/token`,
        jwks_uri: `${loop.origin}/jwks`,
        id_token_signing_alg_values_supported: ["RS256"],
        code_challenge_methods_supported: ["S256"],
        token_endpoint_auth_methods_supported: ["none"],
      });
    }
    if (url.endsWith("/jwks")) return json(res, signer.jwks);
    if (url.endsWith("/token")) {
      tokenCalls += 1;
      res.socket?.destroy();
      return;
    }
    json(res, {}, 404);
  });
  process.env.MISTRAL_VIBE_BASE = loop.base;
  process.env.VIBE_CLI_OIDC_ISSUER = loop.origin;

  const error = await refreshPlan({
    access: "old-access",
    refresh: "single-use",
    expires: 1,
    tenant,
    issuer: loop.origin,
    clientId: signer.clientId,
    audience: "https://api.mistral.ai",
    subject: "rotated",
  }).then(
    () => { throw new Error("a reset refresh must not resolve"); },
    (caught) => caught as Error,
  );
  // No later reply may trigger a second attempt.
  const settled = Promise.withResolvers<void>();
  setTimeout(settled.resolve, 150);
  await settled.promise;
  expect(error).toBeInstanceOf(Error);
  expect(error.message).toBe(
    "Vibe plan refresh failed (the token endpoint gave no usable answer); the rotating refresh token may already have been spent. OMP retries this credential after its block, and the issuer's answer then decides it.",
  );
  expect(error.message).not.toContain("ECONNRESET");
  expect(error.message).not.toContain("127.0.0.1");
  expect(tokenCalls).toBe(1);
  expect(loop.requests.filter((line) => line.endsWith("/token"))).toHaveLength(1);
  expect(readQuota("old-access", tenant)).toBeUndefined();
  expect(readQuota("never-issued", tenant)).toBeUndefined();
  await expectSocketsReleased(loop);
});

test("session shutdown during a pending meter read paints nothing", async () => {
  const handlers: Record<string, (event: unknown, ctx: unknown) => Promise<unknown>> = {};
  let status: string | undefined;
  let notifications = 0;
  const gate = Promise.withResolvers<void>();
  const reports = Promise.withResolvers<UsageReport[]>();
  // Dynamic import: the host-only transport mock must register before the plugin loads.
  const plugin = (await import("../extensions/index.js")).default;
  plugin({
    registerProvider: () => { },
    registerCommand: () => { },
    registerFlag: () => { },
    getFlag: () => undefined,
    on: (event: string, handler: (event: unknown, ctx: unknown) => Promise<unknown>) => {
      handlers[event] = handler;
    },
  } as never);
  const ctx = {
    hasUI: true,
    ui: {
      setStatus: (_key: string, text: string | undefined) => { status = text; },
      notify: () => { notifications += 1; },
    },
    modelRegistry: {
      getApiKeyWithCredentialForProvider: async () => ({ apiKey: "shutdown-key", credentialId: 7 }),
      authStorage: {
        usage: {
          reports: () => {
            gate.resolve();
            return reports.promise;
          },
        },
      },
    },
  };
  const painting = handlers.turn_end({}, ctx);
  await gate.promise;
  await handlers.session_shutdown({}, ctx);
  reports.resolve([{
    provider: PLAN_PROVIDER_ID,
    limits: [],
    fetchedAt: 1,
    metadata: {
      credentialId: 7,
      credentialKey: usageCredentialKey("shutdown-key"),
      credentialScope: usageCredentialKey(""),
      vibeQuota: { usedPercent: 44, budget: 100, currency: "USD", resetAt: "", fetchedAt: 1 },
    },
  }]);
  await painting;
  expect(status).toBeUndefined();
  expect(notifications).toBe(0);
});
