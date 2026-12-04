# Chat Completions requests

Every model call this provider makes is one HTTP request to Mistral's Chat
Completions endpoint, shaped to match what the Vibe CLI 3.2.0 sends. This
document specifies that request: the endpoint and method, the headers that
decide which allowance pays for it, the exact body keys the CLI uses, the
fields the provider rewrites per call, the full metadata block, the fields the
API rejects, and how the work is split between the files that produce the
shape. Statements carry ledger identifiers such as (P-2), resolved in
[../findings.md](../findings.md). Allowance selection is summarised in
[../billing.md](../billing.md), reasoning ladders in
[../reasoning.md](../reasoning.md), and the response stream in
[streaming.md](streaming.md).

## Endpoint and method

There is one `POST {base}/chat/completions` per model call, sent with
`accept: text/event-stream`; the response is an SSE stream (P-1). A tool round
trip is a second request to the same path, not a continuation of the first.

| Property | Value |
|---|---|
| Method | `POST` |
| Path | `/chat/completions`, relative to the base |
| Default base | `https://api.mistral.ai/v1` (`PLAN_BASE_URL`) |
| Base override | `MISTRAL_VIBE_BASE`, read by `planBaseUrl()` |
| `accept` | `text/event-stream` (P-1) |
| Response | SSE, one stream per call |

The base override exists for the capture proxy; it changes the host, never the
path or the body. A host that renames the endpoint must also re-check the
strict schema, because a different server answers with different rules (F-4).

## Required headers

Two independent requirements ride on the same request. The first authenticates:
the OIDC id token is accepted as a bearer once the tenant is named, and is
rejected with `401 Invalid API Key` without the tenant headers (B-1, B-2). The
second selects the allowance: with the Vibe client shape the request bills the
seat; without it the same token and tenant bill the API allowance (B-3, B-4,
B-5). Dropping a header from the second group does not fail the call, it moves
the cost.

| Header | Required for | Value | Evidence |
|---|---|---|---|
| `authorization` | authentication | `Bearer <id token>`, not an API key | B-1, B-2 |
| `x-external-organization-id` | authentication | `<org id>` | B-2 |
| `x-external-workspace-id` | authentication | `<workspace id>` | B-2 |
| `user-agent` | seat billing | `mistral-client-python/Mistral-Vibe/<version>` | B-5 |
| `x-affinity` | seat billing | one UUID per OMP process | B-5, O-6, P-18 |
| `x-session-id` | nothing | OMP session id; Mistral ignores it | P-6 |

`createPlanProvider()` supplies a `headers` **function**, not an object, and
OMP 19.4.1 awaits and resolves it on every request (O-20). The function returns
the two tenant headers from `planHeaders()`, the user agent from
`VIBE_VERSION`, and `x-affinity` from the process `SESSION_ID`. The function
form is what lets the tenant headers follow a `/login` without restarting OMP,
and it is the supported way to express per-request header state (O-6, O-20,
Q-5). It is not a full per-request hook: the resolver passes no session context,
which is why `x-affinity` stays one value per process (P-18, O-20).

`authorization` is added by OMP from the credential store, not by the
extension. Transport headers such as `content-type` and `content-length`
belong to the host's HTTP client and are not part of the provider's contract.

### Where the bearer comes from

The credential is the OIDC id token, stored by OMP and keyed by the exact
provider id (B-1, O-15). This repository registers `mistral-vibe`; the
`mistral-vibe/<model>` ids OMP lists follow from that string. Because the key
is the id itself, a row written under an older id is never read again, and no
supported path migrates it: a rename costs one `/login` (O-15).

During login OMP renders what the provider passes to `onAuth({url,
instructions})`. It promotes a code row only when the instructions match

```text
^(.*\bcode:?\s+)([A-Za-z0-9][A-Za-z0-9-]{3,})\s*$
```

with a lowercase `code`; a match shows a copyable code row above the URL, and a
miss prints the whole paragraph instead (O-16). The provider therefore sends
exactly `Enter code: <user code>` and omits `launchUrl`, which would add a
second link line (O-16, `loginPlan()` in `extensions/lib/plan.ts`).

## Body: the CLI key list

The CLI 3.2.0 sends exactly these keys (P-2):

```text
model, messages, temperature: 1, stream, metadata, tools,
parallel_tool_calls, reasoning_effort
```

| Key | CLI value | Note |
|---|---|---|
| `model` | wire id, for example `mistral-large-4-0` | from `CATALOG` |
| `messages` | the transcript | `system`, `user`, `assistant`, `tool` |
| `temperature` | `1` | fixed value the CLI sends (P-5) |
| `stream` | `true` | SSE response (P-1) |
| `metadata` | the client block | see below |
| `tools` | tool definitions | present when tools ride along |
| `parallel_tool_calls` | `true` | pinned by `compat.extraBody` |
| `reasoning_effort` | per model | the only reasoning field (P-5, R-1) |

The CLI sends no `max_tokens`, no `stream_options` and no `store` (P-2). Fields
outside this list reach the wire only because OMP adds them, and only the ones
listed under [What OMP adds](#what-omp-adds) survive.

## Per-call fields

`compat.extraBody` is merged into every request identically for the whole
process, so anything the CLI varies per call is rewritten by
`shapeRequestBody()` as the request leaves. Six fields are in that group.

| Field | Written by | Value |
|---|---|---|
| `metadata.message_id` | `request.ts` | `user-turn-<32 hex>-<n>` (P-8) |
| `metadata.call_type` | `request.ts` | `main_call` or `secondary_call` (P-9) |
| `metadata.session_id` | `request.ts` | the host session id (P-7) |
| `reasoning_effort` | `request.ts` | clamped per model (R-7) |
| `temperature` | `request.ts` | `1` when the host leaves it unset |
| `prompt_cache_key` | `request.ts` | the session id (P-18) |

The exact symbol is `shapeRequestBody()`; the turn fields come from its private
`turnFieldsFor()`, which reads the outgoing `messages` array.

The rewrite is guarded: `isPlanRequest()` matches on
`metadata.client_name === "vibe_client"`, so a payload belonging to another OMP
provider passes through untouched.

The shape of the rewrite is a merge, then an override:

```text
metadata = { ...body.metadata, ...turn_fields, session_id }
body     = { ...body, metadata, temperature, prompt_cache_key }
```

`thinking` is deleted from the body after the merge, `reasoning_content` is
deleted from every message, and `reasoning_effort` is deleted when
`thinkingFor()` returns undefined. With `MISTRAL_VIBE_PRIVACY=strict`, the four
machine fields (`os`, `arch`, `os_version`, `terminal_emulator`) are deleted
from the metadata; the billing block and the per-call fields stay.

## The metadata block

The block is the billing signal. It is produced once by `vibeMetadata()` and
carried through `compat.extraBody`; `shapeRequestBody()` then replaces the
per-call members. Captured shape, with the session and the message id redacted:

```json
{
  "agent_entrypoint": "cli",
  "agent_version": "3.2.0",
  "client_name": "vibe_client",
  "client_version": "3.2.0",
  "os": "windows",
  "arch": "amd64",
  "os_version": "10.0.26300",
  "version": "3.2.0",
  "terminal_emulator": "windows_terminal",
  "session_id": "<session id>",
  "call_type": "main_call",
  "call_source": "vibe_code",
  "host_kind": "local",
  "message_id": "user-turn-<32 hex>-1"
}
```

| Key | Value | Producer | Evidence |
|---|---|---|---|
| `agent_entrypoint` | `cli` | constant | B-5 |
| `agent_version` | `MISTRAL_VIBE_VERSION`, default `3.2.0` | `vibeMetadata()` | B-5 |
| `client_name` | `vibe_client` | constant, billing marker | B-5 |
| `client_version` | same as `agent_version` | `vibeMetadata()` | B-5 |
| `os` | `windows` for `win32`, else the Node name | `platformOf()` | P-10 |
| `arch` | `amd64` for `x64`, `386` for `ia32` | `archOf()` | P-10 |
| `os_version` | platform release, for example `10.0.26300` | `release()` | P-10 |
| `version` | same as `agent_version` | `vibeMetadata()` | B-5 |
| `terminal_emulator` | detected terminal, else `unknown` | `terminalOf()` | P-11 |
| `session_id` | the host session id | `shapeRequestBody()` | P-7 |
| `call_type` | `main_call` or `secondary_call` | `turnFieldsFor()` | P-9 |
| `call_source` | `vibe_code` | constant, billing marker | B-5 |
| `host_kind` | `local` | constant | B-5 |
| `message_id` | `user-turn-<32 hex>-<n>` | `turnFieldsFor()` | P-8 |

`terminal_emulator` resolves in a fixed order: `WT_SESSION` gives
`windows_terminal`, `JETBRAINS_IDE` gives `jetbrains`, `KITTY_WINDOW_ID` gives
`kitty`, `WEZTERM_PANE` gives `wezterm`, `GHOSTTY_RESOURCES_DIR` gives
`ghostty`, `ALACRITTY_LOG` gives `alacritty`; then `TERM_PROGRAM` gives
`vscode`, `iterm2`, `apple_terminal`, `hyper` or `cursor`. Anything else is
`unknown` (P-11).

`client_name`, `call_source`, the user agent and `x-affinity` are the four
values that move a request from the API allowance to the seat (B-5). They are
not cosmetic and must not be normalised away.

## What OMP adds

OMP writes its own fields into the body of any `openai-completions` provider.
Three of the four are accepted by Mistral; `store` is not.

| Field | Added by OMP | Accepted | Handling |
|---|---|---|---|
| `stream_options.include_usage` | yes | yes | kept (P-4) |
| `max_tokens` | yes, from `maxTokens` | yes | `compat.maxTokensField` (O-11) |
| `store: false` | yes, unknown hosts | no, `422` | `compat.supportsStore: false` |
| `x-session-id` | header, not body | ignored | left in place (P-6) |

`compat.maxTokensField: "max_tokens"` is what makes OMP emit the CLI-style
name rather than a provider-specific variant, and
`compat.thinkingFormat: "openai"` is what makes it emit `reasoning_effort`
instead of a `thinking` field (O-11). Suppressing `store` is unconditional in
this provider: the flag is not conditioned on the base URL, so pointing the
provider at a proxy cannot resurrect the field.

## Strict schema and rejected fields

The body schema is strict (`extra_forbidden`): an unknown key fails the whole
request with `422` before any token is generated. Three fields are known to
trip it.

| Field | Type | Location | Handling |
|---|---|---|---|
| `store` | `extra_forbidden` | `loc ["body","store"]` | compat flag |
| `thinking` | `extra_forbidden` | `loc ["body","thinking"]` | deleted per request |
| `reasoning_content` | `extra_forbidden` | inside assistant messages | stripped per request |

`store` is added by OMP for hosts it does not recognise and is dropped by
`compat.supportsStore: false` (P-3, P-4, O-11). `thinking` is never valid on
this API — Mistral's field is `reasoning_effort` — and `shapeRequestBody()`
deletes any residual one (P-3, R-6).

`reasoning_content` is the third case and the least obvious. Mistral's
assistant message schema has `content`, `prefix`, `role` and `tool_calls`; it
has no `reasoning_content` (P-22). OMP can emit that OpenAI field when it
replays a transcript that came from another provider, and the API then rejects
the whole turn. `shapeRequestBody()` deletes the field from every message
before the body leaves, which is safe because the provider never needs it:
replaying prior reasoning goes through `content` as a `ThinkChunk` carrying its
`signature` (P-22). The ledger records the rejection type but not a captured
`loc` for this field, so a new capture should record one before this row is
narrowed further.

All three are recoverable without a code change to the request path: `store` is
a compat flag, `thinking` is removed on every request, and `reasoning_content`
is stripped from every message. A host that re-enables any of them — by
dropping the compat flag, or by injecting the field after the rewrite —
reproduces the failure with the same type, which is why the type is worth
remembering (F-4). The response is a `422` validation error and not a stream: a
rejected request produces no SSE bytes.

## `main_call` and `secondary_call`

Every request carries a `call_type`. The first model call of a user turn is
`main_call`; tool round trips and compaction are `secondary_call` (P-9). The
value is derived per request from the transcript, with no turn state to keep:

```text
turns      = max(1, count of messages with role "user")
message_id = "user-turn-" + sha256(session_id + ":" + turns)[0..32] + "-" + turns
call_type  = last message role is "user" ? "main_call" : "secondary_call"
```

| Transcript shape | `message_id` | `call_type` |
|---|---|---|
| ends with a `user` message, N user messages | new id for N | `main_call` |
| ends with `assistant` or `tool`, same N | unchanged | `secondary_call` |
| a new `user` message arrives, N + 1 | new id | `main_call` |

OMP's `turn_start` is not usable as the boundary: it fires for every model
call, so a two-call tool round trip opens two turns, produces two different
`message_id` values and reports `main_call` twice (S-2). Counting the
transcript's user messages and reading the last role reproduces the CLI's
sequence instead (S-3). Compaction needs no special case: it runs outside the
agent loop, carries no marker of its own, and is classified from the transcript
like any other call (S-4).

The derivation is deterministic for a given session and user-message count, so
a retried request repeats its id rather than inventing a new one. It is also
why the outgoing `messages` array must be the one actually sent: a classifier
fed a trimmed list would count the wrong number of turns (F-8).

## Where the shape is produced

Two files produce the shape and a third connects them to OMP, split by
lifetime.

| Concern | File | Symbol | Runs |
|---|---|---|---|
| Client identity block | `provider.ts` | `vibeMetadata()` | once per process |
| Headers | `provider.ts` | `createPlanProvider()` | every request |
| Static body fields | `provider.ts` | `modelConfig()` | once per model |
| Compat flags | `provider.ts` | `modelConfig()` | once per model |
| Per-call fields | `request.ts` | `shapeRequestBody()` | every request |
| Turn classification | `request.ts` | `turnFieldsFor()` | every request |
| Hook wiring | `index.ts` | `pi.on(...)` | once per process |

The files live under `extensions/lib/`, except `index.ts`, which is
`extensions/index.ts`. The split rule follows from `extraBody`: it is static for
the whole process, so a field the CLI varies per call cannot live there.
`provider.ts` owns everything that is constant or per model — the metadata
block, the header function, the compat flags, the static body fields.
`request.ts` owns everything that changes between two requests of the same
process, which includes the turn fields: with no event-driven state to consult,
the outgoing transcript is the only input the classifier needs. `index.ts` only
connects OMP's request event to that function and passes the session id from
`ctx.sessionManager.getSessionId()`.

`thinkingFor()` in `provider.ts` is used from both sides: `effortMapOf()`
derives the picker's map at registration, and `shapeRequestBody()` clamps the
level OMP reports for the actual request, so a wider picker cannot produce a
rejected value. The module-level `SESSION_ID` is likewise shared: it is
`x-affinity` and the last-resort session id.

## Minimal request

The smallest body this provider sends on a first turn, redacted. It is the CLI
key list plus the accepted OMP additions; `tools` is omitted, and the SSE
response is not shown.

```json
{
  "model": "mistral-large-4-0",
  "messages": [
    { "role": "system", "content": "<system prompt>" },
    { "role": "user", "content": "reply ok" }
  ],
  "temperature": 1,
  "stream": true,
  "stream_options": { "include_usage": true },
  "max_tokens": 32000,
  "reasoning_effort": "high",
  "parallel_tool_calls": true,
  "prompt_cache_key": "<session id>",
  "metadata": {
    "agent_entrypoint": "cli",
    "agent_version": "3.2.0",
    "client_name": "vibe_client",
    "client_version": "3.2.0",
    "os": "windows",
    "arch": "amd64",
    "os_version": "10.0.26300",
    "version": "3.2.0",
    "terminal_emulator": "windows_terminal",
    "session_id": "<session id>",
    "call_type": "main_call",
    "call_source": "vibe_code",
    "host_kind": "local",
    "message_id": "user-turn-<32 hex>-1"
  }
}
```

`max_tokens` is the model's `maxTokens`: 128000 where the vendor publishes an
output cap, and a defensive 32000 where it does not (M-4,
`CATALOG[].maxOutput`). The `metadata` members above are the same values the
table in [The metadata block](#the-metadata-block) lists; nothing else is
added.

## Change checklist

When Mistral alters the Chat Completions schema, work through this list in
order. The first step produces the evidence; the rest keep the shape and the
ledger aligned.

1. Capture a CLI turn and an OMP turn through the proxy, then diff both body
   key sets and both metadata key sets against this document. The CLI is the
   reference for the key list, OMP for what the host adds.
2. Read the `422` body if anything is rejected: `loc ["body",<field>]` names
   the offending key exactly, and the type distinguishes a forbidden key from
   a bad value.
3. Classify each new field as static, per call, or per message. Static and per
   model values go to `vibeMetadata()`, the `headers` function, or
   `compat.extraBody` in `provider.ts`; per-call values go to
   `shapeRequestBody()` in `request.ts`; a field inside `messages` belongs to
   the strip step there, next to `reasoning_content`.
4. If the metadata gains or loses a key, update `vibeMetadata()` and, when the
   key is machine-identifying, the `MACHINE_FIELDS` list in `request.ts` so
   `MISTRAL_VIBE_PRIVACY=strict` still drops it.
5. If the reasoning field or an accepted level changes, update
   `CATALOG[].reasoning` in `provider.ts`; `thinkingFor()` and `effortMapOf()`
   follow, and no other file needs an edit.
6. If the client identity changes, re-measure before adopting it. Run one turn
   and compare the budget meters: `vibe_budget.usage_percentage` must move and
   `api_budget` must stay flat (B-5, [../billing.md](../billing.md)).
7. If OMP starts adding a different field, adjust the compat flags in
   `modelConfig()` rather than filtering the body after the fact; the flags are
   the supported path (O-11).
8. Record the new observation in [../findings.md](../findings.md) with a fresh
   identifier, update this document, then extend `tests/unit.test.ts`.

## Implementation map

- `extensions/lib/provider.ts`
  - `vibeMetadata()` — the static metadata block.
  - `terminalOf()`, `archOf()`, `platformOf()` — metadata spelling.
  - `SESSION_ID` — `x-affinity` and the last-resort session id.
  - `VIBE_VERSION` — `MISTRAL_VIBE_VERSION`, default `3.2.0`.
  - `createPlanProvider()` — provider name, API, base URL, and the `headers`
    function OMP resolves on every request.
  - `modelConfig()` — `compat` flags and `extraBody` per model.
  - `CATALOG`, `thinkingFor()`, `effortMapOf()` — levels and clamps.
  - `planSessionId()` — exported accessor for `SESSION_ID`.
- `extensions/lib/request.ts`
  - `shapeRequestBody()` — the per-request rewrite, including the
    `reasoning_content` strip.
  - `turnFieldsFor()` — the transcript classifier for `message_id` and
    `call_type`.
  - `isPlanRequest()` — the `client_name` guard.
  - `privacyMode()`, `MACHINE_FIELDS` — strict-mode field removal.
- `extensions/index.ts`
  - `pi.registerProvider()`, `pi.on("before_provider_request")` — the request
    path.
  - `pi.on("session_start")`, `pi.on("session_shutdown")` — status meter only.
  - `sessionIdOf()` — `ctx.sessionManager.getSessionId()` with a fallback.
- `extensions/lib/plan.ts`
  - `PLAN_PROVIDER_ID` — `mistral-vibe`, the credential key (O-15).
  - `PLAN_BASE_URL`, `planBaseUrl()`, `planHeaders()` — endpoint and tenant
    headers.
  - `loginPlan()` — the device grant and the `onAuth` instructions (O-16).
- `extensions/lib/http.ts`
  - `httpTimeoutMs()`, `boundedSignal()` — the deadline for outbound login,
    refresh and quota calls. Chat turns do not pass through it.
- `scripts/capture-proxy.ts` — the evidence tool; see
  [../guides/capture-proxy.md](../guides/capture-proxy.md).

## Verification

Unit level, no network and no credential:

```bash
bun test
```

The metadata and per-call tests are `requests carry the Vibe client identity
the seat is billed on`, `per-call shaping mirrors the CLI's message id and call
type` (which also asserts the `reasoning_content` strip), `the provider
resolves tenant headers per request`, `the thinking field follows the model's
own levels`, and `strict privacy drops the machine fingerprint only`.

Wire level, mock mode, which logs the request and answers without reaching
Mistral:

```bash
bun scripts/capture-proxy.ts &
MISTRAL_VIBE_BASE=http://127.0.0.1:8899/v1 omp -p 'reply ok' \
  --model mistral-vibe/mistral-large-4-0
jq -r 'select(.body.metadata) | (.body | keys_unsorted | join(","))' capture.log
jq -c 'select(.body.metadata) | .body.metadata' capture.log
```

The first `jq` prints the body key set; the second prints the metadata block.
Both are the evidence for the tables above, and neither contains a credential:
the proxy records `authorization` as its length only.

Seat-billed turn, forward mode. This spends the seat allowance:

```bash
CAPTURE_UPSTREAM=https://api.mistral.ai CAPTURE_LOG=capture.log \
  bun scripts/capture-proxy.ts &
MISTRAL_VIBE_BASE=http://127.0.0.1:8899/v1 omp -p 'reply ok' \
  --model mistral-vibe/mistral-large-4-0
```

A `422` in that log is a rejected key; the response body names it with
`loc ["body",<field>]` when the server supplies one. Keep capture logs local:
`CAPTURE_SSE=1` records answer text, only takes effect alongside
`CAPTURE_TIMING`, and must never be committed.
