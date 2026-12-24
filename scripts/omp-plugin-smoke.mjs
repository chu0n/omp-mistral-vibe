/**
 * Packed-plugin loader and contract smoke for OMP.
 *
 * The real host (`omp`, pinned in fixtures/omp/package.json) installs the same
 * npm tarball `npm publish` would ship, into a fresh isolated profile. A local
 * stub answers every model and catalogue call, so no credential leaves the
 * machine and no paid endpoint is reached.
 *
 * Covered surfaces: static reviewed rows, default-live discovery with reviewed
 * and unreviewed pricing, a failed discovery that falls back to reviewed rows,
 * an authentication rejection, pooled rows, and the shaped request the real host
 * emits on a turn. The empty case checks the saved roster and host listing
 * separately because OMP may restore built-in rows.
 *
 *   node scripts/omp-plugin-smoke.mjs
 *
 * `OMP_BIN` may point at an explicit host executable (needed on Windows when
 * `omp` is a shim).
 */

import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { generateKeyPairSync, randomBytes } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import http from "node:http";
import { homedir, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { createInterface } from "node:readline";
import { setTimeout as delay } from "node:timers/promises";
import { MODEL_IDS } from "../proxy/catalog.mjs";

const execFileAsync = promisify(execFile);
const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const pkg = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
const hostPkg = JSON.parse(readFileSync(join(root, "fixtures/omp/package.json"), "utf8"));
const expectedHost = hostPkg.devDependencies["@oh-my-pi/pi-coding-agent"];
const omp = process.env.OMP_BIN?.trim() || "omp";
const npm = process.platform === "win32" ? "npm.cmd" : "npm";
const timeoutMs = Number(process.env.OMP_SMOKE_TIMEOUT_MS ?? 180_000);
const profilesRoot = join(homedir(), ".omp", "profiles");

const INHERITED_ENV = [
  "VIBE_API_KEY",
  "MISTRAL_VIBE_BASE",
  "MISTRAL_VIBE_LIVE_MODELS",
  "MISTRAL_VIBE_CATALOG",
  "MISTRAL_VIBE_QUOTA",
  "MISTRAL_VIBE_TENANT",
  "MISTRAL_VIBE_UI",
  "MISTRAL_VIBE_THINKING",
  "MISTRAL_VIBE_METHOD",
  "PI_CODING_AGENT_DIR",
  "PI_CONFIG_DIR",
  "PI_PROFILE",
  "OMP_PROFILE",
];

function cleanBaseEnv() {
  const env = { ...process.env };
  for (const key of INHERITED_ENV) delete env[key];
  return env;
}

function run(command, args, { env = cleanBaseEnv(), timeout = timeoutMs, cwd = root } = {}) {
  return new Promise((resolve, reject) => {
    const child = execFile(command, args, {
      cwd,
      env,
      shell: false,
      timeout,
      maxBuffer: 16 * 1024 * 1024,
      windowsHide: true,
    }, (error, stdout, stderr) => {
      if (error) {
        error.stdout = stdout;
        error.stderr = stderr;
        reject(error);
        return;
      }
      resolve({ stdout, stderr });
    });
    child.stdin?.end();
  });
}

function isolatedEnv(profile, catalogPrefix) {
  return {
    ...cleanBaseEnv(),
    PI_CODING_AGENT_DIR: join(profilesRoot, profile, "agent"),
    MISTRAL_VIBE_CATALOG: join(catalogPrefix, "catalog"),
    MISTRAL_VIBE_QUOTA: join(catalogPrefix, "quota"),
    MISTRAL_VIBE_TENANT: join(catalogPrefix, "tenant"),
    MISTRAL_VIBE_UI: join(catalogPrefix, "ui.json"),
  };
}

function ompRun(profile, args, env = {}) {
  return run(omp, ["--profile", profile, ...args], { env: { ...cleanBaseEnv(), ...env } });
}

function sse(payload) {
  return `data: ${JSON.stringify(payload)}\n\n`;
}

const PREVIEWS = [
  { id: "mistral-5-0-flash", name: "Mistral 5 Flash (Preview)", cost: { input: 0.21, output: 0.60, cacheRead: 0.025, cacheWrite: 0 } },
  { id: "mistral-5-0-nano", name: "Mistral 5 Nano (Preview)", cost: { input: 0.105, output: 0.30, cacheRead: 0.0125, cacheWrite: 0 } },
];
const LARGE_ID = "mistral-large-4-0";
const LIVE_CATALOGUE = {
  models: [
    {
      id: "zai-glm-5-3-flash-vibe-free",
      label: "GLM 5.3 Flash (Vibe free)",
      max_context_length: 262_144,
      capabilities: { function_calling: true, vision: true },
      parameters: { reasoning: ["low", "high"] },
      provider: "mistral",
    },
    {
      id: "mistral-large-4-0",
      label: "Mistral Large 4",
      max_context_length: 1_048_576,
      capabilities: { function_calling: true, vision: true },
      parameters: { reasoning: ["low", "medium", "high"], temperature: 0.6 },
      provider: "mistral",
    },
    ...PREVIEWS.map(({ id, name }) => ({
      id, label: name, max_context_length: 1_048_576,
      capabilities: { function_calling: true, vision: true },
      parameters: { reasoning: ["low", "high", "max"], temperature: 1 },
      provider: "mistral",
    })),
    {
      id: "vendor-new-model",
      label: "Vendor New Model",
      max_context_length: 123_456,
      capabilities: { function_calling: true, vision: false },
      parameters: { reasoning: ["low", "high"], temperature: "not-a-number" },
      provider: "mistral",
    },
  ],
};

/** A loopback issuer: the plugin discovers it and fetches its keys before the token POST. */
const issuerKey = generateKeyPairSync("rsa", { modulusLength: 2048 }).publicKey.export({ format: "jwk" });

function startStub() {
  const state = { mode: "live", token: "reset", requests: [], toolCalls: 0, onChat: undefined };
  const warmed = Promise.withResolvers();
  const warmedWorkspaces = new Set();
  const server = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const text = Buffer.concat(chunks).toString("utf8");
    let body;
    try {
      body = text === "" ? undefined : JSON.parse(text);
    } catch {
      body = undefined;
    }
    state.requests.push({ method: req.method, url: req.url, headers: req.headers, body });

    if (String(req.url).startsWith("/issuer/")) {
      const issuer = `http://127.0.0.1:${server.address().port}/issuer`;
      if (req.url === "/issuer/token") {
        // "reset": the POST left, no answer came back. "429": a refusal that
        // spends nothing. "dead": the issuer rejects the grant.
        if (state.token === "reset") return req.socket.destroy();
        res.writeHead(state.token === "dead" ? 400 : 429, { "content-type": "application/json" });
        res.end(state.token === "dead" ? JSON.stringify({ error: "invalid_grant" }) : "{}");
        return;
      }
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify(req.url === "/issuer/jwks"
        ? { keys: [{ ...issuerKey, kid: "smoke", alg: "RS256", use: "sig" }] }
        : {
          issuer,
          authorization_endpoint: `${issuer}/authorize`,
          token_endpoint: `${issuer}/token`,
          jwks_uri: `${issuer}/jwks`,
          id_token_signing_alg_values_supported: ["RS256"],
          code_challenge_methods_supported: ["S256"],
          token_endpoint_auth_methods_supported: ["none"],
        }));
      return;
    }

    if (String(req.url).includes("/billing/budget")) {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({
        vibe_budget: {
          usage_percentage: 1,
          initial_budget: 10,
          currency: "USD",
          reset_at: "2027-01-01T00:00:00Z",
        },
        api_budget: { usage_percentage: 0, initial_budget: 10 },
      }));
      return;
    }
    if (String(req.url).includes("/billing/subscription")) {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ plan_name: "smoke" }));
      return;
    }
    if (String(req.url).endsWith("/models")) {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ object: "list", data: [] }));
      return;
    }

    if (String(req.url).includes("/model-catalog")) {
      if (state.mode === "failed") {
        res.writeHead(500, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: { message: "catalogue unavailable" } }));
        return;
      }
      if (state.mode === "rejected") {
        res.writeHead(401, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: { message: "catalogue rejected" } }));
        return;
      }
      res.writeHead(200, { "content-type": "application/json" });
      const models = state.mode === "empty" ? []
        : state.mode === "large-only" ? LIVE_CATALOGUE.models.filter(({ id }) => id === LARGE_ID)
          : state.mode === "activity" ? LIVE_CATALOGUE.models.filter(({ id }) => id !== LARGE_ID)
            : LIVE_CATALOGUE.models;
      res.end(JSON.stringify({ models }));
      if (state.mode === "warm") {
        warmedWorkspaces.add(req.headers["x-external-workspace-id"]);
        if (warmedWorkspaces.has("workspace-a") && warmedWorkspaces.has("workspace-b")) warmed.resolve();
      }
      return;
    }

    if (req.method !== "POST" || !String(req.url).includes("/chat/completions")) {
      res.writeHead(404, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: { message: "smoke stub: not found" } }));
      return;
    }
    if (state.mode === "chat-no-retry" && body?.model === "mistral-large-4-0") {
      res.writeHead(503, { "content-type": "application/json", "x-should-retry": "false" });
      res.end(JSON.stringify({ error: { message: "smoke retry veto" } }));
      return;
    }
    if (state.mode === "chat-unauthorized") {
      res.writeHead(401, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: { message: "Invalid API key" } }));
      return;
    }
    if (["vibe-exhausted", "vibe-weekly-exhausted", "api-exhausted"].includes(state.mode)) {
      const vibe = state.mode !== "api-exhausted";
      res.writeHead(402, { "content-type": "application/json" });
      res.end(JSON.stringify({
        message: state.mode === "vibe-weekly-exhausted"
          ? "You've used your weekly included Vibe usage · resets Mon 09:00 UTC. Enable pay-as-you-go at admin.mistral.ai to keep going."
          : `Your plan's monthly included ${vibe ? "Vibe" : "API"} usage is used up · resets 2027-01-01 00:00 UTC. Enable pay-as-you-go to keep going.`,
        type: vibe ? "billing_vibe_budget_exhausted" : "billing_api_budget_exhausted",
        code: vibe ? "2304" : "2303",
      }));
      return;
    }
    if (state.onChat) {
      const onChat = state.onChat;
      state.onChat = undefined;
      onChat();
    }
    if (state.mode === "warm") {
      // Keep the session alive until its background catalogue work completes.
      let timer;
      const timeout = Promise.withResolvers();
      try {
        timer = setTimeout(() => timeout.resolve(false), 3_000);
        if (!await Promise.race([warmed.promise.then(() => true), timeout.promise])) {
          res.writeHead(503).end("session did not finish warming the catalogue");
          return;
        }
      } finally {
        clearTimeout(timer);
      }
    }
    const base = {
      id: "chatcmpl-omp-smoke",
      object: "chat.completion.chunk",
      created: 1_700_000_000,
      model: body?.model ?? LARGE_ID,
    };
    res.writeHead(200, { "content-type": "text/event-stream" });
    if (state.mode === "empty") {
      // Zero bytes then EOF: the reproduced stock false-success.
      res.end();
      return;
    }
    if (state.mode === "truncated") {
      // Establish a real SSE response, then end inside a frame without a finish marker.
      res.write(sse({ ...base, choices: [{ index: 0, delta: { content: "partial" }, finish_reason: null }] }));
      res.end('data: {"choices":[{"index":0,"delta":{"content":"unfinished');
      return;
    }
    if (state.mode === "no-usage") {
      res.write(sse({ ...base, choices: [{ index: 0, delta: { content: [{ type: "text", text: "no-usage-ok" }] }, finish_reason: null }] }));
      res.write(sse({ ...base, choices: [{ index: 0, delta: {}, finish_reason: "stop" }] }));
      res.end("data: [DONE]\n\n");
      return;
    }
    if (state.mode === "tool" && state.toolCalls++ === 0) {
      for (const text of ["probe-a", "probe-b"]) {
        res.write(sse({
          ...base,
          choices: [{
            index: 0,
            delta: { content: [{ type: "thinking", thinking: [{ type: "text", text }], closed: true }] },
            finish_reason: null,
          }],
        }));
      }
      res.write(sse({
        ...base,
        choices: [{
          index: 0,
          delta: {
            tool_calls: [{
              index: 0, id: "call_smoke_1", type: "function", function: {
                name: "read", arguments: JSON.stringify({ path: toolTarget }),
              }
            }]
          },
          finish_reason: "tool_calls",
        }],
      }));
      res.end("data: [DONE]\n\n");
      return;
    }
    res.write(sse({
      ...base,
      choices: [{
        index: 0,
        delta: { content: [{ type: "thinking", thinking: [{ type: "text", text: "smoke reasoning" }], closed: true }] },
        finish_reason: null,
      }],
    }));
    res.write(sse({ ...base, choices: [{ index: 0, delta: { content: [{ type: "text", text: "smoke-ok" }] }, finish_reason: null }] }));
    res.write(sse({ ...base, choices: [{ index: 0, delta: {}, finish_reason: "stop" }] }));
    res.write(sse({
      ...base,
      choices: [],
      usage: { prompt_tokens: 12, completion_tokens: 2, total_tokens: 14 },
    }));
    res.end("data: [DONE]\n\n");
  });
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => resolve({
      server,
      port: server.address().port,
      requests: state.requests,
      setMode(mode, onChat) {
        state.mode = mode;
        state.toolCalls = 0;
        state.onChat = onChat;
      },
      setToken(token) {
        state.token = token;
      },
    }));
  });
}

const tempRoot = mkdtempSync(join(tmpdir(), "omp-plugin-smoke-"));
const profiles = [];
let stub;
const toolTarget = join(tempRoot, "tool-target.txt");
writeFileSync(toolTarget, "tool-marker-ok");
const greedyConfig = join(tempRoot, "greedy.yml");
writeFileSync(greedyConfig, "temperature: 0\n");

async function prepareProfile(tag, packedDir, credentialFile) {
  const profile = `plugin-smoke-${tag}-${randomBytes(3).toString("hex")}`;
  profiles.push(profile);
  const catalogPrefix = join(tempRoot, `catalog-${tag}`);
  mkdirSync(catalogPrefix, { recursive: true });
  const env = isolatedEnv(profile, catalogPrefix);

  await ompRun(profile, ["plugin", "install", packedDir, "--json"], env);
  await ompRun(profile, ["auth", "import", credentialFile], env);

  const plugins = JSON.parse((await ompRun(profile, ["plugin", "list", "--json"], env)).stdout);
  assert.deepEqual(plugins.npm.map((entry) => entry.name), [pkg.name], "profile must contain only the packed plugin");
  assert.deepEqual(plugins.marketplace, [], "profile must not inherit marketplace plugins");
  const auth = JSON.parse((await ompRun(profile, ["auth", "export"], env)).stdout);
  assert.deepEqual(auth.credentials.map((entry) => entry.provider), ["mistral-vibe"], "profile must contain only the smoke credential");
  return { profile, env };
}

async function preparePluginProfile(tag, packedDir) {
  const profile = `plugin-smoke-${tag}-${randomBytes(3).toString("hex")}`;
  profiles.push(profile);
  const catalogPrefix = join(tempRoot, `catalog-${tag}`);
  mkdirSync(catalogPrefix, { recursive: true });
  const env = isolatedEnv(profile, catalogPrefix);

  await ompRun(profile, ["plugin", "install", packedDir, "--json"], env);
  const plugins = JSON.parse((await ompRun(profile, ["plugin", "list", "--json"], env)).stdout);
  assert.deepEqual(plugins.npm.map((entry) => entry.name), [pkg.name], "profile must contain only the packed plugin");
  assert.deepEqual(plugins.marketplace, [], "profile must not inherit marketplace plugins");
  assert.deepEqual(await authProviders(profile, env), [], "fresh profile must have no credential");
  return { profile, env };
}

async function authProviders(profile, env) {
  const auth = JSON.parse((await ompRun(profile, ["auth", "export"], env)).stdout);
  return auth.credentials.map((entry) => entry.provider).sort();
}

/**
 * Drive the actual terminal `omp login` readline flow. Piped stdin is the
 * supported terminal path: it is not a mock of the host, and the same prompts
 * a human answers are the ones this feed answers. No host patch or TUI state
 * injection is involved.
 */
function runTerminalLogin(profile, env, { steps = [], timeoutMs = 60_000 } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(omp, ["--profile", profile, "--offline", "login", "mistral-vibe"], {
      env,
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
    });
    let stdout = "";
    let stderr = "";
    let sent = 0;
    let timer;
    const pump = () => {
      while (sent < steps.length && stdout.includes(steps[sent].when)) {
        child.stdin.write(`${steps[sent].answer}\n`);
        sent += 1;
      }
    };
    child.stdout.on("data", (chunk) => {
      stdout += chunk;
      pump();
    });
    child.stderr.on("data", (chunk) => { stderr += chunk; });
    timer = setTimeout(() => {
      child.kill();
      reject(new Error(`login timed out after ${timeoutMs} ms after ${sent}/${steps.length} answers\n${stdout}\n${stderr}`));
    }, timeoutMs);
    child.once("error", (error) => {
      clearTimeout(timer);
      reject(error);
    });
    child.once("exit", (code, signal) => {
      clearTimeout(timer);
      resolve({ code, signal, stdout, stderr });
    });
    if (steps.length === 0) child.stdin.end();
  });
}

async function modelsOf(scenario) {
  const out = await ompRun(scenario.profile, ["models", "mistral-vibe", "--json"], scenario.env);
  return JSON.parse(out.stdout).models;
}

function dropHostModelCache(scenario) {
  // The host keeps discovery rows in models.db for its own TTL; the plugin's
  // scoped roster is the authority this smoke is exercising.
  rmSync(join(scenario.env.PI_CODING_AGENT_DIR, "models.db"), { force: true });
}

try {
  const host = await run(omp, ["--version"]);
  assert.match(host.stdout.trim(), new RegExp(`\\b${expectedHost.replaceAll(".", "\\.")}\\b`),
    `host version must be pinned ${expectedHost}, got ${host.stdout.trim()}`);
  console.log(`PASS host ${expectedHost}`);

  const packed = await execFileAsync(npm, ["pack", "--json", "--ignore-scripts", "--pack-destination", tempRoot], {
    cwd: root,
    shell: process.platform === "win32",
    encoding: "utf8",
    maxBuffer: 16 * 1024 * 1024,
  });
  const packInfo = JSON.parse(packed.stdout)[0];
  const tarball = join(tempRoot, packInfo.filename);
  const extractRoot = join(tempRoot, "extract");
  mkdirSync(extractRoot, { recursive: true });
  await run("tar", ["-xzf", tarball, "-C", extractRoot]);
  const packedDir = join(extractRoot, "package");
  assert.equal(JSON.parse(readFileSync(join(packedDir, "package.json"), "utf8")).version, pkg.version);
  console.log(`PASS packed ${pkg.name}@${pkg.version} (${packInfo.size} bytes)`);

  const credentialFile = join(tempRoot, "credential.json");
  writeFileSync(credentialFile, JSON.stringify({
    version: 1,
    credentials: [{
      provider: "mistral-vibe",
      credential: {
        type: "oauth",
        access: "smoke-access",
        refresh: "smoke-refresh",
        expires: 4_102_444_800_000,
        mode: "api_key",
      },
    }],
  }));

  stub = await startStub();
  const baseUrl = `http://127.0.0.1:${stub.port}/v1`;

  // Default-live discovery: reviewed prices plus an unreviewed live id.
  const live = await prepareProfile("live", packedDir, credentialFile);
  live.env = { ...live.env, MISTRAL_VIBE_BASE: baseUrl };
  stub.setMode("live");
  const liveModels = await modelsOf(live);
  const liveIds = LIVE_CATALOGUE.models.map(({ id }) => id).sort();
  assert.deepEqual(liveModels.map(({ id }) => id).sort(), liveIds);
  const byId = (id) => liveModels.find((model) => model.id === id);
  assert.equal(byId("zai-glm-5-3-flash-vibe-free")?.pricingStatus, "free");
  assert.equal(byId("mistral-large-4-0")?.pricingStatus, "fixed");
  assert.deepEqual(byId("mistral-large-4-0")?.cost, { input: 0.7, output: 2.1, cacheRead: 0.07, cacheWrite: 0 });
  assert.equal(byId("vendor-new-model")?.pricingStatus, "unknown");
  assert.equal(byId("vendor-new-model")?.contextWindow, 123_456);
  assert.equal(byId("vendor-new-model")?.maxTokens, null);
  for (const { id, name, cost } of PREVIEWS) {
    const model = byId(id);
    assert.equal(model.selector, `mistral-vibe/${id}`);
    assert.equal(model.name, name);
    assert.deepEqual(model.input, ["text", "image"]);
    assert.deepEqual(model.thinking, ["low", "high", "max"]);
    assert.equal(model.pricingStatus, "fixed");
    assert.deepEqual(model.cost, cost);
    assert.equal(model.contextWindow, 1_048_576);
    assert.equal(model.maxTokens, 256_000);
  }
  console.log("PASS default-live discovery and pricing projection");

  // The reviewed static path remains available for deterministic membership.
  const staticModels = await modelsOf({
    ...live,
    env: { ...live.env, MISTRAL_VIBE_LIVE_MODELS: "0" },
  });
  assert.deepEqual(staticModels.map((model) => model.id).sort(), [...MODEL_IDS].sort());
  assert.equal(staticModels.find((model) => model.id === "zai-glm-5-3-flash-vibe-free").pricingStatus, "free");
  assert.equal(staticModels.find((model) => model.id === "mistral-large-4-0").pricingStatus, "fixed");
  console.log(`PASS static reviewed models (${staticModels.length})`);

  const empty = await prepareProfile("empty", packedDir, credentialFile);
  empty.env = { ...empty.env, MISTRAL_VIBE_BASE: baseUrl };
  stub.setMode("empty");
  const emptyModels = await modelsOf(empty);
  const emptyDir = dirname(empty.env.MISTRAL_VIBE_CATALOG);
  const emptyFile = readdirSync(emptyDir).find((name) => /^catalog\.[a-f0-9]+\.json$/.test(name));
  const emptyRoster = JSON.parse(readFileSync(join(emptyDir, emptyFile), "utf8"));
  assert.equal(emptyRoster.empty, true);
  assert.deepEqual(emptyRoster.entries, []);
  assert.ok(emptyModels.every(({ id }) => id !== "mistral-vibe-bootstrap" && id !== "vendor-new-model"));
  console.log(`PASS marked-empty scoped roster; host lists ${emptyModels.length} rows`);

  // A discovery failure falls back to the reviewed floor when nothing is cached.
  const failed = await prepareProfile("failed", packedDir, credentialFile);
  failed.env = { ...failed.env, MISTRAL_VIBE_BASE: baseUrl };
  stub.setMode("failed");
  const failedModels = await modelsOf(failed);
  assert.deepEqual(failedModels.map((model) => model.id).sort(), [...MODEL_IDS].sort());
  console.log("PASS failed discovery falls back to reviewed rows");

  // An authentication rejection retires a previously usable live roster; the
  // reviewed floor stands in, so a revoked credential never keeps live ids.
  const rejected = await prepareProfile("rejected", packedDir, credentialFile);
  rejected.env = { ...rejected.env, MISTRAL_VIBE_BASE: baseUrl };
  stub.setMode("live");
  assert.deepEqual((await modelsOf(rejected)).map(({ id }) => id).sort(), liveIds);
  dropHostModelCache(rejected);
  stub.setMode("rejected");
  assert.deepEqual((await modelsOf(rejected)).map((model) => model.id).sort(), [...MODEL_IDS].sort());
  console.log("PASS rejected discovery retires cached live membership");

  function assertTurnBody(sent, modelId = LARGE_ID) {
    assert.ok(sent, "the host made no model request");
    assert.equal(sent.body.model, modelId);
    assert.equal(sent.body.stream, true);
    assert.equal("top_p" in sent.body, false);
    assert.equal(sent.body.metadata.client_name, "vibe_client");
    assert.equal(sent.body.metadata.call_source, "vibe_code");
    assert.match(sent.body.metadata.session_id, /^[A-Za-z0-9._:-]+$/);
    assert.match(sent.body.metadata.message_id, /^user-turn-[0-9a-f]{32}$/);
    assert.equal(sent.body.messages.at(-1).role, "user");
    assert.equal("store" in sent.body, false);
    assert.equal("prompt_cache_key" in sent.body, false);
    assert.equal("thinking" in sent.body, false);
    assert.equal(sent.headers.authorization, "Bearer smoke-access");
    assert.equal(sent.headers["x-affinity"], sent.body.metadata.session_id);
  }

  function lastChatRequest(since) {
    return stub.requests.slice(since)
      .filter((request) => request.method === "POST" && String(request.url).includes("/chat/completions"))
      .at(-1);
  }

  // Default-live discovery and static registration both preserve session affinity.
  stub.setMode("live");
  let before = stub.requests.length;
  const liveTurn = await ompRun(live.profile, [
    "--no-session",
    "--offline",
    "-p", "smoke",
    "--model", "mistral-vibe/mistral-large-4-0",
  ], live.env);
  assert.match(liveTurn.stdout, /smoke-ok/);
  assertTurnBody(lastChatRequest(before));
  assert.equal(lastChatRequest(before).body.temperature, 0.6, "cached live catalogue default");
  before = stub.requests.length;
  await ompRun(live.profile, [
    "--no-session", "--offline", "-p", "smoke",
    "--model", "mistral-vibe/vendor-new-model",
  ], live.env);
  assert.equal("temperature" in lastChatRequest(before).body, false, "invalid catalogue default leaves the provider default");
  console.log("PASS default-live turn body contract and catalogue temperature");
  for (const { id } of PREVIEWS) {
    before = stub.requests.length;
    const result = await ompRun(live.profile, [
      "--no-session", "--offline", "-p", "smoke", "--model", `mistral-vibe/${id}`,
    ], live.env);
    assert.match(result.stdout, /smoke-ok/);
    const sent = lastChatRequest(before);
    assertTurnBody(sent, id);
    assert.equal(sent.body.temperature, 1);
    assert.equal("max_tokens" in sent.body, false);
  }
  console.log("PASS both preview models route canonical IDs without an implicit output cap");

  const activity = await prepareProfile("activity", packedDir, credentialFile);
  activity.env = { ...activity.env, MISTRAL_VIBE_BASE: baseUrl };
  stub.setMode("large-only");
  assert.deepEqual((await modelsOf(activity)).map(({ id }) => id), [LARGE_ID]);
  const activityDir = dirname(activity.env.MISTRAL_VIBE_CATALOG);
  const activityFile = readdirSync(activityDir).find((name) => /^catalog\.[a-f0-9]+\.json$/.test(name));
  const activityPath = join(activityDir, activityFile);
  let rosterBeforeTurn;
  let requestBoundary;
  stub.setMode("large-only", () => {
    rosterBeforeTurn = JSON.parse(readFileSync(activityPath, "utf8"));
    writeFileSync(activityPath, JSON.stringify({ ...rosterBeforeTurn, at: Date.now() - 11 * 60_000 }));
    requestBoundary = stub.requests.length;
    stub.setMode("activity");
  });
  const rpc = spawn(omp, [
    "--profile", activity.profile, "--offline", "--no-session", "--mode", "rpc", "--no-ui",
    "--model", `mistral-vibe/${LARGE_ID}`,
  ], { env: activity.env, stdio: ["pipe", "pipe", "pipe"], windowsHide: true });
  let rpcError = "";
  rpc.stderr.setEncoding("utf8").on("data", (chunk) => { rpcError += chunk; });
  const exited = new Promise((resolve) => rpc.once("close", resolve));
  const completed = Promise.withResolvers();
  rpc.once("error", completed.reject);
  rpc.stdin.on("error", completed.reject);
  const lines = createInterface({ input: rpc.stdout });
  let answered = false;
  let turnEnded = false;
  let prompted = false;
  lines.on("line", (line) => {
    try {
      const event = JSON.parse(line);
      if (event.type === "ready" && !prompted) {
        prompted = true;
        rpc.stdin.write(`${JSON.stringify({ type: "prompt", id: "activity", message: "smoke" })}\n`);
      } else if (event.type === "response" && event.id === "activity" && !event.success) {
        throw new Error(event.error);
      } else if (event.type === "message_end" && event.message?.role === "assistant") {
        answered = event.message.stopReason === "stop" && JSON.stringify(event.message.content).includes("smoke-ok");
      } else if (event.type === "turn_end") {
        turnEnded = true;
      } else if (event.type === "prompt_result" && event.id === "activity") {
        assert.equal(event.status, "completed");
        assert.ok(answered && turnEnded, "activity must complete a successful turn");
        completed.resolve();
      }
    } catch (error) {
      completed.reject(error);
    }
  });
  const timer = setTimeout(() => {
    completed.reject(new Error(`activity RPC timed out\n${rpcError}`));
    rpc.kill();
  }, 30_000);
  try {
    await Promise.race([completed.promise, exited.then((code) => {
      throw new Error(`activity RPC exited early (${code})\n${rpcError}`);
    })]);
    assert.ok(rosterBeforeTurn && requestBoundary !== undefined, "activity must age the roster during chat");
    const deadline = Date.now() + 5_000;
    for (; ;) {
      const roster = JSON.parse(readFileSync(activityPath, "utf8"));
      if (roster.generation > rosterBeforeTurn.generation &&
        roster.entries.some(({ id }) => id === PREVIEWS[0].id) &&
        !roster.entries.some(({ id }) => id === LARGE_ID)) break;
      assert.ok(Date.now() < deadline, "turn_end did not refresh the roster");
      await delay(25);
    }
    assert.ok(stub.requests.slice(requestBoundary).some(({ url, headers }) =>
      url.includes("/model-catalog") && headers.authorization === "Bearer smoke-access"));
    rpc.stdin.end();
    assert.equal(await exited, 0, rpcError);
  } finally {
    clearTimeout(timer);
    lines.close();
    if (rpc.exitCode === null && rpc.signalCode === null) rpc.kill();
    await exited;
  }
  before = stub.requests.length;
  assert.deepEqual((await modelsOf(activity)).map(({ id }) => id).sort(), liveIds.filter((id) => id !== LARGE_ID));
  assert.ok(!stub.requests.slice(before).some(({ url }) => url.includes("/model-catalog")),
    "listing must see the updated roster without a host cache miss");
  console.log("PASS session activity retires an old model without deleting the host cache");

  // Static registration keeps the full provider header contract.
  stub.setMode("live");
  before = stub.requests.length;
  const staticTurn = await ompRun(live.profile, [
    "--no-session",
    "--offline",
    "-p", "smoke",
    "--model", "mistral-vibe/mistral-large-4-0",
  ], { ...live.env, MISTRAL_VIBE_LIVE_MODELS: "0" });
  assert.match(staticTurn.stdout, /smoke-ok/);
  const staticSent = lastChatRequest(before);
  assertTurnBody(staticSent);
  assert.equal("temperature" in staticSent.body, false, "static rows do not inherit live defaults");
  console.log("PASS static turn provider headers against local stub");

  // The public extension flag is the opt-in explicit cap: unlike the default
  // row cap it reaches the wire, and it is never implicit.
  stub.setMode("live");
  before = stub.requests.length;
  const cappedTurn = await ompRun(live.profile, [
    "--no-session", "--offline", "-p", "smoke",
    "--model", "mistral-vibe/mistral-large-4-0",
    "--mistral-vibe-max-tokens", "4096",
  ], live.env);
  assert.match(cappedTurn.stdout, /smoke-ok/);
  const capped = lastChatRequest(before);
  assert.equal(capped.body.max_tokens, 4096);
  console.log("PASS explicit CLI cap reaches the wire");

  // A reviewed row publishes 128k output; the host's 64k default must not cap
  // it. Static membership keeps the reviewed row resolvable after the empty
  // catalogue gate retires the live roster.
  stub.setMode("live");
  before = stub.requests.length;
  await ompRun(live.profile, [
    "--no-session", "--offline", "-p", "smoke",
    "--model", "mistral-vibe/deepseek-v4-1-flash-1017",
    "--mistral-vibe-max-tokens", "128000",
  ], { ...live.env, MISTRAL_VIBE_LIVE_MODELS: "0" });
  assert.equal(lastChatRequest(before).body.max_tokens, 128000);
  console.log("PASS published 128k cap reaches the wire");

  // Greedy sampling reaches the wire at full nucleus.
  stub.setMode("live");
  before = stub.requests.length;
  await ompRun(live.profile, [
    "--no-session", "--offline", "-p", "smoke",
    "--model", "mistral-vibe/mistral-large-4-0",
    "--config", greedyConfig,
  ], live.env);
  const greedy = lastChatRequest(before);
  assert.equal(greedy.body.temperature, 0);
  assert.equal(greedy.body.top_p, 1);
  console.log("PASS greedy temperature 0 forces top_p 1");

  // Always-reasoning rows resolve "off" to their lowest level host-side.
  stub.setMode("live");
  before = stub.requests.length;
  const offTurn = await ompRun(live.profile, [
    "--no-session", "--offline", "-p", "smoke",
    "--model", "mistral-vibe/mistral-large-4-0", "--thinking", "off",
  ], live.env);
  assert.match(offTurn.stdout, /smoke-ok/);
  const offSent = lastChatRequest(before);
  assert.equal(offSent.body.reasoning_effort, "low");
  assert.equal("thinking" in offSent.body, false);
  console.log("PASS always-reasoning off resolves to the lowest effort");

  // A none-capable row still disables reasoning with "none".
  stub.setMode("live");
  before = stub.requests.length;
  const noneTurn = await ompRun(live.profile, [
    "--no-session", "--offline", "-p", "smoke",
    "--model", "mistral-vibe/mistral-medium-latest", "--thinking", "off",
  ], { ...live.env, MISTRAL_VIBE_LIVE_MODELS: "0" });
  assert.match(noneTurn.stdout, /smoke-ok/);
  assert.equal(lastChatRequest(before).body.reasoning_effort, "none");
  console.log("PASS none-capable off keeps none");

  // A tool round trip keeps one turn identity and flips call_type.
  stub.setMode("tool");
  before = stub.requests.length;
  const toolTurn = await ompRun(live.profile, [
    "--no-session", "--offline", "-p", "read the marker",
    "--model", "mistral-vibe/mistral-large-4-0",
    "--tools", "read", "--approval-mode", "yolo", "--cwd", tempRoot,
  ], live.env);
  assert.match(toolTurn.stdout, /smoke-ok/);
  const chat = stub.requests.slice(before)
    .filter((request) => request.method === "POST" && String(request.url).includes("/chat/completions"));
  assert.equal(chat.length, 2, "one tool call must produce exactly two model requests");
  assert.equal(chat[0].body.metadata.call_type, "main_call");
  assert.equal(chat[1].body.metadata.call_type, "secondary_call");
  assert.equal(chat[1].body.metadata.message_id, chat[0].body.metadata.message_id);
  const assistant = chat[1].body.messages.find((message) => message.role === "assistant" && message.tool_calls?.length);
  assert.ok(assistant);
  assert.equal("reasoning_content" in assistant, false);
  assert.equal(assistant.content[0]?.type, "thinking");
  assert.equal(assistant.content.filter(({ type }) => type === "thinking").length, 1);
  assert.match(assistant.content[0].thinking.map(({ text }) => text).join(""), /probe-a[\s\S]*probe-b/);
  assert.ok(chat[1].body.messages.some((message) => message.role === "tool"
    && message.tool_call_id === assistant.tool_calls[0].id && JSON.stringify(message).includes("tool-marker-ok")));
  console.log("PASS tool round trip keeps identity and flips call_type");

  function jsonEvents(stdout) {
    return stdout.split(/\r?\n/).filter(Boolean).flatMap((line) => {
      try {
        return [JSON.parse(line)];
      } catch {
        return [];
      }
    });
  }
  function assistantEnds(stdout) {
    return jsonEvents(stdout)
      .filter((event) => event?.type === "message_end" && event.message?.role === "assistant")
      .map((event) => event.message);
  }

  // A missing usage frame is reported as unknown, not zero.
  stub.setMode("no-usage");
  const missingUsage = await ompRun(live.profile, [
    "--no-session", "--offline", "-p", "smoke", "--mode", "json",
    "--model", "mistral-vibe/mistral-large-4-0",
  ], live.env);
  const missingEnd = assistantEnds(missingUsage.stdout).at(-1);
  assert.equal(missingEnd?.stopReason, "stop");
  assert.equal(missingEnd?.usage?.tokensMissing, true);
  assert.match(JSON.stringify(missingEnd?.content), /no-usage-ok/);
  console.log("PASS missing usage is reported as unknown");

  // A zero-byte successful EOF is rejected instead of committing an empty turn.
  stub.setMode("empty");
  const emptyTurn = await ompRun(live.profile, [
    "--no-session", "--offline", "-p", "smoke", "--mode", "json",
    "--model", "mistral-vibe/mistral-large-4-0",
  ], live.env).catch((error) => error);
  assert.equal(emptyTurn.code, 1, "an incomplete stream must fail the CLI turn");
  const emptyEnd = assistantEnds(emptyTurn.stdout).at(-1);
  assert.equal(emptyEnd?.stopReason, "error");
  assert.match(String(emptyEnd?.errorMessage), /finish_reason or \[DONE\]/);
  console.log("PASS zero-byte EOF is an incomplete-stream error");

  // Truncated framing keeps failing as a stream error, never a success. The
  // empty gate above retired the live roster, so name the reviewed row
  // explicitly instead of resolving it from discovery.
  stub.setMode("truncated");
  const truncated = await ompRun(live.profile, [
    "--no-session", "--offline", "-p", "smoke", "--mode", "json",
    "--model", "mistral-vibe/mistral-large-4-0",
  ], { ...live.env, MISTRAL_VIBE_LIVE_MODELS: "0" }).catch((error) => error);
  assert.equal(truncated.code, 1, "a truncated stream must fail the CLI turn");
  const truncatedEnds = assistantEnds(truncated.stdout);
  assert.ok(truncatedEnds.length > 0, "the truncated turn must commit an error message");
  for (const end of truncatedEnds) assert.equal(end.stopReason, "error");
  assert.match(
    String(truncatedEnds.at(-1)?.errorMessage),
    /stream closed before a finish_reason was received/,
  );
  console.log("PASS truncated framing stays an error");

  const oidcCredentialFile = join(tempRoot, "oidc-credential.json");
  writeFileSync(oidcCredentialFile, JSON.stringify({
    version: 1,
    credentials: [{
      provider: "mistral-vibe",
      credential: {
        type: "oauth",
        access: "smoke-oidc-access",
        refresh: "",
        expires: 4_102_444_800_000,
        issuer: baseUrl,
        clientId: "smoke",
        audience: "https://api.mistral.ai",
        tenant: { organizationId: "smoke-org", workspaceId: "smoke-workspace" },
      },
    }],
  }));
  const oidc = await prepareProfile("chat-oidc", packedDir, oidcCredentialFile);
  for (const [mode, wording] of [
    ["vibe-exhausted", "monthly included Vibe usage is used up"],
    ["api-exhausted", "monthly included API usage is used up"],
    ["vibe-weekly-exhausted", "weekly included Vibe usage · resets Mon 09:00 UTC"],
  ]) {
    stub.setMode(mode);
    for (const scenario of [oidc, live]) {
      const start = stub.requests.length;
      const rejected = await ompRun(scenario.profile, [
        "--no-session", "--offline", "-p", "smoke", "--mode", "json",
        "--model", `mistral-vibe/${LARGE_ID}`,
      ], { ...scenario.env, MISTRAL_VIBE_BASE: baseUrl, MISTRAL_VIBE_LIVE_MODELS: "0" }).catch((error) => error);
      assert.equal(rejected.code, 1);
      const end = assistantEnds(rejected.stdout).at(-1);
      assert.ok(end, `${scenario.profile} ${mode}: ${rejected.stdout}\n${rejected.stderr}`);
      assert.equal(end.stopReason, "error");
      assert.equal(end.errorStatus, 402);
      assert.ok(end.errorMessage?.includes(wording), end.errorMessage);
      if (mode === "vibe-weekly-exhausted") assert.match(end.errorMessage, /Enable pay-as-you-go/);
      const turns = stub.requests.slice(start).filter(({ url }) => url.endsWith("/chat/completions"));
      assert.equal(turns.length, 1, "a quota rejection must not replay the request");
    }
  }
  console.log("PASS chat 402 preserves the vendor's Vibe versus API exhaustion message");

  stub.setMode("chat-unauthorized");
  for (const [scenario, usesOidc] of [[oidc, true], [live, false]]) {
    const before = stub.requests.length;
    const rejected = await ompRun(scenario.profile, [
      "--no-session", "--offline", "-p", "smoke", "--mode", "json",
      "--model", "mistral-vibe/mistral-large-4-0",
    ], { ...scenario.env, MISTRAL_VIBE_BASE: baseUrl, MISTRAL_VIBE_LIVE_MODELS: "0" }).catch((error) => error);
    assert.equal(rejected.code, 1);
    const end = assistantEnds(rejected.stdout).at(-1);
    assert.equal(end?.stopReason, "error");
    assert.equal(end.errorStatus, 401);
    const turns = stub.requests.slice(before).filter(({ url }) => url.endsWith("/chat/completions"));
    assert.equal(turns.length, 1, "rejected credential must not be replayed");
    if (usesOidc) {
      assert.equal(turns[0].headers["x-external-workspace-id"], "smoke-workspace");
      assert.match(end.errorMessage, /Vibe account sign-in was rejected.*\/login mistral-vibe/);
    } else {
      assert.match(end.errorMessage, /invalid api key/i);
      assert.doesNotMatch(end.errorMessage, /Vibe account sign-in was rejected/);
    }
  }
  console.log("PASS chat 401 distinguishes OIDC from an API key without replay");

  stub.setMode("chat-no-retry");
  const vetoStart = stub.requests.length;
  const vetoed = await ompRun(live.profile, [
    "--no-session", "--offline", "-p", "smoke", "--mode", "json",
    "--model", "mistral-vibe/mistral-large-4-0",
  ], { ...live.env, MISTRAL_VIBE_LIVE_MODELS: "0" }).catch((error) => error);
  assert.equal(vetoed.code, 1);
  assert.equal(assistantEnds(vetoed.stdout).at(-1)?.errorStatus, 503);
  assert.deepEqual(stub.requests.slice(vetoStart)
    .filter(({ url }) => url.endsWith("/chat/completions")).map(({ body }) => body.model),
    ["mistral-large-4-0"]);
  console.log("PASS upstream retry veto prevents same-model replay");

  const fallbackConfig = join(tempRoot, "fallback.yml");
  writeFileSync(fallbackConfig, JSON.stringify({
    retry: {
      enabled: true,
      maxRetries: 2,
      modelFallback: true,
      fallbackOn: "any",
      fallbackChains: {
        "mistral-vibe/mistral-large-4-0": ["mistral-vibe/deepseek-v4-1-flash-1017"],
      },
    },
  }));
  const fallbackStart = stub.requests.length;
  const fallback = await ompRun(live.profile, [
    "--no-session", "--offline", "-p", "smoke", "--mode", "json",
    "--model", "mistral-vibe/mistral-large-4-0", "--config", fallbackConfig,
  ], { ...live.env, MISTRAL_VIBE_LIVE_MODELS: "0" });
  const fallbackEnd = assistantEnds(fallback.stdout).at(-1);
  assert.equal(fallbackEnd?.stopReason, "stop");
  assert.match(JSON.stringify(fallbackEnd?.content), /smoke-ok/);
  assert.deepEqual(stub.requests.slice(fallbackStart)
    .filter(({ url }) => url.endsWith("/chat/completions")).map(({ body }) => body.model),
    ["mistral-large-4-0", "deepseek-v4-1-flash-1017"]);
  console.log("PASS upstream retry veto switches directly to the configured fallback");

  // Refresh outcomes reach OMP's own credential handling: only the issuer's
  // verdict disables the row; a refusal or an unreadable answer keeps it for a
  // later attempt, and one process exchanges one grant once.
  stub.setMode("live");
  for (const token of ["reset", "429", "dead"]) {
    stub.setToken(token);
    const credentialFile = join(tempRoot, `refresh-${token}.json`);
    writeFileSync(credentialFile, JSON.stringify({
      version: 1,
      credentials: [{
        provider: "mistral-vibe",
        credential: {
          type: "oauth",
          access: `smoke-expired-${token}`,
          refresh: `smoke-refresh-${token}`,
          expires: 1,
          issuer: `http://127.0.0.1:${stub.port}/issuer`,
          clientId: "smoke",
          audience: "https://api.mistral.ai",
          subject: "smoke-subject",
          tenant: { organizationId: "smoke-org", workspaceId: "smoke-workspace" },
        },
      }],
    }));
    const scenario = await prepareProfile(`refresh-${token}`, packedDir, credentialFile);
    const env = { ...scenario.env, MISTRAL_VIBE_BASE: baseUrl, MISTRAL_VIBE_LIVE_MODELS: "0" };
    const turn = () => ompRun(scenario.profile, [
      "--no-session", "--offline", "-p", "smoke", "--mode", "json",
      "--model", "mistral-vibe/mistral-large-4-0",
    ], env).catch((error) => error);
    const posts = () => stub.requests.filter(({ url }) => url === "/issuer/token").length;
    const before = posts();
    const first = await turn();
    assert.equal(first.code, 1);
    assert.match(String(first.stderr), /No API key found for mistral-vibe/);
    const afterFirst = posts();
    assert.equal(afterFirst - before, 1, "one process exchanges one grant once");
    assert.deepEqual(
      readdirSync(env.PI_CODING_AGENT_DIR).filter((name) => name.startsWith("mistral-vibe-refresh-quarantine.")),
      [],
      "a refresh attempt writes no local state",
    );
    // A second run is another process: its own attempt decides the row.
    await turn();
    const providers = await authProviders(scenario.profile, env);
    if (token === "dead") {
      assert.deepEqual(providers, [], "the issuer's invalid_grant disables the row");
      assert.equal(posts(), afterFirst, "a disabled row sends no further POST");
    } else {
      assert.deepEqual(providers, ["mistral-vibe"], `${token} keeps the credential`);
      assert.equal(posts(), afterFirst + 1, `${token} is retried by the next process`);
    }
  }
  console.log("PASS refresh: invalid_grant disables the row, a refusal or a lost answer keeps it");

  // Two workspaces of one account are two pooled rows OMP routes between, and
  // re-importing one replaces that row instead of creating a third.
  stub.setToken("429");
  const workspaceRow = (workspace) => ({
    provider: "mistral-vibe",
    credential: {
      type: "oauth",
      access: `smoke-ws-${workspace}`,
      refresh: "",
      expires: 4_102_444_800_000,
      issuer: `http://127.0.0.1:${stub.port}/issuer`,
      clientId: "smoke",
      audience: "https://api.mistral.ai",
      subject: "smoke-subject",
      accountId: `smoke-subject:${workspace}`,
      orgId: "smoke-org",
      projectId: workspace,
    },
  });
  const pooledFile = join(tempRoot, "pooled.json");
  writeFileSync(pooledFile, JSON.stringify({ version: 1, credentials: [workspaceRow("workspace-a")] }));
  const pooled = await prepareProfile("pooled", packedDir, pooledFile);
  const pooledEnv = { ...pooled.env, MISTRAL_VIBE_BASE: baseUrl, MISTRAL_VIBE_LIVE_MODELS: "0" };
  const pooledRows = async () => (JSON.parse((await ompRun(pooled.profile, ["auth", "export"], pooledEnv)).stdout)
    .credentials ?? []).map((entry) => entry.credential?.accountId);
  writeFileSync(pooledFile, JSON.stringify({ version: 1, credentials: [workspaceRow("workspace-b")] }));
  await ompRun(pooled.profile, ["auth", "import", pooledFile], pooledEnv);
  assert.deepEqual((await pooledRows()).sort(), ["smoke-subject:workspace-a", "smoke-subject:workspace-b"]);
  writeFileSync(pooledFile, JSON.stringify({ version: 1, credentials: [workspaceRow("workspace-a")] }));
  await ompRun(pooled.profile, ["auth", "import", pooledFile], pooledEnv);
  assert.equal((await pooledRows()).length, 2, "signing in to one workspace must not add a row");

  stub.setMode("live");
  const pooledStart = stub.requests.length;
  const pooledTurn = await ompRun(pooled.profile, [
    "--no-session", "--offline", "-p", "smoke", "--mode", "json",
    "--model", "mistral-vibe/mistral-large-4-0",
  ], pooledEnv);
  const pooledEnd = assistantEnds(pooledTurn.stdout).at(-1);
  assert.equal(pooledEnd?.stopReason, "stop");
  const routed = stub.requests.slice(pooledStart).filter(({ url }) => url.endsWith("/chat/completions"));
  assert.equal(routed.length, 1);
  // The tenant headers must belong to the bearer the turn actually sent.
  const bearer = String(routed[0].headers.authorization ?? "").replace(/^Bearer /, "");
  const workspace = bearer.replace(/^smoke-ws-/, "");
  assert.ok(["workspace-a", "workspace-b"].includes(workspace), "the turn must use a pooled row's bearer");
  assert.equal(routed[0].headers["x-external-organization-id"], "smoke-org");
  assert.equal(
    routed[0].headers["x-external-workspace-id"],
    workspace,
    "the turn's workspace headers must match its own bearer",
  );
  assert.equal((await pooledRows()).length, 2, "a turn must leave both rows in place");
  console.log("PASS pooled rows: two workspaces keep two credentials and the turn names one");

  stub.setMode("warm");
  const warmStart = stub.requests.length;
  const warmTurn = await ompRun(pooled.profile, [
    "--no-session", "--offline", "-p", "smoke", "--mode", "json",
    "--model", "mistral-vibe/mistral-large-4-0",
  ], { ...pooledEnv, MISTRAL_VIBE_LIVE_MODELS: "1" });
  assert.equal(assistantEnds(warmTurn.stdout).at(-1)?.stopReason, "stop");
  const warmedRows = stub.requests.slice(warmStart).filter(({ url }) => url.includes("/model-catalog"));
  const scoped = warmedRows.map(({ headers }) => [
    headers["x-external-workspace-id"],
    headers.authorization,
  ]);
  // Each row's catalogue request must carry its own tenant, whoever sends it: a
  // row warmed here, or the host discovering the row it will project. The host
  // may discover the selected row again in one session, so its count is not the
  // contract; leaking one row's bearer with another row's workspace is.
  for (const [workspaceId, authorization] of scoped) {
    assert.equal(
      authorization,
      `Bearer smoke-ws-${workspaceId}`,
      "a catalogue request must use the bearer of the tenant it names",
    );
  }
  assert.deepEqual([...new Set(scoped.map(([workspaceId]) => workspaceId))].sort(), ["workspace-a", "workspace-b"]);
  assert.ok(scoped.length <= 4, `a session must not burst discovery: ${scoped.length} catalogue requests`);
  stub.setMode("live");
  console.log("PASS session startup warms both cold catalogue scopes with their own tenant headers");

  // The first stored OAuth row cannot serve discovery, so the host peeks its
  // sibling in the same workspace. The shared picker must not copy that roster.
  const first = workspaceRow("workspace-a");
  first.credential.expires = 1;
  const sibling = workspaceRow("workspace-a");
  sibling.credential.accountId = "smoke-sibling:workspace-a";
  sibling.credential.access = "smoke-sibling-bearer";
  writeFileSync(pooledFile, JSON.stringify({ version: 1, credentials: [first] }));
  const separate = await prepareProfile("catalogue-pool", packedDir, pooledFile);
  separate.env = { ...separate.env, MISTRAL_VIBE_BASE: baseUrl };
  writeFileSync(pooledFile, JSON.stringify({ version: 1, credentials: [sibling] }));
  await ompRun(separate.profile, ["auth", "import", pooledFile], separate.env);
  const catalogueStart = stub.requests.length;
  const sharedPicker = await modelsOf(separate);
  assert.ok(stub.requests.slice(catalogueStart).some(({ url, headers }) =>
    String(url).includes("/model-catalog") && headers.authorization === "Bearer smoke-sibling-bearer"));
  assert.deepEqual(sharedPicker.map((model) => model.id).sort(), [...MODEL_IDS].sort());
  console.log("PASS shared picker uses the reviewed table rather than a same-workspace sibling's roster");

  // A decline is a real terminal choice: no request and no stored credential.
  const decline = await preparePluginProfile("login-decline", packedDir);
  decline.env = { ...decline.env, MISTRAL_VIBE_BASE: baseUrl };
  stub.setMode("live");
  let loginStart = stub.requests.length;
  const declined = await runTerminalLogin(decline.profile, decline.env, {
    steps: [{ when: 'Type "yes" to accept the risk', answer: "no" }],
  });
  assert.equal(declined.code, 1);
  assert.match(declined.stdout, /Billing:.*API allowance; PAYG can charge prepaid credits/);
  assert.match(declined.stdout, /Risk:.*limited, locked, suspended, or banned/);
  assert.match(declined.stdout, /Type "yes" to accept the risk and continue/);
  assert.match(`${declined.stdout}\n${declined.stderr}`, /risk not accepted/i);
  assert.equal(stub.requests.length, loginStart, "declining consent must not touch the network");
  assert.deepEqual(await authProviders(decline.profile, decline.env), []);
  console.log("PASS login decline: zero network, no credential");

  // EOF at the consent prompt is cancellation, not an implicit accept.
  const eof = await preparePluginProfile("login-eof", packedDir);
  eof.env = { ...eof.env, MISTRAL_VIBE_BASE: baseUrl };
  stub.setMode("live");
  loginStart = stub.requests.length;
  const cancelled = await runTerminalLogin(eof.profile, eof.env);
  assert.equal(cancelled.code, 1);
  assert.match(`${cancelled.stdout}\n${cancelled.stderr}`, /Login cancelled|stdin closed/i);
  assert.equal(stub.requests.length, loginStart, "EOF must not touch the network");
  assert.deepEqual(await authProviders(eof.profile, eof.env), []);
  console.log("PASS login EOF: cancellation, zero network, no credential");

  // Explicit yes continues into the existing native API-key flow and stores
  // the credential the host uses for discovery and turns.
  const accept = await preparePluginProfile("login-accept", packedDir);
  accept.env = { ...accept.env, MISTRAL_VIBE_BASE: baseUrl };
  stub.setMode("live");
  loginStart = stub.requests.length;
  const accepted = await runTerminalLogin(accept.profile, accept.env, {
    steps: [
      { when: 'Type "yes" to accept the risk', answer: "yes" },
      { when: "Press Enter for 1", answer: "2" },
      { when: "Paste API key", answer: "smoke-login-key" },
    ],
  });
  assert.equal(accepted.code, 0, `${accepted.stdout}\n${accepted.stderr}`);
  // 19.7.0 names the provider id in this line where 19.6.1 used the label.
  assert.match(accepted.stdout, /Logged in to (?:Mistral Vibe|mistral-vibe)\b/, accepted.stdout);
  assert.match(accepted.stdout, /api-key:[0-9a-f]{16}/, "the accepted key is filed by its digest");
  const loginRequests = stub.requests.slice(loginStart);
  const keyCheck = loginRequests.find((request) => String(request.url).endsWith("/models"));
  assert.equal(keyCheck?.headers.authorization, "Bearer smoke-login-key");
  const budgetCheck = loginRequests.find((request) => String(request.url).includes("/billing/budget"));
  assert.equal(budgetCheck?.headers.authorization, "Bearer smoke-login-key");
  assert.equal(loginRequests.some((request) => String(request.url).includes("/chat/completions")), false);
  assert.deepEqual(await authProviders(accept.profile, accept.env), ["mistral-vibe"]);
  const acceptedModels = await modelsOf(accept);
  assert.ok(acceptedModels.some((model) => model.id === "mistral-large-4-0"));
  console.log("PASS login accept: consent -> API key -> native credential and models");

  for (const { body, headers, url } of stub.requests) {
    if (!url.endsWith("/chat/completions")) continue;
    assert.doesNotMatch(headers["user-agent"] ?? "", /Mistral-Vibe/i);
    assert.equal(body.metadata?.client_name, "vibe_client", `${body.model}: Vibe client identity`);
    assert.equal(body.metadata?.call_source, "vibe_code", `${body.model}: Vibe call source`);
    for (const key of ["agent_entrypoint", "agent_version", "client_version", "version", "os", "arch", "os_version", "terminal_emulator"]) {
      assert.ok(!Object.hasOwn(body.metadata, key), `${body.model}: must not send ${key}`);
    }
  }
  console.log("PASS every chat request retains the Vibe markers, including tool continuations");
} finally {
  await new Promise((resolve) => {
    if (!stub) return resolve();
    stub.server.closeAllConnections?.();
    stub.server.close(() => resolve());
  });
  rmSync(tempRoot, { recursive: true, force: true });
  for (const profile of profiles) {
    rmSync(join(profilesRoot, profile), { recursive: true, force: true });
  }
}
