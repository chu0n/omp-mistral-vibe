import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loginPlan } from "../extensions/lib/plan.js";

const envKeys = [
  "HOME",
  "USERPROFILE",
  "PI_CODING_AGENT_DIR",
  "PI_PROFILE",
  "OMP_PROFILE",
  "MISTRAL_VIBE_TENANT",
  "MISTRAL_VIBE_QUOTA",
  "MISTRAL_VIBE_BASE",
  "MISTRAL_VIBE_HTTP_TIMEOUT_MS",
];

let root: string;
let saved: Array<string | undefined>;

beforeEach(() => {
  saved = envKeys.map((key) => process.env[key]);
  root = mkdtempSync(join(tmpdir(), "vibe-billing-notices-"));
  for (const key of envKeys) delete process.env[key];
  process.env.HOME = root;
  process.env.USERPROFILE = root;
  process.env.PI_CODING_AGENT_DIR = join(root, "profile");
  process.env.MISTRAL_VIBE_BASE = "https://synthetic-api.test/v1";
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
  envKeys.forEach((key, index) => {
    if (saved[index] === undefined) delete process.env[key];
    else process.env[key] = saved[index];
  });
});

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status });

function transport(budget: unknown): typeof fetch {
  return (async (input: string | URL | Request) => {
    const url = String(input);
    if (url.endsWith("/models")) return json({ data: [] });
    if (url.endsWith("/billing/budget")) return json(budget);
    if (url.endsWith("/billing/subscription")) return json({ plan_name: "EDU" });
    throw new Error(`unexpected synthetic request: ${url}`);
  }) as typeof fetch;
}

async function login(budget: unknown): Promise<{ messages: string[] }> {
  const messages: string[] = [];
  await loginPlan({
    onPrompt: async (prompt) => (prompt.riskAcknowledgement ? "yes" : "synthetic-key"),
    onProgress: (message) => messages.push(message),
  }, "api_key", transport(budget));
  return { messages };
}

test("a PAYG sign-in warns that credits can be charged on whichever allowance the vendor bills", async () => {
  const { messages } = await login({
    vibe_budget: { usage_percentage: 5, initial_budget: 100, payg_enabled: true },
  });
  expect(messages).toEqual([
    "warning: pay-as-you-go is enabled; prepaid credits can be charged on whichever allowance the vendor bills, and the Vibe seat meter is not a spending cap",
  ]);
});

test("a non-PAYG or unknown PAYG sign-in emits no credit warning", async () => {
  const disabled = await login({
    vibe_budget: { usage_percentage: 5, initial_budget: 100, payg_enabled: false },
  });
  expect(disabled.messages).toEqual([]);
  const unknown = await login({
    vibe_budget: { usage_percentage: 5, initial_budget: 100 },
  });
  expect(unknown.messages).toEqual([]);
});

test("the budget gate says it checks visibility, not key type or future routing", async () => {
  const error = await loginPlan({
    onPrompt: async (prompt) => (prompt.riskAcknowledgement ? "yes" : "synthetic-key"),
  }, "api_key", transport({})).catch((caught) => caught as Error);
  expect(error.message).toContain("This key has no confirmed Vibe budget.");
  expect(error.message).toContain("checks budget visibility, not key type or future routing");
  expect(error.message).not.toContain("Studio key");
});

function browserTransport(budget: unknown): typeof fetch {
  return (async (input: string | URL | Request) => {
    const url = String(input);
    if (url === "https://console.mistral.ai/api/vibe/sign-in") {
      return json({
        process_id: "synthetic-process",
        sign_in_url: "https://console.mistral.ai/synthetic-sign-in",
        poll_url: "https://console.mistral.ai/api/vibe/sign-in/synthetic-process",
        expires_at: new Date(Date.now() + 60_000).toISOString(),
      });
    }
    if (url === "https://console.mistral.ai/api/vibe/sign-in/synthetic-process") {
      return json({ status: "completed", exchange_token: "synthetic-exchange" });
    }
    if (url === "https://console.mistral.ai/api/vibe/sign-in/synthetic-process/exchange") {
      return json({ api_key: "synthetic-key" });
    }
    if (url.endsWith("/billing/budget")) return json(budget);
    if (url.endsWith("/billing/subscription")) return json({ plan_name: "EDU" });
    throw new Error(`unexpected synthetic request: ${url}`);
  }) as typeof fetch;
}

test("the browser gate message matches the user-guide example", async () => {
  const error = await loginPlan({
    onPrompt: async (prompt) => (prompt.riskAcknowledgement ? "yes" : "1"),
    onAuth: () => {},
    onProgress: () => {},
  }, "browser", browserTransport({})).catch((caught) => caught as Error);
  expect(error.message).toBe(
    "This browser sign-in returned no confirmed Vibe budget. Refusing to store it because it may bill API credits instead of the Vibe seat. This gate checks budget visibility, not key type or future routing.",
  );
});
