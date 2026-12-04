# Building a Vibe-plan provider for another harness

This guide describes how to reach a user's own Mistral Vibe seat from any
coding harness that can register an OpenAI-compatible provider, so that the
turn is billed to the Vibe plan and not to the account's API allowance. The
technique is a property of the request and of the credential, not of a
particular editor: nothing below depends on the reference host except where it
is named as such. This repository carries two reference implementations: the
OMP extension, captured against Mistral Vibe CLI 3.2.0 and OMP 19.4.1, and an
optional standalone proxy for hosts that cannot register a provider.

Every load-bearing claim is traced to the evidence ledger in
[../findings.md](../findings.md) or, in the proxy section, to that
implementation's source. Read the ledger first; this guide states the recipe
and does not restate the evidence.

## Goal and non-goals

### Goal

- Consume the user's own Vibe seat. The default bearer is the account's OIDC
  id token and the request is shaped like the Vibe CLI, which is what keeps the
  turn on the seat (B-1, B-5, B-6).
- Keep the API allowance flat. The same token with the tenant headers but
  without the client shape bills the API allowance instead (B-3), so the shape
  is a hard requirement rather than a fidelity nicety.
- Run inside the host where possible. The extension is one process, with no
  child process, no bundled Python, and no local HTTP server. The optional
  proxy is the fallback for hosts that cannot load an extension, and it is a
  separate local process.
- Keep credentials in a store, never in a repository. The extension defers to
  the host's credential store and never writes a token to disk; the proxy keeps
  a per-user credential file with mode `0600` and prints none.

### Non-goals

- Not an API-key provider. The default bearer is the id token, not an API key:
  without the tenant headers it is rejected as an invalid key (B-2), and it
  lives about fifteen minutes (B-9). The proxy also accepts a static Vibe key
  when one is supplied explicitly.
- Not a wrapper around the Vibe CLI. The device grant runs against the same
  public OIDC client, so the CLI does not have to be installed.
- Not a general Mistral client. The catalogue is the seat's six ids with the
  seat's context windows, not the whole public model list (M-1, M-5).
- Not a guarantee against vendor change. Seat billing is a measured property
  of the request shape at capture time (B-7). Mistral's notice makes
  third-party harness use a vendor-policy risk rather than a technical
  guarantee, so the meters must be re-read after any notice or price change
  (C-6, Q-2).

## Capabilities a host must provide

The rows below are ordered by how early a missing capability stops the port.
A harness that satisfies the first four can serve seat-billed turns; the rest
decide how closely it matches the CLI. A harness that satisfies none of them
can still reach the seat through the standalone proxy, in which case the matrix
describes the proxy's job rather than the host's (see
[Second reference implementation](#second-reference-implementation-the-standalone-proxy)).

| Capability | What the seat needs | If the host lacks it |
|---|---|---|
| Custom base URL per provider | All traffic sits under `{base}`: `/chat/completions`, `/models`, `/billing/budget` (P-1). | The seat is unreachable. No workaround; an API-key provider cannot be repointed. |
| Request headers on every request | `user-agent`, `x-affinity`, and the two `x-external-*` tenant ids ride on every request (B-2, B-5). | The id token alone returns `401 Invalid API Key` (B-2), or bills the API allowance without the shape (B-3). |
| Bearer injection from an OAuth credential store | The bearer is the OIDC id token, refreshed before its ~15-minute expiry, or a long-lived Vibe API key (B-1, B-9, B-16). | Tokens must be pasted by hand and die mid-session; rotation cannot happen unless the host stores a refresh token or a key. |
| Request-body hook (inspect and rewrite each payload) | Per-call `metadata`, `reasoning_effort`, `temperature`, `prompt_cache_key`, and removal of host-added fields (P-2, P-3, P-4). | The body is static for the process: `message_id` and `call_type` freeze (F-8), and a host-added `store` or `thinking` is rejected with `422` (F-4). |
| OAuth device grant with refresh | Sign-in without a redirect URI, and rotation before expiry (B-8, B-9). | Sign-in becomes manual and the refresh token is never traded; a lost rotation is unrecoverable (B-10). |
| Session id access | `metadata.session_id`, `prompt_cache_key`, and the transcript's user-message count (P-7, S-1, S-3). | Falls back to one process id: the session no longer survives resume in the metadata and the cache hint stops tracking the session. |
| Model catalogue with prices | The four `cost` rates are what stop the host printing **free** (M-2, O-5). | Every model renders as free (F-7) and the host's spend meter is meaningless. |
| Streaming (SSE) | The API answers as an event stream (P-1) with typed content parts (P-12). | A buffered host still completes turns but shows nothing until the end; a host that flattens parts to a string loses or mangles reasoning (P-14, F-5). |
| Header function with request context | Lets `x-affinity` equal the session id and the tenant headers follow a later login, as the CLI does (P-7, O-20). | Without request context the function can still track tenant changes, but affinity stays per process: send `prompt_cache_key` instead (P-18). This is the affinity example. |

The affinity row is the general lesson. A host that resolves its header values
on every request can reflect a login or a tenant change without a restart, and
the reference host does exactly that: the header values are a function, awaited
per request (O-20, P-18). What the reference function does not receive is
request context, so it cannot see the session; `x-affinity` stays one UUID per
process and the session id travels in `prompt_cache_key` (P-18). A host whose
header function does receive the request can put the session id in the header
instead; the standalone proxy in this repository takes that route, because it
sees the whole request (see
[Second reference implementation](#second-reference-implementation-the-standalone-proxy)).
A host that resolves a static header object once keeps whatever tenant it saw
at registration, so a login after startup needs a restart. No behavior change
was measured from substituting `prompt_cache_key` for a per-session affinity;
it is a cache-efficiency measure (P-17, P-18).

## Step 1: Decide where the request is billed

Settle this before writing provider code, because it determines what the
request may and may not contain. Details and the measurement method are in
[../billing.md](../billing.md).

A chat request is admitted in three layers, and each layer changes the
outcome:

| Request carries | Result |
|---|---|
| id token only | `401 Invalid API Key` (B-2) |
| id token + `x-external-organization-id` + `x-external-workspace-id` | `200`, billed to the **API allowance** (B-3) |
| id token + tenant headers + Vibe client shape | `200`, billed to the **Vibe seat** (B-4) |

The client shape is the `user-agent` (`mistral-client-python/Mistral-Vibe/
<version>`), a stable `x-affinity`, and a body `metadata` block with
`client_name: "vibe_client"` and `call_source: "vibe_code"` (B-5). The same
token and tenant headers produced different buckets with and without it, so
the decision is the request shape and not the editor, the process, or a header
the host adds (B-6). Mistral's 24 November 2026 notice says third-party
harness usage counts toward the API allowance from 1 December 2026; the
measured shape still reached the seat at capture time, which is a
vendor-policy risk rather than a technical guarantee (B-7, C-6, Q-2).

## Step 2: Implement the device grant

The credential is an OIDC id token from the same public client the CLI uses.
The settings below are public-client values, not secrets; expose them as
overrides so the port can follow the CLI (B-8).

| Setting | Value |
|---|---|
| Issuer | `https://auth.mistral.ai` |
| Client id | `829da7e7-628f-4795-829a-8cca609c76d4` |
| Audience | `https://api.mistral.ai` |
| Scope | `openid offline_access email profile` |

The CLI's own sign-in is not the model to copy: its auth mechanism is an API
key and its browser login is a PKCE flow against `POST /vibe/sign-in`, not a
device grant (C-2, C-7). The device grant here uses the same public client and
is independent of the CLI's state, so nothing on this path requires the CLI to
be installed or signed in. If the host supports a second login method, accept a
Vibe API key and send the same Vibe client shape; a key alone bills the API
allowance, while the shaped request bills the Vibe plan (B-15, B-16).

Name the provider once and keep the name. Hyphens are legal in a provider id,
and the reference uses `mistral-vibe`; hosts key stored credentials by the
exact id, so a later rename leaves the old credential unread and costs one
fresh sign-in, with no supported migration path (O-15).

| Phase | Call | Handling |
|---|---|---|
| Discovery | `GET {issuer}/.well-known/openid-configuration` | Read `device_authorization_endpoint` and `token_endpoint`; fail loudly when either is absent. |
| Authorization | `POST <device endpoint>`, form `client_id`, `scope`, `audience` | Returns `device_code`, `user_code`, `verification_uri`, `verification_uri_complete`, `expires_in`, `interval`. |
| Polling | `POST <token endpoint>`, form `grant_type=urn:ietf:params:oauth:grant-type:device_code`, `device_code`, `client_id` | `authorization_pending` keeps polling at the interval; `slow_down` adds five seconds; any other `error` fails with its description. Stop at the deadline. |
| Storage | host credential store | Access value is the **id token**; refresh value is the refresh token; expiry is derived from the `exp` claim. |
| Tenant | `GET {base}/users/me/workspaces?limit=100&offset=0` with the id token | Cache the chosen `organization_id` and workspace `id`, never the token. Let the user pin a workspace, as the CLI does. |
| Refresh | `POST <token endpoint>`, form `grant_type=refresh_token`, `client_id`, `refresh_token` | Adopt a rotated `refresh_token` when present, otherwise keep the old one; recompute expiry from the new id token. |

Four details decide whether the port works in practice:

- **The id token is the bearer.** There is no API key to provision and no
  scope in which one appears (B-1).
- **Expiry units.** Token claims and `expires_in` are seconds; hosts that
  compare against a millisecond clock need the conversion done once, at the
  boundary. The reference stores milliseconds (`PlanCredentials.expires`).
- **Rotation.** Mistral rotates the refresh token on every successful
  refresh. If the response is lost after rotation, the old token is invalid
  and the new one was never delivered; no client-side recovery exists (B-10).
- **Failure visibility.** The token endpoint is the only place where a
  transient 5xx should be retried; see [Failure handling](#failure-handling).

## Step 3: Reproduce the request shape

One `POST {base}/chat/completions` per model call with `accept:
text/event-stream` and a JSON body (P-1). Headers are part of the billing
decision, so build them from three sources and keep them separate in code:
provider constants, the tenant cache, and the host credential store.

| Header | Value | Source |
|---|---|---|
| `authorization` | `Bearer <id token>` | host credential store |
| `user-agent` | `mistral-client-python/Mistral-Vibe/<vibe version>` | provider constant |
| `x-affinity` | one UUID per process, or per session when the header function receives request context (O-20) | provider |
| `x-external-organization-id` | the account organization | tenant cache |
| `x-external-workspace-id` | the billed workspace | tenant cache |
| `content-type` | `application/json` | provider |
| `x-session-id` | host addition; Mistral ignores it (P-6) | host |

The CLI body carries `model`, `messages`, `temperature: 1`, `stream`,
`metadata`, `tools`, `parallel_tool_calls`, and `reasoning_effort` (P-2). It
sends no `max_tokens`, no `stream_options`, and no `store`. Host additions
that the API accepts are `max_tokens` and `stream_options.include_usage`
(P-4); `store` and `thinking` are rejected outright (P-3). A host that adds
fields unconditionally therefore needs a switch to suppress them, and a host
that cannot suppress them cannot serve this API reliably.

Replay adds a third rejected field. `reasoning_content` is not part of
Mistral's assistant message schema, which carries `content`, `prefix`, `role`,
and `tool_calls`; a host that replays its own OpenAI reasoning field gets
`422 extra_forbidden` once a transcript is replayed (P-22). The API expects
reasoning to be replayed as a `ThinkChunk` inside `content` with its
`signature`, and the reference shaper deletes `reasoning_content` from every
message before it leaves (P-22).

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
    "agent_version": "3.2.0",
    "client_name": "vibe_client",
    "client_version": "3.2.0",
    "os": "windows",
    "arch": "amd64",
    "os_version": "<platform release>",
    "version": "3.2.0",
    "terminal_emulator": "windows_terminal",
    "session_id": "<session id>",
    "call_type": "main_call",
    "call_source": "vibe_code",
    "host_kind": "local",
    "message_id": "user-turn-<32 hex>-<n>"
  }
}
```

`prompt_cache_key` is a host-side addition, not a CLI field (P-17); Step 7
explains when to send it. The metadata fields are derived as follows:

| Field | Value |
|---|---|
| `agent_entrypoint` | `cli` |
| `agent_version`, `client_version`, `version` | the CLI version the port claims; overridable |
| `client_name` | `vibe_client` |
| `call_source` | `vibe_code` |
| `os`, `arch`, `os_version` | platform, Go spelling for arch (`amd64`), platform release (P-10) |
| `terminal_emulator` | detected from the environment, else `unknown` (P-11) |
| `session_id` | the host session id; survives resume (P-7, S-1) |
| `call_type` | `main_call` when the last transcript message is a user message, otherwise `secondary_call` (P-9, S-3) |
| `host_kind` | `local` |
| `message_id` | `user-turn-` + 32 hex + the transcript's user-message count (P-8, S-3) |

**Any field removed from this block is a change to the request shape, and a
shape change can move billing.** Seat billing was measured with the whole
shape (B-4, B-5); dropping the tenant headers produces `401` (B-2), dropping
the client fields produced API-allowance billing and `402
billing_api_budget_exhausted` once that allowance was spent (B-3, F-3). The
per-call fields are CLI parity (P-8, P-9, S-3); their individual effect on the
billing decision has not been isolated. Treat every removal as unverified,
and re-check the meters as described in Step 8.

The metadata block is not telemetry. The CLI defaults `enable_telemetry` to
true, switches OpenTelemetry off by default, and treats both as local CLI
features separate from the request block; the provider sends no telemetry
(C-1). A port must not read the block as analytics or delete it to turn
telemetry off: those fields are the billing shape, and removing them moves the
turn to the API allowance (B-3, B-4).

`message_id`, `call_type`, `reasoning_effort`, `temperature`, and
`prompt_cache_key` vary per call, and `session_id` is re-stamped from the host
on each request, so a static body template cannot express any of them. Derive
the turn fields from the outgoing transcript in the request hook, because the
transcript is the reliable boundary (P-8, S-3):

- `message_id` is `user-turn-` + 32 hex + the count of `user` messages, with
  the count floored at one. The reference hashes `<session id>:<count>` with
  SHA-256 and keeps the first 32 hex characters, so the same session and the
  same count always reproduce the id, and a tool round trip keeps the one the
  user turn opened.
- `call_type` is `main_call` when the last message is a `user` message, and
  `secondary_call` for anything else — an assistant message, a tool result, or
  a summary.

This reproduces the CLI's sequence without a turn event: the first model call
of a user turn ends in a user message, and every follow-up in the same turn
ends in something else (P-9, S-3). Do not use a host's turn-start event as the
boundary. On the reference host that event fires for every model call, so a
two-call tool round trip opened two turns and produced two different
`message_id` values, both `main_call` (S-2). Compaction has no separate marker
and is classified by the same rule as any other secondary call (S-4). See
[../protocol/requests.md](../protocol/requests.md) for the field-level
reference.

## Step 4: Map reasoning levels and clamp

The wire field is `reasoning_effort` (P-5). A `thinking` field is never valid
on this API and is rejected with `422 extra_forbidden` (R-6), even though some
hosts send one for other providers.

Accepted values are per model:

| Model id | Accepted levels | Default when omitted |
|---|---|---|
| `mistral-large-4-0` | `low`, `medium`, `high` | `high` (R-2) |
| `mistral-medium-latest` | `none`, `high` | not documented (R-3) |
| `zai-glm-5-3`, `zai-glm-5-3-flash` | `low`, `high`, `max` | not documented (R-4) |
| `deepseek-v4-1-flash-1017` | not documented; `none`, `low`, `high`, `max` accepted live | not documented (R-5, Q-3) |

A host picker is usually wider than any single model's ladder, so clamp in two
places: a static per-model map for the picker, and a per-call rewrite as the
guard (R-7). The reference order is:

1. Order the levels `none < minimal < low < medium < high < xhigh < max`.
2. Exact match wins.
3. Otherwise take the nearest accepted level by rank; on a tie, take the
   higher one.
4. A host-level `off` sends `none` where the model accepts it, and omits the
   field otherwise. `mistral-large-4-0` has no `none`, so omitting the field
   leaves its documented `high` default in force.
5. An unknown model id omits the field rather than guessing.

The reference maps `minimal` to `low` and `xhigh`/`max` to `high` for
`mistral-large-4-0`, and maps a `low` pick on `mistral-medium-latest` to
`high`. The clamping is covered by unit tests; see [../reasoning.md](../reasoning.md)
for the level semantics and the picker behavior.

## Step 5: Parse typed thinking parts

Reasoning arrives as structured content, not as a separate field.
`delta.content` is a list of typed parts (P-12):

```json
{"delta":{"content":[{"type":"thinking",
  "thinking":[{"type":"text","text":"The user wants"}],"closed":true}]}}
{"delta":{"content":[{"type":"text","text":"the answer"}]}}
```

A thinking part is `{"type":"thinking","thinking":[{"type":"text","text":...}],
"closed":true}`; answer text is `{"type":"text","text":...}` (P-13). Thinking
streams in three phases: typed thinking parts, then a mixed list that closes
the reasoning and starts the answer text, then a plain string for the answer
(P-23). A client must accept both a list and a string in `delta.content`; GLM
keeps returning a list until the text phase (P-23). A parser that assumes one
shape for the whole stream truncates the answer or drops the reasoning. A host
that concatenates `content` as strings either drops the reasoning or shows it
as answer text. The reference host needs an explicit, undocumented compat
switch to render these parts (P-14, O-12); a port must either find the host's
equivalent or parse the parts itself in whatever response hook the host
exposes. Verification is behavioral: printed thoughts or a reasoning block in
the transcript, not a status code. See
[../protocol/streaming.md](../protocol/streaming.md).

## Step 6: Price every model

Hosts derive the spend meter from the model's `cost` block: input, cached
input, and output rates per million tokens. A model whose rates are all zero
renders as **free**, and a host may copy no pricing status for extension
models at all, reading only the rates (M-2, O-5). Give every paid id its list
price (M-3):

| Model id | Input | Cached input | Output |
|---|---|---|---|
| `mistral-large-4-0` | 0.70 | 0.07 | 2.10 |
| `mistral-medium-latest` | 1.50 | 0.15 | 7.50 |
| `zai-glm-5-3` | 1.40 | 0.14 | 4.40 |
| `zai-glm-5-3-flash` | 0.15 | 0.03 | 0.50 |
| `zai-glm-5-3-flash-vibe-free` | 0 | 0 | 0 |
| `deepseek-v4-1-flash-1017` | 0.30 | 0.007 | 1.20 |

USD per million tokens, at capture time. The seat bills as a subscription;
these are the API rates the same tokens would cost, which is what makes the
host's meter meaningful. Cached input bills at the cached rate — 10 % of input
for most models, 20 % for GLM Flash, about 2 % for DeepSeek (P-16) — and there
is no separate cache-write rate, so a `cacheWrite` of zero is correct.

Set the output cap from the model card, not from the host default: GLM and
DeepSeek publish 128000, Large 4 and Medium 3.5 publish none and keep a
defensive 32000 (M-4). Context windows come from the catalogue: 1M for Large
4, GLM 5.3, GLM Flash, and DeepSeek; 256k for Medium 3.5 and the free-tier id
(M-5). [../pricing.md](../pricing.md) carries the sources.

## Step 7: Bind session identity and the prefix cache

The CLI uses one identity for three purposes: `metadata.session_id`, the
`x-affinity` header, and its persisted session id are the same value and
survive resume (P-7). A port has to decide which of the three it can still
provide.

- **Host resolves headers per request with request context.** Set `x-affinity`
  to the session id and send `prompt_cache_key` as well; both then describe the
  same session, so the cache hint stays stable across processes (P-7, O-20).
- **Host resolves headers per request without context.** Tenant headers follow
  a login, but affinity cannot: keep `x-affinity` stable per process and send
  `prompt_cache_key: <session id>` on every call (P-18, O-20). This is what the
  reference extension does.
- **Host resolves headers once.** The tenant headers are frozen at registration,
  so a login after startup needs a restart, and affinity is per process.
- **Host has no session id.** Use one process-scoped UUID for both fields.
  The request stays valid but the metadata stops tracking sessions, and cache
  reuse across a resumed session is lost.

`prompt_cache_key` is a documented hint, not a guarantee, and the CLI does not
send it (P-17). The API caches a shared prefix automatically; cached input
still bills at the cached rate (P-16), so a cache hit reduces cost but never
makes a call free. Session and turn semantics are in
[../protocol/sessions.md](../protocol/sessions.md).

## Step 8: Verify with the budget endpoint

The budget endpoint answers with the same credential as a chat request — id
token plus both tenant headers — and returns two meters:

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
   condition; a moving API meter means the shape is incomplete (B-3, F-3).
4. If the seat meter did not move at all, confirm the request actually reached
   the API: a request rejected with `422` on `store` or `thinking` does not run
   (P-3, F-4).

Both allowances are described as resetting on the first of the month. The seat
response carries `reset_at`; the API meter carries only its percentage and its
budget, so its monthly reset is documented rather than observed (B-12). A run
near a reset can show a percentage drop: compare amounts as well as
percentages, and repeat the check after the reset. The reference caches the
meters at sign-in, on every token refresh, and on demand, and never stores a
token beside them.

## Failure handling

| Symptom | Cause | Handling |
|---|---|---|
| `401 Invalid API Key` | id token without the tenant headers (B-2) | cache the tenant at login and send both headers on every request |
| `402 billing_api_budget_exhausted` | request lost the client shape and billed the API allowance (B-3, F-3) | restore the `user-agent`, affinity, and metadata block; re-verify with Step 8 |
| `422 extra_forbidden` at `["body","store"]` | host added `store` (P-3, P-4) | suppress host-added fields; the reference sets a compat switch for exactly this |
| `422 extra_forbidden` at `["body","thinking"]` | a `thinking` field was sent instead of `reasoning_effort` (R-6) | delete the field in the request hook (Step 4) |
| `422 extra_forbidden` at `messages[].reasoning_content` | host replayed an OpenAI reasoning field (P-22) | strip it; replay reasoning as a `ThinkChunk` in `content` with its `signature` |
| Thinking text missing | typed parts not parsed (P-14, F-5) | enable the host's typed-part parsing or parse in the response hook |
| Credential refused after an outage (`No API key found` in the reference host) | the host blocked the credential because refresh threw (B-11, F-1) | wait for the block to expire, or sign in again |
| The same refusal indefinitely | refresh token lost after a rotation whose response never arrived (B-10, F-2) | one fresh sign-in; there is no client-side recovery |
| Stalled turn | upstream silence past the host's idle timeout (F-6, O-13) | capture timing, lower the idle timeout to force a retry, or disable it for long streams |

Token endpoint retries belong in the provider, because a host that treats any
refresh throw as a credential failure stops serving turns (B-11). Retry only
what is retryable — 5xx, `429`, and network errors — with a short delay
between attempts, and never retry a 4xx: an `invalid_grant` must fail
immediately with a message that names the remedy. The reference makes three
attempts in total and leaves chat retries to the host. Stream behavior,
timing evidence, and outage reproduction are in
[diagnostics.md](diagnostics.md).

## Test checklist

### Unit tests

| Assertion | Ledger |
|---|---|
| Metadata carries `client_name: "vibe_client"`, `call_source: "vibe_code"`, `agent_entrypoint: "cli"` | B-5 |
| `session_id` is a UUID and `message_id` matches `user-turn-<32 hex>-<n>` | P-8 |
| The request hook overwrites the seed `message_id`; the same session and user count reproduce the same id | P-8, S-3 |
| Arch and platform use the CLI's spelling (`x64` → `amd64`, `win32` → `windows`) | P-10 |
| Terminal detection follows environment variables, not the platform | P-11 |
| The base URL can be overridden for a capture proxy | P-1 |
| Shaping deletes `thinking`, sets `temperature: 1`, and sets `prompt_cache_key` to the session id | R-6, P-17 |
| A replayed assistant message carries no `reasoning_content` | P-22 |
| `delta.content` is parsed whether it is a list of parts or a string | P-12, P-23 |
| The header function re-reads the tenant cache, so a login lands without a restart | O-20 |
| Clamping covers each ladder: exact match, nearest, tie up, `off`, unknown model | R-2 to R-7 |
| Strict privacy mode, where offered, drops only the machine fields and keeps the billing block | B-13 |
| A new user message changes `message_id`; a tool round trip keeps it and reports `secondary_call` | P-8, P-9, S-3 |
| Compaction is classified by the same rule and carries no separate marker | S-4 |
| Login stores the id token as the access value and caches the tenant | B-1, B-8 |
| Refresh adopts a rotated id token and the rotated refresh token | B-10 |
| A single `520` on the token endpoint is retried and the refresh succeeds; a 4xx fails at once and names the remedy | B-10, B-11 |
| Only the free-tier id has zero rates; each paid id has list prices and the right output cap | M-2 to M-4 |

### One live turn

1. Sign in through the device grant and confirm the credential appears in the
   host's store with an expiry about 15 minutes out (B-9).
2. Run one turn with a tool call, so the capture shows a `main_call` followed
   by a `secondary_call` under the same `message_id` (P-9, S-3).
3. Capture the request through the capture proxy, as described in
   [capture-proxy.md](capture-proxy.md), and confirm no `store`, no `thinking`,
   `temperature: 1`, and the metadata block of Step 3.
4. Confirm the answer streamed and that thinking rendered where the host
   supports it (P-14).
5. Confirm the session id in the metadata matches the host session and
   survives a resume (P-7, S-1).

A port that runs through the standalone proxy repeats the same turn against
`http://127.0.0.1:8790/v1` and confirms that the client received the answer
text, and reasoning in whichever field it expects, rather than a raw typed list
(P-12, P-23).

### Meter check

Read the budget before and after the turn as in Step 8. Pass: `vibe_budget`
moved, `api_budget` flat.

## Portability checklist

- **Operating system.** No drive letters, backslashes, or `/tmp`-style paths
  in code. Build cache paths from the host's home directory and its path
  join. A `0600` mode is advisory where POSIX modes are not enforced; set it
  and do not rely on it.
- **Terminal.** Name the terminal from environment variables with an
  `unknown` fallback, never from the OS name (P-11).
- **Paths.** Every cache path is overridable by environment variable so tests
  and parallel installs do not collide. The reference uses two files: tenant
  ids and meter readings, both mode `0600`, neither holding a token.
- **Environment.** Document every variable, give each a default, and read it
  at the point of use so tests can set it after import. Never read a secret
  from the environment when the host has a credential store.
- **No hardcoding.** The claimed CLI version, the base URL, the OIDC settings,
  and the prices are all inputs. Prices live in one table; model ids come from
  the catalogue (M-1).
- **No child process.** No shell, no spawning the CLI, no local callback
  server. The device grant removes the need for all three.
- **No duplicate credentials.** The provider never copies a token into its own
  cache, a log, or a crash report.

## Reference implementation map

One file per concern, so a porter can read the reference for that concern
alone. Host-specific names appear only here.

| Concern | File | Symbol |
|---|---|---|
| Provider registration, request hook, `/mistral-vibe` command | `extensions/index.ts` | default export, `registerProvider`, `registerCommand` |
| Catalogue: ids, context, cost, caps | `extensions/lib/provider.ts` | `CATALOG`, `modelConfig` |
| Billing metadata block | `extensions/lib/provider.ts` | `vibeMetadata` |
| Provider id, per-request header function, per-process affinity | `extensions/lib/provider.ts` | `PLAN_PROVIDER_ID`, `createPlanProvider`, `SESSION_ID` |
| Reasoning ladders, picker map, clamp | `extensions/lib/provider.ts` | `thinkingFor`, `effortMapOf` |
| Per-call body rewrite and turn classifier | `extensions/lib/request.ts` | `shapeRequestBody`, `turnFieldsFor`, `privacyMode` |
| Outbound request deadline | `extensions/lib/http.ts` | `httpTimeoutMs`, `boundedSignal` |
| Device grant, discovery, token claims | `extensions/lib/device-auth.ts` | `startDeviceLogin`, `oidcEndpoints`, `oidcSettings`, `expiryOf` |
| Refresh, rotation, retries | `extensions/lib/plan.ts` | `refreshPlan`, `tokenRequest` |
| Tenant discovery and cache | `extensions/lib/plan.ts` | `discoverTenant`, `planHeaders`, `readTenant` |
| Budget meters | `extensions/lib/plan.ts` | `refreshQuota`, `readQuota` |
| Credential shape the host stores | `extensions/lib/plan.ts` | `PlanCredentials` |
| Wire evidence tooling | `scripts/capture-proxy.ts` | `forward`, `timedStream` |
| Unit coverage of all of the above | `tests/unit.test.ts` | — |

The host surface those files depend on — model definition keys, events, and
credential access — is documented in
[../omp/extension-api.md](../omp/extension-api.md). A port needs the
equivalent surface, not the same names; the capability matrix at the top of
this guide is the checklist.

## Second reference implementation: the standalone proxy

For a host that cannot register a provider — anything with an OpenAI base-URL
field will do — the repository's optional proxy is the second reference
implementation. It runs beside the host and speaks Chat Completions on its
behalf, so the host needs no extension API at all. It is a companion, not a
replacement: the extension needs no second process, and the proxy needs no host
API beyond a base URL and an API-key field. Its own manual is
[../../proxy/README.md](../../proxy/README.md).

| Concern | Proxy module | What it does |
|---|---|---|
| Credential | `proxy/auth.mjs` | Device grant with the same public client (B-8), tenant discovery at `{base}/users/me/workspaces`, and a refresh serialized by a lock that persists the rotated token before use (B-10) |
| Store | `proxy/store.mjs` | Per-user data directory, mode `0600`, atomic writes; refuses a directory inside a worktree |
| Catalogue | `proxy/catalog.mjs` | The same six ids, context windows, ladders, and list prices as `CATALOG` (M-3 to M-5) |
| Shape | `proxy/shape.mjs` | Allowlist rebuild: metadata block, per-call `message_id` and `call_type`, clamped `reasoning_effort`, `temperature: 1`, `prompt_cache_key`; `store`, `thinking`, and `reasoning_content` never reach the upstream (P-2, P-3, P-22) |
| Upstream call | `proxy/server.mjs` | Headers from the credential plus the tenant ids; `x-affinity` set from the conversation identity (O-20) |
| Stream | `proxy/translate.mjs` | Typed parts to `reasoning_content`, to `content`, or dropped, by mode (P-13, P-23) |

Run it with Node 20.10 or newer, with no dependencies:

```sh
cd proxy
node main.mjs login     # device grant; credential stored with mode 0600
node main.mjs serve     # http://127.0.0.1:8790/v1
```

The client then uses `http://127.0.0.1:8790/v1` as its base URL and any value
as its API key, unless `--token` sets one. `GET /v1/models` serves the same
catalogue and `GET /v1/proxy/quota` serves the meters. It accepts either the
OIDC credential from `login` or a static Vibe key supplied through a flag, a
key file, or `VIBE_API_KEY`; an ambient `MISTRAL_API_KEY` is ignored, so a
Studio key cannot silently bill the API allowance. The translation step exists
because most OpenAI clients cannot read a list in `delta.content` (P-12, P-23).

The proxy is also the concrete answer to the affinity row. It sees the whole
request, so it derives a conversation identity — from `x-mistral-vibe-proxy-session`,
then the client's `metadata.session_id`, then a hash of the system and first
user message — and sets `x-affinity` per conversation (O-20, P-7). That is the
option the extension does not have, because its header function receives no
session.

Two costs come with it. First, it is a second process and a localhost hop that
the extension avoids. Second, its allowlist is deliberately narrow: `n > 1`,
`response_format`, and `logprobs` are rejected, images pass through unverified,
and `--shape minimal` exists for debugging only, because it may bill the API
allowance. Security defaults are loopback-only, a token required on any
non-loopback bind unless anonymous access is explicitly allowed, `Origin` and
`Host` checks, a body cap, and logs that never contain an authorization value,
a refresh token, or a message body.

The proxy's behavior is described from its source and manual, not from the
ledger: it is new enough to have no findings of its own, and the vendor risk in
C-6 applies to it unchanged.

## Anti-patterns

| Anti-pattern | Why it breaks | Instead |
|---|---|---|
| Logging tokens, or the whole `authorization` header | A token in a log is a leaked credential, and opt-in capture logs can carry conversation text | Log the header length or a hash; gate body logging behind an explicit flag |
| Sending `store` or `thinking` | Both are rejected with `422 extra_forbidden`, so the turn fails | Suppress host-added `store`; map reasoning to `reasoning_effort` (Step 4) |
| Treating the metadata block as telemetry | It is the billing shape, not analytics; removing it moves the turn to the API allowance (B-3, B-4, C-1) | Keep every billing key; turn telemetry off where it actually lives, in the host or the CLI (C-1) |
| Replaying a host's `reasoning_content` | Mistral has no such field and answers `422` on replay (P-22) | Strip it; replay reasoning as a `ThinkChunk` with its signature (P-22) |
| Hardcoding a session id, or never rotating it | The metadata stops tracking resumes; `message_id` never grows (F-8) | Read the host session id and the outgoing transcript per call; count user messages and read the last role |
| Relying on discovery hooks for the catalogue | The reference host documents them but never ran them for an extension provider in 19.4.1 (O-9, Q-4) | Ship a static catalogue table; treat discovery as an optional refresh |
| Treating cached input as free | Cached input bills at the cached rate, 10–20 % of input (P-16) | Price `cacheRead` and let the host meter it |
| Assuming a refresh always succeeds | A rotation whose response is lost invalidates the old token with no recovery (B-10) | Retry only 5xx/429/network, fail 4xx fast, and tell the user to sign in again |
| Copying the metadata but not the user agent | The seat decision covers the whole client shape (B-5, B-6) | Reproduce every field; remove none without a meter check |

## Open questions

The ledger tracks what is not settled: whether a host will expose a header
hook that receives request context (Q-1; the reference host resolves a header
function per request but passes no session, O-20), whether the client shape
keeps billing the seat after vendor changes (Q-2, C-6), DeepSeek's documented
levels (Q-3), and whether discovery hooks start firing for extensions (Q-4). A
port that answers any of them should add a measured finding to
[../findings.md](../findings.md) rather than relying on this guide.

## Scope of the evidence

The CLI's own auth mode and its loopback login are recorded in C-2; this guide
does not depend on them. Outside the proxy section, which rests on that
implementation's source and manual, every load-bearing statement cites a
finding.
