# mistral-vibe-proxy

An optional, standalone proxy for a Mistral Vibe seat. It speaks OpenAI Chat
Completions, legacy completions, OpenAI Responses, and Anthropic Messages, and
converts every one of them into the same Vibe-shaped upstream request. It is the
companion to the OMP extension in this repository, and independent of it: the
extension serves OMP, the proxy serves every other client, and neither imports
the other.

The proxy rebuilds the request shape captured from the Vibe CLI and documented
in [protocol/requests](../docs/protocol/requests.md): the same client identity,
the same metadata block, the same reasoning field. That shape is what the API
measures when it decides which allowance pays for a turn (B-4, B-5, B-6). The
dialect on the client side does not change the upstream body.

## Provenance

The method came from an earlier local `MistralVibeProxy` prototype: replace the
client bearer, set the Vibe user-agent, metadata and affinity, default parallel
tool calls, and forward. That script was the idea, not the specification. This
implementation was rebuilt from the CLI 3.2.0 captures in
[protocol/requests](../docs/protocol/requests.md) and does not copy the
prototype's heuristics: a static process session id, a random per-call message
id, `call_type` from tool-result presence, `x86_64` arch spelling, wildcard
CORS, or scrubbing billing errors. Those either miss the measured shape or hide
the `402` that tells an operator the turn left the seat.

## Vendor risk

Mistral's notice of 24 November 2026 said third-party harness usage would count
toward the API allowance from 1 December 2026 (C-6, B-7). The captured shape
still reached the seat when the extension measured it, but that is a
measurement of the shape, not a guarantee for this client, and the notice is a
vendor-policy risk (Q-2).

This is unofficial and unaffiliated. It does not bypass billing, share
credentials, or grant access to anyone else's account. Personal, single-account
use only: one proxy, one credential, one person. Read the current terms before
using it, and stop if they no longer allow this kind of client.

## Requirements

| Requirement | Detail |
|---|---|
| Node.js | 20.10 or newer; the entry point refuses an older runtime |
| Dependencies | None. Only `node:` built-ins are imported |
| Build step | None. The files that run are the files in this directory |
| Port | Free; `8790` by default on `127.0.0.1` |

## Install

```sh
git clone <repository-url> omp-mistral-vibe
cd omp-mistral-vibe/proxy
node main.mjs --version
```

## Relationship to the extension

The OMP provider id is `mistral-vibe` (O-15). That identifier belongs to the
extension: the proxy has no provider id, never reads OMP's configuration or
credential store, and serves the upstream wire ids without a provider prefix.
A provider selector such as `mistral-vibe/mistral-large-4-0` is accepted by
stripping the prefix, so the same model id works through the extension, through
OMP's custom-provider file, or through a generic client. Renaming the provider
changes nothing here; the one-time `/login` that O-15 notes is an OMP concern,
and the proxy's credential is separate from OMP's.

## Sign in

```sh
node main.mjs login
```

The CLI prints two lines and waits:

```text
Approve code <user code> at <verification URI>
The code expires in <n> minute(s).
```

`<verification URI>` is the complete URI when the identity provider supplies
one, otherwise the plain verification page. The code is a device user code, not
a credential, and it expires. After approval the CLI prints the account and
tenant prefixes, the token lifetime, and the seat meters; no token or refresh
token is printed.

The id token and its rotating refresh token are written to the per-user data
directory with mode `0600` on POSIX:

| Platform | Default data directory |
|---|---|
| Windows | `%APPDATA%\mistral-vibe-proxy` |
| macOS | `~/Library/Application Support/mistral-vibe-proxy` |
| Linux | `$XDG_CONFIG_HOME/mistral-vibe-proxy`, else `~/.config/mistral-vibe-proxy` |

`--data-dir` or `MISTRAL_VIBE_PROXY_HOME` moves it. `serve` and `login` refuse a data
directory inside a git worktree. `node main.mjs logout` removes the stored
credential; `status` reports its state and the seat meters; `doctor` probes the
models and budget endpoints.

### Static Vibe key instead of OIDC

```sh
node main.mjs serve --api-key-file ./vibe.key
# or: VIBE_API_KEY=<vibe key> node main.mjs serve
```

Only an explicit `--api-key`, `--api-key-file`, or `VIBE_API_KEY` is used.
Ambient `MISTRAL_API_KEY` is deliberately ignored: a Studio key in that
variable would be sent as the bearer and could bill the API allowance instead
of the seat. The proxy never reads the Vibe CLI's credential store. C-2 records
that the CLI's current mechanism is `api_key` and that its browser login is a
loopback PKCE flow, not a device grant; this device grant is independent of the
CLI's state.

## Run

```sh
node main.mjs serve
node main.mjs serve --port 9000 --token "$(openssl rand -hex 24)"
```

The startup banner names the bind address, the upstream, the shape, the
thinking mode, and the credential kind. In `vibe` shape it repeats the
vendor-risk note; it warns when `--shape minimal` is in use and when no client
token is set.

## Point a client at it

Use base URL `http://127.0.0.1:8790/v1`. The proxy also accepts the same
routes without the `/v1` prefix, and collapses a doubled `/v1/v1`, because
clients disagree about which side owns the prefix.

The client key may be any placeholder unless `--token` is set. With a token,
send it as `Authorization: Bearer <client token>`, `x-api-key: <client token>`,
or `api-key: <client token>`. The proxy never forwards a client header.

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

One string prompt per request. `echo`, `suffix`, `logprobs`, and `n` other
than 1 are rejected; the proxy does not silently change those semantics.

### OpenAI Responses

```sh
curl -s http://127.0.0.1:8790/v1/responses \
  -H 'content-type: application/json' \
  -d '{"model":"mistral-large-4-0","input":"reply ok"}'
```

The proxy supports function tools, streamed text, streamed function arguments,
usage, and `reasoning.effort`. It keeps no response state: send the full input
on every turn. `previous_response_id`, `conversation`, `background`,
`item_reference`, file inputs, built-in tools, and structured `text.format`
are rejected with a clear error rather than silently losing context.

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

Add a provider to `~/.omp/agent/models.yml`. Discovery fills the six seat
models, so the ids stay authoritative:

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

### OMP built-in Mistral provider through the proxy

OMP's built-in `mistral` provider can be pointed at the proxy by overriding
only its endpoint. Its model catalogue stays the public Mistral one:

```yaml
providers:
  mistral:
    baseUrl: http://127.0.0.1:8790/v1
    apiKey: MISTRAL_VIBE_PROXY_TOKEN
    authHeader: true
```

Only the model names that map to a seat model work. The mapped selectors are
`mistral/mistral-large-latest`, `mistral/mistral-large-4`, and
`mistral/mistral-large-4-0`; other built-in models answer `404` with the six
available ids. The custom provider above is the better choice when the full
catalogue is not needed.

A container cannot reach the host loopback: bind a bridge address and require a
token rather than exposing an unauthenticated port.

## Endpoints

| Route | Methods | Notes |
|---|---|---|
| `/v1/chat/completions` | `POST` | OpenAI Chat Completions; stream and non-stream; tools |
| `/v1/completions` | `POST` | Legacy OpenAI completions; one string prompt; stream and non-stream |
| `/v1/responses` | `POST` | OpenAI Responses; stream and non-stream; function tools |
| `/v1/messages` | `POST` | Anthropic Messages; stream and non-stream; client tools |
| `/v1/messages/count_tokens` | `POST` | Conservative input-token estimate, not exact |
| `/v1/models` | `GET`, `HEAD` | The six seat models |
| `/v1/models/<id>` | `GET`, `HEAD` | One model, case-insensitive id and aliases |
| `/healthz` | `GET`, `HEAD` | Liveness only; no credential detail; no auth |
| `/v1/proxy/status` | `GET`, `HEAD` | Modes, credential kind, token lifetime, tenant prefix |
| `/v1/proxy/quota` | `GET`, `HEAD` | Seat and API meters, filtered |

`OPTIONS` answers `204`, with CORS headers when the `Origin` is allowed; an
unlisted `Origin` is refused with `403` before that. An unknown route answers
`404`; a known route with the wrong method answers `405` and an `Allow` header.

Every model route above also answers without the `/v1` prefix. Nothing else
exists: no embeddings, OCR, audio, files, batches, server-side Responses state,
or accounts pool. Discovery exists only through the six-model `/v1/models`
list.

`GET /v1/models` returns ids, context windows, output caps, vision flags,
`reasoning_effort` ladders, and list prices (USD per million tokens). A
provider prefix is stripped before lookup, and these public aliases resolve:
`mistral-large`, `mistral-large-4`, `mistral-large-latest`,
`mistral-medium`, `mistral-medium-3.5`, `glm-5.3`, `glm-5.3-flash`, and
`deepseek-v4.1-flash`. The response always names the canonical seat id.

| Model | Context | Max out | Vision | `reasoning_effort` | in / cached / out |
|---|---|---|---|---|---|
| `mistral-large-4-0` | 1M | 32k | yes | low, medium, high | 0.70 / 0.07 / 2.10 |
| `mistral-medium-latest` | 256k | 32k | yes | none, high | 1.50 / 0.15 / 7.50 |
| `zai-glm-5-3` | 1M | 128k | no | low, high, max | 1.40 / 0.14 / 4.40 |
| `zai-glm-5-3-flash` | 1M | 128k | yes | low, high, max | 0.15 / 0.03 / 0.50 |
| `zai-glm-5-3-flash-vibe-free` | 256k | 32k | yes | low, high, max | 0 / 0 / 0 |
| `deepseek-v4-1-flash-1017` | 1M | 128k | yes | none, low, high, max | 0.30 / 0.007 / 1.20 |

The 32k cap is defensive: those ids publish no output cap (M-4). A client
`max_tokens` or `max_completion_tokens` wins over the table.

## Thinking text

Mistral streams reasoning as typed content parts, and the stream changes shape
as it goes: typed thinking parts, then a list that closes the reasoning and
starts the text, then a plain string for the answer (P-23). The proxy accepts
both a list and a string.

| `--thinking` | Behaviour |
|---|---|
| `reasoning_content` (default) | Chat: `delta.reasoning_content`; Responses: a reasoning item and `reasoning_summary_text.delta`; Anthropic: a `thinking` block |
| `content` | thinking is folded into the answer for every dialect, for strict clients |
| `off` | thinking is dropped for every dialect |

Legacy text completions have no reasoning field; the default drops reasoning
there. Use `--thinking content` if a legacy client should see it folded into the
text.

`finish_reason: model_length` becomes `length`. Usage is preserved when the
Chat client asks with `stream_options.include_usage`, is always included in a
non-stream response when the upstream sends it, and is never invented. Chat
streams end with one `[DONE]`; a Chat failure sends one error frame and then
`[DONE]`. Responses ends with `response.completed` or `response.failed`;
Anthropic ends with `message_stop` or an `error` event.

## Commands

| Command | Effect |
|---|---|
| `serve` (default) | Start the proxy |
| `login` | Run the OIDC device grant and store the credential |
| `logout` | Remove the stored credential and tenant cache |
| `status` | Credential state, token lifetime, seat meters |
| `doctor` | `GET /models` and `GET /billing/budget` with the credential |
| `models` | Print the six model ids and their ladders |

## Flags

| Flag | Default | Meaning |
|---|---|---|
| `--host <host>` | `127.0.0.1` | Bind address; keep it on loopback |
| `--port <port>` | `8790` | Bind port; `0` picks a free port |
| `--token <token>` | unset | Require this client token; mandatory off loopback |
| `--allow-anonymous` | off | Accept a non-loopback bind without a token |
| `--allow-origin <origin>` | none | Allow this browser origin; repeatable, no wildcard |
| `--public-host <host:port>` | none | Extra accepted `Host`; repeatable |
| `--api-key <key>` | unset | Static Vibe key instead of OIDC |
| `--api-key-file <path>` | unset | Read the static key from a file |
| `--data-dir <dir>` | per OS | Credential and tenant directory |
| `--upstream <url>` | `https://api.mistral.ai/v1` | API base |
| `--vibe-version <version>` | `3.2.0` | Version claimed upstream |
| `--shape vibe\|minimal` | `vibe` | Send the Vibe client shape or not |
| `--thinking reasoning_content\|content\|off` | `reasoning_content` | Where thinking text goes |
| `--privacy full\|strict` | `full` | `strict` drops the machine fingerprint only |
| `--idle-timeout-ms <ms>` | `120000` | Abort a silent upstream stream; `0` disables |
| `--timeout-ms <ms>` | `120000` | Upstream connect and headers; `0` disables |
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
implicit `.env` loading.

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
| `MISTRAL_VIBE_VERSION`, `MISTRAL_VIBE_PRIVACY` | Version and privacy mode, shared with the extension |
| `MISTRAL_VIBE_PROXY_THINKING`, `MISTRAL_VIBE_PROXY_SHAPE` | Thinking mode and shape |
| `MISTRAL_VIBE_PROXY_IDLE_TIMEOUT_MS`, `MISTRAL_VIBE_PROXY_TIMEOUT_MS`, `MISTRAL_VIBE_PROXY_MAX_BODY_BYTES` | Limits |
| `MISTRAL_VIBE_PROXY_LOG_LEVEL`, `MISTRAL_VIBE_PROXY_LOG_FORMAT` | Logging |
| `VIBE_CLI_OIDC_ISSUER`, `VIBE_CLI_OIDC_CLIENT_ID`, `VIBE_CLI_OIDC_AUDIENCE`, `VIBE_CLI_OIDC_SCOPE` | OIDC overrides |
| `VIBE_CLI_OIDC_WORKSPACE_ID`, `VIBE_CLI_OIDC_ORGANIZATION_ID` | Billed workspace |

`MISTRAL_API_KEY` is not read. See [security](../docs/proxy/security.md) for
the credential and exposure model, and [design](../docs/proxy/design.md) for
the module map.

## Limits

- The body is rebuilt from an allowlist. `store`, `thinking`, `metadata` and
  `prompt_cache_key` are dropped or replaced; `n` other than `1`,
  `response_format`, and `logprobs` are rejected with a clear error.
- Responses state is not stored. `previous_response_id`, `conversation`,
  `background`, `item_reference`, file inputs, built-in tools, and structured
  `text.format` are rejected.
- Anthropic server tools and documents are rejected; `stop_sequences`,
  `top_p`, and Anthropic `metadata` are dropped. Images inside a tool result
  are flattened to their text.
- The adapters preserve thinking, tools, usage, and terminal events, but they
  do not reproduce every field of the public APIs.
- `count_tokens` is a character-based estimate with a conservative divisor. It
  is not an exact Mistral tokenizer and has no billing effect.
- Message objects keep `role`, `content`, `tool_calls`, and `tool_call_id`.
  Replayed `reasoning_content` is dropped, because the API rejects it with
  `422` (P-22).
- Image content is forwarded unchanged but is not verified against the
  upstream schema.
- A stream silent longer than `--idle-timeout-ms` is aborted, reported as an
  error frame, and closed.
- Node's `fetch` does not read `HTTPS_PROXY`; a client behind an inspecting
  proxy must point `--upstream` at a local relay.
- `--shape minimal` is a debugging mode: it sends no Vibe client shape, so
  turns may bill the API allowance.
- A non-loopback bind without `--public-host` accepts any `Host` header; the
  guard is strict only where the external name is known.

## Test

```sh
cd proxy
node --test test/
```

The suite runs offline. Six files cover configuration, shaping, translation,
credentials and storage, the two dialect adapters, and the HTTP surface. The
end-to-end cases start a local mock upstream and drive the real server over
HTTP. The Responses and Anthropic paths were also exercised with the official
`openai` and `@anthropic-ai/sdk` clients during development.

## Licence

MIT, like the rest of the repository.
