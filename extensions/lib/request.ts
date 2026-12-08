/**
 * Per-call request shaping that `compat.extraBody` cannot express.
 *
 * OMP merges `extraBody` into every request, so those fields are identical for
 * the whole process. The CLI varies them per call — `message_id` grows with
 * each user turn, `call_type` flips on tool round trips (docs/protocol/requests.md),
 * `reasoning_effort` follows the model's own levels and `session_id` is the
 * editor session. This module rewrites exactly those fields as the request
 * leaves. The transcript decides the turn: OMP's `turn_start` fires per model
 * call, not per user turn, so counting user messages is the reliable boundary.
 */

import { createHash } from "node:crypto";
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
 * Mirror the CLI: the current turn's id and call type when a turn is open,
 * else a stable per-session fallback derived from the transcript.
 *
 * `billingMetadata` is the request's own block, read before caller payload
 * hooks. It keeps the seat identity when a replacement payload omits it, so
 * the API cannot silently bill the API allowance instead. Replacement fields
 * still win, except the marker that selects the seat.
 */
export function shapeRequestBody(
  payload: unknown,
  sessionId: string,
  level?: string,
  reasoning?: readonly string[],
  billingMetadata?: Record<string, unknown>,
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
  const turn = turnFieldsFor(messages, sessionId);
  if (privacyMode() === "strict") {
    for (const field of MACHINE_FIELDS) delete metadata[field];
  }
  const shaped: ChatPayload = { ...body, metadata: { ...metadata, ...turn, session_id: sessionId } };
  // Vibe sends parallel_tool_calls only with tools, and sends neither of these
  // host-side cache/usage hints.
  if (!Array.isArray(shaped.tools) || shaped.tools.length === 0) delete shaped.parallel_tool_calls;
  delete shaped.prompt_cache_key;
  delete shaped.stream_options;
  // The CLI sends temperature 1 on every Mistral call; OMP leaves it unset.
  if (shaped.temperature === undefined) shaped.temperature = 1;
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

/** The transcript is the turn boundary: user-message count and the last role. */
function turnFieldsFor(messages: ChatMessage[], sessionId: string) {
  const turns = Math.max(1, messages.filter((message) => message?.role === "user").length);
  const id = createHash("sha256").update(`${sessionId}:${turns}`).digest("hex").slice(0, 32);
  return {
    message_id: `user-turn-${id}-${turns}`,
    call_type:
      messages.at(-1)?.role === "user" ? ("main_call" as const) : ("secondary_call" as const),
  };
}
