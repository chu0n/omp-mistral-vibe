/**
 * The HTTP surface: routing, guards, and the chat pipeline.
 *
 * One upstream stream path serves both client modes. A streaming client gets
 * translated frames as they arrive; a non-streaming client gets the same
 * deltas assembled into a `chat.completion`, so the two answers cannot diverge.
 */

import http from 'node:http';
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { Readable } from 'node:stream';
import { VERSION } from './config.mjs';
import { MODEL_IDS, findModel, modelListPayload, modelPayload } from './catalog.mjs';
import { ShapeError, conversationKeyFor, shapeRequest, uuidFromHash } from './shape.mjs';
import { createCompletionAccumulator, createSseParser, formatSse, translateChunk, usageChunk } from './translate.mjs';
import { AuthError } from './auth.mjs';
import { StoreError } from './store.mjs';

export const UPSTREAM_STATUS_HEADER = 'x-mistral-vibe-proxy-upstream-status';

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

function sendCredentialFailure(res, error, corsHeaders) {
  if (error instanceof AuthError) {
    const status = error.status ?? 401;
    const headers = { ...corsHeaders };
    if (error.retryable) headers['retry-after'] = '30';
    sendError(res, status, { message: error.message, type: status >= 500 ? 'api_error' : 'authentication_error', code: error.code }, headers);
    return true;
  }
  if (error instanceof StoreError) {
    sendError(res, 500, { message: error.message, type: 'api_error', code: 'credential_unreadable' }, corsHeaders);
    return true;
  }
  return false;
}


function methodNotAllowed(res, allow, headers = {}) {
  sendError(res, 405, { message: `Method not allowed. Allowed: ${allow.join(', ')}.`, type: 'invalid_request_error', code: 'method_not_allowed' }, { ...headers, allow: allow.join(', ') });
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

async function readCapped(response, limit) {
  if (!response.body) return '';
  const reader = response.body.getReader();
  const chunks = [];
  let size = 0;
  try {
    for (;;) {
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
  const header = req.headers.authorization;
  if (typeof header !== 'string') return false;
  const match = /^Bearer\s+(.+)$/i.exec(header.trim());
  if (!match) return false;
  return constantTimeEquals(match[1].trim(), config.token);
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
    'access-control-allow-headers': 'authorization, content-type',
    'access-control-max-age': '600',
    vary: 'origin',
  };
}

function parseUpstreamError(bodyText) {
  try {
    const parsed = JSON.parse(bodyText);
    const candidate = parsed?.error ?? (Array.isArray(parsed?.detail) ? parsed.detail[0] : parsed);
    return {
      code: typeof candidate?.code === 'string' ? candidate.code : typeof candidate?.type === 'string' ? candidate.type : undefined,
      message: typeof candidate?.message === 'string' ? candidate.message : typeof candidate?.msg === 'string' ? candidate.msg : undefined,
      loc: Array.isArray(candidate?.loc) ? candidate.loc.map(String) : undefined,
    };
  } catch {
    return {};
  }
}

/**
 * Map an upstream failure onto an OpenAI envelope. The real upstream status and
 * code stay visible: a 402 is the signal that a turn left the seat, and hiding
 * it makes the one diagnosable failure undiagnosable.
 */
export function mapUpstreamError(status, bodyText = '', { retryAfter } = {}) {
  const parsed = parseUpstreamError(bodyText);
  const detail = parsed.code ? ` (${parsed.code})` : '';

  if (status === 402) {
    return {
      status: 402,
      type: 'insufficient_quota',
      code: parsed.code ?? 'billing_api_budget_exhausted',
      param: null,
      retryAfter,
      message: 'The turn was billed to the API allowance, and that allowance cannot cover it. The request did not carry the Vibe client shape, or the shape was rejected upstream.',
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
      code: parsed.code ?? 'rate_limited',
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

async function writeFrame(res, text) {
  if (res.writableEnded || res.destroyed) return;
  if (res.write(text)) return;
  await new Promise((resolve) => {
    const done = () => {
      res.off('drain', done);
      res.off('close', done);
      res.off('error', done);
      resolve();
    };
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
  let failure;
  let idleTimer;

  const armIdle = () => {
    if (idleTimer) clearTimeout(idleTimer);
    if (!(config.idleTimeoutMs > 0)) return;
    idleTimer = setTimeout(() => controller.abort(withCode(new Error('The upstream stream went silent.'), 'upstream_idle')), config.idleTimeoutMs);
    idleTimer.unref?.();
  };

  const emit = async (payload) => {
    if (stopped) return;
    if (payload === '[DONE]') {
      stopped = true;
      return;
    }
    let parsed;
    try {
      parsed = JSON.parse(payload);
    } catch {
      logger?.debug?.('upstream.sse.unparsable', { req: requestId });
      return;
    }
    const result = translateChunk(parsed, translateOptions);
    await onResult(result);
    if (result.usage) usage = result.usage;
  };

  armIdle();
  try {
    const source = upstream.body ? Readable.fromWeb(upstream.body) : Readable.from([]);
    for await (const chunk of source) {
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
  } finally {
    if (idleTimer) clearTimeout(idleTimer);
  }

  return { usage, failure };
}

async function handleChat(req, res, ctx) {
  const { config, logger, credentials, fetchImpl, corsHeaders, requestId } = ctx;

  const contentType = String(req.headers['content-type'] ?? '').toLowerCase();
  if (!contentType.includes('application/json')) {
    sendError(res, 415, { message: 'Content-Type must be application/json.', type: 'invalid_request_error', code: 'unsupported_media_type' }, corsHeaders);
    return;
  }

  let raw;
  try {
    raw = await readBody(req, config.maxBodyBytes);
  } catch (error) {
    if (error?.code === 'body_too_large') {
      res.setHeader('connection', 'close');
      sendError(res, 413, { message: `Request body exceeds ${config.maxBodyBytes} bytes.`, type: 'invalid_request_error', code: 'body_too_large' }, corsHeaders);
      return;
    }
    throw error;
  }

  let payload;
  try {
    payload = JSON.parse(raw.toString('utf8'));
  } catch {
    sendError(res, 400, { message: 'Request body is not valid JSON.', type: 'invalid_request_error', code: 'invalid_json' }, corsHeaders);
    return;
  }
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
    sendError(res, 400, { message: 'Request body must be a JSON object.', type: 'invalid_request_error', code: 'invalid_request' }, corsHeaders);
    return;
  }
  if (typeof payload.model !== 'string' || payload.model.trim() === '') {
    sendError(res, 400, { message: 'model is required.', type: 'invalid_request_error', code: 'invalid_request', param: 'model' }, corsHeaders);
    return;
  }

  const model = findModel(payload.model);
  if (!model) {
    const requested = payload.model.trim().slice(0, 64);
    sendError(res, 404, {
      message: `Model '${requested}' is not available. Available: ${MODEL_IDS.join(', ')}.`,
      type: 'invalid_request_error',
      code: 'model_not_found',
      param: 'model',
    }, corsHeaders);
    return;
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
      sendError(res, error.status, { message: error.message, type: 'invalid_request_error', code: error.code, param: error.param }, corsHeaders);
      return;
    }
    throw error;
  }
  if (shaped.dropped.length > 0) {
    logger?.debug?.('request.fields_dropped', { req: requestId, fields: shaped.dropped.join(',') });
  }

  let credential;
  try {
    credential = await credentials.ensure();
  } catch (error) {
    if (sendCredentialFailure(res, error, corsHeaders)) return;
    throw error;
  }

  const controller = new AbortController();
  const onClose = () => {
    if (!res.writableEnded) controller.abort(withCode(new Error('The client closed the connection.'), 'client_closed'));
  };
  res.on('close', onClose);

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
      signal: controller.signal,
    });
  } catch (error) {
    if (errorCodeOf(error, controller) === 'client_closed') {
      logger?.info?.('chat.client_closed', { req: requestId });
      return;
    }
    const timeout = ['upstream_timeout'].includes(errorCodeOf(error, controller)) || error?.name === 'TimeoutError' || error?.name === 'AbortError';
    sendError(res, timeout ? 504 : 502, {
      message: timeout ? 'The upstream API did not answer in time.' : 'The upstream API could not be reached.',
      type: 'api_error',
      code: timeout ? 'upstream_timeout' : 'upstream_unreachable',
    }, corsHeaders);
    return;
  } finally {
    if (headersTimer) clearTimeout(headersTimer);
  }

  const upstreamStatus = String(upstream.status);
  // Registered on the response as well, so the request log can report it.
  res.setHeader(UPSTREAM_STATUS_HEADER, upstreamStatus);
  const baseHeaders = { ...corsHeaders, [UPSTREAM_STATUS_HEADER]: upstreamStatus };

  if (!upstream.ok) {
    const text = await readCapped(upstream, 8_192);
    const mapped = mapUpstreamError(upstream.status, text, { retryAfter: upstream.headers.get('retry-after') ?? undefined });
    const headers = { ...baseHeaders };
    if (mapped.retryAfter) headers['retry-after'] = mapped.retryAfter;
    logger?.warn?.('upstream.error', { req: requestId, status: upstream.status, code: mapped.code });
    sendError(res, mapped.status, { message: mapped.message, type: mapped.type, code: mapped.code, param: mapped.param ?? null }, headers);
    return;
  }

  const wantsStream = payload.stream === true;
  const wantsUsage = payload.stream_options?.include_usage === true;
  const responseId = `chatcmpl-${randomBytes(12).toString('hex')}`;
  const created = Math.floor(Date.now() / 1000);
  const translateOptions = { model: model.id, thinking: config.thinking, id: responseId, created };

  if (!wantsStream) {
    const accumulator = createCompletionAccumulator({ model: model.id, fallbackId: responseId, created });
    const { failure } = await consumeUpstream({
      upstream,
      controller,
      config,
      logger,
      requestId,
      translateOptions,
      onResult: (result) => accumulator.push(result),
    });
    if (failure) {
      const code = errorCodeOf(failure, controller);
      if (code === 'client_closed') {
        logger?.info?.('chat.client_closed', { req: requestId });
        return;
      }
      const timeout = code === 'upstream_idle' || code === 'upstream_timeout';
      sendError(res, timeout ? 504 : 502, {
        message: timeout ? 'The upstream stream went silent.' : 'The upstream stream failed.',
        type: 'api_error',
        code: timeout ? 'upstream_idle_timeout' : 'upstream_stream_failed',
      }, baseHeaders);
      return;
    }
    sendJson(res, 200, accumulator.result(), baseHeaders);
    logger?.info?.('chat.completed', { req: requestId, model: model.id, stream: false, upstream: upstreamStatus });
    return;
  }

  res.writeHead(200, {
    ...baseHeaders,
    'content-type': 'text/event-stream; charset=utf-8',
    'cache-control': 'no-cache, no-transform',
    connection: 'keep-alive',
    'x-accel-buffering': 'no',
  });
  res.flushHeaders?.();
  req.socket?.setNoDelay?.(true);

  const { usage, failure } = await consumeUpstream({
    upstream,
    controller,
    config,
    logger,
    requestId,
    translateOptions,
    onResult: async ({ chunks }) => {
      for (const chunk of chunks) await writeFrame(res, formatSse(chunk));
    },
  });

  if (failure) {
    const code = errorCodeOf(failure, controller);
    if (code !== 'client_closed') {
      const timeout = code === 'upstream_idle' || code === 'upstream_timeout';
      const envelope = errorEnvelope({
        message: timeout ? 'The upstream stream went silent and was closed.' : 'The upstream stream failed.',
        type: 'api_error',
        code: timeout ? 'upstream_idle_timeout' : 'upstream_stream_failed',
      });
      await writeFrame(res, formatSse(envelope));
      logger?.warn?.('chat.stream_failed', { req: requestId, code: code ?? 'unknown' });
    }
  } else if (wantsUsage && usage) {
    await writeFrame(res, formatSse(usageChunk({ id: responseId, model: model.id, created, usage })));
  }

  await writeFrame(res, 'data: [DONE]\n\n');
  if (!res.writableEnded) res.end();
  logger?.info?.('chat.completed', { req: requestId, model: model.id, stream: true, upstream: upstreamStatus, usage: usage ? 'included' : 'none' });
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

async function handleRequest(req, res, ctx) {
  const { config, logger, credentials } = ctx;
  const started = Date.now();
  const requestId = randomBytes(4).toString('hex');
  res.setHeader('x-request-id', requestId);
  res.setHeader('x-mistral-vibe-proxy', VERSION);

  const method = req.method ?? 'GET';
  const url = new URL(req.url ?? '/', 'http://placeholder');
  const pathname = url.pathname;
  const state = ctx.state;
  const logLine = { req: requestId, method, path: pathname };

  try {
    if (!hostAllowed(req.headers.host, config, state)) {
      sendError(res, 400, { message: 'The Host header is not allowed by this proxy.', type: 'invalid_request_error', code: 'invalid_host' });
      logger?.warn?.('request.rejected', { ...logLine, reason: 'host' });
      return;
    }

    const origin = req.headers.origin;
    let corsHeaders = {};
    if (typeof origin === 'string' && origin !== '') {
      if (!config.allowOrigins.includes(origin)) {
        sendError(res, 403, { message: 'This Origin is not allowed by the proxy.', type: 'permission_error', code: 'origin_not_allowed' });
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
      sendError(res, 401, { message: 'Invalid proxy token.', type: 'invalid_request_error', code: 'invalid_api_key' }, corsHeaders);
      logger?.warn?.('request.rejected', { ...logLine, reason: 'token' });
      return;
    }

    if (pathname === '/v1/models') {
      if (method !== 'GET' && method !== 'HEAD') {
        methodNotAllowed(res, ['GET', 'HEAD'], corsHeaders);
        return;
      }
      sendJson(res, 200, modelListPayload(), corsHeaders);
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
      const model = findModel(id);
      if (!model) {
        sendError(res, 404, { message: `Model '${id.slice(0, 64)}' is not available.`, type: 'invalid_request_error', code: 'model_not_found', param: 'model' }, corsHeaders);
        return;
      }
      sendJson(res, 200, modelPayload(model), corsHeaders);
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

export function createProxyServer({ config, logger, credentials, fetchImpl = fetch }) {
  const state = { boundPort: config.port };
  const server = http.createServer((req, res) => {
    handleRequest(req, res, { config, logger, credentials, fetchImpl, state }).catch((error) => {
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
