import type { ProviderHooks } from "@oh-my-pi/pi-ai/provider-hooks";
import type { streamOpenAICompletions } from "@oh-my-pi/pi-ai/providers/register-builtins";
import { planHeaders, tenantForAccess } from "./plan.js";
import { planSessionId } from "./provider.js";
import { billingMetadataOf, shapeRequestBody } from "./request.js";

/** Shape billing requests while retaining the host's guarded native stream. */
export function createPlanStream(nativeStream: typeof streamOpenAICompletions): NonNullable<ProviderHooks["stream"]> {
  return (model, context, options) => {
    const tenant = options.apiKey ? tenantForAccess(options.apiKey) : undefined;
    // The row's own ladder: discovery for another credential must not change
    // an in-flight request's effort clamp.
    const compat = (model as { compatConfig?: { reasoningDisableMode?: string } }).compatConfig;
    const reasoning = model.thinking
      ? [
          ...(compat?.reasoningDisableMode === "none-effort" ? ["none"] : []),
          ...model.thinking.efforts,
        ]
      : undefined;
    const nativeOptions: NonNullable<Parameters<typeof nativeStream>[2]> = options;
    const explicitMaxTokens = nativeOptions.maxTokensExplicit ?? options.maxTokens !== undefined;
    const requestSessionId = options.sessionId ?? planSessionId();
    const headers: Record<string, string> = { ...model.headers, ...options.headers };
    for (const name of Object.keys(headers)) {
      if (["x-external-organization-id", "x-external-workspace-id"].includes(name.toLowerCase())) delete headers[name];
    }
    if (tenant) Object.assign(headers, planHeaders(tenant));
    // Vibe's affinity is the session id, so a resumed session keeps its cache
    // bucket. An implicit ceiling is never sent; an explicit caller cap is.
    headers["x-affinity"] = requestSessionId;
    const nativeModel = {
      ...model,
      headers,
      maxTokens: explicitMaxTokens ? options.maxTokens ?? null : null,
      omitMaxOutputTokens: model.omitMaxOutputTokens || !explicitMaxTokens,
    } as Parameters<typeof nativeStream>[0];
    return nativeStream(nativeModel, context, {
      ...options,
      headers,
      onPayload: async (payload, requestModel, signal) => {
        // Snapshot before the caller hook: its replacement cannot erase the
        // plan request's own seat-billing identity.
        const billingMetadata = billingMetadataOf(payload);
        const replaced = await options.onPayload?.(payload, requestModel, signal);
        return shapeRequestBody(
          replaced === undefined ? payload : replaced,
          requestSessionId,
          undefined,
          reasoning,
          billingMetadata,
        );
      },
    });
  };
}
