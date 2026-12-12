import { test } from "bun:test";
import { strict as assert } from "node:assert";
import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createConnection } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { forward } from "../scripts/capture-proxy.ts";

const SCRIPT = fileURLToPath(new URL("../scripts/capture-proxy.ts", import.meta.url));
const enc = new TextEncoder();
const decoder = new TextDecoder();
const sha = (bytes: Uint8Array | string) => createHash("sha256").update(bytes).digest("hex");
/** Mirrors the proxy's label hashing, so identity stays checkable in the log. */
const h = (value: string) => `sha256:${sha(value).slice(0, 8)} len=${value.length}`;
// Integration tests drive real streams, deadlines and child processes.
function sleep(ms: number): Promise<void> {
  const { promise, resolve } = Promise.withResolvers<void>();
  setTimeout(resolve, ms);
  return promise;
}

// Ambient CAPTURE_* must never steer a spawned proxy or an in-process import.
const BASE_ENV: Record<string, string> = {};
for (const [key, value] of Object.entries(process.env)) {
  if (value !== undefined && !key.startsWith("CAPTURE_")) BASE_ENV[key] = value;
}

type Hit = { path: string; method: string; body: string; aborted: boolean };

interface LogEntry {
  event?: string;
  mode?: string;
  method?: string;
  pathHash?: string;
  status?: number;
  bytes?: number;
  sha256?: string;
  queryKeyHashes?: string[];
  headers?: Record<string, string>;
  request?: Record<string, unknown>;
  json?: Record<string, unknown>;
  contentType?: string;
  phase?: string;
  reason?: string;
  afterMs?: number;
  atLeastBytes?: number;
  capBytes?: number;
  upstreamHost?: string | null;
  sse?: Record<string, unknown>;
}

const S_JSON = "SENT_JSON_a1b2c3";
const S_ERROR = "SENT_ERROR_d4e5f6";
const S_SSE = "SENT_SSE_7g8h9i";
const S_LARGE = "SENT_LARGE_j1k2l3";
const S_LOCATION = "SENT_LOCATION_m4n5o6";
const S_QUERY = "SENT_QUERY_p7q8r9";
const S_SHAPE = "SENT_SHAPE_s1h2p3";
const S_SSE_USAGE = "SENT_SSE_USAGE_r4s5t6";
const S_SSE_BIG = "SENT_SSE_BIG_u7v8w9";

const JSON_BODY = Buffer.from(JSON.stringify({ data: [{ id: "mistral-large-4-0", note: S_JSON }] }));
const ERROR_BODY = JSON.stringify({ error: { code: "bad_request", message: S_ERROR } });
const SHAPE_BODY = JSON.stringify({
  [`k-${S_SHAPE}`]: S_SHAPE,
  nested: { [`nk-${S_SHAPE}`]: [S_SHAPE, 2, true] },
  list: [S_SHAPE],
});
const NUMERIC_BODY = JSON.stringify({
  id: 9427512345678,
  personal: 8675309,
  usage: { prompt_tokens: 3, completion_tokens: 2, total_tokens: 5, request_id: 555555 },
  ok: true,
  list: [42, false],
});
const BOOLEAN_BODY = JSON.stringify({ active: true, id: 123456789, nested: { flag: false } });
const SSE_HEAD = `data: {"choices":[{"delta":{"content":"${S_SSE}"}}]}\n\n`;
const SSE_TAIL = "data: [DONE]\n\n";
const LARGE_BODY = Buffer.concat([Buffer.from("a".repeat(3 * 1024 * 1024)), Buffer.from(S_LARGE)]);

const usageFrame = (usage: object) => JSON.stringify({ id: "x", choices: [], usage });
const SSE_USAGE_TEXT =
  ": keep-alive\r\n" +
  `data: {"choices":[{"delta":{"content":"${S_SSE_USAGE} é"}}]}\r\n\r\n` +
  `data: ${usageFrame({ prompt_tokens: 11, completion_tokens: 7, total_tokens: 18, [`u-${S_SSE_USAGE}`]: 1 })}\r\n\r\n` +
  "data: [DONE]\r\n\r\n";
const SSE_USAGE_BYTES = Buffer.from(SSE_USAGE_TEXT);
const CUT_CHAR = SSE_USAGE_BYTES.indexOf(Buffer.from("é")) + 1;
const CUT_FRAME = SSE_USAGE_BYTES.indexOf(Buffer.from("prompt_tokens")) - 3;
const SSE_NO_USAGE_TEXT = `data: {"choices":[{"delta":{"content":"x"}}]}\n\ndata: [DONE]\n\n`;
const SSE_BIG_TEXT =
  `data: {"choices":[{"delta":{"content":"${S_SSE_BIG}${"b".repeat(200 * 1024)}` +
  `"}}]}\n\ndata: ${usageFrame({ prompt_tokens: 2, completion_tokens: 1, total_tokens: 3 })}\n\ndata: [DONE]\n\n`;
const SSE_PARTIAL_TEXT = 'data: {"usage":{"prompt_tokens":9';
const SSE_MANY_TEXT = 'data: {"a":1}\n'.repeat(12000);
const SSE_MANY_PARTS: string[] = [];
for (let offset = 0; offset < SSE_MANY_TEXT.length; offset += 8192) SSE_MANY_PARTS.push(SSE_MANY_TEXT.slice(offset, offset + 8192));
const SSE_HUGE_LINE_TEXT = `data: ${"c".repeat(200 * 1024)}\n\n`;
const SSE_NO_BLANK_TEXT = 'data: {"usage":{"prompt_tokens":9}}\n';

function startUpstream() {
  const hits: Hit[] = [];
  const server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    async fetch(req) {
      const url = new URL(req.url);
      const hit: Hit = { path: url.pathname, method: req.method, body: "", aborted: false };
      hits.push(hit);
      req.signal.addEventListener("abort", () => {
        hit.aborted = true;
      });
      hit.body = await req.text().catch(() => "");

      if (url.pathname === "/v1/chat") {
        return new Response(
          new ReadableStream({
            start(controller) {
              controller.enqueue(enc.encode(SSE_HEAD));
              setTimeout(() => {
                try {
                  controller.enqueue(enc.encode(SSE_TAIL));
                  controller.close();
                } catch {}
              }, 30);
            },
            cancel() {
              hit.aborted = true;
            },
          }),
          {
            headers: {
              "content-type": "text/event-stream",
              "x-request-id": "sse-trace",
              "x-ratelimit-remaining": "7",
              "cache-control": "no-store",
            },
          },
        );
      }
      if (url.pathname === "/v1/sse-usage") {
        const parts = [SSE_USAGE_BYTES.subarray(0, CUT_CHAR), SSE_USAGE_BYTES.subarray(CUT_CHAR, CUT_FRAME), SSE_USAGE_BYTES.subarray(CUT_FRAME)];
        return sseStream(hit, parts);
      }
      if (url.pathname === "/v1/sse-nousage") return sseStream(hit, [SSE_NO_USAGE_TEXT]);
      if (url.pathname === "/v1/sse-big") {
        const cut = SSE_BIG_TEXT.indexOf("b\"}}]}") + 1;
        return sseStream(hit, [SSE_BIG_TEXT.slice(0, cut), SSE_BIG_TEXT.slice(cut)]);
      }
      if (url.pathname === "/v1/sse-partial") return sseStream(hit, [SSE_PARTIAL_TEXT]);
      if (url.pathname === "/v1/sse-many") return sseStream(hit, SSE_MANY_PARTS);
      if (url.pathname === "/v1/sse-huge-line") return sseStream(hit, [SSE_HUGE_LINE_TEXT]);
      if (url.pathname === "/v1/sse-no-blank") return sseStream(hit, [SSE_NO_BLANK_TEXT]);
      if (url.pathname === "/v1/json-stall") {
        return new Response(
          new ReadableStream({
            start(controller) {
              controller.enqueue(enc.encode('{"partial":'));
            },
            cancel() {
              hit.aborted = true;
            },
          }),
          { headers: { "content-type": "application/json" } },
        );
      }
      if (url.pathname === "/v1/idle") {
        return new Response(
          new ReadableStream({
            start(controller) {
              controller.enqueue(enc.encode("data: first\n\n"));
            },
            cancel() {
              hit.aborted = true;
            },
          }),
          { headers: { "content-type": "text/event-stream" } },
        );
      }
      if (url.pathname === "/v1/stall") return Promise.withResolvers<Response>().promise;
      if (url.pathname === "/v1/head") {
        return new Response("hidden", { headers: { "content-type": "text/plain", "x-request-id": "head-trace", "x-ratelimit-remaining": "3" } });
      }
      if (url.pathname === "/v1/no-content") {
        return new Response(null, { status: 204, headers: { "x-request-id": "no-content-trace", "x-ratelimit-remaining": "4" } });
      }
      if (url.pathname === "/v1/reset-content") {
        return new Response(null, { status: 205, headers: { "x-request-id": "reset-trace" } });
      }
      if (url.pathname === "/v1/not-modified") {
        return new Response(null, { status: 304, headers: { "x-request-id": "not-modified-trace", etag: "abc" } });
      }
      if (url.pathname === "/v1/redirect") {
        return new Response(null, { status: 302, headers: { location: `http://127.0.0.1:1/steal?token=${S_LOCATION}` } });
      }
      if (url.pathname === "/v1/large") return new Response(LARGE_BODY, { headers: { "content-type": "application/octet-stream" } });
      if (url.pathname === "/v1/shape") return new Response(SHAPE_BODY, { headers: { "content-type": "application/json" } });
      if (url.pathname === "/v1/numeric") return new Response(NUMERIC_BODY, { headers: { "content-type": "application/json" } });
      if (url.pathname === "/v1/boolean") return new Response(BOOLEAN_BODY, { headers: { "content-type": "application/json" } });
      if (url.pathname === "/v1/error") return new Response(ERROR_BODY, { status: 503, headers: { "content-type": "application/json" } });
      return new Response(JSON_BODY, { headers: { "content-type": "application/json" } });
    },
  });
  return { server, hits, url: `http://127.0.0.1:${server.port}` };
}

function sseStream(hit: Hit, parts: Array<string | Buffer>): Response {
  return new Response(
    new ReadableStream({
      start(controller) {
        let index = 0;
        const pump = () => {
          try {
            if (index >= parts.length) {
              controller.close();
              return;
            }
            const part = parts[index]!;
            controller.enqueue(new Uint8Array(Buffer.isBuffer(part) ? part : Buffer.from(part)));
            index += 1;
            setTimeout(pump, 5);
          } catch {}
        };
        pump();
      },
      cancel() {
        hit.aborted = true;
      },
    }),
    { headers: { "content-type": "text/event-stream" } },
  );
}

type Proxy = { child: { kill(signal?: string): void; exited: Promise<number> }; base: string; logPath: string };

async function startProxy(work: string, env: Record<string, string>): Promise<Proxy> {
  const logPath = join(work, `capture-${crypto.randomUUID()}.log`);
  const child = Bun.spawn([process.execPath, SCRIPT], {
    env: { ...BASE_ENV, CAPTURE_PORT: "0", CAPTURE_LOG: logPath, ...env },
    stdout: "pipe",
    stderr: "pipe",
  });
  const reader = child.stdout.getReader();
  let buffer = "";
  try {
    const port = await Promise.race([
      (async () => {
        for (;;) {
          const { done, value } = await reader.read();
          if (done) {
            const stderr = await new Response(child.stderr).text();
            throw new Error(`proxy exited before listening: ${stderr}`);
          }
          buffer += decoder.decode(value, { stream: true });
          const match = buffer.match(/listening (\d+)/);
          if (match) return Number(match[1]);
        }
      })(),
      sleep(8000).then(() => {
        throw new Error("proxy did not listen in 8s");
      }),
    ]);
    reader.releaseLock();
    return { child, base: `http://127.0.0.1:${port}`, logPath };
  } catch (error) {
    child.kill();
    throw error;
  }
}

async function stopProxy(proxy: Proxy) {
  try {
    proxy.child.kill("SIGTERM");
  } catch {}
  await Promise.race([proxy.child.exited, sleep(1000)]);
}

function readLog(proxy: Proxy): LogEntry[] {
  return readFileSync(proxy.logPath, "utf8")
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line));
}

function logText(proxy: Proxy): string {
  return readFileSync(proxy.logPath, "utf8");
}

function lastSse(proxy: Proxy): Record<string, unknown> {
  const close = readLog(proxy).filter((item) => item.event === "stream_close").at(-1);
  assert.ok(close?.sse, "stream_close without sse observation");
  return close.sse;
}

/** One forward proxy plus one synthetic upstream, torn down in reverse order. */
async function withForward(
  extra: Record<string, string>,
  run: (ctx: { proxy: Proxy; upstream: ReturnType<typeof startUpstream> }) => Promise<void>,
) {
  const work = mkdtempSync(join(tmpdir(), "capture-proxy-test-"));
  const upstream = startUpstream();
  let proxy: Proxy | undefined;
  try {
    proxy = await startProxy(work, {
      CAPTURE_UPSTREAM: upstream.url,
      CAPTURE_LOOPBACK: "1",
      CAPTURE_HEADER_TIMEOUT_MS: "300",
      CAPTURE_IDLE_TIMEOUT_MS: "300",
      ...extra,
    });
    await run({ proxy, upstream });
  } finally {
    if (proxy) await stopProxy(proxy);
    upstream.server.stop(true);
    rmSync(work, { recursive: true, force: true });
  }
}

async function spawnOnce(env: Record<string, string>): Promise<{ code: number; stderr: string }> {
  const child = Bun.spawn([process.execPath, SCRIPT], {
    env: { ...BASE_ENV, ...env },
    stdout: "pipe",
    stderr: "pipe",
  });
  const code = await child.exited;
  return { code, stderr: await new Response(child.stderr).text() };
}

test("unknown request fields, messages, tools, headers and query names stay out of the log", async () => {
  await withForward({}, async ({ proxy, upstream }) => {
    const sentinel = "SENT_UNKNOWN_z9y8x7";
    const body = JSON.stringify({
      model: "mistral-large-4-0",
      stream: false,
      temperature: 0,
      messages: [{ role: "user", content: `prompt ${sentinel}` }],
      tools: [{ type: "function", function: { name: "bash", description: sentinel } }],
      unknown_field: { nested: sentinel },
    });
    const res = await fetch(`${proxy.base}/v1/json?api_key=${S_QUERY}`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${sentinel}`,
        "x-session-id": `session-${sentinel}`,
        "x-affinity": `affinity-${sentinel}`,
        "x-external-org-id": `org-${sentinel}`,
        "x-client-secret": sentinel,
        "x-request-id": "req-123",
      },
      body,
    });
    assert.equal(res.status, 200);
    assert.equal(sha(new Uint8Array(await res.arrayBuffer())), sha(JSON_BODY), "wire response bytes changed");

    const entry = readLog(proxy).filter((item) => item.event === "request" && item.pathHash === h("/v1/json")).at(-1)!;
    assert.equal(entry.mode, "forward");
    assert.equal(entry.headers!.authorization, `Bearer len=${sentinel.length}`);
    assert.equal(entry.headers!["x-session-id"], h(`session-${sentinel}`));
    assert.equal(entry.headers!["x-affinity"], h(`affinity-${sentinel}`));
    assert.equal(entry.headers!["x-external"], "count=1");
    assert.equal(entry.headers!["x-request-id"], h("req-123"));
    assert.deepEqual(entry.queryKeyHashes, [h("api_key")]);
    assert.equal(entry.request!.modelHash, h("mistral-large-4-0"));
    assert.equal(entry.request!.temperature, 0);
    assert.equal(entry.request!.stream, false);
    assert.deepEqual(entry.request!.messages, ["user"]);
    assert.deepEqual(entry.request!.tools, [h("bash")]);
    assert.deepEqual(entry.request!.unknownKeys, [h("unknown_field")]);
    assert.equal(entry.request!.bytes, Buffer.byteLength(body));
    assert.match(String(entry.request!.sha256), /^[0-9a-f]{64}$/);

    const text = logText(proxy);
    assert.ok(!text.includes(sentinel), "request sentinel leaked");
    assert.ok(!text.includes(S_QUERY), "query value leaked");
    assert.ok(!text.includes(S_JSON), "response string value leaked");
    assert.equal(upstream.hits.filter((hit) => hit.path === "/v1/json").length, 1);
    assert.equal(upstream.hits.filter((hit) => hit.path === "/v1/json").at(-1)!.body, body, "request body not byte-exact");
  });
});

test("SSE is byte-exact while only counters are logged", async () => {
  await withForward({}, async ({ proxy }) => {
    const res = await fetch(`${proxy.base}/v1/chat`, { method: "POST", headers: { "content-type": "application/json" }, body: "{}" });
    assert.equal(res.status, 200);
    assert.equal(res.headers.get("x-request-id"), "sse-trace");
    assert.equal(res.headers.get("x-ratelimit-remaining"), "7");
    assert.equal(res.headers.get("cache-control"), "no-store");
    assert.equal(res.headers.get("content-length"), null);
    assert.equal(await res.text(), SSE_HEAD + SSE_TAIL, "SSE bytes changed");
    await sleep(50);
    const close = lastSse(proxy);
    assert.equal(close.doneObserved, true);
    assert.equal(close.usageObserved, false);
    assert.equal(close.unparsed, false);
    assert.ok(!logText(proxy).includes(S_SSE), "SSE content leaked");
  });
});

test("an error body keeps status and bytes while its text never reaches the log", async () => {
  await withForward({}, async ({ proxy }) => {
    const res = await fetch(`${proxy.base}/v1/error`, { method: "POST", body: "{}" });
    assert.equal(res.status, 503);
    assert.equal(await res.text(), ERROR_BODY);
    const entry = readLog(proxy).filter((item) => item.event === "response" && item.status === 503).at(-1)!;
    assert.equal(entry.sha256, sha(ERROR_BODY));
    const shape = entry.json![h("error")] as Record<string, unknown>;
    assert.equal(shape[h("code")], "<string len=11>");
    assert.ok(!logText(proxy).includes(S_ERROR), "error text leaked");
  });
});

test("HEAD and null-body statuses pass through without becoming a server error", async () => {
  await withForward({}, async ({ proxy }) => {
    const cases = [
      { method: "HEAD", path: "/v1/head", status: 200, requestId: "head-trace", remaining: "3" },
      { method: "GET", path: "/v1/no-content", status: 204, requestId: "no-content-trace", remaining: "4" },
      { method: "GET", path: "/v1/reset-content", status: 205, requestId: "reset-trace", remaining: null },
      { method: "GET", path: "/v1/not-modified", status: 304, requestId: "not-modified-trace", remaining: null },
    ];
    for (const item of cases) {
      const res = await fetch(`${proxy.base}${item.path}`, { method: item.method });
      assert.equal(res.status, item.status, `${item.path} status changed`);
      assert.equal((await res.arrayBuffer()).byteLength, 0, `${item.path} carried a body`);
      assert.equal(res.headers.get("x-request-id"), item.requestId, `${item.path} lost metadata headers`);
      if (item.remaining !== null) assert.equal(res.headers.get("x-ratelimit-remaining"), item.remaining);
    }
    assert.ok(!readLog(proxy).some((item) => item.event === "server_error"), "bodyless response became a server error");
  });
});

test("an oversized request is rejected with a marker and never forwarded", async () => {
  await withForward({}, async ({ proxy, upstream }) => {
    const before = upstream.hits.length;
    const res = await fetch(`${proxy.base}/v1/json`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: "x".repeat(4 * 1024 * 1024 + 10),
    });
    assert.equal(res.status, 413);
    assert.equal(await res.text(), JSON.stringify({ error: "capture_request_too_large" }));
    assert.equal(upstream.hits.length, before, "oversized request reached upstream");
    const entry = readLog(proxy).filter((item) => item.event === "request_too_large").at(-1)!;
    assert.ok(entry.atLeastBytes! > entry.capBytes!);
  });
});

test("a chunked request is forwarded byte-exact and its hash matches", async () => {
  await withForward({}, async ({ proxy, upstream }) => {
    const part1 = '{"model":"mistral-large-4-0","messages":[{"role":"user",';
    const part2 = '"content":"chunked"}],"stream":false}';
    const stream = new ReadableStream({
      start(controller) {
        controller.enqueue(enc.encode(part1));
        controller.enqueue(enc.encode(part2));
        controller.close();
      },
    });
    const res = await fetch(`${proxy.base}/v1/json`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: stream,
    });
    assert.equal(res.status, 200);
    await res.arrayBuffer();
    const entry = readLog(proxy).filter((item) => item.event === "request" && item.pathHash === h("/v1/json")).at(-1)!;
    assert.equal(entry.request!.sha256, sha(part1 + part2));
    assert.equal(upstream.hits.filter((hit) => hit.path === "/v1/json").at(-1)!.body, part1 + part2, "chunked body not byte-exact");
  });
});

test("a 3 MiB response passes through and the log keeps only bytes and hash", async () => {
  await withForward({}, async ({ proxy }) => {
    const res = await fetch(`${proxy.base}/v1/large`);
    const bytes = new Uint8Array(await res.arrayBuffer());
    assert.equal(bytes.byteLength, LARGE_BODY.byteLength);
    assert.equal(sha(bytes), sha(LARGE_BODY), "large response corrupted");
    const entry = readLog(proxy).filter((item) => item.event === "response" && item.contentType === "application/octet-stream").at(-1)!;
    assert.equal(entry.bytes, LARGE_BODY.byteLength);
    assert.equal(entry.sha256, sha(LARGE_BODY));
    assert.ok(!logText(proxy).includes(S_LARGE), "large body text leaked");
  });
});

test("a redirect is blocked and its Location is neither logged nor followed", async () => {
  await withForward({}, async ({ proxy, upstream }) => {
    const res = await fetch(`${proxy.base}/v1/redirect`);
    assert.equal(res.status, 502);
    assert.equal(await res.text(), JSON.stringify({ error: "capture_upstream_redirect_blocked" }));
    assert.equal(upstream.hits.filter((hit) => hit.path === "/steal").length, 0, "redirect followed");
    const entry = readLog(proxy).filter((item) => item.event === "redirect_blocked").at(-1)!;
    assert.equal(entry.status, 302);
    assert.ok(!logText(proxy).includes(S_LOCATION), "Location value leaked");
  });
});

test("a client disconnect cancels the upstream stream", async () => {
  await withForward({}, async ({ proxy, upstream }) => {
    const before = upstream.hits.filter((hit) => hit.path === "/v1/chat").length;
    const controller = new AbortController();
    const res = await fetch(`${proxy.base}/v1/chat`, { signal: controller.signal });
    const reader = res.body!.getReader();
    await reader.read();
    controller.abort();
    await sleep(500);
    const hit = upstream.hits.filter((item) => item.path === "/v1/chat")[before]!;
    assert.equal(hit.aborted, true, "upstream not aborted on client disconnect");
    assert.ok(readLog(proxy).some((item) => item.event === "stream_close" && item.reason === "client_cancel"));
  });
});

test("an idle stream fails at the deadline and aborts upstream", async () => {
  await withForward({}, async ({ proxy, upstream }) => {
    const before = upstream.hits.filter((hit) => hit.path === "/v1/idle").length;
    const res = await fetch(`${proxy.base}/v1/idle`);
    const reader = res.body!.getReader();
    await reader.read();
    const failure = await Promise.race([
      reader.read().then(
        () => "resolved",
        (error) => `error:${error instanceof Error ? error.name : "?"}`,
      ),
      sleep(2500).then(() => "timeout"),
    ]);
    assert.match(failure, /^error:/, "idle stream did not fail");
    const hit = upstream.hits.filter((item) => item.path === "/v1/idle")[before]!;
    assert.equal(hit.aborted, true, "idle upstream not aborted");
    await sleep(200);
    assert.ok(readLog(proxy).some((item) => item.event === "stream_idle"));
    assert.ok(readLog(proxy).some((item) => item.event === "stream_close" && item.reason === "idle"));
  });
});

test("a header stall becomes a bounded 504 and aborts upstream", async () => {
  await withForward({}, async ({ proxy, upstream }) => {
    const before = upstream.hits.filter((hit) => hit.path === "/v1/stall").length;
    const started = Date.now();
    const res = await fetch(`${proxy.base}/v1/stall`);
    assert.equal(res.status, 504);
    assert.ok(Date.now() - started < 2000, "header timeout not bounded");
    assert.equal(upstream.hits.filter((item) => item.path === "/v1/stall").length, before + 1);
    await sleep(200);
    assert.equal(upstream.hits.filter((item) => item.path === "/v1/stall").at(-1)!.aborted, true);
    assert.ok(readLog(proxy).some((item) => item.event === "upstream_error" && item.reason === "header_timeout"));
  });
});

test("OAuth, token, revoke and sign-in paths are refused before the body is read", async () => {
  await withForward({}, async ({ proxy, upstream }) => {
    const sentinel = "SENT_OAUTH_q1w2e3";
    const before = upstream.hits.length;
    for (const path of ["/oauth2/token", "/v1/token", "/oauth2/revoke", "/sign-in"]) {
      const res = await fetch(`${proxy.base}${path}`, {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${sentinel}` },
        body: JSON.stringify({ grant_type: "refresh_token", token: sentinel }),
      });
      assert.equal(res.status, 403, `${path} not prohibited`);
      assert.equal(await res.text(), JSON.stringify({ error: "capture_endpoint_prohibited" }));
    }
    assert.equal(upstream.hits.length, before, "prohibited endpoint reached upstream");
    const entries = readLog(proxy);
    assert.equal(entries.filter((item) => item.event === "prohibited").length, 4);
    assert.ok(!logText(proxy).includes(sentinel), "prohibited body leaked");
    assert.ok(!entries.some((item) => item.event === "request" && item.pathHash === h("/v1/token")));
  });
});

test("every forward log line carries the forward label", async () => {
  await withForward({}, async ({ proxy }) => {
    const res = await fetch(`${proxy.base}/v1/json`);
    await res.arrayBuffer();
    assert.ok(readLog(proxy).every((item) => item.mode === "forward"));
  });
});

test("the privacy matrix keeps one sentinel out of every string and key sink", async () => {
  await withForward({}, async ({ proxy }) => {
    const sentinel = "SENT_MATRIX_a1b2c3";
    const body = JSON.stringify({
      model: `model-${sentinel}`,
      stream: false,
      temperature: 0.2,
      tool_choice: `choice-${sentinel}`,
      reasoning_effort: `effort-${sentinel}`,
      messages: [{ role: `role-${sentinel}`, content: sentinel }],
      tools: [{ type: "function", function: { name: `tool-${sentinel}`, description: sentinel } }],
      [`key-${sentinel}`]: { [`nested-${sentinel}`]: sentinel },
    });
    const res = await fetch(`${proxy.base}/v1/${sentinel}?name-${sentinel}=value-${sentinel}`, {
      method: "POST",
      headers: {
        "content-type": `application/${sentinel}`,
        accept: `text/${sentinel}`,
        "user-agent": `ua-${sentinel}`,
        "x-request-id": `rid-${sentinel}`,
        authorization: `Bearer ${sentinel}`,
        "x-session-id": `s-${sentinel}`,
        "x-affinity": `a-${sentinel}`,
        [`x-external-${sentinel}`]: sentinel,
        [`x-unknown-${sentinel}`]: sentinel,
      },
      body,
    });
    assert.equal(res.status, 200);
    assert.equal(sha(new Uint8Array(await res.arrayBuffer())), sha(JSON_BODY), "matrix response bytes changed");

    const entry = readLog(proxy).filter((item) => item.event === "request" && item.pathHash === h(`/v1/${sentinel}`)).at(-1)!;
    assert.equal(entry.method, "POST");
    assert.equal(entry.headers!["content-type"], "other");
    assert.equal(entry.headers!.accept, "other");
    assert.equal(entry.headers!["user-agent"], h(`ua-${sentinel}`));
    assert.equal(entry.headers!["x-request-id"], h(`rid-${sentinel}`));
    assert.equal(entry.headers!.authorization, `Bearer len=${sentinel.length}`);
    assert.equal(entry.headers!["x-session-id"], h(`s-${sentinel}`));
    assert.equal(entry.headers!["x-affinity"], h(`a-${sentinel}`));
    assert.equal(entry.headers!["x-external"], "count=1");
    assert.equal(entry.request!.modelHash, h(`model-${sentinel}`));
    assert.equal(entry.request!.tool_choice, "other");
    assert.equal(entry.request!.reasoning_effort, "other");
    assert.deepEqual(entry.request!.messages, ["other"]);
    assert.deepEqual(entry.request!.tools, [h(`tool-${sentinel}`)]);
    assert.deepEqual(entry.request!.unknownKeys, [h(`key-${sentinel}`)]);

    const shaped = await fetch(`${proxy.base}/v1/shape`);
    assert.equal(sha(new Uint8Array(await shaped.arrayBuffer())), sha(SHAPE_BODY), "shape response bytes changed");
    const shapeEntry = readLog(proxy).filter((item) => item.event === "response" && item.sha256 === sha(SHAPE_BODY)).at(-1)!;
    const top = shapeEntry.json!;
    assert.equal(top.keyCount, 3);
    assert.equal(top[h(`k-${S_SHAPE}`)], `<string len=${S_SHAPE.length}>`);
    const nested = top[h("nested")] as Record<string, unknown>;
    assert.equal(nested.keyCount, 1);
    const sample = nested[h(`nk-${S_SHAPE}`)] as { count: number; sample: unknown[] };
    assert.equal(sample.count, 3);
    assert.equal(sample.sample[0], `<string len=${S_SHAPE.length}>`);
    assert.equal(sample.sample[1], "<number>");
    assert.equal(sample.sample[2], "<boolean>");

    const text = logText(proxy);
    assert.ok(!text.includes(sentinel), "matrix sentinel leaked");
    assert.ok(!text.includes(S_SHAPE), "shape sentinel leaked");
  });
});

test("SSE usage survives CRLF, comments, UTF-8 cuts and a fragmented frame", async () => {
  await withForward({}, async ({ proxy }) => {
    const res = await fetch(`${proxy.base}/v1/sse-usage`, { method: "POST", body: "{}" });
    assert.equal(res.status, 200);
    assert.equal(await res.text(), SSE_USAGE_TEXT, "chunked SSE usage bytes changed");
    await sleep(50);
    assert.deepEqual(lastSse(proxy), {
      usageObserved: true,
      usage: { prompt_tokens: 11, completion_tokens: 7, total_tokens: 18 },
      doneObserved: true,
      unparsed: false,
      oversized: false,
      partial: false,
    });
    assert.ok(!logText(proxy).includes(S_SSE_USAGE), "SSE frame text leaked");
  });
});

test("absent SSE usage is reported as absence, never as zero counters", async () => {
  await withForward({}, async ({ proxy }) => {
    const res = await fetch(`${proxy.base}/v1/sse-nousage`);
    assert.equal(await res.text(), SSE_NO_USAGE_TEXT, "SSE bytes changed");
    await sleep(50);
    assert.deepEqual(lastSse(proxy), {
      usageObserved: false,
      usage: {},
      doneObserved: true,
      unparsed: false,
      oversized: false,
      partial: false,
    });
  });
});

test("an oversized SSE frame marks the observer while the wire stays exact", async () => {
  await withForward({}, async ({ proxy }) => {
    const res = await fetch(`${proxy.base}/v1/sse-big`);
    assert.equal(await res.text(), SSE_BIG_TEXT, "large SSE frame bytes changed");
    await sleep(50);
    const close = lastSse(proxy);
    assert.equal(close.oversized, true);
    assert.equal(close.usageObserved, false);
    assert.ok(!logText(proxy).includes(S_SSE_BIG), "large SSE frame text leaked");
    const entry = readLog(proxy).filter((item) => item.event === "stream_close").at(-1)!;
    assert.equal(entry.bytes, Buffer.byteLength(SSE_BIG_TEXT));
  });
});

test("a stream that closes inside a frame reports partial", async () => {
  await withForward({}, async ({ proxy }) => {
    const res = await fetch(`${proxy.base}/v1/sse-partial`);
    assert.equal(await res.text(), SSE_PARTIAL_TEXT, "partial SSE bytes changed");
    await sleep(50);
    const close = lastSse(proxy);
    assert.equal(close.partial, true);
    assert.equal(close.usageObserved, false);
    assert.equal(close.doneObserved, false);
  });
});

test("many data lines without a blank boundary cap pending frame data", async () => {
  await withForward({}, async ({ proxy }) => {
    const res = await fetch(`${proxy.base}/v1/sse-many`);
    assert.equal(await res.text(), SSE_MANY_TEXT, "many-line SSE bytes changed");
    await sleep(50);
    const close = lastSse(proxy);
    assert.equal(close.oversized, true, "unbounded pending frame data");
    assert.equal(close.usageObserved, false);
    assert.ok(!logText(proxy).includes("c".repeat(32)), "frame text leaked");
  });
});

test("one huge line is capped before JSON.parse", async () => {
  await withForward({}, async ({ proxy }) => {
    const res = await fetch(`${proxy.base}/v1/sse-huge-line`);
    assert.equal(await res.text(), SSE_HUGE_LINE_TEXT, "huge-line SSE bytes changed");
    await sleep(50);
    const close = lastSse(proxy);
    assert.equal(close.oversized, true, "oversize bypassed before parse");
    assert.equal(close.unparsed, false, "huge frame was parsed");
    assert.ok(!logText(proxy).includes("c".repeat(32)), "huge frame text leaked");
  });
});

test("a complete data line without a blank boundary is partial, not complete", async () => {
  await withForward({}, async ({ proxy }) => {
    const res = await fetch(`${proxy.base}/v1/sse-no-blank`);
    assert.equal(await res.text(), SSE_NO_BLANK_TEXT, "no-blank SSE bytes changed");
    await sleep(50);
    const close = lastSse(proxy);
    assert.equal(close.partial, true, "pending frame data not reported partial");
    assert.equal(close.usageObserved, false);
  });
});

test("a stalled JSON response body becomes a bounded 504 and aborts upstream", async () => {
  await withForward({}, async ({ proxy, upstream }) => {
    const started = Date.now();
    const res = await fetch(`${proxy.base}/v1/json-stall`);
    assert.equal(res.status, 504, "stalled JSON body not bounded");
    assert.equal(await res.text(), JSON.stringify({ error: "capture_upstream_body_timeout" }));
    assert.ok(Date.now() - started < 2000, "body deadline not prompt");
    await sleep(200);
    assert.equal(upstream.hits.filter((item) => item.path === "/v1/json-stall").at(-1)!.aborted, true);
    assert.ok(readLog(proxy).some((item) => item.event === "upstream_error" && item.reason === "body_timeout"));
    const alive = await fetch(`${proxy.base}/v1/json`);
    assert.equal(alive.status, 200);
    await alive.arrayBuffer();
  });
});

test("a stalled upload is marked 408 and nothing is forwarded", async () => {
  await withForward({}, async ({ proxy, upstream }) => {
    const socket = createConnection({ host: "127.0.0.1", port: Number(new URL(proxy.base).port) });
    const connected = Promise.withResolvers<void>();
    socket.once("connect", () => connected.resolve());
    socket.once("error", connected.reject);
    await connected.promise;
    socket.write('POST /v1/stall-upload HTTP/1.1\r\nHost: 127.0.0.1\r\nContent-Type: application/json\r\nContent-Length: 100000\r\n\r\n{"partial":"');
    await sleep(700);
    socket.destroy();
    const entry = readLog(proxy).filter((item) => item.event === "request_timeout").at(-1);
    assert.ok(entry, "request body deadline not logged");
    assert.equal(entry.afterMs, 300);
    assert.equal(upstream.hits.filter((hit) => hit.path === "/v1/stall-upload").length, 0, "partial upload forwarded");
    const alive = await fetch(`${proxy.base}/v1/json`);
    assert.equal(alive.status, 200);
    await alive.arrayBuffer();
  });
});

test("metadata emits fixed booleans and hashes only", async () => {
  await withForward({}, async ({ proxy }) => {
    const sentinel = "SENT_META_q1w2e3";
    const session = `sess-${sentinel}`;
    const message = `msg-${sentinel}`;
    const body = JSON.stringify({
      model: "mistral-large-4-0",
      reasoning_effort: "max",
      messages: [{ role: "user", content: sentinel }],
      metadata: {
        call_source: "vibe_code",
        client_name: "vibe_client",
        session_id: session,
        message_id: message,
        [`k-${sentinel}`]: sentinel,
      },
      [`meta-${sentinel}`]: sentinel,
    });
    const res = await fetch(`${proxy.base}/v1/meta`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-affinity": session },
      body,
    });
    assert.equal(res.status, 200);
    await res.arrayBuffer();
    const entry = readLog(proxy).filter((item) => item.event === "request" && item.pathHash === h("/v1/meta")).at(-1)!;
    assert.equal(entry.request!.reasoning_effort, "max");
    assert.deepEqual(entry.request!.metadata, {
      callSourceIsVibe: true,
      clientNameIsVibeClient: true,
      sessionIdHash: h(session),
      messageIdHash: h(message),
      affinityMatchesSessionId: true,
    });

    await fetch(`${proxy.base}/v1/meta`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-affinity": "other-affinity" },
      body,
    }).then((response) => response.arrayBuffer());
    const second = readLog(proxy).filter((item) => item.event === "request" && item.pathHash === h("/v1/meta")).at(-1)!;
    assert.equal((second.request!.metadata as Record<string, unknown>).affinityMatchesSessionId, false);

    await fetch(`${proxy.base}/v1/meta`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ metadata: { call_source: "vibe", client_name: "other", session_id: session } }),
    }).then((response) => response.arrayBuffer());
    const third = readLog(proxy).filter((item) => item.event === "request" && item.pathHash === h("/v1/meta")).at(-1)!;
    const metadata = third.request!.metadata as Record<string, unknown>;
    assert.equal(metadata.callSourceIsVibe, false);
    assert.equal(metadata.clientNameIsVibeClient, false);
    assert.equal(metadata.sessionIdHash, h(session));
    assert.ok(!("messageIdHash" in metadata));

    const text = logText(proxy);
    assert.ok(!text.includes(sentinel), "metadata sentinel leaked");
    assert.ok(!text.includes("call_source") && !text.includes("session_id") && !text.includes("message_id"), "metadata field name leaked");
  });
});

test("a log cap stops growth with exactly one marker line", async () => {
  await withForward({ CAPTURE_LOG_CAP: "700" }, async ({ proxy }) => {
    for (let index = 0; index < 6; index += 1) {
      const res = await fetch(`${proxy.base}/v1/json`, { headers: { "x-request-id": `cap-${index}` } });
      await res.arrayBuffer();
    }
    const entries = readLog(proxy);
    assert.equal(entries.at(-1)!.event, "log_cap_reached");
    assert.equal(entries.filter((item) => item.event === "log_cap_reached").length, 1);
    assert.ok(statSync(proxy.logPath).size <= 700 + 200, "log grew past cap");
  });
});

test("a cleartext non-loopback upstream is refused before any log exists", async () => {
  const work = mkdtempSync(join(tmpdir(), "capture-proxy-test-"));
  try {
    const logPath = join(work, "never.log");
    const { code, stderr } = await spawnOnce({ CAPTURE_UPSTREAM: "http://api.mistral.ai", CAPTURE_LOG: logPath });
    assert.notEqual(code, 0);
    assert.match(stderr, /refusing upstream/);
    assert.ok(!existsSync(logPath), "log created for refused upstream");
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
});

test("an existing operator log is refused and left byte-identical", async () => {
  const work = mkdtempSync(join(tmpdir(), "capture-proxy-test-"));
  try {
    const existing = join(work, "operator.log");
    writeFileSync(existing, "operator content\n");
    const { code, stderr } = await spawnOnce({
      CAPTURE_UPSTREAM: "http://127.0.0.1:9",
      CAPTURE_LOOPBACK: "1",
      CAPTURE_LOG: existing,
    });
    assert.notEqual(code, 0, "proxy started on an existing log");
    assert.match(stderr, /refusing to overwrite/, "refusal not reported");
    assert.equal(readFileSync(existing, "utf8"), "operator content\n", "existing log was modified");
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
});

test("upstream credentials, path, query, fragment, port, host and missing loopback flag are refused", async () => {
  const cases: Array<[string, Record<string, string>]> = [
    ["credentials", { CAPTURE_UPSTREAM: "https://user:pw@api.mistral.ai" }],
    ["path", { CAPTURE_UPSTREAM: "https://api.mistral.ai/v1" }],
    ["query", { CAPTURE_UPSTREAM: "https://api.mistral.ai?x=1" }],
    ["fragment", { CAPTURE_UPSTREAM: "https://api.mistral.ai#frag" }],
    ["port", { CAPTURE_UPSTREAM: "https://api.mistral.ai:8443" }],
    ["host", { CAPTURE_UPSTREAM: "https://example.com" }],
    ["loopback flag", { CAPTURE_UPSTREAM: "http://127.0.0.1:9" }],
  ];
  const work = mkdtempSync(join(tmpdir(), "capture-proxy-test-"));
  try {
    for (const [name, env] of cases) {
      const logPath = join(work, `refused-${name.replace(/\s+/g, "-")}.log`);
      const { code, stderr } = await spawnOnce({ CAPTURE_LOG: logPath, ...env });
      assert.notEqual(code, 0, `upstream accepted for case ${name}`);
      assert.match(stderr, /refusing upstream/, `no refusal message for case ${name}`);
      assert.ok(!existsSync(logPath), `log created for case ${name}`);
    }
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
});

test("mock mode answers locally and labels every line", async () => {
  const work = mkdtempSync(join(tmpdir(), "capture-proxy-test-"));
  const proxy = await startProxy(work, { CAPTURE_LOG_CAP: "2000000" });
  try {
    const catalog = await fetch(`${proxy.base}/v1/models`);
    assert.equal(catalog.status, 200);
    const list = (await catalog.json()) as { data: Array<{ id: string }> };
    assert.equal(list.data[0]!.id, "mistral-large-4-0");

    const res = await fetch(`${proxy.base}/v1/chat/completions`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        model: "mistral-large-4-0",
        messages: [{ role: "user", content: "hi" }],
        tools: [{ type: "function", function: { name: "bash" } }],
      }),
    });
    assert.ok((await res.text()).includes("call-capture-1"), "mock tool call missing");
    const entries = readLog(proxy);
    assert.ok(entries.every((item) => item.mode === "mock"));
    assert.ok(entries.some((item) => item.event === "start" && item.upstreamHost === null));
  } finally {
    await stopProxy(proxy);
    rmSync(work, { recursive: true, force: true });
  }
});

test("invalid numeric configuration is refused before any log is created", async () => {
  const cases: Array<[string, Record<string, string>]> = [
    ["port text", { CAPTURE_PORT: "abc" }],
    ["port too large", { CAPTURE_PORT: "70000" }],
    ["port negative", { CAPTURE_PORT: "-1" }],
    ["port fraction", { CAPTURE_PORT: "1.5" }],
    ["log cap text", { CAPTURE_LOG_CAP: "abc" }],
    ["log cap zero", { CAPTURE_LOG_CAP: "0" }],
    ["header timeout NaN", { CAPTURE_HEADER_TIMEOUT_MS: "NaN" }],
    ["idle timeout zero", { CAPTURE_IDLE_TIMEOUT_MS: "0" }],
    ["idle timeout Infinity", { CAPTURE_IDLE_TIMEOUT_MS: "Infinity" }],
  ];
  const work = mkdtempSync(join(tmpdir(), "capture-proxy-test-"));
  try {
    for (const [name, env] of cases) {
      const logPath = join(work, `invalid-${name.replace(/\s+/g, "-")}.log`);
      const { code, stderr } = await spawnOnce({ CAPTURE_LOG: logPath, ...env });
      assert.notEqual(code, 0, `invalid config accepted: ${name}`);
      assert.match(stderr, /must be an integer/, `no config message for ${name}`);
      assert.ok(!existsSync(logPath), `log created for invalid config ${name}`);
    }
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
});

test("a client already disconnected before forwarding opens no upstream request", async () => {
  const upstream = startUpstream();
  try {
    const entries: Array<Record<string, unknown>> = [];
    const controller = new AbortController();
    const req = new Request("http://127.0.0.1/v1/pre-abort", { method: "POST", body: "{}", signal: controller.signal });
    controller.abort();
    const res = await forward(req, new URL("http://127.0.0.1/v1/pre-abort"), enc.encode("{}"), {
      upstream: new URL(upstream.url),
      log: (entry) => entries.push(entry),
      requestCap: 4 * 1024 * 1024,
      responseCap: 16 * 1024 * 1024,
      headerTimeoutMs: 1000,
      idleTimeoutMs: 1000,
    });
    assert.equal(res.status, 499, "pre-aborted client not refused");
    assert.equal(await res.text(), JSON.stringify({ error: "capture_client_aborted" }));
    await sleep(50);
    assert.equal(upstream.hits.filter((hit) => hit.path === "/v1/pre-abort").length, 0, "pre-aborted client reached upstream");
    assert.ok(entries.some((item) => item.event === "client_abort" && item.phase === "headers"), "no client_abort marker");
  } finally {
    upstream.server.stop(true);
  }
});

test("an unknown numeric response id is stored as a type, not a value", async () => {
  await withForward({}, async ({ proxy }) => {
    const res = await fetch(`${proxy.base}/v1/numeric`);
    await res.arrayBuffer();
    const entry = readLog(proxy).filter((item) => item.event === "response" && item.sha256 === sha(NUMERIC_BODY)).at(-1)!;
    const top = entry.json!;
    assert.equal(top[h("id")], "<number>");
    assert.equal(top[h("personal")], "<number>");
    assert.equal(top[h("ok")], "<boolean>");
    const usage = top[h("usage")] as Record<string, unknown>;
    assert.equal(usage[h("prompt_tokens")], 3);
    assert.equal(usage[h("completion_tokens")], 2);
    assert.equal(usage[h("total_tokens")], 5);
    assert.equal(usage[h("request_id")], "<number>");
    const sample = top[h("list")] as { sample: unknown[] };
    assert.deepEqual(sample.sample, ["<number>", "<boolean>"]);
    const text = logText(proxy);
    assert.ok(!text.includes("9427512345678"), "numeric response id leaked");
    assert.ok(!text.includes("8675309"), "unknown numeric value leaked");
    assert.ok(!text.includes("555555"), "unknown usage value leaked");
  });
});

test("unknown boolean response values are stored as a type", async () => {
  await withForward({}, async ({ proxy }) => {
    const res = await fetch(`${proxy.base}/v1/boolean`);
    await res.arrayBuffer();
    const entry = readLog(proxy).filter((item) => item.event === "response" && item.sha256 === sha(BOOLEAN_BODY)).at(-1)!;
    const top = entry.json!;
    assert.equal(top[h("active")], "<boolean>");
    assert.equal(top[h("id")], "<number>");
    assert.equal((top[h("nested")] as Record<string, unknown>)[h("flag")], "<boolean>");
    assert.ok(!logText(proxy).includes("123456789"), "numeric id leaked");
  });
});
