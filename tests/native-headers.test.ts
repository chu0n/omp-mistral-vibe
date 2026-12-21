import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { streamOpenAICompletions } from "@oh-my-pi/pi-ai/providers/register-builtins";
import { createPlanStream } from "../extensions/lib/native.js";
import { testStream } from "./native-stream-fixture.js";
import {
  BOOTSTRAP_MODEL_ID,
  PLAN_PROVIDER_ID,
  planSessionId,
  projectLiveModels,
} from "../extensions/lib/provider.js";
import type { PlanCredentials } from "../extensions/lib/plan.js";

let root: string;
const saved: Record<string, string | undefined> = {};
const envKeys = ["MISTRAL_VIBE_CATALOG", "PI_CODING_AGENT_DIR"];

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "vibe-headers-"));
  for (const key of envKeys) {
    saved[key] = process.env[key];
    process.env[key] = key === "PI_CODING_AGENT_DIR" ? join(root, "profile") : join(root, "catalog");
  }
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
  for (const key of envKeys) {
    if (saved[key] === undefined) delete process.env[key];
    else process.env[key] = saved[key];
  }
});

const credentials: PlanCredentials = { access: "header-fixture-key", refresh: "", expires: 1 };

/** The host projects live rows from a bootstrap row and a provider-header resolver. */
function liveTemplate() {
  return {
    provider: PLAN_PROVIDER_ID,
    id: BOOTSTRAP_MODEL_ID,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow: 0,
    maxTokens: 0,
    resolveHeaders: async () => ({
      "user-agent": "host-default/1.0",
      "x-affinity": "bootstrap-affinity",
    }),
  };
}

test("live projection keeps affinity without copying bootstrap headers", () => {
  const rows = projectLiveModels([liveTemplate()] as never, credentials);
  expect(rows.length).toBeGreaterThan(0);
  for (const row of rows) {
    const projected = row as {
      headers?: Record<string, string>;
      resolveHeaders?: unknown;
    };
    expect(projected.headers).not.toHaveProperty("user-agent");
    expect(projected.headers?.["x-affinity"]).toBe(planSessionId());
    expect(projected.resolveHeaders).toBeUndefined();
    expect(row).toMatchObject({ api: "openai-completions", compat: { supportsStore: false } });
    expect(row).not.toHaveProperty("compatConfig");
  }
});

test("native dispatch preserves the caller user agent and replaces stale affinity", () => {
  const row = projectLiveModels([liveTemplate()] as never, credentials)[0] as never;
  let sent: Record<string, string> | undefined;
  const native = ((_model, _context, options) => {
    sent = options?.headers;
    return testStream();
  }) as typeof streamOpenAICompletions;
  createPlanStream(native, testStream)(row, { messages: [] } as never, {
    apiKey: credentials.access,
    sessionId: "host-session",
    headers: { Authorization: "Bearer sibling", "X-Affinity": "stale", "user-agent": "caller/1.0" },
  } as never);
  expect(sent?.["user-agent"]).toBe("caller/1.0");
  expect(sent?.["x-affinity"]).toBe("host-session");
  expect(sent?.Authorization).toBeUndefined();
  expect(sent?.["X-Affinity"]).toBeUndefined();
});
