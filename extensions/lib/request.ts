/**
 * Per-call request shaping that `compat.extraBody` cannot express.
 *
 * OMP merges `extraBody` into every request, so those fields are identical for
 * the whole process. The CLI varies them per call — `message_id` follows the
 * newest user message, `call_type` flips on tool round trips (docs/protocol.md),
 * `reasoning_effort` follows the model's own levels and `session_id` is the
 * editor session. This module rewrites exactly those fields as the request
 * leaves. The transcript decides the turn: OMP's `turn_start` fires per model
 * call, not per user turn, so the latest user message is the reliable boundary.
 */

import { createHash, randomUUID, type Hash } from "node:crypto";
import { effortForLadder, thinkingFor } from "./catalog.js";

interface ChatMessage {
  role?: string;
  /** OpenAI's replay field; Mistral's strict schema rejects it with 422. */
  reasoning_content?: unknown;
  [key: string]: unknown;
}

interface ChatPayload {
  model?: string;
  messages?: ChatMessage[];
  metadata?: unknown;
  thinking?: string;
  reasoning_effort?: string;
  [key: string]: unknown;
}

interface IdentityMessage {
  role?: string;
  timestamp?: number;
  content?: unknown;
}

/** Length-tagged block boundaries keep `["ab","c"]` distinct from `["a","bc"]`. */
function appendText(hash: Hash, text: string): void {
  hash.update("\u0001");
  hash.update(String(text.length));
  hash.update(":");
  hash.update(text);
}

function appendImage(hash: Hash, mimeType: string, data: string): void {
  hash.update("\u0002");
  hash.update(mimeType);
  hash.update("\u0000");
  hash.update(String(data.length));
  hash.update(":");
  hash.update(data);
}

/**
 * Turn identity from the public transcript: the newest user message's
 * timestamp and content, scoped to the session. A content-free context gets a
 * fresh identity; call it once per request so a transport retry keeps it.
 */
export function userTurnId(messages: readonly IdentityMessage[], sessionId: string): string {
  let last: IdentityMessage | undefined;
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index];
    if (message?.role === "user") {
      last = message;
      break;
    }
  }
  if (!last) return `user-turn-${randomUUID().replaceAll("-", "")}`;
  const hash = createHash("sha256");
  hash.update(sessionId);
  hash.update("\u0000");
  hash.update(String(last.timestamp ?? ""));
  const content = last.content;
  if (typeof content === "string") {
    appendText(hash, content);
  } else if (Array.isArray(content)) {
    for (const part of content) {
      if (!part || typeof part !== "object" || !("type" in part)) continue;
      if (part.type === "text") appendText(hash, "text" in part && typeof part.text === "string" ? part.text : "");
      else if (part.type === "image") {
        const mimeType = "mimeType" in part && typeof part.mimeType === "string" ? part.mimeType : "";
        const data = "data" in part && typeof part.data === "string" ? part.data : "";
        appendImage(hash, mimeType, data);
      }
    }
  }
  return `user-turn-${hash.digest("hex").slice(0, 32)}`;
}

/** Metadata reaches the wire as a JSON object or not at all. */
function metadataObject(value: unknown): Record<string, unknown> | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

/**
 * The plan request's own billing block, snapshotted before caller payload hooks.
 * The provider stream is plan-scoped, so this block keeps the seat identity.
 */
export function billingMetadataOf(payload: unknown): Record<string, unknown> | undefined {
  const metadata = metadataObject((payload as ChatPayload | null | undefined)?.metadata);
  return metadata ? { ...metadata } : undefined;
}

/** Machine fields the CLI sends; strict mode drops them before they leave. */
const MACHINE_FIELDS = ["os", "arch", "os_version", "terminal_emulator"] as const;

/** `MISTRAL_VIBE_PRIVACY=strict` keeps the billing block, drops the fingerprint. */
export function privacyMode(): "strict" | "full" {
  return process.env.MISTRAL_VIBE_PRIVACY?.trim().toLowerCase() === "strict" ? "strict" : "full";
}

/**
 * Mirror the CLI: the turn's id and call type.
 *
 * `billingMetadata` is the request's own block, read before caller payload
 * hooks. It keeps the seat identity when a replacement payload omits it, so
 * the API cannot silently bill the API allowance instead. Replacement fields
 * still win, except the marker that selects the seat.
 *
 * `messageId` is the identity `userTurnId` derived from the transcript. A
 * direct caller without one gets a fresh request identity.
 */
export function shapeRequestBody(
  payload: unknown,
  sessionId: string,
  level?: string,
  reasoning?: readonly string[],
  billingMetadata?: Record<string, unknown>,
  messageId?: string,
): unknown {
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) return payload;
  const body = payload as ChatPayload;
  const carried = billingMetadata ?? {};
  const metadata: Record<string, unknown> = {
    ...carried,
    ...metadataObject(body.metadata),
  };
  if (carried.client_name === "vibe_client") {
    metadata.client_name = "vibe_client";
    if (carried.call_source !== undefined) metadata.call_source = carried.call_source;
  }
  if (metadata.client_name !== "vibe_client") return payload;
  const messages = Array.isArray(body.messages) ? body.messages : [];
  // Mistral's assistant schema carries content, prefix, role and tool_calls;
  // OpenAI's reasoning_content is extra_forbidden and would fail the turn.
  for (const message of messages) {
    if (message && typeof message === "object") delete message.reasoning_content;
  }
  const turn = turnFieldsFor(messages, messageId);
  if (privacyMode() === "strict") {
    for (const field of MACHINE_FIELDS) delete metadata[field];
  }
  const shaped: ChatPayload = { ...body, metadata: { ...metadata, ...turn, session_id: sessionId } };
  // Vibe 3.2.4 sends neither parallel_tool_calls (not even with 13 tools) nor
  // prompt_cache_key. It does ask for the stream's usage chunk, so OMP's own
  // usage accounting has the numbers the CLI reports.
  delete shaped.parallel_tool_calls;
  delete shaped.prompt_cache_key;
  if (shaped.stream_options === undefined) shaped.stream_options = { include_usage: true };
  // The host owns sampling: its -1 setting means provider default, which is an
  // omitted field. Fill top_p only for an omitted/nil value under greedy
  // sampling; an explicit host top_p stays the caller's choice.
  if (shaped.temperature === 0 && shaped.top_p == null) shaped.top_p = 1;
  // The vendor's strict schema rejects these OpenAI extensions with HTTP 400,
  // so a host sampling setting would fail every turn until they are removed.
  delete shaped.min_p;
  delete shaped.repetition_penalty;
  // Mistral's Chat Completions field is OpenAI's reasoning_effort; a `thinking`
  // field is rejected with 422 extra_forbidden.
  delete shaped.thinking;
  const effort = reasoning
    ? effortForLadder(reasoning, body.reasoning_effort ?? level ?? "off")
    : thinkingFor(body.model ?? "", body.reasoning_effort ?? level ?? "off");
  if (effort === undefined) delete shaped.reasoning_effort;
  else shaped.reasoning_effort = effort;
  return shaped;
}

/** The newest user message is the turn boundary; the last role is the call type. */
function turnFieldsFor(messages: ChatMessage[], messageId?: string) {
  return {
    message_id: messageId ?? `user-turn-${randomUUID().replaceAll("-", "")}`,
    call_type:
      messages.at(-1)?.role === "user" ? ("main_call" as const) : ("secondary_call" as const),
  };
}
