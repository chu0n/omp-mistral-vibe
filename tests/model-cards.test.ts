import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { applyModelCards, catalogueFromLive } from "../extensions/lib/catalog.js";
import { cachedModelCards, modelCardsRevision, parseModelCards, refreshModelCards } from "../extensions/lib/model-cards.js";
import { BOOTSTRAP_MODEL_ID, PLAN_PROVIDER_ID, createPlanProvider, resetRosterWarmAttempts } from "../extensions/lib/provider.js";

const base = "https://api.mistral.ai/v1";
function card(id: string, cap = "256K tokens", input = "$0.21", cached = "$0.025", output = "$0.60") {
  return ['# Model', 'Source: /models/model', '## Overview', '- **Status:** Public Preview',
    `- **API model IDs:** \`${id}\``, '- **Aliases:** `alias-only`', `- **Max output tokens:** ${cap}`,
    '## Pricing', '| Type | USD | EUR | Unit |', '| --- | --- | --- | --- |',
    `| Input | ${input} | 0€ | /M Tokens |`, `| Cached input | ${cached} | 0€ | /M Tokens |`,
    `| Output | ${output} | 0€ | /M Tokens |`].join('\n');
}

test("public parser requires exact active IDs and validates cap and prices independently", () => {
  const flash = card("mistral-5-0-flash");
  const nano = card("mistral-5-0-nano", "256000 tokens", "$0.105", "$0.0125", "$0.30");
  const cards = parseModelCards(`${flash}\n${nano}`);
  expect(cards.get("mistral-5-0-flash")).toEqual({ maxOutput: 256_000, cost: { input: 0.21, output: 0.6, cacheRead: 0.025, cacheWrite: 0 } });
  expect(cards.get("mistral-5-0-nano")?.cost?.input).toBe(0.105);
  const glm = card("zai-glm-5-4", "128K tokens", "$1.40", "$0.18", "$4.40");
  expect(parseModelCards(glm.replace("| Cached input |", "| Cached |")).get("zai-glm-5-4")).toEqual({
    maxOutput: 128_000, cost: { input: 1.4, output: 4.4, cacheRead: 0.18, cacheWrite: 0 },
  });
  expect(parseModelCards(glm.replace("| Output |", "| Cached | $0.18 | 0€ | /M Tokens |\n| Output |"))
    .get("zai-glm-5-4")).toEqual({ maxOutput: 128_000 });
  expect(cards.has("alias-only")).toBe(false);
  expect(parseModelCards(`${flash}\n${flash.replace("256K", "128K")}`).size).toBe(0);
  expect(parseModelCards(flash.replace("Public Preview", "Retired")).size).toBe(0);
  expect(parseModelCards(`\`\`\`\`markdown\n\`\`\`\n${flash}\n\`\`\`\n\`\`\`\``).size).toBe(0);
  expect(parseModelCards(flash.replace("| --- | --- | --- | --- |\n", "")).get("mistral-5-0-flash")).toEqual({ maxOutput: 256_000 });
  expect(parseModelCards(flash.replaceAll("/M Tokens", "/K Tokens")).get("mistral-5-0-flash")).toEqual({ maxOutput: 256_000 });
  expect(parseModelCards(card("future", "invalid", "$0")).get("future")).toEqual({});
  expect(parseModelCards(card("future", "invalid")).get("future")).toHaveProperty("cost");
});

test("public requests coalesce, carry no seat data, and only enrich live IDs", async () => {
  const previous = process.env.PI_CODING_AGENT_DIR;
  const dir = mkdtempSync(join(tmpdir(), "vibe-cards-"));
  process.env.PI_CODING_AGENT_DIR = dir;
  try {
    let calls = 0;
    const doFetch = (async (url, init) => {
      calls++;
      expect(url).toBe("https://docs.mistral.ai/llms/models/llms-full.txt");
      expect(init?.credentials).toBe("omit");
      expect(init?.redirect).toBe("error");
      expect(init?.headers).toBeUndefined();
      return new Response(`${card("future")}\n${card("not-on-seat")}`);
    }) as typeof fetch;
    const first = new AbortController();
    const second = new AbortController();
    const a = refreshModelCards(base, first.signal, doFetch);
    const b = refreshModelCards(base, second.signal, doFetch);
    first.abort();
    await Promise.all([a, b]);
    await refreshModelCards(base, second.signal, doFetch);
    await refreshModelCards("https://custom.invalid/v1", second.signal, doFetch);
    expect(calls).toBe(1);
    expect(cachedModelCards("https://custom.invalid/v1").size).toBe(0);
    const { models } = catalogueFromLive([{ id: "future", name: "Seat label", vision: true, contextWindow: 400_000, reasoning: ["low"], temperature: 1 }]);
    applyModelCards(models, base);
    expect(models.map(({ id }) => id)).toEqual(["future"]);
    expect(models[0]).toMatchObject({
      name: "Seat label", input: ["text", "image"], maxTokens: 256_000,
      cost: { input: 0.21 }, compat: { clampOutputToModelMax: true, extraBody: { temperature: 1 } }
    });
    expect(models[0].pricingStatus).toBeUndefined();
  } finally {
    if (previous === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previous;
    rmSync(dir, { recursive: true, force: true });
  }
});

test("discovery and later OAuth projection enrich only validated live roster rows", async () => {
  const dir = mkdtempSync(join(tmpdir(), "vibe-cards-live-"));
  const old = { ...process.env };
  const realFetch = globalThis.fetch;
  process.env.PI_CODING_AGENT_DIR = dir;
  process.env.MISTRAL_VIBE_CATALOG = join(dir, "roster");
  process.env.MISTRAL_VIBE_BASE = base;
  process.env.MISTRAL_VIBE_LIVE_MODELS = "1";
  let docs = 0;
  let seat = 0;
  let id = "vendor-future";
  let code = 200;
  try {
    globalThis.fetch = (async (url, init) => {
      if (String(url).startsWith("https://docs.mistral.ai/")) {
        docs++;
        expect(init?.headers).toBeUndefined();
        expect(init?.credentials).toBe("omit");
        expect(init?.redirect).toBe("error");
        return new Response(`${card("vendor-future")}\n${card("unrelated")}`);
      }
      seat++;
      expect(new Headers(init?.headers).get("authorization")).toBe("Bearer future-seat");
      expect(String(url)).toEndWith("/model-catalog?surface=vibe-code");
      return Response.json({
        models: id ? [{
          id, label: "Live label", max_context_length: 400_000,
          capabilities: { function_calling: true, vision: true },
          parameters: { reasoning: ["low", "max"], temperature: 1 },
        }] : []
      }, { status: code });
    }) as typeof fetch;
    const credentials = { access: "future-seat", refresh: "", mode: "api_key" as const, expires: Number.MAX_SAFE_INTEGER };
    const project = (provider: ReturnType<typeof createPlanProvider>) => provider.oauth.modifyModels!([
      { provider: PLAN_PROVIDER_ID, id: BOOTSTRAP_MODEL_ID, input: ["text"], cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } },
    ], credentials);
    const live = createPlanProvider();
    expect(await live.fetchDynamicModels!(undefined)).toEqual([]);
    expect(seat).toBe(0);
    for (const [model, status] of [["", 200], ["mistral-large-4-0", 200], ["vendor-future", 401]] as const) {
      id = model;
      code = status;
      await live.fetchDynamicModels!(credentials.access);
      expect(docs).toBe(0);
    }
    code = 200;
    const discovered = await live.fetchDynamicModels!(credentials.access);
    expect(discovered.map(({ id }) => id)).toEqual(["vendor-future"]);
    expect(project(live)).toHaveLength(1);
    for (const row of [discovered[0], project(live)[0]]) {
      expect(row).toMatchObject({
        id: "vendor-future", name: "Live label", input: ["text", "image"], contextWindow: 400_000,
        cost: { input: 0.21, output: 0.6, cacheRead: 0.025, cacheWrite: 0 }, maxTokens: 256_000,
        thinking: { efforts: ["low", "max"] }, compat: { clampOutputToModelMax: true, extraBody: { temperature: 1 } },
      });
      expect(row).not.toHaveProperty("pricingStatus");
    }
    code = 503;
    expect((await live.fetchDynamicModels!(credentials.access))[0].maxTokens).toBe(256_000);
    expect(docs).toBe(1);
    process.env.MISTRAL_VIBE_BASE = "https://custom.invalid/v1";
    code = 200;
    expect((await createPlanProvider().fetchDynamicModels!(credentials.access))[0]).toMatchObject({
      id: "vendor-future", maxTokens: null, pricingStatus: "unknown",
    });
    expect(docs).toBe(1);
    process.env.MISTRAL_VIBE_LIVE_MODELS = "off";
    expect(createPlanProvider().fetchDynamicModels).toBeUndefined();
    expect(cachedModelCards(base).size).toBe(0);
  } finally {
    resetRosterWarmAttempts();
    globalThis.fetch = realFetch;
    for (const key of ["PI_CODING_AGENT_DIR", "MISTRAL_VIBE_BASE", "MISTRAL_VIBE_CATALOG", "MISTRAL_VIBE_LIVE_MODELS"]) {
      if (old[key] === undefined) delete process.env[key];
      else process.env[key] = old[key];
    }
    rmSync(dir, { recursive: true, force: true });
  }
});

test("an older download cannot replace peer model cards and same-timestamp updates are adopted", async () => {
  const dir = mkdtempSync(join(tmpdir(), "vibe-cards-peer-"));
  const previous = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = dir;
  const moduleUrl = new URL("../extensions/lib/model-cards.ts", import.meta.url).href;
  const path = join(dir, "mistral-vibe-model-cards.json");
  const peer = (source: string) => Bun.spawn([process.execPath, "--eval", source], {
    env: { ...process.env, PI_CODING_AGENT_DIR: dir },
    stdout: "pipe", stderr: "inherit",
  });
  const { promise: entered, resolve: enter } = Promise.withResolvers<void>();
  const { promise: response, resolve: release } = Promise.withResolvers<Response>();
  const older = refreshModelCards(base, new AbortController().signal, (async () => {
    enter();
    return response;
  }) as typeof fetch);
  try {
    await entered;
    const writer = peer(`
      import { refreshModelCards } from ${JSON.stringify(moduleUrl)};
      await refreshModelCards(${JSON.stringify(base)}, new AbortController().signal,
        async () => new Response(${JSON.stringify(card("future", "128K tokens", "$0.12"))}));
    `);
    expect(await writer.exited).toBe(0);
    const stored = JSON.parse(readFileSync(path, "utf8"));
    release(new Response(card("future")));
    await older;
    expect(cachedModelCards(base).get("future")).toMatchObject({ maxOutput: 128_000, cost: { input: 0.12 } });
    expect(JSON.parse(readFileSync(path, "utf8"))).toEqual(stored);
    const reader = peer(`
      import { cachedModelCards } from ${JSON.stringify(moduleUrl)};
      console.log(cachedModelCards(${JSON.stringify(base)}).get("future").maxOutput);
    `);
    expect((await new Response(reader.stdout).text()).trim()).toBe("128000");
    expect(await reader.exited).toBe(0);

    const before = modelCardsRevision(base);
    const replacement = `${path}.replacement`;
    stored.generation++;
    stored.cards[0].maxOutput = 64_000;
    writeFileSync(replacement, JSON.stringify(stored));
    renameSync(replacement, path);
    expect(modelCardsRevision(base)).not.toBe(before);
    expect(cachedModelCards(base).get("future")?.maxOutput).toBe(64_000);
    writeFileSync(path, "{");
    expect(cachedModelCards(base).get("future")?.maxOutput).toBe(64_000);
  } finally {
    release(new Response(""));
    await older;
    if (previous === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previous;
    rmSync(dir, { recursive: true, force: true });
  }
}, 10_000);

test("public cache survives restart, bad feeds and write failure, but expires", async () => {
  const dir = mkdtempSync(join(tmpdir(), "vibe-cards-cache-"));
  const previous = process.env.PI_CODING_AGENT_DIR;
  const realNow = Date.now;
  const signal = new AbortController().signal;
  let now = realNow();
  Date.now = () => now;
  process.env.PI_CODING_AGENT_DIR = dir;
  try {
    await refreshModelCards(base, signal, (async () => new Response(card("stored"))) as typeof fetch);
    process.env.PI_CODING_AGENT_DIR = join(dir, "other");
    expect(cachedModelCards(base).size).toBe(0);
    process.env.PI_CODING_AGENT_DIR = dir;
    expect(cachedModelCards(base).has("stored")).toBe(true);
    now += 600_000;
    for (const response of [
      new Response("", { status: 302 }),
      new Response(""),
      new Response("x".repeat(2_000_001)),
    ]) {
      await refreshModelCards(base, signal, (async () => response) as typeof fetch);
      expect(cachedModelCards(base).has("stored")).toBe(true);
      now += 30_000;
    }
    const realTimeout = AbortSignal.timeout;
    AbortSignal.timeout = (ms) => realTimeout(ms === 2_000 ? 10 : ms);
    try {
      const hanging = (() => new Promise<Response>(() => { })) as typeof fetch;
      await refreshModelCards(base, signal, hanging);
      expect(cachedModelCards(base).has("stored")).toBe(true);
    } finally {
      AbortSignal.timeout = realTimeout;
    }
    now += 31 * 24 * 60 * 60 * 1_000;
    expect(cachedModelCards(base).size).toBe(0);

    const unwritable = join(dir, "unwritable");
    mkdirSync(join(unwritable, "mistral-vibe-model-cards.json"), { recursive: true });
    process.env.PI_CODING_AGENT_DIR = unwritable;
    await refreshModelCards(base, signal, (async () => new Response(card("volatile"))) as typeof fetch);
    expect(cachedModelCards(base).has("volatile")).toBe(true);
  } finally {
    Date.now = realNow;
    if (previous === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previous;
    rmSync(dir, { recursive: true, force: true });
  }
});
