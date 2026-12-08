/**
 * Mistral's browser sign-in, the flow the Vibe CLI and OMP's native Mistral
 * provider use. The browser approves a PKCE challenge in the console; the
 * exchange mints a normal API key tied to the plan's Vibe quota, so there is no
 * OIDC token to refresh.
 *
 * The console owns both URLs it returns. They are checked against its origin
 * and path before this module sends anything or opens a browser.
 */

import { createHash, randomBytes } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { readBoundedJson } from "./http.js";

const DEFAULT_CONSOLE_ORIGIN = "https://console.mistral.ai";
const API_PATH = "/api";
const REQUEST_TIMEOUT_MS = 30_000;
const POLL_INTERVAL_MS = 3_000;
const MAX_CONSECUTIVE_POLL_FAILURES = 3;
const MAX_RETRY_AFTER_MS = 30_000;

export interface BrowserSignInOptions {
  fetch?: typeof fetch;
  signal?: AbortSignal;
  onAuth?: (info: { url: string; instructions?: string }) => void;
  onProgress?: (message: string) => void;
  /** A self-hosted console origin; defaults to console.mistral.ai. */
  consoleOrigin?: string;
  /** Test seams; production uses three seconds and the wall clock. */
  sleep?: (milliseconds: number, signal?: AbortSignal) => Promise<void>;
  now?: () => number;
  pollIntervalMs?: number;
  requestTimeoutMs?: number;
}

interface SignInProcess {
  processId: string;
  signInUrl: string;
  pollUrl: string;
  expiresAtMs: number;
}

function bounded(signal: AbortSignal | undefined, timeoutMs: number): AbortSignal {
  const deadline = AbortSignal.timeout(timeoutMs);
  return signal ? AbortSignal.any([signal, deadline]) : deadline;
}

function cancelled(signal?: AbortSignal): never {
  if (signal?.aborted) throw new Error("Mistral sign-in was cancelled");
  throw new Error("Mistral sign-in failed");
}

/**
 * The console is an origin, not a URL with a path. A path here would split the
 * sign-in and poll APIs across a prefix, which this client does not model.
 */
export function resolveConsoleOrigin(value?: string): string {
  const raw = value?.trim() || DEFAULT_CONSOLE_ORIGIN;
  const withScheme = /^[a-z][a-z0-9+.-]*:\/\//i.test(raw) ? raw : `https://${raw}`;
  let url: URL;
  try {
    url = new URL(withScheme);
  } catch {
    throw new Error("MISTRAL_VIBE_CONSOLE must be an http(s) origin");
  }
  if (!["http:", "https:"].includes(url.protocol) || url.username || url.password || url.pathname !== "/" || url.search || url.hash) {
    throw new Error("MISTRAL_VIBE_CONSOLE must be an http(s) origin without a path");
  }
  return url.origin;
}

/** Accept only the configured console origin and the exact path or a child. */
function consoleUrl(value: unknown, basePath: string, label: string, origin: string): string {
  if (typeof value !== "string") throw new Error(`Mistral sign-in returned no ${label}`);
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new Error(`Mistral sign-in returned an invalid ${label}`);
  }
  const pathOk = url.pathname === basePath || url.pathname.startsWith(`${basePath}/`);
  if (url.origin !== origin || !pathOk) {
    throw new Error(`Mistral sign-in returned an unexpected ${label}`);
  }
  return url.href;
}

async function requestJson(
  url: string,
  init: RequestInit,
  options: BrowserSignInOptions,
): Promise<{ response: Response; payload: unknown }> {
  const send = options.fetch ?? fetch;
  const signal = bounded(options.signal, options.requestTimeoutMs ?? REQUEST_TIMEOUT_MS);
  options.signal?.throwIfAborted();
  let response: Response;
  try {
    response = await send(url, { ...init, signal });
  } catch (error) {
    if (options.signal?.aborted) cancelled(options.signal);
    throw error;
  }
  let payload: unknown;
  try {
    payload = await readBoundedJson(response);
  } catch {
    payload = undefined;
  }
  options.signal?.throwIfAborted();
  return { response, payload };
}

function retryAfterMs(headers: Headers, floorMs: number): number {
  const milliseconds = headers.get("retry-after-ms")?.trim();
  if (milliseconds) {
    const value = Number(milliseconds);
    if (Number.isFinite(value) && value >= 0) {
      return Math.min(Math.max(value, floorMs), MAX_RETRY_AFTER_MS);
    }
  }
  const raw = headers.get("retry-after")?.trim();
  if (raw) {
    const seconds = Number(raw);
    const date = Date.parse(raw);
    const parsed = Number.isFinite(seconds) ? seconds * 1_000 : date;
    if (Number.isFinite(parsed)) {
      return Math.min(Math.max(parsed - (Number.isFinite(seconds) ? 0 : Date.now()), floorMs), MAX_RETRY_AFTER_MS);
    }
  }
  return floorMs;
}

async function startSignIn(
  challenge: string,
  options: BrowserSignInOptions,
  now: () => number,
  origin: string,
): Promise<SignInProcess> {
  const { response, payload } = await requestJson(
    `${origin}${API_PATH}/vibe/sign-in`,
    {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ code_challenge: challenge, code_challenge_method: "S256" }),
    },
    options,
  );
  if (!response.ok) throw new Error(`Mistral sign-in could not start (HTTP ${response.status})`);
  const data = payload as Partial<{
    process_id: unknown;
    sign_in_url: unknown;
    poll_url: unknown;
    expires_at: unknown;
  }>;
  if (typeof data?.process_id !== "string" || data.process_id === "") {
    throw new Error("Mistral sign-in returned no process id");
  }
  if (typeof data.expires_at !== "string" || !Number.isFinite(Date.parse(data.expires_at))) {
    throw new Error("Mistral sign-in returned an invalid expiry");
  }
  const expiresAtMs = Date.parse(data.expires_at);
  if (expiresAtMs <= now()) throw new Error("Mistral sign-in expired before it started");
  return {
    processId: data.process_id,
    signInUrl: consoleUrl(data.sign_in_url, "", "sign-in URL", origin),
    pollUrl: consoleUrl(data.poll_url, API_PATH, "poll URL", origin),
    expiresAtMs,
  };
}

async function pollOnce(
  process: SignInProcess,
  options: BrowserSignInOptions,
  now: () => number,
): Promise<
  | { status: "pending" }
  | { status: "complete"; exchangeToken: string }
  | { status: "retry"; waitMs: number }
> {
  let response: Response;
  let payload: unknown;
  try {
    const result = await requestJson(process.pollUrl, { headers: { accept: "application/json" } }, options);
    response = result.response;
    payload = result.payload;
  } catch {
    if (options.signal?.aborted) cancelled(options.signal);
    throw new Error("transient");
  }

  if (response.status === 410) throw new Error("Mistral sign-in expired; run /login again");
  if (response.status === 429) {
    return { status: "retry", waitMs: retryAfterMs(response.headers, options.pollIntervalMs ?? POLL_INTERVAL_MS) };
  }
  // The Vibe CLI and OMP's native provider treat every other non-2xx poll as
  // transient. A console 5xx must not kill a sign-in the user already approved.
  if (!response.ok) throw new Error("transient");

  const data = payload as Partial<{ status: unknown; exchange_token: unknown; message: unknown }>;
  if (typeof data?.status !== "string") throw new Error("transient");
  switch (data.status) {
    case "pending":
      return { status: "pending" };
    case "completed":
      if (typeof data.exchange_token === "string" && data.exchange_token !== "") {
        return { status: "complete", exchangeToken: data.exchange_token };
      }
      throw new Error("Mistral sign-in completed without an exchange token");
    case "expired":
      throw new Error("Mistral sign-in expired; run /login again");
    case "denied":
      throw new Error("Mistral sign-in was denied");
    case "error":
      throw new Error(typeof data.message === "string" && data.message ? data.message : "Mistral sign-in failed");
    default:
      throw new Error(`Mistral sign-in returned unknown state "${data.status}"`);
  }
}

async function exchange(
  process: SignInProcess,
  exchangeToken: string,
  verifier: string,
  options: BrowserSignInOptions,
  origin: string,
): Promise<string> {
  const url = `${origin}${API_PATH}/vibe/sign-in/${encodeURIComponent(process.processId)}/exchange`;
  const init = {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ exchange_token: exchangeToken, code_verifier: verifier }),
  };
  // A 5xx or a dropped socket leaves the exchange unsettled, not accepted; the
  // console rejects a spent one-time token with a 4xx, so retrying is safe.
  let response: Response | undefined;
  let payload: unknown;
  for (let attempt = 0; ; attempt += 1) {
    if (options.signal?.aborted) cancelled(options.signal);
    try {
      ({ response, payload } = await requestJson(url, init, options));
      if (response.status < 500 && response.status !== 429) break;
    } catch (error) {
      if (options.signal?.aborted || attempt >= 2) throw error;
    }
    if (attempt >= 2) break;
    await delay(400 * 2 ** attempt, undefined, { signal: options.signal });
  }
  const data = payload as Partial<{ api_key: unknown; error_code: unknown }>;
  if (!response) throw new Error("Mistral sign-in exchange did not answer");
  if (response.status === 403 && data?.error_code === 9004) {
    throw new Error(
      "This Mistral workspace can't be used for Mistral Vibe; sign in again and pick another workspace",
    );
  }
  if (!response.ok) throw new Error(`Mistral sign-in exchange failed (HTTP ${response.status})`);
  if (typeof data?.api_key !== "string" || data.api_key === "") {
    throw new Error("Mistral sign-in exchange returned no API key");
  }
  options.signal?.throwIfAborted();
  return data.api_key;
}

/** Run the browser sign-in and return the minted Vibe API key. */
export async function browserSignIn(options: BrowserSignInOptions = {}): Promise<string> {
  if (!options.onAuth && !options.onProgress) {
    throw new Error("Mistral browser sign-in needs an interactive host to open the approval URL");
  }
  if (options.signal?.aborted) cancelled(options.signal);

  const verifier = randomBytes(64).toString("base64url");
  const challenge = createHash("sha256").update(verifier).digest("base64url");
  const now = options.now ?? Date.now;
  const sleep = options.sleep ?? ((milliseconds: number, signal?: AbortSignal) => delay(milliseconds, undefined, { signal }));
  const wait = async (milliseconds: number): Promise<void> => {
    if (options.signal?.aborted) cancelled(options.signal);
    try {
      await sleep(milliseconds, options.signal);
    } catch {
      cancelled(options.signal);
    }
  };
  const intervalMs = options.pollIntervalMs ?? POLL_INTERVAL_MS;
  const origin = resolveConsoleOrigin(options.consoleOrigin);
  const process = await startSignIn(challenge, options, now, origin);

  if (options.onAuth) {
    options.onAuth({
      url: process.signInUrl,
      instructions: "Sign in with your Mistral account, approve Mistral Vibe, then return here.",
    });
  } else {
    options.onProgress?.(`Approve Mistral Vibe at ${process.signInUrl}`);
  }
  options.onProgress?.("Waiting for Mistral sign-in to complete...");

  let failures = 0;
  while (now() < process.expiresAtMs) {
    if (options.signal?.aborted) cancelled(options.signal);
    let result: Awaited<ReturnType<typeof pollOnce>>;
    try {
      result = await pollOnce(process, options, now);
    } catch (error) {
      if (options.signal?.aborted) cancelled(options.signal);
      if (error instanceof Error && error.message === "transient") {
        failures += 1;
        if (failures >= MAX_CONSECUTIVE_POLL_FAILURES) {
          throw new Error("Mistral sign-in status stayed unavailable; run /login again");
        }
        const remaining = process.expiresAtMs - now();
        if (remaining <= 0) break;
        await wait(Math.min(intervalMs, remaining));
        continue;
      }
      throw error;
    }

    failures = 0;
    if (result.status === "complete") {
      options.onProgress?.("Exchanging sign-in for a Mistral API key...");
      return exchange(process, result.exchangeToken, verifier, options, origin);
    }
    const waitMs = result.status === "retry" ? result.waitMs : intervalMs;
    const remaining = process.expiresAtMs - now();
    if (remaining <= 0) break;
    await wait(Math.min(waitMs, remaining));
  }

  throw new Error("Mistral sign-in expired; run /login again");
}
