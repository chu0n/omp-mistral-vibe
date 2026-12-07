# OMP integration

The plugin registers Mistral Vibe as an ordinary Oh My Pi (OMP) provider. This
page records the host surface it depends on, what that surface accepts, and how to
re-check it on a new host release. The reference build is OMP 19.4.4; the same
extension surface was exercised on 19.4.1 and 19.4.2, and the recheck checks
below were repeated on 19.4.8 without a live turn.

OMP's runtime behaviour is the contract. The published type definitions are not:
they describe surfaces the binary never shipped, and a key can be typed,
documented, and inert at the same time. Everything below was checked against the
binary or against a running host, and anything that is neither documented by OMP
nor guaranteed by it is marked as measured.

## Provider registration

```ts
pi.registerProvider("mistral-vibe", {
  name: "Mistral Vibe",
  api: "openai-completions",
  baseUrl: "https://api.mistral.ai/v1",
  headers: () => ({ /* resolved per request */ }),
  models: [ /* one record per model */ ],
  oauth: { name, login, refreshToken, getApiKey },
});
```

| Field | Role |
|---|---|
| `name` | Display name in pickers and in the login list |
| `api` | Adapter id, `openai-completions`; the adapter that honours the compat keys below |
| `baseUrl` | Endpoint base, read once at registration from `MISTRAL_VIBE_BASE` |
| `headers` | A plain object or a function; a function is awaited on every request |
| `models` | One record per model, each projected by the host |
| `oauth.login` | The device-grant or key handler behind a login row |
| `oauth.refreshToken` | Called as `(credentials, signal)` before expiry |
| `oauth.getApiKey` | Called by the host to obtain the request bearer from a stored credential |

Handler signatures are looser in practice than the types suggest. The host calls
`login` as `(providerId, callbacks)`, and a host that passes only callbacks also
works; the extension accepts either. The third argument of `refreshToken` can
arrive as a context string such as `auth-recovery`; the extension ignores it
unless it is a function.

## Choosing a plan

The plugin is deliberately a second provider, not a replacement. OMP's own
`mistral` provider signs in to the same console and mints the same kind of Vibe
key; this one registers `mistral-vibe` beside it, with its own models and its own
meter. The plan is therefore a choice made in the model picker and switched per
session, not a property of the account: `mistral` for the ordinary API plan,
`mistral-vibe` for the seat.

What differs is downstream of the picker. A turn leaving `mistral-vibe` carries
the Vibe client shape described in [billing.md](billing.md), so it draws on the
seat and the seat meter moves; the same token sent without that shape is an
ordinary API call. Two rows, two plans, one account, and the choice stays visible
in the picker.

## Ids and credentials

| Id | Purpose |
|---|---|
| `mistral-vibe` | The model provider and its one login entry. Models appear as `mistral-vibe/<wire id>`. |

Provider ids may contain hyphens; `mistral-vibe` registers and resolves like any
other id. Credentials are keyed by the exact id, so the id is persisted state
rather than a display detail. After a rename the old key is left unread: a
credential stored under a previous id is not picked up, and no supported read path
migrates it. One sign-in against the new id is the remedy. Choose the id once and
treat a later change as a sign-in event.

The provider owns the whole sign-in sheet: one OAuth entry, one credential, and a
method choice asked inside the flow. Browser and manual sign-in return a plain
API-key string, which the host stores as an `api_key` row rather than an OAuth
grant; the device grant returns the OAuth object the same entry refreshes.

`oauth.getApiKey(credential)` returns `credential.access` for the experimental
device grant and mirrors its tenant into an in-memory memo. Browser and manual
sign-in return strings, so the host stores a true `api_key` row and calls no
refresh handler for them. The memo lets a device-grant credential heal a missing
tenant cache without a restart.

## Sign-in

`/login` lists one **Mistral Vibe** entry. Selecting it asks for the risk first,
then for the method, so the warning cannot sit behind a host-owned method screen.
Browser sign-in is marked recommended because it is the documented flow and
returns a long-lived key with
no refresh path to fail.

| Method | Flow | Stored credential |
|---|---|---|
| 1. Launch browser | Official console PKCE; URL validation; poll with retry/backoff; exchange for an API key; budget read | An `api_key` row; no refresh, no tenant |
| 2. Use an API key | Paste a Vibe key; validated against `GET /models`, then the budget endpoint | An `api_key` row; no refresh, no tenant |
| 3. Device code (experimental) | OIDC device grant against the public Vibe client; workspace discovery; budget read | An OAuth row with id token, refresh token, expiry, tenant, and subject |

The browser method then asks where to sign in: **Mistral AI** for the public
console, or **Other** for a self-hosted origin. That is the same choice Vibe
renders as a sub-screen inside its browser row. The answer comes before any
request; `MISTRAL_VIBE_CONSOLE` preselects the origin.

A headless caller sets `MISTRAL_VIBE_METHOD` (`browser`, `api_key`, or
`device_code`); that path asks for the warning alone. A host that refuses the
target prompt, such as OMP's RPC login, keeps the configured console.

### The risk gate

The entry passes a gate first. Its prompt states that the account is a personal
coding seat rather than a general-purpose API plan, that the vendor may treat this
traffic as unexpected, and that the account can be limited, suspended, or closed,
then lists the three methods. It links the vendor terms and the Vibe source.
Nothing is opened and no request is sent until a typed answer arrives: `yes` or
`1` for the browser, `2` for an API key, `3` for the device grant. A blank answer
or `no` throws and stores nothing.

The gate exists in the extension because the host's own gate is catalogue-only: a
built-in provider's warning string is read from the host catalogue, and a custom
provider resolves to no warning. The extension therefore sends the same prompt
shape itself, and sets `riskAcknowledgement: true` on it. That flag is functional,
not cosmetic: the host's RPC login path rejects a prompt before the browser step
unless the flag is set.

### Why the device grant is only a fallback

The documented browser flow is the console PKCE exchange that mints an API key.
The OIDC device grant is kept for hosts where that browser flow cannot run. It is
not documented for third-party clients, and it adds a short-lived token pair and
a single-use refresh rotation. OIDC discovery is cached for an hour and retried on
server errors; the client id, issuer, audience, and scope can be overridden for a
different deployment.

### Key validation

A Vibe API key is not automatically a seat credential. Manual sign-in validates in
two steps: `GET /models` must accept the key, and `GET /billing/budget` must return
a Vibe meter. Browser sign-in already knows the key came from the console, but it
runs the same budget check before storing it. A key without a Vibe budget is
refused with an explanation, because it would bill the API allowance. Both key
flows clear any cached tenant from a previous device-grant account.

### Refresh and rotation (device grant only)

The API-key rows never reach this path. For the experimental device grant, the id
token lives about fifteen minutes. The host compares the stored expiry with
the current time and calls the refresh handler; the extension schedules nothing.
The refresh handler resolves the tenant first, then spends the token:

1. Take the tenant from the credential, then from the cache.
2. If neither has one, rediscover it with the still-valid id token.
3. Only then POST the refresh grant.

The ordering is deliberate. The refresh token is single-use and rotates on every
successful refresh, and the host persists the rotated pair only after the handler
returns. A discovery failure after the token was spent would lose the only usable
refresh token, so a discovery failure aborts before the POST and leaves the
account one sign-in away from recovery.

The token endpoint is the one place the extension retries: three attempts in total,
400 ms then 800 ms apart, a server `Retry-After` taking precedence up to a
five-second cap, and no retry on a 4xx other than `429`. An API-key credential
skips the refresh path entirely and returns unchanged.

## Sign-in sheet layout

The host's OAuth controller has no in-dialog method picker, and its custom
provider mapping drops `loginGroup`; only built-in providers get a catalogue
group. Registering one row per method would put the risk gate behind the host's
method screen, which is the reverse of Vibe's wizard. The provider therefore
registers one entry whose flow asks the gate, then the method. Each prompt is a
separate question; the host keeps answered questions as history and offers no
way to clear them, so the printed rule line is only a visual divider.

The trade-off is deliberate: the list holds one **Mistral Vibe** row instead of a
group, every method is reachable from the one row, and automation selects a
method with `MISTRAL_VIBE_METHOD`. No `Object.prototype` bridge or alias provider
is involved.

## Login prompt rendering

The host renders a copyable code row only when the instructions match a pattern
that requires a lowercase `code`, a word boundary, and at least four code
characters; a match shows the code row above the URL, a miss prints the whole
paragraph. `launchUrl` adds a second shortcut line, so the extension omits it. The
browser row therefore sends exactly `Enter code: <code>` with the verification URL.

A prompt field marked `secret: true` is masked in the host's dialog. The older
`type: "secret"` spelling is ignored. The terminal login path does not mask; that
is host behaviour, not something the extension can change.

## Model projection

`registerProvider` projects each model record through an internal allowlist, so
keys outside it are dropped silently: no warning, no event, no registration error.
A misspelled key or one copied from the type definitions has no effect, and the
only symptom is missing behaviour.

| Key | Effect | Used here |
|---|---|---|
| `id` | Wire model id, sent as `model`, and the suffix of the addressable name | Catalogue ids |
| `name` | Display label | Catalogue names |
| `input` | Accepted modalities; `["text", "image"]` marks vision | Per model |
| `cost` | Four USD-per-million rates: `input`, `output`, `cacheRead`, `cacheWrite` | List prices; `cacheWrite` is `0` because there is no cache-write fee |
| `contextWindow` | Context budget the host plans against | Per model |
| `maxTokens` | Output cap, requested through the field named by `compat.maxTokensField` | 128 000 where published, 32 000 otherwise |
| `reasoning` | Capability flag on the record | `true` on all six; the ladder comes from `thinking.efforts` |
| `thinking.mode` | Selects the effort ladder; must be `effort` | Yes |
| `thinking.efforts` | Levels the picker offers | Per model, with `none` filtered out |
| `thinking.effortMap` | Level-to-wire resolution the host applies | Built from the clamp |
| `headers` (per model) | Headers for this model's requests | Not set; the provider-level function covers it |
| `compat.thinkingFormat` | `openai` sends `reasoning_effort` instead of a `thinking` field | Yes |
| `compat.supportsReasoningEffort` | Declares that the endpoint accepts the effort field | Yes |
| `compat.maxTokensField` | Names the body field carrying the cap | `max_tokens` |
| `compat.supportsStore` | `false` suppresses the `store` field the host adds for unknown hosts | Yes |
| `compat.mistralReasoningContentParts` | Enables parsing of typed thinking parts | Yes; undocumented by the host |
| `compat.extraBody` | Static body fields merged into every request | The metadata block and `parallel_tool_calls` |
| `compat.reasoningEffortMap` | Level map read before `thinking.effortMap` | Declared in the record type, never populated |

Keys that do nothing here:

| Key | Reality |
|---|---|
| `thinkingLevelMap` | Type-definition only; no host implementation |
| `before_provider_headers` | A hook that does not exist; a `headers` function is the supported route |
| `samplingParams` | Not whitelisted, so it is dropped like any other unknown key |
| `pricingStatus` | Catalogue-only; never copied onto an extension model |

## Thinking

Three mechanisms exist and resolve in a fixed order:

1. `compat.reasoningEffortMap`, when the host resolves a level.
2. `thinking.effortMap`, which this provider populates.
3. A per-call clamp in the request hook, which reduces the level to one the model
   accepts before the body leaves.

The third mechanism is the safety net. The picker can offer wider levels than a
given model accepts, and a rejected level fails the whole request. Mapping the
extremes onto the model's own lowest and highest levels, then clamping every call,
keeps an out-of-range pick from becoming an error.

Two wire properties decide whether reasoning text survives at all:

- `delta.content` changes shape mid-stream, from typed parts to a plain string. A
  client must accept both; see [protocol.md](protocol.md).
- The API's assistant schema has no `reasoning_content`, and a replayed one is
  rejected. The shaper deletes it from every message and reasoning replay travels
  inside `content`.

Rendering is separate from sending. The host parses typed thinking parts only when
the model declares `compat.mistralReasoningContentParts`, an undocumented key that
has been present since 18.14.0. Setting that key without `thinkingFormat: "openai"`,
or the reverse, degrades quietly: reasoning arrives unrendered, or the effort level
is dropped before the request leaves. Neither combination produces a failed call,
which is why both are checked by behaviour rather than by status code.

## Pricing

`pricingStatus` is read from the host catalogue and never copied onto an extension
model. The label is derived from `cost` alone: the host prints `free` when all four
rates are zero and a per-million input/output figure otherwise. Non-zero list prices
are therefore the only way to stop a paid model from rendering as free; the
free-tier id is the single zero-priced entry.

The figure is what the same tokens would cost on the API, not the subscription
charge. Rates and their sources are in [models.md](models.md).

## Events

| Event | When it fires | Payload | Used here |
|---|---|---|---|
| `before_provider_request` | Before a request is sent | Mutable payload; the return value replaces the body | Yes; the only request-shaping handler |
| `session_start` | When a session opens | Context carries `hasUI`, `ui.setStatus`, and managed timers | Yes; paints the meter and starts a ten-minute timer |
| `turn_end` | When a turn settles | Context only | Yes; repaints from cached meters so the context figure follows the transcript |
| `session_shutdown` | When the session ends | Context only | Yes; clears the timer |
| `after_provider_response` | Once, at the response-headers stage of a 2xx | Status, headers, request id; no usage, body, or error | No |
| `turn_start` | Every model call, not once per user turn | Turn index and timestamp | No; the cadence splits one user turn |
| `session_before_compact` | Before compaction runs | Timing is the signal; payload not inspected | No; compaction is classified from the transcript |

Payload notes that shaped the implementation:

- The request hook derives both turn fields from the outgoing array, so no event
  state is required.
- A tool round trip repeats one message id and reports `secondary_call`; each new
  user message increments the index and changes the id.
- Compaction runs outside the agent loop and carries no marker, so the same rule
  classifies it.
- `after_provider_response` cannot report usage, a body, or an error, and does not
  fire for 4xx, 5xx, or a destroyed stream. Spend has to be read from the usage
  chunk or the budget endpoint.
- The static body block is merged before the hook runs, which is why the
  `client_name` marker is available to guard the rewrite.
- The host's current thinking level is available at hook time, which a static body
  block cannot carry.
- Returning the payload unchanged is the correct no-op; mutating in place and
  returning nothing is not.

## Headers

Provider and per-model `headers` accept an object or a function. A function is
awaited on every request, so the tenant ids written by a sign-in are picked up by
the next turn instead of waiting for a restart. Mutating a returned header object
affects the next request rather than the one already being sent.

What the surface cannot do:

| Wanted | Available | Consequence |
|---|---|---|
| Tenant headers that follow a sign-in | A header function, resolved per request | A sign-in updates the next request; no restart |
| Per-session affinity | No session context reaches the function | The session travels as `prompt_cache_key` instead |
| A hook before headers are built | None | Every dynamic header must be derivable from process state |
| A restored credential without a cached tenant | The credential alone | The id token is rejected without both tenant headers; the credential's tenant is mirrored on read |

The host adds `authorization` from its credential store and its own `x-session-id`,
which the API ignores.

## Command context

`registerCommand(name, { description, getArgumentCompletions, handler })` calls the
handler with `(args, ctx)`. The fields used here:

| Field | Use |
|---|---|
| `ctx.modelRegistry.getApiKeyForProvider(id)` | Reads the live credential so the command can fetch fresh meters |
| `ctx.sessionManager.getSessionId()` | Session identity for `status` and `doctor`, and the request hook's session id |
| `ctx.hasUI` | Chooses between a UI notification and a returned string |
| `ctx.ui.notify(text, type?)` | One-shot command output |
| `ctx.ui.setStatus(key, text)` | Persistent status row; `undefined` clears it |
| `ctx.ui.theme.fg` / `bg` | Theme colours for the status row; guarded, because RPC has no theme |
| `ctx.getContextUsage()` | Live token estimate and window for the context suffix |
| `ctx.setInterval` / `ctx.clearTimer` | Session-owned timers |
| `getArgumentCompletions(prefix)` | Verb and mode suggestions in the TUI |

There is no `getCredential` on the context. `getApiKeyForProvider` is the supported
path, and for this provider the value it returns is the OIDC id token or the Vibe
key. No command prints it: `doctor` reports credential presence only.

Timers come from the context; there is no global interval on the API object. The
extension starts one ten-minute interval from `session_start` and clears it from
`session_shutdown`, so no timer outlives its session. A headless session arms none.

A registered command can run without a terminal through the host's RPC `prompt`
call, and no model request is made. The request must carry an `id`; omitting it
sends the text to the model instead:

```json
{"id":"<id>","type":"prompt","message":"/mistral-vibe doctor"}
```

## Compatibility matrix

| Component | Version | Kind | Consequence |
|---|---|---|---|
| OMP | 19.4.4 | Tested reference | Workspace, login dialog, thinking parts, and the status surface were rechecked here |
| OMP | 19.4.5 | Supported | Same extension surface as 19.4.4 (published 2026-12-05); the one addition, `UsageApi.setRefreshInterval`, is not exposed to extensions |
| OMP | 19.4.8 | Tested, no live turn | Discovery hook, `model_length` stop, the two login rows, the status row and an invalid `models.yml` entry were rechecked; a live sign-in and turn were not repeated |
| OMP | 19.4.1 to 19.4.2 | Supported | Same extension surface; 19.4.2 changed internals this provider does not import |
| OMP | 18.14.0 or newer | Minimum claimed for typed thinking parts | The compat key exists from this release; the repository has not run it |
| OMP | Older than 18.14.0 | Unsupported | Typed thinking parts cannot be parsed, so reasoning text is lost |
| OMP type definitions | 1.7.0 | Reference only | Separate version scheme; describes keys the host never reads |
| Vibe CLI | 3.2.1 | Wire reference only | The request shape and billing block mirror this build |
| Mistral API | `https://api.mistral.ai/v1` | Vendor contract | Field strictness and the allowance split are the vendor's |

Several behaviours the provider relies on are measured rather than documented:
hyphenated provider ids and id-keyed credentials, the login-prompt pattern, the
response event payload, the UI and timer context, the RPC command form, and
`headers` resolved as a per-request function. They work in the tested builds; no
host document promises them, and each one is a candidate for silent change.

| Surface | Documented | Risk |
|---|---|---|
| `compat.mistralReasoningContentParts` | No | Highest: removal is silent |
| `headers` function resolution | Measured | A change shows up as a 401 after the next sign-in |
| `compat.supportsStore`, `maxTokensField`, `thinkingFormat`, `extraBody` | Yes | Ordinary churn; a change surfaces as a request-shape defect |
| `compat.supportsReasoningEffort` | Measured | Watch the captured `reasoning_effort` field |
| The model projection allowlist | Yes | A key leaving the allowlist is dropped silently |
| `before_provider_request` payload replacement | Yes | A read-only payload would freeze the per-call fields |
| `after_provider_response` shape | Measured | No impact while unused; it rules the event out for usage |
| The `Enter code:` row parser | Measured | A miss prints the paragraph; the URL and code still appear |
| `oauth.login` returning a string and `callbacks.fetch` | Yes in 19.4.4 | A string stores a true API-key row; the injected fetch carries the host retry policy |
| `getContextUsage` and themed status text | Yes | A miss costs the context suffix or the colours, not a turn |

## Upgrade and re-verification

Run the list in order. A release is adopted only after it passes; recording the
outcome comes before adjusting the provider.

1. **Record the release.** Keep the version and the date, and note every behaviour
   that changed. An observation lands in the evidence record before it lands in
   code.
2. **Search the binary.** The JavaScript is embedded in a native executable, so
   the search must be binary-safe: `grep -a`, or `strings` piped into `grep`.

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
   | `mistralReasoningContentParts` | At least 1 | The thinking-part key still exists; zero is a regression |
   | `reasoningEffortMap`, `thinkingFormat`, `supportsStore`, `maxTokensField` | At least 1 each | The compat keys still exist |
   | `streamIdleTimeoutSeconds` | At least 1 | The watchdog setting still exists |
   | `thinkingLevelMap` | 0 | Type-definition only; a non-zero count changes the thinking story |
   | `before_provider_headers` | 0 | A non-zero count means a per-request header hook may exist |
   | `discoverModels`, `fetchDynamicModels` | At least 1 each | Both still present. `fetchDynamicModels` fires for an extension provider on 19.4.4 and 19.4.8; `discoverModels` is the built-in takeover hook and is not registered here |

   Do not search for the projection's internal identifier: it is a minified name
   and changes between builds. Test the projection behaviourally instead, through a
   picker level, a header on the wire, or a price label.

3. **List the catalogue.** `omp models` and `omp models refresh` must show the six
   ids under `mistral-vibe/*`. This provider registers no discovery hook, so a
   discovery request in a capture log would mean a hook was added, not that the
   host started calling one.
4. **Run one turn with reasoning.** `--print-thoughts` must print thinking text and
   the interface must show a thinking block; the captured stream behind it should
   still show the three content phases. A blank means the compat key is no longer
   honoured.
5. **Run one two-call turn.** Force a tool call and capture both requests: the
   message id must be identical across the round trip, the second call must report
   `secondary_call`, and the next user turn must increment the index.
6. **Check the price label.** Every paid id must render a per-million figure; only
   the free-tier id may render `free`.
7. **Check headers after a sign-in.** In a throwaway home, sign in and run a turn:
   both tenant headers must be present without restarting, and affinity must stay
   one UUID for the process.
8. **Check the credential key.** The stored credential must be readable under the
   exact provider id; a rename or a re-registration under another id needs one
   sign-in.
9. **Inspect the login prompt.** One copyable code row plus the URL, with no second
   shortcut line.
10. **Check the command layer.** Invoke `/mistral-vibe status` through RPC `prompt`
    with an `id` and confirm the reply arrives without a model request. With a UI
    attached, confirm the status row appears and its timer is cleared on shutdown.
11. **Exercise auth and the meters.** Sign-in, a refresh, and a token-endpoint
    failure: the first two must succeed, and the third must block for five minutes
    rather than loop. The seat meter must move on a normal turn and the API meter
    must stay flat.
12. **Confirm the watchdog.** A silent stream must still be bounded and retried. The
    effective value under the default is not known, so name an explicit value in
    guidance.

### Reject the release if

- `--print-thoughts` prints no reasoning, or the interface shows no thinking block.
- A stream delivers only a string, never a typed list, or the reverse.
- The two calls of one round trip carry different message ids, or the second
  reports `main_call`.
- A paid id renders as free, or a `mistral-vibe/*` id is missing from `omp models`.
- `store`, `thinking`, or `reasoning_content` appears in a captured request body.
- The tenant headers are absent after a successful sign-in, or a restart restores
  them.
- The login prompt prints a paragraph instead of a code row, or adds a second line.
- The status row does not appear with a UI attached, or a timer survives shutdown.
- RPC `prompt` with an `id` reaches the model instead of the command.
- `providers.streamIdleTimeoutSeconds` no longer exists under that name.
- The API budget moves after a normal turn.

## Known gaps

| Gap | Effect | Workaround |
|---|---|---|
| No session context in the header function | Tenant ids follow a sign-in, but affinity stays one UUID per process | The session travels as `prompt_cache_key` |
| Static catalogue by choice | A live dynamic row carries no price or ladder; the table is maintained by hand | Update the table when the seat catalogue changes, or adopt the hook with a merge test |
| Pricing label is catalogue-only | A zero-cost model renders as free | Give every paid id its list price |
| Extensions cannot write settings | The stream watchdog cannot be tuned by the provider | Set `providers.streamIdleTimeoutSeconds` in the host settings |
| No raw credential accessor on the command context | A command cannot read the credential directly | Use `getApiKeyForProvider` |
| Silent key projection | A wrong key produces no error | Test behaviour: a picker level, a header on the wire, a price label |
| Credentials keyed by the exact provider id | A rename leaves the old credential unread | Choose the id once; one sign-in after a rename |
| The code row depends on a pattern | A mismatch prints the paragraph; `launchUrl` adds a line | Keep the instructions lowercase and omit `launchUrl` |
| The response event carries no usage or body | It cannot meter a turn | Read the usage chunk or the budget endpoint |
| The API rejects three fields | A `422` on `store`, `thinking`, or `reasoning_content` | Compat flag, per-call deletion, and a strip inside messages |

## What breaks first

Ordered by what would fail first and how loudly:

1. The typed-parts compat key: silent, and only a print-thoughts run reveals it.
2. The per-request header function: a fresh sign-in would send no tenant headers and
   be rejected; an existing tenant cache hides the change until the next sign-in.
3. `supportsStore`: loud and immediate, every request fails with a `422`.
4. The request payload contract: turns still complete, but the metadata stops
   tracking the conversation.
5. The `thinking` and `compat` keys in the projection: the picker collapses to the
   default ladder while the per-call clamp keeps requests valid.
6. The session id accessor: the metadata identity falls back to the process UUID, so
   it stops surviving resume and the cache hint stops following the session.
7. The UI and timer context: the status row disappears; turns are unaffected.
8. The adapter name: the models stop appearing under the provider at all.
9. Vendor-side change: the seat is chosen by the request shape server-side, so a
   policy change moves traffic to the API allowance and produces a `402` once it is
   spent. This is outside the host's control.

## Host-native surfaces

The provider adds three provider records, four event handlers, and one command.
Everything else belongs to OMP.

- Sessions: the session store, resume, and delete are the host's. The provider keeps
  no session state; the message id is recomputed from the session id and the
  transcript on each call, so a resumed session keeps its identity.
- Plugins: installation and removal are the host's, and the provider runs
  in-process, so a reinstall cannot orphan anything it started.
- Skills: the provider registers none and reads none.
- Credentials: sign-in, sign-out, and the credential block are the host's state
  machine, keyed by the exact provider id. The provider supplies the handlers and
  stores no secret of its own.
- Privacy: strict mode is the provider's own switch and does not alter host
  behaviour.

## Verifying an install

On the tested build, every `omp plugin doctor` check passed in the tested profile. Then:

```bash
omp models                      # six mistral-vibe/* ids
omp -p 'reply ok' --model mistral-vibe/mistral-large-4-0 --print-thoughts
```

A printed reasoning block confirms the typed-parts key is honoured. A turn that
completes without it confirms the request path. Together with the meter comparison
in [billing.md](billing.md), that is the full end-to-end gate.

Command output, status forms, and everyday configuration are in
[user-guide.md](user-guide.md). Failure symptoms and captures are in
[diagnostics.md](diagnostics.md). The evidence rules are in [evidence.md](evidence.md).
