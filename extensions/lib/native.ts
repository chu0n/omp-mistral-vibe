import type { ProviderHooks } from "@oh-my-pi/pi-ai/provider-hooks";
import type { streamOpenAICompletions } from "@oh-my-pi/pi-ai/providers/register-builtins";
import { planHeaders, tenantForAccess } from "./plan.js";
import { planSessionId } from "./provider.js";
import { billingMetadataOf, shapeRequestBody } from "./request.js";
import { isPolicyOutputBudget } from "./catalog.js";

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
    const policyOutputBudget = isPolicyOutputBudget(model.id, model.maxTokens);
    const headers = { ...model.headers, ...options.headers };
    for (const name of Object.keys(headers)) {
      if (["x-external-organization-id", "x-external-workspace-id"].includes(name.toLowerCase())) delete headers[name];
    }
    if (tenant) Object.assign(headers, planHeaders(tenant));
    // Clear only synthetic ceilings; native omission runs before caller payload hooks.
    // A published cap is the vendor's, not OMP's generic OpenAI ceiling.
    const requestCompat = model.compat as Record<string, unknown> | undefined;
    const nativeModel = {
      ...model,
      headers,
      maxTokens: policyOutputBudget ? null : model.maxTokens,
      omitMaxOutputTokens: policyOutputBudget
        ? model.omitMaxOutputTokens || !explicitMaxTokens
        : model.omitMaxOutputTokens,
      ...(requestCompat && !policyOutputBudget
        ? { compat: { ...requestCompat, clampOutputToModelMax: true } }
        : {}),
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
          options.sessionId ?? planSessionId(),
          undefined,
          reasoning,
          billingMetadata,
        );
      },
    });
  };
}
