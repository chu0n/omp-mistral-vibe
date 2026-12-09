# The Vibe wire contract

Every model call this project makes is one HTTP request to Mistral's Chat
Completions endpoint, shaped to match what the official Vibe client sends. This
page specifies that request and its response as one contract: the endpoint, the
headers that decide authentication and billing, the body key set, the metadata
block and turn identity, session identity, the prompt cache, and the stream that
comes back.

Provenance is stated where it matters. The key set, the metadata block, and the
stream shapes were captured from Vibe CLI 3.2.1 against `https://api.mistral.ai/v1`.
Details marked as host behavior belong to OMP and are listed in [omp.md](omp.md).
Which allowance a request reaches is measured in
[evidence.md](evidence.md#r1-billing-attribution); prices and ladders in
[models.md](models.md).

## Endpoint and method

One `POST {base}/chat/completions` per model call, sent with
`accept: text/event-stream`. The response is a Server-Sent Events stream. A tool
round trip is a second request to the same path, not a continuation of the first.

| Property | Value |
|---|---|
| Method | `POST` |
| Path | `/chat/completions`, relative to the base |
| Default base | `https://api.mistral.ai/v1` |
| Base override | `MISTRAL_VIBE_BASE`, read once at registration |
| `accept` | `text/event-stream` |
| Response | One SSE stream per call |

The base override exists for the capture proxy. It changes the host, never the
path or the body. A host that renames the endpoint also changes which server
answers, and with it the strictness of the request schema.

## Headers

Two independent requirements ride on the same request.

Authentication: a Vibe API key minted by browser sign-in or pasted by the user is
the bearer and needs no tenant headers. The experimental OIDC fallback uses the id
token instead, accepted only when the request also names the tenant; without the
tenant headers that token is rejected with `401 Invalid API Key`.

Billing: the Vibe client shape is the measured seat marker; without it the same
token, tenant, and endpoint bill the API allowance. Mistral's published policy
assigns non-Mistral third-party harness usage to the API monthly allowance, so
treat the seat result as measured behavior, not a guarantee.

| Header | Purpose | Value |
|---|---|---|
| `authorization` | Authentication | `Bearer <Vibe API key>`, or `Bearer <OIDC id token>` for the fallback |
| `x-external-organization-id` | Authentication (OIDC only) | The organization id |
| `x-external-workspace-id` | Authentication (OIDC only) | The workspace id |
| `user-agent` | Measured seat marker | `mistral-client-python/Mistral-Vibe/<version>` |
| `x-affinity` | Cache affinity | The host session id, stable across resume |
| `x-session-id` | None | The host session id; the API ignores it |

`authorization` is added by the host from its credential store, not by the
extension. Transport headers such as `content-type` and `content-length` belong to
the host's HTTP client and are not part of this contract.

Provider headers carry the Vibe user agent and the request's session affinity. The
provider-scoped stream adds tenant headers only from the exact selected request
key's explicit binding, removing stale model/caller tenant copies first. Plain
keys carry no tenant. Authorization and stream parsing remain the native adapter's
responsibility.

The request reproduces four Vibe identity fields: `client_name`, `call_source`,
the user agent, and `x-affinity`. Only `call_source` was independently isolated
in the dated control: adding it moved a request from `402` to the seat while the
API meter stayed flat. The user agent and affinity were not ablated separately,
so their individual necessity is inferred from the client capture, not measured.
This is measured behavior, not a routing guarantee.

### Credential sources

Three credentials reach the same bearer position.

Browser sign-in uses the console PKCE flow and stores the minted Vibe API key. The
key is long-lived and needs no refresh. Manual API-key sign-in accepts the same
kind of key and validates it before storing. Both are refused when the budget
endpoint returns no positive `vibe_budget`, because the seat cannot be confirmed.
The gate checks budget visibility, not key type or future routing.

The experimental device grant stores the OIDC id token and its refresh token. The
API accepts that token directly when the request names the tenant; it lives about
fifteen minutes and is rotated before it expires. The refresh POST is
single-attempt; see [Porting checklist](#porting-checklist) and
[diagnostics.md](diagnostics.md#timeouts-and-retry-rules).

## Body allowlist

The client sends exactly these keys:

```text
model, messages, temperature: 1, stream, metadata, tools,
parallel_tool_calls, reasoning_effort
```

| Key | Value | Note |
|---|---|---|
| `model` | Wire id, for example `mistral-large-4-0` | The `mistral-vibe/` prefix stays on the host side |
| `messages` | The transcript | `system`, `user`, `assistant`, `tool` |
| `temperature` | `1` | Fixed; the client sends it on every call |
| `stream` | `true` | SSE response |
| `metadata` | The client block | See below |
| `tools` | Tool definitions | Present when tools ride along |
| `parallel_tool_calls` | `true` | Only when tools ride along |
| `reasoning_effort` | Per model | The only reasoning field the API accepts |

The client sends no implicit `max_tokens`, no `stream_options`, no
`prompt_cache_key`, and no `store`. An explicit caller `maxTokens` is the only cap
that survives.

### What the host adds

| Field | Added by the host | Accepted | Handling |
|---|---|---|---|
| `stream_options.include_usage` | Yes | Yes | Removed before the wire; usage still arrives |
| `max_tokens` | Host mapping of `maxTokens` | Yes | Cleared for planning budgets; a published cap or explicit caller value survives |
| `prompt_cache_key` | Yes, under native cache policy | Yes | Removed; affinity carries the session |
| `store: false` | Yes, for unrecognised hosts | No, `422` | `supportsStore: false` suppresses it |
| `x-session-id` | Header | Ignored | Left in place |

### What the API rejects

The body schema is strict. An unknown key fails the whole request with `422`
before any token is generated, and no SSE bytes are produced.

| Field | Location | Handling |
|---|---|---|
| `store` | Body | Compat flag suppresses it |
| `thinking` | Body | Deleted on every shaped request |
| `reasoning_content` | Inside assistant messages | Deleted from every message |

`reasoning_content` is the least obvious. The API's assistant schema is
`content`, `prefix`, `role`, and `tool_calls`; it has no `reasoning_content`. A
host can emit that OpenAI field when it replays a transcript from another
provider, and the API then rejects the whole turn. Deleting it is safe because
replayed reasoning travels inside `content` as a typed thinking part carrying its
`signature`.

### How a body is shaped

The extension wraps provider dispatch, composes caller `onPayload`, then shapes the
resulting prepared payload last. It edits only fields it owns:

```text
metadata         = { ...body.metadata, ...turn_fields, session_id }
body             = { ...body, metadata }   // native cache policy unchanged
temperature      = 1 when the host left it unset
delete body.thinking
delete every messages[].reasoning_content
reasoning_effort = clamp to the active row's ladder; omit when undefined
```

The wrapper applies only to `mistral-vibe`, not the API globally. The shaper
retains its `metadata.client_name === "vibe_client"` guard, and the plan billing
block is snapshotted before caller hooks so a replacement payload cannot erase
`client_name`/`call_source`. Effort comes from the prepared request, never an
unrelated session picker.

The standalone proxy rebuilds from an allowlist instead, because it receives
arbitrary client bodies from four dialects. Unknown client fields are dropped and
reported by name at debug level rather than forwarded into a strict schema. Both
components end up with the same key set; the difference is which side owns the
removal.

## Metadata and turn identity

The metadata block is the billing signal. Most of it is identical for the whole
process; three members vary per call. Captured shape, with the session and the
message id redacted:

```json
{
  "agent_entrypoint": "cli",
  "agent_version": "3.2.1",
  "client_name": "vibe_client",
  "client_version": "3.2.1",
  "os": "windows",
  "arch": "amd64",
  "os_version": "10.0.26300",
  "version": "3.2.1",
  "terminal_emulator": "windows_terminal",
  "session_id": "<session id>",
  "call_type": "main_call",
  "call_source": "vibe_code",
  "host_kind": "local",
  "message_id": "user-turn-<32 hex>-1"
}
```

| Key | Value | Producer |
|---|---|---|
| `agent_entrypoint` | `cli` | Constant |
| `agent_version` | Version to claim, default `3.2.1` | `MISTRAL_VIBE_VERSION` |
| `client_name` | `vibe_client` | Constant, billing marker and the shaper's guard |
| `client_version` | Same as `agent_version` | Derived |
| `os` | `windows` for `win32`, else the platform name | Derived from the process |
| `arch` | `amd64` for `x64`, `386` for `ia32` | Derived from the process |
| `os_version` | Platform release, for example `10.0.26300` | Derived from the process |
| `version` | Same as `agent_version` | Derived |
| `terminal_emulator` | Detected terminal, else `unknown` | Derived from the environment |
| `session_id` | The host session id | Per request |
| `call_type` | `main_call` or `secondary_call` | Per request |
| `call_source` | `vibe_code` | Constant, billing marker |
| `host_kind` | `local` | Constant |
| `message_id` | `user-turn-<32 hex>-<n>` | Per request |

`terminal_emulator` resolves in a fixed order from the environment using the same
names the client uses: Windows Terminal, JetBrains, kitty, WezTerm, Ghostty,
Alacritty, then `TERM_PROGRAM` values for VS Code, iTerm2, Apple Terminal, Hyper,
and Cursor. Anything else is `unknown`.

### `call_source` and the allowance

`metadata.call_source` is the marker measured most directly. In the dated
controls, a non-empty `call_source` attributed the turn to the Vibe seat; removing
it billed the API allowance.

On 2026-12-04, with the account's API allowance already at 100 percent, the
identical request without `call_source` returned `402`, and with `call_source`
returned `200`. The seat meter moved and the API meter stayed at 100 percent.

Mistral's [subscription documentation](https://docs.mistral.ai/admin/billing-usage/subscriptions)
and the [2026-11-23 notice](https://www.reddit.com/r/MistralAI/comments/1y3nr3a/vibe_update_vibe_allowance_changes/)
assign third-party harness usage to the API allowance; ACP with Mistral's own
harness is the accepted exception. Record this as measured behavior of the current
deployment and a vendor-policy risk, not as a guarantee. Re-measure both meters
after any vendor notice; the procedure is in
[diagnostics.md](diagnostics.md#billing-diagnosis).

### Turn identity

The first model call of a user turn is `main_call`; tool round trips and compaction
are `secondary_call`. Both values derive from the request about to be sent, with
no stored turn state:

```text
turns      = max(1, count of messages with role "user")
message_id = "user-turn-" + sha256(session_id + ":" + turns)[0..32] + "-" + turns
call_type  = last message role is "user" ? "main_call" : "secondary_call"
```

| Transcript shape | `message_id` | `call_type` |
|---|---|---|
| Ends with a `user` message, N user messages | New id for N | `main_call` |
| Ends with `assistant` or `tool`, same N | Unchanged | `secondary_call` |
| A new `user` message arrives, N + 1 | New id | `main_call` |
| A system message only | Index 1 | `secondary_call` |

The value is deterministic for a given session and user-message count, so a retried
request repeats its id. The index is the transcript's own count, so a transcript
that loses user messages can reuse an earlier index; compaction rewrites history.
The classifier must read the outgoing array itself; a trimmed or re-summarised
list yields the wrong count.

Why the transcript and not an event: the host fires its turn-start event once per
model call, so a two-call tool round trip opens two turns and reports `main_call`
twice. Counting user messages reproduces the client's sequence instead. Compaction
needs no special case; it runs outside the agent loop, carries no marker, and is
classified like any other secondary call.

### Machine fields and privacy

The four machine fields — `os`, `arch`, `os_version`, `terminal_emulator` — are a
process fingerprint rather than an identity. `MISTRAL_VIBE_PRIVACY=strict` removes
those four and keeps everything else, including the billing keys. Removing the
billing keys removes the measured seat marker; Mistral's published policy already
assigns third-party harness usage to the API allowance.

## Session identity

`metadata.session_id` is a client-supplied label. The API does not resolve it to a
server-side object: the conversation travels in `messages`, which every request
repeats. The label describes the session; `x-affinity` is the value that keeps
cache routing stable across a resume.

The consequences are plain: a wrong session id does not corrupt a conversation,
and a reused one does not merge two. It changes cache behavior and the shape of
the billing evidence, nothing else.

The provider stream uses the host session id for `metadata.session_id` and
`x-affinity`, falling back to its process identity only when no session id is
available. It sends no `prompt_cache_key`. A resumed session therefore keeps the
same affinity, matching Vibe 3.2.1. Vibe's headless mode names itself
`vibe_programmatic`; the extension uses the interactive `vibe_client`, which is
the mode OMP runs. `call_source` is the measured billing marker in both. The proxy
derives its conversation identity from a client session header,
`metadata.session_id`, or a hash of the first messages.

## Prompt cache

The API caches a shared prefix automatically. A cached input token bills at the
cache-read rate, a fraction of the input rate: about ten percent for most models,
twenty percent for GLM 5.3 Flash, and roughly two percent for DeepSeek V4.1 Flash.
The extension carries those rates in each model's cost block so the host's spend
display reflects a hit.

Because the cache is prefix-based, a hit needs a common prefix with an earlier
request. A stable system prompt followed by an append-only transcript qualifies; a
changed early message, or the first request of a session, starts cold. A two-turn
session showed the effect directly: the first turn read 0 cached tokens from
11 437 prompt tokens, the second read 11 264 cached tokens and sent 266 fresh input
tokens.

The cache key is affinity, not a request-body hint. The shaper removes
`prompt_cache_key`, and Vibe 3.2.1 sends no such field either. Native explicit
cache keys and `cacheRetention: "none"` still govern the host's own caching; the
provider does not override them.

## SSE framing

The response is `text/event-stream`. Each event is one `data: ` line followed by a
blank line; the payload is one JSON chunk on that line. The stream ends with a
`data: [DONE]` event and no JSON after it.

```text
data: <one JSON chunk>

data: <one JSON chunk>

data: [DONE]

```

A call produces one stream, and one stream carries one assistant message. There is
no resume, no sequence number, and no keep-alive event. Silence is the only idle
signal, which is why the timeout below matters.

The envelope is OpenAI-compatible: `id`, `object`, `created`, `model`, and a
`choices` array whose single entry holds `index`, `delta`, and `finish_reason`.
For example, one reasoning chunk with the JSON pretty-printed:

```json
{
  "id": "<chunk id>",
  "object": "chat.completion.chunk",
  "created": 0,
  "model": "mistral-large-4-0",
  "choices": [
    {
      "index": 0,
      "delta": {
        "content": [
          {
            "type": "thinking",
            "thinking": [{ "type": "text", "text": "The user wants" }],
            "closed": true
          }
        ]
      },
      "finish_reason": null
    }
  ]
}
```

## Typed content parts

`delta.content` starts as a list of typed parts and ends as a plain string. Three
phases follow one another inside a single stream, and a client has to accept both
shapes.

| Phase | `delta.content` | What arrives |
|---|---|---|
| Reasoning | List | One or more `thinking` parts |
| Transition | List | The last thinking part closes; a text part opens the answer |
| Answer | String | The rest of the answer text, unframed |

| Part type | Fields | Carries |
|---|---|---|
| `thinking` | `type`, `thinking`, `closed` | Reasoning text |
| `text` | `type`, `text` | Answer text |

Four properties follow, and each one breaks a naive client:

- The reasoning text is nested one level below the part. A part holds a list of
  text fragments, so a consumer that reads `part.text` sees nothing.
- `closed` marks a finished reasoning block. It is part of the part, not a
  separate event, and it signals the transition.
- The transition chunk can carry a closed thinking part and an opening text part
  together. Iterate the list instead of taking its first element.
- The answer phase is a bare string. A consumer that only handles arrays drops the
  answer; one that only handles strings drops the reasoning.

One hosted GLM model keeps returning a list until the text phase, so a client can
assume neither that the mixed transition chunk always appears nor that a string
cannot arrive earlier.

Replay mirrors this. A host can store reasoning and send it back on a later
request, but not as OpenAI's `reasoning_content`. The accepted form is a thinking
part inside `content` carrying its `signature`.

A client written against OpenAI's string `delta.content` sees a list first and
either drops it or renders an object placeholder. That is the failure the compat
flag in [omp.md](omp.md#thinking) exists to prevent.

## Finish reason, usage, and end of stream

| Signal | Form | Meaning |
|---|---|---|
| `finish_reason` | `stop` or `tool_calls` on the last choice chunk | Why generation ended |
| Usage chunk | A final chunk carrying `usage` | Token counts for the call |
| `[DONE]` | `data: [DONE]` | No further events on this connection |

`finish_reason` is `null` on every chunk that carries content and takes its value
on the last chunk of the choice. `model_length` maps to a `length` stop on OMP
`19.4.8` and newer; older hosts reported it as a provider error. A `tool_calls`
finish is what produces the second HTTP request of a turn.

Mistral sends usage without `stream_options`; a first turn reports
`cached_tokens: 0`. The closing chunk carries `prompt_tokens`, `completion_tokens`,
`prompt_tokens_details.cached_tokens`, and
`completion_tokens_details.reasoning_tokens`. A mock can attach usage to the
finish chunk instead, so a client stops on `[DONE]` and tolerates usage either on
the finish chunk or on a chunk of its own.

Metering does not depend on the usage chunk. The seat and API meters are read from
the budget endpoint; usage describes the call, not the allowance.

### Proxy failure and Responses tool-call boundaries

The standalone proxy treats a non-null upstream SSE error envelope as failure,
even with HTTP `200`. It stops translation before later finish or `[DONE]` chunks.
Chat and legacy failures close without `[DONE]`; Responses omits
`response.completed`, and Anthropic omits `message_stop`. Streaming clients keep
text already received; buffered clients receive `502`, not a partial success.

Responses tool calls accumulate name and argument fragments until terminal close
because Chat has no name-complete marker. The adapter then emits the added item
with its complete name before argument delta/done and item-done events. Ordinary
text continues to stream. Output indexes are assigned when an item is published,
so the terminal `response.output` keeps the same positions as streamed added
items even when a tool precedes text or reasoning upstream.

For non-OK HTTP responses, the proxy retains the request deadline during the
capped error-body read. Expiry preserves upstream HTTP classification and
`Retry-After`, and does not trigger another upstream attempt. These local
contract rules are recorded in
[evidence.md](evidence.md#r14-standalone-proxy).

## Streaming timeout

The host bounds a silent stream through `providers.streamIdleTimeoutSeconds`. The
default `-1` defers to provider and environment defaults, `0` disables the
watchdog, and `PI_STREAM_IDLE_TIMEOUT_MS` and `PI_OPENAI_STREAM_IDLE_TIMEOUT_MS`
are process overrides. Extensions cannot write settings.

The effective value under the default is not measured, so treat the setting as a
bound rather than a known number. Measured inter-chunk gaps on a live turn were 2
to 26 milliseconds, more than three orders of magnitude below any plausible
watchdog value. A silent stream is therefore a fault, not a slow model, and a
shorter bound turns a long hang into a faster retry. `120` seconds is a safe
explicit value. When the watchdog fires, the host aborts the attempt and retries,
so the user sees a restart rather than a permanent hang.

Captured responses carried no `content-encoding`, so the stream is not compressed.
One proxied turn produced a decode error in the host while the upstream log showed
no encoding and the answer still arrived; the cause is unproven. Retry, and keep
the capture proxy off production traffic.

## Minimal request

The smallest body this project sends on a first turn, redacted. `tools` is omitted
and the response is not shown.

```json
{
  "model": "mistral-large-4-0",
  "messages": [
    { "role": "system", "content": "<system prompt>" },
    { "role": "user", "content": "reply ok" }
  ],
  "temperature": 1,
  "stream": true,
  "reasoning_effort": "high",
  "metadata": {
    "agent_entrypoint": "cli",
    "agent_version": "3.2.1",
    "client_name": "vibe_client",
    "client_version": "3.2.1",
    "os": "windows",
    "arch": "amd64",
    "os_version": "10.0.26300",
    "version": "3.2.1",
    "terminal_emulator": "windows_terminal",
    "session_id": "<host session id>",
    "call_type": "main_call",
    "call_source": "vibe_code",
    "host_kind": "local",
    "message_id": "user-turn-<32 hex>-1"
  }
}
```

No implicit `max_tokens` is sent, including on rows with a published vendor
maximum. The 32 000 reviewed budget and the unreviewed `null` value are planning
values only. An explicit caller limit survives, and hook replacements still win.
The metadata members are exactly the values tabulated above; nothing else is
added.

## Porting checklist

For a harness other than OMP, the request is still the contract. A short
checklist, with the detail above as the reference:

1. **Credential store and risk gate.** Prefer the host's store; never write a token
   into a project tree. Ask for an explicit acknowledgement before any browser or
   network action, and validate a key against the budget endpoint before storing
   it.
2. **Session-aware headers.** Send the Vibe user agent, `x-affinity` from the host
   session id, and tenant headers only from the selected credential's explicit
   binding. A host that resolves headers per request reflects a login without a
   restart; one that resolves them once needs a restart.
3. **Final payload seam.** Per-call `metadata`, `reasoning_effort`, `temperature`,
   and the removal of host-added fields need a hook after the host builds its body.
   A static body freezes `message_id` and `call_type`.
4. **Typed parts.** Accept a list and a string in `delta.content`. A host that
   concatenates `content` as strings loses or mangles reasoning.
5. **Dynamic membership.** Fetch the seat catalogue for the resolved credential and
   keep an identity-scoped last-good cache. Reviewed prices and output policy are
   separate enrichment; an unreviewed id is included with zero rates and no wire
   cap. The `/model-catalog?surface=vibe-code` endpoint is a Vibe implementation
   interface, not a published public API contract; keep the reviewed fallback.
6. **Token-rotation ordering.** The refresh token is single-use. Either resolve the
   tenant before spending it (as the extension does) or persist the rotated pair
   before the tenant lookup (as the proxy does). Never replay a rotating POST after
   an ambiguous result.
7. **Safe meter verification.** One short shaped turn with both meters read in a
   quiet window before and after. A seat increase with an unchanged API meter is
   consistent with seat billing; movement during the baseline, both meters moving,
   or a reset-window change is inconclusive. Do not ablate a shape field on an
   account whose API credit is not expendable.

## Re-verifying the contract

When the vendor changes the schema, the order below produces evidence before it
produces an edit.

1. Capture one client turn and one turn from this project, then diff both body key
   sets and both metadata key sets against this page. The client is the reference
   for the key list; the host is the reference for what it adds.
2. Read the `422` body if anything is rejected. `loc ["body", <field>]` names the
   offending key, and the error type distinguishes a forbidden key from a bad
   value.
3. Classify each new field as static, per model, per call, or per message. Static
   and per-model values belong in the provider registration; per-call values belong
   in the shaper; a field inside `messages` belongs next to the
   `reasoning_content` strip.
4. If metadata gains or loses a key, update the block and, when the key identifies
   the machine, the strict-privacy list.
5. If the reasoning field or an accepted level changes, update the catalogue. The
   clamp and the picker map follow from it.
6. If the client identity changes, re-measure before adopting it: run one turn in
   a quiet window and compare both meters. A single run is evidence, not proof of
   future routing.
7. If the host starts adding a field, adjust the compat flags rather than filtering
   the body afterwards. The flags are the supported path.

The capture tool records `authorization` as a length only, replaces tenant headers
with a placeholder, and needs an explicit opt-in to record answer text. Commands
are in [CONTRIBUTING.md](../CONTRIBUTING.md#capture-workflow); the evidence rules
are in [evidence.md](evidence.md).
