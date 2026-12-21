/**
 * The HTTP surface: routing, guards, and the shared chat pipeline.
 *
 * Chat Completions, Responses, and Anthropic Messages all reach the same
 * `openChat` and upstream stream. Only the request conversion and the response
 * writer differ, so a seat turn cannot depend on the client dialect.
 */

import http from 'node:http';
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { Readable } from 'node:stream';
import { DEFAULT_IDLE_TIMEOUT_MS, VERSION } from './config.mjs';
import { anthropicModelListPayload, anthropicModelPayload, modelListPayload, modelPayload } from './catalog.mjs';
import { createReviewedRoster } from './roster.mjs';
import { ShapeError, conversationKeyFor, shapeRequest, uuidFromHash } from './shape.mjs';
import { createCompletionAccumulator, createSseParser, formatSse, translateChunk, usageChunk } from './translate.mjs';
import { AuthError } from './auth.mjs';
import { StoreError } from './store.mjs';
import {
  CompatError,
  anthropicToChat,
  completionRequestToChat,
  completionToMessage,
  completionToResponse,
  completionToText,
  createAnthropicStream,
  createResponsesStream,
  createTextCompletionStream,
  estimateAnthropicInputTokens,
  formatNamedSse,
  responsesToChat,
} from './compat.mjs';

export const UPSTREAM_STATUS_HEADER = 'x-mistral-vibe-proxy-upstream-status';

// Even a streamed Responses reply is retained for its final output event.
const MAX_UPSTREAM_RESPONSE_BYTES = 16 * 1024 * 1024;

export function errorEnvelope({ message, type = 'proxy_error', code = null, param = null }) {
  return { error: { message, type, param, code } };
}

function sendJson(res, status, payload, headers = {}) {
  const body = JSON.stringify(payload);
  const head = {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(body),
    ...headers,
  };
  res.writeHead(status, head);
  if (res.req?.method === 'HEAD') {
    res.end();
    return;
  }
  res.end(body);
}

function sendError(res, status, spec, headers = {}) {
  sendJson(res, status, errorEnvelope(spec), headers);
}

function sendCredentialFailure(res, error, corsHeaders, writeError = sendError) {
  if (error instanceof AuthError) {
    const status = error.status ?? 401;
    const headers = { ...corsHeaders };
    if (error.retryable) headers['retry-after'] = '30';
    writeError(res, status, { message: error.message, type: status >= 500 ? 'api_error' : 'authentication_error', code: error.code }, headers);
    return true;
  }
  if (error instanceof StoreError) {
    // A lock wait is transient and worth a retry; a corrupt file is not.
    const busy = error.code === 'busy';
    writeError(
      res,
      busy ? 503 : 500,
      { message: error.message, type: 'api_error', code: busy ? 'credential_busy' : 'credential_unreadable' },
      busy ? { ...corsHeaders, 'retry-after': '2' } : corsHeaders,
    );
    return true;
  }
  return false;
}


function methodNotAllowed(res, allow, headers = {}, writeError = sendError) {
  writeError(res, 405, { message: `Method not allowed. Allowed: ${allow.join(', ')}.`, type: 'invalid_request_error', code: 'method_not_allowed' }, { ...headers, allow: allow.join(', ') });
}

async function readBody(req, limit) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > limit) {
      const error = new Error('Request body is too large.');
      error.code = 'body_too_large';
      throw error;
    }
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

async function readCapped(response, limit, signal) {
  if (!response.body) return '';
  const reader = response.body.getReader();
  const chunks = [];
  let size = 0;
  const onAbort = () => { reader.cancel().catch(() => { }); };
  signal.addEventListener('abort', onAbort, { once: true });
  if (signal.aborted) onAbort();
  try {
    for (; ;) {
      const { value, done } = await reader.read();
      if (done) break;
      if (!value) continue;
      const remaining = limit - size;
      if (remaining <= 0) break;
      chunks.push(value.subarray(0, remaining));
      size += Math.min(value.length, remaining);
      if (value.length >= remaining) break;
    }
  } catch {
    // A truncated error body is still better than none.
  } finally {
    signal.removeEventListener('abort', onAbort);
    try {
      await reader.cancel();
    } catch {
      // Already closed.
    }
  }
  return Buffer.concat(chunks).toString('utf8');
}

function constantTimeEquals(a, b) {
  const left = createHash('sha256').update(String(a)).digest();
  const right = createHash('sha256').update(String(b)).digest();
  return timingSafeEqual(left, right) && String(a).length === String(b).length;
}

function isAuthorized(req, config) {
  if (!config.token) return true;
  const candidates = [];
  const header = req.headers.authorization;
  if (typeof header === 'string') {
    const match = /^Bearer\s+(.+)$/i.exec(header.trim());
    if (match) candidates.push(match[1].trim());
  }
  for (const name of ['x-api-key', 'api-key']) {
    const value = req.headers[name];
    if (typeof value === 'string' && value.trim() !== '') candidates.push(value.trim());
  }
  return candidates.some((candidate) => constantTimeEquals(candidate, config.token));
}

function hostAllowed(header, config, state) {
  const host = typeof header === 'string' ? header.toLowerCase() : '';
  if (host === '') return false;
  if (config.loopback) {
    const port = state.boundPort;
    return host === `127.0.0.1:${port}` || host === `localhost:${port}` || host === `[::1]:${port}`;
  }
  if (config.publicHosts.length === 0) return true;
  const allowed = new Set([`${config.host}:${state.boundPort}`.toLowerCase(), ...config.publicHosts]);
  return allowed.has(host);
}

function corsHeadersFor(origin) {
  return {
    'access-control-allow-origin': origin,
    'access-control-allow-methods': 'GET, POST, OPTIONS',
    'access-control-allow-headers': 'authorization, content-type, x-api-key, api-key, anthropic-version, anthropic-beta, openai-beta',
    'access-control-expose-headers': 'x-request-id, x-mistral-vibe-proxy, x-mistral-vibe-proxy-upstream-status, retry-after',
    'access-control-max-age': '600',
    vary: 'origin',
  };
}

function parseUpstreamError(bodyText) {
  try {
    const parsed = JSON.parse(bodyText);
    const candidate = parsed?.error ?? (Array.isArray(parsed?.detail) ? parsed.detail[0] : parsed);
    return {
      code: typeof candidate?.code === 'string' ? candidate.code : undefined,
      type: typeof candidate?.type === 'string' ? candidate.type : undefined,
      billingCode: candidate?.code === 2303 || candidate?.code === 2304 ? String(candidate.code) : undefined,
      message: typeof candidate?.message === 'string' ? candidate.message : typeof candidate?.msg === 'string' ? candidate.msg : undefined,
      loc: Array.isArray(candidate?.loc) ? candidate.loc.map(String) : undefined,
    };
  } catch {
    return {};
  }
}

/**
 * Map upstream failures without guessing which allowance Mistral used.
 */
export function mapUpstreamError(status, bodyText = '', { retryAfter } = {}) {
  const parsed = parseUpstreamError(bodyText);
  const code = parsed.code ?? parsed.type;
  const detail = code ? ` (${code})` : '';

  if (status === 402) {
    const billingCode = parsed.code ?? parsed.billingCode;
    const allowance = parsed.type === 'billing_vibe_budget_exhausted' ? 'Vibe'
      : parsed.type === 'billing_api_budget_exhausted' ? 'API'
        : billingCode === 'billing_vibe_budget_exhausted' || billingCode === '2304' ? 'Vibe'
          : billingCode === 'billing_api_budget_exhausted' || billingCode === '2303' ? 'API' : undefined;
    return {
      status: 402,
      type: 'insufficient_quota',
      code: billingCode ?? parsed.type ?? 'insufficient_quota',
      param: null,
      retryAfter,
      message: allowance ? `Mistral reports that the ${allowance} allowance is exhausted.`
        : 'Mistral rejected the request for billing reasons (HTTP 402).',
    };
  }

  if (status === 422 || (status === 400 && parsed.loc)) {
    const field = parsed.loc?.at(-1);
    return {
      status: 400,
      type: 'invalid_request_error',
      code: 'upstream_schema_mismatch',
      param: field ?? null,
      retryAfter,
      message: `The upstream API rejected the request${field ? ` because of the field '${field}'` : ''}${detail}. Report the field name; the proxy sends a strict allowlist.`,
    };
  }

  if (status === 401 || status === 403) {
    return {
      status: 401,
      type: 'authentication_error',
      code: 'upstream_unauthorized',
      param: null,
      retryAfter,
      message: 'The upstream API rejected the credential. Run `mistral-vibe-proxy login` again, or check the static API key.',
    };
  }

  if (status === 429) {
    return {
      status: 429,
      type: 'rate_limit_error',
      code: code ?? 'rate_limited',
      param: null,
      retryAfter,
      message: 'The upstream API is rate limiting this account.',
    };
  }

  if (status >= 500) {
    return {
      status: 502,
      type: 'api_error',
      code: 'upstream_error',
      param: null,
      retryAfter,
      message: `The upstream API answered HTTP ${status}${detail}.`,
    };
  }

  if (status >= 400) {
    return {
      status: 400,
      type: 'invalid_request_error',
      code: 'upstream_rejected',
      param: null,
      retryAfter,
      message: `The upstream API rejected the request with HTTP ${status}${detail}.`,
    };
  }

  return { status: 502, type: 'api_error', code: 'upstream_error', param: null, retryAfter, message: `The upstream API answered HTTP ${status}.` };
}

function sessionIdFor(req, payload) {
  const candidates = [req.headers['x-mistral-vibe-proxy-session'], payload?.metadata?.session_id];
  for (const candidate of candidates) {
    if (typeof candidate !== 'string') continue;
    const value = candidate.trim();
    if (value.length > 0 && value.length <= 128 && /^[A-Za-z0-9._:-]+$/.test(value)) return value;
  }
  const messages = Array.isArray(payload?.messages) ? payload.messages : [];
  return uuidFromHash(conversationKeyFor(messages));
}

function buildUpstreamHeaders(config, credential, sessionId) {
  const headers = {
    'content-type': 'application/json',
    accept: 'text/event-stream',
    authorization: `Bearer ${credential.bearer}`,
  };
  if (credential.tenant) {
    headers['x-external-organization-id'] = credential.tenant.organizationId;
    headers['x-external-workspace-id'] = credential.tenant.workspaceId;
  }
  if (config.shape === 'vibe') {
    headers['user-agent'] = `mistral-client-python/Mistral-Vibe/${config.vibeVersion}`;
    headers['x-affinity'] = sessionId;
  }
  return headers;
}

function withCode(error, code) {
  if (error && typeof error === 'object') error.code = code;
  return error;
}

function errorCodeOf(error, controller) {
  return error?.code ?? error?.cause?.code ?? controller?.signal?.reason?.code ?? undefined;
}

async function writeFrame(res, text, idleTimeoutMs) {
  if (res.writableEnded || res.destroyed) return;
  if (res.write(text)) return;
  await new Promise((resolve) => {
    const done = () => {
      clearTimeout(timer);
      res.off('drain', done);
      res.off('close', done);
      res.off('error', done);
      resolve();
    };
    const timer = setTimeout(() => {
      res.destroy();
      done();
    }, idleTimeoutMs || DEFAULT_IDLE_TIMEOUT_MS);
    timer.unref();
    res.on('drain', done);
    res.on('close', done);
    res.on('error', done);
  });
}

/**
 * Read the upstream SSE stream, translate every chunk, and hand each result to
 * `onResult`. Owns the idle watchdog: a silent stream is a fault, not a slow
 * model.
 */
async function consumeUpstream({ upstream, controller, config, logger, requestId, translateOptions, onResult }) {
  const parser = createSseParser();
  const decoder = new TextDecoder('utf-8');
  let usage;
  let stopped = false;
  let terminal = false;
  let failure;
  let idleTimer;
  let receivedBytes = 0;

  const armIdle = () => {
    clearTimeout(idleTimer);
    if (!(config.idleTimeoutMs > 0)) return;
    idleTimer = setTimeout(() => controller.abort(withCode(new Error('The upstream stream went silent.'), 'upstream_idle')), config.idleTimeoutMs);
    idleTimer.unref?.();
  };

  const emit = async (payload) => {
    if (stopped) return;
    if (payload === '[DONE]') {
      stopped = true;
      terminal = true;
      return;
    }
    let parsed;
    try {
      parsed = JSON.parse(payload);
    } catch {
      logger?.debug?.('upstream.sse.unparsable', { req: requestId });
      return;
    }
    if (parsed?.error != null) {
      throw withCode(new Error('The upstream stream reported an error.'), 'upstream_stream_failed');
    }
    if (Array.isArray(parsed?.choices) && parsed.choices.some((choice) => typeof choice?.finish_reason === 'string')) {
      terminal = true;
    }
    const result = translateChunk(parsed, translateOptions);
    await onResult(result);
    if (result.usage) usage = result.usage;
  };

  armIdle();
  try {
    const source = upstream.body ? Readable.fromWeb(upstream.body) : Readable.from([]);
    for await (const chunk of source) {
      receivedBytes += chunk.byteLength;
      if (receivedBytes > MAX_UPSTREAM_RESPONSE_BYTES) {
        throw withCode(new Error('The upstream response exceeded the proxy limit.'), 'upstream_response_too_large');
      }
      armIdle();
      for (const payload of parser.push(decoder.decode(chunk, { stream: true }))) {
        await emit(payload);
        if (stopped) break;
      }
      if (stopped) break;
    }
    if (!stopped) {
      for (const payload of parser.push(decoder.decode())) await emit(payload);
      if (!stopped) {
        for (const payload of parser.end()) await emit(payload);
      }
    }
  } catch (error) {
    failure = error;
    if (error?.code === 'upstream_response_too_large') controller.abort(error);
  } finally {
    clearTimeout(idleTimer);
  }

  // A clean socket close is not a finished answer. Accept either an explicit
  // [DONE] sentinel or a finish_reason; anything else means the upstream hung
  // up mid-stream and the client must see a fault, not a short success.
  if (!failure && !terminal) {
    failure = withCode(new Error('The upstream stream ended before a completion marker.'), 'upstream_truncated');
  }

  return { usage, failure };
}

async function readJsonBody(req, res, ctx, corsHeaders, writeError = sendError) {
  const { config } = ctx;
  const contentType = String(req.headers['content-type'] ?? '').toLowerCase();
  if (!contentType.includes('application/json')) {
    writeError(res, 415, { message: 'Content-Type must be application/json.', type: 'invalid_request_error', code: 'unsupported_media_type' }, corsHeaders);
    return null;
  }

  let raw;
  try {
    raw = await readBody(req, config.maxBodyBytes);
  } catch (error) {
    if (error?.code === 'body_too_large') {
      res.setHeader('connection', 'close');
      writeError(res, 413, { message: `Request body exceeds ${config.maxBodyBytes} bytes.`, type: 'invalid_request_error', code: 'body_too_large' }, corsHeaders);
      return null;
    }
    throw error;
  }

  let payload;
  try {
    payload = JSON.parse(raw.toString('utf8'));
  } catch {
    writeError(res, 400, { message: 'Request body is not valid JSON.', type: 'invalid_request_error', code: 'invalid_json' }, corsHeaders);
    return null;
  }
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
    writeError(res, 400, { message: 'Request body must be a JSON object.', type: 'invalid_request_error', code: 'invalid_request' }, corsHeaders);
    return null;
  }
  return payload;
}

/**
 * Validate, shape, and open one upstream chat. Every dialect reaches the API
 * through this function, so the seat contract has a single implementation.
 * Returns null when an error response has already been written.
 */
async function openChat({ payload, req, res, ctx, corsHeaders, requestId, writeError = sendError }) {
  const { config, logger, credentials, fetchImpl, roster } = ctx;

  if (typeof payload.model !== 'string' || payload.model.trim() === '') {
    writeError(res, 400, { message: 'model is required.', type: 'invalid_request_error', code: 'invalid_request', param: 'model' }, corsHeaders);
    return null;
  }
  let credential;
  try {
    credential = await credentials.ensure();
  } catch (error) {
    if (req.aborted || res.destroyed) {
      logger?.info?.('chat.client_closed', { req: requestId });
      return null;
    }
    if (sendCredentialFailure(res, error, corsHeaders, writeError)) return null;
    throw error;
  }
  // Resolve the roster for the same credential this turn will use, never a
  // second read that an account switch could redirect.
  const rosterSnapshot = await roster.ensureFresh(credential).catch(() => undefined);
  const model = roster.findModel(payload.model, rosterSnapshot);
  if (!model) {
    const requested = payload.model.trim().slice(0, 64);
    const available = roster.list(rosterSnapshot).map((entry) => entry.id).join(', ');
    writeError(res, 404, {
      message: `Model '${requested}' is not available. Available: ${available}.`,
      type: 'invalid_request_error',
      code: 'model_not_found',
      param: 'model',
    }, corsHeaders);
    return null;
  }

  const sessionId = sessionIdFor(req, payload);
  let shaped;
  try {
    shaped = shapeRequest({
      request: payload,
      model,
      sessionId,
      shape: config.shape,
      version: config.vibeVersion,
      privacy: config.privacy,
    });
  } catch (error) {
    if (error instanceof ShapeError) {
      writeError(res, error.status, { message: error.message, type: 'invalid_request_error', code: error.code, param: error.param }, corsHeaders);
      return null;
    }
    throw error;
  }
  if (shaped.dropped.length > 0) {
    logger?.debug?.('request.fields_dropped', { req: requestId, fields: shaped.dropped.join(',') });
  }

  const controller = new AbortController();
  const onClose = () => {
    if (!res.writableEnded) controller.abort(withCode(new Error('The client closed the connection.'), 'client_closed'));
  };
  res.on('close', onClose);

  if (controller.signal.aborted || req.aborted || res.destroyed) {
    logger?.info?.('chat.client_closed', { req: requestId });
    return null;
  }

  const headersTimer = config.timeoutMs > 0
    ? setTimeout(() => controller.abort(withCode(new Error('The upstream API did not answer in time.'), 'upstream_timeout')), config.timeoutMs)
    : undefined;
  headersTimer?.unref?.();

  let upstream;
  try {
    upstream = await fetchImpl(`${config.upstream}/chat/completions`, {
      method: 'POST',
      headers: buildUpstreamHeaders(config, credential, sessionId),
      body: JSON.stringify(shaped.body),
      redirect: 'error',
      signal: controller.signal,
    });
  } catch (error) {
    if (errorCodeOf(error, controller) === 'client_closed') {
      logger?.info?.('chat.client_closed', { req: requestId });
      return null;
    }
    const timeout = ['upstream_timeout'].includes(errorCodeOf(error, controller)) || error?.name === 'TimeoutError' || error?.name === 'AbortError';
    writeError(res, timeout ? 504 : 502, {
      message: timeout ? 'The upstream API did not answer in time.' : 'The upstream API could not be reached.',
      type: 'api_error',
      code: timeout ? 'upstream_timeout' : 'upstream_unreachable',
    }, corsHeaders);
    return null;
  } finally {
    if (!upstream || upstream.ok) clearTimeout(headersTimer);
  }

  const upstreamStatus = String(upstream.status);
  // Registered on the response as well, so the request log can report it.
  res.setHeader(UPSTREAM_STATUS_HEADER, upstreamStatus);
  const baseHeaders = { ...corsHeaders, [UPSTREAM_STATUS_HEADER]: upstreamStatus };

  if (!upstream.ok) {
    let text;
    try {
      text = await readCapped(upstream, 8_192, controller.signal);
    } finally {
      clearTimeout(headersTimer);
    }
    if (controller.signal.reason?.code === 'client_closed' || res.destroyed) {
      logger?.info?.('chat.client_closed', { req: requestId });
      return null;
    }
    const mapped = mapUpstreamError(upstream.status, text, { retryAfter: upstream.headers.get('retry-after') ?? undefined });
    const headers = { ...baseHeaders };
    if (mapped.retryAfter) headers['retry-after'] = mapped.retryAfter;
    logger?.warn?.('upstream.error', { req: requestId, status: upstream.status, code: mapped.code });
    writeError(res, mapped.status, { message: mapped.message, type: mapped.type, code: mapped.code, param: mapped.param ?? null }, headers);
    return null;
  }

  const responseId = `chatcmpl-${randomBytes(12).toString('hex')}`;
  const created = Math.floor(Date.now() / 1000);
  return {
    upstream,
    controller,
    model,
    sessionId,
    responseId,
    created,
    upstreamStatus,
    baseHeaders,
    translateOptions: { model: model.id, thinking: config.thinking, id: responseId, created },
  };
}

async function collectChat(prepared, ctx, requestId) {
  const accumulator = createCompletionAccumulator({
    model: prepared.model.id,
    fallbackId: prepared.responseId,
    created: prepared.created,
  });
  const { usage, failure } = await consumeUpstream({
    upstream: prepared.upstream,
    controller: prepared.controller,
    config: ctx.config,
    logger: ctx.logger,
    requestId,
    translateOptions: prepared.translateOptions,
    onResult: (result) => accumulator.push(result),
  });
  return { completion: accumulator.result(), usage, failure };
}

async function streamChat(prepared, ctx, requestId, onResult) {
  return consumeUpstream({
    upstream: prepared.upstream,
    controller: prepared.controller,
    config: ctx.config,
    logger: ctx.logger,
    requestId,
    translateOptions: prepared.translateOptions,
    onResult,
  });
}

function streamFailure(failure, controller) {
  const code = errorCodeOf(failure, controller);
  const timeout = code === 'upstream_idle' || code === 'upstream_timeout';
  const truncated = code === 'upstream_truncated';
  const tooLarge = code === 'upstream_response_too_large';
  return {
    code,
    timeout,
    message: timeout
      ? 'The upstream stream went silent and was closed.'
      : truncated
        ? 'The upstream stream ended before a completion marker.'
        : tooLarge
          ? 'The upstream response exceeded the proxy limit.'
          : 'The upstream stream failed.',
    type: 'api_error',
    errorCode: timeout ? 'upstream_idle_timeout' : truncated || tooLarge ? code : 'upstream_stream_failed',
  };
}

function writeSseHead(res, baseHeaders, req) {
  res.writeHead(200, {
    ...baseHeaders,
    'content-type': 'text/event-stream; charset=utf-8',
    'cache-control': 'no-cache, no-transform',
    connection: 'keep-alive',
    'x-accel-buffering': 'no',
  });
  res.flushHeaders?.();
  req?.socket?.setNoDelay?.(true);
}

async function writeNamedFrames(res, events, idleTimeoutMs) {
  for (const event of events) await writeFrame(res, formatNamedSse(event), idleTimeoutMs);
}

function sendAnthropicError(res, status, spec, headers = {}) {
  const type = status === 401
    ? 'authentication_error'
    : status === 429
      ? 'rate_limit_error'
      : status >= 500
        ? 'api_error'
        : 'invalid_request_error';
  sendJson(res, status, { type: 'error', error: { type, message: spec.message } }, headers);
}

function compatFailure(res, error, corsHeaders, writeError = sendError) {
  if (error instanceof CompatError) {
    writeError(res, error.status, { message: error.message, type: 'invalid_request_error', code: error.code, param: error.param }, corsHeaders);
    return true;
  }
  return false;
}

async function handleChat(req, res, ctx) {
  const { logger, corsHeaders, requestId } = ctx;
  const payload = await readJsonBody(req, res, ctx, corsHeaders);
  if (!payload) return;

  const prepared = await openChat({ payload, req, res, ctx, corsHeaders, requestId });
  if (!prepared) return;

  const wantsStream = payload.stream === true;
  const wantsUsage = payload.stream_options?.include_usage === true;

  if (!wantsStream) {
    const { completion, failure } = await collectChat(prepared, ctx, requestId);
    if (failure) {
      const failed = streamFailure(failure, prepared.controller);
      if (failed.code === 'client_closed') {
        logger?.info?.('chat.client_closed', { req: requestId });
        return;
      }
      sendError(res, failed.timeout ? 504 : 502, {
        message: failed.message,
        type: 'api_error',
        code: failed.errorCode,
      }, prepared.baseHeaders);
      return;
    }
    sendJson(res, 200, completion, prepared.baseHeaders);
    logger?.info?.('chat.completed', { req: requestId, model: prepared.model.id, stream: false, upstream: prepared.upstreamStatus });
    return;
  }

  writeSseHead(res, prepared.baseHeaders, req);
  const { usage, failure } = await streamChat(prepared, ctx, requestId, async ({ chunks }) => {
    for (const chunk of chunks) await writeFrame(res, formatSse(chunk), ctx.config.idleTimeoutMs);
  });

  if (failure) {
    const failed = streamFailure(failure, prepared.controller);
    if (failed.code !== 'client_closed') {
      const envelope = errorEnvelope({
        message: failed.message,
        type: 'api_error',
        code: failed.errorCode,
      });
      await writeFrame(res, formatSse(envelope), ctx.config.idleTimeoutMs);
      logger?.warn?.('chat.stream_failed', { req: requestId, code: failed.code ?? 'unknown' });
    }
  } else if (wantsUsage && usage) {
    await writeFrame(res, formatSse(usageChunk({ id: prepared.responseId, model: prepared.model.id, created: prepared.created, usage })), ctx.config.idleTimeoutMs);
  }

  if (!failure) await writeFrame(res, 'data: [DONE]\n\n', ctx.config.idleTimeoutMs);
  if (!res.writableEnded) res.end();
  logger?.info?.('chat.completed', { req: requestId, model: prepared.model.id, stream: true, upstream: prepared.upstreamStatus, usage: usage ? 'included' : 'none' });
}

async function handleResponses(req, res, ctx) {
  const { logger, corsHeaders, requestId } = ctx;
  const payload = await readJsonBody(req, res, ctx, corsHeaders);
  if (!payload) return;

  let chatPayload;
  try {
    chatPayload = responsesToChat(payload);
  } catch (error) {
    if (compatFailure(res, error, corsHeaders)) return;
    throw error;
  }

  const prepared = await openChat({ payload: chatPayload, req, res, ctx, corsHeaders, requestId });
  if (!prepared) return;

  const id = `resp_${prepared.responseId.slice('chatcmpl-'.length)}`;
  if (payload.stream !== true) {
    const { completion, failure } = await collectChat(prepared, ctx, requestId);
    if (failure) {
      const failed = streamFailure(failure, prepared.controller);
      if (failed.code === 'client_closed') return;
      sendError(res, failed.timeout ? 504 : 502, {
        message: failed.message,
        type: 'api_error',
        code: failed.errorCode,
      }, prepared.baseHeaders);
      return;
    }
    sendJson(res, 200, completionToResponse(completion, {
      id,
      model: prepared.model.id,
      createdAt: prepared.created,
      request: payload,
    }), prepared.baseHeaders);
    logger?.info?.('responses.completed', { req: requestId, model: prepared.model.id, stream: false, upstream: prepared.upstreamStatus });
    return;
  }

  writeSseHead(res, prepared.baseHeaders, req);
  const writer = createResponsesStream({ id, model: prepared.model.id, createdAt: prepared.created, request: payload });
  await writeNamedFrames(res, writer.start(), ctx.config.idleTimeoutMs);
  const { failure } = await streamChat(prepared, ctx, requestId, async (result) => {
    await writeNamedFrames(res, writer.push(result), ctx.config.idleTimeoutMs);
  });

  if (failure) {
    const failed = streamFailure(failure, prepared.controller);
    if (failed.code !== 'client_closed') {
      await writeNamedFrames(res, writer.fail(failed.message), ctx.config.idleTimeoutMs);
      logger?.warn?.('responses.stream_failed', { req: requestId, code: failed.code ?? 'unknown' });
    }
  } else {
    await writeNamedFrames(res, writer.close(), ctx.config.idleTimeoutMs);
  }
  if (!res.writableEnded) res.end();
  logger?.info?.('responses.completed', { req: requestId, model: prepared.model.id, stream: true, upstream: prepared.upstreamStatus });
}

async function handleAnthropic(req, res, ctx) {
  const { logger, corsHeaders, requestId } = ctx;
  const payload = await readJsonBody(req, res, ctx, corsHeaders, sendAnthropicError);
  if (!payload) return;

  let chatPayload;
  try {
    chatPayload = anthropicToChat(payload);
  } catch (error) {
    if (compatFailure(res, error, corsHeaders, sendAnthropicError)) return;
    throw error;
  }

  const prepared = await openChat({
    payload: chatPayload,
    req,
    res,
    ctx,
    corsHeaders,
    requestId,
    writeError: sendAnthropicError,
  });
  if (!prepared) return;

  const id = `msg_${prepared.responseId.slice('chatcmpl-'.length)}`;
  if (payload.stream !== true) {
    const { completion, failure } = await collectChat(prepared, ctx, requestId);
    if (failure) {
      const failed = streamFailure(failure, prepared.controller);
      if (failed.code === 'client_closed') return;
      sendAnthropicError(res, failed.timeout ? 504 : 502, {
        message: failed.message,
        type: 'api_error',
        code: failed.errorCode,
      }, prepared.baseHeaders);
      return;
    }
    sendJson(res, 200, completionToMessage(completion, {
      id,
      model: prepared.model.id,
      request: payload,
      thinking: ctx.config.thinking !== 'off',
    }), prepared.baseHeaders);
    logger?.info?.('messages.completed', { req: requestId, model: prepared.model.id, stream: false, upstream: prepared.upstreamStatus });
    return;
  }

  writeSseHead(res, prepared.baseHeaders, req);
  const writer = createAnthropicStream({ id, model: prepared.model.id });
  await writeNamedFrames(res, writer.start(), ctx.config.idleTimeoutMs);
  const { failure } = await streamChat(prepared, ctx, requestId, async (result) => {
    await writeNamedFrames(res, writer.push(result), ctx.config.idleTimeoutMs);
  });

  if (failure) {
    const failed = streamFailure(failure, prepared.controller);
    if (failed.code !== 'client_closed') {
      await writeNamedFrames(res, writer.fail(failed.message), ctx.config.idleTimeoutMs);
      logger?.warn?.('messages.stream_failed', { req: requestId, code: failed.code ?? 'unknown' });
    }
  } else {
    await writeNamedFrames(res, writer.close(), ctx.config.idleTimeoutMs);
  }
  if (!res.writableEnded) res.end();
  logger?.info?.('messages.completed', { req: requestId, model: prepared.model.id, stream: true, upstream: prepared.upstreamStatus });
}

async function handleCompletions(req, res, ctx) {
  const { logger, corsHeaders, requestId } = ctx;
  const payload = await readJsonBody(req, res, ctx, corsHeaders);
  if (!payload) return;

  let chatPayload;
  try {
    chatPayload = completionRequestToChat(payload);
  } catch (error) {
    if (compatFailure(res, error, corsHeaders)) return;
    throw error;
  }

  const prepared = await openChat({ payload: chatPayload, req, res, ctx, corsHeaders, requestId });
  if (!prepared) return;

  const id = `cmpl-${prepared.responseId.slice('chatcmpl-'.length)}`;
  if (payload.stream !== true) {
    const { completion, failure } = await collectChat(prepared, ctx, requestId);
    if (failure) {
      const failed = streamFailure(failure, prepared.controller);
      if (failed.code === 'client_closed') return;
      sendError(res, failed.timeout ? 504 : 502, {
        message: failed.message,
        type: 'api_error',
        code: failed.errorCode,
      }, prepared.baseHeaders);
      return;
    }
    sendJson(res, 200, completionToText(completion, {
      id,
      model: prepared.model.id,
      created: prepared.created,
    }), prepared.baseHeaders);
    logger?.info?.('completions.completed', { req: requestId, model: prepared.model.id, stream: false, upstream: prepared.upstreamStatus });
    return;
  }

  writeSseHead(res, prepared.baseHeaders, req);
  const writer = createTextCompletionStream({ id, model: prepared.model.id, created: prepared.created });
  const wantsUsage = payload.stream_options?.include_usage === true;
  const { usage, failure } = await streamChat(prepared, ctx, requestId, async (result) => {
    for (const frame of writer.push(result)) await writeFrame(res, formatSse(frame), ctx.config.idleTimeoutMs);
  });

  if (failure) {
    const failed = streamFailure(failure, prepared.controller);
    if (failed.code !== 'client_closed') {
      await writeFrame(res, formatSse(errorEnvelope({
        message: failed.message,
        type: 'api_error',
        code: failed.errorCode,
      })), ctx.config.idleTimeoutMs);
      logger?.warn?.('completions.stream_failed', { req: requestId, code: failed.code ?? 'unknown' });
    }
  } else {
    for (const frame of writer.finish()) await writeFrame(res, formatSse(frame), ctx.config.idleTimeoutMs);
    if (wantsUsage && usage) await writeFrame(res, formatSse(writer.usage(usage)), ctx.config.idleTimeoutMs);
  }
  if (!failure) await writeFrame(res, 'data: [DONE]\n\n', ctx.config.idleTimeoutMs);
  if (!res.writableEnded) res.end();
  logger?.info?.('completions.completed', { req: requestId, model: prepared.model.id, stream: true, upstream: prepared.upstreamStatus });
}

async function handleAnthropicCountTokens(req, res, ctx) {
  const { corsHeaders, roster } = ctx;
  const payload = await readJsonBody(req, res, ctx, corsHeaders, sendAnthropicError);
  if (!payload) return;
  const rosterSnapshot = await roster.ensureFresh().catch(() => undefined);
  const model = roster.findModel(payload.model, rosterSnapshot);
  if (!model) {
    sendAnthropicError(res, 404, {
      message: `Model '${String(payload.model ?? '').slice(0, 64)}' is not available.`,
      type: 'invalid_request_error',
      code: 'model_not_found',
      param: 'model',
    }, corsHeaders);
    return;
  }
  try {
    anthropicToChat(payload);
  } catch (error) {
    if (compatFailure(res, error, corsHeaders, sendAnthropicError)) return;
    throw error;
  }
  sendJson(res, 200, { input_tokens: estimateAnthropicInputTokens(payload) }, {
    ...corsHeaders,
    'x-mistral-vibe-proxy-count': 'approximate',
  });
}

async function handleStatus(res, ctx, corsHeaders) {
  const { config, credentials } = ctx;
  const status = await credentials.status();
  sendJson(res, 200, {
    proxy: { name: 'mistral-vibe-proxy', version: VERSION },
    upstream: config.upstream,
    shape: config.shape,
    thinking: config.thinking,
    privacy: config.privacy,
    vibe_version: config.vibeVersion,
    credential: {
      kind: status.kind,
      subject: status.subject ?? null,
      expires_in_seconds: status.expiresInSeconds ?? null,
      tenant: status.tenantPrefix ?? null,
      needs_login: status.needsLogin === true,
    },
    limits: {
      max_body_bytes: config.maxBodyBytes,
      idle_timeout_ms: config.idleTimeoutMs,
      timeout_ms: config.timeoutMs,
    },
  }, corsHeaders);
}

async function handleQuota(res, ctx, corsHeaders) {
  try {
    const quota = await ctx.credentials.quota();
    sendJson(res, 200, quota, corsHeaders);
  } catch (error) {
    if (sendCredentialFailure(res, error, corsHeaders)) return;
    throw error;
  }
}

/**
 * Accept the base URL with or without `/v1`: clients disagree about whose job
 * the prefix is. `/healthz` stays unprefixed.
 */
function canonicalPath(pathname) {
  let value = String(pathname || '/').replace(/\/+$/, '') || '/';
  value = value.replace(/^\/v1\/v1(?=\/|$)/, '/v1');
  if (value === '/healthz' || value === '/v1' || value.startsWith('/v1/')) return value;
  return `/v1${value.startsWith('/') ? value : `/${value}`}`;
}

async function handleRequest(req, res, ctx) {
  const { config, logger, credentials } = ctx;
  const started = Date.now();
  const requestId = randomBytes(4).toString('hex');
  res.setHeader('x-request-id', requestId);
  res.setHeader('x-mistral-vibe-proxy', VERSION);

  const method = req.method ?? 'GET';
  const url = new URL(req.url ?? '/', 'http://placeholder');
  const pathname = canonicalPath(url.pathname);
  const anthropicRequest = typeof req.headers['anthropic-version'] === 'string';
  const routeError = pathname === '/v1/messages' || pathname === '/v1/messages/count_tokens'
    ? sendAnthropicError
    : sendError;
  const state = ctx.state;
  const logLine = { req: requestId, method, path: pathname };

  try {
    if (!hostAllowed(req.headers.host, config, state)) {
      routeError(res, 400, { message: 'The Host header is not allowed by this proxy.', type: 'invalid_request_error', code: 'invalid_host' });
      logger?.warn?.('request.rejected', { ...logLine, reason: 'host' });
      return;
    }

    const origin = req.headers.origin;
    let corsHeaders = {};
    if (typeof origin === 'string' && origin !== '') {
      if (!config.allowOrigins.includes(origin)) {
        routeError(res, 403, { message: 'This Origin is not allowed by the proxy.', type: 'permission_error', code: 'origin_not_allowed' });
        logger?.warn?.('request.rejected', { ...logLine, reason: 'origin' });
        return;
      }
      corsHeaders = corsHeadersFor(origin);
    }

    if (method === 'OPTIONS') {
      res.writeHead(204, corsHeaders);
      res.end();
      return;
    }

    if (pathname === '/healthz') {
      if (method !== 'GET' && method !== 'HEAD') {
        methodNotAllowed(res, ['GET', 'HEAD'], corsHeaders);
        return;
      }
      sendJson(res, 200, { status: 'ok', version: VERSION, uptime_seconds: Math.round(process.uptime()) }, corsHeaders);
      return;
    }

    if (!isAuthorized(req, config)) {
      routeError(res, 401, { message: 'Invalid proxy token.', type: 'invalid_request_error', code: 'invalid_api_key' }, corsHeaders);
      logger?.warn?.('request.rejected', { ...logLine, reason: 'token' });
      return;
    }

    if (pathname === '/v1/models') {
      if (method !== 'GET' && method !== 'HEAD') {
        methodNotAllowed(res, ['GET', 'HEAD'], corsHeaders);
        return;
      }
      const rosterSnapshot = await ctx.roster.ensureFresh().catch(() => undefined);
      const models = ctx.roster.list(rosterSnapshot);
      sendJson(res, 200, anthropicRequest ? anthropicModelListPayload(models) : modelListPayload(models), corsHeaders);
      return;
    }

    if (pathname.startsWith('/v1/models/')) {
      if (method !== 'GET' && method !== 'HEAD') {
        methodNotAllowed(res, ['GET', 'HEAD'], corsHeaders);
        return;
      }
      let id;
      try {
        id = decodeURIComponent(pathname.slice('/v1/models/'.length));
      } catch {
        sendError(res, 400, { message: 'Malformed model id.', type: 'invalid_request_error', code: 'invalid_request', param: 'model' }, corsHeaders);
        return;
      }
      const rosterSnapshot = await ctx.roster.ensureFresh().catch(() => undefined);
      const model = ctx.roster.findModel(id, rosterSnapshot);
      if (!model) {
        sendError(res, 404, { message: `Model '${id.slice(0, 64)}' is not available.`, type: 'invalid_request_error', code: 'model_not_found', param: 'model' }, corsHeaders);
        return;
      }
      sendJson(res, 200, anthropicRequest ? anthropicModelPayload(model) : modelPayload(model), corsHeaders);
      return;
    }

    if (pathname === '/v1/chat/completions') {
      if (method !== 'POST') {
        methodNotAllowed(res, ['POST'], corsHeaders);
        return;
      }
      await handleChat(req, res, { ...ctx, requestId, corsHeaders });
      return;
    }

    if (pathname === '/v1/completions') {
      if (method !== 'POST') {
        methodNotAllowed(res, ['POST'], corsHeaders);
        return;
      }
      await handleCompletions(req, res, { ...ctx, requestId, corsHeaders });
      return;
    }

    if (pathname === '/v1/responses') {
      if (method !== 'POST') {
        methodNotAllowed(res, ['POST'], corsHeaders);
        return;
      }
      await handleResponses(req, res, { ...ctx, requestId, corsHeaders });
      return;
    }

    if (pathname === '/v1/messages/count_tokens') {
      if (method !== 'POST') {
        methodNotAllowed(res, ['POST'], corsHeaders, sendAnthropicError);
        return;
      }
      await handleAnthropicCountTokens(req, res, { ...ctx, requestId, corsHeaders });
      return;
    }

    if (pathname === '/v1/messages') {
      if (method !== 'POST') {
        methodNotAllowed(res, ['POST'], corsHeaders, sendAnthropicError);
        return;
      }
      await handleAnthropic(req, res, { ...ctx, requestId, corsHeaders });
      return;
    }

    if (pathname === '/v1/proxy/status') {
      if (method !== 'GET' && method !== 'HEAD') {
        methodNotAllowed(res, ['GET', 'HEAD'], corsHeaders);
        return;
      }
      await handleStatus(res, ctx, corsHeaders);
      return;
    }

    if (pathname === '/v1/proxy/quota') {
      if (method !== 'GET' && method !== 'HEAD') {
        methodNotAllowed(res, ['GET', 'HEAD'], corsHeaders);
        return;
      }
      await handleQuota(res, ctx, corsHeaders);
      return;
    }

    sendError(res, 404, { message: `Unknown route ${pathname}.`, type: 'invalid_request_error', code: 'unknown_route' }, corsHeaders);
  } finally {
    logger?.info?.('request', {
      ...logLine,
      status: res.statusCode,
      ms: Date.now() - started,
      upstream: res.getHeader(UPSTREAM_STATUS_HEADER) ?? undefined,
    });
  }
}

export function createProxyServer({ config, logger, credentials, fetchImpl = fetch, roster = createReviewedRoster() }) {
  const state = { boundPort: config.port };
  const server = http.createServer((req, res) => {
    handleRequest(req, res, { config, logger, credentials, fetchImpl, roster, state }).catch((error) => {
      logger?.error?.('request.failed', { code: error?.code ?? 'internal_error' });
      if (!res.headersSent) {
        sendError(res, 500, { message: 'Internal proxy error.', type: 'api_error', code: 'internal_error' });
      } else {
        res.destroy();
      }
    });
  });
  server.on('listening', () => {
    const address = server.address();
    if (address && typeof address === 'object') state.boundPort = address.port;
  });
  return server;
}
