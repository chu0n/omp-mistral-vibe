# The OMP extension surface this provider uses

This document records the parts of Oh My Pi (OMP) that an extension provider can
depend on, as exercised by this provider: what `registerProvider` accepts, which
events carry useful data, what the command context exposes, and where the
surface stops. Findings are cited from the [evidence ledger](../findings.md) as
(O-1) to (O-20); wire facts carry their own ids (P-, R-, M-, S-, B-, F-), and
CLI-local observations carry C- ids.

The reference build is OMP 19.4.1, checked against the shipped binary and its
embedded JavaScript, with the pi 1.7.0 type definitions installed beside it.
OMP's runtime behaviour is the contract; those type definitions are not (O-2,
O-6). The release policy derived from this surface is in
[compatibility.md](compatibility.md).

## Registration

An extension registers one provider record under an id of its own:

```ts
pi.registerProvider("mistral-vibe", {
  name: "Mistral Vibe",
  api: "openai-completions",
  baseUrl: "https://api.mistral.ai/v1",
  headers: () => ({ /* resolved per request, see Headers */ }),
  models: [ /* one record per model, see the projection table */ ],
  oauth: { name, login, refreshToken },
});
```

| Field | Role |
|---|---|
| `name` | Display name in OMP's pickers and login list. |
| `api` | Adapter id: `openai-completions`, the adapter that honours the compat keys below (O-11). |
| `baseUrl` | Endpoint base, read once at registration from `MISTRAL_VIBE_BASE`, default `https://api.mistral.ai/v1`. |
| `headers` | Headers for every request: a plain object or a function, with a function awaited on each request (O-6, O-20). |
| `models` | Model records, each projected; see below. |
| `oauth.login` | Device-grant handler for `omp login mistral-vibe` and `/login`. |
| `oauth.refreshToken` | Refresh handler, called as `(credentials, signal)`. |

The handler signatures are not plain. OMP 19.4.1 calls `login` as
`(providerId, callbacks)`, while a host that passes only callbacks is also
tolerated (`extensions/lib/provider.ts`); `refreshToken` may receive a
refresh-context string such as `"auth-recovery"` in its third argument slot,
which the provider ignores unless it is a function
(`extensions/lib/plan.ts`).

### Provider ids and credentials

Provider ids may contain hyphens: `mistral-vibe` registers and resolves like
any other id (O-15). Credentials are keyed by the exact id, so the id is part
of the persisted state, not a display detail. After a rename the old key is
left unread: a credential stored under the previous id is not picked up, and
no supported read path migrates it. One `/login` against the new id is the
remedy (O-15). For a port, choose the id once, and treat a later change as a
sign-in event rather than a refactor.

### Login prompt rendering

OMP renders `onAuth({ url, instructions })` as a copyable code row only when the
instructions match `^(.*\bcode:?\s+)([A-Za-z0-9][A-Za-z0-9-]{3,})\s*$` with a
lowercase `code` (O-16). A match shows the code row and the URL; no match prints
the whole instructions paragraph. `launchUrl` adds a second "local shortcut"
line, so it is omitted. This provider therefore sends exactly
`Enter code: <code>` alongside the verification URL (`extensions/lib/plan.ts`).

### Custom login rows

OMP 19.4.3's `OAuthController` has no `onSelect`, so a login flow cannot open a
second in-dialog method picker. `getOAuthProviders()` also drops `loginGroup`
from extension providers; only built-ins get a catalog group. A provider that
offers two methods registers two OAuth ids and puts
`storeCredentialsAs: "<model-provider>"` on the alias, so both write the
credential the model provider reads (O-25). To render one nested group,
`extensions/lib/login-group.ts` adds a non-enumerable `Object.prototype` getter
for `loginGroup` that returns a group only for those two ids (O-24). The clean
upstream fix is for the custom-provider mapping in `getOAuthProviders()` to copy
`loginGroup` when present.

`OAuthPrompt` masks a TUI field with `secret: true`; the older `type: "secret"`
field is ignored. The terminal `omp login` readline path does not mask
(`login-dialog.tsx`, `oauth-terminal.ts`).

### Risk acknowledgement

OMP has a native risk gate, but it is catalogue-only: a built-in provider's
`loginWarning` string adds `(at your own risk)` to its name and makes
`OAuthController.login()` ask `⚠ <name>: use at your own risk` with
`placeholder: "yes"` and `riskAcknowledgement: true` before calling the
provider's `login()` (O-26). An extension provider lives in the custom registry,
and `loginRiskWarning()` returns `undefined` for it, so the plugin sends the
same prompt itself from the shared `loginPlan()` path. The flag matters beyond
styling: OMP's RPC login path rejects a prompt before `onAuth` unless
`riskAcknowledgement` is true, and it still rejects `secret` prompts there
(`packages/coding-agent/src/rpc`). Nothing is opened or fetched before the
answer is `yes`; any other answer throws and stores no credential.

`registerProvider` projects each model through an internal allowlist, so
**keys outside the projection are dropped silently** (O-1). There is no
warning, no event, and no registration error: a misspelled key or a key copied
from the pi type definitions simply has no effect, and the only symptom is
missing behaviour (a picker level that never appears, a header that never
arrives, a price that renders as free). Every key not listed in the
next table is unsupported until a capture proves otherwise.

## Model keys the projection accepts

| Key | Effect | Used here |
|---|---|---|
| `id` | Wire model id, sent as `model`, and the suffix of the addressable name `mistral-vibe/<id>`. | Yes, six ids (M-1). |
| `name` | Display label in the picker and the model detail panel. | Yes, catalogue names. |
| `input` | Accepted modalities; `["text", "image"]` marks a vision model. | Yes, per the vision flag (M-1). |
| `cost` | Four USD-per-million rates: `input`, `output`, `cacheRead`, `cacheWrite`; drives the label (O-5, M-2). | Yes; `cacheWrite` is `0`, there being no cache-write fee (M-3). |
| `contextWindow` | Context budget OMP plans against. | Yes (M-5). |
| `maxTokens` | Output cap, requested through the field named by `compat.maxTokensField` (P-4). | Yes: 128000 where published, a defensive 32000 otherwise (M-4). |
| `reasoning` | Capability flag carried on the model record. | Yes, `true` on all six; the ladder comes from `thinking.efforts` (O-3). |
| `thinking.mode` | Selects the effort ladder; must be `"effort"`. | Yes. |
| `thinking.efforts` | Levels the picker offers for this model (O-3). | Yes, per model, with `none` filtered out ([reasoning](../reasoning.md)). |
| `thinking.effortMap` | Level-to-wire-value resolution applied by OMP (O-3, R-7). | Yes, built by `effortMapOf()`. |
| `headers` (per model) | Headers for this model's requests; object or function, resolved per request (O-6, O-20). | Not set; the provider-level function covers it. |
| `compat.thinkingFormat` | `"openai"` sends `reasoning_effort` instead of a `thinking` field (O-11). | Yes, `"openai"`. |
| `compat.supportsReasoningEffort` | Declares that the endpoint accepts the effort field (`extensions/lib/provider.ts`). | Yes, `true`. |
| `compat.maxTokensField` | Names the body field carrying the cap: `"max_tokens"` (O-11). | Yes. |
| `compat.supportsStore` | `false` suppresses the `store: false` OMP adds for unknown hosts (O-11). | Yes, `false`; the API rejects `store` with a 422 (P-3, P-4). |
| `compat.mistralReasoningContentParts` | Enables parsing of typed thinking content parts (O-12); undocumented, present since v18.14.0 (P-14). | Yes, `true`; without it thinking text is dropped (F-5). |
| `compat.extraBody` | Static body fields merged into every request for this provider. | Yes: `metadata` and `parallel_tool_calls` (`extensions/lib/provider.ts`). |
| `compat.reasoningEffortMap` | Level map read before `thinking.effortMap` (O-3, R-7). | Declared, not populated; the ladder lives in `thinking.effortMap`. |

### Keys that do nothing here

| Key | Reality |
|---|---|
| `thinkingLevelMap` | pi-only. Zero occurrences in the OMP 19.4.1 binary and no mention in OMP's documentation (O-2). |
| `before_provider_headers` | pi-only hook, absent from OMP 19.4.1; the supported route is a `headers` function (O-6, O-20). |
| `samplingParams` | Not whitelisted, so it is dropped like any other unknown key (O-4). |
| `pricingStatus` | Catalogue-only; never copied onto an extension model (O-5). |

## Thinking

Three mechanisms exist, and they resolve in a fixed order:

1. `compat.reasoningEffortMap` — first precedence when OMP resolves a level
   (O-3, R-7).
2. `thinking.effortMap` — second precedence, and the map this provider
   populates (O-3).
3. A per-call rewrite in `before_provider_request`, which clamps to the model's
   own accepted levels before the body leaves OMP
   (`extensions/lib/request.ts`, R-7).

The model-level `thinking` object is the real OMP key: `mode: "effort"`, the
offered `efforts`, and the `effortMap` (O-3). `thinkingLevelMap` is a pi key
with no OMP implementation (O-2); its presence in the installed type
definitions (see [the type-definition trap](#the-pi-170-type-definition-trap))
is the usual reason a port sets a key that is silently discarded.

The map matters because the accepted ladder differs per model (R-1 to R-5)
while OMP's picker can offer wider levels. Mapping `minimal` to a model's
lowest level and `xhigh`/`max` to its highest keeps an out-of-range pick from
becoming a rejected request. The third mechanism is the safety net for
anything the picker produces that the maps did not cover.

Two wire-level properties decide whether the rendered text survives:

- `delta.content` changes shape mid-stream: typed thinking parts first, then a
  mixed list that closes the reasoning and starts the text, then a plain string
  for the answer. GLM returns a list until the text phase. A client, and any
  proxy in front of it, must accept both a list and a string (P-23).
- Mistral's assistant message schema has `content`, `prefix`, `role` and
  `tool_calls`; it has no `reasoning_content`, and the API answers
  `422 extra_forbidden` if that OpenAI field appears when a transcript is
  replayed. OMP can emit it, so the request shaper deletes it from every
  outgoing message (P-22). Reasoning replay uses a `ThinkChunk` inside
  `content`, plus `signature` (P-22).

The Vibe CLI can rename the reasoning field it reads (`reasoning_field_name`,
default `reasoning_content`) and can set sampling values per model row (C-5).
That is CLI-local configuration: it neither changes Mistral's schema nor the
field this provider sends, which is `reasoning_effort` (P-5, R-6).

## Pricing label

`pricingStatus` is read from the model catalogue only and is never copied for
an extension model (O-5). The label is derived from `cost` alone: OMP prints
**free** when every rate is zero, and `$in/out` otherwise (M-2). Non-zero list
prices in `CATALOG` are therefore the only way to stop a paid model from
rendering as free; the free-tier id is the single zero-priced entry (M-3, F-7).
The resulting figure is what the same tokens would cost on the API, not the
subscription charge ([pricing](../pricing.md)).

## Events

| Event | When it fires | Payload | Used here |
|---|---|---|---|
| `before_provider_request` | Before a request is sent | Mutable payload; the return value replaces the body (O-7) | Yes; the only request-shaping handler (`extensions/index.ts`). |
| `after_provider_response` | Once, at the response-headers stage of a 2xx | `status`, headers, `requestId`, `metadata`; no usage, body or error (O-17) | No. |
| `session_start` | When a session opens | Event payload unused; the context carries `hasUI`, `ui.setStatus` and `setInterval` (O-18) | Yes; paints the seat meter and starts a ten-minute timer (`extensions/index.ts`). |
| `session_shutdown` | When the session ends | Context only | Yes; clears that timer (O-18). |
| `turn_end` | When a turn settles | Boundary state; context only here | Yes; repaints the bar from cached meters so the context figure follows the transcript (O-22). |
| `turn_start` | **Every model call**, not once per user turn | `{ turnIndex, timestamp }` (O-8) | No; the cadence splits one user turn (S-2). |
| `session_before_compact` | Before compaction runs | Timing is the signal; payload not inspected (O-8) | No; compaction is classified from the transcript (S-4). |

Payload notes that shaped the implementation:

- `messages` is the turn context. The request hook derives both per-call fields
  from the outgoing array, so no event state is required (S-3).
- `message_id` is `user-turn-<32 hex>-<n>`, where `n` is the number of
  user-message entries in that array and the hex is a digest of
  `<session id>:<n>`. `call_type` is `main_call` when the last message role is
  `user` and `secondary_call` otherwise (S-3, P-8).
- A tool round trip therefore repeats one id and reports `secondary_call`; each
  new user message increments the counter and changes the id (S-3, P-9, F-8).
- Compaction runs outside the agent loop and carries no marker; it is classified
  `secondary_call` by the same rule (S-4).
- `after_provider_response` cannot report token usage, a body or an error, and
  does not fire for 4xx, 5xx or a destroyed stream (O-17). Spend has to be read
  from the usage chunk on the stream instead (P-19).
- `compat.extraBody` is merged before the hook runs, so the static metadata
  block is already present and `metadata.client_name` identifies this
  provider's requests; every other request is returned untouched
  (`extensions/lib/request.ts`).
- `pi.getThinkingLevel()` supplies the session's current level at hook time,
  which is what a static `extraBody` cannot carry (`extensions/index.ts`).
- Returning the payload unchanged is the correct no-op; mutating in place and
  returning `undefined` is not the documented shape (O-7).

## Headers

Provider and per-model `headers` accept either a plain object or a function
(O-6). A function is awaited and resolved on every request, and mutating a
returned header object in place affects the next request rather than the one
already being sent (O-20). This provider uses the function form because OMP
does not re-register a provider after `/login`: the tenant ids written by a
sign-in are picked up by the next request instead of waiting for a restart
(O-20, Q-5).

What the surface still cannot do:

| Wanted | Available | Consequence |
|---|---|---|
| Tenant headers that follow a login | A `headers` function, resolved per request (O-20) | `/login` updates the next request; no restart (Q-5). |
| Per-session `x-affinity` | No session context reaches the header function | `prompt_cache_key = <session id>` carries the session (P-18, Q-1). |
| A hook before headers are built | No `before_provider_headers` in OMP (O-6) | Every dynamic header must be derivable from process state. |
| A restored credential without a tenant cache | The credential alone | The id token is rejected without both `x-external-*` headers (B-2); `/login` re-discovers the tenant. |

OMP itself adds `authorization` from its credential store and `x-session-id`,
which Mistral ignores (P-6, and the header table in the
[ledger](../findings.md)).

One limit sits outside the per-request surface: OMP bounds a silent stream
through `providers.streamIdleTimeoutSeconds` (default `-1`, which leaves the
provider and environment defaults in charge; `0` disables the watchdog), with
`PI_STREAM_IDLE_TIMEOUT_MS` and `PI_OPENAI_STREAM_IDLE_TIMEOUT_MS` as
environment overrides. `httpIdleTimeoutMs` is a pi key that OMP does not read,
and extensions cannot write settings (O-13). The provider leaves the value
alone; [diagnostics](../guides/diagnostics.md) covers what a stall looks like.

## Discovery hooks

`fetchDynamicModels` (a key string polled on a 15-second cadence) and
`discoverModels` (an accounts object plus an authenticated fetch) are
documented OMP hooks. Neither ran for an extension provider in 19.4.1,
tested three ways — `omp models`, `omp models refresh`, and an ordinary agent
turn (O-9). The static `CATALOG` therefore remains the only source of ids,
windows and ladders, and a seat-catalogue change is a code change (M-1, Q-4).

## Command context

`pi.registerCommand(name, { description, handler })` calls the handler with
`(args, ctx)`. The fields this provider uses:

| Field | Type | Use |
|---|---|---|
| `ctx.modelRegistry.getApiKeyForProvider(providerId)` | `Promise<string \| undefined>` | Reads the live credential to refresh the seat meters on demand (O-10). |
| `ctx.sessionManager.getSessionId()` | `string` | Session identity for `status` and `doctor`; the request hook reads the same accessor (S-1, O-10). |
| `ctx.hasUI` | `boolean` | Chooses between a UI notification and a returned string. |
| `ctx.ui.notify(message, type?)` | `void` | One-shot command output. |
| `ctx.ui.setStatus(key, text)` | `void` | Persistent status row; the meter or bar line uses it (O-18). |
| `ctx.ui.theme.fg(color, text)` | `string` | Theme foreground for the status line; guarded because RPC has no theme (O-22). |
| `ctx.ui.theme.bg(color, text)` | `string` | Theme background; the compact battery paints its empty top with `borderMuted`, not the row's own `statusLineBg`. |
| `ctx.getContextUsage()` | `{ tokens, contextWindow, percent } \| undefined` | Live context estimate for the bar form (O-22). |
| `ctx.ui.setWidget(...)` | — | Persistent widget; available, not used (O-18). |
| `ctx.setInterval(callback, ms)` | timer handle | Timer owned by the session and cleared with it (O-18). |
| `ctx.setTimeout`, `ctx.clearTimer` | timer handle / `void` | One-shot timers and cancellation (O-18). |
| `ctx.cwd` | `string` | Declared on the context type; not used. |

Timers come from the context: `api.setInterval` does not exist (O-18). The
provider starts one ten-minute interval from `session_start` and clears it from
`session_shutdown`, so no timer outlives its session (`extensions/index.ts`).

There is no `getCredential` (O-10). `getApiKeyForProvider` is the supported
path, and for this provider the value it returns is the OIDC id token, because
that is the bearer the API authenticates (B-1). The command layer never prints
it: `/mistral-vibe doctor` reports `Credential present` or `Credential missing`
and nothing else (`extensions/index.ts`).

### Headless command invocation

A registered command can be run without a terminal through OMP's RPC `prompt`
call. The request must carry an `id`, and no model request is made (O-19):

```json
{"id":"<id>","type":"prompt","message":"/mistral-vibe doctor"}
```

Omitting `id` sends the text to the model instead of invoking the command
(O-19). This is the supported way to check the command layer in CI, and it costs
no tokens.

## The pi 1.7.0 type-definition trap

The package installed under `~/.omp/plugins/node_modules` for editor support is
newer than the OMP binary and describes surfaces OMP never shipped (O-2, O-6).
The pi packages use their own version scheme, so a pi version number is not a
statement about OMP's runtime. Importing the types is fine —
`extensions/index.ts` imports `ExtensionAPI` from
`@oh-my-pi/pi-coding-agent` — but the declarations are not a capability list.

| Declared in pi 1.7.0 | OMP 19.4.1 reality |
|---|---|
| `thinkingLevelMap` | Not read; the real keys are `thinking` and `compat.reasoningEffortMap` (O-2, O-3). |
| `before_provider_headers` | No such hook; `headers` may be a per-request function instead (O-6, O-20). |
| `samplingParams` | Not whitelisted, silently dropped (O-4). |
| `httpIdleTimeoutMs` (setting) | A pi key, not an OMP one; OMP uses `providers.streamIdleTimeoutSeconds` (O-13). |

The practical rule: a key may be typed, documented and still inert. Anything
adopted from the type definitions is verified against the binary before it is
relied on, and that verification is what the recipe below automates.

## Re-verifying against a new OMP binary

The surface above is a snapshot. Before a new OMP release is adopted, re-run
the checks that produced it. The recipe needs no source access, prints no
credential, and leaves no state behind.

### 1. Record the build

```bash
omp --version        # the release's documented version flag
```

Keep the version identifier with the release notes; every claim in this
repository is pinned to one.

### 2. Search the binary for the keys that matter

The JavaScript is embedded in a native executable, so the search must be
binary-safe: `grep -a`, or `strings` piped into `grep`.

```bash
OMP_BIN=<path to the omp binary>
for key in thinkingLevelMap before_provider_headers \
           mistralReasoningContentParts reasoningEffortMap \
           supportsStore maxTokensField thinkingFormat \
           streamIdleTimeoutSeconds discoverModels fetchDynamicModels; do
  printf '%-32s %s\n' "$key" "$(LC_ALL=C grep -a -c "$key" "$OMP_BIN")"
done
```

| String | Expected | Reading |
|---|---|---|
| `mistralReasoningContentParts` | at least 1 | The thinking-part compat key is still present (O-12). Zero is a regression. |
| `reasoningEffortMap`, `thinkingFormat`, `supportsStore`, `maxTokensField` | at least 1 each | The compat keys this provider sets still exist (O-3, O-11). |
| `streamIdleTimeoutSeconds` | at least 1 | The watchdog setting still exists (O-13). |
| `thinkingLevelMap` | 0 | pi-only, as documented (O-2). A non-zero count changes the thinking story and needs a new test. |
| `before_provider_headers` | 0 | pi-only, as documented (O-6). A non-zero count means a per-request header hook may exist. |
| `discoverModels`, `fetchDynamicModels` | at least 1 each | Still documented, still non-firing for extensions in 19.4.1 (O-9); step 4 tests that. |

Do not search for the projection's internal identifier as a stability check: it
is a minified name and changes between builds. Model-key projection is tested
behaviourally instead, by the effects in the table above — a picker level, a
header on the wire, a price label.

### 3. Confirm the catalogue listing

```bash
omp models            # inspect the mistral-vibe/* rows
omp models refresh
```

Both should list the six ids the seat catalogue carries (M-1). If a discovery
request appears in the capture log during `refresh`, the hooks have started
firing for extensions (Q-4) and the static catalogue can be replaced.

### 4. Run one agent turn through a capture proxy

The proxy records `authorization` as a length only, never a value
(`scripts/capture-proxy.ts`).

```bash
CAPTURE_UPSTREAM=https://api.mistral.ai CAPTURE_LOG=capture.log \
  bun scripts/capture-proxy.ts
MISTRAL_VIBE_BASE=http://127.0.0.1:8899/v1 \
  omp -p 'reply ok' --model mistral-vibe/mistral-large-4-0 --print-thoughts
```

In mock mode the proxy's first response already carries a tool call, so a
single prompt records both a `main_call` and a `secondary_call`
(`scripts/capture-proxy.ts`). Check the logged requests for the shape this
provider depends on:

| Observation | Expected |
|---|---|
| `metadata.client_name` | `vibe_client`, with `call_source: "vibe_code"` (B-4, B-5). |
| `metadata.message_id` | `user-turn-<32 hex>-<n>`; `n` grows with each user message (P-8, S-3). |
| Id across a tool round trip | Unchanged for both calls of one user turn, with `secondary_call` on the second (S-3, F-8). |
| `metadata.call_type` | `main_call` on the first call, `secondary_call` after a tool round trip (P-9). |
| `temperature` | `1` (P-5). |
| `reasoning_effort` | The mapped level; `thinking` absent (P-5, R-6). |
| `messages[].reasoning_content` | Absent from every message (P-22). |
| `store`, `stream_options`, `max_tokens` | No `store`; `stream_options.include_usage` and a `max_tokens` cap present (P-4, O-11). |
| Stream phases | Thinking parts, then a mixed list, then a plain string (P-23). |
| Closing usage chunk | `prompt_tokens`, `completion_tokens`, `prompt_tokens_details.cached_tokens`, `completion_tokens_details.reasoning_tokens` (P-19); a first turn reports `cached_tokens: 0`. |
| `prompt_cache_key` | The session id (P-17, P-18). |
| `--print-thoughts` output | Reasoning text rendered, the only end-to-end proof that `mistralReasoningContentParts` is honoured (P-14, F-5). |

### 5. Exercise login, headers and the meters in a throwaway home

Point OMP's home directory (`HOME`, and `USERPROFILE` on Windows) at a temporary
directory so the credential store, settings writes and caches are disposable.
`~/.omp/agent/agent.db` holds the credential (findings, section 7); nothing in
this step should read its contents.

```bash
export HOME="$(mktemp -d)"
omp login mistral-vibe
omp -p 'hi' --model mistral-vibe/mistral-large-4-0
```

Expected: the device grant completes and the prompt shows one copyable code row
plus the URL, with no second shortcut line (O-16); the next request already
carries both `x-external-*` headers without a restart (O-20, Q-5);
`~/.omp/mistral-vibe-tenant.json` appears with mode `0600`; and
`GET /v1/billing/budget` shows `vibe_budget` moving while `api_budget` stays
flat (B-4, B-5). A credential stored under a different provider id is not read
(O-15), so a rename is visible here first.

### 6. Check the command layer and the status line

Inside OMP, run the command through the RPC form with an `id` so no model
request is made (O-19):

```json
{"id":"<id>","type":"prompt","message":"/mistral-vibe status"}
```

The reply reports the provider id with its model count, the billing state and
the metadata mode; `doctor` reports `Credential present` and the two endpoint
status codes, never a token (`extensions/index.ts`). With a UI attached, the
same session paints a `mistral-vibe` status row from the cached meter and
clears its timer on shutdown (O-18).

### 7. Credential hygiene during verification

- Never print, paste or commit the id token, the refresh token, the
  organization or workspace ids, or `agent.db` rows beyond the block-scope
  columns the ledger already names.
- Do not enable `CAPTURE_SSE` for real turns that contain personal data; it
  records chunk text by design.
- Delete the temporary home and the capture log when the run finishes.
- Use the placeholders `<id token>`, `<org id>`, `<workspace id>` and
  `<session id>` in any note that leaves the machine.

If a check fails, the finding that owns it is the place to start: O-1 for a key
that stopped projecting, O-6 and O-20 for headers, O-9 for discovery,
O-11/O-12 for the compat flags, O-17 for the response event, O-18 for the UI
surface, O-19 for the command transport, and the failure table (F-1 to F-9) for
symptoms.

## Related documents

- [findings.md](../findings.md) — the evidence ledger behind every citation.
- [compatibility.md](compatibility.md) — version matrix and upgrade policy.
- [docs/reasoning.md](../reasoning.md) — ladders, defaults and clamping.
- [docs/protocol/requests.md](../protocol/requests.md) — the request body and
  the fields the shaper removes.
- [docs/protocol/streaming.md](../protocol/streaming.md) — content parts, the
  three phases and usage.
- [docs/guides/diagnostics.md](../guides/diagnostics.md) — stalls, outages and
  what to capture when a turn misbehaves.
