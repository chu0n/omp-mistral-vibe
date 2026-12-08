# OMP integration

The plugin registers Mistral Vibe as an ordinary Oh My Pi (OMP) provider. This
page records the host surface it depends on, what that surface accepts, and how to
re-check it on a new host release. The current checkout was tested on OMP
19.4.8, including live catalogue turns and billing comparisons. Earlier
19.4.4, 19.4.1, and 19.4.2 observations remain historical.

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
  models: [],                       // membership comes from discovery
  fetchDynamicModels: (apiKey, context) => /* ... */,
  dynamicModelsCacheScope: (apiKey) => /* opaque scope string */,
  oauth: { name, login, refreshToken, getApiKey },
  stream: providerStream,
  usage: usageProvider,
});
```

| Field | Role |
|---|---|
| `name` | Display name in pickers and in the login list |
| `api` | Adapter id, `openai-completions`; the adapter that honours the compat keys below |
| `baseUrl` | Endpoint base, read once at registration from `MISTRAL_VIBE_BASE` |
| `headers` | A plain object or a function; a function is awaited on every request |
| `models` | Empty here: every row is discovered, so a successful roster is the whole list |
| `fetchDynamicModels` | Receives the resolved key and, on a patched host, `{apiKey, baseUrl, signal}` |
| `dynamicModelsCacheScope` | Opaque credential/workspace scope; the host hashes it with provider and base URL |
| `oauth.login` | The device-grant or key handler behind a login row |
| `oauth.refreshToken` | Called as `(credentials, signal)` before expiry |
| `oauth.getApiKey` | Called by the host to obtain the request bearer from a stored credential |
| `stream` | Provider-scoped wrapper around prepared model/API-mapped options; delegates once to the public OpenAI adapter |
| `usage` | Selected-credential native usage reports consumed by OMP and the thin custom footer |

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

`oauth.getApiKey(credential)` returns the selected device credential's access
and records its explicit tenant against that identity. Request code uses only
that binding; an unrelated memo or metadata file cannot supply tenant headers.
Plain keys have no tenant and no refresh. Metadata caches bind the active
profile, endpoint, and credential; meter caches additionally bind workspace.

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

The gate exists in the extension because the host's own warning string is read
from its built-in provider catalogue, and a custom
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
flows clear the selected identity's tenant binding, not another account's cache.

### Refresh and rotation (device grant only)

The API-key rows never reach this path. For the experimental device grant, the id
token lives about fifteen minutes. The host compares the stored expiry with
the current time and calls the refresh handler; the extension schedules nothing.
The refresh handler performs fallible work before spending the token:

1. Resolve the tenant from the credential or its identity-bound metadata.
2. If absent, rediscover with the still-valid old id token.
3. Read convenience quota before rotation, respecting cancellation.
4. POST the rotating grant once; perform no asynchronous validation afterward.

The ordering is deliberate. The refresh token is single-use and rotates on every
successful refresh, and the host persists the rotated pair only after the handler
returns. A discovery failure after the token was spent would lose the only usable
refresh token, so a discovery failure aborts before the POST and leaves the
account one sign-in away from recovery.

The rotating token POST is single-attempt: no automatic replay on `429`,
`5xx`, cancellation, or ambiguous network failure. Discovery/poll/sign-in
exchange retries remain separate. Aborted final validation returns no
credential or cache writes. API-key credentials skip refresh entirely.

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
only symptom is missing behaviour. The list below describes the patched host;
stock `19.4.8` drops `pricingStatus`, defaults a missing limit, and takes
membership from a static-plus-dynamic union.

| Key | Effect | Used here |
|---|---|---|
| `id` | Wire model id, sent as `model`, and the suffix of the addressable name | Live ids |
| `name` | Display label | Reviewed name, else the vendor label |
| `input` | Accepted modalities; `["text", "image"]` marks vision | Per model |
| `cost` | Four USD-per-million rates: `input`, `output`, `cacheRead`, `cacheWrite` | Reviewed list prices; `cacheWrite` is `0` because there is no cache-write fee |
| `pricingStatus` | Per-row price state, forwarded by the patched host | `free` on the reviewed free tier, `unknown` on an unreviewed live id, otherwise absent |
| `contextWindow` | Context budget the host plans against; `null` means unknown | Per model; `null` only where the vendor is silent |
| `maxTokens` | Output cap, requested through `compat.maxTokensField`; `null` means unknown and sends no cap | 128 000 or 32 000 on reviewed rows, `null` on an unreviewed id |
| `omitMaxOutputTokens` | Patch-side flag that drops the wire cap instead of substituting one | Not set; `maxTokens: null` already expresses it |
| `reasoning` | Capability flag on the record | `true` on every registered row; the ladder comes from `thinking.efforts` |
| `thinking.mode` | Selects the effort ladder; must be `effort` | Yes |
| `thinking.efforts` | Levels the picker offers | Per model, with `none` filtered out |
| `thinking.effortMap` | Level-to-wire resolution the host applies | Built from the clamp |
| `headers` (per model) | Caller/model request headers | Wrapper removes stale tenant copies before adding the selected credential's explicit tenant |
| `compat.thinkingFormat` | `openai` sends `reasoning_effort` instead of a `thinking` field | Yes |
| `compat.supportsReasoningEffort` | Declares that the endpoint accepts the effort field | Yes |
| `compat.maxTokensField` | Names the body field carrying the cap | `max_tokens` |
| `compat.supportsStore` | `false` suppresses the `store` field the host adds for unknown hosts | Yes |
| `compat.mistralReasoningContentParts` | Enables parsing of typed thinking parts | Yes; undocumented by the host |
| `compat.extraBody` | Static body fields merged into every request | The metadata block and `parallel_tool_calls` |
| `compat.reasoningEffortMap` | Level map read before `thinking.effortMap` | Declared in the record type, never populated |
| `compat.supportsPromptCacheKey` | Enables native prompt-cache policy | True on every reviewed model; explicit keys and retention none remain native-owned |
| `compat.reasoningDisableMode` | Native disabled-reasoning policy | `none-effort` only for Medium and DeepSeek; other models retain omission |

Keys that do nothing here:

| Key | Reality |
|---|---|
| `thinkingLevelMap` | Type-definition only; no host implementation |
| `before_provider_headers` | A hook that does not exist; a `headers` function is the supported route |
| `samplingParams` | Not whitelisted, so it is dropped like any other unknown key |
| `pricingStatus` on stock `19.4.8` | Catalogue-only; never copied onto an extension model. The host patch forwards it |

## Thinking

Three mechanisms exist and resolve in a fixed order:

1. `compat.reasoningEffortMap`, when the host resolves a level.
2. `thinking.effortMap`, which this provider populates.
3. A final per-call clamp in the provider stream's composed `onPayload`; the
   prepared payload's effort wins over any session picker state.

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

On stock OMP `19.4.8`, `pricingStatus` is read from the host catalogue and never
copied onto an extension model. The label is derived from `cost` alone: the host
prints `free` when all four rates are zero and a per-million input/output figure
otherwise. Non-zero list prices are therefore the only way to stop a paid model
from rendering as free, and an unknown dynamic price cannot safely be represented
at all.

The host patch adds a per-row `pricingStatus` and a nullable `maxTokens`:
`free` stays free on the reviewed free tier, a reviewed paid row keeps its
per-million figure, and an unreviewed live id is `unknown` and sends no invented
output cap. Provider-wide price rules do not substitute for this; they cannot
distinguish one row from another. OAuth `modifyModels` does not either: the
browser and pasted-key paths store API-key credentials, not OAuth rows, so a fix
placed only on the OAuth path leaves those users uncovered. See
[models.md](models.md#what-the-host-shows).

The figure is what the same tokens would cost on the API, not the subscription
charge. Rates and their sources are in [models.md](models.md).

## Authoritative catalogue contract

Membership is the live roster. This section is the contract the extension and
proxy assume, and the host surface that makes it honest. It is implemented as a
retained patch over OMP `v19.4.8`, commit
`72d16a4da381d0a95df762298decd38a9cb060c1`. A build of that patch passes the
coordinator's catalogue controls (live membership, retirement, empty versus
failure, unknown pricing, null limits, and identity-scoped cache across restart).
It is not part of any published OMP release or the installed Scoop binary, and
the unpatched host keeps the fail-closed behavior described below.

The extension registers `models: []` and `fetchDynamicModels`. Consequences:

| Case | Behavior |
|---|---|
| Successful roster | Exactly the returned ids become addressable; a reviewed id keeps reviewed price, name, and output policy |
| Successful empty roster | Empty picker. Distinct from failure; no reviewed rows return |
| Failure | The last roster stored for the same profile, endpoint, credential, and tenant; with none, the reviewed rows, labelled `reviewed fallback` |
| `401` / `403` | Empty roster; a revoked credential does not keep showing models |
| Cancellation or deadline | Nothing published or persisted |
| Malformed live entry | The payload is not a catalogue: the attempt is a failure and fallback applies |
| Valid but ineligible entry | Skipped (no tool calls, another provider, plan lock); a roster may therefore be a successful empty one |
| Corrupt stored roster | Treated as absent, so fallback runs rather than a silently shrunken roster |
| Unreviewed live id | Registered with `pricingStatus: unknown`, `maxTokens: null`, `contextWindow: null` when absent, and its vendor ladder when the host preserves them; otherwise withheld and counted in `/mistral-vibe status` |

`/mistral-vibe status` reports the host registry's active model count and the
roster outcome (`live`, `live, cached`, `live, empty`, `cached live roster`, `reviewed fallback`,
`catalogue auth rejected`, `no credential`, `discovery not run`), the number
of withheld ids, and a `host cache not credential-scoped` note on a stock host.
It never reports the reviewed table length as live membership.

The minimal host patch is retained as
[`host-patches/omp-19.4.8-dynamic-catalogue.patch`](../host-patches/omp-19.4.8-dynamic-catalogue.patch),
a 10-file unified diff over the pinned commit:

| Unit | Change |
|---|---|
| `packages/coding-agent/src/extensibility/extensions/types.ts` | `ProviderModelConfig` gains `pricingStatus`, `omitMaxOutputTokens`, and nullable `contextWindow`/`maxTokens`; `ProviderConfig` gains `dynamicModelsCacheScope` and a second `fetchDynamicModels` argument `{apiKey, baseUrl, signal}` |
| `packages/coding-agent/src/config/model-registry.ts` | Resolves the discovery identity once per attempt, hashes provider + base URL + scope into the cache namespace, and fails closed when an opted-in scope is missing |
| `packages/catalog/src/model-manager.ts` | Reads the scoped cache after identity resolution, passes the captured identity to the scoped fetcher, and never falls back to a shared provider-id cache when a scope was requested |
| `packages/coding-agent/src/config/custom-models.ts` | Carries `pricingStatus` and preserves an explicit `null` limit instead of defaulting it |
| `packages/coding-agent/src/config/model-patch.ts` | Keeps the same per-row metadata through the merge path |

Properties of that API:

- The host advertises `pi.capabilities.modelCatalog` as
  `{perModelPricingStatus, unknownCaps, scopedDiscoveryCache}`, all required for
  a full-support claim. These are immutable flags read at registration; a
  provider must not infer one from a scope callback running.
  `perModelPricingStatus && unknownCaps` gate inclusion of an unpriced live id.
  Missing pricing withholds those ids and says `host lacks per-model pricing`;
  missing `scopedDiscoveryCache` only drops the cache-isolation claim and says
  `host cache not credential-scoped`.
- Omitted options keep the old extension API: a provider that registers static
  rows, a one-argument hook, or no scope behaves as before.
- Cached rosters are keyed by provider, effective base URL, and the opaque scope.
  Raw credentials and tenant ids are hashed, never stored as keys or logged.
- The scope is resolved before every cache read — online, offline start, and
  restart. An undefined, blank, thrown, or timed-out scope fails closed: no cache
  read, fetch, publish, or legacy-namespace fallback, and the discovery state
  reports the failure.
- Without the patch, the extension still lists live membership, but an unreviewed
  id is withheld with `host lacks per-model pricing` in the status note. That is
  the documented fail-closed state, not a claim of full behavior.

### Reproducing the patched host

The coordinator built this checkout and ran the acceptance controls in
[evidence.md](evidence.md#dynamic-catalogue-joined-acceptance-2026-12-08).
From a clean clone of the upstream repository:

```sh
git clone https://github.com/can1357/oh-my-pi.git omp-host
git -C omp-host checkout 72d16a4da381d0a95df762298decd38a9cb060c1
git -C omp-host apply <path-to>/host-patches/omp-19.4.8-dynamic-catalogue.patch
cd omp-host && bun install --frozen-lockfile
cd packages/coding-agent && bun run build
./dist/omp.exe --version
```

The build also needs the matching native addon at
`packages/natives/native/pi_natives.win32-x64.node` for this platform; it is
git-ignored upstream and is not part of the patch. Run the built executable from
an isolated profile with a disposable `HOME`; do not replace the installed
Scoop binary. The host tests named in the patch cover the projection, fail-closed
scope, cache isolation, and null-limit cases.

## Native usage and compaction policy

The plugin registers `usage: UsageProvider` on OMP `19.4.8`. The fetcher uses
only the selected API key or OAuth access token with its standard
`accountId`/`orgId`/`projectId` identity. Missing credentials, endpoint mismatch,
or an OAuth credential without its tenant do not fetch another account's quota.
The host supplies fetch, cancellation, cache freshness, and request sharing.

Only explicit `payg === false` produces an enforced monthly seat limit.
PAYG true, missing, or malformed values produce metadata/notes, not an invented
spend cap. The API guard is always informational. The host has no
informational-only `UsageLimit` flag, and its health path treats 100% as
exhaustion, so these counters must not become normalized enforcement limits.

The native monthly footer whitelists `alibaba-token-plan`, `cursor`, and
`opencode-go`, not `mistral-vibe`. A thin custom footer therefore reads the
selected credential's native reports; no independent network poller remains.
Joined installed-host usage and synthetic-meter TUI controls passed; see
[evidence.md](evidence.md#joined-offline-acceptance-2026-12-08).

Existing `compaction.modelThresholds` supports exact fixed rules without new
plugin settings. See [models.md](models.md#context-window-versus-compaction-threshold)
for syntax and the distinction between a hard window and Vibe's footer threshold.

## Events

| Event | When it fires | Payload | Used here |
|---|---|---|---|
| `before_provider_request` | Before a session request | Mutable payload | Not registered; provider `stream` owns shaping |
| `session_start` | When a session opens | UI/context | Yes; reads host usage reports and paints the selected meter |
| `turn_end` | When a turn settles | Context | Yes; refreshes the thin footer from host-owned usage cache |
| `session_shutdown` | When a session ends | Context | Yes; invalidates pending display work; no poll timer exists |
| `credential_disabled` | Host disables a credential, excluding user removal | Provider and credential identity | Yes; clears only a matching displayed credential |
| `after_provider_response` | Once, at the response-headers stage of a 2xx | Status, headers, request id; no usage, body, or error | No |
| `turn_start` | Every model call, not once per user turn | Turn index and timestamp | No; the cadence splits one user turn |
| `session_before_compact` | Before compaction runs | Timing is the signal; payload not inspected | No; compaction is classified from the transcript |

Payload notes that shaped the implementation:

- Request shaping is provider-scoped, not tied to a global session event.
  `extensions/index.ts` imports `streamOpenAICompletions` from the public
  `@oh-my-pi/pi-ai/providers/openai-completions` subpath and injects it into
  provider creation. Registration uses `config.stream`, not `streamSimple`
  or an API-wide override; there is no generic stream recursion or SSE parser.
- The wrapper composes caller `onPayload` and shapes the resulting payload last.
  Effort comes from the API-mapped request payload, never a session picker.
  Native explicit cache keys and `cacheRetention: "none"` survive untouched.
- Transcript-derived turn fields preserve tool-round-trip identity. The shared
  provider seam also exists for native utility calls; joined checks exercised
  ordinary dispatch and three direct utility calls, not every full workflow.
- Matching invalidation and shutdown advance a revision guard so old reads
  cannot repaint the row. `credential_disabled` is not a logout event:
  idle logout has no guaranteed immediate notification; the next read clears it.

## Headers

Provider headers carry the unchanged Vibe user agent and stable process
`x-affinity`, not a remembered tenant. The provider stream uses exact selected
`options.apiKey` to look up its explicit tenant binding. It removes old
organization/workspace copies from model and caller headers case-insensitively,
then adds only the selected credential's tenant. Plain keys have no tenant.

`oauth.getApiKey` registers that exact binding; OAuth login/refresh objects
also carry standard account/org/project identity. Browser/manual key strings
remain plain strings. Doctor resolves only the selected key's explicit tenant.
No ambient memo or unbound metadata file can supply another account's headers.
Authorization and parsing remain the native adapter's responsibility.

## Command context

`registerCommand(name, { description, getArgumentCompletions, handler })` calls the
handler with `(args, ctx)`. The fields used here:

| Field | Use |
|---|---|
| `ctx.modelRegistry.getApiKeyForProvider(id)` | Resolves the selected credential identity for command/doctor/report selection |
| `ctx.sessionManager.getSessionId()` | Session identity for `status` and `doctor`; request shaping uses native request context |
| `ctx.hasUI` | Chooses between a UI notification and a returned string |
| `ctx.ui.notify(text, type?)` | One-shot command output |
| `ctx.ui.setStatus(key, text)` | Persistent status row; `undefined` clears it |
| `ctx.ui.theme.fg` / `bg` | Theme colours for the status row; guarded, because RPC has no theme |
| `ctx.getContextUsage()` | Live token estimate and window for the context suffix |
| `ctx.modelRegistry.authStorage.usage.reports({ provider })` | Host-owned report freshness and sharing for the thin footer |
| `getArgumentCompletions(prefix)` | Verb and mode suggestions in the TUI |

There is no `getCredential` on the context. `getApiKeyForProvider` is the supported
path, and for this provider the value it returns is the OIDC id token or the Vibe
key. No command prints it: `doctor` reports credential presence only.

The extension runs no independent quota interval. Startup, turn end, and
commands read `ctx.modelRegistry.authStorage.usage.reports({ provider })`.
OMP owns freshness and request sharing. If that surface is unavailable, only
the exact identity-bound metadata cache may be read; no unbound fallback exists.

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
| OMP | 19.4.8 | Tested current stock host | Joined host/TUI controls, browser login, and all six live catalogue turns; paid turns increased the observed seat meter while the exhausted API meter stayed unchanged. Live membership works; unknown pricing and unknown caps are withheld |
| OMP | 19.4.8 + catalogue patch | Contract reference, pinned source only | Adds per-row pricing status, nullable limits, and identity-scoped discovery cache. Not released or installed; a built host still needs the acceptance run in [evidence.md](evidence.md) |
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
   | `discoverModels`, `fetchDynamicModels` | At least 1 each | Both still present. This provider registers `fetchDynamicModels`; `discoverModels` is the built-in takeover hook |
   | `dynamicModelsCacheScope` | At least 1 on a patched host, 0 on stock | The patch marker; zero means the provider runs in its fail-closed stock mode |

   Do not search for the projection's internal identifier: it is a minified name
   and changes between builds. Test the projection behaviourally instead, through a
   picker level, a header on the wire, or a price label.

3. **List the catalogue.** `omp models` and `omp models refresh` must show the
   ids the seat currently returns under `mistral-vibe/*`, with reviewed rows
   enriched. Capture the `/model-catalog?surface=vibe-code` request to confirm
   discovery runs; a reviewed row the seat omits must be absent. With a credential
   for a second identity, refresh and confirm the roster changes.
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
    attached, confirm the row appears and late display work cannot repaint after shutdown.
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
- A reviewed paid id renders as free, a reviewed id the seat still serves is
  missing, or a reviewed id the seat now omits is still listed.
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
| Process-scoped affinity | Header identity remains one UUID per process | Native prompt-cache policy can carry a session key; explicit keys/retention none remain authoritative |
| Stock host drops per-row pricing status and explicit null limits | An unreviewed live id cannot be shown honestly, so it is withheld with a diagnostic | Use a host carrying the catalogue patch; do not substitute zero rates |
| Stock host discovery cache is provider-keyed | A cached roster could otherwise outlive an account switch | The extension refreshes online at session start; the patch scopes the cache |
| Reviewed enrichment drift | A price, name, or output policy can lag the vendor page | Re-read the seat catalogue and vendor pages before a release; live membership itself needs no release |
| Monthly footer | Native whitelist excludes `mistral-vibe` | Keep thin custom footer consuming native reports |
| PAYG/informational limits | Host lacks informational-only limit semantics | Emit enforcement only for explicit non-PAYG seat; keep other counters in metadata/notes |
| Idle logout notification | `credential_disabled` excludes user removal | Clear on next read; immediate idle clearing needs a public credential-removed event |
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
2. Provider-scoped stream dispatch: a missing wrapper would lose selected-tenant
   headers and final billing shaping; verify actual installed-host import/dispatch.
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
omp models                      # the seat's current ids under mistral-vibe/*
omp -p 'reply ok' --model mistral-vibe/mistral-large-4-0 --print-thoughts
```

A printed reasoning block confirms the typed-parts key is honoured. A turn that
completes without it confirms the request path. Together with the meter comparison
in [billing.md](billing.md), that is the full end-to-end gate.

Command output, status forms, and everyday configuration are in
[user-guide.md](user-guide.md). Failure symptoms and captures are in
[diagnostics.md](diagnostics.md). The evidence rules are in [evidence.md](evidence.md).
