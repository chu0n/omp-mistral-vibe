# Proxy internals

`proxy/` is a standalone server for one Mistral Vibe seat. It accepts OpenAI
Chat Completions, legacy OpenAI completions, OpenAI Responses, and Anthropic
Messages, and converts every request into the same Vibe-shaped chat request. It
is optional, independent of the OMP extension, and implemented in plain ESM
JavaScript on Node 20.10 or newer with no runtime dependencies.

This page is the design and security reference for maintainers and integrators.
The user manual is [proxy/README.md](../proxy/README.md). Billing is explained
in [billing.md](billing.md), the wire contract in [protocol.md](protocol.md),
the catalogue in [models.md](models.md), and the development workflow in
[development.md](development.md).

The design follows one rule: the request shape is the contract. The API picks
the allowance by the client identity a request carries, not by the editor that
sent it. The proxy therefore reproduces the captured CLI shape and rebuilds
every body from an allowlist rather than forwarding what a client sent.

## Scope and non-goals

| In scope | Out of scope |
|---|---|
| `POST` chat, legacy completion, Responses, and Anthropic model routes | Embeddings, OCR, audio, files, batches |
| Streaming and non-streaming for all four chat dialects | Server-side Responses state, exact tokenizer, built-in server tools |
| Approximate Anthropic `count_tokens` and Anthropic model shapes | Billing or accounting from the estimate |
| `GET /v1/models` and one model by id | Reading the CLI's credential store or another account's roster |
| Live seat roster with reviewed prices, ladders, and aliases | Model discovery beyond the seat's own catalogue |
| `GET /healthz`, `/v1/proxy/status`, `/v1/proxy/quota` | Management UI, usage history, multi-account pools |
| Browser-minted Vibe key, one static Vibe key, or the experimental OIDC device grant | Reading the CLI's credential store, keyring integration |
| One credential, one local operator | A second upstream endpoint or credential store, sharing a seat between people, resale, per-client quotas |

## Relationship to the extension

The OMP extension registers provider id `mistral-vibe` and keys its credential
by that exact id. The proxy has no provider id and no OMP state: it does not
read `~/.omp`, does not import `extensions/`, and serves the upstream wire ids
(`mistral-large-4-0`, `zai-glm-5-3`, and so on) without a provider prefix.
Renaming the provider changes nothing here, and signing in to the proxy does not
sign OMP in, or the reverse.

`catalog.mjs` holds the reviewed policy rows mirrored from
`extensions/lib/catalog.ts`, including prices. The two are maintained by hand,
with no shared module, and the unit suite checks that every proxy reviewed row
matches the extension reviewed row for name, context, vision, ladder, output
cap, and price. Membership is separate: `roster.mjs` fetches the seat catalogue
at startup and on request, so neither table decides what is live.

## Module map

| File | Responsibility | Notable exports |
|---|---|---|
| `main.mjs` | Command dispatch, Node version guard, startup banner, login output, shutdown | none; the entry point |
| `config.mjs` | Flag parsing, environment merge, validation, defaults, help text | `parseArgv`, `resolveConfig`, `VERSION` |
| `server.mjs` | HTTP server, routing, guards, shared chat pipeline, error mapping | `createProxyServer`, `mapUpstreamError` |
| `compat.mjs` | Legacy, Responses, and Anthropic request conversion; response objects; named SSE writers | `completionRequestToChat`, `responsesToChat`, `anthropicToChat`, `createTextCompletionStream`, `createResponsesStream`, `createAnthropicStream` |
| `auth.mjs` | Browser sign-in, OIDC discovery and fallback, refresh, tenant discovery, credential manager | `CredentialManager`, `browserSignIn`, `startDeviceLogin`, `AuthError` |
| `store.mjs` | Data directory, atomic writes, lock file, worktree guard | `writeJsonAtomic`, `withLock`, `StoreError` |
| `catalog.mjs` | Reviewed policy rows: ids, context, vision, ladders, maximum output, prices; offline lookup helpers | `CATALOG`, `findModel`, `modelListPayload`, `effectiveMaxOutput` |
| `roster.mjs` | Live membership: catalogue fetch, boundary validation, reviewed enrichment, unknown rows, identity-scoped cache, reviewed fallback | `createRoster`, `createReviewedRoster`, `parseCatalogue`, `modelsFromCatalogue` |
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
  AUTH -->|PKCE, poll, exchange| CONSOLE[console.mistral.ai]
  AUTH -->|device grant, refresh| IDP[OIDC issuer]
  AUTH -->|workspaces, budget| API
```

## Request lifecycle

1. The server assigns an eight-character request id and sets `x-request-id` and
   `x-mistral-vibe-proxy` on the response.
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
7. For the model routes, the content type must contain `application/json`
   (`415`), the body must fit `--max-body-bytes` (`413`), and it must parse as a
   JSON object (`400`).
8. `compat.mjs` converts a legacy completion, Responses, or Anthropic body into
   the same chat payload, or rejects a field that needs state the proxy does not
   keep.
9. The model id is resolved case-insensitively against the active roster, after
   stripping a provider prefix and applying the public aliases; an alias resolves
   only while its target is live, and an unknown id is `404` with the available
   ids in the message.
10. The conversation identity is resolved (see [Metadata and turn
    identity](#metadata-and-turn-identity)).
11. `shapeRequest` rebuilds the body or raises `ShapeError` (`400`).
12. `CredentialManager.ensure()` returns a bearer, or raises `AuthError`.
13. The proxy posts to `{upstream}/chat/completions` with
    `accept: text/event-stream`, always with `stream: true`.
14. A non-2xx upstream answer is mapped onto an OpenAI error envelope, or the
    Anthropic envelope for the Anthropic routes; a 2xx stream is translated
    frame by frame, then written as Chat chunks, Responses events, or Anthropic
    events.
15. One structured `request` log line records the method, path, status,
    duration, and upstream status.

## Credentials and refresh

### Browser sign-in (default)

`login` starts the console PKCE flow and stores the minted Vibe API key with
`kind: "api_key"`. The key is a long-lived bearer with no tenant headers and no
refresh. Before storing it, the proxy reads `/billing/budget` and requires a
`vibe_budget` block. The sign-in and poll URLs are accepted only on
the configured console origin (default `https://console.mistral.ai`) and the poll path is restricted to `/api` or a
child of it.

Polling runs every three seconds. `410` is expired, `429` honours `Retry-After`
with a three-second floor and thirty-second cap, and two consecutive transient
failures are tolerated. The PKCE verifier is generated locally and sent only to
the exchange endpoint.

### OIDC device grant (experimental, unsupported)

The bearer is the account's OIDC id token, accepted by the API once the request
names the organization and workspace. The client settings are the CLI's public
ones, overridable with `--issuer`, `--client-id`, `--audience`, `--scope`, and
their environment variables.

The flow is discovery, device authorization, then polling the token endpoint.
The poll interval comes from the authorization response; `authorization_pending`
continues, `slow_down` adds five seconds, any other error fails, and the server
deadline bounds the loop. Every auth HTTP call has a fixed fifteen-second
per-request deadline in addition to the caller's signal, so a dead socket cannot
hang login. A login response without a refresh token is refused, because the
credential would expire without a way to renew it.

### Static Vibe key

`--api-key`, `--api-key-file`, or `VIBE_API_KEY` selects a static key and
short-circuits the store. Only these explicit sources are read; ambient
`MISTRAL_API_KEY` is ignored, and `test/config.test.mjs` pins that behaviour.
The reason is billing safety: a Studio key in the ambient variable would be sent
as the bearer with the Vibe shape and could bill the API allowance.

`serve` reads the budget endpoint with the key before it binds the port and
refuses a key whose response has no numeric `vibe_budget.usage_percentage`. The
static-key path sends neither tenant header.

### Storage

| Path | Contents | Mode |
|---|---|---|
| `<data dir>/credentials.json` | Tokens, expiry, subject, generation, tenant | `0600` on POSIX |
| `<data dir>/tenant.json` | Organization and workspace ids, discovery time | `0600` on POSIX |
| `<data dir>/credentials.lock` | Owner pid, timestamp, and random owner token while a credential write or refresh holds it | `0600` on POSIX |

Writes go to a temporary file in the same directory, are flushed with `fsync`,
then renamed over the target; the directory is created `0700`. POSIX modes are
advisory on Windows, where the per-user directory is the boundary. `serve`,
`login`, and `logout` refuse a data directory inside a git worktree, walking up
to locate a `.git` entry.

There is no keyring integration: a keyring needs a native addon or a child
process, and this implementation has neither. The proxy never reads another
application's credential store.

### Refresh and rotation

The id token lives about fifteen minutes. A credential is used while it has more
than 120 seconds left; otherwise it is refreshed. Refresh tokens are single-use,
so three rules apply:

- **Single-flight.** Concurrent requests in one process share one refresh
  promise.
- **Cross-process lock.** The refresh runs under `credentials.lock`, waiting up
  to five seconds and stealing a lock older than two minutes. Complete owner
  records use their timestamp; incomplete or malformed records use filesystem
  mtime for the same grace, including the post-rename check. A young partial
  write is not immediately stale. The owner token prevents a slow holder from
  deleting a replacement lock. The file is re-read under the lock in case a
  peer already rotated or logged out.
- **Persist before use.** The rotated refresh token and the new id token are
  written before the caller receives the bearer. This happens before tenant
  discovery, so a discovery failure cannot lose a rotation that already
  consumed the old token; the next request retries discovery with the new id
  token.

A 5xx, a 429, or a network error is retried three times in total, waiting 400 ms
and then 800 ms. Any other 4xx fails at once, because the grant is dead. The
difference reaches the client: a transient failure is `503` with
`Retry-After: 30`, while a dead grant is `401` with the remedy in the message.
The credential is not blocked after a failure; the next request tries again.

### Tenant discovery

`GET {upstream}/users/me/workspaces?limit=100&offset=0` is called with the id
token. `VIBE_CLI_OIDC_WORKSPACE_ID` or `VIBE_CLI_OIDC_ORGANIZATION_ID` selects a
workspace; otherwise the first is used. The ids are cached and sent as
`x-external-organization-id` and `x-external-workspace-id` on chat and budget
requests. A credential file that lacks a tenant falls back to `tenant.json`; a
missing tenant is discovered once under the lock and written back.

The static-key path sends neither header. The key alone is the bearer.

### Ordering rules

Two orderings protect the single-use refresh token, and they differ by design:

- The proxy refreshes, persists the rotated pair, and then resolves the tenant.
  A tenant failure is recoverable because the new token is already stored.
- The OMP extension resolves the tenant before it spends the refresh token. A
  tenant failure is recoverable because the token was never spent.

Both are valid. A port must pick one and must not spend the refresh token before
it has a durable copy of the replacement.

## Catalogue

`roster.mjs` owns membership. At startup and before a model lookup it fetches
`{upstream}/model-catalog?surface=vibe-code` with the selected credential and
its tenant headers, inside a 15-second deadline. The response is validated at
the boundary; a successful empty list is an empty roster, a non-catalogue body
or a network/HTTP/parse failure is a fallback, and `401`/`403` empties the
roster. Fallback reads the last cache file for the same upstream, credential,
and tenant; with none, the reviewed rows stand in. The fetch result is reused for
15 minutes, and `main.mjs` prints the outcome and model count at startup.

`catalog.mjs` still holds the reviewed policy: ids, context windows, vision
flags, effort ladders, maximum output, and list prices. A reviewed id keeps that
policy when it appears live. A live id with no reviewed row is served with the
vendor's context or `null`, its ladder, `pricing_status: "unknown"`,
`pricing: null`, and no `max_output_tokens`; nothing is invented.
`main.mjs models` prints the reviewed rows and says
plainly that they are offline policy data, not live membership.
`GET /v1/models` exposes `context_length`, `max_context_length`,
`max_output_tokens` when known, `capabilities`, `reasoning_effort`,
`pricing`, and `pricing_status`.

Roster validity follows Vibe's ADR 0014 parser. A malformed entry is skipped
while the rest stay live; only a non-catalogue top level fails the response. A
valid but ineligible entry is dropped too, so a roster may be a successful empty
one. An invalid stored row is skipped rather than discarding the snapshot. Each
refresh captures the credential identity, and adopting a
different identity invalidates the installed roster before the TTL check; a late
reply from the previous identity is dropped rather than published. Response
bodies are read through a 2 MB cap so an oversized catalogue is a failure, not an
unbounded allocation.

`findModel` strips a leading provider selector (`mistral-vibe/`, `mistral/`, or
any other prefix before the last slash), lowercases the id, and applies a small
alias map for public names such as `mistral-large-latest`, `mistral-large-4`,
`mistral-medium-3.5`, and `glm-5.3`. The list returns only live canonical ids, so
a client that discovers models never needs an alias. Aliases do not survive a
roster change: each resolves against the current set.

Anthropic clients receive a `ModelInfo` object instead when the request carries
`anthropic-version`; `GET /v1/models` then returns `{data, has_more, first_id,
last_id}`. Capabilities are reported as `null` because the proxy does not claim
to know what the vendor advertises beyond the fields it holds.

## Request shaping

The body is rebuilt, never forwarded. The top-level keys the proxy understands
are partitioned as follows; everything else is dropped and reported by name at
debug level.

| Verdict | Client keys |
|---|---|
| Forwarded | `messages`, `temperature`, `tools`, `tool_choice`, `parallel_tool_calls`, `max_tokens` |
| Translated | `max_completion_tokens` to `max_tokens`, `reasoning.effort` or `thinking` to `reasoning_effort`, `developer` role to `system` |
| Replaced | `metadata`, `prompt_cache_key` (vibe shape; dropped in minimal), `stream` (always true upstream), `stream_options` (always include usage) |
| Dropped | `store`, `n: 1`, unknown keys |
| Rejected | `n` other than 1, `response_format`, `logprobs`, `top_logprobs` |

### Message whitelist and limits

Message objects are whitelisted to `role`, `content`, `tool_calls`, and
`tool_call_id`. The API rejects `reasoning_content` in an assistant message with
`422`, so a replayed transcript cannot smuggle it through.

`temperature` keeps a finite client value and defaults to `1`, the value the CLI
sends. A client `max_tokens` (or `max_completion_tokens`) wins; otherwise only a
vendor-published cap is sent, and a model without one sends no cap. The former
fallback was
the model cap; a value that is not a positive integer is rejected.
`parallel_tool_calls` is sent only when tools are present, with the client value
or `true`; `tool_choice` follows the same rule.

### Metadata and turn identity

In the default `vibe` shape, the metadata block is built per request with the
fields from the CLI capture: `agent_entrypoint: "cli"`, version and client
version, `os`, `arch`, `os_version`, `terminal_emulator`, `version`,
`session_id`, `call_type`, `call_source: "vibe_code"`, `host_kind: "local"`,
and `message_id`. `--privacy strict` removes the four machine fields and keeps
the billing block.

The session id is the conversation identity. It is the client's
`x-mistral-vibe-proxy-session` header or `metadata.session_id` when one is
supplied, at most 128 characters and matching `[A-Za-z0-9._:-]+`; otherwise it
is a UUID rendered from a SHA-256 of the system message and the first user
message. In the `vibe` shape the same id becomes `x-affinity` and
`prompt_cache_key`, so a proxy without a session manager still gets
per-conversation affinity and a prefix-cache hint.

`message_id` is `user-turn-<32 hex>-<n>`, where `n` is the number of user
messages floored at one and the hash is SHA-256 of `<session id>:<n>`.
`call_type` is `main_call` when the transcript ends with a user message and
`secondary_call` otherwise. A tool round trip therefore keeps the id and
reports a secondary call.

### Effort clamp

`reasoning_effort` is read from `reasoning_effort`, `reasoning.effort`, or a
`thinking` string, in that order. It is then clamped to the model's accepted
set: an exact match passes through, `off` becomes `none` where accepted and is
omitted otherwise, and any other thinking level rounds down to the highest
accepted level at or below it; `none` is never chosen for a thinking request.
When no accepted level is at or below, the lowest positive level is used. An
unknown level resolves to the lowest positive level, and an unknown model omits
the field, so the proxy cannot send a rejected value.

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
| `/v1/messages/count_tokens` | message and tool serialization | conservative `input_tokens` estimate |

Responses function calls become assistant `tool_calls`, and
`function_call_output` becomes a `tool` message. Anthropic `tool_use` becomes an
assistant `tool_calls` entry, and `tool_result` becomes a `tool` message; base64
and URL images become OpenAI `image_url` parts. Reasoning is routed by the
global `--thinking` mode: Chat uses `reasoning_content`, Responses uses a
reasoning item plus summary deltas, Anthropic uses a `thinking` block.

Responses tool names and arguments accumulate until terminal close. Chat has no
name-complete marker, so the adapter cannot safely publish an added item on the
first name fragment or first argument. It emits the added item with the complete
name before argument delta/done and item-done events; interleaved calls retain
their indexes and identities. Ordinary text still streams.

The adapters are deliberately stateless. Responses `previous_response_id`,
`conversation`, `background`, `item_reference`, file inputs, built-in tools, and
structured `text.format` are rejected. Anthropic server tools and documents are
not implemented; `stop_sequences`, `top_p`, and Anthropic `metadata` are
dropped, and a Responses `top_p` is reported as `null`. An unknown or unusable
field fails with a typed error instead of being forwarded to the strict upstream
schema. Images inside an Anthropic tool result are flattened to text.

`count_tokens` serializes the Anthropic body and divides its character count by
three. It is conservative context budgeting, deliberately marked
`x-mistral-vibe-proxy-count: approximate`, and never affects the upstream
request or billing.

Chat and legacy completions emit `[DONE]` only on success. Responses succeeds
with `response.completed` and fails with `response.failed`; Anthropic succeeds
with `message_stop` and fails with an `error` event. Failed streams never emit
a later success terminator. Named SSE includes both `event:` and JSON `data:`.

## Response translation

The upstream stream has three phases: typed thinking parts, a list that closes
the reasoning and starts the text, then a plain string for the answer. The
translator accepts both a list and a string in `delta.content`.

| Upstream part | `reasoning_content` mode | `content` mode | `off` mode |
|---|---|---|---|
| `{type:"thinking", thinking:[{type:"text", ...}], closed}` | `delta.reasoning_content` | prepended to `delta.content` | dropped |
| `{type:"text", text}` | `delta.content` | `delta.content` | `delta.content` |
| Unknown type | dropped | dropped | dropped |

The `closed` flag is not surfaced as a separate event; the text is emitted as it
arrives. Chat tool-call deltas pass through; the Responses adapter separately
holds function calls until their complete names are known at terminal close.
A chunk with no content and no finish reason produces no downstream frame.

`finish_reason: model_length` becomes `length`; other values pass through. Usage
is normalized to `prompt_tokens`, `completion_tokens`, `total_tokens`, and the
cached and reasoning detail objects. A usage-only upstream chunk yields a usage
object; the server writes a `choices: []` chunk when the client asked for usage,
and includes the object in a non-stream response.

Anthropic usage separates uncached input as
`max(0, prompt_tokens - cached_tokens)` and clamps negative input, output, and
cached buckets to zero. Buffered and final streaming usage share this conversion.

A non-stream request is served from the same translated deltas: content,
reasoning, and tool calls merged by index, `content: null` when the answer is
only tool calls, and usage when the upstream sent it. Chat returns that
`chat.completion` directly; legacy, Responses, and Anthropic convert it into
their own object. Because all paths share the translator, they cannot disagree.

The SSE parser is incremental: it normalizes CRLF and a lone CR to LF, holds
back a trailing CR that may pair with the next chunk, splits frames on a blank
line, joins multi-line `data:` fields with a newline, ignores comment lines, and
flushes a trailing frame without a blank line.

## HTTP surface

The route table, flags, and environment variables are in
[proxy/README.md](../proxy/README.md). The behaviours behind them:

| Upstream answer | Client answer |
|---|---|
| `402` | `402 insufficient_quota`, upstream code preserved; the message says the turn billed the API allowance |
| `422`, or `400` with a `loc` | `400 invalid_request_error`, `upstream_schema_mismatch`, `param` is the rejected field |
| `401`, `403` | `401 authentication_error` with the login remedy |
| `429` | `429 rate_limit_error`, `Retry-After` preserved |
| `5xx` | `502 api_error`, upstream status in the message |
| Any other `4xx` | `400 upstream_rejected` |

The table is the OpenAI envelope. `/v1/messages` rewrites the same status and
message into `{type:"error", error:{type, message}}`. A model route that reached
the upstream carries `x-mistral-vibe-proxy-upstream-status`.

### Streaming

A streaming answer writes `200` with `text/event-stream`,
`cache-control: no-cache, no-transform`, and `x-accel-buffering: no`, flushes
headers, disables Nagle, and writes each translated frame as it arrives.
Backpressure is respected: a full socket waits for `drain`, `close`, or `error`.
A client disconnect aborts the upstream request. An idle watchdog, reset on
every upstream chunk, aborts a silent stream; the client then receives one
dialect-appropriate error event and the stream closes.

Successful Chat and legacy streams write `[DONE]` exactly once, after usage
when due. Failures close without that sentinel or any successful terminal event.
A non-null upstream SSE error envelope fails every dialect even under HTTP
`200`; later chunks are not translated. Already streamed text remains visible.
Buffered requests instead return `502` without an assembled partial success.

### Guards

The `Host` guard runs first, the `Origin` guard next, then the client token.
`OPTIONS` is answered before the token check because a browser preflight cannot
carry an `Authorization` header. `/healthz` is the only route that skips the
token. The client token never appears in a response or a log.

## Configuration

Precedence is flag, then environment, then default; there is no config file and
no implicit `.env`. The user-facing tables are in
[proxy/README.md](../proxy/README.md); the internal constants are:

| Constant | Value | Where |
|---|---|---|
| Refresh skew | 120 seconds | `auth.mjs` |
| Auth request deadline | 15 seconds | `auth.mjs` |
| Quota probe deadline | 15 seconds, capped by `--timeout-ms`; disabled when that is 0 | `auth.mjs` |
| Refresh attempts | 3, waiting 400 ms then 800 ms | `auth.mjs` |
| Lock wait and staleness | 5 seconds, 2 minutes | `store.mjs` |
| Catalogue fetch deadline | 15 seconds | `roster.mjs` |
| Catalogue response cap | 2 MB | `roster.mjs` |
| Catalogue reuse window | 15 minutes | `roster.mjs` |
| Default max output | 32,000 tokens for reviewed rows without a published cap | `catalog.mjs` |
| Default body limit | 32 MiB | `config.mjs` |
| Default idle and request timeouts | 120 seconds each; request deadline also covers capped non-OK error-body reads | `config.mjs` |
| Default bind | `127.0.0.1:8790` | `config.mjs` |
| Version | `0.1.0` in `config.mjs` and `proxy/package.json` | both |

A non-loopback bind without a client token is refused at startup unless
`--allow-anonymous` is passed. The check lives in `resolveConfig`, so no command
can bypass it.

## Security boundaries

### Assets

| Asset | Where it lives | Why it matters |
|---|---|---|
| Browser-minted Vibe API key | Credential file, process memory | Acting as the account; long-lived until revoked |
| OIDC id token and refresh token (experimental) | Credential file, process memory | Acting as the account; the refresh token is single-use |
| Static Vibe key | Environment, key file, or process memory | Same authority as the token pair |
| Organization and workspace ids | Credential file, tenant file, request headers | Identify the billed tenant |
| Model roster cache | Data directory, mode `0600` | Model ids and capabilities for one identity; no token |
| Conversation content | Process memory and the upstream request | Prompts and answers may be sensitive |
| Client token | Process memory | Grants use of the proxy, not of the account directly |

### Trust boundaries

```mermaid
flowchart LR
  BROWSER[Browser page] -.->|Origin header| PROXY[mistral-vibe-proxy]
  LOCAL[Local process] -->|client token or loopback| PROXY
  PROXY -->|bearer| API[Mistral API]
  PROXY -->|PKCE, poll, exchange| CONSOLE[console.mistral.ai]
  PROXY -->|device code, refresh| IDP[OIDC issuer]
  PROXY -->|0600 files| DISK[Data directory]
```

- **The client is untrusted.** It supplies a model id, a body, and optionally a
  client token. Nothing it sends is forwarded verbatim except message content,
  and no client header reaches the upstream.
- **The upstream, console, and issuer are trusted endpoints.** `--upstream`
  moves the API base; the OIDC overrides move the experimental fallback. Treat
  them as debugging controls, because credential-bearing requests follow them.
- **The data directory is the at-rest boundary.** It is per user, created
  `0700`, and holds `0600` files.
- **The operator is trusted.** Anyone who can read the credential file can act
  as the account until the token is rotated or the session is revoked.

### Client authentication

| Setting | Behaviour |
|---|---|
| `--token` unset, loopback bind | Any client that can reach the port may use the credential; the banner warns |
| `--token` set | The token is required on every route except `/healthz` and `OPTIONS`; accepted as `Authorization: Bearer`, `x-api-key`, or `api-key` |
| Non-loopback bind | Refused at startup unless `--token` is set or `--allow-anonymous` is passed |
| Comparison | SHA-256 digests compared with `timingSafeEqual`, plus a length check |
| Failure | `401` with `invalid_api_key`; the supplied value is never logged |

The token is a single shared secret, not a per-client identity: there is no
revocation list, no per-client quota, and no audit trail that distinguishes two
clients holding the same token.

### Network exposure

The default bind is `127.0.0.1:8790`. A non-loopback bind without a token is a
configuration error, not a warning, unless `--allow-anonymous` states the risk
explicitly. The proxy serves plain HTTP; TLS belongs to a front end on the same
machine if one is needed.

On a loopback bind, the `Host` header must be `127.0.0.1:<port>`,
`localhost:<port>`, or `[::1]:<port>`, with the port the socket is actually
listening on. This blocks DNS-rebinding requests that resolve a name to loopback
but carry a foreign `Host`.

On a non-loopback bind with one or more `--public-host` values, the header must
match the bound host or one of those values. Without `--public-host`, any `Host`
is accepted because the external name is unknown to the process; this is a
documented limit, not an oversight.

A request that carries `Origin` must match an `--allow-origin` value exactly.
The value is normalized to an origin, so a path or query cannot widen it. There
is no wildcard. An allowed origin receives its own value in
`access-control-allow-origin`, a `Vary: origin`, the methods `GET`, `POST`, and
`OPTIONS`, and an allowlist that includes `authorization`, `content-type`,
`x-api-key`, `api-key`, and the Anthropic and OpenAI beta headers. Any other
origin receives `403` and no CORS headers.

The body limit defaults to 32 MiB and is checked while reading, not after
buffering. A body above it answers `413` and closes the connection. Every model
request must declare `application/json`; anything else is `415`.

### Error surfaces

Client errors use the OpenAI envelope and never include a credential. An
upstream failure keeps its status and code where the code is meaningful: a `402`
remains a `402` with the upstream code, and a `422` becomes a `400` whose
`param` is the rejected field, because that field name is the fastest way to
repair a schema drift. An upstream body is read up to 8 KiB under the existing
request deadline, parsed for a code, message, and location, and not echoed.
Timeout, client disconnect, or the size limit cancels the read. Body timeout
preserves the upstream HTTP classification, upstream-status header, and
`Retry-After`; it does not retry the request. HTML outage text is not exposed.

A failed refresh is split by cause: a 5xx, a 429, or a network failure produces
`503` with `Retry-After: 30`, while any other 4xx means the grant is dead and
produces `401` with the login remedy. The proxy does not lock the credential;
the next request tries again.

## Logging and redaction

Logs go to stderr as text or JSON (`--log-format`). A request line records the
request id, method, path, status, duration, and the upstream status; it never
records headers, query strings, or bodies.

| Event | Fields | Never includes |
|---|---|---|
| `request` | id, method, path, status, ms, upstream | headers, body, query |
| `request.rejected` | id, method, path, reason (`host`, `origin`, `token`) | the supplied token |
| `request.fields_dropped` | id, field names at debug level | field values, message text |
| `upstream.error` | id, upstream status, mapped code | upstream body text, HTML |
| `chat.completed` | id, model, stream flag, upstream status | prompt or answer text |
| `chat.stream_failed` | id, error code | body text |
| `credential.refreshed` | refresh generation | tokens, tenant ids |
| `credential.stored` | kind only | tokens, subject |

Before a line is written, a last-gate redactor replaces three shapes:
`Bearer <value>`, a three-part JWT-shaped string, and an `sk-`-prefixed key. It
also replaces any registered secret of eight characters or more; the client
token and the static key are registered at startup when they meet that length.
The gate runs on the fully formatted line, so a secret that reached a field name
or an error message is still caught.

In output and logs, tenant and subject values never appear in full.
`/v1/proxy/status`, `login`, and `status` print an eight-character prefix; the
budget and status handlers do not echo the token.

The proxy does not write a log file and has no retention policy. Redirect
stderr if logs must be kept, and treat the result as account-adjacent material.

## Known limits

- One credential and one account. There is no pool, no rotation across accounts,
  and no per-client accounting.
- The four chat dialects share one stateless pipeline. Responses state,
  Anthropic server tools, file inputs, and built-in vendor tools are not
  implemented.
- Anthropic `stop_sequences`, `top_p`, and `metadata` are dropped, and images
  inside a tool result are flattened to text.
- `count_tokens` is an estimate, not a tokenizer; it must not be used for
  billing or exact context limits.
- Image content is forwarded unchanged; its acceptance by the upstream schema
  is not verified here.
- The proxy listens over plain HTTP. TLS termination, if any, belongs to a front
  end on the same machine.
- Node's `fetch` does not read `HTTPS_PROXY`, so an inspecting corporate proxy
  needs a local relay passed to `--upstream`.
- `--shape minimal` is a debugging mode. It sends no client shape and may bill
  the API allowance.
- On a non-loopback bind without `--public-host`, any `Host` is accepted, since
  the external name is unknown to the process.
- Membership follows the seat's live roster. A reviewed id the seat omits is not
  served; a live id the table lacks is served with unknown pricing, null context
  when the vendor is silent, and no output cap. A failed fetch falls back to the
  identity-scoped cache, then to the reviewed rows, and the startup line names
  which state is active. A model the account cannot run is surfaced by the
  upstream error, not pre-filtered.
- POSIX file modes are advisory on Windows; the per-user directory is the
  boundary.
- There is no rate limiting. A local process that holds the token can consume
  the seat as fast as the upstream allows.
- The vendor may change how third-party harness traffic is billed. That is
  outside the proxy's control and outside its threat model; the measured
  behaviour and its limits are in [proxy/README.md](../proxy/README.md).

## Maintenance

### Test map

The suite runs offline with `node --test test/` and needs no credential.

| File | Covers |
|---|---|
| `test/config.test.mjs` | `VIBE_API_KEY` only, ambient `MISTRAL_API_KEY` ignored, non-loopback token rule |
| `test/shape.test.mjs` | Metadata, privacy, allowlist, message whitelist, clamp, turn identity, reviewed catalogue |
| `test/roster.test.mjs` | Catalogue parsing, empty-versus-failure, malformed-row skip, invalid-stored-row skip, reviewed enrichment, unknown rows with null context, retirement, identity-scoped cache and switch invalidation, restart reuse, listing and request acceptance |
| `test/translate.test.mjs` | SSE splits and CRLF, typed parts, modes, finish mapping, usage, assembly |
| `test/compat.test.mjs` | Responses input and tools, Anthropic blocks and tools, response objects, named streams |
| `test/auth-store.test.mjs` | Atomic writes, modes, lock, browser PKCE and URL validation, device grant, rotation, retry, single-flight, corrupt tenant recovery, quota classification |
| `test/server.test.mjs` | Routing, guards, error mapping, four chat dialects, Anthropic models and count, tenant headers, watchdog, truncation, disconnect before upstream |

The HTTP tests start the real server on an ephemeral port and a local mock
upstream, so the request shape and the response frames are exercised end to end
without reaching Mistral.

### Change procedures

1. A reviewed model change edits `CATALOG` in `catalog.mjs` and
   `REVIEWED_CATALOG` in `extensions/lib/catalog.ts`, then the table in
   [proxy/README.md](../proxy/README.md); the parity test in
   `tests/unit.test.ts` fails until both agree. Extend `test/shape.test.mjs` for
   the ladder and price. Membership itself needs no edit: discovery supplies it.
2. A vendor version change updates `--vibe-version` and its default in
   `config.mjs`; re-measure one turn against `GET /billing/budget` before
   trusting it.
3. A schema change starts with the rejected field in the `422` message, which
   the proxy surfaces as `param`; add or remove the key in `shape.mjs` and the
   request-shaping table above together.
4. A stream change is reproduced as a fixture in `test/translate.test.mjs`
   before the translator is edited.
5. A dialect change gets a request and response fixture in `test/compat.test.mjs`
   and one end-to-end case in `test/server.test.mjs`.
6. A change to storage, guards, or logging updates this page and
   [SECURITY.md](../SECURITY.md) in the same change.
7. A release keeps the version in `config.mjs` and `proxy/package.json` in step,
   runs `node --test test/`, and runs the root `bun test` so the catalogue parity
   check also passes.
