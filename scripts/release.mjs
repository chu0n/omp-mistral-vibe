/**
 * Release recoverability for a partly completed npm/GitHub release.
 *
 * A rerun must never publish on the strength of "the version exists". It
 * publishes only when the exact packed artifact is absent. When the version is
 * already present, it skips only after the registry integrity matches this
 * checkout's tarball and the provenance attestation names this repository, tag,
 * and commit. After a publish it waits for registry convergence and verifies the
 * installed artifact cryptographically with `npm audit signatures`.
 *
 * The script never creates tags, pushes commits, or edits a GitHub release. It
 * does run `npm publish` when the exact artifact is absent; the workflow owns
 * tag creation, the GitHub release, and all other remote mutations.
 */

import { execFile, execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath, pathToFileURL } from "node:url";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);
const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const npm = process.platform === "win32" ? "npm.cmd" : "npm";
const DEFAULT_NPM_TIMEOUT_MS = Number(process.env.RELEASE_NPM_TIMEOUT_MS ?? 120_000);

export function withTimeout(promise, timeoutMs, message) {
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(`${message} after ${timeoutMs} ms`)), timeoutMs);
  });
  return Promise.race([Promise.resolve(promise), timeout]).finally(() => clearTimeout(timer));
}

function runNpm(args, options = {}) {
  const { timeoutMs = DEFAULT_NPM_TIMEOUT_MS, ...execOptions } = options;
  return execFileAsync(npm, args, {
    cwd: root,
    encoding: "utf8",
    maxBuffer: 32 * 1024 * 1024,
    shell: process.platform === "win32",
    timeout: timeoutMs,
    killSignal: "SIGTERM",
    ...execOptions,
  }).catch((error) => {
    if (error?.killed || error?.signal) {
      throw new Error(`npm ${args[0] ?? ""} timed out after ${timeoutMs} ms`.trim(), { cause: error });
    }
    throw error;
  });
}

export function normalizeRepository(url) {
  return String(url ?? "")
    .trim()
    .replace(/^git\+/, "")
    .replace(/^git:\/\//, "https://")
    .replace(/\.git$/, "")
    .replace(/\/+$/, "")
    .toLowerCase();
}

export function sha512Of(buffer) {
  return {
    integrity: `sha512-${createHash("sha512").update(buffer).digest("base64")}`,
    hex: createHash("sha512").update(buffer).digest("hex"),
  };
}

export function hexFromIntegrity(integrity) {
  const match = /^sha512-(.+)$/.exec(String(integrity ?? "").trim());
  if (!match) throw new Error(`unsupported integrity value: ${integrity}`);
  return Buffer.from(match[1], "base64").toString("hex");
}

/** Extract one release section; malformed or ambiguous headings are fatal. */
export function extractReleaseNotes(changelog, version) {
  const lines = String(changelog).split(/\r?\n/);
  let heading = -1;
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index];
    if (!line.startsWith("## [")) continue;
    const match = /^## \[([^\]]+)\](?: - [^\r\n]+)?$/.exec(line);
    if (!match) throw new Error(`malformed changelog heading at line ${index + 1}: ${line}`);
    if (match[1] !== version) continue;
    if (heading !== -1) throw new Error(`changelog has more than one section for ${version}`);
    heading = index;
  }
  if (heading === -1) throw new Error(`no changelog section for ${version}`);
  let end = lines.length;
  for (let index = heading + 1; index < lines.length; index += 1) {
    if (lines[index].startsWith("## ")) {
      end = index;
      break;
    }
  }
  const notes = lines.slice(heading + 1, end).join("\n").trim();
  if (notes === "") throw new Error(`changelog section for ${version} is empty`);
  return `${notes}\n`;
}

export function decodeAttestationStatement(attestation) {
  const payload = attestation?.bundle?.dsseEnvelope?.payload;
  if (typeof payload !== "string" || payload === "") {
    throw new Error("attestation has no DSSE payload");
  }
  let statement;
  try {
    statement = JSON.parse(Buffer.from(payload, "base64").toString("utf8"));
  } catch {
    throw new Error("attestation DSSE payload is not base64 JSON");
  }
  return statement;
}

/**
 * Check the SLSA v1 statement against the expected source. `npm audit
 * signatures` proves the bundle; this proves the bundle describes this build.
 */
export function assertProvenance(attestations, expected) {
  const slsa = attestations.find((attestation) =>
    String(attestation?.predicateType ?? "").startsWith("https://slsa.dev/provenance/v1"));
  if (!slsa) throw new Error("no SLSA v1 provenance attestation");
  const statement = decodeAttestationStatement(slsa);
  const subject = statement.subject?.[0];
  const digest = String(subject?.digest?.sha512 ?? "").toLowerCase();
  if (digest === "" || digest !== String(expected.hex).toLowerCase()) {
    throw new Error(`provenance subject sha512 does not match the packed artifact (${digest || "missing"})`);
  }
  if (expected.name && !String(subject?.name ?? "").endsWith(`${expected.name}@${expected.version}`)) {
    throw new Error(`provenance subject is ${subject?.name ?? "missing"}, expected ${expected.name}@${expected.version}`);
  }

  const definition = statement.predicate?.buildDefinition;
  const workflow = definition?.externalParameters?.workflow;
  const repository = normalizeRepository(workflow?.repository);
  if (repository !== normalizeRepository(expected.repository)) {
    throw new Error(`provenance repository is ${workflow?.repository ?? "missing"}, expected ${expected.repository}`);
  }
  if (workflow?.ref !== expected.ref) {
    throw new Error(`provenance ref is ${workflow?.ref ?? "missing"}, expected ${expected.ref}`);
  }
  if (workflow?.path !== expected.workflowPath) {
    throw new Error(`provenance workflow is ${workflow?.path ?? "missing"}, expected ${expected.workflowPath}`);
  }
  const dependencies = Array.isArray(definition?.resolvedDependencies) ? definition.resolvedDependencies : [];
  const commit = dependencies
    .map((dependency) => dependency?.digest?.gitCommit)
    .find((value) => typeof value === "string");
  if (String(commit ?? "").toLowerCase() !== String(expected.sha).toLowerCase()) {
    throw new Error(`provenance git commit is ${commit ?? "missing"}, expected ${expected.sha}`);
  }
  return statement;
}

export async function readRegistryState(name, version, { npmRun = runNpm, timeoutMs } = {}) {
  try {
    const { stdout } = await npmRun(["view", `${name}@${version}`, "--json"], timeoutMs ? { timeoutMs } : {});
    const record = JSON.parse(stdout);
    return {
      exists: true,
      integrity: record?.dist?.integrity,
      attestations: record?.dist?.attestations,
    };
  } catch (error) {
    const detail = `${error?.stdout ?? ""}\n${error?.stderr ?? ""}\n${error?.message ?? ""}`;
    if (/E404|404 Not Found|No match found/i.test(detail)) return { exists: false };
    throw error;
  }
}

export async function fetchAttestations(name, version, {
  registry = process.env.NPM_REGISTRY ?? "https://registry.npmjs.org",
  fetchImpl = fetch,
  signal,
  timeoutMs = Number(process.env.RELEASE_ATTESTATION_TIMEOUT_MS ?? 30_000),
} = {}) {
  const packagePath = name.startsWith("@") ? name.replace("/", "%2F") : name;
  const controller = new AbortController();
  const abort = () => controller.abort(signal?.reason);
  if (signal) {
    if (signal.aborted) abort();
    else signal.addEventListener("abort", abort, { once: true });
  }
  const work = (async () => {
    const response = await fetchImpl(`${registry.replace(/\/+$/, "")}/-/npm/v1/attestations/${packagePath}@${version}`, {
      headers: { accept: "application/json" },
      signal: controller.signal,
    });
    if (!response.ok) throw new Error(`attestation fetch failed: HTTP ${response.status}`);
    const body = await response.json();
    if (!Array.isArray(body?.attestations) || body.attestations.length === 0) {
      throw new Error(`no attestations published for ${name}@${version}`);
    }
    return body.attestations;
  })();
  try {
    return await withTimeout(work, timeoutMs, `attestation fetch for ${name}@${version} timed out`);
  } finally {
    signal?.removeEventListener?.("abort", abort);
    if (!controller.signal.aborted) controller.abort();
  }
}

/**
 * Install the published artifact in an isolated consumer and verify its
 * lockfile integrity, registry signatures, and provenance source.
 */
export async function verifyPublishedArtifact({
  name,
  version,
  integrity,
  repository,
  ref,
  sha,
  workflowPath = ".github/workflows/release.yml",
  npmRun = runNpm,
  fetchImpl = fetch,
}) {
  const dir = mkdtempSync(join(tmpdir(), "omp-release-verify-"));
  const env = {
    ...process.env,
    npm_config_cache: join(dir, "cache"),
    npm_config_update_notifier: "false",
  };
  try {
    writeFileSync(join(dir, "package.json"), JSON.stringify({ name: "omp-release-verifier", private: true }));
    await npmRun(["install", `${name}@${version}`, "--ignore-scripts", "--no-audit", "--no-fund", "--silent"], {
      cwd: dir,
      env,
    });
    const lock = JSON.parse(readFileSync(join(dir, "package-lock.json"), "utf8"));
    const installed = lock.packages?.[`node_modules/${name}`];
    if (!installed) throw new Error(`installed tree has no ${name}`);
    if (installed.integrity !== integrity) {
      throw new Error(`installed integrity is ${installed.integrity ?? "missing"}, expected ${integrity}`);
    }
    const installedPkg = JSON.parse(readFileSync(join(dir, "node_modules", name, "package.json"), "utf8"));
    if (installedPkg.version !== version) {
      throw new Error(`installed version is ${installedPkg.version}, expected ${version}`);
    }

    const audit = await npmRun(["audit", "signatures", "--json"], { cwd: dir, env });
    let report = {};
    try {
      report = JSON.parse(audit.stdout);
    } catch {
      throw new Error(`npm audit signatures returned non-JSON output: ${audit.stdout.slice(0, 500)}`);
    }
    const problems = [...(report.invalid ?? []), ...(report.missing ?? [])];
    if (problems.length > 0) {
      throw new Error(`npm audit signatures rejected the artifact: ${JSON.stringify(problems).slice(0, 1000)}`);
    }

    const attestations = await fetchAttestations(name, version, { fetchImpl });
    assertProvenance(attestations, {
      name,
      version,
      hex: hexFromIntegrity(integrity),
      repository,
      ref,
      sha,
      workflowPath,
    });
    return { integrity, audit: report };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

export async function waitForRegistryIntegrity({
  name,
  version,
  integrity,
  timeoutMs = Number(process.env.RELEASE_CONVERGENCE_TIMEOUT_MS ?? 120_000),
  intervalMs = Number(process.env.RELEASE_CONVERGENCE_INTERVAL_MS ?? 5_000),
  readTimeoutMs = Number(process.env.RELEASE_REGISTRY_READ_TIMEOUT_MS ?? 30_000),
  readState = () => readRegistryState(name, version, { timeoutMs: readTimeoutMs }),
  log = console.log,
}) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const remaining = deadline - Date.now();
    if (remaining <= 0) {
      throw new Error(`registry did not converge to ${integrity} within ${timeoutMs} ms`);
    }
    const state = await withTimeout(
      Promise.resolve().then(readState),
      Math.min(readTimeoutMs, remaining),
      `registry read for ${name}@${version} timed out`,
    );
    if (state.exists && state.integrity === integrity) return state;
    log(`waiting for registry integrity (${state.exists ? state.integrity ?? "no integrity" : "not published"})`);
    await delay(Math.min(intervalMs, Math.max(0, deadline - Date.now())));
  }
}

/**
 * A publish can precede attestation visibility by a few seconds. Retry only
 * visibility-class failures; a source mismatch is terminal.
 */
export function retryableVerificationError(error) {
  return /attestation fetch failed: HTTP (404|429|5\d\d)|attestation fetch for .* timed out|no attestations published|ETIMEDOUT|ECONNRESET|EAI_AGAIN/i
    .test(String(error?.message ?? ""));
}

export async function waitForVerification({
  verify,
  timeoutMs = Number(process.env.RELEASE_VERIFY_TIMEOUT_MS ?? 120_000),
  intervalMs = Number(process.env.RELEASE_VERIFY_INTERVAL_MS ?? 5_000),
  log = console.log,
}) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    try {
      return await withTimeout(
        Promise.resolve().then(verify),
        Math.max(1, deadline - Date.now()),
        "artifact verification timed out",
      );
    } catch (error) {
      if (!retryableVerificationError(error) || Date.now() >= deadline) throw error;
      log(`waiting for published attestation visibility (${error.message})`);
      await delay(Math.min(intervalMs, Math.max(0, deadline - Date.now())));
    }
  }
}

/**
 * The recoverability decision. Missing artifact: publish. Existing artifact:
 * skip only after integrity and provenance verification both pass. A mismatch
 * is terminal; never overwrite a published version.
 */
export async function publishChecked({
  integrity,
  readState,
  publishTarball,
  verify,
  waitForIntegrity = async () => {},
  log = console.log,
}) {
  const state = await readState();
  if (!state.exists) {
    await publishTarball();
    await waitForIntegrity();
    await verify();
    return "published";
  }
  if (state.integrity !== integrity) {
    throw new Error(`published integrity ${state.integrity ?? "missing"} does not match the packed artifact ${integrity}`);
  }
  await verify();
  log("npm already has the verified artifact; skipping publish");
  return "skipped";
}

function parseArgs(argv) {
  const args = {};
  for (let index = 0; index < argv.length; index += 1) {
    const key = argv[index];
    if (!key.startsWith("--")) throw new Error(`unexpected argument: ${key}`);
    const value = argv[index + 1];
    if (value === undefined || value.startsWith("--")) throw new Error(`missing value for ${key}`);
    args[key.slice(2)] = value;
    index += 1;
  }
  return args;
}

async function commandNotes(args) {
  const pkg = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
  const version = args.version ?? pkg.version;
  const changelog = readFileSync(join(root, "CHANGELOG.md"), "utf8");
  const notes = extractReleaseNotes(changelog, version);
  if (args.out) {
    writeFileSync(args.out, notes);
    console.log(`wrote ${Buffer.byteLength(notes)} bytes to ${args.out}`);
  } else {
    process.stdout.write(notes);
  }
}

export function resolvePublishVersion(pkgVersion, override) {
  if (override !== undefined && override !== pkgVersion) {
    throw new Error(`--version ${override} does not match package.json ${pkgVersion}`);
  }
  return pkgVersion;
}

async function commandPublish(args) {
  const pkg = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
  const version = resolvePublishVersion(pkg.version, args.version);
  const tagRef = args.ref ?? process.env.GITHUB_REF ?? `refs/tags/v${version}`;
  const expectedRef = `refs/tags/v${version}`;
  if (tagRef !== expectedRef) throw new Error(`release ref is ${tagRef}, expected ${expectedRef}`);
  const sha = args.sha ?? process.env.GITHUB_SHA ?? execFileSyncGit(["rev-parse", "HEAD"]).trim();
  const repository = normalizeRepository(pkg.repository?.url);
  const workflowPath = ".github/workflows/release.yml";

  // Publish only an artifact whose contents already passed check-package.
  await runNpm(["run", "check:pack"]);

  const packDir = mkdtempSync(join(tmpdir(), "omp-release-pack-"));
  try {
    const pack = await runNpm(["pack", "--json", "--ignore-scripts", "--pack-destination", packDir]);
    const info = JSON.parse(pack.stdout)[0];
    const tarball = join(packDir, info.filename);
    const { integrity } = sha512Of(readFileSync(tarball));
    console.log(`artifact ${info.filename} ${integrity}`);

    const verifyOnce = () => verifyPublishedArtifact({
      name: pkg.name,
      version,
      integrity,
      repository,
      ref: expectedRef,
      sha,
      workflowPath,
    });
    const verify = () => waitForVerification({ verify: verifyOnce });
    const result = await publishChecked({
      integrity,
      readState: () => readRegistryState(pkg.name, version),
      publishTarball: () => runNpm(["publish", tarball, "--provenance", "--access", "public", "--ignore-scripts"]),
      waitForIntegrity: () => waitForRegistryIntegrity({ name: pkg.name, version, integrity }),
      verify,
    });
    console.log(`release decision: ${result}`);
  } finally {
    rmSync(packDir, { recursive: true, force: true });
  }
}

function execFileSyncGit(args) {
  // Kept out of the npm helper: git is a different tool with different output.
  return execFileSync("git", args, { cwd: root, encoding: "utf8" });
}

async function main() {
  const [command, ...rest] = process.argv.slice(2);
  const args = parseArgs(rest);
  if (command === "notes") return commandNotes(args);
  if (command === "publish") return commandPublish(args);
  throw new Error(`usage: node scripts/release.mjs notes [--version v] [--out file] | publish [--version v] [--ref refs/tags/vX] [--sha commit]`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((error) => {
    console.error(`release: ${error.message}`);
    process.exit(1);
  });
}
