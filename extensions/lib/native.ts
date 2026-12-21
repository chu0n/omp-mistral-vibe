import type {
  AssistantMessage,
  AssistantMessageEvent,
  AssistantMessageEventStream,
  ProviderHooks,
  RawSseEvent,
} from "@oh-my-pi/pi-ai";
import type { streamOpenAICompletions } from "@oh-my-pi/pi-ai/providers/register-builtins";
import { API_KEY_ACCOUNT_PREFIX, cachedAudienceForAccess, planHeaders, tenantForAccess } from "./plan.js";
import { assertOidcDestination } from "./oidc.mjs";
import { planSessionId } from "./provider.js";
import { billingMetadataOf, shapeRequestBody, userTurnId } from "./request.js";

interface SseFacts {
  sawUsage: boolean;
  sawFinish: boolean;
  sawDone: boolean;
}

/** Both host counters must be reported; `total_tokens` alone is not a bill. */
const USAGE_COUNTERS = ["prompt_tokens", "completion_tokens"] as const;

/**
 * A usage frame is known only when it carries both counters: a total-only or
 * partial object leaves the other host counter defaulted, so it reports
 * nothing. Zero is a valid count.
 */
function reportedUsage(value: unknown): boolean {
  if (!value || typeof value !== "object") return false;
  return USAGE_COUNTERS.every((name) => {
    if (!(name in value)) return false;
    const count = value[name];
    return typeof count === "number" && Number.isFinite(count) && count >= 0;
  });
}

/**
 * Diagnostic observation only: notes a usage frame, a finish reason and
 * `[DONE]`. It never stores frame text, so no transcript is retained.
 */
function observeSse(event: RawSseEvent, facts: SseFacts): void {
  const data = event.data;
  if (data.trim() === "[DONE]") {
    facts.sawDone = true;
    return;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(data);
  } catch {
    return;
  }
  if (!parsed || typeof parsed !== "object") return;
  // The host replaces its usage only for a truthy usage object, so the marker
  // follows the same replacement: a later partial object unsets an earlier one.
  if ("usage" in parsed && parsed.usage && typeof parsed.usage === "object") {
    facts.sawUsage = reportedUsage(parsed.usage);
  }
  const choices = "choices" in parsed ? parsed.choices : undefined;
  const first = Array.isArray(choices) ? choices[0] : undefined;
  if (first && typeof first === "object" && "finish_reason" in first && first.finish_reason) {
    facts.sawFinish = true;
  }
}

/** Facts describe one HTTP attempt; a retry response starts a new attempt. */
function resetSse(facts: SseFacts): void {
  facts.sawUsage = false;
  facts.sawFinish = false;
  facts.sawDone = false;
}

/**
 * Preserve native error classification and stream events. Repair missing
 * usage and truncated success, and give a rejected OIDC bearer a sign-in hint.
 */
function forwardNative(
  inner: AssistantMessageEventStream,
  facts: SseFacts,
  createEventStream: () => AssistantMessageEventStream,
  usesOidc: boolean,
): AssistantMessageEventStream {
  const outer = createEventStream();
  void (async () => {
    let terminal: AssistantMessageEvent | undefined;
    try {
      for await (const event of inner) {
        if (event.type === "done" || event.type === "error") {
          terminal = event;
          break;
        }
        outer.push(event);
        if (outer.done) return;
      }
      const result: AssistantMessage = await inner.result();
      if (terminal?.type === "done" && !facts.sawFinish && !facts.sawDone) {
        result.stopReason = "error";
        result.errorMessage = "stream closed before finish_reason or [DONE]";
        if (!outer.done) {
          outer.push({ type: "error", reason: "error", error: result });
          outer.end();
        }
        return;
      }
      // Counts stay as reported; the flag only says they are unknown.
      if (terminal?.type === "done" && !facts.sawUsage) result.usage.tokensMissing = true;
      if (!outer.done) {
        if (usesOidc && terminal?.type === "error" && terminal.error.errorStatus === 401) {
          terminal.error.errorMessage = "Vibe account sign-in was rejected (HTTP 401). If recovery fails, run /login mistral-vibe again.";
        }
        if (terminal) outer.push(terminal);
        else outer.end(result);
      }
    } catch (error) {
      if (!outer.done) outer.fail(error);
    }
  })();
  return outer;
}

/** Public OMP extension flag spelling, resolved by the host after argv parsing. */
export const MAX_TOKENS_FLAG = "mistral-vibe-max-tokens";
const MAX_TOKENS_ERROR = `--${MAX_TOKENS_FLAG} must be a positive integer`;

/**
 * The optional explicit CLI output cap. Absent stays undefined; anything that
 * is not a positive safe integer fails with one fixed message that never
 * echoes the rejected input.
 */
function cliMaxTokens(value: boolean | string | undefined): number | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "string" || !/^[0-9]+$/.test(value)) throw new Error(MAX_TOKENS_ERROR);
  const cap = Number(value);
  if (!Number.isSafeInteger(cap) || cap <= 0) throw new Error(MAX_TOKENS_ERROR);
  return cap;
}

/**
 * Shape billing requests while retaining the host's guarded native stream.
 * `readFlag` reads the public extension flag at request time; a cap compares
 * against a smaller explicit per-call cap, and never overrides one.
 */
export function createPlanStream(
  nativeStream: typeof streamOpenAICompletions,
  createEventStream: () => AssistantMessageEventStream,
  readFlag: () => boolean | string | undefined = () => undefined,
): NonNullable<ProviderHooks["stream"]> {
  return (model, context, options) => {
    const tenant = options.apiKey ? tenantForAccess(options.apiKey, options.oauthIdentity) : undefined;
    const audience = options.apiKey ? cachedAudienceForAccess(options.apiKey, options.oauthIdentity, tenant) : undefined;
    const accountId = options.oauthIdentity?.accountId;
    if (accountId && !accountId.startsWith(API_KEY_ACCOUNT_PREFIX) && (!tenant?.organizationId || !tenant.workspaceId || !audience)) {
      throw new Error("Mistral Vibe workspace unavailable. Run /login mistral-vibe again.");
    }
    if (audience) assertOidcDestination(model.baseUrl, audience);
    // The row's own ladder: discovery for another credential must not change
    // an in-flight request's effort clamp.
    const compat = model.compatConfig;
    const reasoning = model.thinking
      ? [
        ...(compat?.reasoningDisableMode === "none-effort" ? ["none"] : []),
        ...model.thinking.efforts,
      ]
      : undefined;
    const nativeOptions: NonNullable<Parameters<typeof nativeStream>[2]> = options;
    const callerExplicit = nativeOptions.maxTokensExplicit ?? options.maxTokens !== undefined;
    const cliCap = cliMaxTokens(readFlag());
    // An explicit per-call cap is the caller's own limit; a CLI cap may lower
    // it but never raise it. With no per-call cap the CLI cap is the only one.
    const callerCap = callerExplicit ? options.maxTokens : undefined;
    const requestedCap = cliCap === undefined
      ? callerCap
      : callerCap === undefined
        ? cliCap
        : Math.min(callerCap, cliCap);
    const explicitMaxTokens = requestedCap !== undefined;
    const requestSessionId = options.sessionId ?? planSessionId();
    // Once per request: a transport retry replays this body and keeps the id.
    const messageId = userTurnId(context.messages, requestSessionId);
    const headers: Record<string, string> = { ...model.headers, ...options.headers };
    for (const name in headers) {
      switch (name.toLowerCase()) {
        case "authorization":
        case "x-external-organization-id":
        case "x-external-workspace-id":
        case "x-affinity":
          delete headers[name];
          break;
      }
    }
    if (tenant) Object.assign(headers, planHeaders(tenant));
    // Vibe's affinity is the session id, so a resumed session keeps its cache
    // bucket. An implicit ceiling is never sent; an explicit caller cap is.
    headers["x-affinity"] = requestSessionId;
    const nativeModel = {
      ...model,
      headers,
      maxTokens: explicitMaxTokens ? requestedCap : null,
      omitMaxOutputTokens: model.omitMaxOutputTokens || !explicitMaxTokens,
    } as Parameters<typeof nativeStream>[0];
    const sse: SseFacts = { sawUsage: false, sawFinish: false, sawDone: false };
    const inner = nativeStream(nativeModel, context, {
      ...options,
      ...(explicitMaxTokens ? { maxTokens: requestedCap, maxTokensExplicit: true } : {}),
      headers,
      onResponse: (response, responseModel, signal) => {
        // Each received response is a new attempt; earlier attempts' frames
        // must not bless this one.
        resetSse(sse);
        return options.onResponse?.(response, responseModel, signal);
      },
      onSseEvent: (event, eventModel) => {
        options.onSseEvent?.(event, eventModel);
        observeSse(event, sse);
      },
      onPayload: async (payload, requestModel, signal) => {
        // OMP merges extraBody last, but the catalogue value is only a default.
        if (compat?.extraBody?.temperature !== undefined && options.temperature !== undefined &&
          payload !== null && typeof payload === "object" && "temperature" in payload) {
          payload.temperature = options.temperature;
        }
        // Snapshot before the caller hook: its replacement cannot erase the
        // plan request's own seat-billing identity.
        const billingMetadata = billingMetadataOf(payload);
        const replaced = await options.onPayload?.(payload, requestModel, signal);
        const shaped = shapeRequestBody(
          replaced === undefined ? payload : replaced,
          requestSessionId,
          undefined,
          reasoning,
          billingMetadata,
          messageId,
        );
        if (compat?.samplingParameters?.length === 0 && shaped && typeof shaped === "object") {
          const body = shaped as Record<string, unknown>;
          delete body.temperature;
          delete body.top_p;
        }
        return shaped;
      },
    });
    return forwardNative(inner, sse, createEventStream, tenant !== undefined);
  };
}
