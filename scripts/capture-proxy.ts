/**
 * A capture proxy for the Vibe wire protocol — the instrument this repo's docs
 * were built with. It binds loopback only. Two labelled modes:
 *
 * Mock (default): answers everything itself. Point `vibe` or OMP at it and
 * watch the exact requests they send, with not one byte reaching Mistral. The
 * first chat response carries a bash tool call, so one prompt captures both a
 * `main_call` and a `secondary_call` request.
 *
 * Forward (CAPTURE_UPSTREAM=https://api.mistral.ai): a true reverse proxy. It
 * relays every request upstream and streams the answer back unchanged, while
 * logging only hashes, lengths, counts, safe scalars and key names. Use it to
 * inspect a real vendor turn: set the plugin's MISTRAL_VIBE_BASE to
 * http://127.0.0.1:8899/v1 and run a turn. Capture does not prove its billing allowance.
 *
 * No raw request, response or SSE text can be logged: there is no env option
 * for it. `Authorization` is recorded as its length only, every identity label
 * is a hash, and unknown header, metadata and JSON keys never leave the process.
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
 *
 * Env (no other options on purpose):
 *   CAPTURE_UPSTREAM     origin only: https://api.mistral.ai[:443], or http loopback with
 *                        CAPTURE_LOOPBACK=1; credentials, path, query and fragment refuse
 *   CAPTURE_LOOPBACK     "1" enables an http://127.0.0.1 test upstream
 *   CAPTURE_PORT         default 8899; 0 picks a free port (printed as "listening <port>")
 *   CAPTURE_LOG          default an OS-temp file; created exclusively, never truncated
 *   CAPTURE_LOG_CAP      log growth cap in bytes, default 2 MiB
 *   CAPTURE_HEADER_TIMEOUT_MS  default 15000; bounds headers only
 *   CAPTURE_IDLE_TIMEOUT_MS    default 60000; bounds body reads and stream gaps
 *   CAPTURE_LOG_OK       "1" allows a log path inside a git worktree outside .git/
 *
 * Numeric options must be integers in range; anything else exits 2 before the
 * log is created, so NaN can never disable a cap or a deadline.
 */

import { appendFileSync, existsSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { tmpdir } from "node:os";
import { dirname, join, resolve, sep } from "node:path";

export type CaptureMode = "mock" | "forward";
export type LogFn = (entry: Record<string, unknown>) => void;

export type CaptureConfig = {
  mode: CaptureMode;
  port: number;
  logPath: string;
  logCap: number;
  requestCap: number;
  responseCap: number;
  headerTimeoutMs: number;
  idleTimeoutMs: number;
  upstream: URL | null;
};

export type CaptureContext = {
  upstream: URL | null;
  log: LogFn;
  requestCap: number;
  responseCap: number;
  headerTimeoutMs: number;
  idleTimeoutMs: number;
};

const REQUEST_CAP = 4 * 1024 * 1024;
const RESPONSE_CAP = 16 * 1024 * 1024;
const JSON_SHAPE_CHARS = 4096;
const ALLOWED_HOST = "api.mistral.ai";

// Every logged string is either one of these fixed names or a hash.
const KNOWN_METHODS = ["GET", "POST", "PUT", "PATCH", "DELETE", "HEAD", "OPTIONS"];
const KNOWN_ROLES = ["system", "user", "assistant", "tool", "developer"];
const KNOWN_EFFORTS = ["none", "minimal", "low", "medium", "high", "max"];
const KNOWN_TOOL_CHOICES = ["auto", "none", "required"];
const KNOWN_ENCODINGS = ["gzip", "deflate", "br", "zstd", "identity"];
const KNOWN_ERROR_NAMES = ["Error", "TypeError", "RangeError", "SyntaxError", "AbortError", "TimeoutError", "DOMException", "FetchError"];
const KNOWN_MEDIA_TYPES = ["application/json", "text/event-stream", "application/octet-stream", "text/plain", "application/problem+json", "*/*"];
const USAGE_KEYS = ["prompt_tokens", "completion_tokens", "total_tokens"];
const SSE_OBSERVE_CAP = 64 * 1024;
const SSE_DECODE_SLICE = 16 * 1024;
// Response disallows a body for these statuses, even an empty Uint8Array.
const NULL_BODY_STATUS = new Set([101, 103, 204, 205, 304]);

// OAuth/token/revocation endpoints never pass through, in either mode.
const PROHIBITED_PATH = /(?:^|\/)(?:oauth2?|token|tokens|revoke|sign-?in|log-?in)(?:\/|$)/i;

export class CaptureConfigError extends Error { }

function envInt(env: Record<string, string | undefined>, name: string, fallback: number, min: number, max: number): number {
  const raw = env[name];
  if (raw === undefined || raw === "") return fallback;
  const value = Number(raw);
  if (!Number.isInteger(value) || value < min || value > max) {
    throw new CaptureConfigError(`${name} must be an integer in ${min}..${max}; got ${JSON.stringify(raw)}`);
  }
  return value;
}

// A log inside a worktree is a leak risk; .git/ is metadata and stays local.
function assertLogDestination(path: string, env: Record<string, string | undefined>) {
  const abs = resolve(path);
  if (abs.includes(`${sep}.git${sep}`) || env.CAPTURE_LOG_OK === "1") return;
  let dir = dirname(abs);
  for (; ;) {
    if (existsSync(join(dir, ".git"))) {
      throw new CaptureConfigError("refusing a log inside a git worktree outside .git/ (CAPTURE_LOG_OK=1 overrides)");
    }
    const parent = dirname(dir);
    if (parent === dir) return;
    dir = parent;
  }
}

function resolveUpstream(env: Record<string, string | undefined>): URL | null {
  const raw = env.CAPTURE_UPSTREAM;
  if (!raw) return null;
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new CaptureConfigError("CAPTURE_UPSTREAM is not a URL");
  }
  if (url.username || url.password) throw new CaptureConfigError("refusing upstream with credentials in the URL");
  if (url.pathname !== "/") throw new CaptureConfigError("refusing upstream with a path; only an origin is allowed");
  if (url.search || url.hash) throw new CaptureConfigError("refusing upstream with a query or fragment");
  const host = url.hostname.toLowerCase();
  const loopback = host === "127.0.0.1" || host === "localhost" || host === "::1" || host === "[::1]";
  const official = url.protocol === "https:" && host === ALLOWED_HOST && (url.port === "" || url.port === "443");
  const explicitLoopback = loopback && url.protocol === "http:" && env.CAPTURE_LOOPBACK === "1";
  if (!official && !explicitLoopback) {
    throw new CaptureConfigError(`refusing upstream ${url.protocol}//${url.hostname}: allow https://${ALLOWED_HOST} or an explicit loopback test upstream`);
  }
  return url;
}

/** Validate everything, in the order that keeps NaN and bad origins away from the log. */
export function parseCaptureConfig(env: Record<string, string | undefined> = process.env): CaptureConfig {
  const mode: CaptureMode = env.CAPTURE_UPSTREAM ? "forward" : "mock";
  const port = envInt(env, "CAPTURE_PORT", 8899, 0, 65535);
  const logCap = envInt(env, "CAPTURE_LOG_CAP", 2 * 1024 * 1024, 1, Number.MAX_SAFE_INTEGER);
  const headerTimeoutMs = envInt(env, "CAPTURE_HEADER_TIMEOUT_MS", 15_000, 1, 2_147_483_647);
  const idleTimeoutMs = envInt(env, "CAPTURE_IDLE_TIMEOUT_MS", 60_000, 1, 2_147_483_647);
  const logPath = env.CAPTURE_LOG ?? join(tmpdir(), `omp-capture-${process.pid}-${Date.now()}.log`);
  const upstream = resolveUpstream(env);
  assertLogDestination(logPath, env);
  return { mode, port, logPath, logCap, requestCap: REQUEST_CAP, responseCap: RESPONSE_CAP, headerTimeoutMs, idleTimeoutMs, upstream };
}

const sha256 = (bytes: Uint8Array | string) => createHash("sha256").update(bytes).digest("hex");
/** Untrusted label or id: identity stays checkable by hash, text never leaves. */
const hashLabel = (value: string) => `sha256:${sha256(value).slice(0, 8)} len=${value.length}`;
/** Known member stays literal; anything else collapses to one fixed marker. */
const enumLabel = (value: unknown, allowed: string[]) =>
  typeof value === "string" && allowed.includes(value) ? value : "other";
const knownNumber = (value: unknown) => (typeof value === "number" && Number.isFinite(value) ? value : "<not-finite>");

function mediaType(value: string | null): string {
  const base = (value ?? "").split(";")[0]!.trim().toLowerCase();
  return KNOWN_MEDIA_TYPES.includes(base) ? base : "other";
}

function errorName(error: unknown): string {
  return enumLabel(error instanceof Error ? error.name : "", KNOWN_ERROR_NAMES);
}

/** Exclusive create: an operator file at this path is refused, never truncated. */
export function createLog(config: CaptureConfig): LogFn {
  try {
    writeFileSync(config.logPath, "", { mode: 0o600, flag: "wx" }); // Windows ignores 0600.
  } catch (error) {
    throw new CaptureConfigError(`log file already exists or cannot be created, refusing to overwrite: ${config.logPath} (${errorName(error)})`);
  }
  let logBytes = 0;
  let logCapped = false;
  return (entry: Record<string, unknown>) => {
    if (logCapped) return;
    const line = JSON.stringify({ ts: Date.now(), mode: config.mode, ...entry }) + "\n";
    const size = Buffer.byteLength(line);
    if (logBytes + size > config.logCap) {
      const marker = JSON.stringify({ ts: Date.now(), mode: config.mode, event: "log_cap_reached", capBytes: config.logCap }) + "\n";
      appendFileSync(config.logPath, marker);
      logCapped = true;
      return;
    }
    appendFileSync(config.logPath, line);
    logBytes += size;
  };
}

// ---------- request side ----------

const SAFE_SCALARS = ["model", "stream", "temperature", "top_p", "max_tokens", "tool_choice", "parallel_tool_calls", "reasoning_effort"];

/** Fixed keys only: metadata names and values never leave beyond these booleans/hashes. */
function metadataSummary(record: Record<string, unknown>, headers: Headers): Record<string, unknown> | null {
  const meta = record.metadata;
  if (!meta || typeof meta !== "object" || Array.isArray(meta)) return null;
  const m = meta as Record<string, unknown>;
  const out: Record<string, unknown> = {};
  if ("call_source" in m) out.callSourceIsVibe = m.call_source === "vibe_code";
  if ("client_name" in m) out.clientNameIsVibeClient = m.client_name === "vibe_client";
  if (typeof m.session_id === "string") out.sessionIdHash = hashLabel(m.session_id);
  if (typeof m.message_id === "string") out.messageIdHash = hashLabel(m.message_id);
  const affinity = headers.get("x-affinity");
  if (affinity !== null && typeof m.session_id === "string") out.affinityMatchesSessionId = affinity === m.session_id;
  return Object.keys(out).length ? out : null;
}

function requestSummary(bytes: Uint8Array, headers: Headers): Record<string, unknown> {
  const summary: Record<string, unknown> = { bytes: bytes.byteLength, sha256: sha256(bytes) };
  let body: unknown;
  try {
    body = bytes.byteLength ? JSON.parse(Buffer.from(bytes).toString("utf8")) : {};
  } catch {
    return { ...summary, json: "unparsed" };
  }
  if (!body || typeof body !== "object" || Array.isArray(body)) return { ...summary, json: "not-an-object" };
  const record = body as Record<string, unknown>;
  if ("model" in record) summary.modelHash = typeof record.model === "string" ? hashLabel(record.model) : "<not-string>";
  if ("stream" in record) summary.stream = typeof record.stream === "boolean" ? record.stream : "<not-boolean>";
  if ("temperature" in record) summary.temperature = knownNumber(record.temperature);
  if ("top_p" in record) summary.top_p = knownNumber(record.top_p);
  if ("max_tokens" in record) summary.max_tokens = knownNumber(record.max_tokens);
  if ("parallel_tool_calls" in record) {
    summary.parallel_tool_calls = typeof record.parallel_tool_calls === "boolean" ? record.parallel_tool_calls : "<not-boolean>";
  }
  if ("reasoning_effort" in record) summary.reasoning_effort = enumLabel(record.reasoning_effort, KNOWN_EFFORTS);
  if ("tool_choice" in record) {
    summary.tool_choice = typeof record.tool_choice === "string"
      ? enumLabel(record.tool_choice, KNOWN_TOOL_CHOICES)
      : record.tool_choice && typeof record.tool_choice === "object"
        ? "<object>"
        : "<other>";
  }
  if (Array.isArray(record.messages)) {
    summary.messages = record.messages.map((message) => {
      if (!message || typeof message !== "object" || !("role" in message)) return typeof message;
      return enumLabel((message as Record<string, unknown>).role, KNOWN_ROLES);
    });
  }
  if (Array.isArray(record.tools)) {
    summary.tools = record.tools.map((tool) => {
      if (!tool || typeof tool !== "object" || !("function" in tool)) return "?";
      const fn = (tool as Record<string, unknown>).function;
      if (!fn || typeof fn !== "object" || !("name" in fn) || typeof (fn as Record<string, unknown>).name !== "string") return "?";
      return hashLabel((fn as Record<string, unknown>).name as string);
    });
  }
  const metadata = metadataSummary(record, headers);
  if (metadata) summary.metadata = metadata;
  const unknownKeys = Object.keys(record).filter(
    (key) => !SAFE_SCALARS.includes(key) && key !== "messages" && key !== "tools" && key !== "metadata",
  );
  if (unknownKeys.length) summary.unknownKeys = unknownKeys.map(hashLabel);
  return summary;
}

const HASHED_HEADERS = ["x-affinity", "x-session-id"];

/** Only fixed names leave this function; values are hashes, lengths, kinds or enums. */
function headerSummary(headers: Headers): Record<string, string> {
  const out: Record<string, string> = {};
  let external = 0;
  headers.forEach((value, name) => {
    if (name === "authorization") out.authorization = `Bearer len=${value.replace(/^Bearer /i, "").length}`;
    else if (HASHED_HEADERS.includes(name)) out[name] = hashLabel(value);
    else if (name.startsWith("x-external-")) external += 1;
    else if (name === "content-type" || name === "accept") out[name] = mediaType(value);
    else if (name === "user-agent" || name === "x-request-id") out[name] = hashLabel(value);
  });
  if (external > 0) out["x-external"] = `count=${external}`;
  return out;
}

type BoundedRead = { bytes: Uint8Array; total: number; overflow: boolean; timedOut: boolean };

/** Bounded by both a byte cap and the idle deadline; the reader is always released. */
async function readBounded(stream: ReadableStream<Uint8Array> | null, cap: number, timeoutMs: number): Promise<BoundedRead> {
  if (!stream) return { bytes: new Uint8Array(), total: 0, overflow: false, timedOut: false };
  const parts: Uint8Array[] = [];
  let total = 0;
  let overflow = false;
  const reader = stream.getReader();
  const deadline = Promise.withResolvers<"timeout">();
  const timer = setTimeout(() => deadline.resolve("timeout"), timeoutMs);
  try {
    for (; ;) {
      const read = reader.read();
      read.catch(() => { }); // a cancel during a timeout may settle this after the race
      const next = await Promise.race([read, deadline.promise]);
      if (next === "timeout") {
        await reader.cancel().catch(() => { });
        return { bytes: new Uint8Array(), total, overflow: false, timedOut: true };
      }
      if (next.done) break;
      total += next.value.byteLength;
      if (total > cap) {
        overflow = true;
        await reader.cancel().catch(() => { });
        break;
      }
      parts.push(next.value);
    }
  } finally {
    clearTimeout(timer);
    try {
      reader.releaseLock();
    } catch { }
  }
  return { bytes: overflow ? new Uint8Array() : Buffer.concat(parts), total, overflow, timedOut: false };
}

// ---------- response side ----------

/**
 * Shape only: keys are hashed, strings become lengths, numbers and booleans
 * become type markers. An unknown numeric value can be a personal id, so the
 * only numbers kept are the recognised finite usage counters.
 */
function jsonShape(value: unknown, depth = 0, inUsage = false): unknown {
  if (depth > 3) return "<depth>";
  if (value === null) return "null";
  if (typeof value === "boolean") return "<boolean>";
  if (typeof value === "number") return inUsage ? knownNumber(value) : "<number>";
  if (typeof value === "string") return `<string len=${value.length}>`;
  if (Array.isArray(value)) return { count: value.length, sample: value.slice(0, 3).map((item) => jsonShape(item, depth + 1)) };
  if (typeof value === "object") {
    const entries = Object.entries(value as Record<string, unknown>);
    const out: Record<string, unknown> = { keyCount: entries.length };
    for (const [key, item] of entries.slice(0, 16)) {
      const childInUsage = inUsage ? USAGE_KEYS.includes(key) : key === "usage" && item !== null && typeof item === "object" && !Array.isArray(item);
      out[hashLabel(key)] = jsonShape(item, depth + 1, childInUsage);
    }
    return out;
  }
  return "<other>";
}

function responseSummary(status: number, contentType: string, bytes: Uint8Array): Record<string, unknown> {
  const summary: Record<string, unknown> = {
    status,
    contentType: mediaType(contentType),
    bytes: bytes.byteLength,
    sha256: sha256(bytes),
  };
  if (contentType.includes("json")) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(Buffer.from(bytes).toString("utf8"));
    } catch {
      return { ...summary, json: "unparsed" };
    }
    const shape = jsonShape(parsed);
    const text = JSON.stringify(shape);
    if (text.length > JSON_SHAPE_CHARS) {
      summary.jsonKeyHashes =
        parsed && typeof parsed === "object" && !Array.isArray(parsed) ? Object.keys(parsed).slice(0, 16).map(hashLabel) : [];
      summary.shapeTruncated = true;
    } else {
      summary.json = shape;
    }
  }
  return summary;
}

function dropDecodeHeaders(headers: Headers): Headers {
  const out = new Headers(headers);
  for (const name of ["content-encoding", "content-length", "transfer-encoding", "connection", "keep-alive"]) out.delete(name);
  return out;
}

/**
 * Incremental SSE observer: recognised finite usage counters and fixed booleans
 * only. Frame text never reaches the log, and the wire path enqueues the same bytes.
 * Decoding is sliced and both the left-over line and the pending frame data are
 * capped before parsing; once oversized, observing stops and result() says so.
 */
function observeSse() {
  const decoder = new TextDecoder();
  const seen = {
    usageObserved: false,
    usage: {} as Record<string, number>,
    doneObserved: false,
    unparsed: false,
    oversized: false,
    partial: false,
  };
  let text = "";
  let pending: string[] = [];
  let pendingChars = 0;
  const oversize = () => {
    seen.oversized = true;
    text = "";
    pending = [];
    pendingChars = 0;
  };
  const frame = () => {
    if (!pending.length) return;
    const payload = pending.join("\n").trim();
    pending = [];
    pendingChars = 0;
    if (!payload) return;
    if (payload === "[DONE]") {
      seen.doneObserved = true;
      return;
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(payload);
    } catch {
      seen.unparsed = true;
      return;
    }
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      seen.unparsed = true;
      return;
    }
    const usage = (parsed as Record<string, unknown>).usage;
    if (!usage || typeof usage !== "object" || Array.isArray(usage)) return;
    seen.usageObserved = true;
    for (const key of USAGE_KEYS) {
      const value = (usage as Record<string, unknown>)[key];
      if (typeof value === "number" && Number.isFinite(value)) seen.usage[key] = value;
    }
  };
  const line = (raw: string) => {
    if (raw.length > SSE_OBSERVE_CAP) return oversize();
    if (raw === "") return frame();
    if (raw.startsWith(":")) return;
    const colon = raw.indexOf(":");
    if (colon <= 0 || raw.slice(0, colon) !== "data") return;
    const payload = raw[colon + 1] === " " ? raw.slice(colon + 2) : raw.slice(colon + 1);
    pendingChars += payload.length;
    if (pendingChars > SSE_OBSERVE_CAP) return oversize();
    pending.push(payload);
  };
  const feed = (piece: string) => {
    text += piece;
    let start = 0;
    for (; ;) {
      const newline = text.indexOf("\n", start);
      if (newline < 0) break;
      const end = newline > start && text.charCodeAt(newline - 1) === 13 ? newline - 1 : newline;
      line(text.slice(start, end));
      start = newline + 1;
      if (seen.oversized) return;
    }
    text = text.slice(start);
    if (text.length > SSE_OBSERVE_CAP) oversize();
  };
  return {
    push(chunk: Uint8Array) {
      if (seen.oversized) return;
      for (let offset = 0; offset < chunk.byteLength; offset += SSE_DECODE_SLICE) {
        const view = chunk.subarray(offset, Math.min(chunk.byteLength, offset + SSE_DECODE_SLICE));
        feed(decoder.decode(view, { stream: true }));
        if (seen.oversized) return;
      }
    },
    result() {
      text += decoder.decode();
      if (text.length || pending.length) seen.partial = true;
      return seen;
    },
  };
}

export async function forward(req: Request, url: URL, body: Uint8Array, ctx: CaptureContext): Promise<Response> {
  const controller = new AbortController();
  let phase: "headers" | "stream" = "headers";
  let headerTimedOut = false;
  let clientAborted = false;
  const log = ctx.log;
  const onClientAbort = () => {
    clientAborted = true;
    controller.abort();
  };
  req.signal.addEventListener("abort", onClientAbort, { once: true });
  if (req.signal.aborted) {
    // The client may have left while its body was being read: never open upstream for it.
    req.signal.removeEventListener("abort", onClientAbort);
    log({ event: "client_abort", phase });
    return new Response(JSON.stringify({ error: "capture_client_aborted" }), { status: 499 });
  }
  const headerTimer = setTimeout(() => {
    headerTimedOut = true;
    controller.abort();
  }, ctx.headerTimeoutMs);

  let response: Response;
  try {
    const destination = new URL(ctx.upstream!);
    destination.pathname = url.pathname;
    destination.search = url.search;
    response = await fetch(destination, {
      method: req.method,
      headers: (() => {
        const headers = new Headers(req.headers);
        headers.delete("host");
        headers.delete("content-length");
        return headers;
      })(),
      body: req.method === "GET" || req.method === "HEAD" ? undefined : body,
      redirect: "manual",
      signal: controller.signal,
    });
  } catch (error) {
    clearTimeout(headerTimer);
    req.signal.removeEventListener("abort", onClientAbort);
    if (clientAborted) {
      log({ event: "client_abort", phase });
      return new Response(JSON.stringify({ error: "capture_client_aborted" }), { status: 499 });
    }
    if (headerTimedOut) {
      log({ event: "upstream_error", reason: "header_timeout" });
      return new Response(JSON.stringify({ error: "capture_upstream_header_timeout" }), { status: 504, headers: { "content-type": "application/json" } });
    }
    log({ event: "upstream_error", reason: errorName(error) });
    return new Response(JSON.stringify({ error: "capture_upstream_error" }), { status: 502, headers: { "content-type": "application/json" } });
  }
  clearTimeout(headerTimer);

  // 304 carries no body and is not a redirect; every other 3xx is never followed.
  if (response.status >= 300 && response.status < 400 && response.status !== 304) {
    await response.body?.cancel().catch(() => { });
    req.signal.removeEventListener("abort", onClientAbort);
    log({ event: "redirect_blocked", status: response.status });
    return new Response(JSON.stringify({ error: "capture_upstream_redirect_blocked" }), { status: 502, headers: { "content-type": "application/json" } });
  }

  const contentType = response.headers.get("content-type") ?? "";
  if (!contentType.includes("text/event-stream")) {
    let read: BoundedRead;
    try {
      read = await readBounded(response.body, ctx.responseCap, ctx.idleTimeoutMs);
    } catch {
      controller.abort();
      req.signal.removeEventListener("abort", onClientAbort);
      if (clientAborted) {
        log({ event: "client_abort", phase });
        return new Response(JSON.stringify({ error: "capture_client_aborted" }), { status: 499 });
      }
      log({ event: "upstream_error", reason: "body_read_error" });
      return new Response(JSON.stringify({ error: "capture_upstream_body_error" }), { status: 502, headers: { "content-type": "application/json" } });
    }
    if (read.timedOut) {
      controller.abort();
      req.signal.removeEventListener("abort", onClientAbort);
      log({ event: "upstream_error", reason: "body_timeout" });
      return new Response(JSON.stringify({ error: "capture_upstream_body_timeout" }), { status: 504, headers: { "content-type": "application/json" } });
    }
    if (read.overflow) {
      controller.abort();
      req.signal.removeEventListener("abort", onClientAbort);
      log({ event: "response_too_large", capBytes: ctx.responseCap, atLeastBytes: read.total });
      return new Response(JSON.stringify({ error: "capture_response_too_large" }), { status: 502, headers: { "content-type": "application/json" } });
    }
    log({ event: "response", ...responseSummary(response.status, contentType, read.bytes) });
    req.signal.removeEventListener("abort", onClientAbort);
    const bodyless = req.method === "HEAD" || NULL_BODY_STATUS.has(response.status) || response.body === null;
    return new Response(bodyless ? null : read.bytes, {
      status: response.status,
      statusText: response.statusText,
      headers: dropDecodeHeaders(response.headers),
    });
  }

  phase = "stream";
  const encoding = response.headers.get("content-encoding");
  log({ event: "stream_open", status: response.status, encoding: encoding === null ? "none" : enumLabel(encoding, KNOWN_ENCODINGS) });
  const guarded = guardStream(response.body, {
    controller,
    status: response.status,
    log,
    idleTimeoutMs: ctx.idleTimeoutMs,
    onClose: () => req.signal.removeEventListener("abort", onClientAbort),
  });
  if (!guarded) req.signal.removeEventListener("abort", onClientAbort);
  return new Response(guarded, {
    status: response.status,
    statusText: response.statusText,
    // Preserve request/rate-limit metadata; drop only decode and hop-by-hop headers.
    headers: dropDecodeHeaders(response.headers),
  });
}

/** Byte-for-byte pass-through with counters, an idle deadline and cancel propagation. */
function guardStream(
  source: ReadableStream<Uint8Array> | null,
  options: { controller: AbortController; status: number; log: LogFn; idleTimeoutMs: number; onClose: () => void },
): ReadableStream<Uint8Array> | null {
  if (!source) return null;
  const reader = source.getReader();
  const started = Date.now();
  let last = started;
  let chunks = 0;
  let bytes = 0;
  let maxGapMs = 0;
  let idle = false;
  let finished = false;
  const observer = observeSse();
  let output: ReadableStreamDefaultController<Uint8Array> | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const finish = (reason: "eof" | "error" | "idle" | "client_cancel") => {
    if (finished) return;
    finished = true;
    clearTimeout(timer);
    options.onClose();
    options.log({
      event: "stream_close",
      status: options.status,
      reason,
      chunks,
      bytes,
      maxGapMs,
      idle,
      durationMs: Date.now() - started,
      sse: observer.result(),
    });
  };
  const arm = () => {
    clearTimeout(timer);
    timer = setTimeout(() => {
      idle = true;
      options.log({ event: "stream_idle", afterMs: options.idleTimeoutMs });
      options.controller.abort();
      output?.error(new Error("capture_idle_timeout"));
      finish("idle");
    }, options.idleTimeoutMs);
  };
  arm();
  return new ReadableStream<Uint8Array>({
    start(controller) {
      output = controller;
    },
    async pull(controller) {
      try {
        const { done, value } = await reader.read();
        if (done) {
          finish("eof");
          controller.close();
          return;
        }
        const now = Date.now();
        maxGapMs = Math.max(maxGapMs, now - last);
        last = now;
        chunks += 1;
        bytes += value.byteLength;
        arm();
        controller.enqueue(value);
        observer.push(value);
      } catch (error) {
        finish("error");
        controller.error(error);
      }
    },
    cancel() {
      finish("client_cancel");
      options.controller.abort();
      reader.cancel().catch(() => { });
    },
  });
}

// ---------- mock mode ----------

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
      capabilities: { completion_chat: true, function_calling: true },
      default_model_temperature: 0.7,
    },
  ],
};

function mockCompletion(model: string, withToolCall: boolean): Response {
  const chunk = (delta: object, finish: string | null, usage?: object) =>
    `data: ${JSON.stringify({
      id: "capture",
      object: "chat.completion.chunk",
      created: 0,
      model,
      choices: [{ index: 0, delta, finish_reason: finish }],
      ...(usage ? { usage } : {}),
    })}\n\n`;
  const usage = { prompt_tokens: 3, completion_tokens: 2, total_tokens: 5 };
  const head = chunk({ role: "assistant", content: "" }, null);
  const body = withToolCall
    ? chunk(
      {
        tool_calls: [
          { index: 0, id: "call-capture-1", type: "function", function: { name: "bash", arguments: JSON.stringify({ command: "echo captured" }) } },
        ],
      },
      null,
    )
    : chunk({ content: "captured-ok" }, null);
  const tail = chunk({}, withToolCall ? "tool_calls" : "stop", usage) + "data: [DONE]\n\n";
  return new Response(head + body + tail, { headers: { "content-type": "text/event-stream" } });
}

// ---------- server ----------

function startServer(config: CaptureConfig, log: LogFn) {
  const ctx: CaptureContext = {
    upstream: config.upstream,
    log,
    requestCap: config.requestCap,
    responseCap: config.responseCap,
    headerTimeoutMs: config.headerTimeoutMs,
    idleTimeoutMs: config.idleTimeoutMs,
  };

  const server = Bun.serve({
    port: config.port,
    hostname: "127.0.0.1",
    async fetch(req) {
      const url = new URL(req.url);

      if (PROHIBITED_PATH.test(url.pathname)) {
        log({ event: "prohibited", pathHash: hashLabel(url.pathname) });
        return new Response(JSON.stringify({ error: "capture_endpoint_prohibited" }), { status: 403, headers: { "content-type": "application/json" } });
      }

      let read: BoundedRead;
      try {
        read = await readBounded(req.body, config.requestCap, config.idleTimeoutMs);
      } catch {
        if (req.signal.aborted) {
          log({ event: "client_abort", phase: "request" });
          return new Response(JSON.stringify({ error: "capture_client_aborted" }), { status: 499, headers: { "content-type": "application/json" } });
        }
        log({ event: "request_read_error" });
        return new Response(JSON.stringify({ error: "capture_request_unreadable" }), { status: 400, headers: { "content-type": "application/json" } });
      }
      if (req.signal.aborted) {
        log({ event: "client_abort", phase: "request" });
        return new Response(JSON.stringify({ error: "capture_client_aborted" }), { status: 499, headers: { "content-type": "application/json" } });
      }
      if (read.timedOut) {
        log({ event: "request_timeout", afterMs: config.idleTimeoutMs });
        return new Response(JSON.stringify({ error: "capture_request_timeout" }), { status: 408, headers: { "content-type": "application/json" } });
      }
      if (read.overflow) {
        log({ event: "request_too_large", capBytes: config.requestCap, atLeastBytes: read.total });
        return new Response(JSON.stringify({ error: "capture_request_too_large" }), { status: 413, headers: { "content-type": "application/json" } });
      }

      log({
        event: "request",
        method: enumLabel(req.method, KNOWN_METHODS),
        pathHash: hashLabel(url.pathname),
        queryKeyHashes: [...url.searchParams.keys()].map(hashLabel),
        headers: headerSummary(req.headers),
        request: requestSummary(read.bytes, req.headers),
      });

      if (config.upstream) return forward(req, url, read.bytes, ctx);

      if (req.method === "GET" && url.pathname === "/v1/models") return Response.json(CATALOG);
      if (req.method === "GET" && url.pathname.startsWith("/v1/models/")) {
        return Response.json({ ...CATALOG.data[0], id: url.pathname.split("/").pop() });
      }
      if (req.method === "POST" && url.pathname.endsWith("/chat/completions")) {
        let body: Record<string, unknown> = {};
        try {
          body = JSON.parse(Buffer.from(read.bytes).toString("utf8")) as Record<string, unknown>;
        } catch {
          body = {};
        }
        const toolResult =
          Array.isArray(body.messages) &&
          body.messages.some((message) => message && typeof message === "object" && "role" in message && message.role === "tool");
        return mockCompletion(String(body.model ?? ""), !toolResult && Array.isArray(body.tools) && body.tools.length > 0);
      }
      return Response.json({ detail: "not found" }, { status: 404 });
    },
    error(error) {
      log({ event: "server_error", reason: errorName(error) });
      return new Response(JSON.stringify({ error: "capture_server_error" }), { status: 500, headers: { "content-type": "application/json" } });
    },
  });

  log({
    event: "start",
    upstreamHost: config.upstream?.hostname ?? null,
    port: server.port,
    requestCapBytes: config.requestCap,
    responseCapBytes: config.responseCap,
    logCapBytes: config.logCap,
    headerTimeoutMs: config.headerTimeoutMs,
    idleTimeoutMs: config.idleTimeoutMs,
  });
  console.log(`capture-proxy mode=${config.mode} listening ${server.port} log=${config.logPath}`);

  const shutdown = () => {
    log({ event: "stop" });
    server.stop(true);
    process.exit(0);
  };
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
}

function main() {
  let config: CaptureConfig;
  let log: LogFn;
  try {
    config = parseCaptureConfig(process.env);
    log = createLog(config);
  } catch (error) {
    console.error(`capture-proxy: ${error instanceof Error ? error.message : String(error)}`);
    process.exit(2);
  }
  startServer(config, log);
}

if (import.meta.main) main();
