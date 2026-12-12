/**
 * Dialect adapters for clients that do not speak OpenAI Chat Completions.
 *
 * The upstream contract stays the same: every dialect is converted to the one
 * allowlisted chat body that `shape.mjs` builds. Responses and Anthropic
 * clients therefore inherit the Vibe seat shape, streaming, and error mapping
 * without a second upstream path.
 */

import { randomBytes } from 'node:crypto';

export class CompatError extends Error {
  constructor(message, { code = 'invalid_request', param = null, status = 400 } = {}) {
    super(message);
    this.name = 'CompatError';
    this.code = code;
    this.param = param;
    this.status = status;
  }
}

function isObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function itemId(prefix) {
  return `${prefix}_${randomBytes(12).toString('hex')}`;
}

function requireArray(value, param) {
  if (!Array.isArray(value)) throw new CompatError(`${param} must be an array.`, { param });
  return value;
}

/* ------------------------------------------------------------------ */
/* OpenAI Responses request -> Chat Completions                        */
/* ------------------------------------------------------------------ */

function responsesText(value) {
  if (typeof value === 'string') return value;
  if (!Array.isArray(value)) return '';
  return value
    .filter((part) => part && (part.type === 'input_text' || part.type === 'output_text' || part.type === 'text'))
    .map((part) => (typeof part.text === 'string' ? part.text : ''))
    .join('');
}

function responsesImageUrl(part) {
  const raw = part.image_url ?? part.url;
  if (typeof raw === 'string') return raw;
  if (isObject(raw) && typeof raw.url === 'string') return raw.url;
  return undefined;
}

function responsesContentToChat(content, index) {
  if (typeof content === 'string') return content;
  if (content === null || content === undefined) return '';
  if (!Array.isArray(content)) {
    throw new CompatError(`input[${index}].content must be a string or an array.`, { param: `input[${index}].content` });
  }

  const parts = [];
  for (const part of content) {
    if (!isObject(part)) {
      throw new CompatError(`input[${index}] content parts must be objects.`, { param: `input[${index}].content` });
    }
    if (part.type === 'input_text' || part.type === 'output_text' || part.type === 'text') {
      parts.push({ type: 'text', text: typeof part.text === 'string' ? part.text : '' });
    } else if (part.type === 'input_image') {
      const url = responsesImageUrl(part);
      if (!url) throw new CompatError(`input[${index}] has an image without a URL.`, { param: `input[${index}].content` });
      parts.push({ type: 'image_url', image_url: { url } });
    } else if (part.type === 'input_file') {
      throw new CompatError('File inputs are not supported by this proxy.', { code: 'unsupported_parameter', param: `input[${index}].content` });
    } else {
      throw new CompatError(`input[${index}] content part '${String(part.type)}' is not supported by this proxy.`, {
        code: 'unsupported_parameter',
        param: `input[${index}].content`,
      });
    }
  }

  if (parts.every((part) => part.type === 'text')) return parts.map((part) => part.text).join('');
  return parts;
}

function responsesToolOutput(output, index) {
  if (typeof output === 'string') return output;
  if (Array.isArray(output)) {
    return output
      .map((part) => {
        if (typeof part === 'string') return part;
        if (isObject(part) && typeof part.text === 'string') return part.text;
        if (isObject(part) && typeof part.content === 'string') return part.content;
        return '';
      })
      .join('');
  }
  if (output === undefined || output === null) return '';
  return typeof output === 'object' ? JSON.stringify(output) : String(output);
}

function appendResponsesFunctionCall(messages, item) {
  const name = typeof item.name === 'string' ? item.name : '';
  if (name === '') throw new CompatError('A function_call item needs a name.', { param: 'input' });
  const call = {
    id: typeof item.call_id === 'string' ? item.call_id : typeof item.id === 'string' ? item.id : itemId('call'),
    type: 'function',
    function: {
      name,
      arguments: typeof item.arguments === 'string' ? item.arguments : JSON.stringify(item.arguments ?? {}),
    },
  };
  const last = messages.at(-1);
  if (last?.role === 'assistant' && Array.isArray(last.tool_calls) && last.content == null) {
    last.tool_calls.push(call);
    return;
  }
  messages.push({ role: 'assistant', content: null, tool_calls: [call] });
}

function responsesInputToMessages(input) {
  if (typeof input === 'string') return [{ role: 'user', content: input }];
  if (!Array.isArray(input)) {
    throw new CompatError('input must be a string or an array.', { param: 'input' });
  }

  const messages = [];
  input.forEach((item, index) => {
    if (typeof item === 'string') {
      messages.push({ role: 'user', content: item });
      return;
    }
    if (!isObject(item)) throw new CompatError(`input[${index}] must be an object.`, { param: `input[${index}]` });

    const type = item.type ?? 'message';
    if (type === 'message') {
      const role = item.role === 'developer' ? 'system' : item.role;
      if (typeof role !== 'string' || role === '') {
        throw new CompatError(`input[${index}].role is required.`, { param: `input[${index}].role` });
      }
      messages.push({ role, content: responsesContentToChat(item.content, index) });
      return;
    }
    if (type === 'function_call') {
      appendResponsesFunctionCall(messages, item);
      return;
    }
    if (type === 'function_call_output') {
      if (typeof item.call_id !== 'string' || item.call_id === '') {
        throw new CompatError(`input[${index}].call_id is required.`, { param: `input[${index}].call_id` });
      }
      messages.push({ role: 'tool', tool_call_id: item.call_id, content: responsesToolOutput(item.output, index) });
      return;
    }
    if (type === 'reasoning') return;
    if (type === 'item_reference') {
      throw new CompatError('item_reference needs server-side response state, which this proxy does not keep.', {
        code: 'unsupported_parameter',
        param: `input[${index}]`,
      });
    }
    throw new CompatError(`input[${index}].type '${String(type)}' is not supported.`, {
      code: 'unsupported_parameter',
      param: `input[${index}].type`,
    });
  });

  return messages;
}

function instructionsText(instructions) {
  if (typeof instructions === 'string') return instructions;
  if (Array.isArray(instructions)) {
    return instructions
      .map((item) => (isObject(item) ? responsesText(item.content ?? item.text) : ''))
      .filter(Boolean)
      .join('\n');
  }
  return '';
}

function responsesToolsToChat(tools) {
  return requireArray(tools, 'tools').map((tool, index) => {
    if (!isObject(tool)) throw new CompatError(`tools[${index}] must be an object.`, { param: `tools[${index}]` });
    if (tool.type !== undefined && tool.type !== 'function') {
      throw new CompatError(`Tool type '${String(tool.type)}' is not supported. Only function tools are proxied.`, {
        code: 'unsupported_parameter',
        param: `tools[${index}].type`,
      });
    }
    const fn = isObject(tool.function) ? tool.function : tool;
    if (typeof fn.name !== 'string' || fn.name === '') {
      throw new CompatError(`tools[${index}].name is required.`, { param: `tools[${index}].name` });
    }
    const out = { type: 'function', function: { name: fn.name, parameters: fn.parameters ?? { type: 'object', properties: {} } } };
    if (typeof fn.description === 'string') out.function.description = fn.description;
    if (typeof fn.strict === 'boolean') out.function.strict = fn.strict;
    return out;
  });
}

function responsesToolChoice(choice) {
  if (typeof choice === 'string') return choice;
  if (!isObject(choice)) return undefined;
  if (choice.type === 'function' && typeof choice.name === 'string') {
    return { type: 'function', function: { name: choice.name } };
  }
  if (choice.type === 'function' && isObject(choice.function) && typeof choice.function.name === 'string') {
    return { type: 'function', function: { name: choice.function.name } };
  }
  if (['auto', 'none', 'required'].includes(choice.type)) return choice.type;
  throw new CompatError(`tool_choice type '${String(choice.type)}' is not supported.`, {
    code: 'unsupported_parameter',
    param: 'tool_choice',
  });
}

/** Convert a Responses API body into the vetted Chat Completions body. */
export function responsesToChat(request) {
  if (!isObject(request)) throw new CompatError('The request body must be a JSON object.');
  if (request.background === true) {
    throw new CompatError('Background responses are not supported by this proxy.', {
      code: 'unsupported_parameter',
      param: 'background',
    });
  }
  if (request.previous_response_id !== undefined || request.conversation !== undefined) {
    throw new CompatError('previous_response_id and conversation need server-side state, which this proxy does not keep.', {
      code: 'unsupported_parameter',
      param: request.previous_response_id !== undefined ? 'previous_response_id' : 'conversation',
    });
  }

  const messages = responsesInputToMessages(request.input);
  const instructions = instructionsText(request.instructions);
  if (instructions !== '') messages.unshift({ role: 'system', content: instructions });
  if (messages.length === 0) {
    throw new CompatError('input must contain at least one message.', { param: 'input' });
  }

  const payload = {
    model: request.model,
    messages,
    stream: request.stream === true,
  };
  if (typeof request.temperature === 'number') payload.temperature = request.temperature;
  if (request.top_p !== undefined && request.top_p !== null) payload.top_p = request.top_p;
  if (Number.isInteger(request.max_output_tokens)) payload.max_tokens = request.max_output_tokens;
  if (isObject(request.reasoning) && typeof request.reasoning.effort === 'string') {
    payload.reasoning_effort = request.reasoning.effort;
  }
  if (typeof request.parallel_tool_calls === 'boolean') payload.parallel_tool_calls = request.parallel_tool_calls;
  if (Array.isArray(request.tools)) payload.tools = responsesToolsToChat(request.tools);
  if (request.tool_choice !== undefined) {
    const choice = responsesToolChoice(request.tool_choice);
    if (choice !== undefined) payload.tool_choice = choice;
  }
  if (isObject(request.text) && request.text.format !== undefined) {
    const format = request.text.format;
    if (isObject(format) && format.type !== 'text') {
      throw new CompatError('Structured text formats are not supported by this proxy.', {
        code: 'unsupported_parameter',
        param: 'text.format',
      });
    }
  }
  return payload;
}

/* ------------------------------------------------------------------ */
/* Anthropic Messages request -> Chat Completions                      */
/* ------------------------------------------------------------------ */

function anthropicText(content) {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content
    .filter((block) => block && block.type === 'text' && typeof block.text === 'string')
    .map((block) => block.text)
    .join('');
}

function anthropicImage(block, index) {
  const source = block.source;
  if (!isObject(source)) {
    throw new CompatError(`messages[${index}] image has no source.`, { param: `messages[${index}].content` });
  }
  if (source.type === 'base64' && typeof source.data === 'string') {
    const media = typeof source.media_type === 'string' ? source.media_type : 'image/png';
    return { type: 'image_url', image_url: { url: `data:${media};base64,${source.data}` } };
  }
  if (source.type === 'url' && typeof source.url === 'string') {
    return { type: 'image_url', image_url: { url: source.url } };
  }
  throw new CompatError('Only base64 and URL images are supported by this proxy.', {
    code: 'unsupported_parameter',
    param: `messages[${index}].content`,
  });
}

function anthropicToolResultText(content) {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return content === undefined ? '' : JSON.stringify(content);
  return content
    .map((block) => {
      if (typeof block === 'string') return block;
      if (isObject(block) && typeof block.text === 'string') return block.text;
      return '';
    })
    .join('');
}

function anthropicUserMessage(message, index) {
  const out = [];
  let parts = [];

  const flush = () => {
    if (parts.length === 0) return;
    const textOnly = parts.every((part) => part.type === 'text');
    out.push({ role: 'user', content: textOnly ? parts.map((part) => part.text).join('') : parts });
    parts = [];
  };

  if (typeof message.content === 'string') {
    return [{ role: 'user', content: message.content }];
  }
  const blocks = requireArray(message.content, `messages[${index}].content`);
  blocks.forEach((block, blockIndex) => {
    if (!isObject(block)) throw new CompatError(`messages[${index}].content[${blockIndex}] must be an object.`, {
      param: `messages[${index}].content[${blockIndex}]`,
    });
    if (block.type === 'text') {
      parts.push({ type: 'text', text: typeof block.text === 'string' ? block.text : '' });
    } else if (block.type === 'image') {
      parts.push(anthropicImage(block, index));
    } else if (block.type === 'tool_result') {
      flush();
      if (typeof block.tool_use_id !== 'string' || block.tool_use_id === '') {
        throw new CompatError(`messages[${index}] tool_result needs tool_use_id.`, {
          param: `messages[${index}].content[${blockIndex}].tool_use_id`,
        });
      }
      const text = anthropicToolResultText(block.content);
      out.push({ role: 'tool', tool_call_id: block.tool_use_id, content: block.is_error === true ? `[tool_error] ${text}` : text });
    } else if (block.type !== 'document') {
      throw new CompatError(`Content block '${String(block.type)}' is not supported by this proxy.`, {
        code: 'unsupported_parameter',
        param: `messages[${index}].content[${blockIndex}].type`,
      });
    } else {
      throw new CompatError('Document inputs are not supported by this proxy.', {
        code: 'unsupported_parameter',
        param: `messages[${index}].content[${blockIndex}].type`,
      });
    }
  });
  flush();
  return out;
}

function anthropicAssistantMessage(message, index) {
  if (typeof message.content === 'string') return [{ role: 'assistant', content: message.content }];
  const blocks = requireArray(message.content, `messages[${index}].content`);
  let text = '';
  const toolCalls = [];
  blocks.forEach((block, blockIndex) => {
    if (!isObject(block)) throw new CompatError(`messages[${index}].content[${blockIndex}] must be an object.`, {
      param: `messages[${index}].content[${blockIndex}]`,
    });
    if (block.type === 'text') {
      text += typeof block.text === 'string' ? block.text : '';
    } else if (block.type === 'tool_use') {
      if (typeof block.id !== 'string' || typeof block.name !== 'string') {
        throw new CompatError(`messages[${index}] tool_use needs id and name.`, {
          param: `messages[${index}].content[${blockIndex}]`,
        });
      }
      toolCalls.push({
        id: block.id,
        type: 'function',
        function: { name: block.name, arguments: JSON.stringify(block.input ?? {}) },
      });
    } else if (block.type !== 'thinking' && block.type !== 'redacted_thinking') {
      throw new CompatError(`Assistant block '${String(block.type)}' is not supported by this proxy.`, {
        code: 'unsupported_parameter',
        param: `messages[${index}].content[${blockIndex}].type`,
      });
    }
  });
  const out = { role: 'assistant', content: toolCalls.length > 0 && text === '' ? null : text };
  if (toolCalls.length > 0) out.tool_calls = toolCalls;
  return [out];
}

function anthropicToolsToChat(tools) {
  return requireArray(tools, 'tools').map((tool, index) => {
    if (!isObject(tool)) throw new CompatError(`tools[${index}] must be an object.`, { param: `tools[${index}]` });
    if (typeof tool.name !== 'string' || tool.name === '' || !isObject(tool.input_schema)) {
      if (tool.type !== undefined) {
        throw new CompatError(`Server tool '${String(tool.type)}' is not supported; only client tools are proxied.`, {
          code: 'unsupported_parameter',
          param: `tools[${index}].type`,
        });
      }
      throw new CompatError(`tools[${index}] needs name and input_schema.`, { param: `tools[${index}]` });
    }
    const out = { type: 'function', function: { name: tool.name, parameters: tool.input_schema } };
    if (typeof tool.description === 'string') out.function.description = tool.description;
    if (typeof tool.strict === 'boolean') out.function.strict = tool.strict;
    return out;
  });
}

function anthropicToolChoice(choice, payload) {
  if (!isObject(choice)) return;
  if (choice.disable_parallel_tool_use === true) payload.parallel_tool_calls = false;
  if (choice.type === 'auto' || choice.type === 'none') {
    payload.tool_choice = choice.type;
  } else if (choice.type === 'any') {
    payload.tool_choice = 'required';
  } else if (choice.type === 'tool' && typeof choice.name === 'string') {
    payload.tool_choice = { type: 'function', function: { name: choice.name } };
  } else {
    throw new CompatError(`tool_choice type '${String(choice.type)}' is not supported.`, {
      code: 'unsupported_parameter',
      param: 'tool_choice',
    });
  }
}

function anthropicSystemText(system) {
  if (typeof system === 'string') return system;
  if (!Array.isArray(system)) return '';
  return system
    .filter((block) => block && block.type === 'text' && typeof block.text === 'string')
    .map((block) => block.text)
    .join('\n');
}

function anthropicEffort(request) {
  if (isObject(request.output_config) && typeof request.output_config.effort === 'string') {
    return request.output_config.effort;
  }
  if (isObject(request.thinking) && request.thinking.type === 'enabled') {
    const budget = Number(request.thinking.budget_tokens);
    if (!Number.isFinite(budget) || budget <= 2048) return 'low';
    if (budget <= 8192) return 'medium';
    return 'high';
  }
  if (isObject(request.thinking) && request.thinking.type === 'adaptive') return 'medium';
  return undefined;
}

/** Convert an Anthropic Messages body into the vetted Chat Completions body. */
export function anthropicToChat(request) {
  if (!isObject(request)) throw new CompatError('The request body must be a JSON object.');
  const messages = [];
  const system = anthropicSystemText(request.system);
  if (system !== '') messages.push({ role: 'system', content: system });
  for (const [index, message] of requireArray(request.messages, 'messages').entries()) {
    if (!isObject(message)) throw new CompatError(`messages[${index}] must be an object.`, { param: `messages[${index}]` });
    if (message.role === 'user') messages.push(...anthropicUserMessage(message, index));
    else if (message.role === 'assistant') messages.push(...anthropicAssistantMessage(message, index));
    else throw new CompatError(`messages[${index}].role must be user or assistant.`, { param: `messages[${index}].role` });
  }

  const payload = {
    model: request.model,
    messages,
    stream: request.stream === true,
  };
  if (request.max_tokens !== undefined) {
    if (!Number.isInteger(request.max_tokens) || request.max_tokens <= 0) {
      throw new CompatError('max_tokens must be a positive integer.', { param: 'max_tokens' });
    }
    payload.max_tokens = request.max_tokens;
  }
  if (typeof request.temperature === 'number') payload.temperature = request.temperature;
  if (request.top_p !== undefined && request.top_p !== null) payload.top_p = request.top_p;
  if (Array.isArray(request.tools)) payload.tools = anthropicToolsToChat(request.tools);
  if (request.tool_choice !== undefined) anthropicToolChoice(request.tool_choice, payload);
  if (request.stop_sequences !== undefined && request.stop_sequences !== null) {
    throw new CompatError('stop_sequences is not supported by this proxy.', {
      code: 'unsupported_parameter',
      param: 'stop_sequences',
    });
  }
  if (request.top_k !== undefined && request.top_k !== null) {
    throw new CompatError('top_k is not supported by this proxy.', {
      code: 'unsupported_parameter',
      param: 'top_k',
    });
  }
  const effort = anthropicEffort(request);
  if (effort !== undefined) payload.reasoning_effort = effort;
  return payload;
}

/* ------------------------------------------------------------------ */
/* Legacy OpenAI completions -> Chat Completions                       */
/* ------------------------------------------------------------------ */

/** Convert a legacy `/v1/completions` body into one user chat turn. */
export function completionRequestToChat(request) {
  if (!isObject(request)) throw new CompatError('The request body must be a JSON object.');
  let prompt;
  if (typeof request.prompt === 'string') prompt = request.prompt;
  else if (Array.isArray(request.prompt) && request.prompt.length === 1 && typeof request.prompt[0] === 'string') {
    prompt = request.prompt[0];
  } else {
    throw new CompatError('prompt must be one string; multiple prompts are not supported.', {
      code: 'unsupported_parameter',
      param: 'prompt',
    });
  }
  if (request.n !== undefined && request.n !== 1) {
    throw new CompatError('n is not supported: this proxy serves one completion per request.', {
      code: 'unsupported_parameter',
      param: 'n',
    });
  }
  for (const key of ['stop', 'presence_penalty', 'frequency_penalty', 'seed', 'logit_bias']) {
    if (request[key] !== undefined && request[key] !== null) {
      throw new CompatError(`${key} is not supported by this proxy.`, {
        code: 'unsupported_parameter',
        param: key,
      });
    }
  }
  if (request.echo === true || request.suffix !== undefined || request.logprobs !== undefined) {
    throw new CompatError('echo, suffix, and logprobs are not supported by this proxy.', {
      code: 'unsupported_parameter',
      param: request.echo === true ? 'echo' : request.suffix !== undefined ? 'suffix' : 'logprobs',
    });
  }

  const payload = {
    model: request.model,
    messages: [{ role: 'user', content: prompt }],
    stream: request.stream === true,
  };
  if (typeof request.temperature === 'number') payload.temperature = request.temperature;
  if (request.top_p !== undefined && request.top_p !== null) payload.top_p = request.top_p;
  if (Number.isInteger(request.max_tokens)) payload.max_tokens = request.max_tokens;
  return payload;
}

/** Build a legacy `text_completion` from an assembled chat completion. */
export function completionToText(completion, { id, model, created }) {
  const choice = completion.choices?.[0] ?? {};
  const message = choice.message ?? {};
  const result = {
    id,
    object: 'text_completion',
    created,
    model,
    choices: [{
      text: typeof message.content === 'string' ? message.content : '',
      index: 0,
      logprobs: null,
      finish_reason: choice.finish_reason ?? 'stop',
    }],
  };
  if (completion.usage) result.usage = completion.usage;
  return result;
}

/** Translate chat deltas into legacy `text_completion` stream chunks. */
export function createTextCompletionStream({ id, model, created }) {
  let finishReason;
  const frame = (text, finish = null) => ({
    id,
    object: 'text_completion',
    created,
    model,
    choices: [{ text, index: 0, logprobs: null, finish_reason: finish }],
  });

  return {
    push({ chunks = [] } = {}) {
      const out = [];
      for (const chunk of chunks) {
        for (const choice of chunk.choices ?? []) {
          const text = choice.delta?.content;
          if (typeof text === 'string' && text !== '') out.push(frame(text));
          if (typeof choice.finish_reason === 'string') finishReason = choice.finish_reason;
        }
      }
      return out;
    },
    finish() {
      return [frame('', finishReason ?? 'stop')];
    },
    usage(usage) {
      return { id, object: 'text_completion', created, model, choices: [], usage };
    },
  };
}

/**
 * Approximate Anthropic input tokens without a vendor tokenizer. The estimate
 * is deliberately conservative and only supports context budgeting; it never
 * affects the upstream request or billing.
 */
export function estimateAnthropicInputTokens(request) {
  const text = JSON.stringify({
    system: request?.system,
    messages: request?.messages,
    tools: request?.tools,
  });
  return Math.max(1, Math.ceil((typeof text === 'string' ? text : '').length / 3));
}

/* ------------------------------------------------------------------ */
/* Chat completion -> Responses object and stream                      */
/* ------------------------------------------------------------------ */

function responseUsage(usage) {
  if (!isObject(usage)) return null;
  const input = Number.isFinite(usage.prompt_tokens) ? usage.prompt_tokens : 0;
  const output = Number.isFinite(usage.completion_tokens) ? usage.completion_tokens : 0;
  const cached = Number.isFinite(usage.prompt_tokens_details?.cached_tokens) ? usage.prompt_tokens_details.cached_tokens : 0;
  const reasoning = Number.isFinite(usage.completion_tokens_details?.reasoning_tokens) ? usage.completion_tokens_details.reasoning_tokens : 0;
  return {
    input_tokens: input,
    input_tokens_details: { cached_tokens: cached, cache_write_tokens: 0 },
    output_tokens: output,
    output_tokens_details: { reasoning_tokens: reasoning },
    total_tokens: Number.isFinite(usage.total_tokens) ? usage.total_tokens : input + output,
  };
}

function responseStatus(finishReason) {
  return finishReason === 'length' ? 'incomplete' : 'completed';
}

function responseSkeleton({ id, model, createdAt, request, status = 'in_progress', output = [], usage = null }) {
  return {
    id,
    object: 'response',
    created_at: createdAt,
    status,
    error: null,
    incomplete_details: status === 'incomplete' ? { reason: 'max_output_tokens' } : null,
    instructions: request?.instructions ?? null,
    max_output_tokens: request?.max_output_tokens ?? null,
    metadata: request?.metadata ?? null,
    model,
    output,
    output_text: '',
    parallel_tool_calls: request?.parallel_tool_calls ?? true,
    temperature: typeof request?.temperature === 'number' ? request.temperature : null,
    tool_choice: request?.tool_choice ?? 'auto',
    tools: request?.tools ?? [],
    top_p: request?.temperature === 0 ? 1 : typeof request?.top_p === 'number' ? request.top_p : null,
    usage,
  };
}

function responseMessageItem(message) {
  const content = typeof message.content === 'string' ? message.content : '';
  return {
    id: itemId('msg'),
    type: 'message',
    status: 'completed',
    role: 'assistant',
    content: [{ type: 'output_text', text: content, annotations: [] }],
  };
}

function responseReasoningItem(text) {
  return {
    id: itemId('rs'),
    type: 'reasoning',
    status: 'completed',
    summary: [{ type: 'summary_text', text }],
  };
}

function responseFunctionCallItems(toolCalls) {
  return toolCalls.map((call) => ({
    id: itemId('fc'),
    type: 'function_call',
    status: 'completed',
    call_id: call.id ?? itemId('call'),
    name: call.function?.name ?? '',
    arguments: call.function?.arguments ?? '{}',
  }));
}

/** Build a non-streaming Responses API object from an assembled completion. */
export function completionToResponse(completion, { id, model, createdAt, request }) {
  const choice = completion.choices?.[0] ?? {};
  const message = choice.message ?? {};
  const output = [];
  if (typeof message.reasoning_content === 'string' && message.reasoning_content !== '') {
    output.push(responseReasoningItem(message.reasoning_content));
  }
  if (typeof message.content === 'string' && message.content !== '') {
    output.push(responseMessageItem(message));
  }
  if (Array.isArray(message.tool_calls) && message.tool_calls.length > 0) {
    output.push(...responseFunctionCallItems(message.tool_calls));
  }
  const status = responseStatus(choice.finish_reason);
  const response = responseSkeleton({
    id,
    model,
    createdAt,
    request,
    status,
    output,
    usage: responseUsage(completion.usage),
  });
  response.output_text = output
    .filter((item) => item.type === 'message')
    .flatMap((item) => item.content)
    .filter((part) => part.type === 'output_text')
    .map((part) => part.text)
    .join('');
  return response;
}

/**
 * Streaming Responses writer. It consumes translated chat chunks and emits the
 * event sequence a Responses client needs: created, item/content events, then
 * one completed response.
 */
export function createResponsesStream({ id, model, createdAt, request }) {
  let sequence = 0;
  let nextOutputIndex = 0;
  let finishReason;
  let usage;
  let message;
  let reasoning;
  const tools = new Map();
  const output = [];

  const event = (type, fields) => ({ type, data: { type, sequence_number: sequence++, ...fields } });
  const skeleton = (status) => responseSkeleton({ id, model, createdAt, request, status });

  const ensureReasoning = () => {
    if (reasoning) return [];
    const index = nextOutputIndex++;
    reasoning = {
      id: itemId('rs'),
      type: 'reasoning',
      status: 'in_progress',
      summary: [{ type: 'summary_text', text: '' }],
    };
    output.push(reasoning);
    // Snapshot the nested summary: the accumulator below keeps growing, and an
    // event holding its reference would serialize the first delta twice.
    const item = { ...reasoning, summary: reasoning.summary.map((part) => ({ ...part })) };
    return [event('response.output_item.added', { output_index: index, item })];
  };

  const ensureMessage = () => {
    if (message) return [];
    const index = nextOutputIndex++;
    message = {
      id: itemId('msg'),
      type: 'message',
      status: 'in_progress',
      role: 'assistant',
      content: [],
    };
    message.content.push({ type: 'output_text', text: '', annotations: [] });
    output.push(message);
    // Same snapshot rule for the nested content part.
    const item = { ...message, content: message.content.map((part) => ({ ...part })) };
    return [
      event('response.output_item.added', { output_index: index, item }),
      event('response.content_part.added', {
        item_id: message.id,
        output_index: index,
        content_index: 0,
        part: { type: 'output_text', text: '', annotations: [] },
      }),
    ];
  };

  const ensureTool = (call) => {
    const key = Number.isInteger(call.index) ? call.index : 0;
    const existing = tools.get(key);
    if (existing) return existing;
    const tool = {
      id: itemId('fc'),
      type: 'function_call',
      status: 'in_progress',
      call_id: typeof call.id === 'string' && call.id !== '' ? call.id : itemId('call'),
      name: '',
      arguments: '',
    };
    tools.set(key, tool);
    return tool;
  };

  return {
    start() {
      return [
        event('response.created', { response: skeleton('in_progress') }),
        event('response.in_progress', { response: skeleton('in_progress') }),
      ];
    },
    push({ chunks = [], usage: chunkUsage } = {}) {
      if (chunkUsage) usage = chunkUsage;
      const events = [];
      for (const chunk of chunks) {
        for (const choice of chunk.choices ?? []) {
          const delta = choice.delta ?? {};
          if (typeof delta.reasoning_content === 'string' && delta.reasoning_content !== '') {
            events.push(...ensureReasoning());
            reasoning.summary[0].text += delta.reasoning_content;
            events.push(event('response.reasoning_summary_text.delta', {
              item_id: reasoning.id,
              output_index: output.indexOf(reasoning),
              summary_index: 0,
              delta: delta.reasoning_content,
            }));
          }
          if (typeof delta.content === 'string' && delta.content !== '') {
            events.push(...ensureMessage());
            message.content[0].text += delta.content;
            events.push(event('response.output_text.delta', {
              item_id: message.id,
              output_index: output.indexOf(message),
              content_index: 0,
              delta: delta.content,
              logprobs: [],
            }));
          }
          if (Array.isArray(delta.tool_calls)) {
            for (const call of delta.tool_calls) {
              const tool = ensureTool(call);
              if (typeof call.id === 'string' && call.id !== '') tool.call_id = call.id;
              const name = call.function?.name;
              if (typeof name === 'string' && name !== '') tool.name += name;
              const args = call.function?.arguments;
              if (typeof args === 'string' && args !== '') {
                tool.arguments += args;
              }
            }
          }
          if (typeof choice.finish_reason === 'string') finishReason = choice.finish_reason;
        }
      }
      return events;
    },
    close() {
      const events = [];
      if (reasoning) {
        const index = output.indexOf(reasoning);
        reasoning.status = 'completed';
        events.push(event('response.reasoning_summary_text.done', {
          item_id: reasoning.id,
          output_index: index,
          summary_index: 0,
          text: reasoning.summary[0].text,
        }));
        events.push(event('response.output_item.done', { output_index: index, item: reasoning }));
      }
      if (message) {
        const index = output.indexOf(message);
        message.status = 'completed';
        const text = message.content[0].text;
        events.push(event('response.output_text.done', {
          item_id: message.id,
          output_index: index,
          content_index: 0,
          text,
          logprobs: [],
        }));
        events.push(event('response.content_part.done', {
          item_id: message.id,
          output_index: index,
          content_index: 0,
          part: message.content[0],
        }));
        events.push(event('response.output_item.done', { output_index: index, item: message }));
      }
      for (const tool of tools.values()) {
        // Chat has no complete-name marker: assign the index only when the complete name publishes.
        const index = nextOutputIndex++;
        events.push(event('response.output_item.added', {
          output_index: index,
          item: { ...tool, arguments: '' },
        }));
        if (tool.arguments !== '') {
          events.push(event('response.function_call_arguments.delta', {
            item_id: tool.id,
            output_index: index,
            delta: tool.arguments,
          }));
        }
        tool.status = 'completed';
        events.push(event('response.function_call_arguments.done', {
          item_id: tool.id,
          output_index: index,
          arguments: tool.arguments,
        }));
        output.push(tool);
        events.push(event('response.output_item.done', { output_index: index, item: { ...tool } }));
      }

      const status = responseStatus(finishReason);
      const final = skeleton(status);
      final.output = output.map((item) => ({ ...item }));
      final.output_text = message ? message.content[0].text : '';
      final.usage = responseUsage(usage);
      if (status === 'incomplete') final.incomplete_details = { reason: 'max_output_tokens' };
      events.push(event(status === 'incomplete' ? 'response.incomplete' : 'response.completed', { response: final }));
      return events;
    },
    fail(messageText) {
      const failed = skeleton('failed');
      failed.error = { code: 'upstream_stream_failed', message: messageText };
      return [event('response.failed', { response: failed })];
    },
    get finishReason() {
      return finishReason;
    },
  };
}

/* ------------------------------------------------------------------ */
/* Chat completion -> Anthropic message and stream                     */
/* ------------------------------------------------------------------ */

function anthropicUsage(usage) {
  const input = Number.isFinite(usage?.prompt_tokens) ? Math.max(0, usage.prompt_tokens) : 0;
  const output = Number.isFinite(usage?.completion_tokens) ? Math.max(0, usage.completion_tokens) : 0;
  const cached = Number.isFinite(usage?.prompt_tokens_details?.cached_tokens) ? Math.max(0, usage.prompt_tokens_details.cached_tokens) : 0;
  return {
    input_tokens: Math.max(0, input - cached),
    output_tokens: output,
    cache_creation_input_tokens: 0,
    cache_read_input_tokens: cached,
    cache_creation: null,
    inference_geo: null,
    output_tokens_details: null,
    server_tool_use: null,
    service_tier: null,
    speed: null,
  };
}

function anthropicStopReason(finishReason) {
  if (finishReason === 'length') return 'max_tokens';
  if (finishReason === 'tool_calls' || finishReason === 'function_call') return 'tool_use';
  if (finishReason === 'content_filter') return 'refusal';
  return 'end_turn';
}

function toolInput(argumentsText) {
  if (typeof argumentsText !== 'string' || argumentsText === '') return {};
  try {
    return JSON.parse(argumentsText);
  } catch {
    return {};
  }
}

/** Build a non-streaming Anthropic Message from an assembled completion. */
export function completionToMessage(completion, { id, model, request, thinking = true }) {
  const choice = completion.choices?.[0] ?? {};
  const message = choice.message ?? {};
  const content = [];
  if (thinking && typeof message.reasoning_content === 'string' && message.reasoning_content !== '') {
    content.push({ type: 'thinking', thinking: message.reasoning_content, signature: '' });
  }
  if (typeof message.content === 'string' && message.content !== '') {
    content.push({ type: 'text', text: message.content });
  }
  for (const call of message.tool_calls ?? []) {
    content.push({
      type: 'tool_use',
      id: call.id ?? itemId('toolu'),
      name: call.function?.name ?? '',
      input: toolInput(call.function?.arguments),
    });
  }
  if (content.length === 0) content.push({ type: 'text', text: '' });

  return {
    id,
    type: 'message',
    role: 'assistant',
    model,
    content,
    stop_reason: anthropicStopReason(choice.finish_reason),
    stop_sequence: null,
    usage: anthropicUsage(completion.usage),
  };
}

/**
 * Streaming Anthropic writer. It emits the event sequence the SDK expects:
 * message_start, content_block_start/delta/stop, message_delta, message_stop.
 */
export function createAnthropicStream({ id, model }) {
  let sequence = 0;
  let nextIndex = 0;
  let finishReason;
  let usage;
  let text;
  let thinking;
  const tools = new Map();
  const blocks = [];

  const event = (type, fields) => ({ type, data: { type, ...fields } });

  const ensureText = () => {
    if (text) return [];
    text = { index: nextIndex++, block: { type: 'text', text: '' } };
    blocks.push(text);
    // Snapshot the empty block: the accumulator below keeps growing, and an
    // event holding its reference would serialize the first delta twice.
    return [event('content_block_start', { index: text.index, content_block: { ...text.block } })];
  };
  const ensureThinking = () => {
    if (thinking) return [];
    thinking = { index: nextIndex++, block: { type: 'thinking', thinking: '', signature: '' } };
    blocks.push(thinking);
    // Same snapshot rule: the start event must carry no content of its own.
    return [event('content_block_start', { index: thinking.index, content_block: { ...thinking.block } })];
  };
  const ensureTool = (call) => {
    const key = Number.isInteger(call.index) ? call.index : 0;
    let tool = tools.get(key);
    if (!tool) {
      tool = {
        block: {
          type: 'tool_use',
          id: typeof call.id === 'string' && call.id !== '' ? call.id : itemId('toolu'),
          name: '',
          input: {},
        },
        args: '',
      };
      tools.set(key, tool);
    }
    return tool;
  };

  return {
    start() {
      return [event('message_start', {
        message: {
          id,
          type: 'message',
          role: 'assistant',
          model,
          content: [],
          stop_reason: null,
          stop_sequence: null,
          usage: anthropicUsage(undefined),
        },
      })];
    },
    push({ chunks = [], usage: chunkUsage } = {}) {
      if (chunkUsage) usage = chunkUsage;
      const events = [];
      for (const chunk of chunks) {
        for (const choice of chunk.choices ?? []) {
          const delta = choice.delta ?? {};
          if (typeof delta.reasoning_content === 'string' && delta.reasoning_content !== '') {
            events.push(...ensureThinking());
            thinking.block.thinking += delta.reasoning_content;
            events.push(event('content_block_delta', {
              index: thinking.index,
              delta: { type: 'thinking_delta', thinking: delta.reasoning_content },
            }));
          }
          if (typeof delta.content === 'string' && delta.content !== '') {
            events.push(...ensureText());
            text.block.text += delta.content;
            events.push(event('content_block_delta', {
              index: text.index,
              delta: { type: 'text_delta', text: delta.content },
            }));
          }
          if (Array.isArray(delta.tool_calls)) {
            for (const call of delta.tool_calls) {
              const tool = ensureTool(call);
              // Identity and name may arrive after the first argument fragment;
              // keep the latest non-empty id and append name fragments.
              if (typeof call.id === 'string' && call.id !== '') tool.block.id = call.id;
              const name = call.function?.name;
              if (typeof name === 'string' && name !== '') tool.block.name += name;
              const args = call.function?.arguments;
              if (typeof args === 'string' && args !== '') tool.args += args;
            }
          }
          if (typeof choice.finish_reason === 'string') finishReason = choice.finish_reason;
        }
      }
      return events;
    },
    close() {
      const events = [];
      for (const block of [...blocks].sort((a, b) => a.index - b.index)) {
        events.push(event('content_block_stop', { index: block.index }));
      }
      // Chat has no name-complete marker: identity (id and name) is only known
      // at terminal close, so tool arguments buffer rather than risk a block
      // started with an empty or truncated name.
      for (const tool of tools.values()) {
        const index = nextIndex++;
        events.push(event('content_block_start', { index, content_block: tool.block }));
        if (tool.args !== '') {
          events.push(event('content_block_delta', {
            index,
            delta: { type: 'input_json_delta', partial_json: tool.args },
          }));
        }
        events.push(event('content_block_stop', { index }));
      }
      events.push(event('message_delta', {
        delta: { stop_reason: anthropicStopReason(finishReason), stop_sequence: null },
        usage: anthropicUsage(usage),
      }));
      events.push(event('message_stop', {}));
      return events;
    },
    fail(messageText) {
      return [{ type: 'error', data: { type: 'error', error: { type: 'api_error', message: messageText } } }];
    },
    get finishReason() {
      return finishReason;
    },
  };
}

export function formatNamedSse(event) {
  return `event: ${event.type}\ndata: ${JSON.stringify(event.data)}\n\n`;
}
