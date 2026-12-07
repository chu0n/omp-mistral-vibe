import type { ProviderHooks } from "@oh-my-pi/pi-ai/provider-hooks";
import type { streamOpenAICompletions } from "@oh-my-pi/pi-ai/providers/openai-completions";
import { planHeaders, tenantForAccess } from "./plan.js";
import { planSessionId } from "./provider.js";
import { shapeRequestBody } from "./request.js";

/** Keep native transport/retries; own only billing shape and selected-credential headers. */
export function createPlanStream(nativeStream: typeof streamOpenAICompletions): NonNullable<ProviderHooks["stream"]> {
  return (model, context, options) => {
    const tenant = options.apiKey ? tenantForAccess(options.apiKey) : undefined;
    const headers = { ...model.headers, ...options.headers };
    for (const name of Object.keys(headers)) {
      if (["x-external-organization-id", "x-external-workspace-id"].includes(name.toLowerCase())) delete headers[name];
    }
    if (tenant) Object.assign(headers, planHeaders(tenant));
    return nativeStream({ ...model, headers } as Parameters<typeof nativeStream>[0], context, {
      ...options,
      headers,
      onPayload: async (payload, requestModel, signal) => {
        const replaced = await options.onPayload?.(payload, requestModel, signal);
        return shapeRequestBody(replaced === undefined ? payload : replaced, options.sessionId ?? planSessionId());
      },
    });
  };
}
