# Porting the Vibe provider to another harness

This guide describes how to reach a user's own Mistral Vibe seat from a coding
harness that can register an OpenAI-compatible provider, so that a turn is
billed to the Vibe plan and not to the account's API allowance. The technique is
a property of the request and of the credential, not of a particular editor.
Nothing below depends on the reference host except where it is named as such.

This repository carries two reference implementations: the OMP extension,
captured against Mistral Vibe CLI 3.2.1 and tested with OMP 19.4.4, and an
optional standalone proxy for hosts that cannot register a provider. Several
public implementations of the same pattern exist; this repository's contribution
is the OMP integration and its documented evidence, not the idea of proxying a
Vibe seat. This guide documents the contract those implementations share.

The evidence ledger records how each load-bearing statement was established and
how confident it is: [evidence.md](evidence.md). Read it before relying on a
field. This guide states the recipe and the checklists; it does not restate the
evidence.

## Goal and non-goals

### Goal

- Consume the user's own Vibe seat. The default bearer is the account's OIDC id
  token and the request is shaped like the Vibe CLI, which is what keeps the
  turn on the seat.
- Keep the API allowance flat. The same token with the tenant headers but
  without the client shape bills the API allowance instead, so the shape is a
  hard requirement rather than a fidelity nicety.
- Run inside the host where possible. An extension is one process, with no
  child process, no bundled runtime, and no local HTTP server. The optional
  proxy is the fallback for hosts that cannot load an extension, and it is a
  separate local process.
- Keep credentials in a store, never in a repository. A provider should defer to
  the host's credential store and never write a token to a project tree; a
  standalone process keeps a per-user credential file with mode `0600` and
  prints none.

### Non-goals

- Not an API-key provider. The default bearer is the id token, not an API key:
  without the tenant headers it is rejected as an invalid key, and it lives
  about fifteen minutes. A static Vibe API key is an alternative credential, not
  a replacement for the shape.
- Not a wrapper around the Vibe CLI. The device grant uses the same public OIDC
  client, so the CLI does not have to be installed.
- Not a general Mistral client. Membership is the seat's live roster, with the
  seat's context windows, not the whole public model list.
- Not a guarantee against vendor change. Seat billing is a measured property of
  the request shape at capture time. Mistral's notice makes third-party harness
  use a vendor-policy risk rather than a technical guarantee, so the meters must
  be re-read after any notice or price change.

## What a harness must provide

The rows are ordered by how early a missing capability stops the port. A harness
that satisfies the first four can serve seat-billed turns; the rest decide how
closely it matches the CLI. A harness that satisfies none of them can still
reach the seat through the standalone proxy, in which case the matrix describes
the proxy's job rather than the host's.

| Capability | What the seat needs | If the host lacks it |
|---|---|---|
| Custom base URL per provider | All traffic sits under `{base}`: `/chat/completions`, `/models`, `/billing/budget`. | The seat is unreachable. No workaround; an API-key provider cannot be repointed. |
| Request headers on every request | `user-agent`, `x-affinity`, and, for OIDC, the two `x-external-*` tenant ids ride on every request. | The id token alone returns `401 Invalid API Key`, or bills the API allowance without the shape. |
| Bearer injection from a credential store | The bearer is the OIDC id token, refreshed before its roughly fifteen-minute expiry, or a long-lived Vibe API key. | Tokens must be pasted by hand and die mid-session; rotation cannot happen unless the host stores a refresh token or a key. |
| Request-body hook (inspect and rewrite each payload) | Per-call `metadata`, `reasoning_effort`, `temperature`, `prompt_cache_key`, and removal of host-added fields. | The body is static for the process: `message_id` and `call_type` freeze, and a host-added `store` or `thinking` is rejected with `422`. |
| OAuth device grant with refresh | Sign-in without a redirect URI, and rotation before expiry. | Sign-in becomes manual and the refresh token is never traded; a lost rotation is unrecoverable. |
| Session id access | `metadata.session_id`, `prompt_cache_key`, and the transcript's user-message count. | Falls back to one process id: the session no longer survives resume in the metadata and the cache hint stops tracking the session. |
| Model catalogue with prices | Non-zero `cost` rates are what display a per-million figure; a zero-rate extension card shows unknown pricing, never `free`. | A zero-rate card is ambiguous: the host cannot distinguish free from unknown, and paid rows without prices show no figure |
| Dynamic catalogue membership | A discovery callback with the resolved key, optionally a cancellable signal and a cache hint the extension scopes by profile, endpoint, credential, and workspace. | Without discovery a host shows a stale fixed list; without an identity-scoped local cache one account's roster can leak into another. A host that cannot show a per-row price state or unknown cap renders a zero-rate row as unknown. |
| Streaming (SSE) | The API answers as an event stream with typed content parts. | A buffered host still completes turns but shows nothing until the end; a host that flattens parts to a string loses or mangles reasoning. |
| Header resolution per request | Lets `x-affinity` equal the session id and the tenant headers follow a later login. | Without request context the function can still track tenant changes, but affinity stays per process: send `prompt_cache_key` instead. |

The affinity row is the general lesson. A host that resolves its header values
on every request can reflect a login or a tenant change without a restart. What
such a function usually does not receive is request context, so it cannot see the
session; `x-affinity` stays one UUID per process and the session id travels in
`prompt_cache_key`. A host whose header function does receive the request can put
the session id in the header instead; the standalone proxy in this repository
takes that route, because it sees the whole request.

A host that resolves a static header object once keeps whatever tenant it saw at
registration, so a login after startup needs a restart. No behavior change was
measured from substituting `prompt_cache_key` for a per-session affinity; it is a
cache-efficiency measure.

## Step 1: Decide where the request is billed

Settle this before writing provider code, because it determines what the request
may and may not contain. Details and the measurement method are in
[billing.md](billing.md).

A chat request is admitted in three layers, and each layer changes the outcome:

| Request carries | Result |
|---|---|
| id token only | `401 Invalid API Key` |
| id token + `x-external-organization-id` + `x-external-workspace-id` | `200`, billed to the **API allowance** |
| id token + tenant headers + Vibe client shape | `200`, billed to the **Vibe seat** |

The client shape is the `user-agent`
(`mistral-client-python/Mistral-Vibe/<version>`), a stable `x-affinity`, and a
body `metadata` block with `client_name: "vibe_client"` and
`call_source: "vibe_code"`. A non-empty `metadata.call_source` is the measured
switch: with it, a turn is attributed to the Vibe seat; without it, the same
credential bills the API allowance. The same token and tenant headers produced
different buckets with and without the shape, so the decision is the request
shape and not the editor, the process, or a header the host adds.

A Vibe API key is a second valid bearer. It reaches `/v1/models` and
`/v1/billing/budget` without tenant headers, but a chat request with the key
alone is an API client: it drew `402 billing_api_budget_exhausted` once the API
allowance was spent. The same key plus the Vibe shape returned `200` and moved
only `vibe_budget`. The shape, not the credential type, is the switch.

Mistral's 24 November 2026 notice said third-party harness usage would count
toward the API allowance from 1 December 2026. The measured shape still reached
the seat at capture time, which is a vendor-policy risk rather than a technical
guarantee. A control on 4 December 2026, on an account whose API allowance was
already at 100%, returned `402` without `metadata.call_source` and `200` with
`call_source: "vibe_code"`; the seat meter moved and the API meter stayed at
100%. That is one account on one day, not a promise about the next billing
cycle.

The metadata block is not telemetry. The CLI defaults `enable_telemetry` to
true, switches OpenTelemetry off by default, and treats both as local CLI
features separate from the request block; the provider sends no telemetry. A
port must not read the block as analytics or delete it to turn telemetry off:
those fields are the billing shape, and removing them moves the turn to the API
allowance.

## Step 2: Sign in and hold the credential

Three credentials work. The documented browser flow is the console PKCE sign-in
that mints a Vibe API key; prefer it. A static Vibe key is the manual form and
works when the user already has one. The OIDC device grant is an experimental
fallback for hosts where the browser cannot run.

| Credential | Bearer | Tenant headers | Lifetime |
|---|---|---|---|
| Browser-minted Vibe key | the key | none | long-lived, no refresh |
| Static Vibe key | the key | none | long-lived, no refresh |
| OIDC device grant (experimental) | the account's id token | both `x-external-*` headers | about 15 minutes, refreshed |

The browser flow is `POST <console>/api/vibe/sign-in` with an
S256 PKCE challenge, then a poll of the returned `poll_url`, then an exchange
with the verifier for `api_key`. Validate both returned URLs against the console
origin; the poll URL must also sit under `/api`. The origin defaults to `https://console.mistral.ai`; a
self-hosted console uses its origin with the same `/api` suffix. Vibe asks this
as a sign-in-target screen inside the browser row (Mistral AI or a custom
domain); the extension asks the same question in one prompt, and the proxy
takes the origin from `--console` or `MISTRAL_VIBE_CONSOLE` because it has no
interactive step. The OIDC settings
below are public-client values, not secrets, and apply only to the fallback;
expose them as overrides.

| Setting | Value |
|---|---|
| Issuer | `https://auth.mistral.ai` |
| Client id | `829da7e7-628f-4795-829a-8cca609c76d4` |
| Audience | `https://api.mistral.ai` |
| Scope | `openid offline_access email profile` |

The CLI's own browser sign-in is the model to copy: it mints the API key through
the console. The device grant is different, uses the same public client, and is
independent of the CLI's state. A port should label it experimental rather than
present it as the normal path.

| Phase | Call | Handling |
|---|---|---|
| Discovery | `GET {issuer}/.well-known/openid-configuration` | Read `device_authorization_endpoint` and `token_endpoint`; fail loudly when either is absent. |
| Authorization | `POST <device endpoint>`, form `client_id`, `scope`, `audience` | Returns `device_code`, `user_code`, `verification_uri`, `verification_uri_complete`, `expires_in`, `interval`. |
| Polling | `POST <token endpoint>`, form `grant_type=urn:ietf:params:oauth:grant-type:device_code`, `device_code`, `client_id` | `authorization_pending` keeps polling at the interval; `slow_down` adds five seconds; any other `error` fails with its description. Stop at the deadline. |
| Storage | host credential store | Access value is the **id token**; refresh value is the refresh token; expiry is derived from the `exp` claim. |
| Tenant | `GET {base}/users/me/workspaces?limit=100&offset=0` with the id token | Cache the chosen `organization_id` and workspace `id`, never the token. Let the user pin a workspace. |
| Refresh | `POST <token endpoint>`, form `grant_type=refresh_token`, `client_id`, `refresh_token` | Adopt a rotated `refresh_token` when present, otherwise keep the old one; recompute expiry from the new id token. |

Four details decide whether the port works in practice:

- **The id token is the bearer only on the device-grant fallback.** Browser and
  manual sign-in use the minted API key; the API needs no tenant headers then.
- **Expiry units.** Token claims and `expires_in` are seconds; hosts that compare
  against a millisecond clock need the conversion done once, at the boundary.
- **Rotation.** Mistral rotates the refresh token on every successful refresh.
  If the response is lost after rotation, the old token is invalid and the new
  one was never delivered; no client-side recovery exists.
- **Failure visibility.** Do not automatically replay a rotating refresh POST
  after an ambiguous failure; the server may already have spent the token.

### Tenant ordering

The refresh token is single-use. Protect it with one of two orderings:

- Resolve tenant and other asynchronous validation before the rotating token
  POST. A discovery failure then leaves the refresh token unspent.
- Persist the rotated pair before the tenant lookup. A discovery failure after
  the exchange is recoverable because the new token is already stored.

Do not spend the refresh token before a durable copy of the replacement exists.
Both orderings satisfy that rule; an implementation that does neither loses the
credential on a single failed request. The two reference implementations in this
repository take one ordering each; the [OMP comparison](#omp-comparison) names
which.

Name the provider once and keep the name. Hyphens are legal in a provider id,
and a host that keys stored credentials by the exact id will leave an old
credential unread after a rename; the cost is one fresh sign-in, with no
supported migration path. This repository uses `mistral-vibe` for both
the model provider and its one login entry.

## Step 3: Reproduce the request shape

One `POST {base}/chat/completions` per model call with `accept:
text/event-stream` and a JSON body. Headers are part of the billing decision, so
build them from three sources and keep them separate in code: provider
constants, the tenant cache, and the host credential store.

| Header | Value | Source |
|---|---|---|
| `authorization` | `Bearer <id token>` or `Bearer <Vibe key>` | host credential store |
| `user-agent` | `mistral-client-python/Mistral-Vibe/<vibe version>` | provider constant |
| `x-affinity` | one UUID per process, or per conversation when the header function receives request context | provider |
| `x-external-organization-id` | the account organization | tenant cache |
| `x-external-workspace-id` | the billed workspace | tenant cache |
| `content-type` | `application/json` | provider |
| `x-session-id` | host addition; Mistral ignores it | host |

The CLI body carries `model`, `messages`, `temperature: 1`, `stream`,
`metadata`, `tools`, `parallel_tool_calls`, and `reasoning_effort`. It sends no
`max_tokens`, no `stream_options`, and no `store`. Host additions that the API
accepts are `max_tokens` and `stream_options.include_usage`; `store` and
`thinking` are rejected outright. A host that adds fields unconditionally
therefore needs a switch to suppress them, and a host that cannot suppress them
cannot serve this API reliably.

Replay adds a third rejected field. `reasoning_content` is not part of
Mistral's assistant message schema, which carries `content`, `prefix`, `role`,
and `tool_calls`; a host that replays its own OpenAI reasoning field gets
`422 extra_forbidden` once a transcript is replayed. The API expects reasoning
to be replayed as a `ThinkChunk` inside `content` with its `signature`, so the
shaper deletes `reasoning_content` from every message before it leaves.

The redacted body below is the captured shape with values replaced. Comments
mark elided arrays; the field names and nesting are the contract, only values
are elided.

```jsonc
{
  "model": "mistral-large-4-0",
  "messages": [ /* host transcript, unchanged */ ],
  "tools": [ /* host tools, unchanged */ ],
  "temperature": 1,
  "stream": true,
  "parallel_tool_calls": true,
  "reasoning_effort": "high",
  "prompt_cache_key": "<session id>",
  "metadata": {
    "agent_entrypoint": "cli",
    "agent_version": "3.2.1",
    "client_name": "vibe_client",
    "client_version": "3.2.1",
    "os": "windows",
    "arch": "amd64",
    "os_version": "<platform release>",
    "version": "3.2.1",
    "terminal_emulator": "windows_terminal",
    "session_id": "<session id>",
    "call_type": "main_call",
    "call_source": "vibe_code",
    "host_kind": "local",
    "message_id": "user-turn-<32 hex>-<n>"
  }
}
```

`prompt_cache_key` is a host-side addition, not a CLI field; Step 7 explains
when to send it. The metadata fields are derived as follows:

| Field | Value |
|---|---|
| `agent_entrypoint` | `cli` |
| `agent_version`, `client_version`, `version` | the CLI version the port claims; overridable |
| `client_name` | `vibe_client` |
| `call_source` | `vibe_code` |
| `os`, `arch`, `os_version` | platform, Go spelling for arch (`amd64`), platform release |
| `terminal_emulator` | detected from the environment, else `unknown` |
| `session_id` | the host session id; survives resume |
| `call_type` | `main_call` when the last transcript message is a user message, otherwise `secondary_call` |
| `host_kind` | `local` |
| `message_id` | `user-turn-` + 32 hex + the transcript's user-message count |

**Any field removed from this block is a change to the request shape, and a
shape change can move billing.** Seat billing was measured with the whole shape;
dropping the tenant headers produces `401`, and dropping the client fields
produced API-allowance billing and `402 billing_api_budget_exhausted` once that
allowance was spent. The per-call fields are CLI parity; their individual effect
on the billing decision has not been isolated. Treat every removal as
unverified, and re-check the meters as described in Step 8.

`message_id`, `call_type`, `reasoning_effort`, and `temperature` vary per call,
and session identity is re-stamped from request context. A static body cannot
express them. Derive turn fields from the outgoing transcript at the final
payload seam; the OMP extension uses provider-scoped `stream`/`onPayload`,
not a global session hook, and leaves cache-key/retention policy native-owned:

- `message_id` is `user-turn-` + 32 hex + the count of `user` messages, with the
  count floored at one. Hash `<session id>:<count>` with SHA-256 and keep the
  first 32 hex characters, so the same session and the same count always
  reproduce the id, and a tool round trip keeps the one the user turn opened.
- `call_type` is `main_call` when the last message is a `user` message, and
  `secondary_call` for anything else: an assistant message, a tool result, or a
  summary.

This reproduces the CLI's sequence without a turn event: the first model call of
a user turn ends in a user message, and every follow-up in the same turn ends in
something else. Do not use a host's turn-start event as the boundary. On a host
whose turn-start event fires for every model call, a two-call tool round trip
opens two turns and produces two different `message_id` values, both
`main_call`. Compaction has no separate marker and is classified by the same rule
as any other secondary call.

## Step 4: Map reasoning levels and clamp

The wire field is `reasoning_effort`. A `thinking` field is never valid on this
API and is rejected with `422 extra_forbidden`, even though some hosts send one
for other providers.

Accepted values are per model:

| Model id | Accepted levels | Default when omitted |
|---|---|---|
| `mistral-large-4-0` | `low`, `medium`, `high` | `high` |
| `mistral-medium-latest` | `none`, `high` | not documented |
| `zai-glm-5-3`, `zai-glm-5-3-flash` | `low`, `high`, `max` | not documented |
| `deepseek-v4-1-flash-1017` | `none`, `low`, `high`, `xhigh`, `max` accepted live | not documented |

A host picker is usually wider than any single model's ladder, so clamp in two
places: the active row's per-model ladder for the picker, and a per-call rewrite
as the guard. The order is:

1. Order the levels `none < minimal < low < medium < high < xhigh < max`.
2. Exact match wins.
3. Otherwise round down: take the highest accepted non-`none` level at or below
   the request; if none is at or below, take the lowest positive level.
4. A host-level `off` sends `none` where the model accepts it, and omits the
   field otherwise. `mistral-large-4-0` has no `none`, so omitting the field
   leaves its documented `high` default in force.
5. An unknown model id omits the field rather than guessing.

The reference maps `minimal` to `low` and `xhigh`/`max` to `high` for
`mistral-large-4-0`, maps `medium` to `low` on GLM and DeepSeek, and maps a `low`
pick on `mistral-medium-latest` to `high`.
The clamping is covered by unit tests; [models.md](models.md) carries the level
semantics.

## Step 5: Parse typed thinking parts

Reasoning arrives as structured content, not as a separate field.
`delta.content` is a list of typed parts:

```json
{"delta":{"content":[{"type":"thinking",
  "thinking":[{"type":"text","text":"The user wants"}],"closed":true}]}}
{"delta":{"content":[{"type":"text","text":"the answer"}]}}
```

A thinking part is
`{"type":"thinking","thinking":[{"type":"text","text":...}],"closed":true}`;
answer text is `{"type":"text","text":...}`. Thinking streams in three phases:
typed thinking parts, then a mixed list that closes the reasoning and starts the
answer text, then a plain string for the answer. A client must accept both a
list and a string in `delta.content`; GLM keeps returning a list until the text
phase. A parser that assumes one shape for the whole stream truncates the answer
or drops the reasoning. A host that concatenates `content` as strings either
drops the reasoning or shows it as answer text.

A port must either find the host's equivalent of typed-part parsing or parse the
parts itself in whatever response hook the host exposes. Verification is
behavioral: printed thoughts or a reasoning block in the transcript, not a
status code. See [protocol.md](protocol.md) for the stream shape.

## Step 6: Price every model

Hosts derive the spend meter from the model's `cost` block: input, cached input,
and output rates per million tokens. A model whose rates are all zero renders as
**free**, and a host may copy no pricing status for extension models at all,
reading only the rates. Give every paid id its list price:

| Model id | Input | Cached input | Output |
|---|---|---|---|
| `mistral-large-4-0` | 0.70 | 0.07 | 2.10 |
| `mistral-medium-latest` | 1.50 | 0.15 | 7.50 |
| `zai-glm-5-3` | 1.40 | 0.14 | 4.40 |
| `zai-glm-5-3-flash` | 0.15 | 0.03 | 0.50 |
| `zai-glm-5-3-flash-vibe-free` | 0 | 0 | 0 |
| `deepseek-v4-1-flash-1017` | 0.30 | 0.007 | 1.20 |

USD per million tokens, at capture time. The seat bills as a subscription; these
are the API rates the same tokens would cost, which is what makes the host's
meter meaningful. Cached input bills at the cached rate, about 10 percent of
input for most models, 20 percent for GLM Flash, and about 2 percent for
DeepSeek; there is no separate cache-write rate, so a `cacheWrite` of zero is
correct.

Set the output cap from the model card, not from the host default: GLM and
DeepSeek publish 128000; Large 4, Medium 3.5, and the free-tier id publish none
and keep a local 32000 budget, sending no `max_tokens` unless the vendor publishes a cap. The filtered
cached catalogue records 1,048,576 context for Large 4, GLM 5.3, paid GLM Flash,
and DeepSeek; 262,144 for Medium 3.5 and free GLM Flash. Cached metadata may be
stale and does not prove live enforcement. The four large rows explicitly set
400,000 compaction thresholds; the small rows use the generic bounded default,
yielding 202,144, not 256,000. Generic default 256,000 is not a universal 400,000.
[models.md](models.md) carries the sources and the update procedure.

## Step 7: Bind session identity and the prefix cache

The CLI uses one identity for three purposes: `metadata.session_id`, the
`x-affinity` header, and its persisted session id are the same value and survive
resume. A port has to decide which of the three it can still provide.

- **Host resolves headers per request with request context.** Set `x-affinity`
  to the session id and send `prompt_cache_key` as well; both then describe the
  same session, so the cache hint stays stable across processes.
- **Host resolves headers per request without context.** Tenant headers follow a
  login, but affinity cannot: keep `x-affinity` stable per process and send
  `prompt_cache_key: <session id>` on every call. This is the common case for a
  provider whose header function receives no request context.
- **Host resolves headers once.** The tenant headers are frozen at registration,
  so a login after startup needs a restart, and affinity is per process.
- **Host has no session id.** Use one process-scoped UUID for both fields. The
  request stays valid but the metadata stops tracking sessions, and cache reuse
  across a resumed session is lost.

`prompt_cache_key` is a documented hint, not a guarantee, and the CLI does not
send it. The API caches a shared prefix automatically; cached input still bills
at the cached rate, so a cache hit reduces cost but never makes a call free.
Session and turn semantics are in [protocol.md](protocol.md).

## Step 8: Verify with the budget endpoint

The budget endpoint answers with the same credential as a chat request: the id
token plus both tenant headers. A static Vibe key reaches it without the tenant
headers. It returns two meters:

```bash
curl -s https://api.mistral.ai/v1/billing/budget \
  -H "Authorization: Bearer <id token>" \
  -H "x-external-organization-id: <org id>" \
  -H "x-external-workspace-id: <workspace id>"
```

| Field | Meaning | Expected after one seat-billed turn |
|---|---|---|
| `vibe_budget.usage_percentage` | seat consumption, percent | increases |
| `vibe_budget.initial_budget`, `currency`, `reset_at` | seat size and reset date | unchanged |
| `vibe_budget.payg_enabled` | whether pay-as-you-go backs the seat | unchanged |
| `api_budget.usage_percentage` | API allowance consumption, percent | **flat** |
| `api_budget.initial_budget` | API allowance size | unchanged |

Procedure for one verification turn:

1. Read the budget and record both percentages.
2. Run exactly one turn through the port, with tools enabled so a tool round
   trip is exercised as well as the main call.
3. Read the budget again. A seat movement with a flat API meter is the pass
   condition; a moving API meter means the shape is incomplete.
4. If the seat meter did not move at all, confirm the request actually reached
   the API: a request rejected with `422` on `store` or `thinking` does not run.

Both allowances are described as resetting on the first of the month. The seat
response carries `reset_at`; the API meter carries only its percentage and its
budget, so its monthly reset is documented rather than observed. A run near a
reset can show a percentage drop: compare amounts as well as percentages, and
repeat the check after the reset. Cache the meters at sign-in, on every token
refresh, and on demand, and never store a token beside them.

## Failure handling

| Symptom | Cause | Handling |
|---|---|---|
| `401 Invalid API Key` | id token without the tenant headers | cache the tenant at login and send both headers on every request |
| `402 billing_api_budget_exhausted` | request lost the client shape and billed the API allowance | restore the `user-agent`, affinity, and metadata block; re-verify with Step 8 |
| `422 extra_forbidden` at `["body","store"]` | host added `store` | suppress host-added fields with a compat switch |
| `422 extra_forbidden` at `["body","thinking"]` | a `thinking` field was sent instead of `reasoning_effort` | delete the field in the request hook |
| `422 extra_forbidden` at `messages[].reasoning_content` | host replayed an OpenAI reasoning field | strip it; replay reasoning as a `ThinkChunk` in `content` with its `signature` |
| Thinking text missing | typed parts not parsed | enable the host's typed-part parsing or parse in the response hook |
| Credential refused after an outage | the host blocked the credential because refresh threw | wait for the block to expire, or sign in again |
| The same refusal indefinitely | refresh token lost after a rotation whose response never arrived | one fresh sign-in; there is no client-side recovery |
| Stalled turn | upstream silence past the host's idle timeout | capture timing, lower the idle timeout to force a retry, or disable it for long streams |

Token endpoint retries belong in the provider, because a host that treats any
refresh throw as a credential failure stops serving turns. Retry only what is
retryable — 5xx, `429`, and network errors — with a short delay between
attempts, and never retry a 4xx: an `invalid_grant` must fail immediately with a
message that names the remedy. The reference makes three attempts in total and
leaves chat retries to the host. Stream behavior and outage reproduction are in
[diagnostics.md](diagnostics.md).

## Test checklist

### Unit tests

| Assertion |
|---|
| Metadata carries `client_name: "vibe_client"`, `call_source: "vibe_code"`, `agent_entrypoint: "cli"` |
| `session_id` is a UUID and `message_id` matches `user-turn-<32 hex>-<n>` |
| The request hook overwrites the seed `message_id`; the same session and user count reproduce the same id |
| Arch and platform use the CLI's spelling (`x64` to `amd64`, `win32` to `windows`) |
| Terminal detection follows environment variables, not the platform |
| The base URL can be overridden for a capture proxy |
| Shaping deletes `thinking`, sets `temperature: 1`, and sets `prompt_cache_key` to the session id |
| A replayed assistant message carries no `reasoning_content` |
| `delta.content` is parsed whether it is a list of parts or a string |
| The header function re-reads the tenant cache, so a login lands without a restart |
| Clamping covers each ladder: exact match, nearest, tie up, `off`, unknown model |
| Strict privacy mode, where offered, drops only the machine fields and keeps the billing block |
| A new user message changes `message_id`; a tool round trip keeps it and reports `secondary_call` |
| Compaction is classified by the same rule and carries no separate marker |
| Login stores the id token as the access value and caches the tenant |
| Refresh adopts a rotated id token and the rotated refresh token |
| A single `520` on the token endpoint is retried and the refresh succeeds; a 4xx fails at once and names the remedy |
| Only the free-tier id has zero rates; each paid id has list prices and the right output cap |

### One live turn

1. Sign in through the device grant, or store a Vibe API key, and confirm the
   credential exists with the expected lifetime.
2. Run one turn with a tool call, so the capture shows a `main_call` followed by
   a `secondary_call` under the same `message_id`.
3. Capture the request through the capture proxy described in
   [development.md](development.md), and confirm no `store`, no `thinking`,
   `temperature: 1`, and the metadata block of Step 3.
4. Confirm the answer streamed and that thinking rendered where the host
   supports it.
5. Confirm the session id in the metadata matches the host session and survives
   a resume.

A port that runs through the standalone proxy repeats the same turn against
`http://127.0.0.1:8790/v1` and confirms that the client received the answer text,
and reasoning in whichever field it expects, rather than a raw typed list.

### Meter check

Read the budget before and after the turn as in Step 8. Pass: `vibe_budget`
moved, `api_budget` flat.

## Portability checklist

- **Operating system.** No drive letters, backslashes, or `/tmp`-style paths in
  code. Build cache paths from the host's home directory and its path join. A
  `0600` mode is advisory where POSIX modes are not enforced; set it and do not
  rely on it.
- **Terminal.** Name the terminal from environment variables with an `unknown`
  fallback, never from the OS name.
- **Paths.** Every cache path is overridable by environment variable so tests and
  parallel installs do not collide. A provider typically needs two files: tenant
  ids and meter readings, both mode `0600`, neither holding a token.
- **Environment.** Document every variable, give each a default, and read it at
  the point of use so tests can set it after import. Never read a secret from the
  environment when the host has a credential store.
- **No hardcoding.** The claimed CLI version, the base URL, the OIDC settings, and
  the reviewed prices are all inputs. Prices live in one enriched table; model
  membership comes from the seat's catalogue.
- **No child process.** No shell, no spawning the CLI, no local callback server.
  The device grant removes the need for all three.
- **No duplicate credentials.** The provider never copies a token into its own
  cache, a log, or a crash report.
- **Redaction.** A capture or log records an authorization value as a length, a
  tenant id as `<redacted>`, and never a body by default.

## Anti-patterns

| Anti-pattern | Why it breaks | Instead |
|---|---|---|
| Logging tokens, or the whole `authorization` header | A token in a log is a leaked credential, and opt-in capture logs can carry conversation text | Log the header length or a hash; gate body logging behind an explicit flag |
| Sending `store` or `thinking` | Both are rejected with `422 extra_forbidden`, so the turn fails | Suppress host-added `store`; map reasoning to `reasoning_effort` (Step 4) |
| Treating the metadata block as telemetry | It is the billing shape, not analytics; removing it moves the turn to the API allowance | Keep every billing key; turn telemetry off where it actually lives, in the host or the CLI |
| Replaying a host's `reasoning_content` | Mistral has no such field and answers `422` on replay | Strip it; replay reasoning as a `ThinkChunk` with its signature |
| Hardcoding a session id, or never rotating it | The metadata stops tracking resumes; `message_id` never grows | Read the host session id and the outgoing transcript per call; count user messages and read the last role |
| Assuming a discovery hook alone supplies a usable catalogue | `fetchDynamicModels` supplies membership; a live row carries no price | Treat discovery as membership, keep reviewed price/output policy, and register an unknown id with zero rates and a documented defensive cap. A zero-rate card must not be described as free |
| Treating cached input as free | Cached input bills at the cached rate, not at zero | Price `cacheRead` and let the host meter it |
| Assuming a refresh always succeeds | A rotation whose response is lost invalidates the old token with no recovery | Retry only 5xx, 429, and network errors; fail 4xx fast, and tell the user to sign in again |
| Copying the metadata but not the user agent | The seat decision covers the whole client shape | Reproduce every field; remove none without a meter check |

## OMP comparison

The OMP extension and the standalone proxy solve the same problem with different
host surfaces. This section is the short comparison for a porter deciding which
shape to copy.

| Concern | OMP extension | Standalone proxy |
|---|---|---|
| Host surface | Provider-scoped native stream wrapper, native usage adapter, login, command, thin custom footer | Any client with an OpenAI or Anthropic base URL; no host API |
| Provider id | `mistral-vibe` for the model provider and the login entry | None; serves wire ids, strips a provider prefix |
| Credentials | Browser sign-in or a static key, stored as true API-key rows; experimental device grant as an OAuth row | Browser sign-in, static key from a flag/key file/env, or experimental device grant |
| Sign-in gate | All three methods stop at a typed risk acknowledgement before any network or browser action; a refusal stores nothing | No interactive gate; the startup banner repeats the vendor warning |
| Key validation | A key is rejected at login unless it exposes a Vibe budget | `serve` refuses a key without a Vibe budget before it binds |
| Dialects | OpenAI Chat Completions through OMP | Chat Completions, legacy completions, Responses, and Anthropic Messages |
| Affinity | Per-process `x-affinity`; native cache policy preserves session defaults, explicit keys, and retention none | Per-conversation affinity from session header, metadata, or transcript hash |
| Refresh ordering | Tenant and convenience quota before single-attempt rotating POST; no async validation after rotation | Persists rotated pair before tenant discovery |
| Catalogue | Live membership with reviewed prices, ladders, and output policy; an unreviewed id is included with zero rates and a 16k local budget, with no wire cap; stock OMP shows unknown pricing | Live roster from the same endpoint, with its own reviewed policy table and an identity-scoped cache |
| Process model | No child process, no local socket | One local Node process, loopback by default |

The OMP extension is the better fit when the host can load it: no second
process, no localhost hop, and OMP's own credential store. The proxy is the
fallback for every other client, and it is also the concrete answer to the
affinity row, because it sees the whole request. The extension was tested with
OMP 19.4.8 on stock hosts; unknown pricing and unknown caps are host display
limits the guide names rather than host features the plugin requires.

## What remains unmeasured

- The shape was measured as a unit. No per-field ablation was run, so no single
  element can be called optional on the strength of a measurement; a removal is
  a hypothesis until the meters say otherwise.
- DeepSeek's documented reasoning levels are not public. The four listed here
  were accepted by live calls.
- The vendor's attribution rule can change. The notice and the control described
  in Step 1 are a measured behaviour, not a guarantee.
- Whether a host exposes a header hook with request context is host-specific;
  the capability matrix is the checklist.

Record a new measurement in [evidence.md](evidence.md) rather than tightening
this guide by assertion.
