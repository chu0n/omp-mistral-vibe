/**
 * Request shaping: the measured seat-billing contract.
 *
 * The body is rebuilt from an allowlist rather than forwarded, because the
 * upstream schema is strict: an unknown key fails the whole request with 422.
 * The client identity (user agent, affinity, metadata) is what keeps a turn on
 * the Vibe seat, so it is reproduced field for field from the CLI captures.
 */

import { createHash } from 'node:crypto';
import { release } from 'node:os';

/** Mistral's ladder, lowest compute first. */
export const LEVEL_ORDER = ['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'];

const MACHINE_FIELDS = ['os', 'arch', 'os_version', 'terminal_emulator'];
const SUPPORTED_ROLES = new Set(['system', 'user', 'assistant', 'tool']);

/** Keys this module reads; everything else is reported as dropped. */
const HANDLED_KEYS = new Set([
  'model',
  'messages',
  'temperature',
  'top_p',
  'top_k',
  'stop',
  'presence_penalty',
  'frequency_penalty',
  'seed',
  'logit_bias',
  'stream',
  'stream_options',
  'tools',
  'tool_choice',
  'parallel_tool_calls',
  'reasoning_effort',
  'reasoning',
  'thinking',
  'max_tokens',
  'max_completion_tokens',
  'metadata',
  'prompt_cache_key',
  'n',
  'response_format',
  'logprobs',
  'top_logprobs',
]);

export class ShapeError extends Error {
  constructor(message, { code = 'invalid_request', param = null, status = 400 } = {}) {
    super(message);
    this.name = 'ShapeError';
    this.code = code;
    this.param = param;
    this.status = status;
  }
}

export function platformOf(platform) {
  return platform === 'win32' ? 'windows' : platform;
}

export function archOf(arch) {
  return { x64: 'amd64', ia32: '386' }[arch] ?? arch;
}

/** The CLI names its terminal from the environment, never from the OS name. */
export function terminalOf(env = process.env) {
  if (env.WT_SESSION) return 'windows_terminal';
  if (env.JETBRAINS_IDE) return 'jetbrains';
  if (env.KITTY_WINDOW_ID) return 'kitty';
  if (env.WEZTERM_PANE) return 'wezterm';
  if (env.GHOSTTY_RESOURCES_DIR) return 'ghostty';
  if (env.ALACRITTY_LOG) return 'alacritty';
  switch (env.TERM_PROGRAM) {
    case 'vscode':
      return 'vscode';
    case 'iTerm.app':
      return 'iterm2';
    case 'Apple_Terminal':
      return 'apple_terminal';
    case 'Hyper':
      return 'hyper';
    case 'Cursor':
      return 'cursor';
    default:
      return 'unknown';
  }
}

/** The billing block. `strict` drops the fingerprint and keeps the block. */
export function metadataBlock({
  sessionId,
  messageId,
  callType,
  version,
  privacy = 'full',
  env = process.env,
  platform = process.platform,
  arch = process.arch,
  osRelease = release(),
}) {
  const metadata = {
    agent_entrypoint: 'cli',
    agent_version: version,
    client_name: 'vibe_client',
    client_version: version,
    os: platformOf(platform),
    arch: archOf(arch),
    os_version: osRelease,
    version,
    terminal_emulator: terminalOf(env),
    session_id: sessionId,
    call_type: callType,
    call_source: 'vibe_code',
    host_kind: 'local',
    message_id: messageId,
  };
  if (privacy === 'strict') {
    for (const field of MACHINE_FIELDS) delete metadata[field];
  }
  return metadata;
}

/** The text of a message, whether it is a string or a list of typed parts. */
export function textOfContent(content) {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content
      .filter((part) => part && part.type === 'text' && typeof part.text === 'string')
      .map((part) => part.text)
      .join('');
  }
  return '';
}

/**
 * A conversation identity derived from the transcript, so a proxy without a
 * session manager still gets per-conversation affinity. Overridable by the
 * client through `metadata.session_id` or `x-mistral-vibe-proxy-session`.
 */
export function conversationKeyFor(messages) {
  const system = messages.find((message) => message?.role === 'system');
  const firstUser = messages.find((message) => message?.role === 'user');
  const seed = `${textOfContent(system?.content)}\u0000${textOfContent(firstUser?.content)}`;
  return createHash('sha256').update(seed).digest('hex');
}

/** Render a 32-char hash as a UUID so the metadata keeps the CLI's shape. */
export function uuidFromHash(hex) {
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`;
}

export function turnFieldsFor(messages, sessionId) {
  const turns = Math.max(1, messages.filter((message) => message?.role === 'user').length);
  const id = createHash('sha256').update(`${sessionId}:${turns}`).digest('hex').slice(0, 32);
  return {
    message_id: `user-turn-${id}-${turns}`,
    call_type: messages.at(-1)?.role === 'user' ? 'main_call' : 'secondary_call',
  };
}

/**
 * Round down to the highest accepted level at or below the request; `off`
 * becomes `none` where the model accepts it and is omitted otherwise. Never
 * returns a rejected value, and never downgrades a thinking level to `none`.
 */
export function clampEffort(model, level) {
  const accepted = model?.reasoning;
  if (!Array.isArray(accepted) || accepted.length === 0) return undefined;
  const normalized = typeof level === 'string' ? level.trim().toLowerCase() : '';
  if (normalized === '') return undefined;
  if (normalized === 'off' && accepted.includes('none')) return 'none';
  if (normalized === 'off' && model.omitOffEffort) return undefined;
  if (accepted.includes(normalized)) return normalized;

  const rankOf = (value) => {
    const index = LEVEL_ORDER.indexOf(value);
    return index === -1 ? -1 : index;
  };
  // `off` on a ladder without `none` resolves to the lowest positive effort,
  // matching the native host and Vibe.
  const wanted = normalized === 'off' ? -1 : rankOf(normalized);
  let best;
  let lowest;
  for (const candidate of accepted) {
    if (candidate === 'none') continue;
    const rank = rankOf(candidate);
    if (rank < 0) continue;
    if (lowest === undefined || rank < rankOf(lowest)) lowest = candidate;
    if (rank <= wanted && (best === undefined || rank > rankOf(best))) best = candidate;
  }
  return best ?? lowest ?? (accepted.includes('none') ? 'none' : undefined);
}

function effortFromRequest(request) {
  if (typeof request.reasoning_effort === 'string') return request.reasoning_effort;
  if (request.reasoning && typeof request.reasoning === 'object' && typeof request.reasoning.effort === 'string') {
    return request.reasoning.effort;
  }
  if (typeof request.thinking === 'string') return request.thinking;
  return undefined;
}

function normalizeMessages(messages) {
  if (!Array.isArray(messages) || messages.length === 0) {
    throw new ShapeError('messages must be a non-empty array.', { param: 'messages' });
  }
  return messages.map((message, index) => {
    if (!message || typeof message !== 'object' || Array.isArray(message)) {
      throw new ShapeError(`messages[${index}] must be an object.`, { param: `messages[${index}]` });
    }
    const role = message.role === 'developer' ? 'system' : message.role;
    if (typeof role !== 'string' || !SUPPORTED_ROLES.has(role)) {
      throw new ShapeError(`messages[${index}].role is not supported.`, { param: `messages[${index}].role` });
    }
    const kept = { role };
    for (const key of ['content', 'tool_calls', 'tool_call_id']) {
      if (message[key] !== undefined) kept[key] = message[key];
    }
    return kept;

  });
}

function resolveMaxTokens(request) {
  const raw = request.max_completion_tokens ?? request.max_tokens;
  // No client cap: send none, as Vibe 3.2.1 does for Mistral. A published model
  // maximum is metadata, not a request default.
  if (raw === undefined || raw === null) return undefined;
  if (!Number.isInteger(raw) || raw <= 0) {
    throw new ShapeError('max_tokens must be a positive integer.', { param: 'max_tokens' });
  }
  return raw;
}

function rejectUnsupported(request) {
  // Named here so the allowlist never forwards a control the proxy cannot honour.
  for (const key of ['top_k', 'stop', 'presence_penalty', 'frequency_penalty', 'seed', 'logit_bias']) {
    if (request[key] !== undefined && request[key] !== null) {
      throw new ShapeError(`${key} is not supported by this proxy.`, {
        code: 'unsupported_parameter',
        param: key,
      });
    }
  }
  if (request.n !== undefined && request.n !== 1) {
    throw new ShapeError('n is not supported: this proxy serves one completion per request.', {
      code: 'unsupported_parameter',
      param: 'n',
    });
  }
  if (request.response_format !== undefined) {
    throw new ShapeError('response_format is not supported by this proxy yet.', {
      code: 'unsupported_parameter',
      param: 'response_format',
    });
  }
  if (request.logprobs !== undefined || request.top_logprobs !== undefined) {
    throw new ShapeError('logprobs are not supported by this proxy.', {
      code: 'unsupported_parameter',
      param: 'logprobs',
    });
  }
}

/** Greedy sampling always gets a full nucleus; otherwise an explicit valid value is kept. */
function resolveTopP(temperature, topP) {
  if (topP !== undefined && topP !== null) {
    if (typeof topP !== 'number' || !Number.isFinite(topP) || topP < 0 || topP > 1) {
      throw new ShapeError('top_p must be a finite number between 0 and 1.', { param: 'top_p' });
    }
  }
  if (temperature === 0) return 1;
  return topP === null ? undefined : topP;
}

/**
 * Build the upstream body, and report which client keys were dropped so the
 * proxy can log their names (never their values).
 */
export function shapeRequest({
  request,
  model,
  sessionId,
  shape = 'vibe',
  version,
  privacy = 'full',
  env = process.env,
  platform = process.platform,
  arch = process.arch,
  osRelease = release(),
}) {
  if (!request || typeof request !== 'object' || Array.isArray(request)) {
    throw new ShapeError('The request body must be a JSON object.');
  }
  rejectUnsupported(request);

  const messages = normalizeMessages(request.messages);
  const { message_id, call_type } = turnFieldsFor(messages, sessionId);
  const dropped = Object.keys(request).filter((key) => !HANDLED_KEYS.has(key));

  const maxOutput = resolveMaxTokens(request);
  const temperature = typeof request.temperature === 'number' && Number.isFinite(request.temperature) ? request.temperature : 1;
  const topP = resolveTopP(temperature, request.top_p);
  const body = {
    model: model.id,
    messages,
    temperature,
    ...(topP !== undefined ? { top_p: topP } : {}),
    ...(maxOutput !== undefined ? { max_tokens: maxOutput } : {}),
    stream: true,
  };

  const tools = Array.isArray(request.tools) ? request.tools.filter((tool) => tool && typeof tool === 'object') : [];
  if (tools.length > 0) {
    body.tools = tools;
    body.parallel_tool_calls = typeof request.parallel_tool_calls === 'boolean' ? request.parallel_tool_calls : true;
    if (request.tool_choice !== undefined && request.tool_choice !== null) body.tool_choice = request.tool_choice;
  }

  const effort = clampEffort(model, effortFromRequest(request));
  if (effort) body.reasoning_effort = effort;

  if (shape === 'vibe') {
    body.metadata = metadataBlock({ sessionId, messageId: message_id, callType: call_type, version, privacy, env, platform, arch, osRelease });
  }

  return { body, dropped };
}
