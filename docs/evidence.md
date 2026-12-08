# Evidence and measurement log

This page records how the load-bearing claims in these documents were
established, when, and how confident they are. It is not a changelog and not a
complete transcript of the work. It exists so a reader can tell a measured
behavior from a vendor statement, and so a maintainer knows what to re-measure
before changing the client shape or the credential path.

No credential value, token, account id, tenant id, or personal detail appears
here. Wire captures record the `authorization` header as a length only.

## Evidence classes

| Class | Meaning | How it is obtained |
|---|---|---|
| Measured | observed on the wire or in a live account | capture proxy in forward mode, a live turn, or two reads of the budget endpoint around a turn |
| Verified in code | confirmed against the host binary, its embedded source, the CLI package, or this repository's code and tests | inspection and unit tests |
| Documented | stated by Mistral's public documentation or a host release note | the page and the date it was read |
| Open | plausible or reported, not reproduced | recorded as a question, not used as a premise |

A claim is only as strong as its class. A Documented claim about vendor behavior
can change without a release here; a Measured claim describes one account on one
day. Neither is a contract.

## Method

- **Wire captures.** `scripts/capture-proxy.ts` runs in forward mode in front of
  `api.mistral.ai`, records each request and response, and can be pointed at with
  `MISTRAL_VIBE_BASE`. It writes the authorization header as `Bearer len=<n>`.
  The capture log is git-ignored; response text is recorded only when explicitly
  enabled and stays local.
- **Meter reads.** `GET /v1/billing/budget` is read before and after a turn with
  the same credential. The claim is which meter moved, not the size of the move.
- **Host behavior.** Checked against the shipped host binary and its embedded
  source, and against a mock provider that records what actually leaves.
- **Vendor statements.** Read on the date named in the row and quoted in the
  document that depends on them.

Month precision is used where a claim was established during the CLI 3.2.0
capture series before the dated runs. Those rows were re-checked against the
current code on 2026-12-04, and the client shape was re-measured on 3.2.1 on
2026-12-05: the body, metadata version, and user agent move together, so the
default `VIBE_VERSION` follows the tested release.

## Billing attribution

The measured rule is that a chat turn bills the Vibe seat when the request
carries the Vibe client identity, and the API allowance otherwise. The strongest
record is the control of 2026-12-04.

| Claim | Date | Method | Class |
|---|---|---|---|
| The OIDC id token is accepted as the bearer once both tenant headers are present | 2026-12 | live `GET /v1/models` and chat requests | Measured |
| The id token alone is rejected as `401 Invalid API Key` | 2026-12 | live chat request without tenant headers | Measured |
| The id token plus tenant headers authenticates but bills `api_budget` | 2026-12 | budget reads around a turn; `402` once the allowance was spent | Measured |
| Adding the client shape bills `vibe_budget` | 2026-12 | budget reads around a turn; API meter flat | Measured |
| With the API allowance at 100%, a request without `metadata.call_source` answers `402`, and the same request with it answers `200` and moves the seat meter | 2026-12-04 | two-arm control; budget reads before and after | Measured |
| A Vibe API key alone is an API client: `402` on the spent API allowance | 2026-12 | live chat request with the key and no shape | Measured |
| The same key with the shape answers `200` and moves only `vibe_budget` | 2026-12 | live chat requests; budget reads | Measured |
| A Vibe API key reads `/billing/budget` and `/billing/subscription` with no tenant header | 2026-12 | live requests with the key | Measured |
| A key without a numeric `vibe_budget.usage_percentage` is refused at login | 2026-12-04 | code path and unit tests | Verified in code |

The control compares two arms that differ in `metadata.call_source`; the seat
meter moved only when the field was present. The earlier captures changed the
whole client identity at once, so they do not establish that the user agent or
`x-affinity` is optional, and no ablation of those fields was run. Treat the rest
of the shape as required until a control shows otherwise.

The mechanism behind attribution is not observable from the client. Only the
meter that moves is. That is why the documents describe the rule as measured
behavior and re-check it rather than deriving it.

## Credentials and ordering

| Claim | Date | Method | Class |
|---|---|---|---|
| The id token lives about fifteen minutes and is refreshed before expiry | 2026-12 | token claims and observed refresh cadence | Measured |
| Tenant discovery lists the account's workspaces, and the request names one organization and one workspace | 2026-12 | live `GET /users/me/workspaces` and the header path | Measured |
| Refresh tokens are single-use and rotate on every successful refresh | 2026-12 | repeated refreshes; the old value is rejected | Measured |
| A rotation lost in flight leaves a dead refresh token and requires one sign-in | 2026-12 | reproduced during a token-endpoint `520` while chat stayed healthy | Measured |
| The extension resolves the tenant before spending the refresh token | 2026-12-04 | code and unit tests | Verified in code |
| The proxy persists the rotated pair before the tenant lookup | 2026-12-04 | code, file-lock path, and tests | Verified in code |
| The host blocks a provider for five minutes after any refresh throw | 2026-12 | credential-block rows and a live reproduction | Verified in code |
| The host keys a credential by the exact provider id; a rename leaves the old row unread | 2026-12 | live registration and `omp models` | Measured |
| All three sign-in methods pass a typed gate prompt before any network action | 2026-12-04 | code and unit tests | Verified in code |
| Browser sign-in treats an unreadable or other non-2xx poll as transient and stops waiting on cancellation | 2026-12-05 | unit tests | Verified in code |
| An unwritable quota cache never hides a valid live meter reading | 2026-12-05 | unit test | Verified in code |
| A `5xx` on a device poll or a sign-in exchange is retried, so an approval survives an upstream blip | 2026-12-05 | unit tests in both packages | Verified in code |
| A stale lock is claimed by rename, so two starters cannot both enter; a waiter answers `503 credential_busy` | 2026-12-05 | unit tests for the steal and the busy code | Verified in code |
| The browser method asks its sign-in target after the gate prompt and before any request; a host that refuses that prompt keeps the configured console | 2026-12-05 | unit tests with a mocked console and a rejecting prompt | Verified in code |
| The real console accepted the start request from that prompt and returned an approval URL on its own origin | 2026-12-05 | live `POST /api/vibe/sign-in`, cancelled before approval | Measured |
| The custom-console path completes against a real HTTP console, not only an injected fetch | 2026-12-05 | Bun server on loopback; start, poll, exchange, and budget read over the wire | Verified in code |
| OMP's RPC login reached the approval URL without waiting on the sign-in-target prompt | 2026-12-05 | `omp --mode=rpc` `login` command, risk gate answered, `open_url` event observed | Measured |
| OMP's RPC login forwards the gate as one `input` frame, then keeps the browser default when the method prompt is refused | 2026-12-05 | `omp --mode rpc` login with an auto-answered gate | Measured |
| The host lists one **Mistral Vibe** login entry and paints the status row on session start | 2026-12-05 | `get_login_providers` and the `setStatus` event from a real RPC session | Measured |
| The terminal flow shows, in order: one Vibe row, the risk gate, the method list (browser, key, device), then the target prompt and approval URL | 2026-12-05 | `omp login` with a slow stdin feed | Measured |
| `MISTRAL_VIBE_METHOD=device_code` asked for the warning alone and started the device grant | 2026-12-05 | `omp login` with the variable set | Measured |
| A cancel at the gate prompt ends the sign-in and prints no approval URL | 2026-12-05 | `omp login` with stdin closing at the gate | Measured |
| A key typed at the method prompt is refused without being echoed | 2026-12-05 | `omp login`, `sk-live-...` typed at the menu | Measured |
| `/mistral-vibe status`, `quota`, `doctor`, and `display` answer through a real host session | 2026-12-05 | `omp --mode=rpc` prompt with each verb | Measured |

The two orderings protect the same invariant from opposite ends. The extension
must know the tenant before it spends the token, because the host persists the
rotated pair only after the refresh returns. The proxy must persist the rotated
pair before it looks up the tenant, because a lookup can fail after the rotation
has already happened. A change to either order reintroduces a way to lose the only
usable refresh token.

## Models, prices, and reasoning

| Claim | Date | Method | Class |
|---|---|---|---|
| Six ids, their context windows, and their vision flags | 2026-12 | `GET /v1/models` on the seat, as the CLI caches it | Measured |
| Per-model reasoning ladders | 2026-12-03 | vendor model cards; consistent with the cached catalogue | Documented |
| List prices and the absence of a cache-write fee | 2026-12-03 | vendor price list and model cards | Documented |
| Output caps of 128000 for GLM and DeepSeek, none published for the other three | 2026-12-03 | vendor model cards; the catalogue cache records none | Documented |
| The host renders a model as free only when all four cost rates are zero | 2026-12-04 | host binary and behaviour | Verified in code |
| Thinking streams as typed parts in three phases, and needs an undocumented compat key to render | 2026-12 | live stream, host output, and the rendering path | Measured |
| The prefix cache was observed: after a first turn of 11 437 input tokens, a second turn reported 266 input tokens and 11 264 cached tokens | 2026-12 | host session usage record for a two-turn session | Measured |
| DeepSeek accepts the four offered levels | 2026-12 | live calls, one per level | Measured |

The DeepSeek ladder remains an inference: acceptance of four values does not mean
the vendor documents them or that no fifth exists. The wire default for five of
the six ids is unpublished, so "omit the field" is not a defined behavior there.

## Wire and host surface

| Claim | Date | Method | Class |
|---|---|---|---|
| The upstream schema is strict: `store` and `thinking` fail with `422` | 2026-12 | live `422` responses | Measured |
| A replayed `reasoning_content` fails the turn with `422` | 2026-12 | vendor schema and a live `422` from a native provider | Documented and Measured |
| `reasoning_effort` is the reasoning field the API accepts | 2026-12 | captures and live calls | Measured |
| A provider header function is resolved on every request | 2026-12-04 | mock provider, two turns | Measured |
| A `fetchDynamicModels` hook fires for an extension provider; `discoverModels` remains the built-in takeover hook | 2026-12-08 | scratch provider with a marker hook, `omp models` on `19.4.4` and `19.4.8`; dynamic rows listed beside the static row | Measured |
| The host adds `x-session-id` and the API ignores it | 2026-12 | capture, and a turn with the header removed | Measured |
| Vibe 3.2.1 sends the same body shape and metadata version as 3.2.0 | 2026-12-05 | live `vibe -p` turn through the capture proxy, disposable `VIBE_HOME` | Measured |
| The extension's live turn carried the full Vibe shape: `mistral-client-python/Mistral-Vibe/3.2.1`, one `x-affinity`, `client_name`, `call_source`, `session_id`, `message_id`, and `call_type` | 2026-12-05 | `omp -p` through the capture proxy, body and headers read back | Measured |
| `MISTRAL_VIBE_PRIVACY=strict` dropped `os`, `arch`, `os_version`, and `terminal_emulator` while keeping the billing block | 2026-12-05 | two live turns, same capture log | Measured |
| `MISTRAL_VIBE_VERSION` moved the user agent and all three metadata version fields together | 2026-12-05 | live turn with `3.2.0` | Measured |
| The proxy credential, its data directory, and the OMP cache files carry an ACL with only `SYSTEM`, `BUILTIN\Administrators`, and the account | 2026-12-05 | `icacls` on the two data paths | Measured |

The header-function result is what allows a tenant discovered at sign-in to take
effect on the next request without a restart. It does not extend to session
context: the function receives none, which is why affinity stays one value per
process and the session travels in the request body.

## OMP 19.4.8 recheck

The original 19.4.6–19.4.8 controls are historical observations, not trusted
conclusions about all paths or pending fixes. On 2026-12-08, source correction
used cached OMP tag `19.4.8` (`72d16a4…`) and Vibe tag `3.2.1` (`0634fdb…`).
The coordinator independently ran local installed-host and plugin controls
listed below. This documentation pass made no new live test, used no credential,
and made no account or inference request. Synthetic controls have no account class.

| Claim | Date | Method | Class |
|---|---|---|---|
| `fetchDynamicModels` fires for an extension-registered provider | 2026-12-08 | scratch provider loaded with `-e`; hook wrote a marker, `omp models` listed its dynamic row beside the static row; also on `19.4.4` | Measured |
| The hook receives the resolved key, and `undefined` when an OAuth provider has no credential | 2026-12-08 | sentinel `apiKey` logged a 20-character value; OAuth-only registration with no credential logged a 0-length value and listed no rows | Measured |
| A successful dynamic roster is cached and reused | 2026-12-08 | a second `omp models` run with the endpoint port dead listed the earlier rows and did not call the hook | Measured |
| A failed dynamic fetch leaves the static rows and does not fail the command | 2026-12-08 | fresh provider id and a dead port: the hook logged `ECONNREFUSED`; `omp models` still printed the static row | Measured |
| `finish_reason: "model_length"` ends a turn as a length stop on `19.4.8` | 2026-12-08 | local SSE stub, `omp -p --mode json`, `openai-completions`: `stopReason: "length"`; the same stub on `19.4.5` gave `stopReason: "error"` and `Provider finish_reason: model_length` | Measured |
| The built-in `mistral` login row and this provider's `mistral-vibe` row are two entries with distinct ids | 2026-12-08 | RPC `get_login_providers` in a profile without the extension and with it; built-in auth KDL names provider `mistral`, the extension registers `mistral-vibe` | Measured and Verified in code |
| One invalid `models.yml` model entry is skipped without discarding the provider's valid model, URL, key, or headers | 2026-12-08 | profile with a `contextWindow: 0` row and a valid row; `omp models` named the skipped entry, and a turn on the valid row reached the stub with the provider header | Measured |
| A model-only switch did not clear this provider's status row; in-flight account switching remains open (F5 reopened) | 2026-12-08 | earlier RPC `set_model` twice around `/mistral-vibe status`; retained negative, not an account-switch race | Verified in code — runtimeReproduced, model-only |
| The broker disable-if-matches fix and local credential CAS are distinct (F6 reopened) | 2026-12-08 | cached host tag source; `ai/src/auth/sqlite-credential-store.ts:207–221` uses parsed `Bun.deepEquals` after string equality, so whitespace/key order do not cause a mismatch; earlier broker-status control recorded none configured | Verified in code — sourceVerified, no rotation race reproduced |
| The vault write precedes the write transaction; interactive-keyring race remains open (F7 reopened) | 2026-12-08 | cached host tag source around `rekey`; earlier Windows starts did not stall, but did not trigger an interactive prompt | Verified in code — sourceVerified; platform negative only |
| Mistral Large 4 accepts `low`, `medium`, and `high` only | 2026-12-08 | vendor reasoning page states `none`, `minimal`, `xhigh`, and `max` are not aliases for this id | Documented |

Additional correction and control rows, all dated from the local date command:

| Claim | Date | Method | Class |
|---|---|---|---|
| Dynamic `ProviderModelConfig` carries cost, thinking, and output cap | 2026-12-08 | cached host `extensibility/extensions/types.ts:2530–2569`; coordinator's `host-probe.ts` exercised installed OMP and retained rich dynamic prices/thinking | Verified in code — sourceVerified and runtimeReproduced host control |
| Static and dynamic registration is a union on a stock host, not failure-only fallback | 2026-12-08 | coordinator's installed-host `host-probe.ts`: retired static row survived successful nonempty and empty live rosters. A static+dynamic negative; it does not test a provider with no static rows | Verified in code — runtimeReproduced host control |
| Vibe declares reasoning/context/vision/tools/requirements but no prices/output caps at `/model-catalog?surface=vibe-code` | 2026-12-08 | cached Vibe `_constants.py`, `model_catalog/models.py`, and `config/layers/model_catalog.py` | Verified in code — sourceVerified schema, not a live response |
| Unknown `pricingStatus` is not forwarded by stock `19.4.8` and blocks unknown-price rows there | 2026-12-08 | cached host extension-model type and projection allowlist; rich dynamic metadata does not add a pricing-status field. The pinned host patch adds the field; see the catalogue contract source read below | Verified in code — sourceVerified, stock host |
| Extension-native usage is available on OMP `19.4.8` | 2026-12-08 | cached host `ProviderConfig.usage`; coordinator's `usage-probe.ts` used a synthetic adapter in actual installed OMP | Verified in code — sourceVerified and runtimeReproduced host control |
| Native custom monthly quota rendering has a provider whitelist | 2026-12-08 | cached host `modes/interactive/status-quota.ts:16–24,67–80`: only `alibaba-token-plan`, `cursor`, `opencode-go`; not `mistral-vibe` | Verified in code — sourceVerified |
| API guard must remain informational; PAYG above 100% must not imply blocked-seat health | 2026-12-08 | audit of separate API/seat meter semantics and Vibe PAYG footer policy; adapter constraint, not a new billing control | Verified in code — sourceVerified policy constraint |
| Pre-fix plugin has shared-cache, tenant, request-effort, and off-display polling defects | 2026-12-08 | coordinator's local synthetic `plugin-probe.ts`; audit baseline only | Verified in code — runtimeReproduced pre-fix control |
| Two adjacent `refreshQuota` calls made two budget and two subscription requests | 2026-12-08 | coordinator's local stub request counters; no account or billed inference | Verified in code — runtimeReproduced pre-fix control, not a billed-cost measurement |
| Official Vibe footer uses compaction threshold, not hard context; built-in Large 4 has 1048576 context and 400000 threshold | 2026-12-08 | cached Vibe footer/session projection and `config/vibe_schema.py:235–248`; coordinator's local source-default assertions | Verified in code — sourceVerified and local assert control |
| Bounded default `min(256000, window - 60000)` gives 202144 for window 262144 | 2026-12-08 | cached Vibe completion-profile bounds; coordinator locally asserted threshold functions | Verified in code — sourceVerified and local assert control |
| Existing OMP compaction rules support exact `f400000`/`f202144`, not persisted `f256k`; bare numbers are scaled bases | 2026-12-08 | cached host `config/compaction-threshold.ts` parser, `applyCompactionThresholdPair`, and interactive suffix normalizer | Verified in code — sourceVerified |
| Four large context windows are 1048576 with explicit 400000 compaction thresholds; Medium/free Flash are 262144 with null thresholds, yielding 202144 by generic default | 2026-12-08 | coordinator's filtered local metadata read using Python on the Vibe model catalogue cache: only `models[].id`, `max_context_length`, and `parameters.auto_compact_threshold`; two cached catalogues agree; no credential/account id/meter output or HTTP | Verified in code — localCachedMetadata, not live enforcement; cache may be stale |

These controls establish host capability, audit baselines, and policy constraints.
They are **not** verification of forthcoming auth, native, or proxy fixes.
F2 is vendorDocumented, not runtimeReproduced. F3, F5, F6, and F7 remain reopened
as described in [recheck-omp-19.4.8.md](recheck-omp-19.4.8.md); negative controls
are retained rather than promoted into universal guarantees.

### Local auth corrections (worker checks)

| Claim | Date | Method | Class |
|---|---|---|---|
| Metadata binds profile/endpoint/credential, plus organization/workspace for meters; old unbound files are ignored, not migrated | 2026-12-08 | auth worker report: temporary synthetic profile/key/endpoint/workspace isolation regressions | Verified in code — worker-reported runtimeReproduced, coordinator integration pending |
| No selected credential means no meter; tenant headers use selected-token binding only, never ambient fallback | 2026-12-08 | auth worker report: absent-credential and account-switch binding regressions; native callers need joined verification | Verified in code — worker-reported runtimeReproduced, coordinator integration pending |
| Rotating refresh POST runs once; tenant/quota work precedes it, with no asynchronous validation after rotation | 2026-12-08 | auth worker report: dropped-response no-replay and refresh-budget abort regressions; other discovery/poll retry behavior retained | Verified in code — worker-reported runtimeReproduced, coordinator integration pending |
| Aborted final validation returns no credential and writes no metadata | 2026-12-08 | auth worker report: budget/subscription response-body aborts for all three login methods and refresh/body aborts | Verified in code — worker-reported runtimeReproduced, coordinator integration pending |

The auth worker's final report records `bun test tests/auth-regression.test.ts`:
21 passed, 0 failed, 114 assertions, 2.22 seconds. Its PAYG follow-up covers
explicit true/false and missing/nonboolean values in live synthetic responses
and scoped cached metadata. These are not joined native caller or live checks.

### Local native corrections (worker checks)

| Claim | Date | Method | Class |
|---|---|---|---|
| Provider `stream` composes callbacks, shapes prepared effort last, and delegates once to the public OpenAI adapter; native cache keys/retention remain authoritative | 2026-12-08 | native worker report: injected-adapter request/callback/effort/cache regressions; pinned public subpath and provider-dispatch source | Verified in code — worker-reported runtimeReproduced; installed-host import/utility/disposal checks pending |
| Tenant headers use selected request key only; plain keys stay tenant-free; OAuth identity carries account/org/project | 2026-12-08 | native worker report: interleaved selected tenants, stale header removal, plain-key and standard-identity regressions | Verified in code — worker-reported runtimeReproduced, coordinator integration pending |
| Native usage emits enforced monthly seat only for explicit non-PAYG; API guard and true/unknown PAYG remain informational metadata | 2026-12-08 | native worker report: credential/endpoint/tenant/abort and explicit false/true/missing/malformed PAYG regressions; no informational-only host limit flag | Verified in code — worker-reported runtimeReproduced, coordinator integration pending |
| Thin footer consumes host report cache without independent polling; matching invalidation/shutdown rejects stale repaint | 2026-12-08 | native worker report: selected-report, unrelated/matching credential-disabled, and next-read missing-login regressions | Verified in code — worker-reported runtimeReproduced; idle logout notification and visual proof remain open |

The initial native worker check, `bun test tests/unit.test.ts
tests/native-regression.test.ts`, passed 74 tests. A subsequent cold-cache
regression raised that scoped result to 75 passing tests without changing
production code. The joined acceptance below supersedes the pending status
of these worker reports. Static roster/unknown-pricing/scoped-discovery,
native monthly rendering, informational/PAYG limits, and immediate idle logout
remain explicit host constraints.

## Standalone proxy

| Claim | Date | Method | Class |
|---|---|---|---|
| The proxy serves OpenAI Chat Completions, legacy completions, OpenAI Responses, and Anthropic Messages from one upstream body | 2026-12-04 | code, HTTP tests, and the official SDKs during development | Verified in code |
| A static key is checked against the budget endpoint before the port opens | 2026-12-04 | code path and tests | Verified in code |
| There is no implicit `.env` loading; `node --env-file` is the supported way to load one | 2026-12-04 | configuration code and tests | Verified in code |
| A `402` keeps the upstream status and code instead of being scrubbed | 2026-12-04 | error mapping and tests | Verified in code |
| Live turns through the proxy answered OpenAI Chat Completions, legacy completions, OpenAI Responses, and Anthropic Messages | 2026-12-05 | live HTTP calls on the free seat model | Measured |
| A streamed chat turn produced 40 SSE frames, one `[DONE]`, and a usage frame carrying 122 total tokens | 2026-12-05 | live streamed call, reasoning deltas included | Measured |
| A tool-calling turn returned `tool_calls` with `{"value": 7}` and `finish_reason: tool_calls` | 2026-12-05 | live chat call with one function tool | Measured |
| Anthropic Messages streaming emitted message, block and ping events in order, ending with `message_stop` | 2026-12-05 | live `POST /v1/messages` with `stream: true` | Measured |
| OpenAI Responses streaming emitted 48 events from `response.created` to `response.completed` | 2026-12-05 | live `POST /v1/responses` with `stream: true` | Measured |
| A missing or wrong client token answers `401`, and `count_tokens` answers an estimate | 2026-12-05 | live proxy calls | Measured |
| OMP finished a headless turn through the plugin against the free seat model | 2026-12-05 | `omp -p` with `--model mistral-vibe/<free id> --thinking low --no-session` | Measured |
| A paid turn through the proxy moved `vibe_budget` from `24.975038%` to `24.975065%` while `api_budget` stayed at `100%` | 2026-12-05 | live `mistral-medium-latest` chat; `/v1/proxy/quota` before and after | Measured |

### Local proxy corrections (worker checks)

| Claim | Date | Method | Class |
|---|---|---|---|
| SSE errors fail all four dialects without successful termination; buffered requests return 502, streaming retains only text already sent | 2026-12-08 | proxy worker report: local synthetic error-only and partial-then-error regressions, including later would-be success chunks | Verified in code — worker-reported runtimeReproduced, coordinator integration pending |
| Responses publishes complete tool names before argument events, at terminal close; ordinary text streams | 2026-12-08 | proxy worker report: split names/arguments, interleaved calls, delayed ids, snapshotted wire events; inspected cached OMP consumer's added-event name handling | Verified in code — worker-reported runtimeReproduced, coordinator integration pending |
| Young malformed locks retain mtime-based grace; error-body deadline retains HTTP classification/retry-after; Anthropic cached/uncached usage separates | 2026-12-08 | proxy worker report: focused synthetic lock, stalled loopback error-body, and usage regressions | Verified in code — worker-reported runtimeReproduced, coordinator integration pending |

The proxy worker reports `node --test proxy/test/server.test.mjs
proxy/test/compat.test.mjs proxy/test/auth-store.test.mjs`: 106 passed,
0 failed, command elapsed 8.56 seconds. This is an attributed local check,
not an independently rerun coordinator result or live upstream measurement.

## Joined offline acceptance 2026-12-08

The coordinator ran these checks after the runtime owners finished. Synthetic
keys and loopback responses are not real credentials or vendor measurements.
Host probes used `--profile omp-dev` with isolated temporary HOME directories;
the default profile did not load this checkout.

| Claim | Date | Command or call and observed result | Class |
|---|---|---|---|
| Joined auth, native, catalogue, and proxy regressions pass | 2026-12-08 | `bun test`: 238 passed, 0 failed, 563 assertions across 9 files; includes cancellation, identity isolation, PAYG, cache-off, SSE errors, tool-name ordering, locks, and usage buckets | Verified in code |
| Proxy works on its shipped runtime | 2026-12-08 | `npm run test:proxy`: 142 passed, 0 failed, 0 skipped on Node | Verified in code |
| Installed OMP loads the public adapter import and dispatches through the checkout's provider stream | 2026-12-08 | `omp --profile omp-dev --no-extensions -e <loopback-harness> --config <offline-config> -p <synthetic-input> --model mistral-vibe/mistral-large-4-0 --thinking low --mode json --no-session`: one ordinary request plus three direct `completeSimple` utility calls completed against loopback; billing identity and tenant-free plain-key headers asserted | Verified in code |
| Native utility calls preserve cache and reasoning controls | 2026-12-08 | The same installed-host harness asserted no prompt cache key for three `cacheRetention: "none"` calls, `reasoning_effort: "none"` for disabled Medium calls, and `low` for the ordinary Large 4 request | Verified in code |
| Dynamic metadata works but static membership remains a union | 2026-12-08 | Isolated `omp --profile omp-dev models --no-extensions -e <discovery-harness> --json <synthetic-provider>`: dynamic prices/thinking survived; a retired static row survived both nonempty and empty successful live rosters | Verified in code |
| Native usage collection and the thin custom footer work without vendor calls | 2026-12-08 | `omp --profile omp-dev usage --no-extensions -e <usage-harness> --json --provider <synthetic-provider>` returned a monthly report; actual TUI `/mistral-vibe status` rendered synthetic seat/API/PAYG values and `/mistral-vibe display off` then `display text` hid and restored the footer | Verified in code |
| Cold-cache refresh-off behavior is intentional | 2026-12-08 | Actual synthetic TUI with `usage.refreshInterval: off` showed unknown meters despite successful doctor stubs; changing only the probe setting to `1m` rendered the meter. The added empty-report regression forbids direct polling or stale-cache resurrection | Verified in code |
| Linked checkout health is clean apart from the expected absent manifest | 2026-12-08 | `omp --profile omp-dev plugin doctor`: 3 ok, 1 warning (`package_manifest: Not created yet`), 0 errors; no npm reinstall | Verified in code |
| Published-file selection includes the wordmark used by the consumer | 2026-12-08 | `npm pack --ignore-scripts --pack-destination <temporary-directory> --json`, extract, import packed `branding.ts` in Bun: `logoText()` matched the source wordmark and `withLogo()` rendered it; banner absent | Verified in code |
| Relative documentation file targets exist | 2026-12-08 | Temporary Python standard-library Markdown link check over HANDOFF, CONTRIBUTING, proxy README, and docs: passed; heading anchors not checked | Verified in code |

The utility calls exercise the real native completion API with title/eval/
compaction-like options; they do not claim that every full title, eval, or
compaction workflow ran. The TUI's runtime key and request-key usage override
were synthetic, in memory only, and did not seed or edit the credential store.
The terminal was closed after observing the rendered states.

The offline controls above did not include live sign-in, refresh races,
interactive keyrings, vendor inference, or billing attribution. The later live
check below is separate; neither check renews the historical seat-billing
measurement.

## Live omp-dev check 2026-12-08

The owner approved a real run and the browser risk acknowledgement. The default
profile and its credentials were not copied into the test profile.

| Claim | Date | Command or call and observed result | Class |
|---|---|---|---|
| A fresh test profile needs its own completed login | 2026-12-08 | The live command initially returned `No API key found for mistral-vibe`; the separate test-profile login was still at its risk gate | Measured |
| Browser login produces a credential usable by a later test-profile process | 2026-12-08 | `omp --profile omp-dev login mistral-vibe`, owner-approved risk gate, browser method, and Mistral AI target; the subsequent independent CLI process authenticated successfully | Measured |
| The checkout completes a real free-model turn on installed OMP 19.4.8 | 2026-12-08 | `omp --profile omp-dev --no-session --model mistral-vibe/zai-glm-5-3-flash-vibe-free --thinking low -p 'Reply exactly: live-ok. Do not use tools.'` returned `live-ok` with exit code 0; tool elapsed 1.82 seconds | Measured |

That free-model check included no paid turn, before/after meter comparison,
refresh-race experiment, or interactive-keyring control. Authentication and
inference alone did not establish which allowance changed. No credential,
tenant identifier, or raw meter response was printed, exported, or committed.

## Paid catalogue and billing recheck 2026-12-08

The owner authorized paid-model checks on the Student account after reporting
the API allowance exhausted. Installed OMP remained `19.4.8`; every request
used the checkout through `omp-dev`, with the billing shape unchanged.

| Claim | Date | Command or call and observed result | Class |
|---|---|---|---|
| A paid native turn succeeds while the API allowance is exhausted and moves only the observed Vibe meter | 2026-12-08 | `omp --profile omp-dev --config <provider-isolation-overlay> --no-extensions -e ./extensions/index.ts -e <meter-observer> --no-session --no-context-files --no-rules --no-skills --no-title --offline --tools read --system-prompt <no-tools-smoke-prompt> --model mistral-vibe/mistral-medium-latest --thinking off --max-time 60 --max-cost 0.05 --mode rpc`, then RPC `prompt`: exact `live-ok`, normal `stop`; before/after observer confirmed USD 150 seat, USD 15 API allowance, API initially at least 100%, seat initially below 100%, stable seat billing window, increased seat percentage, unchanged API percentage | Measured |
| Every current catalogue id completes through the native provider | 2026-12-08 | The same RPC harness ran sequentially on `mistral-large-4-0`, `zai-glm-5-3`, `zai-glm-5-3-flash`, `zai-glm-5-3-flash-vibe-free`, and `deepseek-v4-1-flash-1017`, each with `--thinking low`; all five returned exact `live-ok`, normal `stop`, and the same meter-comparison booleans as Medium | Measured |
| The original text-mode paid smoke also completes | 2026-12-08 | The same isolated provider/observer selection with `-p 'Reply exactly: live-ok'`, Medium, and thinking off returned `live-ok`, exit 0, 1.82 seconds; its process ended before the asynchronous after-meter observation finished, so this first turn is not billing-attribution evidence | Measured |
| Linked checkout remains healthy | 2026-12-08 | `omp --profile omp-dev plugin doctor`: 3 ok, expected `package_manifest: Not created yet` warning, 0 errors | Verified in code |
| Offline regressions still pass after the live checks and documentation corrections | 2026-12-08 | `bun test`: 238 pass, 0 fail, 563 assertions across 9 files, 20.64 seconds; `npm run test:proxy`: 142 pass, 0 fail, 0 skipped, 8.26 seconds; relative file-link check: 17 documentation files, 260 links, 0 missing targets | Verified in code |

The RPC runner held stdin open until each observation completed, asserted the
reply, stop reason, stable window, available API readings, and unchanged API
meter, and stopped on any failed assertion. Medium completed in 2.50 seconds;
the other five checks took 11.65 seconds together. Only model ids and comparison
booleans left the observer; no credential or raw meter response was printed or
exported. Temporary observers and summaries were removed after recording.

These are successful shaped requests, not a repeated metadata-ablation control
or a guarantee of future vendor routing. No built-in `mistral` request, paid API
control, credential mutation, OIDC refresh race, or interactive-keyring check ran.
The free id also coincided with a seat-meter increase. Zero catalogue prices
therefore must not be read as proof that the seat meter stays unchanged; these
short account-level observations do not isolate delayed or concurrent usage.
Live acceptance does not verify advertised context/output ceilings, every
reasoning level, tool round trips, or authoritative catalogue membership.

## Sequential Vibe review follow-up 2026-12-08

The two exported reviews were sequential passes by one resumed Vibe session,
not independent reviewers. The second pass's eleven items were checked against
the checkout and cached OMP `19.4.8` source; hypotheses were not treated as
reproductions. The owner authorized README corrections while retaining the
banner preview.

| Review item | Date | Result and method | Class |
|---|---|---|---|
| 1 — device tenant after host normalization | 2026-12-08 | The broad login/storage-strips-extras premise is not supported: host OAuth login spreads the returned object and SQLite retains extra fields. Host refresh copies standard identity fields but does not adopt a new custom `tenant`. Added selected `orgId`/`projectId` recovery in `getApiKey` and refresh; synthetic standard-only credential and plain-key isolation regressions pass without workspace discovery | Verified in code — sourceVerified and runtimeReproduced normalized-row control, not a live restart race |
| 2 — device login without a seat | 2026-12-08 | Device login now refuses an API-budget-only response before returning a credential or writing tenant metadata. Its new synthetic refusal regression and existing successful/cancelled login cases pass | Verified in code — runtimeReproduced |
| 3 — provider base headers | 2026-12-08 | Not reproduced on supported OMP `19.4.8`: a real installed-host wrapper asserted the provider user agent and affinity already existed at the stream hook; both also reached loopback on a two-request tool round trip. Affinity stayed stable. No redundant base-header export/merge was added | Verified in code — runtimeReproduced negative control |
| 4 — report credential id | 2026-12-08 | Not reproduced: a synthetic stored key created through the public host credential API in a disposable profile produced a native report whose `metadata.credentialId` matched its stored row. `ai/src/auth/usage.ts:135–138,1039` adds that metadata. No top-level alias or provider-wide undefined-id invalidation was added | Verified in code — sourceVerified and runtimeReproduced negative control |
| 5 — cancellation after rotation | 2026-12-08 | Existing cancellation contract retained. The response-body abort regression passes; billing/handoff now explicitly state that a server-consumed token can lose its successor on later abort/deadline/termination. Host caller cancellation normally stops waiting rather than cancelling the leased exchange | Verified in code — sourceVerified and runtimeReproduced abort control; no real rotating credential used |
| 6 — stalled status reads | 2026-12-08 | Credential lookup and native report read each have a two-second display deadline. Separate never-resolving credential/report regressions pass; timeout clears the old row and resolving the promise later cannot repaint it | Verified in code — runtimeReproduced |
| 7 — stale documentation | 2026-12-08 | Corrected README routing/timer/version claims, the handoff acceptance instructions, tenant-cache cleanup/prefix guidance, and the native-service versus disk-fallback distinction. Historical evidence remains dated rather than rewritten | Verified in code — sourceVerified |
| 8 — unknown PAYG styling | 2026-12-08 | Mini/full bars use neutral styling for unknown PAYG and text/bar append `PAYG ?`; true/false/unknown rendering regressions pass. Installed TUI showed the marker at 100% in both battery and text forms with a synthetic native report | Verified in code — runtimeReproduced and visual control |
| 9 — Responses item positions | 2026-12-08 | Fixed a client-index mismatch, not a claimed protocol rule that all deltas have monotonic indexes. Delayed tools receive indexes when published, so added-item order and terminal output positions agree. Mixed tool-first, split-name, delayed-id, reasoning/text regression passes; text still streams before close | Verified in code — runtimeReproduced |
| 10 — foreign usage provider | 2026-12-08 | Both `supports` and `fetchUsage` reject a different provider. Synthetic API-key/OAuth cases sharing the same endpoint return unsupported/null without fetching | Verified in code — runtimeReproduced |
| 11 — doctor response disclosure | 2026-12-08 | Doctor now discards all upstream response bodies and reports HTTP status only, retaining its fixed Cloudflare label. Plain text, HTML, JSON detail string/list, and unknown JSON-shape regressions confirm no synthetic private identifier is echoed | Verified in code — runtimeReproduced |

Commands after the final production/test edits:

| Check | Date | Command or call and observed result | Class |
|---|---|---|---|
| Extension fixes and their callers | 2026-12-08 | `bun test tests/auth-regression.test.ts tests/unit.test.ts tests/native-regression.test.ts`: 105 pass, 0 fail, 615 assertions, 16.47 seconds | Verified in code |
| Responses adapter and HTTP callers | 2026-12-08 | `node --test proxy/test/compat.test.mjs proxy/test/server.test.mjs`: 76 pass, 0 fail, 0 skipped, 3.41 seconds, including SSE-error and split/interleaved-tool controls | Verified in code |
| Actual installed-host header/report attribution | 2026-12-08 | Temporary runner invoked installed OMP `19.4.8` with `--profile omp-dev --no-extensions -e <loopback-harness> --config <provider-isolation-overlay> --no-session --no-context-files --no-skills --no-rules --no-title --offline --no-lsp --tools read --model mistral-vibe/mistral-large-4-0 -p <synthetic-tool-prompt>`; returned `host-ok` and asserted both hook/wire headers, stable affinity, and host-tagged credential id; final runner completed in 1.60 seconds | Verified in code |
| Actual TUI | 2026-12-08 | Same harness in a terminal, temporary HOME and synthetic native meter: observed battery form `100% … PAYG ?`, then `/mistral-vibe display text` rendered `100.00% … PAYG ?`; exited afterward | Verified in code |
| Linked checkout | 2026-12-08 | `omp --profile omp-dev plugin doctor`: 3 ok, expected absent-manifest warning, 0 errors | Verified in code |
| Documentation targets | 2026-12-08 | Relative file-link check over README, HANDOFF, CONTRIBUTING, proxy README, and `docs/`: 18 files, 291 links, 0 missing targets; heading anchors not checked | Verified in code |

The Responses client rationale was checked against openai-node's
`src/lib/responses/ResponseStream.ts` on `main`, read 2026-12-08:
`https://raw.githubusercontent.com/openai/openai-node/main/src/lib/responses/ResponseStream.ts`.
Its added-event handler assigns positions from snapshot output length; indexes
must stay consistent with final output identity. That unpinned source can drift.

Early versions of the temporary harness could not import extra pi-ai package
surfaces. The successful harness instead exercised ordinary host dispatch and
the host's existing public auth namespace; no package or host source was patched
to make the probe pass. A pinned display-mode environment variable also correctly
blocked an initial toggle; the final visual control used temporary saved display
preferences so it could exercise both forms.
The temporary TUI profile initially hit Windows `EPERM` during cleanup; removal
succeeded after its terminal exited and closed. Temporary probe source and
result files were removed.

No vendor inference, new billing measurement, real device sign-in, account
switch, rotating-credential experiment, or interactive-keyring race ran in this
follow-up. The default profile was untouched. All host credential writes used
synthetic strings through the public API in disposable temporary profiles, never
an external credential-database editor. The earlier live billing evidence still
describes the earlier checkout, not a renewed guarantee after these corrections.

## Catalogue contract source read 2026-12-08

This documentation pass read the working tree and the pinned host checkout. It
ran no credential, network, or inference request, and built no host. A source
read is not a runtime result; the coordinator's acceptance run is still owed.

| Claim | Date | Method | Class |
|---|---|---|---|
| The extension registers `models: []` with `fetchDynamicModels` and a discovery cache scope | 2026-12-08 | `extensions/lib/provider.ts` and `extensions/index.ts` read: empty static list; hook passing the resolved key and `context.signal`; `dynamicModelsCacheScope` as pure identity returning a digest of profile, base URL, credential, and tenant; host `capabilities.modelCatalog` read at registration | Verified in code — sourceVerified, no runtime test |
| Live membership is authoritative, with empty-versus-failure and `401` handling | 2026-12-08 | `extensions/lib/catalog.ts` read: catalogue parser returns `null` for a non-catalogue and `[]` for a successful empty body; a malformed entry invalidates the payload while a valid but ineligible one is skipped; `401`/`403` yields an empty roster; failures read the identity-scoped roster then the reviewed fallback; a generation counter keeps an older attempt from overwriting status; a corrupt stored roster is treated as absent | Verified in code — sourceVerified |
| Unreviewed live ids carry explicit unknown state and no invented cap | 2026-12-08 | `unpricedModelConfig()`: `pricingStatus: "unknown"`, `maxTokens: null`, `contextWindow: entry.contextWindow ?? null`, vendor ladder; withheld only when the host lacks per-row pricing | Verified in code — sourceVerified |
| Status reports active membership, not the enrichment length | 2026-12-08 | `extensions/index.ts` `membershipText()`: host model list count plus the catalogue outcome, withheld count, and detail | Verified in code — sourceVerified |
| The proxy discovers membership independently and scopes its cache | 2026-12-08 | `proxy/roster.mjs`, `proxy/server.mjs` read: fetch at startup and before lookups, 15-minute reuse, cache filename digest of upstream/credential/tenant, identity adoption that invalidates a previous roster before the TTL check, per-identity single-flight, corrupt-snapshot fallback, 2 MB bounded body, reviewed fallback, live lookup for list/detail/request acceptance | Verified in code — sourceVerified, no runtime test |
| The proxy keeps an unreviewed id with unknown context | 2026-12-08 | `proxy/roster.mjs` `unpricedModel()`: `contextWindow: entry.contextWindow ?? null`, `pricingStatus: "unknown"`, no `maxOutput`; `proxy/test/roster.test.mjs` asserts the null context | Worker-reported test result; coordinator runtime check owed |
| The canonical host handshake matches the pinned source | 2026-12-08 | `.git/omp-native-audit/host-contract/contract.md` read against `.git/omp-native-audit/host-fix` diffs: three capability flags, per-row pricing, nullable caps, scope-before-read fail-closed semantics, and the listed host tests | Verified in code — source read, no build |
| The proxy's `models` CLI is labelled offline policy data | 2026-12-08 | `proxy/main.mjs` `runModels()`: prints reviewed rows and "offline policy data, not live membership" | Verified in code — sourceVerified |
| The host patch is retained as a reproducible unified diff | 2026-12-08 | `host-patches/omp-19.4.8-dynamic-catalogue.patch`: 845 lines, 10 files, no CR bytes; `git apply --check` and a full apply both succeed in a disposable worktree at pinned `72d16a4da381d0a95df762298decd38a9cb060c1` | Verified in code |
| The host patch adds per-row pricing, null limits, discovery context, and capability flags | 2026-12-08 | Source diff read: `pricingStatus`/`omitMaxOutputTokens` and nullable `contextWindow`/`maxTokens` in `extensions/types.ts`; `dynamicModelsCacheScope` and the second callback argument; a frozen `capabilities.modelCatalog` record in `loader.ts`; hashed cache namespace and fail-closed missing scope in `model-registry.ts`; explicit-null preservation in `custom-models.ts` | Verified in code — sourceVerified and built |
| Relative documentation file targets and heading anchors exist after the catalogue edits | 2026-12-08 | Python standard-library check over README, HANDOFF, SECURITY, proxy README, and `docs/*.md`: 18 files, 281 relative links, 0 missing targets; 34 fragment references, 0 broken anchors | Verified in code |
| Catalogue fixes pass the offline suites | 2026-12-08 | Implementation worker report: `bun test` 285 pass, Node proxy 160 pass, 0 failures, after concurrency, abort, body-cap, corrupt-cache, missing-context, and malformed-versus-ineligible fixes | Worker-reported; not joined or coordinator rerun |

## Stock-host catalogue acceptance 2026-12-08

The coordinator drove the stock Scoop `omp` (`19.4.8`) with a disposable
`HOME`, synthetic runtime keys, and a loopback catalogue. No credential value,
tenant id, or raw meter response was printed or stored.

| Claim | Date | Command or call and observed result | Class |
|---|---|---|---|
| Stock host lists live membership, including an unreviewed id | 2026-12-08 | Loopback catalogue with six reviewed ids plus a synthetic novel id; `omp models -e <probe> mistral-vibe --json` listed 7 ids; novel row had `pricingStatus: "unknown"` and `maxTokens: 32000`; paid row `"fixed"`; the zero-rate reviewed row also read `"unknown"` because stock drops per-row pricing | Measured — synthetic catalogue, stock host |
| Malformed catalogue falls back to last-good | 2026-12-08 | `{models:[null]}` after a good roster: `models refresh` returned the previous 7 rows | Measured — synthetic catalogue |
| Successful empty is authoritative; later failure keeps empty last-good | 2026-12-08 | `{models:[]}`: 0 rows; then HTTP 500: 0 rows, not reviewed rows | Measured — synthetic catalogue |
| A smaller successful roster retires omitted ids | 2026-12-08 | Single reviewed id with `max_context_length: 12345`: exactly that row, context 12345 | Measured — synthetic catalogue |
| Extension fallback is identity-scoped; stock host cache is a known limit | 2026-12-08 | Upstream stopped: key A listed its 7-row roster from the extension cache; key B with a forced refresh listed the 6 reviewed fallback rows and never the novel id. A bare `models` for B inside the host model-cache TTL can still serve A's roster because stock caches dynamic rows by provider id | Measured — synthetic keys; limitation reproduced |
| Live paid turn on the final plugin keeps the seat | 2026-12-08 | Real `omp-dev` credential, `mistral-vibe/zai-glm-5-3-flash`, one short RPC turn; observer reported `assistantStop: stop`, text `live-ok`, USD 150 seat window stable and increased, USD 15 API meter already ≥100% and unchanged; no raw meter or credential emitted | Measured — live account, one paid turn |

Harness details: `.git/omp-native-audit/joined/run-stock.ts` and
`.git/omp-native-audit/live2/` (untracked). `-e` is a `models` subcommand flag,
and the catalogue field is `label`. The earlier patched-host experiment was
removed from the repository at owner request; only these stock-host results are
acceptance evidence.

The reviewed rows remain the price and output policy. Their presence in the
extension and proxy tables does not establish membership, and the host patch's
source presence does not establish built behavior.

## Dynamic catalogue joined acceptance 2026-12-08

The coordinator independently reran every offline suite after the final
production edits, then built and drove the patched host. No credential value,
tenant identifier, or meter response was printed or stored by the harness.

| Claim | Date | Command or call and observed result | Class |
|---|---|---|---|
| Final offline suites pass | 2026-12-08 | `bun test`: 288 pass, 0 fail, 705 assertions, 10 files, 26.12 seconds. `npm run test:proxy`: 162 pass, 0 fail, 0 skipped, 8.36 seconds | Verified in code |
| The retained patch applies to the pinned release | 2026-12-08 | `host-patches/omp-19.4.8-dynamic-catalogue.patch` applied with `git apply --check` then `git apply` in a disposable worktree at `72d16a4…`; 10 files changed; 0 CR bytes | Verified in code |
| The patched host builds and identifies as the pinned release | 2026-12-08 | `bun run --cwd=packages/coding-agent build` produced a 318 MiB `dist/omp.exe`; `dist/omp.exe --version` printed `omp/19.4.8` | Verified in code — runtimeReproduced |
| Successful live membership is authoritative with per-row price and unknown limits | 2026-12-08 | Isolated temporary HOME/profile, loopback `/model-catalog` with the six reviewed ids plus a synthetic novel id with no context window; `models -e <probe> mistral-vibe --json` listed 7 ids; free row `pricingStatus: "free"`, paid row `"fixed"`, novel row `"unknown"` with `maxTokens: null` and `contextWindow: null` | Measured — synthetic catalogue, no vendor call |
| A malformed catalogue is a failure, not a retired roster | 2026-12-08 | Loopback `{models:[null]}` after a good roster: `models refresh` returned the previous 7-row roster instead of an empty list | Measured — synthetic catalogue |
| A successful empty roster is authoritative and failure keeps that empty last-good | 2026-12-08 | Loopback `{models:[]}`: `models refresh` returned 0 rows. A later HTTP 500 returned 0 rows, not the reviewed rows | Measured — synthetic catalogue |
| A smaller successful roster retires omitted ids | 2026-12-08 | Loopback single reviewed id with `max_context_length: 12345`: list contained exactly that id with context 12345 | Measured — synthetic catalogue |
| Discovery cache is isolated by credential across restart/offline | 2026-12-08 | With the upstream stopped after caching: key A listed its 7-id roster from cache; key B listed the 6 reviewed fallback ids and never the novel id | Measured — synthetic keys |
| Stock `19.4.8` remains fail-closed | 2026-12-08 | Same loopback catalogue on the Scoop `omp`: 6 reviewed ids, novel id absent; statuses `fixed` ×5 and `unknown` for the zero-rate row | Measured — stock host |
| Host patch tests pass on the pinned checkout | 2026-12-08 | Host worker report: `bun test packages/catalog/test/model-manager-discovery-identity.test.ts packages/coding-agent/test/custom-models-extension-fields.test.ts packages/coding-agent/test/model-registry-runtime-provider.test.ts` → 52 pass; the same plus `model-registry.test.ts` → 186 pass, 0 fail; `check:types` reports only the pre-existing untouched `session-move-notice.ts:27` error | Worker-reported; targeted files only |
| A post-change `omp-dev` turn kept the seat and left the API meter flat | 2026-12-08 | Implementation worker report: one short RPC turn against the checkout after the catalogue change observed `seat_increased: true` and `api_unchanged: true`; no raw meter or credential was emitted; the comparison was an in-memory scratch harness, not the default profile | Worker-reported; not coordinator-observed |

Harness details: `.git/omp-native-audit/joined/` drove the built executable with
a disposable HOME, synthetic runtime keys, and loopback only. The probe registers
the real checkout provider shape, drops `oauth`, and sets the synthetic key; the
host capability record was observed by the extension. `models -e <file>` was
required: `-e` is a subcommand flag, not a top-level one. The catalogue payload
field is `label`, not `name`. The temporary tree was removed afterwards.

The patch is retained at
[`host-patches/omp-19.4.8-dynamic-catalogue.patch`](../host-patches/omp-19.4.8-dynamic-catalogue.patch)
with reproduction steps in [omp.md](omp.md#reproducing-the-patched-host). It is
not installed, published, or part of any OMP release. The Scoop binary remains
the stock build, where unknown-pricing ids are withheld.

## Verification snapshot

Recorded on 2026-12-05 with OMP 19.4.4 and Node 20 or newer for the proxy.

| Check | Result |
|---|---|
| `bun test` from the repository root | 178 tests pass, 0 fail: 63 provider unit tests and 115 proxy tests across 7 files |
| `node --test proxy/test/` from `proxy/` | 115 tests pass, 0 fail |
| Plugin doctor | In the tested profile, `5 ok, 0 warnings, 0 errors`, including the `plugin:omp-mistral-vibe` row; the total includes every installed plugin, so compare the error count, not the total |
| Provider sign-in | browser, manual key, and device-grant flows implemented and unit-tested; the device grant and a live Vibe API key were exercised against the API; the browser start request and its target prompt were exercised against the real console and cancelled before approval; the exchange is tested against a mock console |
| Seat control | 2026-12-04, as recorded above |

`/mistral-vibe doctor` needs a live credential and network access, so it is a
session check, not part of the offline suite. `omp plugin doctor` is offline;
its total includes every installed plugin. Both test commands run offline; the
proxy's end-to-end cases start a local mock upstream.

On 2026-12-08 the host checks in [OMP 19.4.8 recheck](#omp-1948-recheck) ran
against OMP `19.4.8` with scratch extensions and a local stub. They need no
credential and made no seat turn.

## Open questions

| Question | Why it matters | What would settle it |
|---|---|---|
| Will the host pass request or session context to a header function? | would let affinity follow the session instead of the process | a host API change plus a mock-provider test |
| Does the client shape keep reaching the seat after further vendor changes? | it is the reason the provider exists | repeat the dated control monthly and after any vendor notice |
| What levels does DeepSeek document? | the offered ladder is an inference | a vendor page, or a per-level rejection test |
| Can a built host carry per-row unknown pricing, null limits, and a scoped discovery cache? | Answered for the built pinned host; no published OMP release carries the patch, so stock hosts still withhold such ids | already measured in [Dynamic catalogue joined acceptance](#dynamic-catalogue-joined-acceptance-2026-12-08); re-measure only on a new host build |
| Can an installed Scoop `19.4.8` be made to show unknown-priced live ids? | It drops per-row pricing and nullable limits; the extension deliberately withholds those ids there | install a host carrying the patch, or keep the fail-closed behavior |
| Does the live API answer `400` for `minimal` and `xhigh` on Large 4? | the vendor page says they are not accepted, but no status code is recorded | one call per rejected value |
| What is the effective stream watchdog when the host setting is `-1`? | a guide cannot name a fixed default without it | a stalled-stream test with timing |
| Can the capture proxy's streamed response trigger a spurious decode error in the host? | seen once behind the proxy, not in production | a repeat with response encoding recorded |
| What is the wire default for the five ids that publish no default? | `off` and an omitted field have unknown effects there | vendor documentation or a controlled comparison |

An open question is not a premise. Do not build a document or a test on one
without first turning it into a dated measurement.

## Provenance and prior art

The technique is not original to this repository. Public projects —
`dumbzombies/vibe2api`, `Classic298/mistral-gateway`, `Beiyu114514/mistral2api`,
`teppyboy/miserable-proxy` and `int3rrobang/smol-omp-vibe-acp` — converged on the
same broad approach: reuse a Vibe credential, reproduce the client identity, and
serve an OpenAI-compatible surface. This repository's contribution is the
integration with the host's extension surface, the tenant-before-refresh
ordering, and the dated control recorded above, not the idea of proxying a seat.

The vendor-policy risk is documented, not resolved: the notice of 24 November
2026 says third-party harness usage counts toward the API allowance from
1 December 2026, and the 2026-12-04 control still measured seat attribution on one
account. Both statements are recorded here; neither cancels the other.

## Keeping this current

- A new measurement gets a date, a method, and a class before it is cited.
- A vendor page that changes updates the row's date; it does not silently keep
  the old one.
- A resolved question moves into the dated record with the test that settled it.
- A contradicted claim is corrected here first, then in the documents that cite
  it. Prose never hardens a claim that this page marks Open.
- Credential values, account ids, tenant ids and local paths are never part of a
  record.
