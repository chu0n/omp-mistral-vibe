# Troubleshooting and diagnostics

A failing turn has one of four causes, and each leaves a different trace. The
credential layer fails with a `401` or with `No API key found for mistral-vibe`.
The billing layer fails with a `402` while the credential is fine. The transport
layer fails with `unreachable`, a deadline, or an aborted stream. The catalogue
layer fails quietly: a model that is absent, mislabelled as unknown pricing, or
missing its thinking text.

This page orders the checks for those layers, lists the failures that recur, and
describes how to capture evidence a maintainer can act on without seeing a
credential. Error messages are quoted from the code that emits them. Tested
versions and dated results are in [evidence.md](evidence.md).

Three names recur. The provider is the OMP extension in `extensions/`, linked with
`omp plugin link`. The standalone proxy is `proxy/`, a server for clients that
cannot load an extension. The capture proxy is `scripts/capture-proxy.ts`, a
maintainer instrument that records a request and is never loaded by a host.

## Triage order

Run the checks in this order. Each one eliminates a layer, so a later check is
never asked to explain a fault an earlier check would have caught.

1. `/mistral-vibe status`. Read `Endpoint` first: it names the base URL the
   provider registered, which shows whether a proxy or a capture proxy is in the
   path. Read `Billing` and `API budget` next. A resolvable credential means the
   store is readable; a missing meter means the last budget read failed, not that
   the credential is gone.
2. `/mistral-vibe doctor`. Two `GET`s and no chat call: `Billing` probes
   `/billing/budget`, `Models` probes `/models`. The pair separates a credential
   fault from a routing fault, because both probes fail together only when the
   endpoint, the network, or the bearer is wrong.
3. The error text, verbatim. Every table below keys on that text, and a
   paraphrase loses the code that selects the row.
4. When the text is `No API key found for mistral-vibe`, inspect the block rows in
   OMP's database. This is the only check that separates a temporary block from a
   dead refresh token.
5. A capture, when the failure is intermittent, shape-related, or reproducible
   only through a proxy.

A `200` from `doctor` on a failing turn points at the request shape or the stream,
not at connectivity. A `401` from `doctor` points at the credential or the tenant
headers, not at the model.

### Reading the doctor output

The command prints a wordmark, then four lines: `Endpoint <base URL>`,
`Credential present` or `Credential missing — run /login`, one line holding both
probe results, and `Session <first eight characters>`.

| Probe result | Meaning | Action |
|---|---|---|
| `HTTP 200` on both | The base URL is right and the credential is accepted | None |
| `HTTP 401` | The bearer was rejected: an expired or invalid id token, or missing tenant headers | Sign in again; check the selected credential's tenant |
| `HTTP 402` | A billing condition on the account | Read both meters before concluding anything about request shape |
| `HTTP 404` | No such path at this base URL | The base must end in `/v1`; the capture proxy has no budget route |
| `HTTP 422` | A body field was rejected | These probes send no body, so the base URL is not the Mistral API |
| `HTTP 429` | Throttled | Retry later |
| `HTTP 5xx` | Upstream failure | Retry once, then read this page |
| `HTTP 520 (Cloudflare outage)` | Cloudflare could not reach the origin | Wait for recovery; a `520` on the token endpoint can cost one sign-in |
| `unreachable` | The request threw before answering: DNS, TLS, a stopped proxy, or the deadline | Check the network, the proxy, and the base URL |
| `timeout` | The probe outlived its deadline without settling | Treat as unreachable; the deadline is 15 s plus a one-second margin |

The probes report status codes only and discard response bodies, including JSON
error details, because upstream text can contain credentials or account-adjacent
identifiers. They send no `user-agent` override, no affinity header, and no
metadata block, so neither probe is a chat request and neither can prove which
allowance a turn would bill. They also never refresh: an expired token reads as
`401` rather than being renewed first.

## Authentication and billing failures

| Symptom | Cause | Action |
|---|---|---|
| `Vibe account sign-in was rejected (HTTP 401)` | The model endpoint refused the selected OIDC bearer | If OMP does not recover, run `/login mistral-vibe` again |
| `401 Invalid API Key` on a turn while a credential exists | The bearer is invalid, or an OIDC token lacks its tenant headers | Check the selected credential and tenant; sign in again if needed |
| `401` immediately after upgrading from a build that used another provider id | OMP keys a credential by the exact provider id, so the older row is never read | One `/login` to create the `mistral-vibe` credential |
| `402 billing_api_budget_exhausted` | The vendor says the API allowance is spent | Read `metadata.call_source`: in a controlled measurement only that body field named the bucket, while model, `stream`, headers and `user-agent` did not move it ([R40](evidence.md#r40-vibe-324-live-request-capture-2026-12-16)). If `call_source` is `vibe_code` and the turn is still API-billed, the vendor's routing changed; that is policy, not a local key fault |
| `402` with `Vibe budget exhausted.`, code `2304` | The vendor says the seat allowance is spent | Wait for the seat reset; this is evidence about that response, not proof of how later turns will be routed |
| `402` after choosing an API key | The key is valid, but the request may have lost the Vibe client shape or been routed by policy | Check the shape first; a shaped request can still be API-billed |
| `402` on a turn that otherwise looks correct | The shape is missing or was stripped before the request left, or the vendor assigned the turn to the API allowance | Inspect one capture; confirm the provider, not a passthrough, serves the model. If the capture is shaped, treat it as vendor policy, not a local fault |
| `API budget` rises while `Billing` stays flat | The API allowance moved; this can be this turn, another session, or lagged accounting | Do not attribute a single reading. Use the quiet-window comparison in [Billing diagnosis](#billing-diagnosis) |
| `No API key found for mistral-vibe`, clears within five minutes | OMP blocked the provider after a refresh failed without spending the grant | Wait for the block to expire |
| `No API key found for mistral-vibe`, does not clear | OMP disabled the credential after a definitive refresh failure (the rows below) | One `/login` |
| `Vibe plan refresh rejected (invalid_grant) — run /login mistral-vibe again` | The token endpoint definitively rejected the grant | `/login`; retrying the same credential cannot succeed |
| `Vibe plan refresh token cannot be used (invalid_grant: <reason>) — run /login mistral-vibe again` | The verdict cannot change: the token endpoint refused the grant, or the stored credential has no issuer binding or subject. OMP disables the credential instead of retrying it | `/login`; this is the only failure that needs one |
| `Vibe plan refresh failed (<code>); the refresh token was not sent, so OMP retries it later.` | Discovery, signing keys, or a connection that never opened. The grant was never sent, so nothing about it changed | Wait; OMP retries after its five-minute block. Persisting: check connectivity and the issuer |
| `Vibe plan refresh failed (<code>); the rotating refresh token may already have been spent. OMP retries this credential after its block, and the issuer's answer then decides it.` | The exchange ran but its answer was unusable: no answer, a 5xx, or an id token that failed validation. The grant may or may not have been spent | Wait; OMP retries after its block and a spent grant then answers `invalid_grant`. Persisting: check connectivity and the issuer |
| `Vibe tenant is not cached (<detail>). Run /login mistral-vibe again; the refresh token was not used.` | The tenant could not be read, so the refresh was not attempted | `/login`; the stored refresh token is still usable |
| `Billing unknown — run /login` in `status` | No live meter and no readable cache | Not an error: a meter read never fails a session |

The vendor's `type` string is authoritative in a `402`. Observed values are
`billing_api_budget_exhausted` (`2303`), `billing_vibe_budget_exhausted` (`2304`)
and, in one third-party report, `2308`; match the string, not the number.

The `API budget` row in `status` is an observation aid, not a drift proof. A quiet
account can show whether one turn is consistent with seat billing; concurrent
sessions, other members, and lagged accounting can move either meter. Use the
controlled comparison below and keep `inconclusive` as a valid result.

### Failing sign-in

| Message | Cause | Action |
|---|---|---|
| `Vibe API key rejected (HTTP 401)` | The pasted key is invalid, revoked, or not a Vibe key | Generate a new key from Code › Vibe CLI; the plugin validates with `GET /models` before storing anything |
| Budget meter unavailable after sign-in | The credential authenticated, but usage is hidden by permissions or temporarily unavailable | The meter stays unknown; do not infer billing or re-login solely to make a meter appear |
| Legacy OIDC row has no usage meter | The API base moved, or `omp usage` cannot establish the original audience | Open a normal session on the bound API base to save the stored binding. Sign in again only if the original binding is unavailable |
| `device token response was unreadable; start a new sign-in` | The issuer answered successfully but did not deliver a readable grant | Start a new sign-in; the prior device code may already have been consumed |
| Browser approval followed by an OIDC error | Callback, code exchange, signature/claim validation, tenant lookup or storage did not finish | Read the sanitized stage/code; approval alone is not successful credential storage |
| OIDC callback port `8766` is busy | Another local listener already owns the registered redirect port | Stop only your own stale login or choose device code; do not kill an unrelated listener or reuse an old authorization URL |
| `Vibe workspace discovery failed (HTTP <code>)` | `GET /users/me/workspaces` failed during sign-in | `5xx` is upstream, `401` is the fresh id token; retry, then treat as an outage |
| `Vibe account has no workspace to bill` | The account lists no workspace for this client | Choose or create a workspace, then sign in again |
| The workspace picker does not open during sign-in | The login ran without a session UI (CLI login, or a host that cannot draw dialogs) or the host refused the picker | Answer the numbered prompt that follows; run `/login` from an interactive session to get the picker |
| The sign-in link is missing after choosing a method | An extension dialog opened during sign-in and replaced OMP's login sheet | Upgrade the plugin; keep the method prompt inside the login sheet so `Open sign-in page` / the URL remains visible |
| `Vibe plan sign-in returned no refresh token` | The grant did not include `offline_access` | Check the scope override; the default scope includes it |
| `Vibe plan sign-in timeout: device approval did not finish in time` | The code expired before approval | Run `/login` again |
| `Vibe plan sign-in failed: <detail>` | The issuer returned an OAuth error | Read the detail; a denied approval is final, a `5xx` is worth one retry |
| `Mistral Vibe sign-in cancelled: risk not accepted` | The account-risk gate was left blank or answered `no` | Nothing was sent; answer `yes` to continue |
| Sign-in method not recognized | The prompt answer names no available method | Select 1 (Mistral account) or 2 (API key); device code is `MISTRAL_VIBE_METHOD=device_code` |

All methods use the `mistral-vibe` provider and the same request contract.
Browser OIDC follows Vibe 3.2.4's default; device code is the explicit headless
alternative. API keys remain an explicit long-lived option without rotation.
A failed OIDC attempt does not silently switch to a key or a different account.

A key is not automatically a seat credential. The vendor decides the allowance;
the request shape is the measured marker, not a controllable guarantee. Mistral's
[subscription documentation](https://docs.mistral.ai/admin/billing-usage/subscriptions)
assigns non-Mistral third-party tools and harnesses to the API monthly usage, and
the [ACP route](https://docs.mistral.ai/vibe/code/use-vibe-in-other-ides) is the
published third-party path that keeps Vibe usage. A readable Vibe budget at
sign-in does not change that policy.

### A `401` is usually the tenant, not the token

The id token is the bearer, and the API rejects it when the request does not name
the billed organization and workspace. The two headers are added by a header
function that OMP resolves on every request, so a sign-in takes effect on the next
turn without a restart. An API key needs no tenant headers, and storing one
records no tenant binding for that key.

The mechanisms are separate and neither substitutes for the other. The tenant
headers identify the billed tenant and authenticate nothing; a refresh replaces the
token pair and leaves the tenant as it was. A sign-in writes both, which is why one
`/login` repairs either.

### A `402` names the spent allowance in its code

Code `2303` with `API budget exhausted.` means the vendor says the turn drew the
API allowance and that allowance is spent. Code `2304` with `Vibe budget
exhausted.` means the vendor says the seat allowance is spent. Either code is
evidence about that response, not proof of how every later request will be
routed; the same shaped request can be assigned differently after a vendor
change. Other `402` codes cover credits, payment failures, and spending limits;
they are outside this provider's control.

A `402` on a seat that should still have credit is a reason to inspect
`metadata.client_name` and `metadata.call_source`, then the user agent and
affinity, then the tenant headers. A shaped request can still be API-billed by
vendor policy. A `402` from the budget probe is different again: it reports a
billing condition on the organization and says nothing about a chat request.

Vendor policy is a separate risk. Third-party harness use of a seat is subject to
Mistral's allowance rules, and a measured shape is not a promise that the seat
keeps paying. The [2026-11-23 notice](https://www.reddit.com/r/MistralAI/comments/1y3nr3a/vibe_update_vibe_allowance_changes/)
assigns third-party harness usage to the API allowance from 2026-12-01; ACP with
Mistral's own harness is the accepted exception. When a shaped request starts
returning `402` on an account that used to succeed, report the change; do not
treat it as a local fault.

## Where credentials and meters live

| Item | Location | Notes |
|---|---|---|
| Id token, refresh token, expiry, tenant | OMP's credential store under `~/.omp/agent` | Keyed by the exact provider id; written only by OMP |
| Vibe API key | The same store, stored as an OAuth-shaped credential with `mode: "api_key"` | Long-lived, no refresh token |
| Organization and workspace ids | Identity-suffixed metadata under the active profile's OMP agent directory | Mode `0600`; bound to profile/endpoint/credential; requests use the selected token's binding |
| Seat and API meters | Native host usage cache plus identity-bound metadata fallback | Mode `0600` for metadata; additionally workspace-bound; no selected credential means no displayed meter |
| Credential block | OMP's agent database, table `auth_credential_blocks` | Written by OMP after a refresh throw |
| Block row columns | `provider_key`, `block_scope`, `blocked_until_ms` | `mistral-vibe`, `oauth-refresh-failure`, epoch milliseconds |

Metadata caches authenticate nothing, and deleting them does not revoke a
credential. Request tenant headers come only from the selected token's explicit
binding. Missing or mismatched metadata is never replaced with another account's
cache. Legacy unbound files are ignored rather than migrated.

## Refresh failures and credential blocks

Mistral rotates the refresh token on every successful refresh, so a refresh token
is single-use. The pair in OMP's store is always the pair from the last successful
exchange. When the token endpoint commits a rotation and the response never
arrives, the stored token is already invalid and its replacement was never
delivered. No client-side recovery exists: the remedy is one `/login` when the
endpoint answers again.

The provider resolves the tenant before it sends the token POST. A tenant lookup
that failed after the exchange would burn the only usable refresh token, so the
order is deliberate and the failure is reported without spending the token:

```text
Vibe tenant is not cached (<detail>). Run /login mistral-vibe again; the refresh token was not used.
```

The plugin writes nothing about a refresh attempt: OMP's own lease, row re-read
and compare-and-set persistence are the guard, and its built-in providers add no
local record either. Builds before 0.4.1 wrote
`mistral-vibe-refresh-quarantine.*.json` markers in the profile directory; they
are no longer read, and a stale one can be deleted once `/logout` removed the
`mistral-vibe` credentials. Do not copy a possibly spent grant to another profile
to retry it: the issuer's `invalid_grant` is the only honest verdict, and one
retry after OMP's block is what obtains it.

A refresh failure that leaves the grant usable makes OMP block that row for five
minutes, with scope `oauth-refresh-failure`. While the block is active, OMP
answers `No API key found for mistral-vibe` without calling Mistral. The block
lapses on its own: wait five minutes, or sign in again, which replaces the
credential and clears the block. A definitive failure (`invalid_grant`) instead
disables the credential; only `/login` recovers it. With several rows stored, the
block is per row, so OMP routes the turn to a sibling account.

OMP joins concurrent row refreshes. Usage and request auth can ask in sequence
before the row's block lands. The next attempt within five seconds inherits the
previous exchange verdict without a duplicate POST. A failure before the POST
does not start this one-use handoff.

Optional, with the `sqlite3` command-line tool installed, inspect the rows:

```sh
sqlite3 "$HOME/.omp/agent/agent.db" \
  "select provider_key, block_scope, blocked_until_ms from auth_credential_blocks"
```

```powershell
sqlite3 "$env:USERPROFILE\.omp\agent\agent.db" `
  "select provider_key, block_scope, blocked_until_ms from auth_credential_blocks"
```

`blocked_until_ms` is an absolute time, so compare it with the current epoch in
milliseconds rather than with a duration. Narrow the listing with
`where provider_key = 'mistral-vibe'`.

Clearing a block is a local operation and does not repair a credential:

```sh
sqlite3 "$HOME/.omp/agent/agent.db" \
  "delete from auth_credential_blocks where provider_key = 'mistral-vibe'"
```

An invalid refresh token stays invalid, so the next refresh throws again and a new
block is written. A successful sign-in replaces the credential and clears the
block early, which is the only action that fixes the cause rather than the symptom.
Clear a block to test whether the block was the whole problem, not as a repair.

Browser OIDC and device OIDC both rotate refresh tokens. An explicit API key
has no token refresh step.

An OIDC refresh is not host-independent. It needs the OIDC issuer for
discovery and the token POST, and the API base for workspace discovery when neither
the credential nor the cache has a tenant. Do not point `MISTRAL_VIBE_BASE` at a
temporary capture proxy, a stopped local server, or an untrusted host during a
refresh window. If a refresh fails, wait out the block and check
`/mistral-vibe doctor`; if the rotating token was already spent and lost, one
`/login` is required.

## Timeouts and retry rules

Two unrelated deadlines bound a session, and confusing them sends the
investigation in the wrong direction.

| Deadline | Where it is set | Default | What it bounds |
|---|---|---|---|
| Provider request deadline | `MISTRAL_VIBE_HTTP_TIMEOUT_MS` | 15 000 ms | Each API call the provider makes: OIDC discovery, device polls, the token POST, tenant discovery, budget reads, and doctor probes. Browser sign-in uses its own 30-second console deadline |
| Stream watchdog | `providers.streamIdleTimeoutSeconds`, an OMP setting | `-1` | How long a chat stream may stay silent before OMP aborts it. A negative value disables the idle watchdog (`settings-stream-fn.ts` maps it to no timer), so `-1` means no host abort at all |

A provider call that outlives its deadline fails as if the network were down:
`doctor` prints `unreachable`, a sign-in reports a failure, a refresh ends in the
credential block, and the quota command falls back to its cache. Lower the deadline
only for a fast local endpoint; tenant discovery and token exchange cross the
public internet. Extensions cannot write OMP settings, so persist the watchdog in
host configuration or pin it per process:

```sh
omp config set providers.streamIdleTimeoutSeconds 120
```

```sh
export PI_STREAM_IDLE_TIMEOUT_MS=120000
```

### Which phases retry

The rotating refresh POST is **not** a retryable phase. The extension sends it
once and does not replay it after `429`, `5xx`, cancellation, or an ambiguous
network failure, because the server may already have consumed the single-use
token. A lost rotation may require `/login`. Discovery, device polling, and the
sign-in exchange are separate phases with their own bounded transient retries;
they are not the rotating POST and must not be described by its rule.

| Phase | Retried | Reason |
|---|---|---|
| Rotating refresh POST (extension) | No | A single-use grant may already be spent; a replay can kill the refresh chain |
| OIDC discovery | Yes, bounded `5xx`/`429`/network | The discovered endpoints are cached per issuer |
| Device authorization poll | Yes, per the server's interval; `slow_down` adds five seconds | Approval is asynchronous |
| Sign-in exchange | Yes, bounded `5xx`/`429`/network | A transient edge failure should not force a new approval |
| `4xx` other than `429` on any auth phase | No | `invalid_grant` cannot succeed on a retry |
| Chat turn | Not by the provider | OMP owns the transport and its retry policy |

The standalone proxy's auth code follows the same invariant: the rotating POST is
attempted once, and a `5xx`, `429`, or dropped reply reports `refresh_unresolved`
because the grant may already be spent. The client is asked to log in again; the
server does not replay the grant. Its discovery, device-poll, and exchange phases
keep their separate bounded retries. The proxy is source only, so this rule is the
working tree's contract, not a published package's.

A chat turn is never retried by the provider. A retry after a refresh failure lands
inside the block window, which is why a turn that fails twice in a row is worth
checking against the block rows rather than retrying again.

## Request-shape failures

| Symptom | Cause | Action |
|---|---|---|
| `422` with `loc ["body","store"]` | OMP added `store: false` because the endpoint is not a known provider host, and the API forbids unknown keys | Keep `compat.supportsStore: false` on every model |
| `422` with `loc ["body","thinking"]` | A `thinking` field reached the API; Mistral's field is `reasoning_effort` | Keep the shaper's deletion and `compat.thinkingFormat: "openai"` |
| `422 extra_forbidden` naming `reasoning_content` | A replayed assistant message carried OpenAI's field | Confirm the provider stream shaped its final payload and no proxy re-added it |
| `422` naming `reasoning_effort` | A level the model does not accept reached the API | The provider rounds down to the highest accepted level at or below the request; if it still fails, that model's ladder is wrong |
| `422` after pointing the base URL at a proxy | A proxy re-serialized the body and added fields | Capture both paths and compare the bodies |
| A request without `temperature` | Final shaping did not run, or a proxy rewrote the body | Inspect the capture; the CLI parity default is `temperature: 1` |

Through the standalone proxy the same failure arrives as a `400` with code
`upstream_schema_mismatch`, whose `param` is the rejected field name.

## Model catalogue problems

| Symptom | Cause | Action |
|---|---|---|
| The model detail says "free" for a paid id | Every `cost` rate is zero | Give the model its list prices |
| The free tier shows a price | The free id has non-zero rates | The free tier is the one id that must stay at zero |
| Thinking text is missing, including under a print-thoughts run | `compat.mistralReasoningContentParts` is absent or false | Set it on every model; it is the only switch that parses typed thinking parts |
| Thinking appears for part of the answer only | A host that expects a string in `delta.content` drops the mixed list that closes reasoning and starts the text | Accept both a list and a string; the stream moves through three phases |
| The thinking picker offers a rejected level | Model effort mapping or the prepared-payload clamp is wrong | Check the reviewed ladder and actual request effort; do not replace utility effort with session picker state |
| `off` still produces reasoning | The model has no `none` level; native OMP and the proxy use its lowest positive effort | Expected for always-reasoning models; use a `none`-capable model to disable reasoning |
| A model disappears from `omp models` | A successful live roster omitted it, the plugin is not linked, or no credential exists | Check `/mistral-vibe status`; re-link or sign in if the roster source is not live |
| `/mistral-vibe status` says `live, empty` | The seat returned a successful empty roster for this credential | Expected; it is not a network failure and does not fall back |
| `Selected catalogue` says `reviewed fallback` or `cached live roster` | The selected row uses a reviewed or previously fetched roster | Read the selected row's detail, if present; check connectivity and the credential |
| `Selected catalogue` differs from `Global picker` | OMP projects one shared picker using its first stored OAuth row, not the session row | Use a separate OMP profile for a separate picker. The plugin never substitutes a sibling's roster |
| One malformed catalogue row is missing while the rest appear | Vibe's parser skips one bad entry rather than failing the catalogue | Vendor or proxy fault; the valid rows remain live |
| A whole catalogue falls back to the reviewed rows | The top level was not a catalogue object, the request failed, or the stored roster is older than 30 days | Read the status detail; the fallback is the safe state |
| One invalid stored row shrinks the cached roster | Stored rows are revalidated and skipped individually | Expected; a live success rewrites the roster. Do not hand-edit the cache |
| A live id is missing from a plain `omp models` | The provider cache can suppress discovery, or the first stored row lacks a scoped roster | Open a session to fetch missing or stale rosters for usable rows. Only the first row's own roster can replace the reviewed table |
| The reviewed free row shows unknown pricing in live mode | The credential is a legacy API-key row, or a multi-account store the migration skipped | Sign in once more; `MISTRAL_VIBE_LIVE_MODELS=0` labels it free without that hook |
| A proxy client receives `model_not_found` | The requested id is not in the active roster and matches no public alias | Read `/v1/models`; the error lists the available ids |

OMP also hides OAuth providers until a credential exists. `No models matching
"mistral-vibe"` before the first sign-in is expected; the same message after a
rename means the new provider id has no credential yet. Catalogue rows are also
silently forgiving: OMP drops an unknown model key without an error, so a typo
produces a model with missing features rather than a failure.

## Stream stalls and latency

OMP aborts a request when a model stream stays silent past its watchdog and retries
the attempt, so a stall appears as a restart rather than a permanent hang. The
provider cannot change the watchdog; it owns no part of the chat transport.

| Symptom | Reading | Action |
|---|---|---|
| The turn hangs with no output, then aborts | Upstream silence past the watchdog | Capture with timing; lower the idle limit to force an earlier retry |
| Output stops mid-answer and never resumes | A stalled connection, not a slow model | Capture: one long gap is a stall, evenly spaced small gaps are generation |
| `Decompression error: BrotliDecompressionError`, while the answer still arrives | Observed once behind the capture proxy with no `content-encoding` upstream; the cause is not established | Retry if output stops, keep the direct base for production, record the proxy log if it repeats |
| Every turn is slow but completes | Large prompt, cold prefix cache, or a long reasoning phase | Compare the gap profile; count the `secondary_call`s in the turn |
| Slowness after a restart or a reconnect | The prefix cache and the footer start cold even though the resumed session keeps its id and affinity | Expected; the first turn of the process is a cache miss |
| A turn is slow only when a tool runs | Each tool round trip is another model call | Count the calls; latency is per call, not per turn |

A healthy live turn delivered chunks 2–26 ms apart with no `content-encoding`; that
is the baseline. Uniform small gaps mean generation; a single gap near the watchdog
means a stall; no stream rows at all means mock mode, the timing flag is unset, or
the response was not SSE.

Two body-size facts bound this section. Mistral's gateway has answered `503` near a
5 MB request body, and OMP already bounds every input image before a provider sees
it — longest edge 1568 px, 500 KB, a 200 px floor, with degenerate images scaled
up (`coding-agent/src/utils/image-resize.ts`). An oversized body therefore means a
long text history, not a large image, and this provider does not resize images
again.

Timing says nothing about caching. The closing chunk reports
`prompt_tokens_details.cached_tokens` and
`completion_tokens_details.reasoning_tokens`; a repeated prefix with
`cached_tokens` at zero is a cache miss, which is a cost question rather than a
latency one.

## Billing diagnosis

Read the budget endpoint in a quiet window around one short turn, with the same
credential:

```sh
curl -sS https://api.mistral.ai/v1/billing/budget \
  -H "Authorization: Bearer $VIBE_TOKEN" \
  -H "x-external-organization-id: $VIBE_ORG" \
  -H "x-external-workspace-id: $VIBE_WORKSPACE" \
  -H 'accept: application/json'
```

For an API-key credential, omit the two tenant headers. The response carries
`vibe_budget` and `api_budget`. Read both meters twice with no local turns, a few
seconds apart. If either meter moves, the account is not quiet: stop, and do not
attribute the change to this client.

Then read both meters immediately before and after one short turn, with the same
credential and tenant. Percentages are printed with two decimals; compare them as
returned. Vendor accounting can lag, and other sessions or members can move
either meter. A single pair of reads is a correlation, not proof.

| Observation | Reading |
|---|---|
| Quiet baseline; seat rises above resolution, API unchanged, same reset window | Consistent with seat billing; not proof of future routing |
| API rises, seat unchanged | Consistent with API-allowance billing; another session or lag can also explain it |
| Either meter moves during the baseline, both move, or the reset window changes | Inconclusive: concurrent or lagged traffic. Do not attribute the turn |
| Seat delta is below the printed resolution | Inconclusive: repeat later or use a larger turn |
| `402` code `2303` on a request meant for the seat | The vendor says the API allowance is spent. Check the shape; if it is intact, this is vendor routing/policy, not a local key fault |
| `402` code `2304` | The vendor says the seat is spent; evidence about that response, not proof of routing |
| `402` from `GET /billing/budget` | A billing condition on the organization, not evidence about a chat request |

Do not verify by deleting a shape element against an account whose API credit is
not expendable: that request already billed `api_budget`, and once the allowance is
spent every such request answers `402` while turns the vendor still bills to the
seat keep working.
Compare a capture against
[protocol.md](protocol.md#metadata-and-turn-identity) instead, or use the capture
proxy's mock mode. For the proxy, read `GET /v1/proxy/quota` before and after one
request. Both percentages are the only client-visible signal of attribution.

## Capturing evidence safely

Two instruments record traffic, and they answer different questions. The capture
proxy sits between a client and the API, records what crossed the wire, and can
answer locally in mock mode. The standalone proxy is a real server with its own
credential and logs; use it for its own faults.

A capture of a fault takes one turn: start the capture proxy in forward mode with
timing, point OMP at it and restart (the base URL is read at registration),
reproduce exactly one turn, read the request row, upstream row, stream-open row, and
timing rows, then stop the proxy, unset the variable, restart OMP, and delete the
log. Invocation, environment variables, mock answers, and log schema are in
[CONTRIBUTING.md](../CONTRIBUTING.md#capture-workflow).

| Recorded | Content |
|---|---|
| `authorization` | A length only: `Bearer len=<n>` |
| Keys, tokens, cookies, secrets, `x-external-*` | `<redacted>` at capture time |
| Remaining headers | As sent, including the user agent and the session header |
| `messages` | An index-to-role map, so prompt text is not written |
| `tools` | A count, not the definitions |
| `metadata` | Kept as sent |
| Upstream JSON bodies | The first 8000 characters, which covers the budget payload and an error document |
| Chunk text | Only with the text flag set: up to 400 characters per chunk, answer and thinking text included |

Capture logs are gitignored. They must stay local, and they must not be force
added. Mock mode has no budget or workspace route, so a quota read falls back to
the cache and a fresh sign-in pointed at it fails at workspace discovery; sign in
before switching the base URL. Mock mode answers a prompt that carries tools with a
tool call, so one prompt produces a `main_call` and a `secondary_call`. That is the
intended shape, not a duplicate request.

A forward capture left running spends allowance and hides the real endpoint from
`doctor`. Browser sign-in and the device grant talk to their own hosts, so they do
not appear in the API log.

### What to collect before reporting

| Item | Why it is needed |
|---|---|
| OMP version and platform | The extension surface changes between OMP releases |
| Plugin version from `omp plugin list` | Separates a code fault from a stale checkout |
| `/mistral-vibe status` and `/mistral-vibe doctor` output | Endpoint, credential presence, both probe codes |
| The exact error text, verbatim | Every table here keys on it |
| Whether a base URL override or a proxy was set | Explains shape drift, mock answers, and `422`s |
| The turn shape: streaming answer, tool round trip, or compaction | A secondary call has different metadata and timing |
| `auth_credential_blocks` rows for this provider | Distinguishes a block from a dead token |
| Budget meters before and after one turn, percent only | Proves which allowance moved |
| Capture rows for the failing turn | The only evidence of what was actually sent |
| The effective `providers.streamIdleTimeoutSeconds` value | Separates a stream abort from a slow model |
| For a proxied turn, the proxy log line with its request id | Matches the failure to one hop |

A report is actionable when a maintainer can tell which row of which table applied
without holding the credential. State the layer the evidence points at, quote the
messages, and say what was already ruled out.

## Redaction rules

| Never include | Instead |
|---|---|
| The `Authorization` value, the id token, the refresh token | `Bearer <id token>` |
| `x-external-organization-id`, `x-external-workspace-id` | `<org id>`, `<workspace id>` |
| A full OMP session id | The eight-character prefix `status` prints, or `<session id>` |
| Account email, the `sub` claim, workspace names | Drop them; they are not diagnostic |
| Absolute local paths | `<checkout>`, `<home>` |
| Capture excerpts taken with the text flag | Do not share them; they carry prompt and answer text |
| Credential-store rows | Only the block columns described above |
| A proxy client token or a static Vibe key | `<client token>`, `<api key>` |
| The contents of a `.env` file | The variable name, never its value |

A report must be reproducible from the redacted items alone. When a symptom
involves a credential, a token, a tenant id, or a capture log, use the private
channel described in [SECURITY.md](../SECURITY.md#reporting-a-vulnerability)
rather than a public issue.

## Direct or proxy

Direct mode is the provider running inside OMP: no port, no second credential, no
extra hop. The standalone proxy exists for the clients direct mode cannot serve.
Choose by what the client is, not by what fails.

| Situation | Use | Reason |
|---|---|---|
| OMP is the client | Direct | One credential, one request path, one place for a fault to sit |
| The client speaks OpenAI or Anthropic and cannot load an extension | Standalone proxy | It carries its own sign-in and translates the dialect |
| A credential must be isolated from OMP's store | Standalone proxy | It never reads OMP's store, and OMP never reads its data directory |
| The wire needs to be read for one turn | Capture proxy, forward mode | It records without changing the request |
| What a client sends must be read without a usable credential | Capture proxy, mock mode | It answers locally and spends nothing |
| A fault reproduces only through a proxy | Both, direct first | A direct run is the control that separates proxy from provider |

Rules that hold in both modes:

- One credential per path. A sign-in in OMP does not sign in the proxy, and a proxy
  login does not repair an OMP credential.
- Both follow the same endpoint lever: `MISTRAL_VIBE_BASE` for the provider,
  `--upstream` or the same variable for the proxy. Never point it at an untrusted
  host or a plaintext remote endpoint.
- The proxy refuses a static key with no Vibe budget before the port opens. A
  rejected key says `static key rejected`; a key with no seat says
  `static key has no Vibe seat`; a `5xx` or unreachable upstream says `could not
  verify the Vibe seat`.
- `--shape minimal` sends no Vibe client shape, so turns can bill the API allowance.
  It is a debug mode, not a daily configuration.
- A proxy adds a second place where `401`, `402`, and `422` can originate. Run the
  same turn direct before blaming the model.
- The proxy preserves the upstream status and code on a `402`, but the sentence it
  adds assumes the API-allowance case. Read the code and the meters.
- The proxy bounds streams with its own idle timeout, 120 s by default, separate
  from OMP's watchdog. A stall behind the proxy can have two causes; the log line
  says which hop closed.
