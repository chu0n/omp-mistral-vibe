# mistral-vibe-proxy

A standalone, OpenAI-compatible proxy for one Mistral Vibe seat. It accepts
OpenAI Chat Completions, legacy OpenAI completions, OpenAI Responses, and
Anthropic Messages, and converts every request into the Vibe-shaped chat request
that keeps a turn on the seat.

The proxy is the companion to the OMP extension in this repository and independent
of it. The extension serves OMP; the proxy serves every other client; neither
imports the other. The proxy has no provider id, reads no OMP configuration or
credential store, and holds its own credential. Use it when a client can set an
OpenAI or Anthropic base URL but cannot register a provider; OMP users do not need
it.

- Wire contract: [docs/protocol.md](../docs/protocol.md)
- Billing and the seat/API allowance split: [docs/diagnostics.md](../docs/diagnostics.md#billing-diagnosis)
- Catalogue and prices: [docs/models.md](../docs/models.md)
- Security boundaries and reporting: [SECURITY.md](../SECURITY.md)
- Maintainer design notes: [Maintainer appendix](#maintainer-appendix)

## Vendor risk

This is unofficial and unaffiliated. It does not bypass billing, share
credentials, or grant access to anyone else's account. Personal, single-account
use only: one proxy, one credential, one person. A non-empty
`metadata.call_source` (`vibe_code`) is the measured switch that routes a turn to
the seat; without it the same credential bills the API allowance. Mistral's notice
of 24 November 2026 still assigns third-party harness usage to the API allowance,
while the 2026-12-04 control measured seat attribution. Treat that as measured
behavior, not a guarantee. The OMP extension asks for this acknowledgement before
sign-in; the proxy has no interactive gate, so its startup banner repeats the
warning instead.

## Requirements

| Requirement | Detail |
|---|---|
| Node.js | `20.10` or newer; the entry point exits on an older runtime |
| Dependencies | None; only `node:` built-ins |
| Build step | None; keep `proxy/` and its shared `extensions/lib/oidc.mjs` module together |
| Port | Free; `8790` on `127.0.0.1` by default, `--port 0` picks one |
| Credential | A browser-minted Vibe API key, a static Vibe API key, or the OIDC device grant |
| Network | Loopback by default; a non-loopback bind needs a client token unless anonymous access is explicit |

## Install

```sh
git clone https://github.com/chu0n/omp-mistral-vibe
cd omp-mistral-vibe/proxy
node main.mjs --version
```

There is no install step and no `npm install`.

## Sign in

Three credentials are supported: console-browser API-key sign-in, an existing
API key, or an independent OIDC device grant. Native OMP additionally offers
browser OIDC; the proxy's browser command still uses the console-key flow.

| Credential | Bearer sent upstream | Tenant headers | Lifetime |
|---|---|---|---|
| Browser-minted Vibe API key | the key | none | long-lived, no refresh |
| Static Vibe key | the key | none | long-lived, no refresh |
| OIDC device grant | the account's id token | both `x-external-*` headers | about 15 minutes, refreshed |

### Billing and account-risk consent

Every explicit `login` (browser or `--device-code`) first prints a warning that
turns may bill API or PAYG credits on whichever allowance Mistral bills, that the
login does not guarantee a Vibe seat, and that Mistral may limit, lock, suspend,
or ban the account. It then requires the typed answer `yes`, before any network
or credential-store action. `no`, blank input, end-of-input, and Ctrl+C exit
non-zero and change nothing. There is no remembered consent, environment variable,
or CLI flag that skips the prompt. `serve`, automatic token refresh, and use of an
existing credential never prompt. A piped `yes` works for headless runs.

### Browser sign-in (recommended)

```sh
node main.mjs login
```

The CLI prints the console approval URL and waits. Open it, sign in with the
account that holds the Vibe plan, and approve Vibe access. The proxy polls every
three seconds, honors `429 Retry-After` with a three-second floor and thirty-second
cap, tolerates two consecutive transient poll failures, rejects `410` as expired,
and exchanges the approval for an API key using the PKCE verifier. It validates the
returned sign-in and poll URLs against the configured console origin (default
`console.mistral.ai`); the poll path must be `/api` or a child.

Before storing the minted key, the proxy verifies authenticated catalogue access
and reads `GET /v1/billing/budget`. A hidden or unavailable meter produces a warning,
not a claim about the key type or billing pool. HTTP 401 still rejects the login.
The stored credential is `kind: "api_key"` with no tenant and no expiry.

### Device grant

```sh
node main.mjs login --device-code
```

The CLI prints two lines and waits:

```text
Approve code <user code> at <verification URI>
The code expires in <n> minute(s).
```

`<verification URI>` is the complete URI when the identity provider supplies one,
otherwise the plain verification page. The code is a device user code, not a
credential, and it expires. After approval the CLI prints the account and tenant
prefixes, the token lifetime, and the seat meters. It prints no token and no refresh
token.

Mistral does not document the device grant for third-party clients. The bearer is
the OIDC id token, accepted only when the request also names the organization and
workspace. The proxy discovers them at login, caches the choice, and lets
`--workspace` or `--organization` pin it. The id token lives about fifteen minutes.
Refresh tokens are single-use and rotate on every successful refresh. Under its
lock, the proxy records a pending attempt before the POST and clears that flag
only when the replacement pair is saved. An interrupted process therefore leaves
the old grant blocked on restart. The data directory must be writable; clearing
pending state to retry the old grant is not recovery. Sign in afresh instead.
The replacement is stored before its bearer is used. The rotating refresh POST is single-attempt: a `5xx`, `429`, or
dropped socket reports `refresh_unresolved` because the grant may already have been
consumed, and the client is asked to log in again. A rejected grant answers `401`
with the same remedy. The device poll, sign-in exchange, and OIDC discovery keep
their separate bounded retries.

### Static Vibe key

```sh
node main.mjs serve --api-key-file ./vibe.key
# or: VIBE_API_KEY=<vibe key> node main.mjs serve
```

Only an explicit `--api-key`, `--api-key-file`, or `VIBE_API_KEY` is used. Ambient
`MISTRAL_API_KEY` is deliberately ignored: a Studio key there would be sent as the
bearer and could bill the API allowance instead of the seat.

Use a Vibe key generated from Code > Vibe CLI. `serve` reads
`GET /v1/billing/budget` with the key before it opens the port. A key without a
`vibe_budget` block is refused with exit code `1`. A key passed as `--api-key` is
visible in the process list; prefer `--api-key-file` or the environment. The
static-key path sends neither tenant header, needs no refresh, and never reads the
Vibe CLI's credential store, OMP's credential store, or a keyring.

### Credential storage

The stored credential is written to the per-user data directory with mode `0600`
on POSIX. Browser sign-in writes a `kind: "api_key"` record; the device-grant
fallback writes the OIDC pair and its tenant cache:

| Platform | Default data directory |
|---|---|
| Windows | `%APPDATA%\mistral-vibe-proxy` |
| macOS | `~/Library/Application Support/mistral-vibe-proxy` |
| Linux | `$XDG_CONFIG_HOME/mistral-vibe-proxy`, else `~/.config/mistral-vibe-proxy` |

`--data-dir` or `MISTRAL_VIBE_PROXY_HOME` moves it. `serve`, `login`, and `logout`
refuse a data directory inside a git worktree. A model-catalogue cache file sits
beside the credential, named by a digest of upstream, credential, and tenant; it
holds model facts only and no token. `logout` removes the stored credential and the
tenant cache; a static key from the environment remains active. `status` reports
the credential state and the seat meters; `doctor` probes the models and budget
endpoints.

## Run

```sh
node main.mjs serve
node main.mjs serve --port 9000 --token "$(node -p "require('node:crypto').randomBytes(24).toString('hex')")"
```

The startup banner names the bind address, upstream, shape, thinking mode, privacy
mode, and credential kind. In `vibe` shape it prints the vendor-risk note, and it
warns when `--shape minimal` is in use or no client token is set. Without `--token`,
any local process that can reach the port can use the credential; set a token on
any machine you do not fully control. A non-loopback bind without a token is
refused at startup unless `--allow-anonymous` states the risk explicitly.

The proxy serves plain HTTP. TLS termination belongs to a front end on the same
machine if one is needed. A container cannot reach the host loopback: bind a bridge
address and require a token rather than exposing an unauthenticated port.

## Point a client at it

Use base URL `http://127.0.0.1:8790/v1`. The proxy also accepts the same routes
without the `/v1` prefix and collapses a doubled `/v1/v1`. The client key may be
any placeholder unless `--token` is set; with a token, send it as
`Authorization: Bearer <client token>`, `x-api-key:`, or `api-key:`. The proxy
never forwards a client header upstream.

### OpenAI Chat Completions

```sh
curl -s http://127.0.0.1:8790/v1/chat/completions \
  -H 'content-type: application/json' \
  -d '{"model":"mistral-large-4-0","messages":[{"role":"user","content":"reply ok"}]}'
```

Open WebUI: *Admin, Settings, Connections, OpenAI*, URL
`http://127.0.0.1:8790/v1`, key `none` or the `--token` value.

Sampling controls the proxy cannot honour — `top_k`, `stop`, `presence_penalty`,
`frequency_penalty`, `seed`, `logit_bias` — are rejected with
`unsupported_parameter` instead of being dropped; a `null` value is treated as unset.
`top_p` is accepted as a finite number in `0..1`, and `temperature: 0` forces it to
`1` even when the client omits it or asks for something else.

### Legacy OpenAI completions

```sh
curl -s http://127.0.0.1:8790/v1/completions \
  -H 'content-type: application/json' \
  -d '{"model":"mistral-large-4-0","prompt":"reply ok","max_tokens":16}'
```

One string prompt per request. `echo`, `suffix`, `logprobs`, and `n` other than 1
are rejected; the proxy does not silently change those semantics.

### OpenAI Responses

```sh
curl -s http://127.0.0.1:8790/v1/responses \
  -H 'content-type: application/json' \
  -d '{"model":"mistral-large-4-0","input":"reply ok"}'
```

Function tools, streamed text, usage, and `reasoning.effort` are supported. For
tool calls, the proxy accumulates the complete function name and arguments until
terminal close, then emits the added item with its name before argument delta/done
and item-done events; ordinary text still streams. The proxy keeps no response
state: send the full input every turn. `previous_response_id`, `conversation`,
`background`, `item_reference`, file inputs, built-in tools, and structured
`text.format` are rejected rather than silently losing context. `top_p` is
forwarded and echoed in the response; greedy sampling (`temperature: 0`) reports
and sends `1`.

### Anthropic Messages

```sh
curl -s http://127.0.0.1:8790/v1/messages \
  -H 'content-type: application/json' \
  -H 'x-api-key: <client token>' \
  -d '{"model":"mistral-large-4-0","max_tokens":128,"messages":[{"role":"user","content":"reply ok"}]}'
```

Claude Code and other Anthropic clients use `ANTHROPIC_BASE_URL`:

```sh
export ANTHROPIC_BASE_URL=http://127.0.0.1:8790
export ANTHROPIC_API_KEY=<client token>
```

Client tools, tool results, images, thinking levels, and streaming are translated.
A tool call buffers until terminal close because Chat has no name-complete
marker: the `tool_use` block starts with an empty `input`, then one
`input_json_delta` carries the complete arguments. Server tools and documents are
not implemented; `stop_sequences` and `top_k` are rejected with
`unsupported_parameter` instead of being dropped silently, `top_p` is forwarded,
and Anthropic `metadata` is dropped.

`GET /v1/models` returns the OpenAI list by default and the Anthropic `ModelInfo`
list when the request carries `anthropic-version`; the same header selects the
Anthropic shape for `GET /v1/models/<id>`. `POST /v1/messages/count_tokens` returns
a conservative estimate, marked `x-mistral-vibe-proxy-count: approximate`; there is
no vendor tokenizer here, so do not treat it as billable or exact.

### OMP custom provider

Add a provider to `~/.omp/agent/models.yml`. Discovery lists the proxy's live
roster, so the ids stay authoritative:

```yaml
providers:
  vibe:
    baseUrl: http://127.0.0.1:8790/v1
    api: openai-completions
    apiKey: MISTRAL_VIBE_PROXY_TOKEN
    authHeader: true
    discovery:
      type: openai-models-list
```

Export the same token before starting OMP. If the proxy has no `--token`, use
`auth: none` and omit `apiKey`. Then `omp models refresh vibe` and
`omp --model vibe/mistral-large-4-0 "reply ok"`. Use `api: openai-responses` or
`api: anthropic-messages` to exercise those dialects through OMP.

## Endpoints

| Route | Methods | Notes |
|---|---|---|
| `/v1/chat/completions` | `POST` | OpenAI Chat Completions; stream and non-stream; tools |
| `/v1/completions` | `POST` | Legacy OpenAI completions; one string prompt |
| `/v1/responses` | `POST` | OpenAI Responses; stream and non-stream; function tools |
| `/v1/messages` | `POST` | Anthropic Messages; stream and non-stream; client tools |
| `/v1/messages/count_tokens` | `POST` | Conservative input-token estimate |
| `/v1/models` | `GET`, `HEAD` | The active live roster |
| `/v1/models/<id>` | `GET`, `HEAD` | One live model; case-insensitive id and aliases |
| `/healthz` | `GET`, `HEAD` | Liveness only; no credential detail; no auth |
| `/v1/proxy/status` | `GET`, `HEAD` | Modes, credential kind, token lifetime, tenant prefix |
| `/v1/proxy/quota` | `GET`, `HEAD` | Seat and API meters, filtered |

`OPTIONS` answers `204` with CORS headers when the `Origin` is allowed; an unlisted
`Origin` is refused with `403` first. An unknown route answers `404`; a known route
with the wrong method answers `405` and an `Allow` header. Every model route also
answers without the `/v1` prefix. Nothing else exists: no embeddings, OCR, audio,
files, batches, server-side Responses state, or account pool.

`GET /v1/models` lists the active roster: ids, context windows, output caps when
known, vision flags, `reasoning_effort` ladders, `pricing_status`, and list prices.
Membership is the seat's live catalogue, fetched at startup and refreshed while the
process runs. A model the seat omits is not listed and is not accepted. A live id
outside the reviewed table is listed with unknown pricing and no invented output
cap. A provider prefix is stripped before lookup, and these aliases resolve:
`mistral-large`, `mistral-large-4`, `mistral-large-latest`, `mistral-medium`,
`mistral-medium-3.5`, `glm-5.3`, `glm-5.3-flash`, `deepseek-v4.1-flash`. An alias
resolves only while its target is live; the response names the canonical seat id.

Reviewed ids, prices, and local budgets are owned by
[docs/models.md](../docs/models.md#the-reviewed-rows); this page does not repeat the
table. The budget column there is local planning policy: upstream, no implicit cap
is sent, only a client `max_tokens` reaches the request, and `/v1/models` omits
`max_output_tokens` for a row without a published cap. A live id with no reviewed
row reports `context_length: null` when the vendor supplies none.

## Thinking

Mistral streams reasoning as typed content parts, and the stream changes shape as
it goes: typed thinking parts, then a list that closes the reasoning and starts the
text, then a plain string. The proxy accepts both a list and a string.

| `--thinking` | Behaviour |
|---|---|
| `reasoning_content` (default) | Chat: `delta.reasoning_content`; Responses: a reasoning item and `reasoning_summary_text.delta`; Anthropic: a `thinking` block |
| `content` | Thinking is folded into the answer for every dialect, for strict clients |
| `off` | Thinking is dropped for every dialect |

Legacy text completions have no reasoning field; the default drops reasoning there.
Use `--thinking content` if a legacy client should see it folded into the text.

A client `reasoning_effort: off` becomes `none` when the model ladder publishes
it, otherwise the lowest positive effort on that ladder. An explicit supported
level is kept; an unsupported level clamps down.

`finish_reason: model_length` becomes `length`. Usage is preserved when the Chat
client asks with `stream_options.include_usage`, always included in a non-stream
response when the upstream sends it, and never invented. Chat streams end with one
`[DONE]` only on success. A Chat or legacy failure sends an error frame and closes
without `[DONE]`; Responses fails without `response.completed`; Anthropic fails
without `message_stop`. An upstream SSE error stops translation even under HTTP
`200`; no later success chunk repairs it. Previously streamed text remains visible,
but buffered requests return `502`, not a successful partial answer.

## Commands

| Command | Effect |
|---|---|
| `serve` (default) | Start the proxy |
| `login` | Run browser sign-in and store the minted Vibe API key |
| `login --device-code` | Run the OIDC device grant |
| `logout` | Remove the stored credential and tenant cache; a static key remains active |
| `status` | Credential state, lifetime where applicable, seat meters |
| `doctor` | `GET /models` and `/billing/budget` with the credential |
| `models` | Print the reviewed rows as offline policy data, not live membership |

## Flags

| Flag | Default | Meaning |
|---|---|---|
| `--host <host>` | `127.0.0.1` | Bind address; keep it on loopback |
| `--port <port>` | `8790` | Bind port; `0` picks a free port |
| `--token <token>` | unset | Require this client token; mandatory off loopback |
| `--allow-anonymous` | off | Accept a non-loopback bind without a token |
| `--allow-origin <origin>` | none | Allow this browser origin; repeatable, no wildcard |
| `--public-host <host:port>` | none | Extra accepted `Host`; repeatable |
| `--device-code` | off | Use the OIDC device grant for `login` |
| `--api-key <key>` | unset | Static Vibe key instead of a stored login |
| `--api-key-file <path>` | unset | Read the static key from a file |
| `--data-dir <dir>` | per OS | Credential and tenant directory |
| `--upstream <url>` | `https://api.mistral.ai/v1` | API base |
| `--vibe-version <version>` | `3.2.2` | Version claimed upstream |
| `--console <origin>` | `https://console.mistral.ai` | Browser sign-in console origin |
| `--shape vibe\|minimal` | `vibe` | Send the Vibe client shape or not |
| `--thinking reasoning_content\|content\|off` | `reasoning_content` | Where thinking text goes |
| `--privacy full\|strict` | `full` | `strict` drops the machine fingerprint only |
| `--idle-timeout-ms <ms>` | `120000` | Abort a silent upstream stream; `0` disables |
| `--timeout-ms <ms>` | `120000` | Connect, headers, and capped error-body read; `0` disables |
| `--max-body-bytes <bytes>` | 32 MiB | Request body limit |
| `--log-level error\|warn\|info\|debug` | `info` | Log threshold |
| `--log-format text\|json` | `text` | Log format, written to stderr |
| `--issuer`, `--client-id`, `--audience`, `--scope` | CLI public client | OIDC overrides |
| `--workspace`, `--organization` | first workspace | Choose the billed workspace at login |
| `-h`, `--help`; `-v`, `--version` | | Usage; version |

The flag names above are the complete set; an unknown flag fails with exit code
`2`.

## Environment

Flags win over environment, and environment wins over defaults. There is no
implicit `.env` loading. If a file is preferred, Node can load it explicitly:

```sh
# from the repository root
node --env-file=.env proxy/main.mjs serve
```

Put `VIBE_API_KEY` in that file; ambient `MISTRAL_API_KEY` stays ignored. The
repository root has [`.env.example`](../.env.example) with placeholders; copy it to
`.env`, which git ignores.

| Variable | Effect |
|---|---|
| `MISTRAL_VIBE_PROXY_HOST`, `MISTRAL_VIBE_PROXY_PORT` | Bind address and port |
| `MISTRAL_VIBE_PROXY_TOKEN` | Client token |
| `MISTRAL_VIBE_PROXY_ALLOW_ANONYMOUS` | Same as `--allow-anonymous` |
| `MISTRAL_VIBE_PROXY_ALLOW_ORIGIN` | Comma-separated origins |
| `MISTRAL_VIBE_PROXY_PUBLIC_HOST` | Comma-separated extra `Host` values |
| `VIBE_API_KEY`, `MISTRAL_VIBE_PROXY_API_KEY_FILE` | Static key, or a file holding it |
| `MISTRAL_VIBE_PROXY_HOME` | Data directory |
| `MISTRAL_VIBE_BASE` | API base, shared with the extension |
| `MISTRAL_VIBE_VERSION`, `MISTRAL_VIBE_PRIVACY`, `MISTRAL_VIBE_CONSOLE` | Version, privacy mode, console origin |
| `MISTRAL_VIBE_PROXY_THINKING`, `MISTRAL_VIBE_PROXY_SHAPE` | Thinking mode and shape |
| `MISTRAL_VIBE_PROXY_IDLE_TIMEOUT_MS`, `MISTRAL_VIBE_PROXY_TIMEOUT_MS`, `MISTRAL_VIBE_PROXY_MAX_BODY_BYTES` | Limits |
| `MISTRAL_VIBE_PROXY_LOG_LEVEL`, `MISTRAL_VIBE_PROXY_LOG_FORMAT` | Logging |
| `VIBE_CLI_OIDC_ISSUER`, `VIBE_CLI_OIDC_CLIENT_ID`, `VIBE_CLI_OIDC_AUDIENCE`, `VIBE_CLI_OIDC_SCOPE` | OIDC overrides |
| `VIBE_CLI_OIDC_WORKSPACE_ID`, `VIBE_CLI_OIDC_ORGANIZATION_ID` | Billed workspace |

`MISTRAL_API_KEY` is not read. Credential and exposure details are in
[SECURITY.md](../SECURITY.md#standalone-proxy-credentials).

## Limits

- The body is rebuilt from an allowlist. `store`, `thinking`, `metadata`, and
  `prompt_cache_key` are dropped or replaced; `n` other than `1`,
  `response_format`, and `logprobs` are rejected with a clear error. `top_p` is
  accepted as a finite number in `0..1` and forced to `1` at `temperature: 0`;
  `top_k`, `stop`, `presence_penalty`, `frequency_penalty`, `seed`, and
  `logit_bias` are rejected with `unsupported_parameter` rather than forwarded;
  `null` stays accepted.
- Responses state is not stored. `previous_response_id`, `conversation`,
  `background`, `item_reference`, file inputs, built-in tools, and structured
  `text.format` are rejected.
- Anthropic server tools and documents are rejected; `stop_sequences` and `top_k`
  are rejected too, `top_p` is forwarded, and Anthropic `metadata` is dropped.
  Images inside a tool result are flattened to text.
- `count_tokens` is a character-based estimate with a conservative divisor. It is
  not an exact Mistral tokenizer and has no billing effect.
- Message objects keep `role`, `content`, `tool_calls`, and `tool_call_id`.
  Replayed `reasoning_content` is dropped, because the API rejects it with `422`.
- Image content is forwarded unchanged but is not verified against the upstream
  schema.
- A stream silent longer than `--idle-timeout-ms` is aborted, reported as an error
  frame, and closed.
- A non-OK error-body read remains under `--timeout-ms`; expiry preserves the
  upstream HTTP classification and `Retry-After`, rather than retrying the turn.
- Chat inference refuses upstream redirects. Responses over 16 MiB or SSE
  events over 1,048,576 character units fail instead of returning a partial success.
- Node's `fetch` does not read `HTTPS_PROXY`; a client behind an inspecting proxy
  must point `--upstream` at a local relay.
- `--shape minimal` is a debugging mode: it sends no Vibe client shape, so turns
  may bill the API allowance.
- A non-loopback bind without `--public-host` accepts any `Host` header; the guard
  is strict only where the external name is known.
- Membership follows the seat's live roster. A reviewed id the seat omits is not
  served; a live id the table lacks is served with unknown pricing and no output
  cap; a failed fetch falls back to the identity-scoped cache then to reviewed
  rows. A cache stamped in the future, or older than 30 days, is ignored, so the
  fallback is bounded. An auth rejection rewrites the scoped file as a rejected
  tombstone; if the data directory is unwritable, revocation is in-memory only and
  a restart can serve the old file. The startup line names the active state. A
  model the account cannot run is surfaced by the upstream error.
- The rotating refresh POST is single-attempt; an ambiguous failure is reported as
  an unresolved grant and needs a new login. It is not replayed. This fix is in the
  working tree, not in a published build (the proxy is source only).
- There is no rate limiting and no per-client identity; the client token is one
  shared secret.
- Logs go to stderr only. There is no file sink and no retention policy.
- POSIX file modes are advisory on Windows; the per-user directory is the boundary.
- The official SDKs exercised the Responses and Anthropic paths during development,
  but those checks are not in the automated suite.

## Maintainer appendix

### Modules

| File | Responsibility |
|---|---|
| `main.mjs` | Command dispatch, Node version guard, startup banner, login output, shutdown |
| `config.mjs` | Flag parsing, environment merge, validation, defaults, help |
| `server.mjs` | HTTP server, routing, guards, shared chat pipeline, error mapping |
| `compat.mjs` | Legacy, Responses, and Anthropic request/response conversion and named SSE writers |
| `auth.mjs` | Browser sign-in, OIDC discovery and device grant, refresh, tenant discovery, credentials |
| `store.mjs` | Data directory, atomic writes, lock file, worktree guard |
| `catalog.mjs` | Reviewed policy rows and offline lookup helpers |
| `roster.mjs` | Live membership: fetch, validation, enrichment, unknown rows, identity-scoped cache, fallback |
| `shape.mjs` | Allowlist, message whitelist, metadata, turn identity, effort clamp |
| `translate.mjs` | SSE parser, typed-part translation, usage, non-stream assembly |
| `log.mjs` | Structured logging and last-gate redaction |

### Request lifecycle and guards

The server assigns an eight-character request id and sets `x-request-id` and
`x-mistral-vibe-proxy`. Order: the `Host` guard (loopback bind or an allowed
public host), then `Origin` (exact match, no wildcard), then the client token
(constant-time over SHA-256 digests). `OPTIONS` answers before the token check
because a preflight cannot carry `Authorization`; `/healthz` is the only route that
skips the token. For model routes the content type must contain
`application/json` (`415`), the body must fit `--max-body-bytes` (`413`), and it
must parse as a JSON object (`400`).

`compat.mjs` converts the dialect body into the same chat payload or rejects a
field that needs state the proxy does not keep. The model id is resolved
case-insensitively against the active roster after stripping a provider prefix and
applying aliases; an unknown id is `404` with the available ids. Then the identity
is resolved, `shapeRequest` rebuilds the body, and the credential manager returns a
bearer. The upstream call is always `stream: true` with
`accept: text/event-stream`. A non-2xx answer is mapped onto the dialect's error
envelope; a 2xx stream is translated frame by frame. One structured `request` log
line records method, path, status, duration, and upstream status.

### Roster and cache scope

`roster.mjs` fetches `{upstream}/model-catalog?surface=vibe-code` with the selected
credential and its tenant headers, inside a 15-second deadline and a 2 MB response
cap. A successful empty list is an empty roster; a non-catalogue body or a
network/HTTP/parse failure is a fallback; `401`/`403` empties the roster and
retires the scoped cache by writing a rejected tombstone (best effort; the
retirement stays in memory when the directory is unwritable), so a later failure
serves reviewed rows rather than a revoked live list. Fallback reads the last cache
file for the same upstream, credential, and tenant; a stamp in the future or older
than 30 days is ignored, and with no usable file the reviewed rows stand in. The
result is reused for 15 minutes.

Each refresh captures the credential identity, and adopting a different identity
invalidates the installed roster before the TTL check; a late reply from the
previous identity is dropped. A malformed entry is skipped, an invalid stored row
is skipped, and a valid but ineligible entry is dropped. `main.mjs` prints the
outcome and model count at startup; `models` prints the reviewed rows and says
plainly that they are offline policy data.

### Credentials, persistence, and refresh

Browser sign-in stores `kind: "api_key"`. The device grant stores the OIDC pair,
expiry, subject, generation, and tenant. Writes go to a temporary file in the same
directory, are flushed with `fsync`, then renamed; the directory is created `0700`
and files `0600`. POSIX modes are advisory on Windows.

A credential is used while it has more than 120 seconds left; otherwise it is
refreshed. Refresh is single-flight in-process and runs under `credentials.lock`,
waiting up to five seconds and stealing a lock older than two minutes. Complete
owner records use their timestamp; incomplete records use filesystem mtime for the
same grace. The owner token prevents a slow holder from deleting a replacement
lock, and the file is re-read under the lock in case a peer already rotated or
logged out. The rotated pair is persisted before the caller receives the bearer and
before tenant discovery, so a discovery failure cannot lose a rotation that already
consumed the old token.

### Error and stream semantics

| Upstream answer | Client answer |
|---|---|
| `402` | `402 insufficient_quota`, upstream code preserved; the message says the turn billed the API allowance |
| `422`, or `400` with a `loc` | `400 invalid_request_error`, `upstream_schema_mismatch`, `param` is the rejected field |
| `401`, `403` | `401 authentication_error` with the login remedy |
| `429` | `429 rate_limit_error`, `Retry-After` preserved |
| `5xx` | `502 api_error`, upstream status in the message |
| Any other `4xx` | `400 upstream_rejected` |

`/v1/messages` rewrites the same status and message into
`{type:"error", error:{type, message}}`. A model route that reached the upstream
carries `x-mistral-vibe-proxy-upstream-status`. A failed refresh is not retried:
`refresh_unresolved` (a `5xx`, `429`, or dropped socket) and `refresh_rejected`
(bad grant) both surface as an authentication error that asks for a new login,
because the grant may already have been consumed. The credential is not blocked;
the next request tries again with whatever is stored.

Streaming writes `200` with `text/event-stream`, `cache-control: no-cache,
no-transform`, and `x-accel-buffering: no`, flushes headers, disables Nagle, and
respects backpressure. A client disconnect aborts the upstream request. An idle
watchdog, reset on every chunk, aborts a silent stream and sends one
dialect-appropriate error event. Successful Chat and legacy streams write `[DONE]`
exactly once, after usage when due.

### Translation limits

The adapters are stateless. Responses function calls become assistant `tool_calls`
and `function_call_output` becomes a `tool` message; Anthropic `tool_use` becomes
an assistant `tool_calls` entry, `tool_result` becomes a `tool` message, and
base64/URL images become OpenAI `image_url` parts. Reasoning is routed by the
global `--thinking` mode. The upstream part table: a `thinking` part becomes
`delta.reasoning_content`, is prepended to `delta.content`, or is dropped; a `text`
part becomes `delta.content`; an unknown part type is dropped. The `closed` flag is
not a separate event. A chunk with no content and no finish reason produces no
downstream frame. Anthropic usage separates uncached input as
`max(0, prompt_tokens - cached_tokens)` and clamps negative buckets to zero.

The SSE parser is incremental: it normalizes CRLF and a lone CR, holds back a
trailing CR, splits frames on a blank line, joins multi-line `data:` fields,
ignores comment lines, and flushes a trailing frame without a blank line.

### Test map and change procedures

`node --test test/` runs offline and needs no credential.

| File | Covers |
|---|---|
| `test/config.test.mjs` | `VIBE_API_KEY` only, ambient `MISTRAL_API_KEY` ignored, non-loopback token rule |
| `test/shape.test.mjs` | Metadata, privacy, allowlist, message whitelist, clamp, turn identity, reviewed catalogue |
| `test/roster.test.mjs` | Parsing, empty-versus-failure, malformed/invalid rows, enrichment, unknown rows, retirement, identity-scoped cache, listing and acceptance |
| `test/translate.test.mjs` | SSE splits and CRLF, typed parts, modes, finish mapping, usage, assembly |
| `test/compat.test.mjs` | Responses input and tools, Anthropic blocks and tools, response objects, named streams |
| `test/auth-store.test.mjs` | Atomic writes, modes, lock, browser PKCE and URL validation, device grant, rotation, retry, single-flight, corrupt tenant recovery |
| `test/server.test.mjs` | Routing, guards, error mapping, four chat dialects, Anthropic models and count, tenant headers, watchdog, truncation, disconnect |

The HTTP tests start the real server on an ephemeral port with a local mock
upstream. A reviewed model change edits `catalog.mjs` and
`extensions/lib/catalog.ts`, then the tables in
[docs/models.md](../docs/models.md); the parity test fails until both agree, and
membership itself needs no edit. A vendor version change updates
`--vibe-version` and its default in `config.mjs`, then re-measures one turn
against the budget endpoint. A schema change starts with the rejected field
surfaced as `param`; edit `shape.mjs` and the shaping table together. A stream
change is reproduced as a fixture before the translator is edited. A dialect change
gets a compat fixture and a server case. A storage, guard, or logging change
updates this appendix and [SECURITY.md](../SECURITY.md) together. A release keeps
the version in `config.mjs` and `proxy/package.json` in step, runs
`node --test test/` here, and runs the root `bun test` so catalogue parity also
passes.

## Testing

```sh
cd proxy
node --test test/
```

The suite runs offline and needs no credential. The repository's `bun test`
discovers the same files.

## License

MIT, like the rest of the repository. See [LICENSE](../LICENSE).
