/**
 * Upstream SSE to OpenAI wire shapes.
 *
 * Mistral answers with Server-Sent Events whose `delta.content` is a list of
 * typed parts: `{type:"thinking", thinking:[{type:"text", text}], closed}` for
 * reasoning and `{type:"text", text}` for the answer. Ordinary OpenAI clients
 * expect `delta.content` as a string, so the parts are split here and the
 * reasoning text is routed to `reasoning_content` (or folded into content, or
 * dropped) according to the configured mode.
 */

const MAX_FRAME_LENGTH = 1024 * 1024;

function checkFrameLength(length) {
  if (length > MAX_FRAME_LENGTH) {
    throw Object.assign(new Error('The upstream event exceeded the proxy limit.'), { code: 'upstream_response_too_large' });
  }
}

export function createSseParser() {
  let buffer = '';
  let pendingCr = false;
  let searchFrom = 0;

  const parseFrame = (frame) => {
    const data = [];
    for (const line of frame.split(/\r\n|\r|\n/)) {
      if (line === '' || line.startsWith(':')) continue;
      const colon = line.indexOf(':');
      const field = colon === -1 ? line : line.slice(0, colon);
      let value = colon === -1 ? '' : line.slice(colon + 1);
      if (value.startsWith(' ')) value = value.slice(1);
      if (field === 'data') data.push(value);
    }
    if (data.length === 0) return undefined;
    return data.join('\n');
  };

  /**
   * Normalise CRLF and lone CR to LF before frame splitting. A trailing CR is
   * held back, because the next chunk may begin with LF and the pair is one
   * line terminator, not two.
   */
  const append = (text) => {
    const incoming = pendingCr ? `\r${text}` : text;
    pendingCr = incoming.endsWith('\r');
    const complete = pendingCr ? incoming.slice(0, -1) : incoming;
    buffer += complete.replace(/\r\n?/g, '\n');
  };

  const drain = () => {
    const out = [];
    for (;;) {
      const index = buffer.indexOf('\n\n', searchFrom);
      if (index === -1) break;
      checkFrameLength(index);
      const frame = buffer.slice(0, index);
      buffer = buffer.slice(index + 2);
      searchFrom = 0;
      const payload = parseFrame(frame);
      if (payload !== undefined) out.push(payload);
    }
    // Only the final LF can start a separator completed by the next chunk.
    const end = buffer.length;
    searchFrom = buffer.endsWith('\n') ? end - 1 : end;
    checkFrameLength(searchFrom);
    return out;
  };

  return {
    /** Feed a decoded chunk; returns every complete event payload it completed. */
    push(text) {
      if (typeof text !== 'string' || text === '') return [];
      append(text);
      return drain();
    },
    /** Flush the trailing frame of a stream that ended without a blank line. */
    end() {
      if (pendingCr) buffer += '\n';
      pendingCr = false;
      const out = drain();
      if (buffer.trim() !== '') {
        const payload = parseFrame(buffer);
        if (payload !== undefined) out.push(payload);
      }
      buffer = '';
      searchFrom = 0;
      return out;
    },
  };
}

export function formatSse(value) {
  return `data: ${JSON.stringify(value)}\n\n`;
}

export function mapFinishReason(reason) {
  if (typeof reason !== 'string' || reason === '') return undefined;
  if (reason === 'model_length') return 'length';
  return reason;
}

function thinkingText(part) {
  if (typeof part?.thinking === 'string') return part.thinking;
  if (Array.isArray(part?.thinking)) {
    return part.thinking
      .filter((fragment) => fragment && fragment.type === 'text' && typeof fragment.text === 'string')
      .map((fragment) => fragment.text)
      .join('');
  }
  if (typeof part?.text === 'string') return part.text;
  return '';
}

function normalizeUsage(usage) {
  if (!usage || typeof usage !== 'object') return undefined;
  const number = (value) => (typeof value === 'number' && Number.isFinite(value) ? value : undefined);
  const out = {};
  const prompt = number(usage.prompt_tokens);
  const completion = number(usage.completion_tokens);
  const total = number(usage.total_tokens) ?? (prompt !== undefined && completion !== undefined ? prompt + completion : undefined);
  if (prompt !== undefined) out.prompt_tokens = prompt;
  if (completion !== undefined) out.completion_tokens = completion;
  if (total !== undefined) out.total_tokens = total;
  const cached = number(usage.prompt_tokens_details?.cached_tokens);
  if (cached !== undefined) out.prompt_tokens_details = { cached_tokens: cached };
  const reasoning = number(usage.completion_tokens_details?.reasoning_tokens);
  if (reasoning !== undefined) out.completion_tokens_details = { reasoning_tokens: reasoning };
  if (Object.keys(out).length === 0) return undefined;
  if (out.prompt_tokens === undefined) out.prompt_tokens = 0;
  if (out.completion_tokens === undefined) out.completion_tokens = 0;
  if (out.total_tokens === undefined) out.total_tokens = out.prompt_tokens + out.completion_tokens;
  return out;
}

/**
 * Translate one upstream chunk into zero or more OpenAI chunks plus an
 * optional usage object. An empty delta with no finish reason produces no
 * chunk, so clients never see a hollow frame.
 */
export function translateChunk(chunk, { model, thinking = 'reasoning_content', id, created } = {}) {
  const out = [];
  if (!chunk || typeof chunk !== 'object') return { chunks: out, usage: undefined };

  const usage = normalizeUsage(chunk.usage);
  const chunkId = typeof chunk.id === 'string' ? chunk.id : id;
  const chunkCreated = Number.isFinite(chunk.created) ? chunk.created : created;
  const choices = Array.isArray(chunk.choices) ? chunk.choices : [];

  for (const choice of choices) {
    if (!choice || typeof choice !== 'object') continue;
    const index = Number.isInteger(choice.index) ? choice.index : 0;
    const delta = choice.delta && typeof choice.delta === 'object' ? choice.delta : {};

    let content = '';
    let reasoning = '';
    if (typeof delta.content === 'string') {
      content = delta.content;
    } else if (Array.isArray(delta.content)) {
      for (const part of delta.content) {
        if (!part || typeof part !== 'object') continue;
        if (part.type === 'thinking') reasoning += thinkingText(part);
        else if (part.type === 'text' && typeof part.text === 'string') content += part.text;
        // Unknown part types are ignored: a future upstream shape must not
        // leak `[object Object]` into a client's answer.
      }
    }

    if (thinking === 'content' && reasoning !== '') {
      content = reasoning + content;
      reasoning = '';
    }
    if (thinking === 'off') reasoning = '';

    const deltaOut = {};
    if (typeof delta.role === 'string') deltaOut.role = delta.role;
    if (content !== '') deltaOut.content = content;
    if (reasoning !== '') deltaOut.reasoning_content = reasoning;
    if (Array.isArray(delta.tool_calls) && delta.tool_calls.length > 0) deltaOut.tool_calls = delta.tool_calls;

    const finish = mapFinishReason(choice.finish_reason);
    if (Object.keys(deltaOut).length === 0 && finish === undefined) continue;

    out.push({
      id: chunkId,
      object: 'chat.completion.chunk',
      created: chunkCreated,
      model,
      choices: [{ index, delta: deltaOut, finish_reason: finish ?? null }],
    });
  }

  return { chunks: out, usage };
}

export function usageChunk({ id, model, created, usage }) {
  return { id, object: 'chat.completion.chunk', created, model, choices: [], usage };
}

/**
 * Assembles the streamed deltas into a non-streaming `chat.completion`. The
 * same translator feeds this path, so both responses agree by construction.
 */
export function createCompletionAccumulator({ model, fallbackId, created }) {
  let id = fallbackId;
  let createdAt = created;
  let content = '';
  let reasoning = '';
  let finishReason;
  let usage;
  const toolCalls = new Map();

  const mergeToolCall = (call) => {
    if (!call || typeof call !== 'object') return;
    const index = Number.isInteger(call.index) ? call.index : 0;
    const previous = toolCalls.get(index) ?? { id: call.id ?? `call_${index}`, type: call.type ?? 'function', function: { name: '', arguments: '' } };
    if (typeof call.id === 'string' && call.id !== '') previous.id = call.id;
    if (typeof call.type === 'string' && call.type !== '') previous.type = call.type;
    const fn = call.function && typeof call.function === 'object' ? call.function : {};
    if (typeof fn.name === 'string' && fn.name !== '') previous.function.name += fn.name;
    if (typeof fn.arguments === 'string') previous.function.arguments += fn.arguments;
    toolCalls.set(index, previous);
  };

  return {
    push({ chunks = [], usage: chunkUsage } = {}) {
      if (chunkUsage) usage = chunkUsage;
      for (const chunk of chunks) {
        if (typeof chunk.id === 'string' && chunk.id !== '') id = chunk.id;
        if (Number.isFinite(chunk.created)) createdAt = chunk.created;
        for (const choice of chunk.choices ?? []) {
          const delta = choice.delta ?? {};
          if (typeof delta.content === 'string') content += delta.content;
          if (typeof delta.reasoning_content === 'string') reasoning += delta.reasoning_content;
          if (Array.isArray(delta.tool_calls)) for (const call of delta.tool_calls) mergeToolCall(call);
          if (typeof choice.finish_reason === 'string') finishReason = choice.finish_reason;
        }
      }
    },
    result() {
      const message = {
        role: 'assistant',
        content: content === '' ? (toolCalls.size > 0 ? null : '') : content,
      };
      if (reasoning !== '') message.reasoning_content = reasoning;
      if (toolCalls.size > 0) {
        message.tool_calls = [...toolCalls.entries()].sort((a, b) => a[0] - b[0]).map(([, value]) => value);
      }
      const result = {
        id,
        object: 'chat.completion',
        created: createdAt,
        model,
        choices: [{ index: 0, message, finish_reason: finishReason ?? 'stop' }],
      };
      if (usage) result.usage = usage;
      return result;
    },
  };
}
