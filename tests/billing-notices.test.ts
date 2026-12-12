import { afterEach, beforeEach, expect, test } from "bun:test";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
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
  "VIBE_CLI_OIDC_AUDIENCE",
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
  process.env.VIBE_CLI_OIDC_AUDIENCE = "https://synthetic-api.test";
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

test("a hidden budget warns that the meter is unknown instead of rejecting the key", async () => {
  const messages: string[] = [];
  const credentials = await loginPlan({
    onPrompt: async (prompt) => (prompt.riskAcknowledgement ? "yes" : "synthetic-key"),
    onProgress: (message) => messages.push(message),
  }, "api_key", transport({}));
  expect(credentials).toMatchObject({ mode: "api_key", access: "synthetic-key" });
  expect(messages.some((message) => message.includes("seat meter is unknown"))).toBe(true);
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
    if (url.endsWith("/models")) return json({ data: [] });
    if (url.endsWith("/billing/budget")) return json(budget);
    if (url.endsWith("/billing/subscription")) return json({ plan_name: "EDU" });
    throw new Error(`unexpected synthetic request: ${url}`);
  }) as typeof fetch;
}

test("a browser key with a hidden budget stores and warns", async () => {
  const messages: string[] = [];
  const credentials = await loginPlan({
    onPrompt: async (prompt) => (prompt.riskAcknowledgement ? "yes" : "1"),
    onAuth: () => {},
    onProgress: (message) => messages.push(message),
  }, "browser", browserTransport({}));
  expect(credentials).toMatchObject({ mode: "api_key", access: "synthetic-key" });
  expect(messages.some((message) => message.includes("seat meter is unknown"))).toBe(true);
});

const methods = ["browser", "api_key", "device_code"] as const;

function forbiddenFetch(calls: string[]): typeof fetch {
  return (async (input: string | URL | Request) => {
    calls.push(String(input));
    throw new Error("network must not be used");
  }) as typeof fetch;
}

function profileExists(): boolean {
  return existsSync(join(root, "profile"));
}

function sideEffects() {
  const calls: string[] = [];
  const events: string[] = [];
  return {
    calls,
    events,
    transport: forbiddenFetch(calls),
    callbacks: {
      onAuth: () => events.push("browser"),
      onDeviceCode: () => events.push("device"),
      onProgress: () => events.push("progress"),
    },
  };
}

test("the risk prompt names API/PAYG billing and account lock/ban risk", async () => {
  let message = "";
  const state = sideEffects();
  await loginPlan({
    ...state.callbacks,
    onPrompt: async (prompt) => {
      if (prompt.riskAcknowledgement) message = prompt.message;
      return "no";
    },
  }, "browser", state.transport).catch(() => {});
  expect(message).toContain("API allowance");
  expect(message).toContain("PAYG");
  expect(message).toContain("limited, locked, suspended, or banned");
  expect(message).not.toContain("Personal seat");
});

for (const method of methods) {
  for (const [label, answer] of [["rejected", "no"], ["blank", ""]] as const) {
    test(`${method} ${label} consent causes no browser, device, network, or store action`, async () => {
      const state = sideEffects();
      const error = await loginPlan({
        ...state.callbacks,
        onPrompt: async (prompt) => {
          state.events.push(prompt.riskAcknowledgement ? "risk" : "other");
          return answer;
        },
      }, method, state.transport).catch((caught) => caught as Error);
      expect(error.message).toBe("Mistral Vibe sign-in cancelled: risk not accepted");
      expect(state.events).toEqual(["risk"]);
      expect(state.calls).toEqual([]);
      expect(profileExists()).toBe(false);
    });
  }
}

for (const method of methods) {
  test(`accepted ${method} consent continues`, async () => {
    const state = sideEffects();
    const error = await loginPlan({
      ...state.callbacks,
      onPrompt: async (prompt) => {
        if (prompt.riskAcknowledgement) {
          state.events.push("risk");
          return "yes";
        }
        state.events.push("next");
        if (method === "browser") return "1";
        throw new Error("after consent");
      },
    }, method, state.transport).catch((caught) => caught as Error);
    expect(state.events).toContain("risk");
    if (method === "api_key") {
      expect(error.message).toBe("after consent");
      expect(state.events).toContain("next");
      expect(state.calls).toEqual([]);
    } else if (method === "browser") {
      expect(error.message).toBe("network must not be used");
      expect(state.calls.length).toBeGreaterThan(0);
    } else {
      expect(error.message).toBe("Vibe plan sign-in failed: OIDC discovery did not answer");
      expect(state.calls.length).toBeGreaterThan(0);
    }
  });
}

test("every repeated login re-prompts for consent", async () => {
  const counts: number[] = [];
  for (const method of methods) {
    let riskPrompts = 0;
    const state = sideEffects();
    const run = () => loginPlan({
      ...state.callbacks,
      onPrompt: async (prompt) => {
        if (!prompt.riskAcknowledgement) throw new Error("after consent");
        riskPrompts += 1;
        return "yes";
      },
    }, method, state.transport).catch(() => {});
    await run();
    await run();
    counts.push(riskPrompts);
  }
  expect(counts).toEqual([2, 2, 2]);
});

test("a host without a consent callback fails before side effects", async () => {
  for (const method of methods) {
    const state = sideEffects();
    const error = await loginPlan(state.callbacks, method, state.transport)
      .catch((caught) => caught as Error);
    expect(error.message).toBe(
      "Mistral Vibe sign-in needs an interactive host to confirm the account risk",
    );
    expect(state.calls).toEqual([]);
    expect(state.events).toEqual([]);
    expect(profileExists()).toBe(false);
  }
});

test("a rejected consent prompt fails before side effects", async () => {
  for (const method of methods) {
    const state = sideEffects();
    const error = await loginPlan({
      ...state.callbacks,
      onPrompt: async () => {
        throw new Error("prompt rejected");
      },
    }, method, state.transport).catch((caught) => caught as Error);
    expect(error.message).toBe("prompt rejected");
    expect(state.calls).toEqual([]);
    expect(state.events).toEqual([]);
    expect(profileExists()).toBe(false);
  }
});

test("aborting while consent is pending fails before side effects", async () => {
  for (const method of methods) {
    const controller = new AbortController();
    const state = sideEffects();
    const started = Promise.withResolvers<void>();
    const pending = loginPlan({
      ...state.callbacks,
      signal: controller.signal,
      onPrompt: () => {
        started.resolve();
        return Promise.withResolvers<string>().promise;
      },
    }, method, state.transport).catch((caught) => caught as Error);
    await started.promise;
    controller.abort();
    const error = await pending;
    expect(error.name).toBe("AbortError");
    expect(state.calls).toEqual([]);
    expect(state.events).toEqual([]);
    expect(profileExists()).toBe(false);
  }
});

test("a synchronous abort with a rejected consent prompt cancels without an unhandled rejection", async () => {
  const unhandled: unknown[] = [];
  const onUnhandled = (reason: unknown) => unhandled.push(reason);
  process.on("unhandledRejection", onUnhandled);
  try {
    for (const method of methods) {
      const controller = new AbortController();
      const state = sideEffects();
      const reason = new Error(`consent aborted for ${method}`);
      const error = await loginPlan({
        ...state.callbacks,
        signal: controller.signal,
        onPrompt: () => {
          controller.abort(reason);
          return Promise.reject(reason);
        },
      }, method, state.transport).catch((caught) => caught as Error);
      expect(error).toBe(reason);
      expect(state.calls).toEqual([]);
      expect(state.events).toEqual([]);
      expect(profileExists()).toBe(false);
    }
    // A check-phase turn is where the runtime reports unhandled rejections.
    const drained = Promise.withResolvers<void>();
    setImmediate(drained.resolve);
    await drained.promise;
    expect(unhandled).toEqual([]);
  } finally {
    process.off("unhandledRejection", onUnhandled);
  }
});

test("a late yes from an aborted consent prompt has no effects", async () => {
  for (const method of methods) {
    const controller = new AbortController();
    const state = sideEffects();
    const consent = Promise.withResolvers<string>();
    const reason = new Error(`consent aborted for ${method}`);
    const pending = loginPlan({
      ...state.callbacks,
      signal: controller.signal,
      onPrompt: () => {
        controller.abort(reason);
        return consent.promise;
      },
    }, method, state.transport).catch((caught) => caught as Error);
    expect(await pending).toBe(reason);
    consent.resolve("yes");
    await Promise.resolve();
    expect(state.calls).toEqual([]);
    expect(state.events).toEqual([]);
    expect(profileExists()).toBe(false);
  }
});
