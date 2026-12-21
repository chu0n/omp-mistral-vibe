/**
 * One bound for every outbound request.
 *
 * A login, a refresh, or a doctor probe must fail on its own deadline instead
 * of waiting on a dead socket. OMP can abort a refresh through its own signal;
 * combining the two keeps that path intact.
 */

import { closeSync, fstatSync, openSync, readSync, statSync } from "node:fs";

const DEFAULT_TIMEOUT_MS = 15_000;

/** Control-plane bodies are small; an inference stream never passes through here. */
export const MAX_CONTROL_PLANE_JSON_BYTES = 64 * 1024;
const MAX_CACHE_BYTES = 2_000_000;

/** Read an atomic snapshot, not a device, pipe, or growing file. */
export function readBoundedFileJson<T>(path: string): T | undefined {
  try {
    if (!statSync(path).isFile()) return undefined;
    const fd = openSync(path, "r");
    try {
      const stat = fstatSync(fd);
      if (!stat.isFile() || stat.size === 0 || stat.size > MAX_CACHE_BYTES) return undefined;
      const bytes = Buffer.allocUnsafe(stat.size + 1);
      let length = 0;
      while (length < bytes.length) {
        const count = readSync(fd, bytes, length, bytes.length - length, null);
        if (count === 0) break;
        length += count;
      }
      if (length !== stat.size) return undefined;
      return JSON.parse(bytes.toString("utf8", 0, length)) as T;
    } finally {
      closeSync(fd);
    }
  } catch {
    return undefined;
  }
}

/** Read a response without buffering past the cache budget. */
export async function readBoundedText(response: Response, signal?: AbortSignal): Promise<string> {
  if (Number(response.headers.get("content-length")) > MAX_CACHE_BYTES) {
    await response.body?.cancel().catch(() => { });
    throw new Error("oversized");
  }
  if (!response.body) return "";
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  const abort = () => { void reader.cancel().catch(() => { }); };
  signal?.addEventListener("abort", abort, { once: true });
  try {
    for (; ;) {
      signal?.throwIfAborted();
      const { done, value } = await reader.read();
      signal?.throwIfAborted();
      if (done) break;
      total += value.byteLength;
      if (total > MAX_CACHE_BYTES) {
        await reader.cancel().catch(() => { });
        throw new Error("oversized");
      }
      chunks.push(value);
    }
  } finally {
    signal?.removeEventListener("abort", abort);
    reader.releaseLock();
  }
  return Buffer.concat(chunks).toString("utf8");
}

export function httpTimeoutMs(): number {
  const configured = Number(process.env.MISTRAL_VIBE_HTTP_TIMEOUT_MS ?? DEFAULT_TIMEOUT_MS);
  return Number.isFinite(configured) && configured > 0 ? configured : DEFAULT_TIMEOUT_MS;
}

/** The caller's signal plus this process's request deadline, whichever fires first. */
export function boundedSignal(signal?: AbortSignal, ms = httpTimeoutMs()): AbortSignal {
  const deadline = AbortSignal.timeout(ms);
  return signal ? AbortSignal.any([signal, deadline]) : deadline;
}

/** Read and parse JSON without buffering a body past the cap. */
export async function readBoundedJson(
  response: Response,
  maxBytes = MAX_CONTROL_PLANE_JSON_BYTES,
): Promise<unknown> {
  const declared = Number(response.headers.get("content-length"));
  if (Number.isFinite(declared) && declared > maxBytes) {
    await response.body?.cancel().catch(() => { });
    throw new Error(`Control-plane response exceeds ${maxBytes} bytes`);
  }
  const body = response.body;
  if (!body) return response.json();
  const reader = body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (; ;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => { });
        throw new Error(`Control-plane response exceeds ${maxBytes} bytes`);
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  return JSON.parse(Buffer.concat(chunks).toString("utf8"));
}
