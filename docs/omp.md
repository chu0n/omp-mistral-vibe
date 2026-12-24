# OMP integration

The plugin registers Mistral Vibe as an ordinary Oh My Pi (OMP) provider. This
page records the host surface it depends on, what that surface accepts, and how to
re-check it on a new host release. The packed loopback smoke targets stock OMP
`19.8.14`, pinned in `fixtures/omp/package.json`. Earlier runtime and billing
controls are historical; see
[evidence.md](evidence.md#r10-omp-1949-compatibility-recheck).

OMP's runtime behavior is the contract. The published type definitions are not:
they describe surfaces the binary never shipped, and a key can be typed,
documented, and inert at the same time. Everything below was checked against the
binary or a running host, and anything neither documented by OMP nor guaranteed by
it is marked as measured.

## Component and state map

| Component | Role |
|---|---|
| OMP host | Registers the provider, projects each model through an internal allowlist, owns the credential store, session store, transport, and chat-stream watchdog. Calls `fetchDynamicModels` and resolves a provider header function on every request. |
| `extensions/index.ts` | Registers the provider stream, usage adapter, login entry, footer lifecycle, and `/mistral-vibe`; no global request hook or independent poll timer. |
| `extensions/lib/provider.ts` | The provider record: reviewed/default membership, optional live discovery, metadata block, header function, per-model compat flags, login entry, and `oauth.modifyModels`. |
| `extensions/lib/catalog.ts` | Reviewed membership and policy; optional live fetch, boundary validation, enrichment, unknown rows, identity-scoped roster cache, and failure handling. |
| `extensions/lib/request.ts` | The per-call rewrite: turn classifier, `reasoning_content` strip, `thinking` removal, strict privacy, and the per-row effort clamp. |
| `extensions/lib/native.ts` | Composes payload callbacks, applies selected-credential tenant and user-turn identity, shapes last, and forwards the public native stream with honest missing-usage and empty-EOF handling. |
| `extensions/lib/usage.ts` | Reads selected-credential quota through the host and returns scoped native usage reports without treating informational counters as enforcement. |
| `extensions/lib/plan.ts` | Risk gate and explicit method menu, OIDC/key sign-in, bound refresh, tenant discovery and cache, quota cache, and request deadlines. |
| `extensions/lib/browser-signin.ts` | Console PKCE: URL validation, polling, retry/backoff, API-key exchange. |
| `extensions/lib/browser-oidc.ts`, `oidc.mjs` | Loopback browser PKCE, shared strict discovery/JWT validation, audience destination policy and bound rotating refresh. |
| `extensions/lib/device-auth.ts` | OIDC device grant with interval, cancellation and issuer-lifetime bounds. |
| `extensions/lib/http.ts`, `branding.ts` | One deadline per outbound extension call; the wordmark above command output. |
| Local state | Tenant metadata, quota metadata, live-roster cache, and display preferences. All are identity-suffixed, written `0600`, and hold no token. |
| Proxy | Optional separate Node server with its own credential and roster store; shares OIDC validation rather than duplicating it. It is not part of native turns. |

Dependencies point one way. `index.ts` calls the modules; `request.ts` and
`provider.ts` call `catalog.ts` for the reviewed fallback and projection;
`catalog.ts` calls `plan.ts` for the base URL, headers, and scoped cache path;
`plan.ts` and `device-auth.ts` take their deadline from `http.ts` and import
nothing from the provider, so another harness can reuse them.

The host addresses each published model as `mistral-vibe/<wire id>`; only the wire
id reaches the API. Turn identity is recomputed from the transcript per call, so
the provider keeps no session state. The proxy is not in this path and is not in
the published extension package.

## Provider registration

```ts
pi.registerProvider("mistral-vibe", {
  name: "Mistral Vibe",
  api: "openai-completions",
  baseUrl: "https://api.mistral.ai/v1",
  headers: () => ({ /* resolved per request */ }),
  models: /* bootstrap row in live default; reviewed rows with LIVE_MODELS=0 */,
  fetchDynamicModels: /* default; omitted with MISTRAL_VIBE_LIVE_MODELS=0 */,
  oauth: { name, login, refreshToken, getApiKey, modifyModels },
  stream: providerStream,
  usage: usageProvider,
});
```

| Field | Role |
|---|---|
| `name` | Display name in pickers and the login list |
| `api` | Adapter id, `openai-completions`; the adapter that honours the compat keys |
| `baseUrl` | Endpoint base, read once at registration from `MISTRAL_VIBE_BASE` |
| `headers` | A plain object or a function; a function is awaited on every request |
| `models` | Live default registers a bootstrap row and discovery replaces membership; `MISTRAL_VIBE_LIVE_MODELS=0` uses reviewed rows |
| `fetchDynamicModels` | Registered by default. Receives the resolved key; stock hosts pass no abort signal and do not cancel discovery on a session switch or shutdown. The extension aborts its own in-flight fetch on those events. A newer host may pass `{ apiKey, baseUrl, signal }`; it is combined with the lifecycle signal |
| `oauth.login` / `refreshToken` / `getApiKey` | The login handler, the refresh before expiry, and the request bearer from a stored credential |
| `oauth.modifyModels` | Restores per-row pricing state, vendor context and unknown output caps after host projection. Console-minted/pasted keys use OAuth shape with `mode: "api_key"` so this supported hook runs |
| `stream` | Provider-scoped wrapper around prepared model/API-mapped options; delegates once to the public adapter |
| `usage` | Selected-credential native usage reports consumed by OMP and the thin footer |

Stock `19.7.0` does not expose a cache scope for a custom provider.
The account-aware `discoverModels` override wraps existing built-in managers,
not the manager installed by the custom provider's `fetchDynamicModels`; a 19.7.0
probe confirmed a custom provider's `discoverModels` is never called, though the
same hook runs for a built-in provider ([R42](evidence.md#r42-omp-1970-extension-capability-probes-2026-12-16)).

Handler signatures are looser in practice than the types suggest. The host calls
`login` as `(providerId, callbacks)`, and a host that passes only callbacks also
works. OMP can pass a refresh reason as the third argument of `refreshToken`;
the plugin's hook only needs the credentials and signal.

## Model projection

`registerProvider` projects each model record through an internal allowlist, so
keys outside it are dropped silently: no warning, no event, no registration error.
A misspelled key has no effect, and the only symptom is missing behavior.

| Key | Effect | Used here |
|---|---|---|
| `id` | Wire model id and the suffix of the addressable name | Live ids |
| `name` | Display label | Reviewed name, else the vendor label |
| `input` | Accepted modalities; `["text", "image"]` marks vision | Per model |
| `cost` | Four USD-per-million rates | Reviewed rates or a matching public model card; `cacheWrite` is 0 |
| `pricingStatus` | Dropped at registration, restored by `oauth.modifyModels` | `free` for the reviewed free row, `unknown` for an unpriced live row |
| `contextWindow` | Context budget the host plans against | Reviewed value; null for an unreviewed live row without a vendor window |
| `maxTokens` | Local planning budget only; no implicit cap is sent | Reviewed policy, a matching public card's cap, or null if unknown |
| `reasoning` / `thinking` | Capability flag and picker ladder | `thinking.mode: "effort"` and the vendor's `efforts` with `none` filtered out; no `effortMap`, so the host clamps an unserved level itself |
| `headers` (per model) | Caller/model request headers | Wrapper removes stale tenant copies before adding the selected credential's tenant |
| `compat.thinkingFormat` | `openai` sends `reasoning_effort` instead of `thinking` | Yes |
| `compat.supportsReasoningEffort` | Declares that the endpoint accepts the effort field | Yes |
| `compat.maxTokensField` | Names the body field carrying the cap | `max_tokens` |
| `compat.supportsStore` | `false` suppresses the host's `store` field | Yes |
| `compat.mistralReasoningContentParts` | Enables parsing of typed thinking parts | Yes; undocumented by the host |
| `compat.extraBody` | Static body fields merged into every request | Vibe metadata and allowed catalogue sampling defaults |
| `compat.reasoningDisableMode` | Native disabled-reasoning policy | `none-effort` only for Medium and DeepSeek |

Keys that do nothing here: `thinkingLevelMap` (type-definition only),
`before_provider_headers` (no such hook; a `headers` function is the supported
route), and `samplingParams` (not whitelisted). `oauth.modifyModels` is registered
only for a static `models` list, so a dynamic-only provider cannot use it.

## Catalogue limits on stock OMP

The default uses live membership. OMP builds one provider-wide picker.
`oauth.modifyModels` receives the first stored OAuth row, not the session's
selected row. It projects only that row's scoped roster or the reviewed table.
Discovery can use a different row (the host peeks for a usable key), and its
provider-wide cache cannot distinguish the two. Neither another workspace nor
another account in the same workspace can supply the projected roster. When
the projected row has no roster, models unique to a sibling or unavailable to
the discovery row may be absent. Use another OMP profile when you need its
separate picker. `MISTRAL_VIBE_LIVE_MODELS=0` uses the reviewed table directly.

Live membership consequences:

| Case | Behavior |
|---|---|
| Successful roster | Exactly the returned ids become addressable; a reviewed id keeps reviewed price, name, and output policy |
| Successful empty roster | Empty picker. Distinct from failure; no reviewed rows return |
| Failure | The last roster stored for the same profile, endpoint, credential, and tenant; with none, the reviewed rows, labelled `reviewed fallback` |
| `401` / `403` | The stored roster is retired as a tombstone and is never served, so the revoked live list cannot return. The picker keeps the reviewed rows and a later failure uses the reviewed floor |
| Cancellation or deadline | Nothing published or persisted |
| One malformed live entry | That entry is skipped; the other entries stay live |
| Top-level payload that is not a catalogue | The attempt is a failure and fallback applies |
| Valid but ineligible entry | Skipped (no tool calls, another provider, plan lock); a roster may therefore be a successful empty one |
| Corrupt or future-stamped stored row | Skipped or treated as expired; the snapshot is revalidated, not silently shrunk |
| Unreviewed live id | Keeps the seat's context and ladder; a public card can supply rates and a planning cap. No implicit wire cap |

`/mistral-vibe status` reports the session's resolved row under `Selected
catalogue`, and the host model count under `Global picker`. The two can differ.
An undiscovered session row says `discovery not run` even if a sibling's
discovery populated the picker.

Remaining limits:

- **Legacy API-key login in live mode.** OMP runs `modifyModels` only for an OAuth
  credential. On session start the extension migrates a single unambiguous legacy
  API-key row through the supported auth API; a multi-account store or an API the
  host does not expose still needs one re-login. The static opt-out labels the free
  row without that hook.
- **Live cache/cancellation.** The host's discovery cache is provider-keyed for
  roughly two hours and can suppress a network refresh. OMP passes no abort
  signal to `fetchDynamicModels`. The extension aborts its own
  in-flight discovery on `session_switch` and `session_shutdown`; a pending
  credential lookup is generation-guarded so it cannot start a refresh for a
  session that already ended. This is plugin-local lifecycle cancellation, not
  host-request cancellation; only a host that forwards `context.signal` can
  cancel the host's own deadline. `MISTRAL_VIBE_LIVE_MODELS=0` avoids both host
  dependencies.
- **Vendor policy.** Seat attribution remains measured behavior, not a guarantee.

Discovery captures its scope before the first await. An older discovery cannot
overwrite a newer outcome for that same scope. A cached empty response remains
authoritative during a transport failure.

## Native usage and the footer

The plugin registers `usage: UsageProvider`. The fetcher uses only the selected API
key or OAuth access token with its own identity. Missing credentials, endpoint
mismatch, or an OAuth credential without its tenant do not fetch another account's
quota. The host supplies fetch, cancellation, cache freshness, and request sharing.
An OIDC row with no established audience is not probed. OMP drops the audience
from its usage projection, so the adapter reads the binding captured from the
full stored row or its credential-bound metadata. An issuer's OIDC discovery
document does not specify the Mistral API resource for a particular grant.

Only explicit PAYG off produces an enforced monthly seat limit. When Mistral
also supplies a weekly window and reset, OMP tracks it as a separate limit.
A weekly window without an upcoming reset stays informational. PAYG true, missing,
or malformed values produce metadata/notes, not an invented spend cap. The
API guard is always informational. The host has no informational-only `UsageLimit`
flag, and its health path treats 100% as exhaustion, so these counters must not
become normalized enforcement limits.

The native monthly footer whitelists `alibaba-token-plan`, `cursor`, and
`opencode-go`, not `mistral-vibe`. A thin custom footer therefore reads the selected
credential's native reports; no independent network poller remains. Reports match
the selected host credential row and a stable profile/endpoint/tenant scope, so
token rotation does not hide the same account's cached meter. A merged host report
is matched through every contributing `credentialIds` entry. A read that started
for one account is revalidated after every await, and a matching
invalidation/shutdown advances a revision guard so late work cannot repaint.

Existing `compaction.modelThresholds` supports exact fixed rules without plugin
settings; see
[models.md](models.md#context-window-versus-compaction-threshold).

## Events and command context

| Event | When | Used here |
|---|---|---|
| `session_start` | Session opens | Yes; reads host usage reports, paints the selected meter, and requests online discovery for this provider only |
| `turn_end` | Turn settles | Yes; repaints the footer from the host-owned usage cache |
| `session_shutdown` | Session ends | Yes; unsubscribes credential generation, aborts in-flight discovery, and invalidates pending display work |
| `session_switch` | Selected session changes (`19.4.9`) | Yes; aborts in-flight discovery, resets the footer identity and repaints, and starts the new session's refresh |
| `credential_disabled` | Host disables a credential, excluding user removal | Yes; clears only a matching displayed credential |
| `credentials.onGeneration` (`19.8.14`) | Any stored credential snapshot change, including `/logout` | Yes; clears the footer when the displayed row is gone, while token rotation keeps it |
| `before_provider_request` | Before a session request | Not registered; provider `stream` owns shaping |
| `after_provider_response` | Response-headers stage | No; it carries no usage, body, or error |
| `turn_start` | Every model call, not once per user turn | No; the cadence splits one user turn |

Request shaping is provider-scoped, not tied to a global session event.
`extensions/index.ts` imports `streamOpenAICompletions` from the public
`@oh-my-pi/pi-ai/providers/register-builtins` subpath and injects it into provider
creation. That is the host's guarded adapter, not the lower-level raw stream: it
retains native stall handling as well as provider timeouts. There is no generic
stream recursion or custom SSE parser. The wrapper composes caller `onPayload` and
shapes the resulting payload last; effort comes from the API-mapped request
payload, never a session picker.

`registerCommand(name, { description, getArgumentCompletions, handler })` calls the
handler with `(args, ctx)`. The fields used here:

| Field | Use |
|---|---|
| `ctx.modelRegistry.getApiKeyForProvider(id)` | Resolves the selected credential identity for command/doctor/report selection |
| `ctx.sessionManager.getSessionId()` | Session identity for `status` and `doctor` |
| `ctx.hasUI`, `ctx.ui.notify`, `ctx.ui.setStatus`, `ctx.ui.theme` | Output and the persistent status row; theme access is guarded because RPC has no theme |
| `ctx.getContextUsage()` | Live token estimate and window for the context suffix |
| `ctx.modelRegistry.authStorage.usage.reports({ provider })` | Host-owned report freshness and sharing for the footer |
| `ctx.modelRegistry.authStorage.credentials.onGeneration` | Native credential snapshot changes; clears the footer immediately when the displayed row is removed |
| `ctx.ui.searchSelect` / `ctx.ui.select` | Host workspace picker after browser approval; numbered prompts remain the headless/CLI fallback. Not used for the sign-in method because an extension dialog replaces OMP's login sheet and hides its browser link |

There is no `getCredential` on the context; `getApiKeyForProvider` is the supported
path, and for this provider the value it returns is the OIDC id token or the Vibe
key. No command prints it: `doctor` reports credential presence only.

A registered command can run without a terminal through the host's RPC `prompt`
call, and no model request is made. The request must carry an `id`; omitting it
sends the text to the model instead:

```json
{"id":"<id>","type":"prompt","message":"/mistral-vibe doctor"}
```

## Thinking

The host clamps an unserved level against the row's own `thinking.efforts`, and
the provider stream's composed `onPayload` applies the same clamp last, where the
prepared payload's effort wins over session picker state. No alias map is
declared, so the ladder the picker shows is the vendor's. Ladder semantics are in
[models.md](models.md#reasoning-ladders).

Rendering is separate from sending. `delta.content` changes shape mid-stream, from
typed parts to a plain string; a client must accept both. The host parses typed
thinking parts only when the model declares `compat.mistralReasoningContentParts`,
an undocumented key present since `18.14.0`. Setting that key without
`thinkingFormat: "openai"`, or the reverse, degrades quietly: reasoning arrives
unrendered, or the effort level is dropped before the request leaves. Neither
combination produces a failed call, which is why both are checked by behavior.

The API's assistant schema has no `reasoning_content`, and a replayed one is
rejected. The shaper deletes it from every message; reasoning replay travels inside
`content` as a typed part.

## Tool, image and structured-output parity

The provider edits only fields the vendor's schema rejects or the CLI fixes:
`metadata`, `session_id`, `reasoning_effort`, a missing `top_p` under greedy
sampling, and the removal of `parallel_tool_calls`, `prompt_cache_key`,
`thinking`, per-message `reasoning_content`, `min_p` and `repetition_penalty`.
Temperature is never invented: the host's `-1` setting stays an omitted field,
so the provider default applies. Tools, `tool_choice`, `response_format`, image
parts, `tool_calls`, stop sequences and every other host field pass through
untouched. A unit test pins that boundary.

Live checks on OMP 19.7.0 with a real seat:

| Host feature | Observed |
|---|---|
| Several tool calls in one assistant message | `mistral-large-4-0` returned two `bash` calls; both executed, then `TWO-DONE` |
| Thinking plus a tool call, then a replayed turn | `reasoningTokens` 142 and 12, thinking blocks present, tool ran, no `reasoning_content` rejection |
| Image input | a 64×64 red PNG answered `red` |
| Image returned by a tool | `read` on the PNG answered `red` |
| `--output-schema` | `yield` retried two malformed shapes, then submitted `{"color":"red"}` and the run succeeded |
| Cost and cache accounting | paid turn reported cost and `cacheRead` 10 752; the seat budget moved, the API budget did not |
| Abort | an RPC `abort` during a long stream ended the turn `aborted`, returned `success`, and the next prompt answered `alive` |
| `/compact` | compaction returned a summary, and a later prompt recalled `ORBITAL-7` from it |
| Sampling | `temperature: 0` with `topP: 0.5` reached the wire as `0/0.5`; provider default omitted temperature; `min_p` and `repetition_penalty` are removed before the wire because the vendor rejects them with HTTP 400 |

## Headers

Provider headers carry the host session id in `x-affinity`, not a remembered
tenant. The provider stream uses the exact selected
`options.apiKey` to look up its explicit tenant binding. It removes old
organization/workspace copies from model and caller headers case-insensitively,
then adds only the selected credential's tenant. Plain keys have no tenant.

`oauth.getApiKey` registers the binding; the stream uses the account and
organization from the native attempt to disambiguate rows even if their bearer
strings match. Standard `orgId`/`projectId` take precedence over an older
shadow tenant. Supplied Authorization and tenant headers cannot override the
selected row. Console-minted and manual keys have no OIDC tenant.
Doctor resolves only the selected key's explicit tenant. No ambient memo or unbound
metadata file can supply another account's headers.

## Compatibility matrix

| Component | Version | Kind | Consequence |
|---|---|---|---|
| OMP | 19.8.14 | Packed smoke target | Loopback tests cover login, model discovery, selected workspace routing and native turns |
| OMP | 19.8.11 | Previous packed target | Earlier extension, tool-call and model-discovery contract |
| OMP | 19.7.0, 19.6.1 | Historical tested hosts | See [R41](evidence.md#r41-omp-1970-compatibility-2026-12-16) |
| OMP | 19.6.0 | Historical tested host | Packed plugin passes stock-host loopback smoke; see [R36](evidence.md#r36-omp-1960-and-vibe-323-2026-12-13) |
| OMP | 19.4.9 | Historical tested host | Guarded stream, catalogue, TUI, request limits and dated live billing controls |
| OMP | 19.4.8 | Historical tested host | Joined host/TUI controls, browser login, six live catalogue turns. Superseded by 19.4.9 for current support |
| OMP | 19.4.1–19.4.5 | Supported surface | Same extension surface; `19.4.5` is the negative control for the `model_length` stop |
| OMP | 18.14.0 or newer | Minimum for typed thinking parts | The compat key exists from this release; older hosts lose reasoning text |
| OMP type definitions | 1.7.0 | Reference only | Separate version scheme; describes keys the host never reads |
| Vibe CLI | 3.2.9 | Upstream source reference | Same Mistral billing and sampling contract as 3.2.8; request-side animated-GIF filtering and OIDC migration changes |
| Vibe CLI | 3.2.8 | Historical billing and sampling reference | Weekly budget window, explicit entitlement, and server-owned sampling for Flash and Nano |
| Vibe CLI | 3.2.7 | Historical source reference | 3.2.5 made Large 4 sampling server-owned and added a CLI workspace picker. OMP keeps its own account selection |
| Vibe CLI | 3.2.4 | Captured wire/auth reference | Regional API origins, org/workspace selection, locked catalogue entries (`requires`), greedy `top_p` |
| Vibe CLI | 3.2.3 | Historical wire/auth reference | Browser callback and rejected-sign-in guidance; live catalogue temperature defaults |
| Vibe CLI | 3.2.2 | Historical wire/auth reference | Source-audited greedy sampling and OIDC; independent real browser login and rotating refresh validated |
| Vibe CLI | 3.2.1 | Historical wire reference | Original request and billing captures |
| Mistral API | `https://api.mistral.ai/v1` | Vendor contract | Field strictness and the allowance split are the vendor's |

Earlier versions are not maintained. The extension's own version is in
`package.json`; additional host evidence is in
[evidence.md](evidence.md#r5-omp-1948-recheck) and
[evidence.md](evidence.md#r10-omp-1949-compatibility-recheck).

Several behaviors the provider relies on are measured rather than documented:
hyphenated provider ids and id-keyed credentials, the login-prompt pattern, the
response event payload, the UI and timer context, the RPC command form, and
`headers` resolved as a per-request function. They work in the tested builds; no
host document promises them, and each is a candidate for silent change.

| Surface | Documented | Risk |
|---|---|---|
| `compat.mistralReasoningContentParts` | No | Highest: removal is silent |
| `headers` function resolution | Measured | A change shows up as a `401` after the next sign-in |
| `compat.supportsStore`, `maxTokensField`, `thinkingFormat`, `extraBody` | Yes | Ordinary churn; a change surfaces as a request-shape defect |
| `compat.supportsReasoningEffort` | Measured | Watch the captured `reasoning_effort` field |
| The model projection allowlist | Yes | A key leaving the allowlist is dropped silently |
| `before_provider_request` payload replacement | Yes | A read-only payload would freeze the per-call fields |
| `after_provider_response` shape | Measured | No impact while unused; it rules the event out for usage |
| The `Enter code:` row parser | Measured | A miss prints the paragraph; the URL and code still appear |
| `oauth.login` returning a string, `callbacks.fetch` | Yes in 19.4.4 | A string stores a true API-key row; the injected fetch carries the host retry policy |
| `getContextUsage` and themed status text | Yes | A miss costs the context suffix or the colors, not a turn |

## Upgrade and re-verification

Run the list in order. A release is adopted only after it passes; recording the
outcome comes before adjusting the provider.

1. **Record the release.** Keep the version and the date, and note every behavior
   that changed. An observation lands in the evidence record before it lands in
   code.
2. **Search the binary.** The JavaScript is embedded in a native executable, so the
   search must be binary-safe.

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
   | `discoverModels`, `fetchDynamicModels` | At least 1 each | Both still present; this provider registers `fetchDynamicModels` |

   Do not search for the projection's internal identifier: it is a minified name
   and changes between builds. Test the projection behaviorally instead, through a
   picker level, a header on the wire, or a price label.
3. **List the catalogue.** `omp models` and `omp models refresh` must show the ids
   the seat currently returns under `mistral-vibe/*`, with reviewed rows enriched.
   Capture the `/model-catalog?surface=vibe-code` request to confirm discovery runs;
   a reviewed row the seat omits must be absent. With a second credential, refresh
   and confirm the roster changes.
4. **Run one turn with reasoning.** `--print-thoughts` must print thinking text and
   the interface must show a thinking block. A blank means the compat key is no
   longer honored.
5. **Run one two-call turn.** Force a tool call and capture both requests: the
   message id must be identical across the round trip, the second call must report
   `secondary_call`, and the next user turn must increment the index.
6. **Check the price label.** Every reviewed paid id must render a per-million
   figure, and the reviewed free id must render `free` after an OAuth-shaped
   login. A legacy API-key credential stays unknown until one re-login.
7. **Check headers after a sign-in.** In a throwaway home, sign in and run a turn:
   both tenant headers must be present without restarting, and affinity must equal
   the session id.
8. **Check the credential key.** The stored credential must be readable under the
   exact provider id; a rename needs one sign-in.
9. **Inspect the login prompt.** One copyable code row plus the URL, with no second
   shortcut line.
10. **Check the command layer.** Invoke `/mistral-vibe status` through RPC `prompt`
    with an `id` and confirm the reply arrives without a model request. With a UI,
    confirm the row appears and late display work cannot repaint after shutdown.
11. **Exercise auth and the meters.** Sign-in and a refresh must work. A
    token-endpoint failure that left the grant unspent must block that row for
    five minutes rather than loop; only a refusal the plugin cannot recover from
    (`invalid_grant`, an unbound credential) may disable it and ask for `/login`.
    Two sign-ins for one provider must stay two rows that OMP routes between, each
    with its own meter. The seat meter must move on a normal turn and the API
    meter must stay flat.
12. **Confirm the watchdog.** A silent stream must still be bounded and retried. The
    effective value under the default is unknown, so name an explicit value.

### Reject the release if

- `--print-thoughts` prints no reasoning, or the interface shows no thinking block.
- A stream delivers only a string, never a typed list, or the reverse.
- The two calls of one round trip carry different message ids, or the second
  reports `main_call`.
- A reviewed paid id has no per-million figure, a reviewed id the seat still serves
  is missing, or a reviewed id the seat now omits is still listed.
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
| Legacy API-key label | A multi-account store can skip the session-start migration | Re-login once; a single row is migrated automatically |
| Live discovery cache (about two hours) | Plain `omp models` can retain cached membership after a login or vendor update | Run the native `omp models refresh`; session startup also refreshes online. The credential-scoped modifier prevents another account's cached membership from becoming authoritative |
| Read-only roster cache | A rejection or failed replacement retires that scope in memory. Past 64 retirements that cannot remove their file, the process refuses every cached roster (and cannot fall back to disk after a permissions fix) until it restarts | Fix the file permissions and restart the host; the trust loss is process-lifetime by design |
| Unusable or contended coordination store | If the SQLite store cannot be opened, or another writer holds it past the 500 ms budget, the attempt has no durable order and skips roster writes; live replies still return and a rejection retires the scope in memory only. Lock attempts are non-blocking slices with timer retries, so the host event loop, footer deadline, and cancellation keep running | Keep the cache directory writable. Leftover `.lock` files from older versions are inert and need no cleanup |
| Mixed plugin versions | The durable generation orders attempts only between processes that use it; a pre-SQLite process still writing the same profile is not coordinated | Run one plugin version per profile |
| Discarded evidence floor | Bounded cleanup can discard the per-scope row an old in-flight attempt would need; attempts at or below the discarded floor are refused conservatively, so that reply answers live but is not cached | Start a new discovery; its generation is above the floor and is cached normally |
| No host cancellation signal at the 15 s deadline | Stock `19.7.0` still registers a runtime discovery callback without forwarding the signal to the extension. The plugin uses its own deadline and cancels on session switch or shutdown. | Set `MISTRAL_VIBE_LIVE_MODELS=0` to avoid discovery |
| Plugin code changed but behavior did not | `/reload-plugins` reloads skills, commands, agents and MCP; the host explicitly leaves extension hooks and tools unchanged | Restart OMP after editing `extensions/`; a linked profile picks the file up only at start |
| Discovery survives session switch/shutdown in stock host | OMP does not cancel runtime discovery on `session_switch`/`session_shutdown`; the plugin aborts its own in-flight catalogue fetch on both. This is plugin-local lifecycle cancellation, not host-request cancellation; a stale attempt writes no roster or status | None required; a host that forwards `context.signal` can replace the plugin-local signal |
| Session-pinned account versus model projection | The host gives `modifyModels` its default OAuth account, not the session's pin. Picker membership can differ from the account used for the actual request; request and usage tenants still follow the selected bearer | Use one account per profile when account-specific membership differs; a session-aware projection needs a host API |
| Lost rotating response | Local write-ahead state prevents recorded grants from being replayed, but cannot recover a replacement the issuer committed and never delivered | Sign in afresh; keep safety state and the credential store writable |
| Vendor billing and cache policy | Client metadata cannot contractually guarantee an allowance or an undocumented prompt-cache lifetime | Treat measured attribution as dated evidence, retain risk consent, and use native cost/compaction settings without inventing a vendor TTL |
| Reviewed enrichment drift | A price, name, or output policy can lag the vendor page | Re-read the seat catalogue and vendor pages before a release; membership needs no release |
| Monthly footer | Native whitelist excludes `mistral-vibe` | Keep the thin footer consuming native reports |
| PAYG/informational limits | Host lacks informational-only limit semantics | Enforce only explicit non-PAYG seat; keep other counters in metadata/notes |
| Idle logout on older hosts | OMP before `19.8.14` lacks `credentials.onGeneration`, and `credential_disabled` excludes user removal | Upgrade to `19.8.14` for immediate clearing; older hosts clear on the next read |
| `/usage` provider card title | OMP resolves it only from its catalogue `connected-name`/`name` rules; extension registration has no display-name field | The card keeps `mistral-vibe`; the account line carries email and workspace display name. OMP needs an extension display-name hook to change it |
| Extensions cannot write settings | The stream watchdog cannot be tuned by the provider | Set `providers.streamIdleTimeoutSeconds` in host settings |
| No raw credential accessor on the command context | A command cannot read the credential directly | Use `getApiKeyForProvider` |
| Silent key projection | A wrong key produces no error | Test behavior: a picker level, a wire header, a price label |
| RPC login is text-only for the code row | An RPC client cannot copy the code with Enter | Use the interactive dialog for the code |
| Old sessions reference `vibe/<model>` | A restored session cannot resolve the current provider | Switch the model once, or start a new session |

What breaks first, in order: the typed-parts compat key (silent); the
provider-scoped stream dispatch (missing selected-tenant headers and final
shaping); `supportsStore` (loud `422` on every request); the metadata contract
(turns complete but identity stops tracking); the projection's thinking/compat
keys (picker collapses, clamp keeps requests valid); the session-id accessor
(metadata falls back to the process identity); the UI/timer context (row
disappears, turns unaffected); the adapter name (models stop appearing); a vendor
change (traffic moves to the API allowance and eventually `402`).

## Host-native surfaces

The provider adds three provider records, four event handlers, and one command.
Everything else belongs to OMP.

- Sessions: the session store, resume, and delete are the host's. The provider
  keeps no session state; the message id is recomputed per call.
- Plugins: installation and removal are the host's, and the provider runs
  in-process, so a reinstall cannot orphan anything it started.
- Skills: the provider registers none and reads none.
- Credentials: sign-in, sign-out, and the credential block are the host's state
  machine, keyed by the exact provider id. The provider supplies the handlers and
  stores no secret of its own.
- Privacy: strict mode is the provider's own switch and does not alter host
  behavior.

Verifying an install: `omp plugin doctor` must report no errors in the tested
profile, then `omp models` must list the seat's current ids under
`mistral-vibe/*`, and one `--print-thoughts` turn must show a reasoning block. A
turn that completes without it confirms the request path but not the compat key.
Command output and daily configuration are in [user-guide.md](user-guide.md);
failure symptoms and captures are in [diagnostics.md](diagnostics.md).
