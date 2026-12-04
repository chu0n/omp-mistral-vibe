# Session identity and cache affinity

The Vibe API bills and caches per request, but its client contract carries a
session identity inside every call: `metadata.session_id`, a turn-scoped
`message_id`, a `call_type`, and a cache hint. This document specifies what
those values mean on this API, how they map onto OMP's session id, how the turn
fields are classified from the outgoing transcript, why `x-affinity` cannot
follow the session, and what a different host must supply to reproduce the
arrangement. Statements carry ledger identifiers such as (S-1), resolved in
[../findings.md](../findings.md). The metadata block as a whole is tabulated in
[requests.md](requests.md); prices and cache rates in
[../pricing.md](../pricing.md).

## What `session_id` means on this API

`metadata.session_id` is a client-supplied label. On the CLI it equals the
persisted session id and the `x-affinity` header value, and it survives resume
(P-7). The API does not resolve the label to a server-side object: the
conversation travels in `messages`, which every request repeats, and the only
server-side state the identity can influence is the prompt cache, through
`prompt_cache_key` (P-17). Mistral ignores OMP's own `x-session-id` header
(P-6), so the metadata member is the only place the identity reaches upstream.

Consequences follow from that: a wrong `session_id` does not corrupt a
conversation, and a reused one does not merge two. It changes cache behaviour
and the shape of the billing evidence, nothing else.

## Mapping to OMP's session id

`ctx.sessionManager.getSessionId()` returns OMP's session id, which is stable
across resume and readable from both commands and request hooks (S-1). The
provider uses the value verbatim: `shapeRequestBody()` writes it as
`metadata.session_id` and as `prompt_cache_key`. When the accessor is absent or
throws, `sessionIdOf()` falls back to `planSessionId()`, the module-level
`SESSION_ID` that also serves as `x-affinity`.

The mapping is not the one the CLI implements. Three values that coincide on
the CLI diverge here:

| Value | CLI 3.2.0 | This provider |
|---|---|---|
| `metadata.session_id` | the persisted session id (P-7) | OMP's session id (S-1) |
| `x-affinity` | the same session id (P-7) | one UUID per process (P-18, O-20) |
| `prompt_cache_key` | not sent (P-17) | the session id (P-18) |

The metadata block also carries the machine spelling — `os`, `arch`,
`os_version`, `terminal_emulator` (P-10) — which, unlike the identity, is a
process constant and is what `MISTRAL_VIBE_PRIVACY=strict` removes.

## Resume and delete

Both are OMP-native. `extensions/index.ts` registers one provider, three hooks
and one command; nothing in the extension reads or writes OMP's session store,
and no child process holds state. Resume therefore restores OMP's session id
(S-1), and the metadata follows it because the id is read per request rather
than captured at registration. Delete removes OMP's record, and the provider
has nothing to clean up.

The turn fields cost nothing here either: they are recomputed from the
transcript on every request, so there is no in-memory counter to lose across a
restart. A resumed session reproduces the ids its turns had before, because the
derivation depends only on the session id and the transcript.

## `message_id`

The format is `user-turn-` followed by 32 hex characters and an index (P-8).
The provider does not store a counter; it derives both parts from the request
it is about to send:

```text
turns      = max(1, count of messages with role "user")
id         = sha256(session_id + ":" + turns)[0..32]
message_id = "user-turn-" + id + "-" + turns
```

| Transcript state | `message_id` | `call_type` |
|---|---|---|
| one user message | `user-turn-<32 hex>-1` | `main_call` |
| a tool result appended | unchanged | `secondary_call` |
| a second user message | `user-turn-<32 hex>-2` | `main_call` |
| a system message only | `user-turn-<32 hex>-1` | `secondary_call` |

The `max(1, …)` floor keeps a request whose transcript carries no user message
at index 1 rather than 0.

Two properties follow. The value is deterministic for a given session and
user-message count, so a retried request repeats its id instead of inventing a
new one. And the index is the transcript's own user count, not a stored
counter, so a transcript that loses user messages can reuse an earlier index:
compaction rewrites the history, and a later turn may derive a number that an
earlier turn already used. The CLI's sequence is reproduced while the
transcript grows append-only (P-8); it degrades gracefully rather than
identically once compaction edits it.

## `call_type`

The classifier is a single test on the last message:

| Last message role | `call_type` |
|---|---|
| `user` | `main_call` |
| `assistant` | `secondary_call` |
| `tool` | `secondary_call` |
| anything else, including none | `secondary_call` |

That reproduces the CLI's rule — first model call of a user turn is
`main_call`, tool round trips and compaction are `secondary_call` (P-9) —
without any turn state. The reason is measured, not stylistic: OMP's
`turn_start` fires for every model call rather than once per user turn, so a
two-call tool round trip opened two turns, produced two different `message_id`
values and reported `main_call` twice (S-2). Classifying the transcript
reproduces the CLI's sequence instead (S-3).

Compaction needs no special case. It runs outside the agent loop, carries no
marker of its own, and is classified from the transcript like any other call
(S-4). No compaction event is registered.

The classifier reads the outgoing `messages` array, not a copy: a trimmed or
re-summarised list would count a different number of user turns and produce a
different id (F-8).

## `x-affinity` is per process

OMP 19.4.1 has no `before_provider_headers` hook, but provider and model
`headers` may be a function that OMP awaits and resolves on every request
(O-6, O-20). That closes one problem and not the other: the tenant ids are read
after `/login`, but the resolver passes no session context, so the function
cannot see which session is asking (P-18). `x-affinity` is therefore one value
per process, generated once by `SESSION_ID` with `randomUUID()` and returned on
every call.

The CLI ties affinity to the session (P-7), and that behaviour remains out of
reach. Q-1 stays open for a hook that passes request context; until one exists,
every session served by a process shares an affinity value, while the tenant
headers follow a workspace change on their own schedule.

## `prompt_cache_key` as the substitute

Because the resolver passes no session context, the session identity is sent in
the body instead. `shapeRequestBody()` sets `prompt_cache_key` to the session id
on every request it shapes (P-18); unlike a header, the field is already per
request and needs no new capability from the host.

`prompt_cache_key` is a documented hint rather than a guarantee (P-17). The CLI
does not send it at all and relies on `x-affinity` for the same purpose, so this
is the one place where the provider's request shape deliberately differs from
the captured CLI request.

## Prompt cache behaviour and rates

The API caches a shared prefix automatically (P-16). A cached input token bills
at the `cacheRead` rate, which is a fraction of the input rate: 10 % for most
models, 20 % for GLM 5.3 Flash, and about 2 % for DeepSeek V4.1 Flash (P-16).
The provider carries those rates in `cost.cacheRead` so OMP's spend meter
reflects a hit; the numbers and their sources are in
[../pricing.md](../pricing.md).

Because the cache is prefix-based, a hit requires a common prefix with an
earlier request. A stable system prompt followed by an append-only transcript
qualifies; a request whose early messages changed, or the first request of a
session, starts cold. A two-turn session showed the effect directly: the first
turn read 0 cached tokens from 11 437 prompt tokens, the second read 11 264
cached tokens and sent only 266 fresh input tokens (P-21). Keeping one session's
turns together is therefore cheaper than interleaving two, which is the
practical reason the identity is worth carrying at all.

## Multiple sessions in one process

OMP can serve several sessions from one process, and the identity model has to
be read with that in mind.

| Property | Behaviour across sessions |
|---|---|
| `metadata.session_id` | distinct per session (S-1) |
| `prompt_cache_key` | distinct per session (P-18) |
| `x-affinity` | shared: one value per process (O-6, O-20) |
| `message_id`, `call_type` | derived per request from that request's transcript |
| tenant headers and credential | shared |

The classifier is stateless, so interleaved sessions cannot contaminate each
other's turn fields: each request is classified from its own `messages` array.
The shared affinity value is a cache concern rather than a correctness one —
interleaving two sessions lowers the hit rate for both, because neither
transcript is the other's prefix.

## What another host must provide

The technique ports to any harness that exposes three capabilities: a stable
session id on the request path, the outgoing body at rewrite time, and headers
that can be resolved per request. The right column names the OMP surface this
repository uses.

| Capability | OMP surface |
|---|---|
| A stable session id on the request path | `ctx.sessionManager.getSessionId()` |
| The outgoing body at rewrite time | `before_provider_request` payload |
| Headers resolved per request | the provider `headers` function (O-20) |

The session id fills `metadata.session_id` and the cache key. The outgoing body
is the classifier's only input. The header function carries the client shape
and re-reads the tenant after a login.

A host whose header resolver also receives the request or the session could put
affinity there. OMP's resolver passes no session context (O-20), so this shape
keeps affinity per process and puts the session in `prompt_cache_key` instead
(P-18).

Turn and compaction events are not on the list. A host that offers them does
not need them for this shape, and a host that fires a turn event per model call
must not use it as the boundary (S-2).

## Implementation map

- `extensions/index.ts`
  - `sessionIdOf()` — `ctx.sessionManager.getSessionId()`, falling back to
    `planSessionId()`.
  - `pi.on("before_provider_request")` — stamps the per-call fields.
  - `pi.on("session_start")`, `pi.on("session_shutdown")` — drive the status
    meter and clear its timer; they carry no request state.
  - `statusText()`, `doctorText()` — print the first eight characters of the
    session id, never the whole value.
- `extensions/lib/request.ts`
  - `shapeRequestBody()` — writes `session_id`, `prompt_cache_key`, the turn
    fields and the effort.
  - `turnFieldsFor()` — the transcript classifier for `message_id` and
    `call_type`.
- `extensions/lib/provider.ts`
  - `SESSION_ID` — the per-process affinity, a `randomUUID()`.
  - `planSessionId()` — accessor used when OMP gives no session context.
  - `createPlanProvider()` — the `headers` function that re-reads the tenant
    and returns `SESSION_ID` as `x-affinity` (O-20).
  - `vibeMetadata()` — the block the per-call fields are merged into.
- `extensions/lib/plan.ts` — `PLAN_PROVIDER_ID` (`mistral-vibe`),
  `planHeaders()` and `writeTenant()`, which the header function reads through
  `readTenant()`.

## Verification

Unit level, covering the classifier and the header function:

```bash
bun test
```

The relevant tests are `per-call shaping mirrors the CLI's message id and call
type` and `the provider resolves tenant headers per request`. The first covers
the classifier: a transcript ending in `user` yields `-1` and `main_call`, the
same turn after a tool result keeps the id and reports `secondary_call`, and a
second user message yields `-2`. The second writes a tenant cache, calls the
provider's `headers` function, and asserts that the tenant headers carry those
ids while `x-affinity` is one uuid. Because the function reads the cache on
every call, re-running it after a login is the manual check that the tenant
headers moved.

Wire level, through the capture proxy in mock mode; its setup is in
[../guides/capture-proxy.md](../guides/capture-proxy.md). The mock answers the
first request with a tool call, so one prompt yields a `main_call` and a
`secondary_call` that share a `message_id`:

```bash
bun scripts/capture-proxy.ts &
MISTRAL_VIBE_BASE=http://127.0.0.1:8899/v1 omp -p 'reply ok' \
  --model mistral-vibe/mistral-large-4-0
jq -r 'select(.body.metadata)
  | [.body.metadata.session_id, .body.metadata.message_id,
     .body.metadata.call_type] | @tsv' capture.log
```

A second prompt in the same session advances the index; a second session leaves
it at 1 while the two session-scoped values diverge:

```bash
jq -r 'select(.body) | .body.prompt_cache_key' capture.log | sort -u
jq -r 'select(.headers) | .headers["x-affinity"]' capture.log | sort -u | wc -l
```

The first command prints one cache key per session; the second prints `1`
because affinity is process-wide. Session state is also visible from OMP
without the proxy: start an OMP session and issue `/mistral-vibe status`. Its
third line contains `session <8 hex>`, the prefix of the id the metadata
carries.
