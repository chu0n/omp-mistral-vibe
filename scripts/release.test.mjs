import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  assertProvenance,
  extractReleaseNotes,
  hexFromIntegrity,
  verifyPublishedArtifact,
  publishChecked,
  readRegistryState,
  resolvePublishVersion,
  retryableVerificationError,
  sha512Of,
  waitForRegistryIntegrity,
  waitForVerification,
} from "./release.mjs";

const REPO = "https://github.com/chu0n/omp-mistral-vibe";
const REF = "refs/tags/v0.3.3";
const SHA = "0123456789abcdef0123456789abcdef01234567";
const HEX = "a".repeat(128);

function attestation({ repository = REPO, ref = REF, sha = SHA, digest = HEX } = {}) {
  const statement = {
    _type: "https://in-toto.io/Statement/v1",
    subject: [{ name: "pkg:npm/omp-mistral-vibe@0.3.3", digest: { sha512: digest } }],
    predicateType: "https://slsa.dev/provenance/v1",
    predicate: {
      buildDefinition: {
        buildType: "https://slsa-framework.github.io/github-actions-buildtypes/workflow/v1",
        externalParameters: { workflow: { repository, ref, path: ".github/workflows/release.yml" } },
        resolvedDependencies: [{ uri: `git+${repository}@${ref}`, digest: { gitCommit: sha } }],
      },
      runDetails: { builder: { id: "https://github.com/actions/runner/github-hosted" } },
    },
  };
  return [{
    predicateType: "https://slsa.dev/provenance/v1",
    bundle: { dsseEnvelope: { payload: Buffer.from(JSON.stringify(statement)).toString("base64") } },
  }];
}

const expected = {
  name: "omp-mistral-vibe",
  version: "0.3.3",
  hex: HEX,
  repository: REPO,
  ref: REF,
  sha: SHA,
  workflowPath: ".github/workflows/release.yml",
};

test("release notes: extracts an exact section and stops at the next heading", () => {
  const changelog = [
    "# Changelog",
    "",
    "## [Unreleased]",
    "",
    "## [0.3.3] - 2026-12-09",
    "",
    "### Fixed",
    "",
    "- one",
    "",
    "## [0.3.2] - 2026-12-09",
    "",
    "- older",
  ].join("\n");
  assert.equal(extractReleaseNotes(changelog, "0.3.3"), "### Fixed\n\n- one\n");
});

test("release notes: missing, malformed, duplicate, and empty sections fail", () => {
  assert.throws(() => extractReleaseNotes("## [0.3.2]\n\n- old\n", "0.3.3"), /no changelog section/);
  assert.throws(() => extractReleaseNotes("## [0.3.3\n\n- broken\n", "0.3.3"), /malformed changelog heading/);
  assert.throws(
    () => extractReleaseNotes("## [0.3.3]\n\n- one\n\n## [0.3.3]\n\n- two\n", "0.3.3"),
    /more than one section/,
  );
  assert.throws(() => extractReleaseNotes("## [0.3.3]\n\n## [0.3.2]\n\n- old\n", "0.3.3"), /is empty/);
});

test("provenance: accepts this repository, tag, commit, and digest", () => {
  assert.doesNotThrow(() => assertProvenance(attestation(), expected));
});

test("provenance: rejects a different repository, ref, commit, or subject digest", () => {
  assert.throws(
    () => assertProvenance(attestation({ repository: "https://github.com/evil/fork" }), expected),
    /provenance repository/,
  );
  assert.throws(() => assertProvenance(attestation({ ref: "refs/heads/main" }), expected), /provenance ref/);
  assert.throws(() => assertProvenance(attestation({ sha: "f".repeat(40) }), expected), /provenance git commit/);
  assert.throws(() => assertProvenance(attestation({ digest: "b".repeat(128) }), expected), /subject sha512/);
  assert.throws(() => assertProvenance([], expected), /no SLSA v1 provenance/);
  assert.throws(
    () => assertProvenance([{ predicateType: "https://slsa.dev/provenance/v1", bundle: { dsseEnvelope: { payload: "%%%" } } }], expected),
    /not base64 JSON/,
  );
});

test("registry state: a missing version is absent, an existing one exposes integrity", async () => {
  const missing = new Error("npm view failed");
  missing.stderr = "npm error code E404\nnpm error No match found for version 9.9.9";
  assert.deepEqual(await readRegistryState("omp-mistral-vibe", "9.9.9", { npmRun: async () => { throw missing; } }), {
    exists: false,
  });
  const state = await readRegistryState("omp-mistral-vibe", "0.3.3", {
    npmRun: async () => ({
      stdout: JSON.stringify({ name: "omp-mistral-vibe", dist: { integrity: "sha512-published" } }),
    }),
  });
  assert.deepEqual(state, { exists: true, integrity: "sha512-published", attestations: undefined });
});


test("a registry read that never settles is bounded by the convergence deadline", async () => {
  const started = Date.now();
  await assert.rejects(
    () => waitForRegistryIntegrity({
      name: "omp-mistral-vibe",
      version: "0.3.3",
      integrity: "sha512-final",
      readState: () => new Promise(() => { }),
      timeoutMs: 50,
      readTimeoutMs: 10,
      intervalMs: 1,
      log: () => { },
    }),
    /registry read for omp-mistral-vibe@0\.3\.3 timed out|did not converge/,
  );
  assert.ok(Date.now() - started < 1_000, "a hanging read must not hold the release");
});

test("verification trusts only the exact installed package's verified bundle", async () => {
  const integrity = `sha512-${Buffer.from(HEX, "hex").toString("base64")}`;
  const row = { name: expected.name, version: expected.version, location: `node_modules/${expected.name}`, attestationBundles: attestation() };
  const verify = (report) => verifyPublishedArtifact({
    ...expected, integrity,
    npmRun: async (args, { cwd }) => {
      if (args[0] === "install") {
        mkdirSync(join(cwd, row.location), { recursive: true });
        writeFileSync(join(cwd, row.location, "package.json"), JSON.stringify({ version: row.version }));
        writeFileSync(join(cwd, "package-lock.json"), JSON.stringify({ packages: { [row.location]: { integrity } } }));
        return {};
      }
      assert.deepEqual(args, ["audit", "signatures", "--json", "--include-attestations"]);
      return { stdout: JSON.stringify(report) };
    },
  });
  await verify({ verified: [row] });
  for (const report of [{}, { verified: [] }, ...[
    { name: "other" }, { version: "9.0.0" }, { location: "other" }, { attestationBundles: [] },
  ].map((change) => ({ verified: [{ ...row, ...change }] }))]) {
    await assert.rejects(verify(report), /no attestations published/);
  }
  await assert.rejects(verify({ invalid: [row], verified: [row] }), /rejected the artifact/);
  await assert.rejects(verify({ verified: [{ ...row, attestationBundles: {} }] }), /malformed attestation bundles/);
  await assert.rejects(verify({ verified: [{ ...row, attestationBundles: [{ ...attestation()[0], bundle: {} }] }] }), /no DSSE payload/);
  await assert.rejects(verify({ verified: [{ ...row, attestationBundles: attestation({ sha: "f".repeat(40) }) }] }), /provenance git commit/);
});

test("attestation visibility is retried but a source mismatch is terminal", async () => {
  let attempts = 0;
  const value = await waitForVerification({
    timeoutMs: 1_000,
    intervalMs: 1,
    log: () => { },
    verify: async () => {
      attempts += 1;
      if (attempts < 3) throw new Error("no attestations published");
      return "verified";
    },
  });
  assert.equal(value, "verified");
  assert.equal(attempts, 3);
  assert.equal(retryableVerificationError(new Error("no attestations published")), true);
  assert.equal(retryableVerificationError(new Error("provenance repository is other")), false);

  let calls = 0;
  await assert.rejects(
    () => waitForVerification({
      timeoutMs: 1_000,
      intervalMs: 1,
      log: () => { },
      verify: async () => {
        calls += 1;
        throw new Error("provenance repository is other");
      },
    }),
    /provenance repository/,
  );
  assert.equal(calls, 1);
});

test("publish version cannot silently differ from package.json", () => {
  assert.equal(resolvePublishVersion("0.3.3", undefined), "0.3.3");
  assert.equal(resolvePublishVersion("0.3.3", "0.3.3"), "0.3.3");
  assert.throws(() => resolvePublishVersion("0.3.3", "0.3.4"), /does not match package.json/);
});

test("artifact integrity helpers agree on base64 and hex", () => {
  const digest = sha512Of(Buffer.from("release artifact"));
  assert.equal(hexFromIntegrity(digest.integrity), digest.hex);
  assert.throws(() => hexFromIntegrity("sha1-nope"), /unsupported integrity/);
});

test("publish decision: a missing artifact publishes, converges, then verifies", async () => {
  const calls = [];
  const result = await publishChecked({
    integrity: "sha512-new",
    readState: async () => ({ exists: false }),
    publishTarball: async () => calls.push("publish"),
    waitForIntegrity: async () => calls.push("converge"),
    verify: async () => calls.push("verify"),
    log: () => { },
  });
  assert.equal(result, "published");
  assert.deepEqual(calls, ["publish", "converge", "verify"]);
});

test("publish decision: an existing matching artifact skips publish after verification", async () => {
  const calls = [];
  const result = await publishChecked({
    integrity: "sha512-same",
    readState: async () => ({ exists: true, integrity: "sha512-same" }),
    publishTarball: async () => calls.push("publish"),
    verify: async () => calls.push("verify"),
    log: () => { },
  });
  assert.equal(result, "skipped");
  assert.deepEqual(calls, ["verify"]);
});

test("publish decision: an existing mismatched artifact fails without publishing", async () => {
  const calls = [];
  await assert.rejects(
    () => publishChecked({
      integrity: "sha512-ours",
      readState: async () => ({ exists: true, integrity: "sha512-theirs" }),
      publishTarball: async () => calls.push("publish"),
      verify: async () => calls.push("verify"),
      log: () => { },
    }),
    /does not match the packed artifact/,
  );
  assert.deepEqual(calls, []);
});

test("publish decision: an existing artifact with bad provenance does not skip", async () => {
  await assert.rejects(
    () => publishChecked({
      integrity: "sha512-same",
      readState: async () => ({ exists: true, integrity: "sha512-same" }),
      publishTarball: async () => { },
      verify: async () => {
        throw new Error("provenance repository mismatch");
      },
      log: () => { },
    }),
    /provenance repository mismatch/,
  );
});

test("convergence: waits for the matching integrity and reports timeout", async () => {
  let reads = 0;
  const state = await waitForRegistryIntegrity({
    name: "omp-mistral-vibe",
    version: "0.3.3",
    integrity: "sha512-final",
    readState: async () => {
      reads += 1;
      return reads < 3 ? { exists: true, integrity: "sha512-old" } : { exists: true, integrity: "sha512-final" };
    },
    timeoutMs: 1_000,
    intervalMs: 1,
    log: () => { },
  });
  assert.equal(state.integrity, "sha512-final");
  assert.equal(reads, 3);

  await assert.rejects(
    () => waitForRegistryIntegrity({
      name: "omp-mistral-vibe",
      version: "0.3.3",
      integrity: "sha512-never",
      readState: async () => ({ exists: false }),
      timeoutMs: 20,
      intervalMs: 5,
      log: () => { },
    }),
    /did not converge/,
  );
});
