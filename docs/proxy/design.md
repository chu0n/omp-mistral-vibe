# Proxy design

`proxy/` is a standalone server for one Mistral Vibe seat. It accepts OpenAI
Chat Completions, legacy completions, OpenAI Responses, and Anthropic Messages.
It is optional, independent of the OMP extension, and implemented in plain ESM
JavaScript on Node 20.10 or newer with no runtime dependencies.

The design follows one rule: the request shape is the contract. The API picks
the allowance by the client identity a request carries, not by the editor that
sent it (B-4, B-6), so the proxy reproduces the captured CLI shape and rebuilds
every body from an allowlist rather than forwarding what a client sent.

## Provenance

An earlier local `MistralVibeProxy` prototype established the basic relay
method: swap in the Vibe bearer, set the client identity and metadata, and
forward. It is the idea, not the reference. The measured captures in
[protocol/requests](../protocol/requests.md) decide the fields; the prototype's
static session id, random per-call message id, tool-presence `call_type`,
`x86_64` arch spelling, wildcard CORS, and billing-error scrubbing are
deliberately not carried forward.

## Scope and non-goals

| In scope | Out of scope |
|---|---|
| `POST /v1/chat/completions`, `/v1/completions`, `/v1/responses`, `/v1/messages` | Embeddings, OCR, audio, files, batches |
| Streaming and non-streaming for all four chat dialects | Server-side Responses state, exact tokenizer, built-in server tools |
| Approximate Anthropic `count_tokens` and Anthropic model shapes | Billing or accounting from the estimate |
| `GET /v1/models` and one model by id | Model catalogue discovery beyond the six ids |
| `GET /healthz`, `/v1/proxy/status`, `/v1/proxy/quota` | Management UI, usage history, multi-account pools |
| Six seat models with their ladders, prices, and aliases | Sharing a seat between people, resale, per-client quotas |
| OIDC device grant, or one static Vibe key | Reading the CLI's credential store, keyring integration |
| One credential, one local operator | A second upstream endpoint or a second credential store |

## Relationship to the provider

The OMP extension registers provider id `mistral-vibe` and keys its credential
by that exact id (O-15). The proxy has no provider id and no OMP state: it does
not read `~/.omp`, does not import `extensions/`, and serves the upstream wire
ids (`mistral-large-4-0`, `zai-glm-5-3`, and so on) without a provider prefix.
Renaming the provider therefore changes nothing here, and signing in to the
proxy does not sign OMP in, or the reverse.

The catalogue in `catalog.mjs` is a copy of the table in
`extensions/lib/provider.ts`, including prices. The two are kept aligned by
hand; there is no shared module and no parity test between them.

## Module map

| File | Responsibility | Notable exports |
|---|---|---|
| `main.mjs` | Command dispatch, Node version guard, startup banner, login output, shutdown | none; the entry point |
| `config.mjs` | Flag parsing, environment merge, validation, defaults, help text | `parseArgv`, `resolveConfig`, `VERSION` |
| `server.mjs` | HTTP server, routing, guards, shared chat pipeline, error mapping | `createProxyServer`, `mapUpstreamError` |
| `compat.mjs` | Legacy, Responses, and Anthropic request conversion; response objects; named SSE writers | `completionRequestToChat`, `responsesToChat`, `anthropicToChat`, `createTextCompletionStream`, `createResponsesStream`, `createAnthropicStream` |
| `auth.mjs` | OIDC discovery, device grant, refresh, tenant discovery, credential manager | `CredentialManager`, `startDeviceLogin`, `AuthError` |
| `store.mjs` | Data directory, atomic writes, lock file, worktree guard | `writeJsonAtomic`, `withLock`, `StoreError` |
| `catalog.mjs` | Six models: ids, context, vision, ladders, maximum output, prices | `CATALOG`, `findModel`, `modelListPayload` |
| `shape.mjs` | Allowlist, message whitelist, metadata block, turn identity, effort clamp | `shapeRequest`, `clampEffort`, `ShapeError` |
| `translate.mjs` | SSE parser, typed-part translation, usage, non-stream assembly | `translateChunk`, `createSseParser` |
| `log.mjs` | Structured logging and last-gate redaction | `createLogger`, `fingerprint` |

```mermaid
flowchart LR
  CLIENT[Chat / Responses / Anthropic client] -->|client token| SRV[server.mjs]
  SRV --> COMPAT[compat.mjs]
  COMPAT --> SHAPE[shape.mjs]
  SRV --> SHAPE
  SRV --> AUTH[auth.mjs]
  AUTH --> STORE[store.mjs]
  SRV --> TRANS[translate.mjs]
  TRANS --> CLIENT
  SRV -->|chat/completions| API[Mistral API]
  AUTH -->|discovery, token| IDP[OIDC issuer]
  AUTH -->|workspaces, budget| API
```

## Request lifecycle

1. The server assigns an eight-character request id and sets `x-request-id`
   and `x-mistral-vibe-proxy` on the response.
2. The `Host` guard runs before anything is read. On a loopback bind the host
   must be `127.0.0.1:<port>`, `localhost:<port>`, or `[::1]:<port>`, using the
   port the socket is actually listening on.
3. A request carrying `Origin` must match an `--allow-origin` value exactly.
   `OPTIONS` answers `204` with the CORS headers of an allowed origin.
4. `GET /healthz` answers without a credential and without route dispatch.
5. Every other route checks the client token when `--token` is set. The token
   is accepted as `Authorization: Bearer`, `x-api-key`, or `api-key`; the
   comparison is constant-time over SHA-256 digests.
6. The router matches ten route forms, with or without the `/v1` prefix and
   with a doubled `/v1/v1` collapsed. Anything else is `404`, and a known route
   with the wrong method is `405` plus `Allow`.
7. For the model routes, the content type must contain
   `application/json` (`415`), the body must fit `--max-body-bytes` (`413`),
   and it must parse as a JSON object (`400`).
8. `compat.mjs` converts a legacy completion, Responses, or Anthropic body into
   the same chat payload, or rejects a field that needs state the proxy does
   not keep.
9. The model id is resolved case-insensitively against the catalogue, after
   stripping a provider prefix and applying the public aliases; an unknown id
   is `404` with the six available ids in the message.
10. The conversation identity is resolved (next section).
11. `shapeRequest` rebuilds the body or raises `ShapeError` (`400`).
12. `CredentialManager.ensure()` returns a bearer, or raises `AuthError`.
13. The proxy posts to `{upstream}/chat/completions` with
    `accept: text/event-stream`, always with `stream: true`.
14. A non-2xx upstream answer is mapped onto an OpenAI error envelope, or the
    Anthropic envelope for `/v1/messages`; a 2xx stream is translated frame by
    frame, then written as Chat chunks, Responses events, or Anthropic events.
15. One structured `request` log line records the method, path, status,
    duration, and upstream status.

## Credentials

### OIDC device grant (default)

The bearer is the account's OIDC id token, accepted by the API once the request
names the organization and workspace (B-1, B-2). The client settings are the
CLI's public ones (B-8), overridable with `--issuer`, `--client-id`,
`--audience`, `--scope`, and their environment variables.

The flow is discovery, device authorization, then polling the token endpoint.
The poll interval comes from the authorization response; `authorization_pending`
continues, `slow_down` adds five seconds, any other error fails, and the server
deadline bounds the loop. Every auth HTTP call has a fixed fifteen-second
per-request deadline in addition to the caller's signal, so a dead socket
cannot hang login.

### Static Vibe key (alternate)

`--api-key`, `--api-key-file`, or `VIBE_API_KEY` selects a static key and
short-circuits the store. Only these explicit sources are read: ambient
`MISTRAL_API_KEY` is ignored, and `test/config.test.mjs` pins that behaviour.
The reason is billing safety: a Studio key in the ambient variable would be
sent as the bearer with the Vibe shape and could bill the API allowance.

### Storage

| Path | Contents | Mode |
|---|---|---|
| `<data dir>/credentials.json` | Tokens, expiry, subject, generation, tenant | `0600` on POSIX |
| `<data dir>/tenant.json` | Organization and workspace ids, discovery time | `0600` on POSIX |
| `<data dir>/credentials.lock` | Owner pid and timestamp during a refresh | `0600` on POSIX |

Writes go to a temporary file in the same directory, are flushed with
`fsync`, then renamed over the target; the directory is created `0700`. POSIX
modes are advisory on Windows, where the per-user directory is the boundary.
`serve` and `login` refuse a data directory inside a git worktree, walking up to
locate a `.git` entry.

There is no keyring integration: a keyring needs a native addon or a child
process, and this implementation has neither.

### Refresh and rotation

The id token lives about fifteen minutes (B-9). A credential is used while it
has more than 120 seconds left; otherwise it is refreshed. Refresh tokens are
single-use (B-10), so three rules apply:

- **Single-flight.** Concurrent requests in one process share one refresh
  promise.
- **Cross-process lock.** The refresh runs under `credentials.lock`, waiting up
  to five seconds and stealing a lock older than thirty seconds. After the
  lock is taken, the file is re-read in case another process already rotated.
- **Persist before use.** The rotated refresh token and the new id token are
  written before the caller receives the bearer.

A 5xx, a 429, or a network error is retried three times in total, waiting
400 ms and then 800 ms. Any other 4xx fails at once, because the grant is dead.
The difference reaches the client: a transient failure is `503` with
`Retry-After: 30`, while a dead grant is `401` with the remedy in the message.

### Tenant discovery

`GET {upstream}/users/me/workspaces?limit=100&offset=0` is called with the id
token. `VIBE_CLI_OIDC_WORKSPACE_ID` or `VIBE_CLI_OIDC_ORGANIZATION_ID` selects
a workspace; otherwise the first is used. The ids are cached and sent as
`x-external-organization-id` and `x-external-workspace-id` on chat and budget
requests. The static-key path sends neither; the key alone is the bearer.

## Catalogue

`catalog.mjs` holds the six ids, context windows, vision flags, effort ladders,
maximum output, and list prices. There is no discovery call. A model without a
published output cap uses a defensive 32,000 tokens (M-4); the others use their
cap. `GET /v1/models` exposes `context_length`, `max_context_length`,
`max_output_tokens`, `capabilities`, `reasoning_effort`, and `pricing` with
`unit: "usd_per_million_tokens"`.

`findModel` strips a leading provider selector (`mistral-vibe/`, `mistral/`, or
any other prefix before the last slash), lowercases the id, and applies a
small alias map for public names such as `mistral-large-latest`,
`mistral-large-4`, `mistral-medium-3.5`, and `glm-5.3`. The list itself still
returns only the six canonical ids, so a client that discovers models never
needs an alias.

## Request shaping

The body is rebuilt, never forwarded. The top-level keys the proxy understands
are partitioned as follows; everything else is dropped and reported by name at
debug level.

| Verdict | Client keys |
|---|---|
| Forwarded | `messages`, `temperature`, `tools`, `parallel_tool_calls`, `max_tokens` |
| Translated | `max_completion_tokens` to `max_tokens`, `reasoning.effort` or `thinking` to `reasoning_effort`, `developer` role to `system` |
| Replaced | `metadata`, `prompt_cache_key`, `stream` (always true upstream), `stream_options` (always include usage) |
| Dropped | `store`, `n: 1`, unknown keys |
| Rejected | `n` other than 1, `response_format`, `logprobs`, `top_logprobs` |

Message objects are whitelisted to `role`, `content`, `tool_calls`, and
`tool_call_id`. The API rejects `reasoning_content` in an assistant message
with `422` (P-22), so a replayed transcript cannot smuggle it through.

`temperature` keeps a finite client value and defaults to `1`, the value the
CLI sends (P-5). `max_tokens` comes from `max_completion_tokens`, else
`max_tokens`, else the model cap. `parallel_tool_calls` is sent only when tools
are present, with the client value or `true`.

### Metadata and turn identity

The metadata block is built per request with the fields from the capture
(B-5, P-10, P-11): `agent_entrypoint: "cli"`, version and client version, `os`,
`arch`, `os_version`, `terminal_emulator`, `version`, `session_id`,
`call_type`, `call_source: "vibe_code"`, `host_kind: "local"`, and
`message_id`. `--privacy strict` removes the four machine fields and keeps the
billing block (B-13).

The session id is the conversation identity. It is the client's
`x-mistral-vibe-proxy-session` header or `metadata.session_id` when one is supplied
and well formed; otherwise it is a UUID rendered from a SHA-256 of the system
message and the first user message. The same id becomes `x-affinity` and
`prompt_cache_key`, so a proxy without a session manager still gets
per-conversation affinity and a prefix-cache hint (P-18). `message_id` is
`user-turn-<32 hex>-<n>`, where `n` is the number of user messages, and
`call_type` is `main_call` when the transcript ends with a user message and
`secondary_call` otherwise (S-3). A tool round trip therefore keeps the id and
reports a secondary call.

### Effort clamp

`reasoning_effort` is read from `reasoning_effort`, `reasoning.effort`, or a
`thinking` string, in that order. It is then clamped to the model's accepted
set: an exact match passes through, `off` becomes `none` where accepted and is
omitted otherwise, and any other value takes the nearest accepted level with
ties resolved upward. An unknown level resolves to the lowest accepted level,
and an unknown model omits the field, so the proxy cannot send a rejected
value.

## Client dialects

Every dialect ends at the same `shapeRequest` call. `compat.mjs` only changes
the request before shaping and the response after translation, so a seat turn
cannot depend on which SDK the client used.

| Client route | Request conversion | Response conversion |
|---|---|---|
| `/v1/chat/completions` | none | Chat chunks or `chat.completion` |
| `/v1/completions` | one string `prompt` to one user message | `text_completion` chunks or object |
| `/v1/responses` | `input`, `instructions`, function tools, function call/output items, `reasoning.effort` | `response.*` events or a `response` object with `output_text` |
| `/v1/messages` | `system`, text/image/tool blocks, client tools, `thinking`, `output_config.effort` | `message_start`/content events/`message_stop` or a `message` object |
| `/v1/messages/count_tokens` | message/tool serialization | conservative `input_tokens` estimate |

Responses function calls become assistant `tool_calls`, and
`function_call_output` becomes a `tool` message. Anthropic `tool_use` becomes
an assistant `tool_calls` entry, and `tool_result` becomes a `tool` message;
base64 and URL images become OpenAI `image_url` parts. Reasoning is routed by
the global `--thinking` mode: Chat uses `reasoning_content`, Responses uses a
reasoning item plus summary deltas, Anthropic uses a `thinking` block.

The adapters are deliberately stateless. Responses `previous_response_id`,
`conversation`, `background`, `item_reference`, file inputs, built-in tools,
and structured `text.format` are rejected. Anthropic server tools and documents
are not implemented; `stop_sequences`, `top_p`, and Anthropic `metadata` are
dropped. An unknown or unusable field fails with a typed error instead of being
forwarded to the strict upstream schema.

`count_tokens` serializes the Anthropic body and divides its character count
by three. It is conservative context budgeting, deliberately marked
`x-mistral-vibe-proxy-count: approximate`, and never affects the upstream
request or billing. `/v1/models` switches to Anthropic `ModelInfo` shapes when
`anthropic-version` is present; otherwise it returns the OpenAI list.

Chat and legacy completions keep the `[DONE]` sentinel. Responses streams end
with `response.completed` or `response.failed`; Anthropic streams end with
`message_stop` or an `error` event. The named-SSE writer emits both the
`event:` name and the JSON `data:` line.

## Response translation

The upstream stream has three phases: typed thinking parts, a list that closes
the reasoning and starts the text, then a plain string for the answer (P-23).
The translator accepts both a list and a string in `delta.content`.

| Upstream part | `reasoning_content` mode | `content` mode | `off` mode |
|---|---|---|---|
| `{type:"thinking", thinking:[{type:"text", ...}], closed}` | `delta.reasoning_content` | prepended to `delta.content` | dropped |
| `{type:"text", text}` | `delta.content` | `delta.content` | `delta.content` |
| Unknown type | dropped | dropped | dropped |

The `closed` flag is not surfaced as a separate event; the text is emitted as
it arrives. Tool-call deltas pass through unchanged. A chunk with no content
and no finish reason produces no downstream frame.

`finish_reason: model_length` becomes `length`; other values pass through.
Usage is normalized to `prompt_tokens`, `completion_tokens`, `total_tokens`,
and the cached and reasoning detail objects. A usage-only upstream chunk yields
a usage object; the server writes a `choices: []` chunk when the client asked
for usage, and includes the object in a non-stream response.

A non-stream request is served from the same translated deltas: content,
reasoning, and tool calls merged by index, `content: null` when the answer is
only tool calls, and usage when the upstream sent it. Chat returns that
`chat.completion` directly; legacy, Responses, and Anthropic convert it into
their own object. Because all paths share the translator, they cannot disagree.

The SSE parser is incremental: it normalizes CRLF and a lone CR to LF, holds
back a trailing CR that may pair with the next chunk, splits frames on a blank
line, joins multi-line `data:` fields with a newline, ignores comment lines,
and flushes a trailing frame without a blank line.

## HTTP surface

The route table, flags, and environment variables are in
[proxy/README](../../proxy/README.md). The behaviours behind them:

| Upstream answer | Client answer |
|---|---|
| `402` | `402 insufficient_quota`, upstream code preserved; the message says the turn billed the API allowance |
| `422`, or `400` with a `loc` | `400 invalid_request_error`, `upstream_schema_mismatch`, `param` is the rejected field |
| `401`, `403` | `401 authentication_error` with the login remedy |
| `429` | `429 rate_limit_error`, `Retry-After` preserved |
| `5xx` | `502 api_error`, upstream status in the message |
| Any other `4xx` | `400 upstream_rejected` |

The table is the OpenAI envelope. `/v1/messages` rewrites the same status and
message into `{type:"error", error:{type, message}}`. Every model route also
carries `x-mistral-vibe-proxy-upstream-status`.

A streaming answer writes `200` with `text/event-stream`,
`cache-control: no-cache, no-transform`, and `x-accel-buffering: no`, flushes
headers, disables Nagle, and writes each translated frame as it arrives.
Backpressure is respected: a full socket waits for `drain`, `close`, or
`error`. A client disconnect aborts the upstream request. An idle watchdog,
reset on every upstream chunk, aborts a silent stream; the client then receives
one dialect-appropriate error event and the stream closes.

Chat writes `[DONE]` exactly once, after the usage chunk when one is due. A
Chat stream failure after headers still writes exactly one `[DONE]`. Responses
and Anthropic do not use that sentinel; their terminal event is the close
signal.

## Configuration

Precedence is flag, then environment, then default; there is no config file and
no implicit `.env`. The user-facing tables are in
[proxy/README](../../proxy/README.md); the internal constants are:

| Constant | Value | Where |
|---|---|---|
| Refresh skew | 120 seconds | `auth.mjs` |
| Auth request deadline | 15 seconds | `auth.mjs` |
| Refresh attempts | 3, waiting 400 ms then 800 ms | `auth.mjs` |
| Lock wait and staleness | 5 seconds, 30 seconds | `store.mjs` |
| Default max output | 32,000 tokens | `catalog.mjs` |
| Default body limit | 32 MiB | `config.mjs` |
| Default idle and header timeouts | 120 seconds each | `config.mjs` |
| Default port | `8790` on `127.0.0.1` | `config.mjs` |

A non-loopback bind without a client token is refused at startup unless
`--allow-anonymous` is passed. The check lives in `resolveConfig`, so no
command can bypass it.

## Portability

| Concern | Implementation |
|---|---|
| Runtime | Node 20.10 or newer; the entry point checks and exits otherwise |
| Modules | `node:` built-ins only; no dependencies, no build step |
| Data directory | `%APPDATA%\mistral-vibe-proxy`, `~/Library/Application Support/mistral-vibe-proxy`, or `$XDG_CONFIG_HOME/mistral-vibe-proxy` |
| Atomic replace | Temporary file, `fsync`, `rename`; directory `fsync` is best effort |
| File modes | `0600`; advisory on Windows, where the per-user directory is the boundary |
| Signals | `SIGINT`, `SIGTERM`, `SIGHUP` when available, with a five-second hard exit |
| Host check | Compares against the actual bound port, not the configured one |
| Child processes | None: no shell, no CLI invocation, no keyring helper |

## Testing

The suite runs offline with `node --test` and needs no credential.

| File | Covers |
|---|---|
| `test/config.test.mjs` | `VIBE_API_KEY` only, ambient `MISTRAL_API_KEY` ignored, non-loopback token rule |
| `test/shape.test.mjs` | Metadata, privacy, allowlist, message whitelist, clamp, turn identity, catalogue |
| `test/translate.test.mjs` | SSE splits and CRLF, typed parts, modes, finish mapping, usage, assembly |
| `test/compat.test.mjs` | Responses input/tools, Anthropic blocks/tools, response objects, named streams |
| `test/auth-store.test.mjs` | Atomic writes, modes, lock, device grant, rotation, retry, single-flight |
| `test/server.test.mjs` | Routing, guards, error mapping, four chat dialects, Anthropic models and count, tenant headers, watchdog, disconnect |

The HTTP tests start the real server on an ephemeral port and a local mock
upstream, so the request shape and the response frames are exercised end to
end without reaching Mistral.

## Evidence map

| Behaviour | Finding |
|---|---|
| Id token as bearer, tenant headers required | B-1, B-2 |
| Seat billing depends on the client shape | B-4, B-5, B-6 |
| Token lifetime and rotation | B-9, B-10 |
| Privacy mode removes only the machine fields | B-13 |
| Metadata spelling and terminal naming | P-10, P-11 |
| Typed thinking parts | P-12, P-13 |
| Usage chunk shape | P-19 |
| Assistant messages reject `reasoning_content` | P-22 |
| Thinking changes shape across the stream | P-23 |
| CLI auth mechanism is independent | C-2 |
| Provider rename leaves the proxy unaffected | O-15 |
| OMP login prompt rendering rule (not this CLI) | O-16 |
| Vendor notice and the policy risk | C-6, Q-2 |

## Known limits

- One credential and one account. There is no pool, no rotation across
  accounts, and no per-client accounting.
- The four chat dialects share one stateless pipeline. Responses state,
  Anthropic server tools, file inputs, and built-in vendor tools are not
  implemented.
- Anthropic `stop_sequences`, `top_p`, and `metadata` are dropped, and images
  inside a tool result are flattened to text.
- `count_tokens` is an estimate, not a tokenizer; it must not be used for
  billing or exact context limits.
- Image content is forwarded unchanged; its acceptance by the upstream schema
  is not verified here.
- The proxy listens over plain HTTP. TLS termination, if any, belongs to a
  front end on the same machine.
- Node's `fetch` does not read `HTTPS_PROXY`, so an inspecting corporate proxy
  needs a local relay passed to `--upstream`.
- `--shape minimal` is a debugging mode. It sends no client shape and may bill
  the API allowance.
- On a non-loopback bind without `--public-host`, any `Host` is accepted, since
  the external name is unknown to the process.
- The catalogue is static. A model the account cannot use still appears, and
  the upstream error is surfaced rather than filtered.

## Maintenance

1. A model change edits `CATALOG` in `catalog.mjs` and the table in
   [proxy/README](../../proxy/README.md) in the same change, then extends
   `test/shape.test.mjs`.
2. A vendor version change updates `--vibe-version` and the default in
   `config.mjs`; re-measure one turn against `GET /billing/budget` before
   trusting it (B-4, B-5).
3. A schema change starts with the rejected field in the `422` message, which
   the proxy surfaces as `param`; add or remove the key in `shape.mjs` and the
   README allowlist together.
4. A stream change is reproduced as a fixture in `test/translate.test.mjs`
   before the translator is edited.
5. A dialect change gets a request/response fixture in `test/compat.test.mjs`
   and one end-to-end case in `test/server.test.mjs`.
6. A change to storage, guards, or logging updates
   [security](security.md) in the same change.
