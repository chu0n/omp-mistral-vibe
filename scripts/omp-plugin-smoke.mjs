/**
 * Packed-plugin loader and contract smoke for OMP.
 *
 * The real host (`omp`, pinned in fixtures/omp/package.json) installs the same
 * npm tarball `npm publish` would ship, into a fresh isolated profile. A local
 * stub answers every model and catalogue call, so no credential leaves the
 * machine and no paid endpoint is reached.
 *
 * Covered surfaces: static reviewed rows, default-live discovery with reviewed
 * and unreviewed pricing, an authoritative empty catalogue, a failed discovery
 * that falls back to reviewed rows, an authentication rejection, and the shaped
 * request the real host emits on a turn.
 *
 *   node scripts/omp-plugin-smoke.mjs
 *
 * `OMP_BIN` may point at an explicit host executable (needed on Windows when
 * `omp` is a shim).
 */

import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import http from "node:http";
import { homedir, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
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
  "MISTRAL_VIBE_VERSION",
  "MISTRAL_VIBE_PRIVACY",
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
      parameters: { reasoning: ["low", "medium", "high"] },
      provider: "mistral",
    },
    {
      id: "vendor-new-model",
      label: "Vendor New Model",
      max_context_length: 123_456,
      capabilities: { function_calling: true, vision: false },
      parameters: { reasoning: ["low", "high"] },
      provider: "mistral",
    },
  ],
};

function startStub() {
  const state = { mode: "live", requests: [] };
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
      res.end(JSON.stringify(state.mode === "empty" ? { models: [] } : LIVE_CATALOGUE));
      return;
    }

    if (req.method !== "POST" || !String(req.url).includes("/chat/completions")) {
      res.writeHead(404, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: { message: "smoke stub: not found" } }));
      return;
    }
    const base = {
      id: "chatcmpl-omp-smoke",
      object: "chat.completion.chunk",
      created: 1_700_000_000,
      model: "mistral-large-4-0",
    };
    res.writeHead(200, { "content-type": "text/event-stream" });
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
      setMode(mode) {
        state.mode = mode;
      },
    }));
  });
}

const tempRoot = mkdtempSync(join(tmpdir(), "omp-plugin-smoke-"));
const profiles = [];
let stub;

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
  assert.deepEqual(liveModels.map((model) => model.id).sort(), [
    "mistral-large-4-0",
    "vendor-new-model",
    "zai-glm-5-3-flash-vibe-free",
  ]);
  const byId = (id) => liveModels.find((model) => model.id === id);
  assert.equal(byId("zai-glm-5-3-flash-vibe-free")?.pricingStatus, "free");
  assert.equal(byId("mistral-large-4-0")?.pricingStatus, "fixed");
  assert.deepEqual(byId("mistral-large-4-0")?.cost, { input: 0.7, output: 2.1, cacheRead: 0.07, cacheWrite: 0 });
  assert.equal(byId("vendor-new-model")?.pricingStatus, "unknown");
  assert.equal(byId("vendor-new-model")?.contextWindow, null);
  assert.equal(byId("vendor-new-model")?.maxTokens, null);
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

  // A successful empty catalogue is authoritative membership, not a fallback.
  const empty = await prepareProfile("empty", packedDir, credentialFile);
  empty.env = { ...empty.env, MISTRAL_VIBE_BASE: baseUrl };
  stub.setMode("empty");
  assert.deepEqual(await modelsOf(empty), []);
  console.log("PASS authoritative empty catalogue");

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
  assert.equal((await modelsOf(rejected)).length, 3);
  dropHostModelCache(rejected);
  stub.setMode("rejected");
  assert.deepEqual((await modelsOf(rejected)).map((model) => model.id).sort(), [...MODEL_IDS].sort());
  console.log("PASS rejected discovery retires cached live membership");

  function assertTurnBody(sent) {
    assert.ok(sent, "the host made no model request");
    assert.equal(sent.body.model, "mistral-large-4-0");
    assert.equal(sent.body.stream, true);
    assert.equal(sent.body.temperature, 1);
    assert.equal(sent.body.metadata.client_name, "vibe_client");
    assert.equal(sent.body.metadata.call_source, "vibe_code");
    assert.match(sent.body.metadata.session_id, /^[A-Za-z0-9._:-]+$/);
    assert.match(sent.body.metadata.message_id, /^user-turn-[0-9a-f]{32}-1$/);
    assert.equal(sent.body.messages.at(-1).role, "user");
    assert.equal("store" in sent.body, false);
    assert.equal("prompt_cache_key" in sent.body, false);
    assert.equal("thinking" in sent.body, false);
    assert.equal(sent.headers.authorization, "Bearer smoke-access");
    assert.equal(sent.headers["x-affinity"], sent.body.metadata.session_id);
    assert.equal(sent.headers["user-agent"], "mistral-client-python/Mistral-Vibe/3.2.1");
  }

  function lastChatRequest(since) {
    return stub.requests.slice(since)
      .filter((request) => request.method === "POST" && String(request.url).includes("/chat/completions"))
      .at(-1);
  }

  // Default-live discovery and static registration must both keep the Vibe
  // user-agent and an affinity equal to the metadata session id.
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
  console.log("PASS default-live turn body contract against local stub");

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
  console.log("PASS static turn provider headers against local stub");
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
