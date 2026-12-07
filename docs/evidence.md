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

The 19.4.6–19.4.8 leads were tested on 2026-12-08 in disposable profiles
against OMP `19.4.8`, with older binaries for negative controls. No seat turn
was made; every probe used a scratch extension and a local HTTP stub. The
scratch files are not part of this repository, and the stub answered with
synthetic rows and SSE frames.

| Claim | Date | Method | Class |
|---|---|---|---|
| `fetchDynamicModels` fires for an extension-registered provider | 2026-12-08 | scratch provider loaded with `-e`; hook wrote a marker, `omp models` listed its dynamic row beside the static row; also on `19.4.4` | Measured |
| The hook receives the resolved key, and `undefined` when an OAuth provider has no credential | 2026-12-08 | sentinel `apiKey` logged a 20-character value; OAuth-only registration with no credential logged a 0-length value and listed no rows | Measured |
| A successful dynamic roster is cached and reused | 2026-12-08 | a second `omp models` run with the endpoint port dead listed the earlier rows and did not call the hook | Measured |
| A failed dynamic fetch leaves the static rows and does not fail the command | 2026-12-08 | fresh provider id and a dead port: the hook logged `ECONNREFUSED`; `omp models` still printed the static row | Measured |
| `finish_reason: "model_length"` ends a turn as a length stop on `19.4.8` | 2026-12-08 | local SSE stub, `omp -p --mode json`, `openai-completions`: `stopReason: "length"`; the same stub on `19.4.5` gave `stopReason: "error"` and `Provider finish_reason: model_length` | Measured |
| The built-in `mistral` login row and this provider's `mistral-vibe` row are two entries with distinct ids | 2026-12-08 | RPC `get_login_providers` in a profile without the extension and with it; built-in auth KDL names provider `mistral`, the extension registers `mistral-vibe` | Measured and Verified in code |
| One invalid `models.yml` model entry is skipped without discarding the provider's valid model, URL, key, or headers | 2026-12-08 | profile with a `contextWindow: 0` row and a valid row; `omp models` named the skipped entry, and a turn on the valid row reached the stub with the provider header | Measured |
| The status row survives a model switch and repaints on demand | 2026-12-08 | RPC `set_model` twice around `/mistral-vibe status`; every `setStatus` for `mistral-vibe` carried text, never a clear | Measured |
| The auth-broker CAS fix is broker-only and this machine has no broker | 2026-12-08 | `omp auth-broker status` reports none configured; the installed binary has `disable-if-matches`; the local SQLite refresh still compares and sets | Verified in code |
| The keyring write-lock fix is present and the Windows vault does not prompt | 2026-12-08 | `rekey` stores the vault key before opening the write transaction (#21953); Windows Credential Manager is not an interactive keyring; no session start stalled in any run | Verified in code |
| Mistral Large 4 accepts `low`, `medium`, and `high` only | 2026-12-08 | vendor reasoning page states `none`, `minimal`, `xhigh`, and `max` are not aliases for this id | Documented |

The dynamic-fetch result is a host capability, not a catalogue change: this
provider still registers a static table and no `fetchDynamicModels` hook. The
hook is viable if the static table is ever replaced, but a dynamic row carries
no price or reasoning ladder, so adoption would need a merge with the static
rows and a mapping test of its own.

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
| Do dynamic model rows carry price, ladder, and output cap? | a live roster alone would render paid models as free | a live `GET /models` mapped into the catalogue |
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
