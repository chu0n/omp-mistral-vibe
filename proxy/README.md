# mistral-vibe-proxy

A standalone, OpenAI-compatible proxy for one Mistral Vibe seat. It accepts
OpenAI Chat Completions, legacy OpenAI completions, OpenAI Responses, and
Anthropic Messages, and converts every request into the Vibe-shaped chat
request that keeps a turn on the seat.

The proxy is the companion to the OMP extension in this repository, and
independent of it. The extension serves OMP; the proxy serves every other
client; neither imports the other. The proxy has no provider id, reads no OMP
configuration or credential store, and holds its own credential.

Use it when a client can set an OpenAI or Anthropic base URL but cannot
register a provider. OMP users do not need it.

- Design, security boundaries, and maintenance:
  [docs/proxy-internals.md](../docs/proxy-internals.md)
- Billing and the seat/API allowance split: [docs/billing.md](../docs/billing.md)
- Wire contract: [docs/protocol.md](../docs/protocol.md)
- Catalogue and prices: [docs/models.md](../docs/models.md)
- Vulnerability reporting: [SECURITY.md](../SECURITY.md)

## Prior art

This is not the first public implementation of the pattern.
`dumbzombies/vibe2api` and `Classic298/mistral-gateway` proxy a Vibe API key;
`Beiyu114514/mistral2api` and `teppyboy/miserable-proxy` use the OIDC id token
with the tenant headers; `int3rrobang/smol-omp-vibe-acp` takes the ACP route. The
implementations converged on the same measured wire shape. The part specific to
this repository is the OMP extension and its credential handling, not the proxy
pattern itself.

## Vendor risk

Mistral's notice of 24 November 2026 said that third-party harness usage would
count toward the API allowance from 1 December 2026. The captured request shape
still reached the seat when it was measured, but that is a measurement of one
shape on one account, not a guarantee for this client.

A non-empty `metadata.call_source` is the measured switch: with it, a turn is
attributed to the Vibe seat; without it, the same credential bills the API
allowance. The captured value is `vibe_code`.

On 4 December 2026, on an account whose API allowance was already at 100%, the
same request without `metadata.call_source` returned `402`. With
`call_source: "vibe_code"` it returned `200`, the seat meter moved, and the API
meter stayed at 100%. That is one account on one day, not a promise about the
next billing cycle.

This is unofficial and unaffiliated. It does not bypass billing, share
credentials, or grant access to anyone else's account. Personal, single-account
use only: one proxy, one credential, one person. Read the current terms before
using it, and stop if they no longer allow this kind of client.

The OMP extension asks you to accept this risk before sign-in. The proxy has no
interactive gate; the startup banner repeats the warning instead.

## Requirements

| Requirement | Detail |
|---|---|
| Node.js | 20.10 or newer; the entry point exits on an older runtime |
| Dependencies | None; only `node:` built-ins are imported |
| Build step | None; the files that run are the files in `proxy/` |
| Port | Free; `8790` on `127.0.0.1` by default, `--port 0` picks one |
| Credential | An API key minted by browser sign-in, a static Vibe API key, or the experimental OIDC device grant |
| Network | Loopback by default; a non-loopback bind needs a client token unless anonymous access is explicit |

## Install

```sh
git clone https://github.com/chu0n/omp-mistral-vibe
cd omp-mistral-vibe/proxy
node main.mjs --version
```

There is no install step and no `npm install`. The checkout runs as it is.

## Sign in

Three credentials are supported. Browser sign-in is the documented path: it uses the same console PKCE flow as the Vibe CLI and OMP, then stores the minted long-lived Vibe API key. A static key works when you already have one. The OIDC device grant is an experimental fallback.

| Credential | Bearer sent upstream | Tenant headers | Lifetime |
|---|---|---|---|
| Browser-minted Vibe API key | the key | none | long-lived, no refresh |
| Static Vibe key | the key | none | long-lived, no refresh |
| OIDC device grant (experimental) | the account's id token | `x-external-organization-id` and `x-external-workspace-id` | about 15 minutes, refreshed |

### Browser sign-in (recommended)

```sh
node main.mjs login
```

The CLI prints the console approval URL and waits. Open it, sign in with the account that holds the Vibe plan, and approve Vibe access. The proxy polls every three seconds, honours `429 Retry-After`, tolerates two transient poll failures, rejects `410` as expired, and exchanges the approval for an API key using the PKCE verifier. It validates the returned sign-in and poll URLs against the configured console origin, which defaults to `console.mistral.ai`, before opening either.

Before storing the minted key, the proxy reads `GET /v1/billing/budget` and requires a `vibe_budget`. A key without one is refused, because it would bill API credits rather than the seat. The stored credential is `kind: "api_key"` with no tenant and no expiry.

### Device grant (experimental, unsupported)

```sh
node main.mjs login --device-code
```

The CLI prints two lines and waits:

```text
Approve code <user code> at <verification URI>
The code expires in <n> minute(s).
```

`<verification URI>` is the complete URI when the identity provider supplies one, otherwise the plain verification page. The code is a device user code, not a credential, and it expires. After approval the CLI prints the account and tenant prefixes, the token lifetime, and the seat meters. It prints no token and no refresh token.

This path is kept for hosts where the console browser flow cannot run. Mistral does not document the device grant for third-party clients. The bearer is the OIDC id token; the API accepts it only when the request also names the organization and workspace, sent as `x-external-organization-id` and `x-external-workspace-id`. The proxy discovers them at login, caches the choice, and lets `--workspace` or `--organization` pin it.

The id token lives about fifteen minutes. Refresh tokens are single-use and rotate on every successful refresh, so the proxy serialises refresh with a lock file and writes the rotated pair before the new bearer is used. A lock takeover uses rename and writes retry Windows sharing violations; these safeguards do not guarantee recovery after a lost rotation response or every cross-process race. A transient token-endpoint failure answers `503` with `Retry-After: 30`, and a second process that is still waiting on the lock answers `503` with `credential_busy`; a dead grant answers `401` with the login remedy. The device poll, the sign-in exchange, and OIDC discovery each retry a `5xx`, a `429`, or a dropped socket three times. Pending credential-race corrections need their own verification; the historical tests are not proof of those corrections.

### Static Vibe key

```sh
node main.mjs serve --api-key-file ./vibe.key
# or: VIBE_API_KEY=<vibe key> node main.mjs serve
```

Only an explicit `--api-key`, `--api-key-file`, or `VIBE_API_KEY` is used.
Ambient `MISTRAL_API_KEY` is deliberately ignored: a Studio key in that variable
would be sent as the bearer and could bill the API allowance instead of the
seat.

Use a Vibe key generated from Code > Vibe CLI. `serve` reads
`GET /v1/billing/budget` with the key before it opens the port. A key without a
`vibe_budget` block is refused with exit code `1`, because a normal Studio key
authenticates but bills API credits. A key passed as `--api-key` is visible in
the process list; prefer `--api-key-file` or the environment.

The static-key path sends neither tenant header. The key alone is the bearer,
and it needs no refresh. The proxy never reads the Vibe CLI's credential store,
OMP's credential store, or a keyring.

### Credential storage

The stored credential is written to the per-user data directory with mode `0600`
on POSIX. Browser sign-in writes a `kind: "api_key"` record; the device-grant
fallback writes the OIDC pair and its tenant cache:

| Platform | Default data directory |
|---|---|
| Windows | `%APPDATA%\mistral-vibe-proxy` |
| macOS | `~/Library/Application Support/mistral-vibe-proxy` |
| Linux | `$XDG_CONFIG_HOME/mistral-vibe-proxy`, else `~/.config/mistral-vibe-proxy` |

`--data-dir` or `MISTRAL_VIBE_PROXY_HOME` moves it. `serve`, `login`, and
`logout` refuse a data directory inside a git worktree. A model-catalogue cache
file sits beside the credential, named by a digest of upstream, credential, and
tenant; it holds model facts only and no token. `node main.mjs logout`
removes the stored credential, either the minted API key or the OIDC pair, and
the tenant cache; a static key from the environment remains active.
`node main.mjs status` reports the credential state and the seat meters;
`node main.mjs doctor` probes the models and budget endpoints.

## Run

```sh
node main.mjs serve
node main.mjs serve --port 9000 --token "$(openssl rand -hex 24)"
```

The startup banner names the bind address, the upstream, the shape, the
thinking mode, the privacy mode, and the credential kind. In `vibe` shape it
prints the vendor-risk note. It warns when `--shape minimal` is in use and when
no client token is set.

Without `--token`, any local process that can reach the port can use the
credential. Set a token on any machine you do not fully control. A
non-loopback bind without a token is refused at startup unless
`--allow-anonymous` states the risk explicitly.

The proxy serves plain HTTP. TLS termination belongs to a front end on the same
machine if one is needed. A container cannot reach the host loopback: bind a
bridge address and require a token rather than exposing an unauthenticated
port.

## Point a client at it

Use base URL `http://127.0.0.1:8790/v1`. The proxy also accepts the same routes
without the `/v1` prefix, and collapses a doubled `/v1/v1`, because clients
disagree about which side owns the prefix.

The client key may be any placeholder unless `--token` is set. With a token,
send it as `Authorization: Bearer <client token>`, `x-api-key: <client token>`,
or `api-key: <client token>`. The proxy never forwards a client header
upstream.

### OpenAI Chat Completions

```sh
curl -s http://127.0.0.1:8790/v1/chat/completions \
  -H 'content-type: application/json' \
  -d '{"model":"mistral-large-4-0","messages":[{"role":"user","content":"reply ok"}]}'
```

Open WebUI: *Admin, Settings, Connections, OpenAI*, URL
`http://127.0.0.1:8790/v1`, key `none` or the `--token` value.

### Legacy OpenAI completions

```sh
curl -s http://127.0.0.1:8790/v1/completions \
  -H 'content-type: application/json' \
  -d '{"model":"mistral-large-4-0","prompt":"reply ok","max_tokens":16}'
```

One string prompt per request. `echo`, `suffix`, `logprobs`, and `n` other than
1 are rejected; the proxy does not silently change those semantics.

### OpenAI Responses

```sh
curl -s http://127.0.0.1:8790/v1/responses \
  -H 'content-type: application/json' \
  -d '{"model":"mistral-large-4-0","input":"reply ok"}'
```

The proxy supports function tools, streamed text, usage, and `reasoning.effort`.
For Responses tool calls, it accumulates the complete function name and arguments
until terminal close, then emits the added item with its name before argument
delta/done and item-done events. Chat provides no name-complete marker;
ordinary text still streams. The proxy keeps no response state: send the full
input on every turn. `previous_response_id`, `conversation`, `background`,
`item_reference`, file inputs, built-in tools, and structured `text.format` are
rejected rather than silently losing context. `top_p` is returned as `null`.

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

Client tools, tool results, images, thinking levels, and streaming are
translated. Server tools and documents are not implemented; `stop_sequences`,
`top_p`, and Anthropic `metadata` are dropped.

`GET /v1/models` returns the OpenAI list by default and the Anthropic
`ModelInfo` list when the request carries `anthropic-version`. The same header
selects the Anthropic shape for `GET /v1/models/<id>`. Claude Code can call both
forms.

`POST /v1/messages/count_tokens` returns a conservative estimate. It is marked
`x-mistral-vibe-proxy-count: approximate`; there is no vendor tokenizer here, so
do not treat it as billable or exact.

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
`auth: none` and omit `apiKey`. Then:

```sh
omp models refresh vibe
omp --model vibe/mistral-large-4-0 "reply ok"
```

Use `api: openai-responses` or `api: anthropic-messages` on the same provider
to exercise those dialects through OMP.

## Endpoints

| Route | Methods | Notes |
|---|---|---|
| `/v1/chat/completions` | `POST` | OpenAI Chat Completions; stream and non-stream; tools |
| `/v1/completions` | `POST` | Legacy OpenAI completions; one string prompt; stream and non-stream |
| `/v1/responses` | `POST` | OpenAI Responses; stream and non-stream; function tools |
| `/v1/messages` | `POST` | Anthropic Messages; stream and non-stream; client tools |
| `/v1/messages/count_tokens` | `POST` | Conservative input-token estimate, not exact |
| `/v1/models` | `GET`, `HEAD` | The active live roster |
| `/v1/models/<id>` | `GET`, `HEAD` | One live model; case-insensitive id and aliases |
| `/healthz` | `GET`, `HEAD` | Liveness only; no credential detail; no auth |
| `/v1/proxy/status` | `GET`, `HEAD` | Modes, credential kind, token lifetime, tenant prefix |
| `/v1/proxy/quota` | `GET`, `HEAD` | Seat and API meters, filtered |

`OPTIONS` answers `204`, with CORS headers when the `Origin` is allowed; an
unlisted `Origin` is refused with `403` before that. An unknown route answers
`404`; a known route with the wrong method answers `405` and an `Allow` header.

Every model route also answers without the `/v1` prefix. Nothing else exists:
no embeddings, OCR, audio, files, batches, server-side Responses state, or
account pool. Discovery exists only through the `/v1/models` list.

`GET /v1/models` lists the active roster: ids, context windows, output caps when
known, vision flags, `reasoning_effort` ladders, `pricing_status`, and list
prices (USD per million tokens). Membership is the seat's live catalogue, fetched
at startup and refreshed while the process runs; the rows below are the reviewed
policy used for ids the seat still lists, and the labelled fallback when no roster
can be fetched. A model the seat omits is not listed and is not accepted. A live
id outside the table is listed with unknown pricing and no invented output cap.
A provider prefix is stripped before lookup, and these public aliases resolve:
`mistral-large`, `mistral-large-4`, `mistral-large-latest`, `mistral-medium`,
`mistral-medium-3.5`, `glm-5.3`, `glm-5.3-flash`, and
`deepseek-v4.1-flash`. An alias resolves only while its target is live. The
response always names the canonical seat id.

The table below is reviewed policy, not the expected roster:

| Model | Context | Local budget | Vision | `reasoning_effort` | in / cached / out |
|---|---|---|---|---|---|
| `mistral-large-4-0` | 1,048,576 | 32k | yes | low, medium, high | 0.70 / 0.07 / 2.10 |
| `mistral-medium-latest` | 262,144 | 32k | yes | none, high | 1.50 / 0.15 / 7.50 |
| `zai-glm-5-3` | 1,048,576 | 128k | no | low, high, max | 1.40 / 0.14 / 4.40 |
| `zai-glm-5-3-flash` | 1,048,576 | 128k | yes | low, high, max | 0.15 / 0.03 / 0.50 |
| `zai-glm-5-3-flash-vibe-free` | 262,144 | 32k | yes | low, high, max | 0 / 0 / 0 |
| `deepseek-v4-1-flash-1017` | 1,048,576 | 128k | yes | none, low, high, xhigh, max | 0.30 / 0.007 / 1.20 |

Context values follow a filtered local cached catalogue read, not a live
backend-limit test. Cached metadata may be stale; explicit compaction thresholds
and their generic default are documented in [docs/models.md](../docs/models.md).
The budget column is local planning policy. Upstream, no implicit cap is sent;
only a client `max_tokens` reaches the request, and `/v1/models` omits
`max_output_tokens` for it.

The 32k value is output policy: Large 4, Medium 3.5, and the free-tier id have
no published output cap in the recorded sources. It is not a measured backend
ceiling. A client `max_tokens` or `max_completion_tokens` wins over the table. A
live id with no reviewed row omits `max_output_tokens` rather than inheriting a
default, and reports `context_length: null` when the vendor supplies none. Context windows are not compaction thresholds; see
[docs/models.md](../docs/models.md#context-window-versus-compaction-threshold).

## Thinking

Mistral streams reasoning as typed content parts, and the stream changes shape
as it goes: typed thinking parts, then a list that closes the reasoning and
starts the text, then a plain string for the answer. The proxy accepts both a
list and a string.

| `--thinking` | Behaviour |
|---|---|
| `reasoning_content` (default) | Chat: `delta.reasoning_content`; Responses: a reasoning item and `reasoning_summary_text.delta`; Anthropic: a `thinking` block |
| `content` | thinking is folded into the answer for every dialect, for strict clients |
| `off` | thinking is dropped for every dialect |

Legacy text completions have no reasoning field; the default drops reasoning
there. Use `--thinking content` if a legacy client should see it folded into the
text.

`finish_reason: model_length` becomes `length`. Usage is preserved when the Chat
client asks with `stream_options.include_usage`, is always included in a
non-stream response when the upstream sends it, and is never invented. Chat
streams end with one `[DONE]` only on success. A Chat or legacy failure sends
an error frame and closes without `[DONE]`. Responses fails without
`response.completed`; Anthropic fails without `message_stop`. An upstream SSE
error stops translation even when the HTTP status is `200`; no later success
chunk repairs it. Previously streamed text remains visible, but buffered
requests return `502`, not a successful partial answer.

## Commands

| Command | Effect |
|---|---|
| `serve` (default) | Start the proxy |
| `login` | Run browser sign-in and store the minted Vibe API key |
| `login --device-code` | Run the experimental OIDC device grant instead |
| `logout` | Remove the stored credential and tenant cache; a static API key remains active |
| `status` | Credential state, lifetime where applicable, seat meters |
| `doctor` | `GET /models` and `GET /billing/budget` with the credential |
| `models` | Print the reviewed rows and ladders as offline policy data, not live membership |

## Flags

| Flag | Default | Meaning |
|---|---|---|
| `--host <host>` | `127.0.0.1` | Bind address; keep it on loopback |
| `--port <port>` | `8790` | Bind port; `0` picks a free port |
| `--token <token>` | unset | Require this client token; mandatory off loopback |
| `--allow-anonymous` | off | Accept a non-loopback bind without a token |
| `--allow-origin <origin>` | none | Allow this browser origin; repeatable, no wildcard |
| `--public-host <host:port>` | none | Extra accepted `Host`; repeatable |
| `--device-code` | off | Use the experimental OIDC device grant for `login` |
| `--api-key <key>` | unset | Static Vibe key instead of a stored login |
| `--api-key-file <path>` | unset | Read the static key from a file |
| `--data-dir <dir>` | per OS | Credential and tenant directory |
| `--upstream <url>` | `https://api.mistral.ai/v1` | API base |
| `--vibe-version <version>` | `3.2.1` | Version claimed upstream |
| `--console <origin>` | `https://console.mistral.ai` | Browser sign-in console origin |
| `--shape vibe\|minimal` | `vibe` | Send the Vibe client shape or not |
| `--thinking reasoning_content\|content\|off` | `reasoning_content` | Where thinking text goes |
| `--privacy full\|strict` | `full` | `strict` drops the machine fingerprint only |
| `--idle-timeout-ms <ms>` | `120000` | Abort a silent upstream stream; `0` disables |
| `--timeout-ms <ms>` | `120000` | Upstream connect, headers, and capped non-OK error-body read; `0` disables |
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

# from proxy/
node --env-file=../.env main.mjs serve
```

Put `VIBE_API_KEY` in that file; ambient `MISTRAL_API_KEY` stays ignored so a
Studio key cannot slip into the bearer. The repository root has
[`.env.example`](../.env.example) with placeholders; copy it to `.env`, which
git ignores.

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
| `MISTRAL_VIBE_VERSION`, `MISTRAL_VIBE_PRIVACY`, `MISTRAL_VIBE_CONSOLE` | Version, privacy mode, and browser console origin |
| `MISTRAL_VIBE_PROXY_THINKING`, `MISTRAL_VIBE_PROXY_SHAPE` | Thinking mode and shape |
| `MISTRAL_VIBE_PROXY_IDLE_TIMEOUT_MS`, `MISTRAL_VIBE_PROXY_TIMEOUT_MS`, `MISTRAL_VIBE_PROXY_MAX_BODY_BYTES` | Limits |
| `MISTRAL_VIBE_PROXY_LOG_LEVEL`, `MISTRAL_VIBE_PROXY_LOG_FORMAT` | Logging |
| `VIBE_CLI_OIDC_ISSUER`, `VIBE_CLI_OIDC_CLIENT_ID`, `VIBE_CLI_OIDC_AUDIENCE`, `VIBE_CLI_OIDC_SCOPE` | OIDC overrides |
| `VIBE_CLI_OIDC_WORKSPACE_ID`, `VIBE_CLI_OIDC_ORGANIZATION_ID` | Billed workspace |

`MISTRAL_API_KEY` is not read. See
[docs/proxy-internals.md](../docs/proxy-internals.md) for the credential and
exposure model.

## Limits

- The body is rebuilt from an allowlist. `store`, `thinking`, `metadata`, and
  `prompt_cache_key` are dropped or replaced; `n` other than `1`,
  `response_format`, and `logprobs` are rejected with a clear error.
- Responses state is not stored. `previous_response_id`, `conversation`,
  `background`, `item_reference`, file inputs, built-in tools, and structured
  `text.format` are rejected.
- Anthropic server tools and documents are rejected; `stop_sequences`,
  `top_p`, and Anthropic `metadata` are dropped. A Responses `top_p` is dropped
  and returned as `null`. Images inside a tool result are flattened to text.
- The adapters preserve thinking, tools, usage, and terminal events, but they do
  not reproduce every field of the public APIs.
- `count_tokens` is a character-based estimate with a conservative divisor. It
  is not an exact Mistral tokenizer and has no billing effect.
- Message objects keep `role`, `content`, `tool_calls`, and `tool_call_id`.
  Replayed `reasoning_content` is dropped, because the API rejects it with
  `422`.
- Image content is forwarded unchanged but is not verified against the upstream
  schema.
- A stream silent longer than `--idle-timeout-ms` is aborted, reported as an
  error frame, and closed.
- A non-OK error-body read remains under `--timeout-ms`; expiry preserves the
  upstream HTTP classification and `Retry-After`, rather than retrying the turn.
- Node's `fetch` does not read `HTTPS_PROXY`; a client behind an inspecting
  proxy must point `--upstream` at a local relay.
- `--shape minimal` is a debugging mode: it sends no Vibe client shape, so turns
  may bill the API allowance.
- A non-loopback bind without `--public-host` accepts any `Host` header; the
  guard is strict only where the external name is known.
- Membership follows the seat's live roster. A reviewed id the seat omits is not
  served, a live id the table lacks is served with unknown pricing and no output
  cap, and a failed fetch falls back to the identity-scoped cache then to the
  reviewed rows. The startup line names the active state. A model the account
  cannot run is surfaced by the upstream error.
- There is no rate limiting and no per-client identity; the client token is one
  shared secret.
- Logs go to stderr only. There is no file sink and no retention policy.

## Testing

```sh
cd proxy
node --test test/
```

The suite runs offline and needs no credential. It covers configuration,
shaping, translation, credentials and storage, the three dialect adapters, and
the HTTP surface. The end-to-end cases start a local mock upstream and drive
the real server over HTTP. The repository's `bun test` discovers the same files.

## License

MIT, like the rest of the repository. See [LICENSE](../LICENSE).
