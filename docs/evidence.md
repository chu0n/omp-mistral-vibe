# Evidence ledger

This page records how the load-bearing claims in these documents were
established, when, and how confident they are. It is not a changelog, not a work
diary, and not a complete transcript. It exists so a reader can tell a measured
behavior from a vendor statement, and so a maintainer knows what to re-measure
before changing the client shape or the credential path.

No credential value, token, account id, tenant id, or personal detail appears
here. Wire captures record the `authorization` header as a length only.

## Evidence classes

| Class | Meaning | How it is obtained |
|---|---|---|
| Measured | observed on the wire or in a live account | capture proxy in forward mode, a live turn, or two reads of the budget endpoint around a turn |
| Verified in code | confirmed against the host binary, its embedded source, the installed vendor package, or this repository's code and tests | inspection and unit tests |
| Documented | stated by Mistral's public documentation or a host release note | the page and the date it was read |
| Open | plausible or reported, not reproduced | a question, never a premise |

Within those classes, `sourceVerified`, `runtimeReproduced`, and
`vendorDocumented` name the method. A claim is only as strong as its class: a
Documented vendor statement can change without a release here, and a Measured
result describes one account on one day.

## Method

- **Wire captures.** `scripts/capture-proxy.ts` runs in forward mode in front of
  `api.mistral.ai`, records each request and response, and can be pointed at with
  `MISTRAL_VIBE_BASE`. It writes the authorization header as `Bearer len=<n>`.
  Capture logs are git-ignored and stay local.
- **Meter reads.** `GET /v1/billing/budget` is read before and after a turn with
  the same credential. The claim is which meter moved, not the size of the move.
  Only comparison booleans are retained from paid checks.
- **Host behavior.** Checked against the shipped host binary and its embedded
  source, and against synthetic providers that record what actually leaves.
- **Vendor statements.** Read on the date named in the row.
- **Artifacts.** Raw probes and captures lived under the untracked
  `.git/omp-native-audit/` tree. Nothing there is durable. The rows below are
  summaries only, and no scratch harness is claimed to be reproducible from a
  placeholder command. Sanitized scalar summaries are all that remains.
- **Worker reports.** Some results were reported by a scoped worker before the
  coordinator joined them. They are labelled as worker-reported; the later
  joined rows supersede the pending status, not the individual observations.

## Claim index

| ID | Claim | Record | Class |
|---|---|---|---|
| B1 | Seat attribution follows the request shape; `metadata.call_source` is the measured switch; the 2026-12-09 repeat control still billed the seat while the API allowance was spent | [R1](#r1-billing-attribution), [R20](#r20-live-ladder-and-billing-probe-2026-12-09) | Measured |
| B2 | The tenant headers authenticate an id token; without them it is `401` | [R1](#r1-billing-attribution) | Measured |
| C1 | Refresh tokens are single-use and rotate on success | [R2](#r2-credentials-and-ordering) | Measured |
| C2 | The extension resolves tenant and quota before the rotating POST and sends it once | [R2](#r2-credentials-and-ordering) | Verified in code |
| C3 | The host blocks a provider for five minutes after a refresh throw | [R2](#r2-credentials-and-ordering) | Verified in code |
| C4 | Credentials are keyed by the exact provider id | [R2](#r2-credentials-and-ordering) | Measured |
| M1 | Prices, caps, and ladders are reviewed policy; membership is the live roster by default, with `MISTRAL_VIBE_LIVE_MODELS=0` for the reviewed table | [R2](#r2-credentials-and-ordering), [R17](#r17-native-projection-proof-2026-12-09) | Measured, Documented |
| M2 | OMP drops per-row `pricingStatus`; the OAuth-gated modifier restores free/unknown; a legacy API-key row stays unknown until re-login | [R4](#r4-wire-and-host-surface), [R17](#r17-native-projection-proof-2026-12-09) | Verified in code and host projection |
| M3 | An unreviewed live id gets `maxTokens:null` and a null context when the vendor omits one; no wire cap is sent | [R3](#r3-models-prices-and-reasoning), [R17](#r17-native-projection-proof-2026-12-09) | Verified in code |
| W1 | `store`, `thinking`, and replayed `reasoning_content` fail with `422` | [R4](#r4-wire-and-host-surface) | Measured |
| W2 | The wire carries no implicit `max_tokens`, no `prompt_cache_key`, no `stream_options`; affinity is the host session id | [R11](#r11-vibe-321-wire-parity) | Measured |
| H1 | Live membership is the default and authoritative; the reviewed table is the `MISTRAL_VIBE_LIVE_MODELS=0` opt-out, with no host patch | [R5](#r5-omp-1948-recheck), [R6](#r6-stock-host-catalogue-acceptance), [R17](#r17-native-projection-proof-2026-12-09) | Measured |
| H2 | Host discovery cache is provider-keyed for about two hours and no cancellation signal reaches the fetch hook; `modifyModels` replaces cached rows with the current credential's scoped roster, and `MISTRAL_VIBE_LIVE_MODELS=0` avoids discovery | [R5](#r5-omp-1948-recheck), [R10](#r10-omp-1949-compatibility-recheck), [R17](#r17-native-projection-proof-2026-12-09) | Verified in code and projection test |
| H3 | Guarded host streaming fixes the 19.4.9 stall/cancel gap | [R10](#r10-omp-1949-compatibility-recheck) | Measured |
| P1 | The proxy serves four dialects and preserves terminal semantics | [R14](#r14-standalone-proxy) | Measured, Verified in code |
| P2 | The proxy's rotating refresh is now single-attempt and reports an unresolved grant | [R14](#r14-standalone-proxy) | Verified in code — unreleased working tree |
| Q1 | The 0.2.x quality complaint is not explained by output truncation or thinking removal | [R12](#r12-request-quality-investigation) | Measured, Open cause |
| L1 | Published 0.2.2 ran a bounded 15-turn session | [R13](#r13-long-session-on-published-022) | Measured |
| V1 | 0.2.3 shipped with the wire-parity change and passed its release checks | [R15](#r15-release-verification-023) | Measured, Verified in code |
| H4 | An auth rejection is a tombstone, never membership; a later transport failure serves the reviewed floor | [R19](#r19-live-roster-tombstones-2026-12-09) | Measured, Verified in code |
| H5 | A model row carries the vendor's thinking ladder and no alias map; OMP rounds an unserved level itself | [R21](#r21-no-effort-map-2026-12-09) | Verified in code, Measured |
| H6 | A successful empty roster is marked; an unmarked empty file from an older version is not membership | [R22](#r22-empty-roster-and-ladder-hardening-2026-12-09) | Verified in code |
| H7 | An all-malformed catalogue is a failed fetch, and a projected row carries no planning state from its template | [R23](#r23-schema-drift-and-row-hygiene-2026-12-09) | Verified in code |
| H8 | OMP caps runtime discovery at 15 s but forwards no signal; the plugin finishes inside that budget, and a bad bearer is refused with a real `401` | [R24](#r24-host-discovery-budget-2026-12-09) | Verified in code, Measured |
| H9 | Roster writes are ordered by attempt start across processes; a proxy catalogue with every row unreadable is a failed fetch; unsupported Anthropic parameters are rejected rather than dropped | [R25](#r25-whole-code-review-fixes-2026-12-09) | Verified in code |
| H10 | Cache files and the tenant memo stay bounded across token rotation; the proxy keeps the reviewed floor when a cached roster is empty; legacy completions reject unsupported parameters | [R26](#r26-paid-seat-review-fixes-2026-12-09) | Verified in code |
| H11 | Discovery bookkeeping is bounded, a malformed workspace row is skipped, and the proxy caches a failed catalogue attempt for the TTL | [R27](#r27-ponytail-audit-fixes-2026-12-09) | Verified in code |
| H12 | A device grant with junk timing fields keeps its documented timing fallbacks instead of a NaN deadline or a zero poll delay | [R28](#r28-device-timing-guard-2026-12-09) | Verified in code |

## R1 Billing attribution

A chat turn bills the Vibe seat when the request carries the Vibe client
identity, and the API allowance otherwise. The strongest record is the control of
2026-12-04.

| Claim | Date | Method | Class |
|---|---|---|---|
| The OIDC id token is accepted as the bearer once both tenant headers are present | 2026-12 | live `GET /v1/models` and chat requests | Measured |
| The id token alone is rejected as `401 Invalid API Key` | 2026-12 | live chat request without tenant headers | Measured |
| The id token plus tenant headers authenticates but bills `api_budget` | 2026-12 | budget reads around a turn; `402` once the allowance was spent | Measured |
| Adding the client shape bills `vibe_budget` | 2026-12 | budget reads around a turn; API meter flat | Measured |
| With the API allowance at 100%, the same request without `metadata.call_source` answers `402`; with `call_source: "vibe_code"` it answers `200` and moves the seat meter | 2026-12-04 | two-arm control; budget reads before and after | Measured |
| A Vibe API key alone is an API client: `402` on the spent API allowance | 2026-12 | live chat request with the key and no shape | Measured |
| The same key with the shape answers `200` and moves only `vibe_budget` | 2026-12 | live chat requests; budget reads | Measured |
| A Vibe API key reads `/billing/budget` and `/billing/subscription` with no tenant header | 2026-12 | live requests with the key | Measured |
| A key without a numeric `vibe_budget.usage_percentage` is refused at login | 2026-12-04 | code path and unit tests | Verified in code |

The two arms differ in `metadata.call_source`; the seat meter moved only when the
field was present. Earlier captures changed the whole client identity at once, so
they do not establish that the user agent or `x-affinity` is optional, and no
ablation of those fields was run. Treat the rest of the shape as required until a
control shows otherwise. The mechanism behind attribution is not observable from
the client; only the meter that moves is.

The vendor notice of 24 November 2026 said third-party harness usage would count
toward the API allowance from 1 December 2026. The 2026-12-04 control measured
seat attribution three days after that date. Both statements are recorded;
neither cancels the other, and neither is a guaranteed routing rule.

## R2 Credentials and ordering

| Claim | Date | Method | Class |
|---|---|---|---|
| The id token lives about fifteen minutes and is refreshed before expiry | 2026-12 | token claims and observed refresh cadence | Measured |
| Tenant discovery lists the account's workspaces; the request names one organization and one workspace | 2026-12 | live `GET /users/me/workspaces` and the header path | Measured |
| Refresh tokens are single-use and rotate on every successful refresh | 2026-12 | repeated refreshes; the old value is rejected | Measured |
| A rotation lost in flight leaves a dead refresh token and requires one sign-in | 2026-12 | reproduced during a token-endpoint `520` while chat stayed healthy | Measured |
| The extension resolves the tenant before spending the refresh token and attempts the rotating POST once | 2026-12-04, corrected 2026-12-08 | code and unit tests | Verified in code |
| The proxy persists the rotated pair before the tenant lookup | 2026-12-04 | code, file-lock path, and tests | Verified in code |
| The host blocks a provider for five minutes after any refresh throw | 2026-12 | credential-block rows and a live reproduction | Verified in code |
| The host keys a credential by the exact provider id; a rename leaves the old row unread | 2026-12 | live registration and `omp models` | Measured |
| All three sign-in methods pass a typed gate prompt before any network action | 2026-12-04 | code and unit tests | Verified in code |
| Browser sign-in treats an unreadable or other non-2xx poll as transient and stops waiting on cancellation | 2026-12-05 | unit tests | Verified in code |
| An unwritable quota cache never hides a valid live meter reading | 2026-12-05 | unit test | Verified in code |
| A `5xx` on a device poll or a sign-in exchange is retried, so an approval survives an upstream blip | 2026-12-05 | unit tests in both packages | Verified in code |
| A stale lock is claimed by rename, so two starters cannot both enter; a waiter answers `503 credential_busy` | 2026-12-05 | unit tests for the steal and the busy code | Verified in code |
| The browser method asks its sign-in target after the gate and before any request; a host that refuses that prompt keeps the configured console | 2026-12-05 | unit tests with a mocked console and a rejecting prompt | Verified in code |
| The real console accepted the start request from that prompt and returned an approval URL on its own origin | 2026-12-05 | live `POST /api/vibe/sign-in`, cancelled before approval | Measured |
| The custom-console path completes against a real HTTP console, not only an injected fetch | 2026-12-05 | Bun server on loopback; start, poll, exchange, and budget read over the wire | Verified in code |
| OMP's RPC login reached the approval URL without waiting on the sign-in-target prompt | 2026-12-05 | `omp --mode=rpc` login, risk gate answered, `open_url` event observed | Measured |
| The host lists one **Mistral Vibe** login entry and paints the status row on session start | 2026-12-05 | `get_login_providers` and the `setStatus` event from a real RPC session | Measured |
| The terminal flow shows, in order: one Vibe row, the risk gate, the method list, then the target prompt and approval URL | 2026-12-05 | `omp login` with a slow stdin feed | Measured |
| `MISTRAL_VIBE_METHOD=device_code` asked for the warning alone and started the device grant | 2026-12-05 | `omp login` with the variable set | Measured |
| A cancel at the gate ends the sign-in and prints no approval URL | 2026-12-05 | `omp login` with stdin closing at the gate | Measured |
| A key typed at the method prompt is refused without being echoed | 2026-12-05 | `omp login`, sentinel string typed at the menu | Measured |
| `/mistral-vibe status`, `quota`, `doctor`, and `display` answer through a real host session | 2026-12-05 | `omp --mode=rpc` prompt with each verb | Measured |

The two orderings protect the same invariant from opposite ends. The extension
must know the tenant before it spends the token, because the host persists the
rotated pair only after the refresh returns. The proxy must persist the rotated
pair before it looks up the tenant, because a lookup can fail after the rotation
has already happened. The extension's rotating POST runs once; discovery, device
polling, and the sign-in exchange keep bounded retries, and they are not rotating
POSTs. A lost rotation response still needs one sign-in on either path.

## R3 Models, prices, and reasoning

| Claim | Date | Method | Class |
|---|---|---|---|
| Six reviewed ids, their context windows, and their vision flags | 2026-12 | `GET /v1/models` on the seat, as the CLI caches it | Measured |
| Per-model reasoning ladders | 2026-12-03 | vendor model cards; consistent with the cached catalogue | Documented |
| List prices and the absence of a cache-write fee | 2026-12-03 | vendor price list and model cards | Documented |
| Output caps of 128000 for GLM and DeepSeek; none published for the other three | 2026-12-03 | vendor model cards; the catalogue cache records none | Documented |
| Vibe's declared catalogue supplies reasoning, context, vision, and tool requirements, not prices or output caps | 2026-12-08 | installed `mistral_vibe-3.2.1` source (`_constants.py`, `model_catalog/models.py`) | Verified in code — vendor source, not a live response |
| A live id with no reviewed row is included with zero rates, the vendor context when present, a 262,144 fallback context, a 16,384 local budget, and an explicit unknown pricing state — superseded by R17 null limits and modifier | 2026-12-08 | `extensions/lib/catalog.ts` read; unit tests | Verified in code; historical |
| Thinking streams as typed parts in three phases and needs an undocumented compat key to render | 2026-12 | live stream, host output, and the rendering path | Measured |
| The prefix cache was observed: after a first turn of 11 437 input tokens, a second turn reported 266 input tokens and 11 264 cached tokens | 2026-12 | host session usage record for a two-turn session | Measured |
| DeepSeek rejects `medium` and accepts `none`, `low`, `high`, `xhigh`, `max` | 2026-12-08 | live `vibe -p` turn: HTTP 400 listing those values; live `xhigh` turn exited 0 | Measured |
| The plugin's clamp sends an accepted DeepSeek level for `medium` | 2026-12-08 | `omp --thinking medium` on the paid id exited 0 and printed `OK` | Measured |
| A seat meter requires a positive initial budget | 2026-12-08 | installed `vibe/app_server/_account.py`: `initial_budget <= 0` hides the budget view | Documented — vendor source; unit-tested |
| Cached catalogue metadata: four large rows declare 1,048,576 context and a 400,000 compaction threshold; Medium and free Flash declare 262,144 and null, yielding 202,144 by the generic bound | 2026-12-08 | filtered local read of the Vibe catalogue cache: only `id`, `max_context_length`, and `parameters.auto_compact_threshold`; two cached catalogues agree; no credential or meter output | Verified in code — localCachedMetadata; may be stale, not live enforcement |
| Existing OMP compaction rules accept exact `f400000`/`f202144`; persisted `f256k` is invalid, bare numbers are scaled bases | 2026-12-08 | host `compaction-threshold.ts` parser and interactive suffix normalizer | Verified in code |

The DeepSeek ladder remains measured acceptance: the vendor documents no complete
list, and acceptance of five values does not rule out a sixth. The wire default
for five of the six ids is unpublished, so omitting the field is not a defined
behavior there.

## R4 Wire and host surface

| Claim | Date | Method | Class |
|---|---|---|---|
| The upstream schema is strict: `store` and `thinking` fail with `422` | 2026-12 | live `422` responses | Measured |
| A replayed `reasoning_content` fails the turn with `422` | 2026-12 | vendor schema and a live `422` | Documented and Measured |
| `reasoning_effort` is the reasoning field the API accepts | 2026-12 | captures and live calls | Measured |
| A provider header function is resolved on every request | 2026-12-04 | mock provider, two turns | Measured |
| A `fetchDynamicModels` hook fires for an extension provider; `discoverModels` remains the built-in takeover hook | 2026-12-08 | scratch provider with a marker hook, `omp models` on `19.4.4` and `19.4.8` | Measured |
| The host adds `x-session-id` and the API ignores it | 2026-12 | capture, and a turn with the header removed | Measured |
| Vibe 3.2.1 sends the same body shape and metadata version as 3.2.0 | 2026-12-05 | live `vibe -p` turn through the capture proxy, disposable `VIBE_HOME` | Measured |
| The extension's live turn carried the full Vibe shape | 2026-12-05 | `omp -p` through the capture proxy, body and headers read back | Measured |
| `MISTRAL_VIBE_PRIVACY=strict` dropped `os`, `arch`, `os_version`, `terminal_emulator` and kept the billing block | 2026-12-05 | two live turns, same capture log | Measured |
| `MISTRAL_VIBE_VERSION` moved the user agent and all three metadata version fields together | 2026-12-05 | live turn with `3.2.0` | Measured |
| The proxy credential, its data directory, and the OMP cache files carry an ACL with only `SYSTEM`, `BUILTIN\Administrators`, and the account | 2026-12-05 | `icacls` on the two data paths | Measured |
| Dynamic `ProviderModelConfig` carries cost, thinking, and output cap | 2026-12-08 | cached host `extensibility/extensions/types.ts`; installed-host probe retained rich dynamic prices and thinking | Verified in code — runtimeReproduced host control |
| Static plus dynamic registration is a union on a stock host, not failure-only fallback | 2026-12-08 | installed-host probe: a retired static row survived successful nonempty and empty live rosters | Verified in code — negative control; does not test a provider with no static rows |
| Unknown `pricingStatus` is not forwarded by stock `19.4.8`; a zero-rate extension card renders as unknown pricing — superseded by the R17 OAuth modifier | 2026-12-08 | host extension-model type, projection allowlist, and cost readout | Verified in code; historical |
| Extension-native usage is available on OMP `19.4.8` | 2026-12-08 | host `ProviderConfig.usage`; synthetic adapter in an installed host | Verified in code — runtimeReproduced host control |
| The native custom monthly quota whitelists `alibaba-token-plan`, `cursor`, and `opencode-go`, not `mistral-vibe` | 2026-12-08 | host `modes/interactive/status-quota.ts` | Verified in code |
| The API guard must remain informational; PAYG above 100% must not imply blocked-seat health | 2026-12-08 | audit of separate meter semantics and Vibe PAYG footer policy | Verified in code — policy constraint |
| The parser skips one malformed row and fails only a non-catalogue top level; stored rows are skipped individually | 2026-12-08 | `catalog.ts` and Vibe's ADR 0014 parser source; unit tests | Verified in code |
| OMP `19.4.9` adds `UsageProvider.usesRequestKey` and `retainLastGoodOnFailure`, and resets the footer on `session_switch` | 2026-12-08 | upstream tag `v19.4.9` (`67e3ac1`) compared with the surfaces the plugin uses | Verified in code |
| Still absent in `19.4.9`: per-row `pricingStatus` projection, `dynamicModelsCacheScope`, `oauth.modifyModels` for dynamic-only providers, nullable context/cap at the extension boundary | 2026-12-08 | same surface audit | Verified in code |

The header-function result is what allows a tenant discovered at sign-in to take
effect on the next request without a restart. It does not extend to session
context: the function receives none, so affinity is the host session id supplied
by the provider seam, not a per-process constant.

## R5 OMP 19.4.8 recheck

The original 19.4.6–19.4.8 controls were historical observations, not trusted
conclusions about every path. On 2026-12-08 a source correction read cached OMP
tag `19.4.8` (`72d16a4…`) and Vibe tag `3.2.1` (`0634fdb…`). The coordinator
also ran the installed-host and plugin controls listed here. This documentation
pass made no new live test, used no credential, and made no inference request.

| Control | Result | Now |
|---|---|---|
| F1 `finish_reason: "model_length"` | `19.4.8` reported `stopReason: "length"`; the same stub on `19.4.5` reported `error` with `Provider finish_reason: model_length` | Reproduced; historical negative control retained |
| F2 Large 4 ladder | Vendor page names `low`, `medium`, `high` and states `none`, `minimal`, `xhigh`, `max` are not aliases. Seven capture-proxy turns: accepted levels passed through; `off`/`minimal` mapped to `low`; `xhigh`/`max` to `high`; no request carried `max_tokens` | Vendor-documented, not a reproduced backend rejection |
| F3 `fetchDynamicModels` | Hook fires on `19.4.4` and `19.4.8`, receives the resolved key (or `undefined` without a credential), caches a success, tolerates a dead port. Stock static+dynamic is a union | Historical; the current default is live with a bootstrap row, and `MISTRAL_VIBE_LIVE_MODELS=0` uses reviewed rows. The hook still receives no abort signal |
| F4 invalid `models.yml` entry | One `contextWindow: 0` row skipped with a warning; the valid model, URL, key, and headers survived a stub turn | Recorded runtime control |
| F5 status after a model switch | A model-only switch did not clear the row | Settled for the plugin on `19.4.9`: a read landing after the selected row changes is revalidated and dropped. A host account-switch event still does not exist |
| F6 failed refresh versus a peer rotation | Broker race not reproduced. Local `19.4.8` CAS compares parsed JSON with `Bun.deepEquals` after string equality, so whitespace and key order are not a mismatch | Source claim corrected. The broker disable-if-matches fix is separate from generic single-use rotation loss, which stays open |
| F7 keyring hold on `agent.db` | Source shows the vault key write precedes the write transaction; Windows starts did not stall and the Windows vault has no interactive prompt | Reopened: ordering and a platform without a prompt do not reproduce an interactive-keyring race |
| F8 host entries `#21930`, `#21963` | `pi-native` gateway rows and colon-containing model ids; this provider registers `openai-completions` with no colon | Not ours |
| F9 built-in Vibe sign-in | Without the extension the login list holds `mistral`; with it, `mistral` and `mistral-vibe`. Separate ids store separate credentials | Coexistence without a collision |

Synthetic controls have no account class. Their recorded negative results remain
useful controls, not proof of a later fix.

## R6 Stock-host catalogue acceptance

The coordinator drove the stock Scoop `omp` (`19.4.8`) with a disposable `HOME`,
synthetic runtime keys, and a loopback catalogue. No credential value, tenant id,
or raw meter response was printed or stored.

| Claim | Command or call and observed result | Class |
|---|---|---|
| Stock host lists live membership, including an unreviewed id | Loopback catalogue with six reviewed ids plus a novel id: `omp models` listed 7; the novel row had `pricingStatus: "unknown"` and `maxTokens: 16384`; the reviewed paid row read `"fixed"`; the zero-rate reviewed row also read `"unknown"` — superseded by R17 null limits and the OAuth modifier | Measured — synthetic catalogue, stock host; historical |
| A malformed row is skipped | `{models:[null]}` produced a successful empty roster (0 rows), not a fallback | Measured |
| Successful empty is authoritative; a later failure keeps the empty last-good | `{models:[]}` listed 0; then HTTP 500 still listed 0, not the reviewed rows | Measured |
| A smaller successful roster retires omitted ids | One reviewed id with `max_context_length: 12345` listed exactly that row and context | Measured |
| Extension fallback is identity-scoped; the stock host cache is a known limit | Upstream stopped: key A listed its 7-row roster from the extension cache; key B forced a refresh and listed the 6 reviewed fallback rows, never the novel id. A bare `models` for B inside the host cache window can still serve A's roster | Measured — limitation reproduced |
| `max_tokens` is optional and context-bound, with no published per-model ceiling | Mistral's client model reference: `OptionalNullable[int]`, and prompt plus `max_tokens` cannot exceed the context length | Documented |
| The plugin sends no planning cap and keeps an explicit caller cap | Capture: Large 4 sent no `max_tokens`; `zai-glm-5-3-flash` sent `128000`; both live turns returned `wire-ok` | Documented and Measured |
| Vibe's own fit rounds an unsupported level down | Installed harness `completion_profile/reasoning.py`: `medium`→`low`; the module comment says a missing level "rounds down to the nearest one it has" | Documented — vendor source |

## R7 Joined offline acceptance

The coordinator ran these checks after the runtime owners finished. Synthetic
keys and loopback responses are not real credentials or vendor measurements. Host
probes used `--profile omp-dev` with isolated temporary HOME directories.

| Claim | Command or call and observed result | Class |
|---|---|---|
| Joined auth, native, catalogue, and proxy regressions pass | `bun test`: 238 passed, 0 failed, 563 assertions across 9 files | Verified in code |
| Proxy works on its shipped runtime | `npm run test:proxy`: 142 passed, 0 failed, 0 skipped on Node | Verified in code |
| Installed OMP loads the public adapter import and dispatches through the checkout's provider stream | Installed-host harness: one ordinary request plus three direct `completeSimple` utility calls against loopback; billing identity and tenant-free plain-key headers asserted | Verified in code |
| Native utility calls preserve cache and reasoning controls | The same harness asserted no prompt cache key for `cacheRetention: "none"` calls, `reasoning_effort: "none"` for disabled Medium calls, and `low` for the ordinary Large 4 request | Verified in code |
| Native usage and the thin footer work without vendor calls | `omp usage` returned a monthly report; the TUI rendered synthetic seat/API/PAYG values and `display off` then `display text` hid and restored the footer | Verified in code |
| Cold-cache refresh-off behavior is intentional | Synthetic TUI with `usage.refreshInterval: off` showed unknown meters; changing only the probe setting to `1m` rendered the meter. An empty-report regression forbids direct polling or stale-cache resurrection | Verified in code |
| Linked checkout health is clean apart from the expected absent manifest | `omp --profile omp-dev plugin doctor`: 3 ok, 1 warning (`package_manifest: Not created yet`), 0 errors | Verified in code |
| Published-file selection includes the wordmark | `npm pack`, extract, import packed `branding.ts`: `logoText()` matched the source wordmark; banner absent | Verified in code |
| Relative documentation file targets exist | Temporary Python Markdown file-link check: passed; heading anchors not checked at that time | Verified in code |

These counts were superseded by later runs recorded in R9, R11, and R15; the
observations themselves stand. The controls did not include live sign-in, refresh
races, interactive keyrings, vendor inference, or billing attribution.

## R8 Live checks

The owner approved each real run and the browser risk acknowledgement. The
default profile was not used for the test runs.

| Claim | Command or call and observed result | Class |
|---|---|---|
| A fresh test profile needs its own login | The first live command returned `No API key found for mistral-vibe`; the test-profile login was still at its risk gate | Measured |
| The checkout completes a real free-model turn on installed OMP `19.4.8` | `omp --profile omp-dev ... --model mistral-vibe/zai-glm-5-3-flash-vibe-free -p 'Reply exactly: live-ok.'` returned `live-ok`, exit 0 | Measured |
| A paid native turn succeeds while the API allowance is exhausted and moves only the observed seat meter | Medium turn: exact `live-ok`, normal `stop`, after-meter observer reported stable window, increased seat percentage, unchanged API percentage at or above 100% | Measured |
| Every current catalogue id completes through the native provider | The same isolated RPC harness ran the other five ids with the same booleans | Measured |
| A text-mode paid smoke completes | Medium `-p` returned `live-ok`, exit 0, 1.82 s; the process ended before the after-meter observation, so it is not attribution evidence | Measured |
| Offline regressions still pass after the live checks | `bun test`: 238 pass; `npm run test:proxy`: 142 pass; file-link check: 17 files, 260 links, 0 missing | Verified in code |

Only model ids and comparison booleans left the observer; no credential or raw
meter response was printed, exported, or committed. These are successful shaped
requests, not a repeated metadata-ablation control. The free id also coincided
with a seat-meter increase, so zero catalogue prices are not proof that the seat
meter stays unchanged. No context/output ceiling, every reasoning level, or full
tool round trip was verified here.

## R9 Native hardening

A second pass reproduced four more defects by controls before editing. Each fix
keeps the host's public mechanisms; no host patch, capability flag, or invented
wire field was added.

| Reproduced defect | Before | Fix and proof |
|---|---|---|
| A `before_provider_request` replacement payload could erase the plan billing block | Actual `19.4.9` host control sent `/chat/completions` with no `metadata` | The wrapper snapshots the plan metadata before caller hooks and re-stamps `client_name`/`call_source`; replacement fields still win otherwise |
| A published 128 000 cap was sent as the host's generic 64 000 cap | `zai-glm-5-3` implicit `64 000` on the production endpoint | Request-local compat opts into `clampOutputToModelMax` for non-planning rows; implicit and explicit 128 000 stay 128 000 |
| A rejected credential's stored roster could be resurrected by a later failure | Superseded by [R19](#r19-live-roster-tombstones-2026-12-09): an empty snapshot read as a healthy roster also emptied the picker on transport failures | `401`/`403` retires the scoped roster; per-scope attempt ordering stops a slower older success from overwriting it |
| A roster stamped in the future never aged out after a clock rollback | Future `at` bypassed the 30-day TTL | Future stamps are rejected on read; regression covers it |

Usage selection had a matching set of races: a report landing after an account
switch could paint the old meter; a merged sibling row hid the pinned row's
meter; an untagged report could not be cleared by a resolver-only id; and
doctor/discovery resolved the provider default instead of the session row. The
footer now revalidates the durable row id (or exact bearer) after every read,
accepts every contributing `credentialIds` entry with matching scope, and prefers
host `orgId`/`projectId` over the shadow tenant. A secondary subscription-read
failure keeps the cached plan name. The proxy mirrored the old `401` cache
behavior; its roster now retires the scoped cache on rejection.

| Check | Result |
|---|---|
| `bun test` | 307 pass, 0 fail; 810 assertions across 11 files |
| `npm run test:proxy` | 162 pass, 0 fail |
| Joined request-shape control on installed `19.4.9` | Omitted planning cap, published 128 000 cap, and caller replacement re-stamping pass; metadata/turn fields and clamp inspected on the wire |
| Stock catalogue acceptance | A–E still pass |
| Real TUI on `19.4.9` | ConPTY rendered `Mistral Vibe: 25.00%` from a synthetic merged-row report with a rotated token |
| Live turn after the edits | One DeepSeek turn stopped normally; seat meter increased, exhausted API meter unchanged |

Temporary acceptance files lived under `.git/omp-native-audit/native-depth/`
(untracked, not shipped). Later counts in R11 and R15 supersede the totals here.

## R10 OMP 19.4.9 compatibility recheck

The installed `omp/19.4.9` executable was tested directly; the earlier `19.4.8`
runtime results are not reused as proof for it.

**Reproduced defect.** `19.4.9` adds caller-declared `stallSignal` handling in
its shared stream forwarder. The plugin previously imported the lower-level Chat
Completions adapter, bypassing that forwarder. On identical loopback requests, an
already-aborted stall signal and a signal aborted after response headers both
returned `stop` through the plugin but a retryable stall error through native OMP.
Ordinary caller cancellation returned `aborted` in both controls. The plugin now
imports the guarded `streamOpenAICompletions` from
`@oh-my-pi/pi-ai/providers/register-builtins`; no custom timeout, cancellation,
retry loop, API-wide override, or host patch was added.

| Check | Result |
|---|---|
| `bun test tests/native-regression.test.ts tests/unit.test.ts tests/auth-regression.test.ts` | 129 pass, 0 fail; 737 assertions |
| Actual-host offline matrix | 240 cases: plugin, guarded-native custom-provider control, and built-in Mistral namespace; four models and twenty scenarios per variant |
| Limits and caller overrides | Default omission, explicit 16 384/32 000/64 000/128 000, hook-inserted limits, configured model budget, and existing omission all passed |
| New stall semantics | Both pre-aborted and mid-request stall signals now return native stall errors; caller cancellation remains `aborted` |
| Retry and quota errors | Synthetic HTTP 524 retried once and completed; synthetic 402 returned an error, not a successful completion |
| Stock catalogue acceptance | `run-stock.ts` passed A–E |
| Live correction tasks | DeepSeek and free GLM each passed a direct correction and a real tool-call round trip; four tasks, six inference requests |
| Live billing control | Same credential and window; seat usage increased, API usage unchanged; only booleans retained |
| Real TUI | `19.4.9` in ConPTY rendered the synthetic rotated-token footer at `25.00%` |

The guarded-stream defect affects new host stall/retry coordination. It is not
evidence that published plugin `0.2.x` reduced model intelligence. These counts
predate the hardening round in R9.

## R11 Vibe 3.2.1 wire parity

The installed `mistral_vibe 3.2.1` wheel was read and exercised without changing
its source. Runtime assertions used the tool's own Python interpreter.

| Check | Result |
|---|---|
| Compaction formula | `threshold_bounds(262144).default = 202144`; 1M default 256000; 400000 inside range |
| Default output cap | `LocalRuntimeAdapterConfig().output_token_cap(route max_output=128000) = None`; only an explicit config cap is returned |
| Metadata shape | `client_name`, `call_source=vibe_code`, `host_kind=local`, session, parent, call type, message id, plan |
| Call types | agent first `main_call`, later/compaction `secondary_call`, classifier `smart_approve` |
| Catalogue parser | one malformed row skipped; non-list `models` rejected; valid empty allowed |
| Billing view | `initial_budget <= 0` hidden; PAYG falls back to subscription |
| Tenant discovery | fake pages requested offsets 0 and 100; a missing pinned workspace raised, with no fallback |
| OIDC defaults | issuer, client id, audience, scope, and redirect match the source constants |
| Aliases | the cache exposes `mistral-large-4`, `mistral-medium`, `glm-5-3`, and others |
| Mock capture | Vibe headless: UA `mistral-client-python/Mistral-Vibe/3.2.1`, `x-affinity == metadata.session_id`, no tenant headers with an API key, no `max_tokens`, no `prompt_cache_key`, no `stream_options`, `parallel_tool_calls` with tools |
| Live capture | one real turn through the capture proxy: 200, exit 0, same body/header facts; model fell back to `mistral-large-4-0` because local availability listed only it |
| Plugin after edit | `omp-dev` against the mock sent no implicit `max_tokens`, `prompt_cache_key`, or `stream_options`; `x-affinity` equalled the host session id |
| Live plugin after edit | free GLM turn returned `nostream-ok`, exit 0; the session recorded 10 551 input and 5 output tokens |
| Paid plugin after edit | DeepSeek low turn stopped normally; seat meter increased, exhausted API meter unchanged |

These results supersede earlier rows that said published caps were sent, that
`x-affinity` was per process, or that `prompt_cache_key`/`stream_options` were
kept. Sanitized captures lived under `.git/omp-native-audit/vibe-wire/`
(untracked); the capture proxy restored `~/.vibe/config.toml` byte-for-byte after
each run and logged authorization as a length only.

## R12 Request-quality investigation

This investigation distinguishes intentional uncapping, lost caller limits, and
model quality. It does not establish that a client release changed model weights.

Removing the 32 000/16 384 defaults was intentional: those are planning budgets,
not published vendor ceilings. The earlier number-only deletion nevertheless lost
explicit caller limits with those values, and preserving the field alone was
insufficient because native serialization clipped larger explicit requests
against the synthetic model budget. The corrected wrapper clears only the
synthetic ceiling in its request-local model clone and uses native
`omitMaxOutputTokens` before caller payload hooks. Published caps, non-default
model overrides, an existing omission setting, and caller hook replacements stay
native-controlled.

Historical request-limit observations on `19.4.8`:

| Request | Reviewed DeepSeek | Large/free GLM or synthetic unreviewed id |
|---|---|---|
| No explicit output limit | `128000` | Field omitted |
| Explicit `16384` or `32000` | Requested value retained | Requested value retained |
| Explicit `64000` | `64000` | `64000`, not the planning budget |
| Explicit `128000` | `128000` | `64000`, the host's generic provider ceiling |
| Caller payload hook inserts `16384` or `32000` | Hook value retained | Hook value retained |
| Model override `64000`, implicit request | `64000` | `64000` |
| Existing native omission, explicit request | Field omitted | Field omitted |

The host's 64 000 generic ceiling is not a vendor limit. Stock runtime metadata
cannot distinguish a model override numerically equal to a planning default; an
explicit request limit remains authoritative.

Session metadata aggregates, private prompts excluded: the affected session
switched between Codex and DeepSeek around 03:56 UTC, before the `0.2.0` commit
at 05:02:12 UTC. Before that commit: 594 assistant records (367 DeepSeek), input
plus cache 695 237 tokens. After: 358 records (313 DeepSeek), 408 226 tokens. No
record had a `length` stop; thinking blocks remained in 457/594 and 337/358.
Compaction reported `tokensBefore: 695641` at 04:46:47 and `352587` at 05:51:26.

**Inference, not a proved cause:** the model transition and very large reused
history are confounders. The observed session does not support blaming output
truncation or blanket thinking removal. The later unsupported-effort floor change
is not in published `0.2.1`.

Controlled checks: `bun test` after the final production edit 129 pass, 737
assertions; a real-host offline differential of 280 cases (five variants, four
models, fourteen scenarios) with all normal stops; output-cap assertions matching
the table above; context/tool replay with matching message and schema hashes;
live instruction-following on six model/version combinations; live request
invariants (high effort, explicit `2048`, seat metadata); a rotated access token
keeping the same host credential row's cached usage; the TUI rendering
`Mistral Vibe: 25.00% ($25.00/$100.00)` from a synthetic stale-token report.

The live samples used short clean contexts and a correction task, not a
long-running coding benchmark. They did not reproduce the reported quality
regression and cannot prove its absence. Sanitized reports lived under
`.git/omp-native-audit/quality-reports/` (untracked).

## R13 Long session on published 0.2.2

The default profile ran the published `0.2.2` package on OMP `19.4.9` with
`mistral-vibe/deepseek-v4-1-flash-1017` at thinking `low`. Fourteen print-mode
turns were separate processes resuming one session; a fifteenth ran in the TUI.

| Measurement | Result |
|---|---|
| Turns | 15 user turns; all returned their `DONE<n>` marker |
| Tool use | 22 tool calls across file creation, shell recovery, grep, moves, and Python unit tests |
| Work | 61 files; sums, CSV squares, journals, three collected files, five docs, four tests |
| Session record | 79 965 bytes, 135 JSONL records |
| Token counters | 32 409 input, 3 486 output, 497 152 cache-read |
| Independent assertions | sums 1275; squares 338350; journal entries match; `broken.add(2,3) == 5`; 25 bulk files; 3 collected; 5 docs; 4 tests `OK` |
| Log hygiene | 25 process logs, 0 error lines, 0 `401`/`402`/`429`, 265 usage fetches resolved |
| TUI resume | Warm start rendered the seat row immediately; a cold first start showed it after the first turn |
| Health | `omp plugin doctor`: 5 ok, 0 warnings, 0 errors |

The cold-start observation is a host cache timing limit, not a request failure;
the first print-mode turn fetched usage normally. This is a bounded session
result, not a general model-quality benchmark. Credentials, tenant ids, and raw
meter values were not recorded.

## R14 Standalone proxy

| Claim | Date | Method | Class |
|---|---|---|---|
| The proxy serves OpenAI Chat Completions, legacy completions, OpenAI Responses, and Anthropic Messages from one upstream body | 2026-12-04 | code, HTTP tests, and the official SDKs during development | Verified in code |
| A static key is checked against the budget endpoint before the port opens | 2026-12-04 | code path and tests | Verified in code |
| There is no implicit `.env` loading; `node --env-file` is the supported way to load one | 2026-12-04 | configuration code and tests | Verified in code |
| A `402` keeps the upstream status and code instead of being scrubbed | 2026-12-04 | error mapping and tests | Verified in code |
| Live turns answered all four dialects | 2026-12-05 | live HTTP calls on the free seat model | Measured |
| A streamed Chat turn produced 40 SSE frames, one `[DONE]`, and a usage frame with 122 total tokens | 2026-12-05 | live streamed call, reasoning deltas included | Measured |
| A tool-calling turn returned `tool_calls` with `{"value": 7}` and `finish_reason: tool_calls` | 2026-12-05 | live chat call with one function tool | Measured |
| Anthropic streaming emitted message, block and ping events in order, ending with `message_stop` | 2026-12-05 | live `POST /v1/messages` with `stream: true` | Measured |
| Responses streaming emitted 48 events from `response.created` to `response.completed` | 2026-12-05 | live `POST /v1/responses` with `stream: true` | Measured |
| A missing or wrong client token answers `401`, and `count_tokens` answers an estimate | 2026-12-05 | live proxy calls | Measured |
| A paid turn through the proxy moved `vibe_budget` from `24.975038%` to `24.975065%` while `api_budget` stayed at `100%` | 2026-12-05 | live `mistral-medium-latest` chat; `/v1/proxy/quota` before and after | Measured |
| SSE errors fail all four dialects without successful termination; buffered requests return 502, streaming retains only text already sent | 2026-12-08 | proxy worker report: synthetic error-only and partial-then-error regressions | Verified in code — worker-reported |
| Responses publishes complete tool names before argument events, at terminal close; ordinary text streams | 2026-12-08 | worker report: split names/arguments, interleaved calls, delayed ids | Verified in code — worker-reported |
| Young malformed locks retain mtime-based grace; error-body deadline retains HTTP classification and `Retry-After`; Anthropic usage separates cached and uncached input | 2026-12-08 | worker report: focused synthetic regressions | Verified in code — worker-reported |
| The proxy's rotating refresh POST is single-attempt; an ambiguous result raises `refresh_unresolved` and requires login | 2026-12-08 | `proxy/auth.mjs` read: one POST, a `5xx`/`429`/network failure reports the grant as possibly consumed; the auth-store test covers the ambiguous-consumed-grant case | Verified in code — unreleased working tree |
| Joined proxy suite passes | 2026-12-08 | `npm run test:proxy`: 142 pass, 0 fail, 0 skipped | Verified in code |

The proxy worker reported `node --test` over three proxy files as 106 passed, 0
failed, 8.56 s. That is an attributed local check, not an independently rerun
coordinator result or a live upstream measurement. The single-attempt refresh
above is the working tree's state after the reviewed fix; it is not yet in a
released proxy build, which is source-only in any case. The earlier replay
behavior was reproduced in the architecture audit and is recorded as fixed here,
not as shipped history.

## R15 Release verification 0.2.3

Recorded with the `0.2.3` release, after the Vibe-parity edits:

| Check | Result |
|---|---|
| `bun test` | 311 pass, 0 fail |
| `npm run test:proxy` | 163 pass, 0 fail |
| Installed Vibe 3.2.1 source-runtime assertions and mock/live captures | passed; the live plugin turn carried none of the removed fields and kept the seat meter |
| Packed `0.2.3` tarball installed into `omp-dev` | doctor clean apart from the expected absent manifest; a real free-model turn passed before tagging |

Earlier counts (290/162, 307/162, 238/142) are historical and belong to the dates
in R7 and R9. No registry dist-tag state is recorded here: a moving tag is not
proof of what a local checkout contains. The release entries themselves are in
[CHANGELOG.md](../CHANGELOG.md).

## R16 Lean-up hardening, 2026-12-09

| Change | Result | Method |
|---|---|---|
| Native login, tenant, control-plane bounds, dead host-cache hook | 322 Bun pass, 0 fail, 827 assertions | `bun test`; focused native/auth run |
| Proxy rotation, workspace pins, request-local roster, seat guard, bounds | 173 Node pass, 0 fail | `node --test proxy/test/...`; `npm run test:proxy` |
| Package and docs | 15 files, 137,528 bytes; 21 to 12 docs, 9,781 to 4,489 lines; 0 missing links, 0 broken anchors | `npm run check:pack`; Python relative-link and anchor check |
| Hosted check matrix | Ubuntu and Windows pass on `dev` | `gh run watch 48114790628 --exit-status` |

No paid prompt, live billing, real credential exchange, or fresh TUI capture was
run for this round. Stock-host catalogue limits and vendor policy remain as
recorded above.

## R17 Native projection proof, 2026-12-09

| Claim | Result | Method |
|---|---|---|
| Static opt-out carries exact rows | Six reviewed rows; no discovery request | Isolated OMP 19.4.9 profile, synthetic OAuth credential |
| OAuth-gated modifier restores per-row pricing | Reviewed free row `pricingStatus: free`; paid rows `fixed`; no sentinel visible | `omp --profile modifier-test models mistral-vibe --json` |
| Unreviewed null limits | Modifier returns null planning caps/context; unit projection with a synthetic unreviewed row | `bun test` |
| Existing API-key credential | The static opt-out's provider rule labels its free row; live mode migrates a single unambiguous row to OAuth on session start | Host source and the stored credential type; `omp --profile omp-dev models` before/after the rule |
| Legacy API-key migration | Isolated temp profile imported a synthetic `api_key`; after a session start, `omp token mistral-vibe --list` listed an OAuth credential | Supported host auth API; no token printed |
| Migration race | A login row written during the awaited key read survives; the atomic OAuth upsert is skipped | `bun test tests/legacy-migration.test.ts` |
| Live provider isolation | A non-Vibe row passed through the live modifier while the Vibe block was replaced | `bun test` mixed-provider projection regression |
| Live bootstrap fallback | Live mode plus loopback failure returned the six reviewed rows; free row `free`; sentinel absent | Isolated profile; `MISTRAL_VIBE_BASE=http://127.0.0.1:1/v1` |
| Offline suite after the projection | 331 Bun pass, 853 assertions; 173 proxy pass | `bun test`; `npm run test:proxy` |
| Live paid seat turn | `native-live-ok`, exit 0 | `omp --profile omp-dev -p ... --model mistral-vibe/deepseek-v4-1-flash-1017 --no-session` |
| Live free seat turn | `free-live-ok`, exit 0 | `omp --profile omp-dev -p ... --model mistral-vibe/zai-glm-5-3-flash-vibe-free --no-session` |
| Live paid turn after the static free rule | `final-live-ok`, exit 0 | `omp --profile omp-dev -p ... --model mistral-vibe/deepseek-v4-1-flash-1017 --no-session` |
| Real browser re-login and OAuth projection | Static and live listings both label the free row `free`; live paid turn `oauth-live-ok`, exit 0 | Orca terminal `/logout` then `/login mistral-vibe`; `omp --profile omp-dev models`; `MISTRAL_VIBE_LIVE_MODELS=1 omp ...` |
| Live default after migration | Default listing labels free `free`; paid turn `live-default-ok`, exit 0 | `omp --profile omp-dev models`; `omp --profile omp-dev -p ... --no-session` |
| 0.3.0 release turns | Six live rows, free row `free`; paid `release-paid-ok` and free `release-free-ok`, both exit 0 | `omp --profile omp-dev models --json`; two isolated `omp --profile omp-dev -p` turns |

The isolated test profile imported a synthetic OAuth credential through the
supported `omp auth import` path; no real token, network call, or inference was
used. The profile was disposable and removed after the read. Live membership is
the default; its projection replaces this provider's cached rows while other
providers pass through, and the `MISTRAL_VIBE_LIVE_MODELS=0` static path avoids
discovery and host cancellation.

## R18 Open questions

| Question | Why it matters | What would settle it |
|---|---|---|
| Will the host pass request or session context to a header function? | Nothing extra is needed for affinity, which uses the provider seam; a header context would let other values follow a session | a host API change plus a mock-provider test |
| Does the client shape keep reaching the seat after further vendor changes? | it is the reason the provider exists | repeat the dated control monthly and after any vendor notice |

Unresolved scopes, recorded so they are not read as acceptance: a real non-Vibe
key refusal (only mocked and unit-tested); a real in-flight account switch or
broker rotation race; an interactive-keyring race on a platform that prompts; a
lost rotation response with a durable copy; full advertised context/output
enforcement; automated official-SDK coverage for the proxy; and a proved cause
for the reported 0.2.x model-quality complaint.

## R19 Live roster tombstones, 2026-12-09

Resolution of the open audit findings S2–S6 on `dev` after `0.3.0`. Each defect was
reproduced before the edit; the commands below are the ones that settled it.

| Defect | Reproduced | Fix and proof |
|---|---|---|
| A `401`/`403`, or a successful empty roster, was persisted as a healthy roster for the 30-day TTL, so a later transport failure served zero rows instead of the reviewed table | `200` → `401` → network failure returned `fallback-live` with no ids | `retireRoster` writes `{rejected:true, entries:[]}` and the read path refuses it; `failureRoster` ignores an empty roster and returns the reviewed floor with status `fallback-reviewed` |
| The projection computed the cache scope from a different source than discovery | A scope with no memo produced two cache files | Both paths use `cachedTenantForAccess`; a regression fails before the change and passes after |
| A missing scoped roster silently replaced the host's fresh live rows with the reviewed table | Successful fetch plus an unwritable cache returned six reviewed ids | Kept as the documented trade-off (the host cache is provider-keyed) and pinned by a test; the installed `19.4.9` provider config does not expose `dynamicModelsCacheScope` |
| Migration replaced a credential carrying `source`/`accountId`/`email` with a bare OAuth row | Fake store showed the identity fields gone after the upsert | The row is spread before the OAuth overrides; `key` and `type` are dropped so the secret is not duplicated |
| No test exercised the migration function | The extension-level fixtures never reached it | Eight cases from the audit, including the login race and identity survival |
| A single test file could not load the extension without `node_modules` | `bun test tests/legacy-migration.test.ts` alone failed on the host module | The file stubs the host provider module; every test file now passes alone |
| `MISTRAL_VIBE_LIVE_MODELS` leaked between unit tests | The live-default test failed with the variable exported in the shell | One helper restores the previous value in `finally` |

| Check | Result | Method |
|---|---|---|
| Bun suite | 338 pass, 0 fail, 870 assertions, 12 files | `bun test` |
| Per-file isolation | 30, 4, 11, 24, 96 pass; 0 fail each | `bun test tests/<file>.test.ts` for each file |
| Static opt-out | 96 pass, 0 fail | `MISTRAL_VIBE_LIVE_MODELS=0 bun test tests/unit.test.ts` |
| Proxy suite | 173 pass, 0 fail | `npm run test:proxy` |
| Package | PASS, 16 files, 164 267 bytes | `npm run check:pack` |
| Release notes | The `0.3.1` section extracts to 1 537 bytes and `0.3.0` to 3 107; an unknown version to 0 bytes and the step fails | the workflow's `awk` command run locally |
| Independent review | No blocker; two reported findings were disproved against the code (the `## [0.3.10]` prefix match and the post-`401` abort), and the step ordering was fixed | Free-seat `zai-glm-5-3-flash-vibe-free` reviewer over the full diff |

Release of the same commit:

| Check | Result | Method |
|---|---|---|
| Release workflow | Run `48149867648` succeeded; the note extraction ran before `npm publish`; the GitHub release body is the `0.3.1` section | `gh run watch 48149867648 --exit-status`; `gh release view v0.3.1 --json body` |
| npm | `latest` moved to `0.3.1` after registry processing; the tarball carries 16 files including `CHANGELOG.md` | `curl https://registry.npmjs.org/omp-mistral-vibe`; publish log |
| Default profile | `0.3.1`; doctor 5 ok, 0 warnings; six live rows with the free row `free`; free turn `release-031-ok`, exit 0 | `omp plugin install omp-mistral-vibe`; `omp plugin doctor`; `omp models mistral-vibe --json`; `omp -p ... --no-session` |
| `omp-dev` profile | `0.3.1` through the checkout symlink; six rows, free row `free`; doctor 3 ok and the expected `package_manifest` warning | `omp --profile omp-dev models mistral-vibe --json`; `omp --profile omp-dev plugin doctor` |

Residual behaviour recorded, not hidden: rosters written by `0.3.0` that already
hold an empty entry list carry no tombstone marker, so they still project as an
empty roster until the TTL expires or the next fetch rewrites the file. A
rejected credential keeps the reviewed floor in the picker while the status line
reports `auth-rejected`; a turn still fails with the upstream rejection.

## R20 Live ladder and billing probe, 2026-12-09

Two paid turns on the released `0.3.1` through the default profile. No credential
was read, exported, or printed; only the local quota cache was read.

| Claim | Result | Method |
|---|---|---|
| The published ladder is what reaches the wire; an unadvertised level is clamped, never sent | `minimal` → `low`, `xhigh` → `high`, `max` → `high` on Large 4; `minimal` → `low`, `medium` → `low` on DeepSeek | `effortForLadder` over each model's live ladder |
| A clamped level completes normally | `probe-minimal-ok` and `probe-xhigh-ok`, both exit 0 | `omp -p ... --model mistral-vibe/mistral-large-4-0 --thinking minimal|xhigh --no-session` |
| DeepSeek's offered ladder is `low`, `high`, `max` | the vendor catalogue publishes exactly that set | `omp models mistral-vibe --json` |
| No published id needs a wire default | all six live ids publish a non-empty ladder | same listing |
| Seat attribution still holds | Both turns succeeded while the API allowance read `100%` of `$15`; the seat meter moved from `54.850538%` to `54.871627%` of `$150` | quota cache before and after; `resetAt 2027-01-01` |

The second turn's cost did not move the cached meter because the quota cache was
still inside its refresh window; the first delta is the measurement. The `400`
question is recorded as answered by construction: the plugin never sends a level
the vendor does not publish, so a rejection test would require deliberately
malformed input and was not worth a paid call.

## R21 No effort map, 2026-12-09

The row used to carry `thinking.effortMap`, built from the same clamp the provider
applies. OMP 19.4.9 already rounds an unserved level itself
(`packages/catalog/src/model-thinking.ts`, `clampThinkingLevelForModel`: nearest
lower tier, else the lowest tier), so the map was a second opinion with the same
result and no display value.

| Claim | Result | Method |
|---|---|---|
| The host clamps identically to the provider | The same tier for every ladder and level, checked for Large 4, DeepSeek, GLM, and Medium | `hostClamp` replica of the host function compared with `effortForLadder` in `tests/unit.test.ts` |
| The row declares only the vendor ladder | `thinking.efforts` from the live roster; no `effortMap` key | `catalogueFromLive` projection and the unit assertion |
| A turn still resolves an unserved level | `--thinking minimal` on Large 4 answered `no-map-ok`, exit 0 | `omp --profile omp-dev -p ... --thinking minimal --no-session` (checkout symlink) |
| Off is unchanged | `none` where the vendor accepts it, omission elsewhere | unchanged request-edge clamp and existing tests |
| Suite | 339 pass, 0 fail, 902 assertions; every test file passes alone | `bun test`; per-file runs |
| Package | PASS, 16 files, 164 954 bytes | `npm run check:pack` |

Not changed: the per-call clamp in the provider's `onPayload` stays as the last
guard, so a level the host did not resolve still cannot reach the wire as an
unsupported value. The display is the vendor's ladder; no alias table exists.

## R22 Empty roster and ladder hardening, 2026-12-09

Follow-up audit of the row the `0.3.1` release left behind. Three defects were
reproduced by reasoning about the states, then fixed and pinned.

| Defect | Consequence | Fix and proof |
|---|---|---|
| `0.3.0` wrote `{entries: []}` on a transient `401`; `0.3.1` wrote the same shape on a real empty answer. An upgrade cannot tell them apart, and the old read treated the file as membership | Up to 30 days of an empty picker after upgrading | A successful empty fetch writes `empty: true`; the flag is carried through `readRoster`; the projection uses a roster only with entries or the marker, so an unmarked file falls back to the reviewed rows. Test: unmarked file → reviewed ids; marked file → zero rows |
| A vendor thinking value outside OMP's vocabulary would be declared, shown in the picker, and sent verbatim; an out-of-order ladder would make the host's order-walking clamp pick the wrong tier | A `400` on a vendor vocabulary change | `reasoningOf` keeps only `none`/`minimal`/`low`/`medium`/`high`/`xhigh`/`max` and sorts ascending by `LEVEL_ORDER`. Test: `["HIGH","bogus","low","xhigh","low"]` → `["low","high","xhigh"]`; `["standard","turbo"]` → no ladder |
| `writeRoster` truncated and wrote in place, so a second OMP process could parse a half file and fall back to reviewed rows for one projection | A wrong picker for one turn | Temp file plus `renameSync`; a runaway payload is capped at 256 entries on parse and on read. Test: no `.tmp` file survives a fetch; 300 entries parse to 256 |

| Check | Result | Method |
|---|---|---|
| Bun suite | 342 pass, 0 fail, 909 assertions | `bun test` |
| Per-file isolation | 30, 4, 11, 24, 100 pass; 0 fail each | `bun test tests/<file>.test.ts` |
| Package | PASS, 16 files, 167 382 bytes | `npm run check:pack` |
| Proxy | 173 pass, 0 fail | `npm run test:proxy` |
| Live check on the checkout | Six rows with the free row `free`; free turn `roster-hardening-ok`, exit 0 | `omp --profile omp-dev models mistral-vibe --json`; `omp --profile omp-dev -p ... --no-session` |
| Independent review | No blocker. The reviewer's confirmed limit — an unmarked empty written by `0.3.1` reads as legacy until the next fetch — is documented in the code and here rather than guessed around | Free-seat `zai-glm-5-3-flash-vibe-free` reviewer over the diff |

Known limit, recorded: a payload whose entries are all ineligible or malformed
parses to an empty list, which is marked as a real empty answer. A vendor schema
drift would therefore empty the picker until the next successful fetch rather than
show the reviewed floor. The two cases are indistinguishable from the response
shape, and the behaviour is unchanged from `0.3.1`.

## R23 Schema drift and row hygiene, 2026-12-09

Third pass over the same change set, reading the host source rather than guessing.

| Defect | Consequence | Fix and proof |
|---|---|---|
| A catalogue where every row is unreadable parsed to `[]`, which was published as a real empty answer | A vendor field rename would empty the picker until the next good fetch | `parseCataloguePayload` returns `null` when every row is malformed, so the fetch fails into the reviewed floor; a valid but ineligible row still yields a real empty roster. Tests: `[null, {id:""}]` → `null`; `capabilities:null` → `[]`; live fetch → six reviewed ids and `fallback-reviewed` |
| The projected row spread the template row whole, so a host-built bootstrap row could lend its `tokenizer`, cache policy, extended window, or header hooks to every live model | Latent: the audit called it out as harmless only while the bootstrap row carries none of them | The projection deletes those fields after the spread; a test feeds a template carrying all of them and asserts the projected rows do not |
| The open question about `providers.streamIdleTimeoutSeconds = -1` | The guide could not name a default | `timeoutSecondsToMs` in the host's `settings-stream-fn.ts` returns `undefined` for a negative value, so `-1` installs no idle watchdog. Recorded and the guide now says so; no provider change |

| Check | Result | Method |
|---|---|---|
| Bun suite | 344 pass, 0 fail, 955 assertions | `bun test` |
| Per-file isolation | 30, 4, 11, 24, 102 pass; 0 fail each | `bun test tests/<file>.test.ts` |
| Proxy | 173 pass, 0 fail | `npm run test:proxy` |
| Package | PASS, 16 files, 168 569 bytes | `npm run check:pack` |

Remaining open: the host does not pass a cancellation signal to discovery; the
non-Vibe key refusal is still only mocked; vendor attribution is measured, not
guaranteed. None of these is reachable from the extension on a stock host.

## R24 Host discovery budget, 2026-12-09

The last open host question, answered from the host source rather than from timing
luck.

| Claim | Result | Method |
|---|---|---|
| OMP bounds runtime discovery | `withModelDiscoveryTimeout(RUNTIME_DYNAMIC_MODEL_FETCH_TIMEOUT_MS, run)` with a 15 000 ms constant | `packages/coding-agent/src/config/model-provider-discovery.ts` at `v19.4.9` |
| The host signal never reaches the hook | The wrapper creates an `AbortController` and hands its signal to `run`, but the registry callback calls `fetcher(resolvedKey)` with one argument; `fetchDynamicModels` accepts a context and gets none | `model-registry.ts` `#registerRuntimeProvider` and `provider.ts` |
| The plugin's own deadline is what cancels the socket | Discovery aborts at 12 000 ms, inside the host's 15 000 ms budget; a late reply is discarded by the generation guard | `boundedSignal(signal, DISCOVERY_BUDGET_MS)` in `fetchLiveCatalogue`; `bun test` |
| A bad bearer is refused for real | `401` with no body consumed | `curl` to `https://api.mistral.ai/v1/models` with a random bearer; no credential used, no seat turn |
| The pre-credential row is honest | The single bootstrap row reads `Mistral Vibe (sign in)` | `createPlanProvider` and `bun test` |

What remains outside the extension: OMP's wrapper still cannot abort a fetch that
ignores its signal, and the vendor's attribution stays a measured behaviour. The
non-Vibe *valid* key case still needs a real second credential and was not run.

## R25 Whole-code review fixes, 2026-12-09

An independent whole-codebase review (free seat, different model from the author)
found no blockers or majors and seven minor items. Six were defects, one a test
gap; all were fixed and pinned.

| Finding | Consequence | Fix and proof |
|---|---|---|
| The proxy parsed a catalogue whose every row was unreadable as a successful empty roster and cached it | Clients saw zero models for the cache TTL | `parseCatalogue` returns `null` for an all-malformed payload, so `fallback()` serves the cached or reviewed rows. Test: reviewed ids, outcome `reviewed`, detail `not a catalogue`, no cache file written |
| Roster ordering was per-process, so an in-flight success could overwrite another process's tombstone | A revoked credential's ids could reappear until the next fetch | The stored roster carries `startedAt` (attempt start, not write time); `writeRoster` refuses a file stamped later. Tests: a late success with an older stamp leaves the file untouched. Superseded by R30's durable generation |
| Anthropic `stop_sequences`, `top_k`, and `top_p` were dropped during conversion, before the dropped-field log | A client relying on them got different output with no error | Rejected with `unsupported_parameter`, like the other unsupported fields; null/absent stay accepted. Tests cover the rejections |
| Device login collapsed every failure into `device sign-in failed` | The user could not tell which step died | The caught message becomes the detail; an aborted flow still reads `sign-in cancelled`. Test with a failing discovery |
| Proxy credential record without a finite `expiresAt` refreshed on every request | One single-use grant per request | `ensure()` raises `credential_invalid` and asks for login. Test: no token call |
| Refresh with no `exp` claim and no `expires_in` stored an expiry of "now" | Every later call refreshed again and burned the grant chain | The default is 3600 s, matching the device path. Test: default token response gives a one-hour lifetime |
| No proxy test covered the all-malformed path | The divergence from the extension was untested | Covered by the parser and roster tests above |

| Check | Result | Method |
|---|---|---|
| Bun suite | 349 pass, 0 fail, 960 assertions | `bun test` |
| Per-file isolation | 31, 4, 11, 24, 104 pass; 0 fail each | `bun test tests/<file>.test.ts` |
| Proxy | 175 pass, 0 fail | `npm run test:proxy` |
| Package | PASS, 16 files, 172 076 bytes | `npm run check:pack` |

Remaining accepted limits are unchanged: the host forwards no discovery abort
signal (the plugin finishes at 12 s), vendor attribution is measured, a valid
non-Vibe key has not been tried, and the proxy's official-SDK coverage would need
a dependency this project does not take.

## R26 Paid-seat review fixes, 2026-12-09

A second whole-code review on the paid seat model (`zai-glm-5-3`) verified all six
R25 fixes and found four minors plus two test gaps. All were fixed.

| Finding | Consequence | Fix and proof |
|---|---|---|
| Every rotation mints a bearer, so the roster, tenant, and quota caches accumulated one file per rotation, and the tenant memo grew with them | Unbounded files and memory on a long-lived profile | `pruneCacheSiblings` keeps the newest eight files per cache name; the proxy keeps 32 roster files; the tenant memo is capped at 32 entries. Tests: ten siblings prune to eight; forty proxy files stay within 32 |
| The proxy served a cached empty roster on a later failure where the extension serves the reviewed floor | An empty picker after an outage | `fallback()` uses a cached roster only when it has rows. Test: successful empty answer, then `500` → reviewed ids and outcome `reviewed` |
| Legacy `/v1/completions` dropped `stop`, `top_p`, `presence_penalty`, `frequency_penalty`, `seed`, and `logit_bias` before the dropped-field log | Different output with no error and no log | Rejected with `unsupported_parameter`; null stays accepted. Test covers each key |
| Proxy browser sign-in workspace refusal (`403` / `error_code: 9004`) had no test | A platform user could not be told apart from a generic failure | Test asserts `browser_login_workspace` |
| Device-login cancellation detail had no test | The abort path could regress into a generic failure | Test asserts `sign-in cancelled` |

| Check | Result | Method |
|---|---|---|
| Bun suite | 355 pass, 0 fail, 962 assertions | `bun test` |
| Per-file isolation | 31, 4, 11, 24, 106 pass; 0 fail each | `bun test tests/<file>.test.ts` |
| Proxy | 179 pass, 0 fail | `npm run test:proxy` |
| Package | PASS, 16 files, 174 048 bytes | `npm run check:pack` |
| Live smoke on the checkout | Free turn `paid-review-ok`, exit 0 | `omp --profile omp-dev -p ... --no-session` |

Accepted limits unchanged: no host abort signal (the plugin finishes at 12 s), the
host cache is provider-keyed and corrected by the projection, vendor attribution is
measured, a valid non-Vibe key has not been tried, and the proxy has no
official-SDK test under the no-new-dependency rule.

## R27 ponytail-audit fixes, 2026-12-09

A third read-only audit on the paid seat model, run with the project's own
ponytail-audit method. Verdict: healthy; four non-blocking findings, three
behavioural.

| Finding | Consequence | Fix and proof |
|---|---|---|
| `rosterAttempts`, `rosterWrites`, and `retiredRosters` gained one entry per rotation and nothing pruned them | A kilobyte-scale map growing hourly in a process that runs for weeks | `boundScope` caps the three stores at 64 scopes. Test: 100 rotations leave at most 64 |
| Workspace discovery took `workspaces[0]` without validating it | A malformed first row stored the string `"undefined"` as the tenant and every later request carried a nonsense header | The first usable row is chosen; pinned and organization matches must also be usable. Test: a malformed first row is skipped and the good one is billed |
| The proxy retried the catalogue on every request when no live fetch had ever succeeded | A `/model-catalog` outage stalled every turn up to the 15 s timeout | A failed attempt is cached for the TTL like a success. Test: two sequential requests cause one fetch |
| `record[key] = typeof value === 'string' ? value : value` | Dead branch, reader noise | Assigned directly; one line less |

| Check | Result | Method |
|---|---|---|
| Bun suite | 358 pass, 0 fail, 964 assertions | `bun test` |
| Per-file isolation | 32, 4, 11, 24, 107 pass; 0 fail each | `bun test tests/<file>.test.ts` |
| Proxy | 180 pass, 0 fail | `npm run test:proxy` |
| Package | PASS, 16 files, 175 276 bytes | `npm run check:pack` |

Not checked by the audit: the docs as claims, the tests line by line, and
`scripts/capture-proxy.ts` beyond halfway. It also left three smaller notes
recorded rather than fixed: a harmless Node deprecation warning from
`check-package.mjs`, `.tmp` files a hard crash can leave beside a cache write,
and an unreachable command-fallback branch in `resolveConfig`.

## R28 Device timing guard, 2026-12-09

Found by the audit-and-fix pass after `0.3.2`; the extension's device-grant path
did not match the guard its proxy twin already had.

| Defect | Consequence | Fix and proof |
|---|---|---|
| `Number(expires_in ?? 600)` and `Number(interval ?? 5)` turned a non-numeric issuer value into `NaN` | A `NaN` deadline ended a healthy grant instantly as `timeout`; a `NaN` poll delay slept zero and hit the token endpoint in a busy loop for the whole grant window | `timingSeconds` returns the documented fallbacks 600 and 5 for anything non-finite and leaves numeric values unchanged; 5 seconds is RFC 8628's absent-interval default, while 600 seconds is local client policy. Tests: a grant with `expires_in: "later"` completes; `timingSeconds` maps `"later"`/`"soon"`/absent to the fallback, keeps `0` and `"120"` |

| Check | Result | Method |
|---|---|---|
| Bun suite | 360 pass, 0 fail, 973 assertions | `bun test` |
| Per-file isolation | 32, 4, 11, 24, 109 pass; 0 fail each | `bun test tests/<file>.test.ts` |
| Proxy | 180 pass, 0 fail | `npm run test:proxy` |
| Package | PASS, 16 files, 173 927 bytes | `npm run check:pack` |

Behaviour change: a device-code login against an issuer that sends junk timing
fields now completes with default pacing instead of failing as `timeout`. Numeric
issuer values behave exactly as before.

## R29 Reliability integration, 2026-12-09

The joined verification covers device-grant deadlines and HTTP/OAuth error
classification, budget validation, cache eviction and atomic replacement, native
identity headers, and proxy stream reconstruction. An existing projection test
was corrected to require provider identity headers while rejecting inherited
template headers.

| Check | Result | Method |
|---|---|---|
| Extension regressions and callers | 234 pass, 0 fail | `bun test tests/auth-reliability.test.ts tests/cache-reliability.test.ts tests/native-headers.test.ts tests/unit.test.ts tests/auth-regression.test.ts tests/auth-usage-race.test.ts tests/native-regression.test.ts tests/legacy-migration.test.ts` |
| Proxy | 197 pass, 0 fail | `npm run test:proxy` |
| Release decisions and deadlines | 15 pass, 0 fail | `node --test scripts/release.test.mjs` |
| Official SDK consumers | 8 pass, 0 fail | `cd fixtures/sdk && node --test smoke.mjs` |
| Real OMP host | Worker-reported: nine checks passed on 19.4.9 | `OMP_BIN=<host executable> node scripts/omp-plugin-smoke.mjs`; packed plugin, loopback stub, default-live and static identity headers, discovery/projection and failure states |
| Package | PASS, 16 files | `npm run check:pack` |

The SDK checks reproduced duplicated Anthropic text/thinking and aliased
Responses added items; immutable initial snapshots now leave each fragment in
its delta exactly once. Live projection restores the existing Vibe user-agent;
both host paths require affinity to equal the request metadata session id.

These are local Windows results, not hosted CI or live vendor certification.
No release, credential experiment, or paid inference was performed. Registry
signature verification during publishing remains unexercised here; release
decision tests use synthetic attestations. Cache locks left by a crashed writer
need safe manual cleanup; read-only retirement overflow distrusts cached rosters
until restart. Same-millisecond cross-process ordering, stock-host discovery
cancellation, and vendor billing guarantees remain limits, not resolved claims.
The lock-cleanup and same-millisecond-ordering limits are superseded by R30.

## R30 Durable roster coordination, 2026-12-09

The manual `.lock` file and the per-process `startedAt` stamp were removed. A
Bun SQLite store beside the roster cache now holds a monotonic generation,
allocated before the request; publication runs under `BEGIN IMMEDIATE` and
replaces the JSON only when its generation is newer. SQLite releases a dead
writer's transaction, so no lock file survives a crash and none needs deleting.
Rosters written before the store carry no generation and are read as older.

| Check | Result | Method |
|---|---|---|
| Removed mechanism, same-millisecond start, reversed completion | Older roster overwrote the newer one | Two child processes frozen on one `Date.now`, newer published first, older last; result carried the older id |
| Removed mechanism, crashed writer | Write stayed `busy` and the old roster served | A leftover `<file>.lock` with no owner; roster unchanged and the lock remained |
| Durable ordering across processes | 19 pass, 0 fail | `bun test tests/cache-reliability.test.ts`: same-ms frozen starts, reversed completion, rejection then late success, killed during `BEGIN IMMEDIATE` then survivor write, restart, inert legacy lock, legacy roster upgrade |
| Directly affected catalogue assertions | 109 pass, 0 fail | `bun test tests/unit.test.ts` |

The killed-writer and same-millisecond cases run as real child processes, not
same-process fakes. A writer killed after allocating a generation but before
publishing leaves an unused number, which changes no ordering. Mixed plugin
versions remain uncoordinated and are documented as a limit. R31 supersedes the
claim that the counter plus JSON alone proves the latest publication.

## R31 Per-scope evidence and non-blocking contention, 2026-12-09

Two gaps followed from R30. The store kept only a global counter, so once
sibling pruning removed a tombstone's JSON an older in-flight success could
publish again. And every store call could sit in a SQLite busy wait for five
seconds, starving the host event loop and its cancellation signal.

The store now records the last published generation per scope; publication
compares the newer of that row and the JSON, and pruning records the generation
of every removed sibling inside the same transaction. Evidence rows are bounded
by a 24-hour age and a 1024-scope cap. Lock attempts use a zero busy timeout,
retry on a timer, and give up honestly after 500 ms; an abort during allocation
stops before the request.

| Check | Result | Method |
|---|---|---|
| Removed behaviour, pruned tombstone | Old success resurrected the roster (`generation: 1` served) | Child success allocates first; same-prefix rejection and ten sibling writes prune its JSON; the child then publishes |
| Removed behaviour, contention | Heartbeat gap 987 ms; cancellation waited for the holder | Two-process holder kept a write transaction while the parent fetched with an abort |
| Pruning interleaving | Pass for a newer tombstone and a newer success | Same-prefix two-process tests: pending old success is refused after ten sibling writes prune the JSON |
| Event loop and cancellation | Pass; heartbeat gap under 150 ms, abort rejects under 1 s | Parent interval timer plus `AbortController` while the holder lives; then kill the holder and publish without deleting anything |
| Per-scope evidence bounds | Pass | Rows older than 24 h and rows past 1024 are deleted during publication |
| Affected callers | 42 pass, 0 fail; 109 pass, 0 fail | `bun test tests/cache-reliability.test.ts tests/host-cancellation.test.ts tests/lifecycle-stability.test.ts`; `bun test tests/unit.test.ts` |
| Reported provider hook abort | Pass | `bun test tests/unit.test.ts -t "provider hook forwards"`; allocation now checks the signal before the request |
| Real host loads Bun SQLite | PASS host 19.4.9, packed plugin, every discovery and rejection surface | `node scripts/omp-plugin-smoke.mjs` against the local stub |

The abort fix came from a reported caller regression: allocation yields once
before the request, so an abort landing there reached a fetch stub whose bounded
signal was already aborted and never rejected.

## R32 Discarded-evidence floor and durable pruning, 2026-12-09

R31's per-scope rows were bounded by age and count, so cleanup could delete the
row an old in-flight attempt needed; a late reply then looked newest once its
JSON had also been pruned. Pruning also unlinked JSON inside the same
transaction that recorded evidence, so a rollback or process death after the
unlink lost the only record. And deleting the store left the in-process
initialized set intact, so the recreated file skipped its schema.

The store now persists a global discarded-evidence floor: cleanup raises it to
the highest generation it may discard (for the cap, the table maximum) before
deleting, and publication refuses any attempt at or below it. New allocations take `max(counter, floor) + 1`, so a
new discovery recovers automatically. Publication records the new scope and all
prune candidates first and commits; a second locked transaction verifies each
file still matches and only then unlinks, so rollback or process death after a
deletion cannot erase evidence. Schema presence is checked on every open, so a
deleted store recreates its tables.

| Check | Result | Method |
|---|---|---|
| Removed behaviour, cap pending reply | Served the old success (`generation: 1`) after cap cleanup deleted the tombstone row | Two-process pending success; rejection and sibling pruning; direct fill past 1024 rows; cleanup publication; release old reply |
| Removed behaviour, TTL pending reply | Served the old success after TTL cleanup | Same with the tombstone row aged past 24 h |
| Removed behaviour, prune rollback | Old success resurrected membership | Record, unlink, and throw in one transaction; release the pending reply |
| Removed behaviour, store recreation | Roster stayed at the pre-delete value | Delete `.sqlite`, fetch again |
| Cap and TTL floors | Pass, including recovery by a new generation | The two pending-reply tests above |
| Rollback and process death at deletion | Pass; evidence survives and the old reply is refused | `discardPrunedRosters` with a throwing `afterDiscard`, then a child that exits after unlink |
| Store recreation | Pass | Delete/recreate test publishes twice after the deletion |
| Affected callers | 47 pass, 0 fail; 109 pass, 0 fail | `bun test tests/cache-reliability.test.ts tests/host-cancellation.test.ts tests/lifecycle-stability.test.ts`; `bun test tests/unit.test.ts` |
| Real host | PASS 19.4.9 and every packed-plugin surface | `node scripts/omp-plugin-smoke.mjs` |

The floor is deliberately conservative and global: one discarded high
generation refuses unrelated older attempts too. Those replies still answer
live, and every new discovery allocates above the floor.

## R33 Plugin-only reliability acceptance, 2026-12-09

The final joined run used the unmodified installed OMP 19.4.9 host, isolated
profiles, synthetic credentials and loopback HTTP servers. No OMP patch or
replacement build is required or shipped. The rejected upstream patch and
reproducer artifacts were removed.

| Check | Result | Method |
|---|---|---|
| Extension tests and callers | 270 pass, 0 fail, 11 files | `bun test tests` |
| Proxy | 197 pass, 0 fail | `npm run test:proxy` |
| Release logic | 15 pass, 0 fail | `node --test scripts/release.test.mjs` |
| Official SDK consumers | 8 pass, 0 fail | `cd fixtures/sdk && node --test smoke.mjs` |
| Stock-host packed-plugin contract | Nine PASS checks | `node scripts/omp-plugin-smoke.mjs`; default-live/static identity headers, pricing, authoritative empty, failure fallback and rejected-membership retirement |
| Package | PASS, 17 files | `npm run check:pack` |

Real two-process tests cover equal-clock ordering, old replies after sibling
pruning, killed transaction holders, evidence eviction, interrupted pruning and
store recreation. Real loopback lifecycle tests cover connection/body failures,
cancellation, account switches and shutdown; these are short deterministic
failure-injection runs, not a long-running uptime measurement.

The plugin cancels discovery on session switch/shutdown and prevents delayed
credential lookups from starting obsolete refreshes. Stock OMP still supplies no
immediate caller-cancellation signal. That host limitation is not reported fixed.
Native coordination uses Bun's built-in SQLite, with no new runtime npm package
or daemon. Mixed older processes and an unusable coordination store remain
documented boundaries.

Billing warnings now describe budget visibility rather than key-type or routing
guarantees. Mistral's published third-party allowance policy remains authoritative;
no local measurement guarantees future seat attribution. No paid inference,
real-credential experiment, hosted CI, publication or signature-verification
publish was performed in this acceptance run.

## R34 OMP 19.5.0 and Vibe 3.2.2, 2026-12-12

The upstream audit used complete local tag trees, not GitHub's capped compare
response: OMP `v19.4.9` to `v19.5.0` and Vibe `3.2.1` to `v3.2.2`.

| Observation | Method | Class |
|---|---|---|
| Vibe forces `top_p: 1` at zero temperature and defaults to browser OIDC | Pinned Vibe `56f94359c8eceeb1480aed507d18c181400fbfb8` source | Verified in vendor source |
| Native `off` already maps always-on reasoning to its lowest effort | Stock OMP 19.5.0 loopback turns; checked against 19.4.9 source | Measured; supersedes the earlier current-doc claim that omission necessarily invokes the server default |
| Missing usage and a zero-byte successful final need explicit handling | Stock-host loopback stream matrix and public event-stream forwarding | Measured locally, not a vendor uptime measurement |
| Browser code/PKCE and a rotating refresh work with the public Vibe client and registered `127.0.0.1:8766/callback` | Fresh independent in-memory grant, real issuer/JWKS, signature/issuer/audience/nonce/subject checks; refresh token changed | Measured against the vendor; no existing Vibe grant was read or reused |

The browser probe discarded its tokens and did not test OMP persistence or paid
inference. It validates the registration now; it does not identify the cause of
the earlier Vibe setup failure. An unattended attempt timed out at the callback;
that timeout was not a vendor rejection. Account-level meters still cannot prove
per-request attribution or future billing policy.

Primary source revisions:
[OMP 19.5.0](https://github.com/can1357/oh-my-pi/tree/a5f826f1852f60006122faf97da8a784dee50396) and
[Vibe 3.2.2](https://github.com/mistralai/mistral-vibe/tree/56f94359c8eceeb1480aed507d18c181400fbfb8).

## R35 Stock-host production and billing check, 2026-12-13

Target: stock OMP `19.5.0`, Vibe `3.2.2` contract, and the unreleased source
changes on package version `0.3.5`. No OMP build or patch was used.

A new isolated native profile completed browser OIDC through the installed
plugin. Separate host processes then read its credential and scoped API metadata.
Only independent grants created for this test were used; no Vibe CLI grant was
read or copied. The host opens the authorization URL itself, once.

The native `omp models refresh` command fetched HTTP 200 from
`/model-catalog?surface=vibe-code`. The account's validated roster contained six
ids; it did not advertise GLM 5.4. Source aliases alone were not used to invent
membership or prices. For capture, the explicit API base was configured before
sign-in: tenant metadata is scoped to the endpoint, not copied between origins.

The production capture instrument forwarded three real Large 4 requests: one
plain turn, then a read-tool call and its follow-up. The file contained only a
synthetic marker. All three requests carried temperature `0`, `top_p: 1`, an
explicit `max_tokens: 256`, and the expected Vibe identity and matching affinity.
The tool pair kept the same hashed session and user-turn identity. The model
returned the marker with formatting; the actual read succeeded.

Projected total cost was **USD 0.00484344**. Fresh account meters before and after
showed a Vibe-seat value increase matching that amount within USD `1e-9`; the API
guard did not move and PAYG stayed off. This is an observed control, not a vendor
billing contract, per-request invoice, or guarantee of future routing.

Production refresh was also exercised through the stock host: only the owned
test credential's expiry metadata was forced past due using the native import
command. Inference was explicitly **mocked**, while discovery, JWKS and refresh
used the real issuer. The host saved a different refresh token, a fresh ID token
and future expiry, with issuer/client/audience binding preserved. No plaintext
credential export file was created.

The final refresh check also verified its write-ahead marker remained after a
successful rotating hook returned. Restoring only the old expired row in that
owned test profile then starting another stock host failed locally with the
quarantine diagnostic and made zero inference requests. This covers the window
before the host can save a returned replacement; it is not a natural-expiry or
multi-hour uptime measurement.

Actual capture logs passed checks for the known token and identity values, JWTs
and raw bearer strings. The retained proof contains only counts, hashes, booleans,
public model ids and meter deltas; no raw OAuth exchange or transcript was logged.

## R36 OMP 19.6.0 and Vibe 3.2.3, 2026-12-13

| Class | Method | Result |
|---|---|---|
| Measured | `OMP_BIN=<stock 19.6.0 executable> node scripts/omp-plugin-smoke.mjs` on Windows, packed plugin 0.4.0, fresh profiles and a loopback stub | 21 PASS markers: host and pack, live/static roster and pricing, fallback and retirement, identity headers, explicit 128k output cap, greedy sampling, reasoning off, tool continuation, missing usage, incomplete streams, and terminal login consent/decline/EOF. No production runtime change needed. |
| Source | [OMP 19.6.0](https://github.com/can1357/oh-my-pi/releases/tag/v19.6.0) and its [model registry](https://github.com/can1357/oh-my-pi/blob/v19.6.0/packages/coding-agent/src/config/model-registry.ts) | The host fixes a stale footer refresh after a model/account switch, but the extension discovery callback still does not receive the host abort signal. The fixture pin advances; the plugin deadline stays. |
| Source | [Vibe 3.2.3](https://github.com/mistralai/mistral-vibe/releases/tag/v3.2.3), [OIDC configuration](https://github.com/mistralai/mistral-vibe/blob/v3.2.3/vibe/setup/auth/_oidc_config.py) and [login service](https://github.com/mistralai/mistral-vibe/blob/v3.2.3/vibe/setup/auth/_oidc_service.py) | First-party Vibe temporarily defaults to browser API-key login on Windows pending encrypted token storage. Explicit interactive OIDC takes precedence over a shell API key. EU/US are now first-party OIDC destinations. The plugin keeps its independent OMP login default and stricter audience-origin binding; no new bearer destination was enabled. |

Vibe 3.2.3's callback-port recovery guidance was adapted for the plugin.
`bun test tests/auth-oidc.test.ts -t "busy browser callback port"` reproduced
the missing device-code hint and verifies the fix with an occupied loopback
socket, without opening a browser. OMP's [side-request cache routing fix
#22717](https://github.com/can1357/oh-my-pi/pull/22717) is evidence for OpenAI
Responses, not for Mistral's `x-affinity`. The plugin does not substitute the
parent session ID or claim a Vibe cache improvement from that change.

No vendor calls were made. This run does not re-certify real OIDC exchange,
regional destinations, billing attribution, or interactive footer rendering.

### Side-request cache control

An offline `bun -` probe invoked `createPlanStream` with the same synthetic
transcript for a parent request, a fork with `cacheRetention: "short"`, and
the same fork with `"none"`. All three passed: affinity matched each
request's own metadata session ID, the fork's message ID differed from the
parent's, retention passed through unchanged, and the Vibe payload omitted
`prompt_cache_key`. This tests the wrapper, not a vendor cache hit.

[Mistral's public cache documentation](https://docs.mistral.ai/inference/conversations/advanced/prompt-caching)
describes `prompt_cache_key` and reported cached tokens for its public
inference API. It does not establish whether Vibe's `x-affinity` yields
cross-session hits. A live control must hold model, workspace, prefix and
request metadata fixed, vary only affinity, and compare reported cached
tokens against a same-session warm control. Missing usage or a failed warm
control makes the comparison inconclusive.

## R37 Three-release compatibility and billing control, 2026-12-13

| Window | Source finding | Plugin decision |
|---|---|---|
| [OMP 19.4.11 → 19.6.0](https://github.com/can1357/oh-my-pi/compare/v19.4.11...v19.6.0), including 19.5.0 and 19.5.1 | OMP owns watchdog recovery, usage display, and per-credential concurrency for plans with declared caps. Its [runtime discovery wrapper](https://github.com/can1357/oh-my-pi/blob/v19.6.0/packages/coding-agent/src/config/model-registry.ts#L6137-L6143) still supplies only a key. | Keep local discovery cancellation. Do not impose a Vibe concurrency cap without a vendor limit. Do not translate OMP's `persistent` reasoning or gateway-specific cache routing to Vibe. |
| [Vibe 3.2.0 → 3.2.3](https://github.com/mistralai/mistral-vibe/compare/v3.2.0...v3.2.3), including 3.2.1 and 3.2.2 | Vibe applies [catalogue temperature and compaction hints](https://github.com/mistralai/mistral-vibe/blob/v3.2.3/vibe/core/config/layers/model_catalog.py#L117-L135). The plugin already honored the live context and reasoning metadata, but ignored temperature. | Keep host-owned compaction. Native requests now use the catalogue default when no temperature is supplied; explicit settings win, including `0`. Invalid or absent catalogue values retain the existing fallback. |
| [Vibe OIDC validation](https://github.com/mistralai/mistral-vibe/blob/v3.2.3/vibe/setup/auth/_oidc_client.py#L33-L55) | The five-minute clock tolerance was already implemented; the clock guidance was missing. | Keep validation and refresh binding unchanged. Suggest checking the clock for signed but out-of-window tokens. |
| [Vibe OIDC registrations](https://github.com/mistralai/mistral-vibe/blob/v3.2.3/vibe/setup/auth/_oidc_config.py#L49-L70) | A CLI registration declares `regional_api_origins` — `api.eu.mistral.ai` and `api.us.mistral.ai` accept the ID token minted for `api.mistral.ai`. The plugin refused them. | Accept exactly the declared origins; any other origin, scheme downgrade or credential in the URL still fails. |
| [Vibe client identity](https://github.com/mistralai/mistral-vibe/blob/v3.2.4/pyproject.toml) | Vibe reports its build version; 3.2.4 is the current release and the plugin now claims it by default (`MISTRAL_VIBE_VERSION` overrides). | Version string only. Do not infer billing behavior from it. |

The packed plugin passed the stock OMP 19.6.0 loopback smoke. The live catalogue
default reached the wire from the scoped roster. An invalid default and a static
row kept `1`; explicit greedy mode kept `0` with `top_p: 1`. Signed token fixtures
accepted 300 seconds of skew and rejected expiry, not-before, and issued-at
claims outside that boundary.

A separate isolated profile completed real browser OIDC and one Large 4 turn
with a 128-token explicit output cap. It returned the expected synthetic marker.
OMP projected **USD 0.0092414**. Fresh account meters showed the seat allowance
used increased by **USD 0.020999892**; the API guard remained at 100% and PAYG
was off. The figures do not match, so the control proves successful live login
and inference, not exact per-request attribution. No retry or second paid
control was run.

## R38 Standalone proxy limits and live billing control, 2026-12-13

Loopback regressions check that inference refuses a redirect without contacting
its destination, that an oversized SSE event fails without a success marker, and
that individually small events still count toward the cumulative response cap.
The official OpenAI and Anthropic SDK smoke checks also passed.

A fresh isolated OMP browser OIDC login supplied the bearer and selected tenant
in memory to a loopback proxy. This tested the real proxy inference path, not
the standalone proxy login flow. Two real Large 4 chats, one buffered and one
streamed, returned their synthetic markers. Each used 27 input and 48 output
tokens, with zero cache reads and a 128-token output cap.

With PAYG off, the seat meter moved by **USD 0.0001197** after each chat,
matching the token-based projection within rounding. The API guard stayed at
100%. Total measured seat usage was **USD 0.0002394**. These are account-meter
observations, not a vendor invoice or a guarantee of future routing.

## R39 OMP 19.6.1 and bounded catalogue reads, 2026-12-15

- **Source:** [OMP 19.6.1](https://github.com/can1357/oh-my-pi/releases/tag/v19.6.1)
  skips same-model replay after a transient response with `x-should-retry: false`.
  The plugin still delegates retry policy to OMP. Runtime discovery still
  receives only the key, so local discovery cancellation remains in place.
  [Vibe main](https://github.com/mistralai/mistral-vibe/compare/v3.2.3...main)
  matched 3.2.3; no new request or auth migration was needed.
- **Measured locally:** The packed-plugin loopback smoke passed on the stock
  Windows release. A vetoed `503` ended the turn after one inference request
  with no configured fallback. Catalogue regressions covered an oversized
  local snapshot, reviewed fallback, and successful replacement.
- **Microbenchmark:** Parsing one 512 KiB SSE event delivered in 1 KiB pieces
  took 59.22 ms before and 30.84 ms after, median of five timed runs after two
  warm-ups on Windows with Node 26.15.0. Output matched across 8,748 split
  comparisons. This is parser-only timing, not latency against the vendor.

No sign-in, paid calls, or billing controls were run.

## Provenance and prior art

The technique is not original to this repository. Public projects —
`dumbzombies/vibe2api`, `Classic298/mistral-gateway`, `Beiyu114514/mistral2api`,
`teppyboy/miserable-proxy`, and `int3rrobang/smol-omp-vibe-acp` — converged on
the same broad approach: reuse a Vibe credential, reproduce the client identity,
and serve an OpenAI-compatible surface. This repository's contribution is the
integration with the host's extension surface, the tenant-before-refresh ordering,
and the dated control recorded here, not the idea of proxying a seat.

The vendor-policy risk is documented, not resolved: the notice of 24 November
2026 said third-party harness usage counts toward the API allowance from
1 December 2026, and the 2026-12-04 control still measured seat attribution on one
account. Both statements are recorded; neither cancels the other.

## Keeping this current

- A new measurement gets a date, a method, and a class before it is cited.
- A vendor page that changes updates the row's date; it does not silently keep
  the old one.
- A resolved question moves into the dated record with the test that settled it.
- A contradicted claim is corrected here first, then in the documents that cite
  it. A changed conclusion leaves the old record under its original version,
  marked superseded.
- A new result is one scoped row or block here, with a link from the claim index
  and the release entry. It does not create a page per run.
- Credential values, account ids, tenant ids, and local paths are never part of a
  record.

## R40 Vibe 3.2.4 live request capture, 2026-12-16

- **Method:** the shipped 3.2.4 client (`vibe -p`) behind a local reverse proxy
  that forwarded to `https://api.mistral.ai` and logged both directions. Two
  setups: a temporary `VIBE_HOME` with a custom provider and an explicit env key,
  and the real home with a trusted project `.vibe/config.toml` overriding
  `api_base`. The first reached the vendor and got `402` (its monthly included API
  usage is exhausted); the second refused to send credentials to the non-Mistral
  origin (`401 Missing or unsupported credentials`), the same rule this plugin
  enforces.
- **Request observed:** `POST /v1/chat/completions` with `model`, `messages`,
  `stream: true`, `stream_options: {include_usage: true}`, `temperature: 1`,
  `reasoning_effort`, and `tools` (13). Bodies of 51,119 and 52,556 bytes, both
  dominated by a ~31 KB system message. No `metadata`, no
  `parallel_tool_calls` (even with tools), no `top_p` (temperature 1 is an
  override, so none is sent), no `prompt_cache_key`.
- **Identity:** the model-server path sent `user-agent: Mistral-Vibe/3.2.4` and a
  per-launch `x-affinity`; the TUI binary carries
  `mistral-client-python/Mistral-Vibe/3.2.4`, which is what the plugin claims.
  Only the generic-provider path omitted `x-affinity`.
- **Not adopted:** `stream_options.stream_tool_calls`, seen in one capture. OMP
  parses standard tool-call deltas and owns that framing, so a vendor-specific
  switch would risk changing the stream for no gain. Also not adopted: the
  harness `user-agent`, which differs from the TUI string the plugin uses.
- **Billing:** an API-key call shaped like a third-party client was refused with
  "monthly included API usage is used up", while the official CLI kept answering.
  Billing attribution is the vendor's; the request identity is the only difference
  observed here.
- **Catalogue:** with a non-platform provider the CLI does not fetch
  `/model-catalog`. The platform path was captured separately against the shipped
  client: `GET /v1/model-catalog?surface=vibe-code` with `Authorization` and both
  tenant headers, `Accept: */*`; the parser keeps `requires` and `group`, which
  the plugin already treats as ineligible.
- **Adopted:** the plugin deleted `stream_options` and kept
  `parallel_tool_calls` when tools were present; 3.2.4 does the opposite, so the
  stream's usage chunk is requested and `parallel_tool_calls` is not sent.
  `MISTRAL_VIBE_VERSION` reports `3.2.4`.
- **Seat path, established:** after a browser OIDC sign-in the plugin's row holds
  the ID token (`iss https://auth.mistral.ai`, `aud` = the CLI client id) and a
  rotating refresh grant. With both tenant headers, that token answers
  `200` on `/v1/users/me/workspaces`, `/v1/users/me/organizations`,
  `/v1/model-catalog?surface=vibe-code`, `/v1/models`,
  `/v1/billing/subscription` and `/v1/billing/budget`; without the headers the
  API endpoints answer `401`, which is why discovery must resolve the tenant
  before it can read a roster.
- **Seat turn, established:** `omp -p` with `mistral-vibe/mistral-large-4-0`
  returned `stop`, streamed thinking and text, and reported
  `usage {input 14381, output 31, reasoningTokens 27, cost 0.0101}` — the
  `stream_options.include_usage` chunk is parsed by the host. The seat's
  `vibe_budget` moved for the turn (80.59 % → 80.69 % of the plan), so the
  request is billed to the seat, not to the exhausted API allowance.
- **Catalogue, established:** the seat's roster listed six ids, including
  `zai-glm-5-3-flash-vibe-free` priced `free` from the catalogue's zero-rate
  hint and the rest `fixed`.
- **Billing mechanism, cross-checked:** a separate harness adapter
  (`meltartica/dsh-mistral-vibe`) measured the bucket on 2026-12-01 one variable
  at a time. A request without `metadata` moved `api_budget`; the same request
  with `metadata.call_source: "vibe_code"` moved `vibe_budget`; changing the
  model, `stream`, headers, or `user-agent` never moved it. That is the field this
  plugin has always sent (`vibeMetadata()` in `provider.ts`), and it explains the
  seat result above. It also replaces the earlier "client shape via user-agent"
  explanation in [diagnostics](diagnostics.md#authentication-and-billing-failures).

## R41 OMP 19.7.0 compatibility, 2026-12-16

- **Method:** `OMP_BIN=<stock 19.7.0 executable> node scripts/omp-plugin-smoke.mjs`
  against the packed `0.5.0` plugin, fresh profiles and loopback stubs. The host
  types and bundled JavaScript were read from the published
  `@oh-my-pi/pi-coding-agent@19.7.0` and `@oh-my-pi/pi-ai@19.7.0`.
- **Extension surface, unchanged:** `ProviderConfigInput`, `ProviderHooks` and the
  OAuth controller carry the same fields as `19.6.1`; `fetchDynamicModels` still
  receives only the resolved key and the host's 15 s wrapper supplies no abort
  signal; every compat key the plugin sets is still declared.
- **Host surface, changed behavior:** `/reload-plugins` reloads skills, commands,
  agents and MCP and states that extension hooks and tools are unchanged, so a
  provider edit still needs a restart. Slow quota endpoints no longer delay model
  requests: selection uses the last known quota while reports refresh in the
  background. The login confirmation now names the provider id and the stored
  account (`Logged in to mistral-vibe as api-key:<digest>`), where `19.6.1` used
  the display label.
- **Result:** 27 smoke markers on the stock host; no production change was
  needed, so the fixture pin and compatibility matrix moved to `19.7.0`. The
  login assertion accepts both labels and pins the account-id shape.

## R42 OMP 19.7.0 extension capability probes, 2026-12-16

- **Method:** a throwaway extension registered custom providers and a login
  handler; a ConPTY session (`Bun.spawn({ terminal })`) drove the TUI, and the
  host source was read from the `v19.7.0` tag. Probe files lived outside the
  repository and no production code used them.
- **`discoverModels` is not called for a custom provider:** the probe registered
  `probe-custom` with both hooks and completed its login. The host called
  `fetchDynamicModels` twice and never `discoverModels`; the roster held the
  fetched row. A provider with only `discoverModels` produced no discovery at
  all. Source agrees: `#withRuntimeDiscovery` wraps descriptor-created options
  (`model-registry.ts` 4189, 4311), runtime managers are appended separately
  (4354) and take precedence over built-in descriptors (4268, 4342).
  The hook itself is live for built-in providers: with the model cache removed,
  a fresh session called an overlay's `discoverModels:mistral` with
  `accounts=0` and used its rows. Using it for the seat would mean registering
  the built-in `mistral` provider itself, which would replace that provider's
  roster for every user; this plugin does not do that.
- **`searchSelect` is reachable inside provider login:** the session hook stored
  `ctx.ui` (`ui=object searchSelect=function`), and a provider login then called
  `ui.searchSelect` with the documented source object. The picker rendered over
  the login dialog, returned the chosen value, and the credential was stored;
  Esc returned `undefined`. A first attempt failed with `n.search is not a
  function` because the probe passed a function where the source object belongs;
  the documented shape (`{ search(query) -> { items } }`) works. The login dialog
  itself renders every `OAuthPrompt` as a text field, so the cached session UI is
  the only path to a native picker.
- **`/reload-plugins`:** the host answers "Extension hooks and tools are
  unchanged; restart omp to apply their changes". `reloadTuiPluginState` clears
  plugin roots and caches and refreshes agent discovery, skills, slash commands
  and MCP; it never re-imports an extension module. TUI automation did not
  reliably type commands after the reload, so the source and the host's own
  message carry this conclusion.
- **Other hooks, inspected and not adopted:** `rules` feeds the catalog's
  directive axes (`requires-native-tools` and peers), none of which describe
  Mistral chat; `credentials` is a `CredentialSource` for lending logins from an
  external store, which conflicts with this plugin's rule that it never borrows
  CLI credentials; `remoteCompaction` is forward-only config that no built-in
  descriptor sets and Mistral exposes no server-side compaction endpoint.
- **Result:** the sign-in accept step uses the session picker when present,
  keeps the numbered prompt as the fallback, and treats a cancelled picker as a
  cancelled sign-in.
- **Non-TUI hosts cannot reach the picker, by construction:** the extension
  stores the session UI only when `ctx.hasUI` is true
  (`ExtensionContext.hasUI`, "Whether UI is available (false in print/RPC
  mode)"). Print, RPC and ACP sessions get `createNoOpUIContext`, whose
  `select` returns `undefined`; storing that context would read as a cancelled
  sign-in. The guard keeps them on `onPrompt`.
  The host's own `searchSelect` helper documents the same split: hosts that can
  redraw an open list implement it, and "`searchSelect` falls back to `select`
  and `input` dialogs on the others (RPC, ACP)":
  `extensibility/extensions/search-select.ts` 5-7, 67.
- **The `select` branch is a host-contract fallback, not dead code:** the TUI's
  extension controller implements `select` and `searchSelect` together
  (`modes/controllers/extension-ui-controller.ts` 269), while the hook type
  declares `searchSelect?` optional. The branch runs only on a UI-enabled host
  that omits the list picker; a unit test drives it with a UI that has `select`
  alone, and a second test installs the UI through the plugin's own
  `session_start` handler.
- **19.6.1 carries the API:** `searchSelect` occurs 11 times in the 19.6.1
  `omp.exe` and 12 times in 19.7.0, and `hasUI` is present in both, so the
  picker path is not a 19.7.0-only capability. Binary string presence proves
  the symbol shipped; the 19.7.0 TUI run above proves its behaviour.

## R43 real browser sign-in and seat turn, 2026-12-16

- **Method:** an RPC client (`--mode=rpc-ui`, isolated `PI_CODING_AGENT_DIR`)
  sent `login` for `mistral-vibe` with `MISTRAL_VIBE_METHOD=browser_oidc`. It
  answered the risk prompt, opened the returned `open_url` with the default
  browser (`Start-Process -FilePath`), and answered the workspace prompt. The
  first attempt reported `invalid_client`; the cause was the test opener, not
  the request: `cmd /c start "" <url>` splits at `&`, so the browser received
  `.../oauth2/auth?response_type=code` with no `client_id`. A local echo server
  proved the split, and the PowerShell opener delivered the full URL.
- **Login:** the browser returned the callback in about 9 s; the host prompted
  `Signed in as MinhNT.B25CN311@stu.ptit.edu.vn` with one workspace and stored
  the credential. `omp auth export` showed `type=oauth`,
  `issuer=https://auth.mistral.ai`, `audience=https://api.mistral.ai`, the
  matching `sub`, `email`, a refresh grant, and
  `accountId=<subject>:<workspace>`; a tenant binding file was written.
- **Seat turn:** with that credential and the plugin loaded from its package
  entry, `omp -p` on `zai-glm-5-3-flash-vibe-free` ended `stopReason=stop`,
  text `ok`, 11 160 total tokens, `cacheRead` 10 368, cost 0. The logged chat
  request carried `x-external-organization-id` and `x-external-workspace-id`;
  the catalogue request did too. The same token tested with `curl` answered
  401 without the organization header and 200 with it, so the turn's 200
  depends on the tenant headers the stream hook adds.
- **`-e` does not install provider stream hooks:** the same code loaded with
  `-e extensions/index.ts` logged provider creation and `getApiKey`, but the
  chat request went out with only `user-agent`, `x-affinity`, `x-session-id`
  and `Authorization`, and answered 401. Linking the same source as a plugin
  made the stream hook run and the request 200. Explicit `-e` registrations
  travel through a mirror that carries config data, not the `stream` function,
  so provider-hook behaviour must be verified from an installed or linked
  plugin. This was a harness limitation, not a plugin defect; the extension's
  own logging had no hook entry to prove otherwise until the linked run.
- **Paid seat turn with a tool call:** on the same default-profile credential
  (account without a workspace suffix), `omp -p --auto-approve` on
  `mistral-large-4-0` ran a `bash` tool (`echo seat-ok`, not an error), then
  answered `SEAT-DONE`. The first assistant message ended `toolUse` with cost
  0.0079394 USD and the second ended `stop` with cost 0.00120904 USD and
  `cacheRead` 10 752. `/v1/billing/budget` moved `vibe_budget` used from
  123.457659534 to 123.474475862 USD (82.305106% to 82.316317%) while
  `api_budget` stayed 15/15 (100%), so the turn billed the seat bucket.

## R44 tool, image and structured-output parity, 2026-12-16

- **Method:** the plugin was linked from this checkout, `--auto-approve` was
  used, and each prompt exercised one host surface. The default profile's seat
  credential carried the requests; the free model was used except where the
  paid turn measured billing.
- **Multiple tool calls:** `mistral-large-4-0` answered `toolUse` with two
  `bash` calls in one message (cost 0.00118524 USD); both executions reported
  `isError=false`, and the next assistant message answered `TWO-DONE`.
- **Thinking with tools:** with `--thinking high`, the tool-use message carried
  142 reasoning tokens and one thinking block, the tool ran, and the next
  message carried 12 reasoning tokens and answered `THINK-DONE`. The replayed
  turn was not rejected, so thinking parts in `content` and the absence of
  `reasoning_content` are right.
- **Images:** a generated 64×64 red PNG answered `red` both as a direct
  attachment and as a `read` tool result (image inside the tool result).
- **Structured output:** `--output-schema` produced three `yield` calls; the
  host rejected the first two shapes with retry messages and accepted
  `{"color":"red"}` on the third, so tool-result loops and schema retries work.
- **Request shape:** a new unit test asserts that shaping keeps `tools`,
  `tool_choice`, `response_format`, image parts and `tool_calls`, deletes only
  `reasoning_content` and `thinking`, and leaves the rest of the body alone.
  The live runs match that test.
- **Model projection:** the fields `projectLiveModels` replaces are the ones a
  host-built bootstrap row cannot know for this provider; the live checks above
  cover the host behaviors those fields steer (tools, images, thinking, cache).

## R45 sampling, abort and compaction, 2026-12-16

- **Sampling:** with the plugin linked, a host config overlay set
  `temperature: 0` and `topP: 0.5`; the wire body held `temperature 0` and
  `top_p 0.5`, and the turn answered. With the provider-default setting (`-1`)
  in static mode the body carried **no** temperature, so the host setting is
  respected instead of being replaced by 1. `topK: 10` never reached the wire
  because the host's standard sampling allowlist omits it; a direct vendor probe
  accepted `top_k`, so that is a host default, not a plugin cut.
- **Vendor-rejected sampling fields:** `minP: 0.1` failed with
  `400 min_p sampling is not supported`, and `repetitionPenalty: 1.1` failed
  with `400 repetition_penalty sampling is not supported`. After the shaper
  deletes both, the same turns complete (exit 0, no error) and the fields are
  absent from the logged body. Direct probes accepted `presence_penalty`,
  `frequency_penalty`, `top_k` and `stop`, so those stay.
- **Abort:** an RPC `--mode=rpc` session started a long essay; the first
  `message_update` led to an `abort`. The assistant message ended
  `stopReason=aborted`, `agent_end` reported `aborted`, the abort response was
  `success`, and the next prompt answered `alive`, so cancellation reaches the
  provider stream and does not wedge the session.
- **Compaction:** a session recorded `ORBITAL-7`, `compact` returned
  `success` with a summary, and the next prompt answered `ORBITAL-7`. The
  compaction request uses the same provider stream and completes without a
  vendor schema error.

## R46 OMP 19.8.14, Vibe 3.2.9 and native logout, 2026-12-24

- **Source read:** OMP `v19.8.14` adds `CredentialsApi.onGeneration` and calls
  listeners after every credential snapshot change (`packages/ai/src/auth/types.ts:938`);
  the host itself subscribes to queue account coverage checks. User removal is
  now observable, unlike `credential_disabled`, which excludes it. A token
  rotation retains the row id, so the footer can distinguish it from logout.
- **Native Mistral sign-in:** OMP ships `loginMistralVibeSignIn` and wires it to
  the built-in `mistral` provider (`login "custom" hook="mistral-vibe-sign-in"`).
  It mints a bare API key and has no workspace/tenant selection, so it matches
  the plugin's explicit API-key path rather than its account OIDC path; the
  plugin does not duplicate that built-in login or register the built-in provider.
- **Discovery contract unchanged:** `discoverModels` remains the built-in-provider
  roster takeover; extension providers still use `fetchDynamicModels`, which
  stock `19.8.14` calls with only the resolved key. Vibe 3.2.8/3.2.9 changes
  (weekly window, explicit entitlement, Flash/Nano server sampling, request-side
  GIF filtering and OIDC migration) leave the plugin's request and billing
  contracts intact.
- **Logout:** `extensions/index.ts` subscribes through
  `credentials.onGeneration`, clears the footer and invalidates late repaints
  only when the displayed row id disappears, and unsubscribes on shutdown.
  `tests/auth-usage-race.test.ts` covers rotation stability, logout clearing and
  disposal.
- **Login sheet:** OMP `19.8.14` appends every `onPrompt` until `showAuth`
  (`login-dialog.tsx:237-264`). Its login form is mounted through
  `showEditorAreaDialog`; an extension `askDialog`/`select`/`searchSelect`
  replaces that editor-area dialog, so a method submenu opened during login
  destroys the sheet that later renders the browser link. The method therefore
  stays in `onPrompt` inside the sheet; the workspace picker runs after browser
  approval, when the sheet is no longer needed. OMP's source renders the native
  sheet action as `Open sign-in page`; an offline isolated PTY probe of installed
  `19.8.14` in terminal transcript rendering confirmed the URL and `Ctrl+click to
  open sign-in page` after method selection. No network ran before cancellation.
- **Usage label:** OMP's `/usage` provider card title is fixed by
  `providerDisplayName()` from its catalogue `connected-name`/`name` rules
  (`packages/catalog/src/compat/auth.ts:61`); extension `registerProvider` has
  no display-name field. The plugin now stores the selected workspace display
  name as OAuth `orgName` and reports `email` + `orgName` in report metadata, so
  OMP's account line is formal (`email · workspace · plan`). The card title stays
  `mistral-vibe` until OMP adds an extension display-name hook.
  Targeted login, OIDC, auth-regression, billing and native-regression suites
  passed: 224 tests.
- **Device poll timers:** Device-code waits now use an abortable promise over
  the platform timer, so cancellation still wakes promptly and Bun's fake
  timers drive the `slow_down` and connection-timeout poll tests. `bun test`
  passed all 620 tests; `npm run test:proxy` passed 223 tests;
  `npm run check:pack` passed; `OMP_BIN=omp node scripts/omp-plugin-smoke.mjs`
  passed the full `19.8.14` loopback suite.
