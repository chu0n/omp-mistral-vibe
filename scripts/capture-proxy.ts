/**
 * A capture proxy for the Vibe wire protocol — the evidence tool this repo's
 * docs were built with. Two modes:
 *
 * Mock (default): answers everything itself. Point `vibe` or OMP at it and
 * watch the exact requests they send, with not one byte reaching Mistral. The
 * first chat response carries a bash tool call, so one prompt captures both a
 * `main_call` and a `secondary_call` request.
 *
 * Forward (CAPTURE_UPSTREAM=https://api.mistral.ai): a true reverse proxy. It
 * relays every request upstream and streams the answer back unchanged, while
 * logging what went over the wire. Use it to see a real seat-billed turn: set
 * the plugin's MISTRAL_VIBE_BASE=http://127.0.0.1:8899/v1 and run a turn.
 *
 * No secrets are ever logged: `Authorization` is recorded as its length only,
 * any key, token, cookie, or secret header is `<redacted>`, and `x-external-*`
 * headers (organization, workspace, user) are written as `<redacted>`.
 *
 * Usage:
 *   bun scripts/capture-proxy.ts                       # mock on 127.0.0.1:8899
 *   CAPTURE_UPSTREAM=https://api.mistral.ai bun scripts/capture-proxy.ts
 *   CAPTURE_PORT=9111 CAPTURE_LOG=out.log bun scripts/capture-proxy.ts
 *
 * Then, with a backup of ~/.vibe/config.toml made first, append
 *
 *   [[providers]]
 *   name = "mistral"
 *   api_base = "http://127.0.0.1:8899/v1"
 *   preserve_api_base = true
 *   backend = "mistral"
 *
 * and run `MISTRAL_API_KEY=dummy vibe -p 'reply ok'`. Restore config.toml
 * after. For OMP, set MISTRAL_VIBE_BASE instead and restart it.
 */

import { appendFileSync, writeFileSync } from "node:fs";

const PORT = Number(process.env.CAPTURE_PORT ?? 8899);
const LOG = process.env.CAPTURE_LOG ?? "./capture.log";
const UPSTREAM = process.env.CAPTURE_UPSTREAM?.replace(/\/+$/, "") ?? "";
const SENSITIVE_HEADER =
  /(?:^|[-_])(?:authorization|cookie|set-cookie|api[-_]?key|access[-_]?token|refresh[-_]?token|id[-_]?token|auth[-_]?token|session[-_]?token|secret|token|key)$/;
writeFileSync(LOG, "");

function log(entry: Record<string, unknown>) {
  appendFileSync(LOG, JSON.stringify(entry) + "\n");
}

const CATALOG = {
  object: "list",
  data: [
    {
      id: "mistral-large-4-0",
      object: "model",
      created: 1,
      owned_by: "mistralai",
      max_context_length: 1_048_576,
      type: "chat",
      capabilities: { completion_chat: true, function_calling: true, vision: true },
      default_model_temperature: 0.7,
    },
    {
      id: "zai-glm-5-3",
      object: "model",
      created: 1,
      owned_by: "zai",
      max_context_length: 1_048_576,
      type: "chat",
      capabilities: { completion_chat: true, function_calling: true },
      default_model_temperature: 0.7,
    },
  ],
};

/** Replace prompt-bearing text with its shape; lengths keep the evidence useful. */
function contentShape(value: unknown): unknown {
  if (typeof value === "string") return `<string len=${value.length}>`;
  if (Array.isArray(value)) return value.map(contentShape);
  if (value && typeof value === "object") {
    return Object.fromEntries(
      Object.entries(value).map(([key, item]) => [key, contentShape(item)]),
    );
  }
  return value;
}

function bodySummary(body: Record<string, unknown>): Record<string, unknown> {
  const summary: Record<string, unknown> = { ...body };
  const messages = Array.isArray(body.messages) ? body.messages : [];
  summary.messages = Object.fromEntries(
    messages.map((message, index) => {
      const role = message && typeof message === "object" ? (message as { role?: string }).role : undefined;
      return [index, role ?? "?"];
    }),
  );
  for (const key of ["input", "prompt", "system", "instructions", "raw"]) {
    if (key in body) summary[key] = contentShape(body[key]);
  }
  if (Array.isArray(body.tools)) summary.tools = `${body.tools.length} tools`;
  return summary;
}

function chunk(model: string, delta: object, finish: string | null, usage?: object): string {
  return `data: ${JSON.stringify({
    id: "capture",
    object: "chat.completion.chunk",
    created: 0,
    model,
    choices: [{ index: 0, delta, finish_reason: finish }],
    ...(usage ? { usage } : {}),
  })}\n\n`;
}

/** SSE that either calls the bash tool (main) or answers plainly (secondary). */
function completion(model: string, withToolCall: boolean): Response {
  const usage = { prompt_tokens: 3, completion_tokens: 2, total_tokens: 5 };
  const head = chunk(model, { role: "assistant", content: "" }, null);
  const body = withToolCall
    ? chunk(model, { tool_calls: [{ index: 0, id: "call-capture-1", type: "function", function: { name: "bash", arguments: JSON.stringify({ command: "echo captured" }) } }] }, null)
    : chunk(model, { content: "captured-ok" }, null);
  const tail = chunk(model, {}, withToolCall ? "tool_calls" : "stop", usage) + "data: [DONE]\n\n";
  return new Response(head + body + tail, { headers: { "content-type": "text/event-stream" } });
}

/** Logs how long the stream stays silent, without changing a byte of it. */
function timedStream(source: ReadableStream<Uint8Array> | null): ReadableStream<Uint8Array> | null {
  if (!source || !process.env.CAPTURE_TIMING) return source;
  const started = Date.now();
  let last = started;
  const decoder = new TextDecoder();
  return source.pipeThrough(
    new TransformStream<Uint8Array, Uint8Array>({
      transform(chunk, controller) {
        const now = Date.now();
        // One row per upstream write: gap from the previous write tells a slow
        // model apart from a stalled connection.
        const entry: Record<string, unknown> = {
          at: now - started,
          gap: now - last,
          bytes: chunk.byteLength,
        };
        // CAPTURE_SSE=1 keeps the answer text too; local logs only, never committed.
        if (process.env.CAPTURE_SSE) entry.text = decoder.decode(chunk).slice(0, 400);
        log({ stream: entry });
        last = now;
        controller.enqueue(chunk);
      },
    }),
  );
}

async function forward(req: Request, url: URL, body: string): Promise<Response> {
  const headers = new Headers(req.headers);
  headers.delete("host");
  headers.delete("content-length");
  const upstream = await fetch(`${UPSTREAM}${url.pathname}${url.search}`, {
    method: req.method,
    headers,
    body: req.method === "GET" || req.method === "HEAD" ? undefined : body,
  });
  const type = upstream.headers.get("content-type") ?? "";
  if (!type.includes("text/event-stream")) {
    // Small JSON answers (model list, budget) are evidence; keep them whole.
    // fetch has already decoded the body, so the original encoding and length
    // headers would make a client decode it a second time.
    const bytes = new Uint8Array(await upstream.arrayBuffer());
    const text = new TextDecoder().decode(bytes);
    log({ upstream: UPSTREAM, status: upstream.status, response: text.slice(0, 8_000) });
    const headers = new Headers(upstream.headers);
    for (const name of ["content-encoding", "content-length", "transfer-encoding", "connection", "keep-alive"]) {
      headers.delete(name);
    }
    const body = upstream.status === 204 || upstream.status === 304 ? null : bytes;
    return new Response(body, { status: upstream.status, statusText: upstream.statusText, headers });
  }
  log({
    upstream: UPSTREAM,
    status: upstream.status,
    stream: "open",
    // A compressed SSE stream is decoded in bursts; this is the evidence.
    encoding: upstream.headers.get("content-encoding"),
  });
  return new Response(timedStream(upstream.body), {
    status: upstream.status,
    headers: {
      // fetch already decoded the body; forwarding these headers would make
      // the client try to decode it a second time.
      "content-type": "text/event-stream",
      "cache-control": "no-cache",
      connection: "keep-alive",
    },
  });
}

Bun.serve({
  port: PORT,
  hostname: "127.0.0.1",
  async fetch(req) {
    const url = new URL(req.url);
    const text = await req.text();
    let body: Record<string, unknown> = {};
    try {
      const parsed = text ? JSON.parse(text) : {};
      body = parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : { value_type: typeof parsed };
    } catch {
      body = { raw: text };
    }
    const headers: Record<string, string> = {};
    req.headers.forEach((v, k) => {
      headers[k] =
        k === "authorization"
          ? `Bearer len=${v.replace(/^Bearer /i, "").length}`
          : SENSITIVE_HEADER.test(k) || k.startsWith("x-external-")
            ? "<redacted>"
            : v;
    });
    const messages = Array.isArray(body.messages) ? body.messages : [];
    log({
      method: req.method,
      path: url.pathname,
      headers,
      body: bodySummary(body),
    });
    if (UPSTREAM) return forward(req, url, text);
    if (req.method === "GET" && url.pathname === "/v1/models") return Response.json(CATALOG);
    if (req.method === "GET" && url.pathname.startsWith("/v1/models/")) {
      return Response.json({ ...CATALOG.data[0], id: url.pathname.split("/").pop() });
    }
    if (url.pathname.endsWith("/chat/completions")) {
      const toolResult = messages.some((m) => m && m.role === "tool");
      return completion(String(body.model), !toolResult && Array.isArray(body.tools) && body.tools.length > 0);
    }
    return Response.json({ detail: "not found" }, { status: 404 });
  },
});
console.log(
  UPSTREAM
    ? `capture proxy (forward → ${UPSTREAM}) on http://127.0.0.1:${PORT}, log ${LOG}`
    : `capture proxy (mock) on http://127.0.0.1:${PORT}, log ${LOG}`,
);
