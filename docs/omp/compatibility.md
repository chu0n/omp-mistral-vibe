# Compatibility and upgrade policy

This document states which versions of the surrounding software this provider
supports, which parts of the OMP extension surface are treated as a contract,
and what has to be re-checked before a new OMP release is adopted. The key-level
detail lives in [extension-api.md](extension-api.md); the evidence for every
claim is in the [findings ledger](../findings.md).

## Version matrix

| Component | Version | Kind | Consequence |
|---|---|---|---|
| OMP | 19.4.3 | Tested reference | The current build: workspace, login dialog, thinking parts, and the status surface were rechecked here (O-14, O-16, O-22). |
| OMP | 19.4.1 – 19.4.2 | Supported | Same extension surface; 19.4.2 changed agent-core internals and catalog refresh, neither of which this provider imports. |
| OMP | 18.14.0 or newer | Minimum for typed thinking parts | `compat.mistralReasoningContentParts` exists from this release on (P-14, O-12). |
| OMP | older than 18.14.0 | Unsupported | Typed thinking parts cannot be parsed, so reasoning text is lost (P-14, F-5). |
| pi type definitions | 1.7.0 | Reference only | Its own version scheme; describes keys OMP never reads (O-2, O-6). |
| pi-only surfaces | none in OMP | Not applicable | `thinkingLevelMap` and `before_provider_headers` have no OMP implementation (O-2, O-6); a `headers` function covers the second case (O-20). |
| Mistral Vibe CLI | 3.2.0 | Wire reference only | The request shape and billing block mirror this build; its settings are CLI-local (C-1 to C-6). |
| Mistral API | `https://api.mistral.ai/v1` | Vendor contract | Field strictness and the seat/API split are the vendor's (P-3, B-4). |

The ledger records 19.4.3 as the tested build (O-14); 19.4.1 and 19.4.2 use the
same extension surface. The floor stays a minimum rather than a tested range:
18.14.0 is where the typed thinking parts appear (P-14), not a version this
repository has run.

Several behaviours this provider relies on are measured rather than documented:
hyphenated provider ids and id-keyed credentials (O-15), the login-prompt
pattern (O-16), the `after_provider_response` payload (O-17), the UI and timer
context (O-18), the RPC command form (O-19), and `headers` as a per-request
function (O-20). They work in 19.4.1 and no OMP document promises them, so each
one is a candidate for silent change and belongs in every upgrade review.

Undocumented or measured-only surfaces, by risk:

| Surface | Documented | Risk |
|---|---|---|
| `compat.mistralReasoningContentParts` | No (P-14, O-12) | Highest: removal is silent (see Deprecation risks). |
| `headers` function resolution | Measured (O-20) | A change shows up only as a 401 after the next sign-in. |
| `compat.supportsStore`, `compat.maxTokensField`, `compat.thinkingFormat`, `compat.extraBody` | Yes (O-11) | Standard API churn; a change surfaces as a request-shape defect. |
| `compat.supportsReasoningEffort` | Measured (O-11) | Set by this provider; watch the captured `reasoning_effort` field. |
| `thinking`, `cost`, `contextWindow`, `maxTokens` and the rest of the model projection | Yes (O-1) | A key leaving the allowlist is silently dropped. |
| `before_provider_request` payload replacement | Yes (O-7) | A read-only payload would freeze per-call fields. |
| `after_provider_response` headers-only, 2xx-only | Measured (O-17) | No impact while it is unused, but it rules the event out for usage. |
| `onAuth` code-row parsing (O-16) | Measured in 19.4.3 | A change drops the copy-and-open Enter action and the URL line; the same URL and code still print as text. |
| Scoped `loginGroup` getter bridge (O-24) | Not documented | A change to custom-row construction or property lookup drops the nested group; both rows remain flat and usable. |
| `getContextUsage()` and `ui.theme.fg` (O-22) | Yes (types) | A change removes the context fraction or the theme colors from the bar form only. |

## Contractual versus incidental

A contractual surface is one whose change is a breaking change for this
provider. An incidental surface may change freely; nothing here is built on it.

| Surface | Status | Reason |
|---|---|---|
| Model-key projection for the keys in [extension-api.md](extension-api.md) | Contractual | Unknown keys are dropped without a diagnostic, so the projection is the only way a key takes effect (O-1). |
| Provider id as the credential key (O-15) | Contractual | A rename strands the stored credential and costs one `/login`. |
| `headers` accepting a function and resolving it per request (O-6, O-20) | Contractual | It is how tenant headers follow a login without a restart (Q-5). |
| `before_provider_request` receiving a mutable payload and using the return value (O-7) | Contractual | All per-call request shaping depends on it (S-3). |
| `after_provider_response` being headers-only and 2xx-only (O-17) | Contractual, unused | No handler reads it, and it can never carry usage. |
| `session_start` and `session_shutdown` with `ui.setStatus` and managed timers (O-18) | Contractual for the status row | A change costs the meter line, not a turn. |
| A command reachable through RPC `prompt` with an `id` (O-19) | Contractual for headless checks | Diagnostics in CI avoid a model request only through this path. |
| The `Enter code:` row parser (O-16) | Incidental | A miss still prints the URL and code; only copy-on-Enter is lost. |
| The scoped `loginGroup` getter (O-24) | Incidental | A miss leaves two flat login rows; each still signs in. |
| `turn_start` payload `{ turnIndex, timestamp }` (O-8) | Contractual as a payload, unused | The event fires per model call, so it cannot mark a user turn (S-2). |
| `session_before_compact` firing before compaction (O-8) | Contractual as a timing, unused | Compaction is classified from the transcript instead (S-4). |
| `compat.*` semantics listed above (O-11, O-12) | Contractual | They decide the bytes on the wire. |
| `modelRegistry.getApiKeyForProvider` and `sessionManager.getSessionId` (O-10) | Contractual | The command and the metadata both depend on them. |
| Session id stability across resume (S-1) | Contractual | It is the cache hint and the metadata identity. |
| `cost`-driven pricing label (O-5, M-2) | Contractual in effect | Prices are the only way to avoid a false "free" label. |
| Minified identifiers inside the binary | Incidental | They change between builds; the verification recipe never searches for them. |
| Exact label formatting, `free` wording, `$in/out` layout (M-2) | Incidental | Cosmetic; only the presence of non-zero rates matters. |
| Whether the discovery hooks are documented (O-9) | Incidental | They do not fire for extensions, so the catalogue is static regardless. |
| Ordering between hooks within one request | Incidental | No handler depends on another handler's side effects. |
| OMP's log wording and TUI text | Incidental | Nothing parses it. |

The turn boundary is the worked example of the distinction. A per-turn event was
the natural reading of the typed surface, but measurement showed `turn_start`
firing once per model call: a two-call tool round trip opened two turns and
produced two different `message_id` values, both `main_call` (S-2). The provider
therefore derives both fields from the outgoing transcript — `message_id` from
the session id and the user-message count, `call_type` from the last message
role (S-3) — and registers no turn event at all.

Q-5 is answered rather than open. OMP does not re-register a provider after
`/login`, but a `headers` function is awaited on each request, so the tenant ids
written by a sign-in are picked up by the next turn (O-20). The provider uses
that form; the question that remains open is Q-1, a session-aware header, which
the function cannot provide because it receives no session context.

## Upgrade checklist

Run these in order on a new OMP release. Step 2 is documented in full in
[extension-api.md](extension-api.md), under re-verifying against a new OMP
binary; the rest are gates that must be observed, not inferred.

1. **Record the release.** Keep the version identifier, the date, and every
   finding that changes. A change lands in the ledger before it lands in code.
2. **Search the binary and the settings.** Look for
   `mistralReasoningContentParts`, `reasoningEffortMap`, `thinkingFormat`,
   `supportsStore`, `maxTokensField`, `streamIdleTimeoutSeconds`,
   `discoverModels`, `fetchDynamicModels` (present) and for `thinkingLevelMap`,
   `before_provider_headers` (absent), and confirm the setting name with
   `omp config list`. A zero count for the first group, or a non-zero count for
   the second, is a change in the surface.
3. **List the catalogue.** `omp models` and `omp models refresh` must show the
   six ids the seat publishes under `mistral-vibe/*` (M-1). A discovery request
   in the capture log means the hooks have started firing for extensions (O-9,
   Q-4).
4. **Run one turn with reasoning.** `--print-thoughts` must print thinking text
   and the TUI must show a thinking block, across the three content phases: a
   typed list, a mixed list, then a plain string (P-23). A blank means
   `compat.mistralReasoningContentParts` is no longer honoured (O-12, F-5).
5. **Run one two-call turn.** Force a tool call and capture both requests: the
   `message_id` must be identical across the round trip, the second call must
   report `secondary_call`, and a following user turn must increment the counter
   (S-3, F-8). This is the gate for the transcript classifier.
6. **Check the price label.** Every paid id must render `$in/out`; only the
   free-tier id may render `free` (M-2, O-5, F-7).
7. **Check the headers after a login.** In a throwaway home, `omp login
   mistral-vibe`, then run a turn: both `x-external-*` headers must be present
   without restarting OMP, and `x-affinity` must stay one uuid for the process
   (O-20, P-18, B-2). A missing tenant header after a successful login means
   the function form is no longer resolved per request (Q-5).
8. **Check the credential key.** The stored credential must be readable under
   the exact provider id; a rename or a re-registration under another id is
   expected to need one `/login` (O-15).
9. **Inspect the login prompt.** The device prompt must show one copyable code
   row and the URL, with no second shortcut line; otherwise the instructions no
   longer match OMP's pattern (O-16).
10. **Check the command layer.** Invoke `/mistral-vibe status` through RPC
    `prompt` with an `id` and confirm the reply arrives without a model request
    (O-19). With a UI attached, confirm the `mistral-vibe` status row appears
    and its timer is cleared on shutdown (O-18).
11. **Exercise auth and the meters.** Login, a refresh, and a token-endpoint
    failure: the first two must succeed, and the third must block for five
    minutes rather than loop (B-9, B-11, F-1, F-2). `vibe_budget` must move on a
    normal turn and `api_budget` must stay flat (B-4).
12. **Confirm the watchdog.** A silent stream must still be bounded and retried
    through `providers.streamIdleTimeoutSeconds` (O-13, F-6). The effective
    value under the default `-1` is open (Q-6).

## Known gaps and their workarounds

| Gap | Effect | Workaround | Evidence |
|---|---|---|---|
| No session context in the `headers` function | Tenant ids follow a login, but `x-affinity` stays one uuid per process | Send `prompt_cache_key = <session id>` | O-20, P-18, Q-1 |
| Discovery hooks do not fire for extensions | The catalogue is a static table in `CATALOG` | Update the table when the seat catalogue changes | O-9, M-1, Q-4 |
| `pricingStatus` is catalogue-only | A zero-cost model renders as free | Give every paid id its list price | O-5, M-2, F-7 |
| Extensions cannot write settings | The watchdog cannot be tuned by the plugin | Set `providers.streamIdleTimeoutSeconds` in OMP's own settings; `120` is a safe explicit value | O-13, Q-6, F-6 |
| No `getCredential` on the command context | A command cannot read the raw credential directly | Use `modelRegistry.getApiKeyForProvider(providerId)` | O-10 |
| Silent key projection | A wrong key produces no error | Test behaviour: picker level, header on the wire, price label | O-1 |
| Credentials are keyed by the exact provider id | A rename leaves the old credential unread | Choose the id once; one `/login` after a rename | O-15 |
| The login code row depends on a pattern | A mismatch prints the paragraph; `launchUrl` adds a second line | Keep `Enter code: <code>` lowercase and omit `launchUrl` | O-16 |
| `after_provider_response` has no usage or body | It cannot meter a turn | Read the stream's usage chunk | O-17, P-19 |
| The API rejects `store`, `thinking` and `reasoning_content` | A 422 `extra_forbidden` on any of them | `compat.supportsStore: false`; never send `thinking`; strip `reasoning_content` | P-3, P-4, P-22, F-4 |

## OMP-native surfaces

The provider adds a provider record, three event handlers (one request hook and
the two session lifecycle hooks) and one command (`extensions/index.ts`).
Everything else belongs to OMP and is unaffected by this code.

- **Sessions.** The session store, resume and delete live in
  `~/.omp/agent/agent.db` and are OMP's own (findings, section 7). The provider
  keeps no session state: `message_id` is recomputed from the session id and the
  transcript on each call, so a resumed session keeps its identity and its
  counter (S-1, S-3).
- **Plugins.** Installation and removal are OMP's (`omp plugin link`), and the
  provider runs in-process with no child process, so a plugin upgrade or
  reinstall cannot orphan anything it started.
- **Skills.** Skills are an OMP-native mechanism; this extension registers none
  and reads none, so enabling, disabling or reloading skills has no interaction
  with the provider.
- **Credentials.** Login, logout and the credential block are OMP's state
  machine (B-9, B-11), keyed by the exact provider id (O-15); the provider
  supplies the OAuth handlers and holds no secret of its own beyond what OMP
  stores.
- **Privacy.** `MISTRAL_VIBE_PRIVACY=strict` is the provider's own switch and
  does not alter any OMP behaviour (B-13).

## Settings that matter here

OMP bounds a silent stream through `providers.streamIdleTimeoutSeconds`. The
default `-1` leaves the provider and environment defaults in charge, and `0`
disables the watchdog; `PI_STREAM_IDLE_TIMEOUT_MS` and
`PI_OPENAI_STREAM_IDLE_TIMEOUT_MS` are environment overrides (O-13).
`httpIdleTimeoutMs` is a pi key that OMP does not read, so advice written for pi
does not transfer (O-13).

Extensions cannot write settings (O-13), so the value stays whatever the user
configured; the provider cannot raise, lower or otherwise set it. The effective
default under `-1` is open (Q-6), so a guide should name `120` seconds
explicitly rather than claim a default. The measured stream gaps of 2–26 ms
(P-15) point at the connection or the model rather than at compression
buffering, which is why a shorter bound turns a long hang into a retry (F-6);
[diagnostics](../guides/diagnostics.md) records the capture procedure.

## Deprecation risks

Ordered by what would break first, and how loudly:

1. **`compat.mistralReasoningContentParts` (undocumented).** The first thing to
   break and the quietest: the flag stops being read, thinking text disappears
   from the transcript, and no error is raised (O-12, F-5). Only
   `--print-thoughts` and the TUI reveal it.
2. **`headers` as a per-request function (O-20).** A release that stops
   resolving the function would keep sending the headers captured at
   registration. The first request after a fresh login would then go out
   without `x-external-*` and be rejected (B-2); an existing tenant cache would
   hide the change until the next login.
3. **`compat.supportsStore`.** If the default changes, or the key stops being
   honoured with a non-Mistral base URL, every request fails with a 422 on
   `store` — loud, immediate, and reproducible through the capture proxy (P-3,
   P-4, F-4).
4. **The `before_provider_request` payload contract.** A payload that is no
   longer mutable, or a return value that is ignored, freezes `message_id` and
   `call_type`; turns still complete, but billing metadata stops tracking the
   conversation (S-3, F-8).
5. **The `thinking` and `compat` keys in the model projection.** If a key
   leaves the allowlist, the picker collapses to OMP's default ladder and the
   model detail loses its compat behaviour. The per-call clamp still protects
   the wire, so requests keep succeeding while the UI degrades (O-1, O-3, R-7).
6. **`sessionManager.getSessionId()`.** Losing it drops `metadata.session_id`
   to the process uuid, so the identity no longer survives resume and the cache
   hint stops following the session (S-1, P-18).
7. **The UI and timer context (O-18).** Losing `ui.setStatus`, `setInterval` or
   `clearTimer` costs the status row and its refresh, not a turn; the command
   remains the fallback.
8. **The adapter name `openai-completions`.** A rename would stop the models
   from appearing under the provider at all (`extensions/lib/provider.ts`).
9. **Vendor-side drift, outside OMP.** The seat is chosen by the request shape,
   not by the editor (B-6); a change to that rule moves traffic onto the API
   allowance and produces `402 billing_api_budget_exhausted` once it is spent
   (B-3, F-3, Q-2). The 24 November 2026 notice already announced such a move
   for third-party harnesses, so this is a policy risk rather than a technical
   guarantee (C-6).

## CLI-local facts that do not bind this provider

These describe the Vibe CLI 3.2.0 installation, not the extension. They explain
what the CLI would do on the same machine and are recorded so that a port does
not mistake them for OMP settings or wire fields.

| ID | Fact | Bearing on this provider |
|---|---|---|
| C-1 | CLI telemetry defaults to true. | The plugin sends no telemetry; the request `metadata` block is billing data, not telemetry (B-5). |
| C-2 | The CLI signs in with an API key and a browser PKCE flow on loopback port 8766. | The plugin's device grant against the same public client is independent of the CLI's auth state (B-8). |
| C-3 | The CLI catalogue cache confirms the six ids, context windows, vision flags and ladders, and records no output caps. | It is the source for `CATALOG`; the missing caps are why three ids carry the defensive 32000 cap (M-4). |
| C-4 | CLI network defaults: stream idle 300 s, request 720 s, retry window 300 s. | None of these is an OMP setting; OMP's watchdog is separate (O-13). |
| C-5 | A CLI provider can name its reasoning field (`reasoning_field_name`, default `reasoning_content`) and a model row can set sampling values and prices. | Mistral's schema has no `reasoning_content` (P-22); this provider sends `reasoning_effort` and uses `cost`, not CLI price rows. |
| C-6 | Mistral's 24 November 2026 notice moves third-party harness usage to the API allowance from 1 December 2026. | The measured shape still reached the seat at capture time; the risk is vendor-side and open (Q-2). |

## Do not upgrade blindly

A new OMP release is adopted only after the checklist passes. The binary is a
single artefact with embedded JavaScript, so behaviour can change without a
type-level signal, and an assumed event cadence has already been wrong once
(S-2).

Minimum gate, in a throwaway home:

```bash
omp --version
omp models
omp models refresh
omp login mistral-vibe
omp -p 'reply ok' --model mistral-vibe/mistral-large-4-0 --print-thoughts
```

Then invoke the command without a model request (O-19):

```json
{"id":"<id>","type":"prompt","message":"/mistral-vibe status"}
```

Finally run one tool-calling prompt with the capture proxy in forward mode, so
that a `main_call` and a `secondary_call` are both recorded, as described in the
[verification recipe](extension-api.md). Reject the release if any of the
following holds:

- `--print-thoughts` prints no reasoning, or the TUI shows no thinking block.
- A stream delivers only a string, never a typed list, or the reverse (P-23).
- The two calls of one round trip carry different `message_id` values, or the
  second reports `main_call`.
- A paid id renders as free, or a `mistral-vibe/*` id is missing from
  `omp models`.
- `store`, `thinking` or `reasoning_content` appears in a captured request body.
- The tenant headers are absent after a successful login, or a restart is
  needed to restore them.
- The login prompt prints a paragraph instead of a code row, or a second
  shortcut line.
- The status row does not appear with a UI attached, or a timer survives
  shutdown.
- RPC `prompt` with an `id` reaches the model instead of the command.
- `providers.streamIdleTimeoutSeconds` no longer exists under that name.
- `api_budget` moves after a normal turn.

Record the outcome against the release, update the ledger first, and only then
adjust the provider. Nothing in this repository is validated against a release
that has not passed these gates.

## Related documents

- [findings.md](../findings.md) — evidence ledger, with the open questions.
- [extension-api.md](extension-api.md) — projection table, events, recipe.
- [docs/reasoning.md](../reasoning.md) — ladders, defaults and clamping.
- [docs/guides/diagnostics.md](../guides/diagnostics.md) — capture and stall
  analysis.
