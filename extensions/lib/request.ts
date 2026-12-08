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
  metadata?: Record<string, unknown>;
  thinking?: string;
  reasoning_effort?: string;
  [key: string]: unknown;
}

/** The marker only this plugin sets, so OMP's other providers are untouched. */
function isPlanRequest(body: ChatPayload): boolean {
  return body.metadata?.client_name === "vibe_client";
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
 */
export function shapeRequestBody(
  payload: unknown,
  sessionId: string,
  level?: string,
  reasoning?: readonly string[],
): unknown {
  if (!payload || typeof payload !== "object") return payload;
  const body = payload as ChatPayload;
  if (!isPlanRequest(body)) return payload;
  const messages = Array.isArray(body.messages) ? body.messages : [];
  // Mistral's assistant schema carries content, prefix, role and tool_calls;
  // OpenAI's reasoning_content is extra_forbidden and would fail the turn.
  for (const message of messages) {
    if (message && typeof message === "object") delete message.reasoning_content;
  }
  const turn = turnFieldsFor(messages, sessionId);
  const metadata: Record<string, unknown> = {
    ...body.metadata,
    ...turn,
    session_id: sessionId,
  };
  if (privacyMode() === "strict") {
    for (const field of MACHINE_FIELDS) delete metadata[field];
  }
  const shaped: ChatPayload = { ...body, metadata };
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
