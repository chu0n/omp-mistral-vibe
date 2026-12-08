/**
 * The six seat models, mirrored from `extensions/lib/provider.ts`.
 *
 * These reviewed rows are enrichment and the failure policy, not live
 * membership: the server's roster replaces them with the live catalogue when a
 * fetch succeeds. Prices and output caps have no vendor-catalogue field.
 */

export const CATALOG_CREATED = 1_700_000_000;
const DEFAULT_MAX_OUTPUT = 32_000;

export const CATALOG = [
  {
    id: 'mistral-large-4-0',
    name: 'Mistral Large 4',
    contextWindow: 1_048_576,
    vision: true,
    maxOutput: undefined,
    reasoning: ['low', 'medium', 'high'],
    pricing: { input: 0.7, output: 2.1, cache_read: 0.07, cache_write: 0 },
  },
  {
    id: 'mistral-medium-latest',
    name: 'Mistral Medium 3.5 (deprecated)',
    contextWindow: 262_144,
    vision: true,
    maxOutput: undefined,
    reasoning: ['none', 'high'],
    pricing: { input: 1.5, output: 7.5, cache_read: 0.15, cache_write: 0 },
  },
  {
    id: 'zai-glm-5-3',
    name: 'GLM 5.3 (Mistral Hosted)',
    contextWindow: 1_048_576,
    vision: false,
    maxOutput: 128_000,
    reasoning: ['low', 'high', 'max'],
    pricing: { input: 1.4, output: 4.4, cache_read: 0.14, cache_write: 0 },
  },
  {
    id: 'zai-glm-5-3-flash',
    name: 'GLM 5.3 Flash',
    contextWindow: 1_048_576,
    vision: true,
    maxOutput: 128_000,
    reasoning: ['low', 'high', 'max'],
    pricing: { input: 0.15, output: 0.5, cache_read: 0.03, cache_write: 0 },
  },
  {
    id: 'zai-glm-5-3-flash-vibe-free',
    name: 'GLM 5.3 Flash (Vibe free)',
    contextWindow: 262_144,
    vision: true,
    maxOutput: undefined,
    reasoning: ['low', 'high', 'max'],
    pricing: { input: 0, output: 0, cache_read: 0, cache_write: 0 },
  },
  {
    id: 'deepseek-v4-1-flash-1017',
    name: 'DeepSeek V4.1 Flash',
    contextWindow: 1_048_576,
    vision: true,
    maxOutput: 128_000,
    reasoning: ['none', 'low', 'high', 'max'],
    pricing: { input: 0.3, output: 1.2, cache_read: 0.007, cache_write: 0 },
  },
];

export const MODEL_IDS = CATALOG.map((model) => model.id);

/** Common names from Mistral's public catalogue and from provider selectors. */
const MODEL_ALIASES = new Map([
  ['mistral-large', 'mistral-large-4-0'],
  ['mistral-large-4', 'mistral-large-4-0'],
  ['mistral-large-latest', 'mistral-large-4-0'],
  ['mistral-medium', 'mistral-medium-latest'],
  ['mistral-medium-3-5', 'mistral-medium-latest'],
  ['mistral-medium-3.5', 'mistral-medium-latest'],
  ['glm-5-3', 'zai-glm-5-3'],
  ['glm-5.3', 'zai-glm-5-3'],
  ['glm-5-3-flash', 'zai-glm-5-3-flash'],
  ['glm-5.3-flash', 'zai-glm-5-3-flash'],
  ['deepseek-v4-1-flash', 'deepseek-v4-1-flash-1017'],
  ['deepseek-v4.1-flash', 'deepseek-v4-1-flash-1017'],
]);

/**
 * The output cap a request may send. A reviewed row without a vendor ceiling
 * keeps the CLI's defensive 32k policy; a live row with no reviewed price has
 * no cap to assert, so the field is omitted rather than invented.
 */
export function effectiveMaxOutput(model) {
  if (!model) return undefined;
  if (model.maxOutput !== undefined) return model.maxOutput;
  return model.pricingStatus === 'unknown' ? undefined : DEFAULT_MAX_OUTPUT;
}

export function findModel(id, models = CATALOG) {
  if (typeof id !== 'string') return undefined;
  let needle = id.trim().toLowerCase();
  if (needle === '') return undefined;
  const slash = needle.lastIndexOf('/');
  if (slash > 0 && slash < needle.length - 1) needle = needle.slice(slash + 1);
  needle = MODEL_ALIASES.get(needle) ?? needle;
  return models.find((model) => model.id.toLowerCase() === needle);
}

export function modelEntry(model) {
  const maxOutput = effectiveMaxOutput(model);
  return {
    id: model.id,
    object: 'model',
    created: CATALOG_CREATED,
    owned_by: 'mistralai',
    type: 'chat',
    context_length: model.contextWindow,
    max_context_length: model.contextWindow,
    ...(maxOutput !== undefined ? { max_output_tokens: maxOutput } : {}),
    capabilities: {
      completion_chat: true,
      function_calling: true,
      vision: model.vision,
    },
    reasoning_effort: [...model.reasoning],
    pricing: model.pricing ? { ...model.pricing, unit: 'usd_per_million_tokens' } : null,
    pricing_status: model.pricingStatus,
  };
}

export function modelPayload(model) {
  return modelEntry(model);
}

export function modelListPayload(models = CATALOG) {
  return { object: 'list', data: models.map(modelEntry) };
}

const ANTHROPIC_CREATED_AT = new Date(CATALOG_CREATED * 1000).toISOString();

/** An Anthropic ModelInfo object; capabilities are omitted as unknown. */
export function anthropicModelPayload(model) {
  const maxOutput = effectiveMaxOutput(model);
  return {
    type: 'model',
    id: model.id,
    display_name: model.name,
    created_at: ANTHROPIC_CREATED_AT,
    capabilities: null,
    deprecated_at: null,
    lifecycle: 'active',
    line: null,
    max_input_tokens: model.contextWindow,
    ...(maxOutput !== undefined ? { max_tokens: maxOutput } : {}),
    retires_at: null,
  };
}

export function anthropicModelListPayload(models = CATALOG) {
  const data = models.map(anthropicModelPayload);
  return {
    data,
    has_more: false,
    first_id: data[0]?.id ?? null,
    last_id: data.at(-1)?.id ?? null,
  };
}
