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
| Unknown `pricingStatus` is not forwarded by stock `19.4.8`; a zero-rate extension card renders as unknown pricing | 2026-12-08 | cached host extension-model type, projection allowlist, and cost readout; the plugin includes an unreviewed id with zero rates instead of withholding it | Verified in code — sourceVerified, stock host |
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

## Catalogue source read 2026-12-08

This documentation pass read the working tree. It ran no credential, network, or
inference request. A source read is not a runtime result; later sections record the
coordinator's stock-host and live acceptance.

| Claim | Date | Method | Class |
|---|---|---|---|
| The extension registers `models: []` with `fetchDynamicModels` | 2026-12-08 | `extensions/lib/provider.ts` and `extensions/index.ts` read: empty static list; hook passing the resolved key and `context.signal` when present; `dynamicModelsCacheScope` as a pure identity hint that stock `19.4.8` ignores; no capability gate | Verified in code — sourceVerified, no runtime test |
| Live membership is authoritative, with empty-versus-failure and `401` handling | 2026-12-08 | `extensions/lib/catalog.ts`: parser returns `null` for a non-catalogue and `[]` for a successful empty body; one malformed entry is skipped, matching Vibe's ADR 0014 parser, and an ineligible one is dropped; `401`/`403` yields an empty roster; failures read the identity-scoped roster then the reviewed fallback; status is generation-guarded; a stored roster expires after 30 days and an invalid stored row is skipped | Verified in code and unit tests |
| An unreviewed live id is included with zero rates and a finite policy | 2026-12-08 | `unpricedModelConfig()`: zero `cost`, vendor context when present, 16 384 `maxTokens`, `pricingStatus: "unknown"`, vendor ladder; no withholding path remains | Verified in code — sourceVerified |
| Stock `19.4.8` renders a zero-rate extension card as unknown pricing | 2026-12-08 | Host source read: the extension projection does not carry a per-row price state, and the cost readout treats a zero-rate extension card as unknown rather than free | Verified in code — sourceVerified, stock host |
| Status reports active membership, not the enrichment length | 2026-12-08 | `extensions/index.ts` `membershipText()`: host model list count plus the catalogue outcome and discovery detail | Verified in code — sourceVerified |
| Extension roster cache is identity-scoped, and session start refreshes | 2026-12-08 | `extensions/lib/plan.ts` `scopedCacheFile()` and `catalog.ts` path read; `session_start` calls the online runtime refresh; the host's own model cache is provider-keyed for roughly two hours | Verified in code — sourceVerified, host-cache window from host source |
| The proxy discovers membership independently and scopes its cache | 2026-12-08 | `proxy/roster.mjs`, `proxy/server.mjs`: fetch at startup and before lookups, 15-minute reuse, cache filename digest of upstream/credential/tenant, identity adoption invalidating a previous roster before the TTL check, per-identity single-flight, malformed-row skip, invalid-stored-row skip, 2 MB bounded body, reviewed fallback, live lookup for list/detail/request acceptance | Verified in code and proxy tests |
| The proxy keeps an unreviewed id with null context | 2026-12-08 | `proxy/roster.mjs` `unpricedModel()`: `contextWindow: entry.contextWindow ?? null`, `pricingStatus: "unknown"`, no `maxOutput` | Verified in code — sourceVerified |
| Relative documentation file targets and heading anchors exist after the catalogue edits | 2026-12-08 | Python standard-library check over README, HANDOFF, SECURITY, proxy README, and `docs/*.md`: 18 files, 276 relative links, 0 missing targets; 29 fragment references, 0 broken anchors | Verified in code |
| Offline suites pass on the plugin-only tree | 2026-12-08 | Coordinator rerun after the host-patch removal: `bun test` 290 pass, 0 fail, 709 assertions, 10 files, 25.8 seconds; `npm run test:proxy` 162 pass, 0 fail, 0 skipped, 8.3 seconds | Verified in code |

## Stock-host catalogue acceptance 2026-12-08

The coordinator drove the stock Scoop `omp` (`19.4.8`) with a disposable
`HOME`, synthetic runtime keys, and a loopback catalogue. No credential value,
tenant id, or raw meter response was printed or stored.

| Claim | Date | Command or call and observed result | Class |
|---|---|---|---|
| Stock host lists live membership, including an unreviewed id | 2026-12-08 | Loopback catalogue with six reviewed ids plus a synthetic novel id; `omp models -e <probe> mistral-vibe --json` listed 7 ids; novel row had `pricingStatus: "unknown"` and `maxTokens: 16384`; paid row `"fixed"`; the zero-rate reviewed row also read `"unknown"` because stock drops per-row pricing | Measured — synthetic catalogue, stock host |
| A malformed row is skipped, matching Vibe's parser | 2026-12-08 | Rerun of `.git/omp-native-audit/joined/run-stock.ts` on stock `19.4.8`: `{models:[null]}` produced a successful empty roster (0 rows), not a fallback | Measured — synthetic catalogue, stock host |
| Successful empty is authoritative; later failure keeps empty last-good | 2026-12-08 | `{models:[]}`: 0 rows; then HTTP 500: 0 rows, not reviewed rows | Measured — synthetic catalogue |
| A smaller successful roster retires omitted ids | 2026-12-08 | Single reviewed id with `max_context_length: 12345`: exactly that row, context 12345 | Measured — synthetic catalogue |
| Extension fallback is identity-scoped; stock host cache is a known limit | 2026-12-08 | Upstream stopped: key A listed its 7-row roster from the extension cache; key B with a forced refresh listed the 6 reviewed fallback rows and never the novel id. A bare `models` for B inside the host model-cache TTL can still serve A's roster because stock caches dynamic rows by provider id | Measured — synthetic keys; limitation reproduced |
| Live paid turn on the final plugin keeps the seat | 2026-12-08 | Real `omp-dev` credential, `mistral-vibe/zai-glm-5-3-flash`, one short RPC turn; observer reported `assistantStop: stop`, text `live-ok`, USD 150 seat window stable and increased, USD 15 API meter already ≥100% and unchanged; no raw meter or credential emitted | Measured — live account, one paid turn |
| `max_tokens` is optional and context-bound, with no published per-model ceiling | 2026-12-08 | Mistral's client model reference: `max_tokens` is `OptionalNullable[int]`, and "the token count of your prompt plus max_tokens cannot exceed the model's context length" (`https://github.com/mistralai/client-python/blob/main/docs/models/chatcompletionrequest.md`) | Documented |
| OMP maps the model's `maxTokens` to `max_tokens`, and the plugin strips its own policy values | 2026-12-08 | OMP `models.yml` docs list `maxTokens` per model; the plugin's native wrapper deletes 32 000/16 384 from the outgoing body, keeping only a published cap or caller value. Capture proxy: `mistral-large-4-0` sent no `max_tokens`; `zai-glm-5-3-flash` sent `128000`; both live turns returned `wire-ok` (`https://raw.githubusercontent.com/can1357/oh-my-pi/main/docs/models.md`) | Documented and Measured — live account |
| An unreviewed id uses a 16384 local budget and sends no cap | 2026-12-08 | Stock-host catalogue control projected `maxTokens: 16384` for the synthetic novel id; the wire rules above omit it, so no unverified ceiling reaches the API | Measured — synthetic catalogue |

| Vibe's shipped parser and cache define the native catalogue contract | 2026-12-08 | Installed `mistral_vibe-3.2.1` source: `vibe/core/model_catalog/models.py` skips one malformed entry and returns `None` only for a non-catalogue top level; `cache.py` keeps a 30-day TTL; `_constants.py` uses `/model-catalog?surface=vibe-code` with a 5 s fetch timeout | Documented — installed vendor source |
| The shipped parser hides only unusable rows | 2026-12-08 | Installed `vibe/core/config/layers/model_catalog.py`: drops no-function-calling rows, unknown `requires`, and non-`mistral` providers; a known `higher_plan` row is kept for upsell. The plugin drops all `requires` rows because OMP has no upsell path | Documented — installed vendor source |
| The plugin's reasoning ladder maps to the wire values Vibe uses | 2026-12-08 | Seven live capture-proxy turns on `omp-dev`, `mistral-large-4-0`: `low`→`low`, `medium`→`medium`, `high`→`high`, `off`→`low`, `minimal`→`low`, `xhigh`→`high`, `max`→`high`; every turn stopped cleanly and no request carried `max_tokens` | Measured — live account |
| DeepSeek rejects `medium` and accepts `none`, `low`, `high`, `xhigh`, `max` | 2026-12-08 | Live `vibe -p ... --model deepseek-v4-1-flash-1017 --thinking medium` returned HTTP 400: `reasoning_effort 'medium' is not supported for this model; supported values: ['none', 'low', 'high', 'xhigh', 'max']`. No prompt or response body stored | Measured — live account |
| The plugin's `medium` clamp sends an accepted DeepSeek level | 2026-12-08 | `omp --profile omp-dev -p "Reply with exactly: OK" --model mistral-vibe/deepseek-v4-1-flash-1017 --thinking medium --max-cost 0.01` exited 0 and printed `OK`; the wire path would have returned 400 if `medium` had been sent | Measured — live account, one short paid turn |
| DeepSeek accepts the `xhigh` level end to end | 2026-12-08 | Same command with `--thinking xhigh` exited 0 and printed `OK`; the refreshed live roster lists `xhigh` for the id | Measured — live account, one short paid turn |
| Vibe's own fit rounds an unsupported level down | 2026-12-08 | Installed `mistralai_vibe_local_harness` `vibe/completion_profile/reasoning.py`: `fit_reasoning` with DeepSeek support maps `medium`→`low` and `xhigh`→`xhigh`; the module comment says a missing standard level "rounds down to the nearest one it has" | Documented — installed vendor source |
| A seat meter requires a positive initial budget | 2026-12-08 | Installed `vibe/app_server/_account.py`: `_budget_view` returns `None` when `initial_budget <= 0`. The plugin now returns no quota in that case instead of a zero-budget meter | Documented — installed vendor source; unit-tested |
Harness details: `.git/omp-native-audit/joined/run-stock.ts` and
`.git/omp-native-audit/live2/` (untracked). `-e` is a `models` subcommand flag,
and the catalogue field is `label`. The earlier patched-host experiment was
removed from the repository at owner request; only these stock-host results are
acceptance evidence.

The reviewed rows remain the price and output policy. Their presence in the
extension and proxy tables does not establish membership, and a zero-rate row
does not establish that a model is free.

## v0.2.x request-quality investigation 2026-12-08

This investigation distinguishes intentional uncapping, lost caller limits,
and model quality. It does not establish that a client release changed model
weights or that every model degraded.

### Native transport and output-cap findings

Source inspection used OMP `19.4.8`, and runtime controls used the installed
`19.4.8` executable rather than Bun's separately resolved package version.
Built-in Mistral and this provider use `streamOpenAICompletions`; the plugin
hook is keyed to `mistral-vibe`, not other providers. Native dispatch still owns
credential resolution, option mapping, retries, fallback, and SSE parsing.
The relevant pinned sources are
[`stream.ts`](https://github.com/can1357/oh-my-pi/blob/v19.4.8/packages/ai/src/stream.ts),
[`openai-completions.ts`](https://github.com/can1357/oh-my-pi/blob/v19.4.8/packages/ai/src/providers/openai-completions.ts),
and [`openai-shared.ts`](https://github.com/can1357/oh-my-pi/blob/v19.4.8/packages/ai/src/providers/openai-shared.ts).

Removing 32 000/16 384 defaults was intentional: those are planning budgets,
not published vendor ceilings. The earlier number-only deletion nevertheless
lost explicit caller limits with those values. Preserving the field alone was
also insufficient: native serialization first clipped larger explicit requests
against the synthetic model budget.

The corrected wrapper clears only that synthetic ceiling in its request-local
model clone and uses native `omitMaxOutputTokens` before caller payload hooks.
Published caps, non-default model overrides, an existing omission setting,
and caller hook replacements remain native-controlled. The registry model
does not change. This supersedes the number-deletion explanation above.

| Request on OMP 19.4.8 | Reviewed DeepSeek | Large/free GLM or synthetic unreviewed id |
|---|---|---|
| No explicit output limit | `128000` | Field omitted |
| Explicit `16384` or `32000` | Requested value retained | Requested value retained |
| Explicit `64000` | `64000` | `64000`, not the planning budget |
| Explicit `128000` | `128000` | `64000`, the host's generic provider ceiling |
| Caller payload hook inserts `16384` or `32000` | Hook value retained | Hook value retained |
| Model override `64000`, implicit request | `64000` | `64000` |
| Existing native omission, explicit request | Field omitted | Field omitted |

The host's 64 000 generic ceiling is not a claim about the vendor's limit.
Mistral documents `max_tokens` as optional/nullable and constrains prompt plus
requested output to the context window
([SDK request contract](https://github.com/mistralai/client-python/blob/main/docs/models/chatcompletionrequest.md)).
Stock runtime metadata cannot distinguish a model override numerically equal
to a planning default; an explicit request limit remains authoritative.

### Release timing and affected-session metadata

Only structural session metadata and token totals were inspected for these
aggregates; private prompts, account identifiers, and credentials are excluded.

- The affected session switched between Codex and DeepSeek around 03:56 UTC,
  before the release commits for `0.2.0` at 05:02:12 UTC and `0.2.1` at
  05:08:40 UTC.
- Before the `0.2.0` commit: 594 assistant records, including 367 DeepSeek
  records; reported input plus cache totals reached 695 237 tokens.
- After that commit: 358 assistant records, including 313 DeepSeek records;
  input plus cache totals reached 408 226 tokens.
- No record in those two groups had a `length` stop. Thinking blocks remained
  present in 457/594 and 337/358 records respectively. This rules out neither
  individual bad answers nor server-side quality changes.
- Compaction at 04:46:47 UTC reported `tokensBefore: 695641`. A second
  compaction at 05:51:26 UTC reported `352587`.

**Inference, not a proved cause:** the model transition and very large reused
history are confounders for a release-quality comparison. The observed session
does not support blaming output truncation or blanket thinking removal.
The later unsupported-effort floor change is not in published `0.2.1`; this
patch makes no further effort-policy change.

### Controlled checks

Historical extension sources from `v0.1.2` and `v0.2.1` were compared with the
working tree. The old session hook was emulated through its original shaper;
these controls are not complete historical session replays.

| Check | Observed result |
|---|---|
| `bun test tests/native-regression.test.ts tests/unit.test.ts tests/auth-regression.test.ts` after the final production edit | 129 pass, 0 fail; 737 assertions |
| Real-host offline differential | 280 cases: five variants, four models, fourteen scenarios; all normal stops. Variants include custom native transport without the wrapper and the built-in Mistral provider namespace |
| Current-tree output-cap assertions | All table cases above passed, including the unreviewed id, explicit high limits, existing omission, model overrides, and caller hooks |
| Context/tool replay | Synthetic system/history markers, tool-result marker, typed thinking history, and tool schema survived; old/new plugin message and schema hashes matched on comparable fixtures |
| Live instruction-following comparison | Six model/version combinations passed the exact corrected release-group JSON task: DeepSeek and free GLM across old, published, and current code. The two current-tree calls ran after the final production edit |
| Live request invariants | High effort, explicit `2048`, and required seat metadata survived; all live calls stopped normally |
| Rotated access token, same host credential row | Cached usage remained visible using stable row identity plus profile/endpoint/tenant scope; another row or endpoint could not reuse it |
| Real TUI surface | OMP `19.4.8` in ConPTY rendered `Mistral Vibe: 25.00% ($25.00/$100.00)` from a synthetic stale-token report. No live credential rotation or inference was used for this UI check |

The usage adapter cache version advanced because stable scope metadata is new.
Reports lacking that metadata require the existing exact token-derived match.
Credential selection now includes session and selected-model context.

The live samples use short clean contexts and a correction task, not a
long-running coding benchmark. They did not reproduce the reported quality
regression and cannot prove its absence. Native quota handling can block or
rotate requests; source inspection found no quota-percentage-to-reasoning
reduction. Configured model fallback remains a separate, observable mechanism.
Proprietary server routing, weights, and unreported throttling cannot be
verified from the client implementation.

All runtime probes used `omp-dev` or disposable profiles. No host patch,
default-profile edit, credential export, release, or package publication was
performed. Temporary probe scripts were removed after verification; sanitized
scalar reports remain under `.git/omp-native-audit/quality-reports/` (untracked).

## OMP 19.4.9 compatibility recheck 2026-12-08

The installed `omp/19.4.9` executable was tested directly. This recheck does not
reuse the earlier `19.4.8` runtime results as proof for the new binary.

### Reproduced compatibility defect

OMP `19.4.9` adds caller-declared `stallSignal` handling in its shared stream
forwarder. The plugin previously imported the lower-level Chat Completions
adapter, bypassing that forwarder. On identical loopback requests, an already
aborted stall signal and a signal aborted after response headers both returned
`stop` through the plugin but a retryable stall error through native OMP.
Ordinary caller cancellation returned `aborted` in both controls.

The plugin now imports the guarded `streamOpenAICompletions` from the public
`@oh-my-pi/pi-ai/providers/register-builtins` subpath. No custom timeout,
cancellation, retry loop, API-wide override, or host patch was added.
Request-local uncapping and billing shaping remain unchanged.
See the pinned
[`register-builtins.ts`](https://github.com/can1357/oh-my-pi/blob/v19.4.9/packages/ai/src/providers/register-builtins.ts)
and [`stream.ts`](https://github.com/can1357/oh-my-pi/blob/v19.4.9/packages/ai/src/stream.ts).

### Verification after the production edit

| Check | Result |
|---|---|
| `bun test tests/native-regression.test.ts tests/unit.test.ts tests/auth-regression.test.ts` | 129 pass, 0 fail; 737 assertions |
| Actual-host offline matrix | 240 cases: plugin, guarded-native custom-provider control, and built-in Mistral namespace; four models and twenty scenarios per variant |
| Limits and caller overrides | Default omission, explicit 16 384/32 000/64 000/128 000, hook-inserted limits, configured model budget, and existing omission all passed |
| Request/history behavior | High/off/medium/max, system/history markers, tool-result markers, same-model thinking, and foreign-model history controls passed |
| New stall semantics | Both pre-aborted and mid-request stall signals now return native stall errors, not successful completions; caller cancellation remains `aborted` |
| Retry and quota errors | Synthetic HTTP 524 retried once and completed; retry observer received 524. Synthetic 402 returned an error, not a successful completion |
| Stock catalogue acceptance | Existing `joined/run-stock.ts` passed A–E: unreviewed membership, malformed-row handling, authoritative empty roster, retirement/live context, offline reuse, and second-key refresh isolation |
| Live correction tasks | DeepSeek and free GLM each passed a direct correction and a real tool-call/result round trip. Four tasks, six inference requests; all final answers matched the required JSON grouping |
| Live billing control | Same credential and billing window; Vibe seat usage increased and API usage stayed unchanged. Only booleans were retained, not credentials or raw meters |
| Real TUI | OMP `19.4.9` in ConPTY rendered the synthetic rotated-token footer at `25.00%`; no real credential rotation was forced |

The runtime controls used `omp-dev` or disposable profiles. Host binaries and
old changelog entries were not edited. No release or publication was performed.
These counts predate the hardening round below.

### What this says about model quality

The guarded-stream defect affects new host stall/retry coordination. It is not
evidence that published plugin `0.2.x` reduced model intelligence, nor does it
explain the earlier `19.4.8` observations by itself.

Upstream also changed shared behavior in `19.4.9`: the
[`pragmatic` personality](https://github.com/can1357/oh-my-pi/blob/v19.4.9/packages/coding-agent/src/prompts/system/personalities/pragmatic.md)
was rewritten, and Responses V2 compaction now builds from the normal-turn body
to preserve instructions, tools, wire shape, and effort-control history
([compaction source](https://github.com/can1357/oh-my-pi/blob/v19.4.9/packages/agent/src/compaction/compaction-v2-streaming.ts)).
These are observed client changes shared beyond this provider, not proved
causes of any particular bad answer in the affected session.

The short direct and tool-use correction tasks did not reproduce the quality
complaint. Long-session failure rates and proprietary server weights/routing
remain unverified; no claim of a general model-quality cure is made.
Thinking policy was not changed during this recheck.

Temporary probes were removed after verification. Sanitized reports are kept
under `.git/omp-native-audit/quality-19.4.9-reports/` (untracked).


## Native hardening round 2026-12-08

A second pass reproduced four more defects by controls before editing. Each fix
keeps the host's public mechanisms; no host patch, capability flag, or invented
wire field was added.

| Reproduced defect | Before | Fix and proof |
|---|---|---|
| A `before_provider_request` replacement payload could erase the plan billing block, silently moving the turn to the API allowance | Actual `19.4.9` host control sent `/chat/completions` with no `metadata` at all | The wrapper snapshots the plan metadata before caller hooks and re-stamps `client_name`/`call_source`; replacement fields still win otherwise. Joined control now sends the full block |
| A published 128 000 output cap was sent as the host's generic 64 000 cap | `zai-glm-5-3` implicit `64 000` on the production endpoint | Request-local compat opts into `clampOutputToModelMax` for non-planning rows; implicit and explicit 128 000 now stay 128 000. The loopback endpoint already resolves as local and cannot reproduce this control |
| A rejected credential's stored roster could be resurrected by a later failure | `401` then `500` served the revoked credential's `stale-model` | `401`/`403` retires the scoped roster. Per-scope attempt ordering also stops a slower older success from overwriting a newer roster, while a newer success still outranks a stale rejection |
| A stored roster stamped in the future never aged out after a clock rollback | Future `at` bypassed the 30-day TTL without limit | Future stamps are rejected on read; regression covers it |

Usage selection had a matching set of races: a report that landed after an
account switch could paint the old meter; a merged sibling row hid the pinned
row's meter; an untagged report could not be cleared by a resolver-only id; and
doctor/discovery resolved the provider default instead of the session-selected
row. The footer now revalidates the durable row id (or exact bearer when no id
exists) after every read, accepts every contributing `credentialIds` entry with
matching scope, and prefers host `orgId`/`projectId` over the extension shadow
tenant. A secondary subscription-read failure keeps the cached plan name. The
native UsageProvider still enforces a monthly seat limit only on explicit
`payg === false`; the API guard stays informational.

The standalone proxy mirrored the plugin's old `401` cache behavior. Its roster
now retires the scoped cache on rejection, with a regression that a later `500`
serves reviewed rows instead of the revoked live roster.

### Verification after the hardening edits

| Check | Result |
|---|---|
| `bun test` from the repository root | 307 pass, 0 fail; 810 assertions across 11 files |
| `npm run test:proxy` | 162 pass, 0 fail |
| Joined request-shape control on installed OMP `19.4.9` | Three cases pass: omitted planning cap, published 128 000 cap, caller replacement without metadata re-stamped; metadata/turn fields and reasoning clamp inspected on the wire |
| Stock catalogue acceptance | `joined/run-stock.ts` A–E still pass: membership, malformed rows, authoritative empty roster, retirement/live context, offline reuse, second-key isolation |
| Real TUI on `19.4.9` | ConPTY rendered `Mistral Vibe: 25.00%` from a synthetic report whose row was merged (`credentialIds` `[41,42]`) and whose access token had rotated; no live rotation was forced |
| Live request and billing after the edits | One `deepseek-v4-1-flash-1017` turn stopped normally with the requested text; the Vibe seat meter increased and the exhausted API meter stayed unchanged |

Temporary acceptance files live under
`.git/omp-native-audit/native-depth/` (untracked). They are not shipped.

### Residual platform limits

- The host discovery cache is provider-keyed, not credential-scoped, and no
  account-switch event exists. The plugin revalidates reads it starts and scopes
  its own roster cache, but a switch in the final microtask before paint is not
  observable.
- A lost single-use refresh response remains a generic OAuth limitation.
- The Chat Completions adapter calls `onPayload(params, model)` without the
  signal, so caller payload hooks cannot observe abort/stall for this API.
- Footer module state is process-global; multiple sessions in one process can
  interact.

## Long real session on published 0.2.2, 2026-12-08

The default profile ran the published `0.2.2` package on OMP `19.4.9` with
`mistral-vibe/deepseek-v4-1-flash-1017` at thinking `low`. Fourteen print-mode
turns were separate processes resuming one session id; a fifteenth turn ran in
the real TUI. Every process loaded the plugin fresh.

| Measurement | Result |
|---|---|
| Turns | 15 user turns; all returned their `DONE<n>` marker |
| Tool use | 22 tool calls across file creation, shell recovery, grep, moves, and Python unit tests |
| Work | 61 files; sums, CSV squares, journals, three collected files, five docs, four unit tests |
| Session record | 79,965 bytes, 135 JSONL records |
| Token counters | 32,409 input, 3,486 output, 497,152 cache-read |
| Independent assertions | `data.txt`/`result.txt` sum 1275; squares 338350; `journal.md` entries match; `broken.add(2,3) == 5`; 25 bulk files; 3 collected; 5 docs; 4 tests `OK` |
| Log hygiene | 25 process logs in the window, 0 `error` lines, 0 `401`/`402`/`429` matches, 265 usage fetches resolved |
| TUI resume | Warm start rendered the seat row immediately; a cold first start showed the row only after the first turn |
| Health | `omp plugin doctor`: 5 ok, 0 warnings, 0 errors; `omp-mistral-vibe@0.2.2` |

The cold-start observation is a host cache timing limit, not a request failure:
the first print-mode turn fetched usage normally. Credentials, tenant ids, and
raw meter values were not recorded.

## Vibe 3.2.1 wire parity check and fix 2026-12-08

The installed `mistral-vibe 3.2.1` wheel was read and exercised without changing
its source. Runtime assertions used the tool's own Python 3.14 interpreter.
Sanitized captures are under `.git/omp-native-audit/vibe-wire/` (untracked).

| Check | Result |
|---|---|
| Compaction formula | `threshold_bounds(262144).default = 202144`; 1M default 256000; 400000 inside range |
| Default output cap | `LocalRuntimeAdapterConfig().output_token_cap(route max_output=128000) = None`; only an explicit config cap is returned |
| Metadata shape | `client_name`, `call_source=vibe_code`, `host_kind=local`, session, parent, call type, message id, plan |
| Call types | agent first `main_call`, later/compaction `secondary_call`, classifier `smart_approve` |
| Catalogue parser | one malformed row skipped; non-list `models` rejected; valid empty allowed |
| Billing view | `initial_budget <= 0` hidden; PAYG falls back to subscription |
| Tenant discovery | fake pages requested offsets 0 and 100; missing pinned workspace raised, no fallback |
| OIDC defaults | issuer/client id/audience/scope/redirect match the source constants |
| Aliases | cache exposes `mistral-large-4`, `mistral-medium`, `glm-5-3`, and others |
| Mock capture | Vibe headless: UA `mistral-client-python/Mistral-Vibe/3.2.1`, `x-affinity == metadata.session_id`, no tenant headers with an API key, no `max_tokens`, no `prompt_cache_key`, no `stream_options`, `parallel_tool_calls` with tools, `client_name=vibe_programmatic` |
| Live capture | one real turn through the capture proxy to `api.mistral.ai`: 200, exit 0, `live-wire-ok`; same body/header facts; model fell back to `mistral-large-4-0` because local availability listed only it |
| Plugin after edit | `omp-dev` against the mock sent no implicit `max_tokens`, no `prompt_cache_key`, no `stream_options`; `x-affinity` equalled the host session id; `parallel_tool_calls` remained only with tools |
| Live plugin after edit | free GLM turn with `stream_options` removed returned `nostream-ok`, exit 0; the session recorded 10,551 input and 5 output tokens |
| Paid plugin after edit | DeepSeek low turn stopped normally with the requested text; the Vibe seat meter increased and the exhausted API meter stayed unchanged |

The capture proxy restored `~/.vibe/config.toml` byte-for-byte after each run and
logged Authorization as a length only. No credential, tenant value, or raw meter
appears in the logs.

These results supersede earlier rows that said published caps were sent, that
`x-affinity` was per process, or that `prompt_cache_key`/`stream_options` were
kept. The current wire removes host cache/usage hints, sends no implicit cap, and
uses the host session id for affinity.

## OMP 19.4.9 extension surface audit 2026-12-08

The upstream tag `v19.4.9` (`67e3ac1`) was cloned and compared with the extension
surface the plugin uses.

Already used: `registerProvider`, `models: []` with `fetchDynamicModels`, the
usage provider, OAuth login/refresh/getApiKey, static/provider headers, the
guarded native stream, `session_start`, `turn_end`, `session_shutdown`,
`credential_disabled`, and online `refreshRuntimeProviders`.

Now also used:

- `UsageProvider.usesRequestKey` so aggregate usage probes the inference key
  instead of every stored credential.
- `UsageProvider.retainLastGoodOnFailure` so a transient read keeps the same
  credential's last report, matching the host cache policy.
- `session_switch` resets the footer identity and repaints for the new session.

Still unavailable in `19.4.9`, not a plugin choice:

- Per-row `pricingStatus` is absent from `ProviderModelConfig`, and
  `finalizeCustomModel` does not copy it for static or dynamic rows.
- `dynamicModelsCacheScope` is absent; the host cache remains provider-keyed.
- `oauth.modifyModels` is still registered only inside the static
  `models.length > 0` branch, so a dynamic-only provider cannot use it.
- `ProviderModelConfig.contextWindow` and `maxTokens` are still numeric at the
  extension boundary; runtime rows are finalized with 128000/16384 defaults.
- `maxContextWindow`, `snapcompactShape`, `preferWebsockets`, `kind`,
  `discoverModels`, and provider `rules` do not solve membership, pricing, or
  cache identity for this provider; `discoverModels`/`rules` replace a built-in
  provider.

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
| Can stock OMP `19.4.8` label a per-row price as free versus unknown, or carry an unknown output cap? | It cannot; the plugin documents zero rates as unknown and sends a finite 16k policy for an unreviewed id instead | not a plugin question; a future host display feature would be separate |
| Does the live roster survive a credential switch without a stale listing? | Answered: the extension cache is identity-scoped and a forced refresh isolates keys, but the stock host model cache is provider-keyed for roughly two hours, so a bare `models` may serve the previous roster; `session_start` forces an online refresh | measured in [stock-host acceptance](#stock-host-catalogue-acceptance-2026-12-08); a host-side cache key would be needed to remove the listing window |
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
