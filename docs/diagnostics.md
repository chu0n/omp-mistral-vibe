# Troubleshooting and diagnostics

A failing turn has one of four causes, and each leaves a different trace. The
credential layer fails with a `401` or with `No API key found for mistral-vibe`.
The billing layer fails with a `402` while the credential is fine. The transport
layer fails with `unreachable`, a deadline, or an aborted stream. The catalogue
layer fails quietly: a model that is absent, mislabelled as unknown pricing, or
missing its thinking text.

This page orders the checks for those layers, lists the failures that recur, and
describes how to capture evidence a maintainer can act on without seeing a
credential. It documents the reference release, OMP 19.4.4, and the checks that
prove it: `bun test`, the proxy suite under Node, and `omp plugin doctor`, which
reports no errors. The counts from the last checked run are in
[evidence.md](evidence.md). Error messages are quoted from the code that emits
them.

Three names recur. The provider is the OMP extension in `extensions/`, linked
with `omp plugin link`. The standalone proxy is `proxy/`, a server for clients
that cannot load an extension. The capture proxy is `scripts/capture-proxy.ts`,
a maintainer instrument that records a request and is never loaded by a host.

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
4. When the text is `No API key found for mistral-vibe`, inspect the block rows
   in OMP's database. This is the only check that separates a temporary block
   from a dead refresh token.
5. A capture, when the failure is intermittent, shape-related, or reproducible
   only through a proxy.

Two readings follow from the pair and cover most reports. A `200` from `doctor`
on a failing turn points at the request shape or the stream, not at
connectivity. A `401` from `doctor` points at the credential or the tenant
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

Probes report status codes only and discard response bodies, including JSON
error details. Upstream error text can contain credentials or account-adjacent
identifiers, so the command never echoes it. The Cloudflare label is fixed text.

Two limits matter when reading the result. The probes send no `user-agent`
override, no affinity header, and no metadata block, so neither is a chat
request and neither can prove which allowance a turn would bill. The probes also
never refresh: they send the token the registry returns, so an expired token
reads as `401` rather than being renewed first.

## Authentication and billing failures

### Failing turns

| Symptom | Cause | Action |
|---|---|---|
| `401 Invalid API Key` on a turn while a credential exists | An id token lacks its own tenant headers, or the bearer is invalid | Sign in again; another identity's cache must never supply tenant headers |
| `401` immediately after upgrading from a build that used another provider id | OMP keys a credential by the exact provider id, so the older row is never read | One `/login` to create the `mistral-vibe` credential |
| `402 billing_api_budget_exhausted`, code `2303` | The request is shaped like an API client, so it billed the API allowance, and that allowance is spent | Restore the client shape: `metadata.call_source` of `vibe_code`, the Vibe `user-agent`, and an affinity header |
| `402` with `Vibe budget exhausted.`, code `2304` | The shape worked and the seat's included usage is spent | Wait for the seat reset; no client change helps |
| `402` after choosing an API key | The key is valid, but the request lost the Vibe client shape | Treat as shape drift, not as a bad key |
| `402` on a turn that otherwise looks correct | The shape is missing or was stripped before the request left | Inspect one capture; confirm the provider, not a passthrough, serves the model |
| `API budget` rises while `Billing` stays flat | Turns are billing the API allowance | Treat as shape drift; the token is not at fault |
| `No API key found for mistral-vibe`, clears within five minutes | OMP blocked the provider after a refresh threw | Wait for the block to expire |
| `No API key found for mistral-vibe`, does not clear | The refresh token was rotated and the response never arrived, so the stored token is dead | One `/login` |
| `Vibe plan refresh failed (HTTP <code>) — run /login mistral-vibe again` | A non-retryable answer from the token endpoint, for example `invalid_grant` | `/login`; retrying the same credential cannot succeed |
| `Vibe tenant is not cached (<detail>). Run /login mistral-vibe again; the refresh token was not used.` | The tenant could not be read from the credential or the cache, so the refresh was not attempted | `/login`; the stored refresh token is still usable |
| `Billing unknown — run /login` in `status` | No live meter and no readable cache | Not an error: a meter read never fails a session |

The `API budget` row in `status` is the drift guard. It must stay flat while
turns are billed to the seat. Movement means the request shape no longer selects
the seat, whatever the credential is. Which allowance a turn reaches, and how to
cross-check both meters against the budget endpoint, is described in
[billing.md](billing.md).

### Failing sign-in

| Message | Cause | Action |
|---|---|---|
| `Vibe API key rejected (HTTP 401)` | The pasted key is invalid, revoked, or not a Vibe key | Generate a new key from Code › Vibe CLI; the plugin validates with `GET /models` before storing anything |
| `This key has no confirmed Vibe budget. Refusing to store it because it may bill API credits instead of the Vibe seat.` | The key authenticates, but the budget endpoint returned no seat meter | Use a Vibe key; a normal Studio key is refused by design |
| `Vibe workspace discovery failed (HTTP <code>)` | `GET /users/me/workspaces` failed during sign-in | `5xx` is upstream, `401` is the fresh id token; retry, then treat as an outage |
| `Vibe account has no workspace to bill` | The account lists no workspace for this client | Choose or create a workspace in the account, then sign in again |
| `Vibe plan sign-in returned no refresh token` | The grant did not include `offline_access` | Check the scope override; the default scope includes it |
| `Vibe plan sign-in timeout: device approval did not finish in time` | The code expired before approval | Run `/login` again |
| `Vibe plan sign-in failed: <detail>` | The issuer returned an OAuth error | Read the detail; a denied approval is final, a `5xx` is worth one retry |
| `Mistral Vibe sign-in cancelled: risk not accepted` | The account-risk gate was left blank or answered `no` | Nothing was sent; answer `yes` to continue |
| `Sign-in method is not 1 (browser), 2 (API key) or 3 (device code)` | The method prompt got an answer that names no method | Nothing was sent; answer `1`, `2`, `3`, or the method name |

### The API key is the recommended credential

All three methods store into the same `mistral-vibe` credential, and all three
reach the seat. An API-key credential, minted by browser sign-in or pasted
manually, is the recommended end state because it removes an entire failure
class: it has no refresh token, so it cannot be rotated, cannot be lost in
flight, and cannot trip the five-minute credential block. Use browser sign-in to
mint one, or paste an existing Vibe key; keep the device grant for headless
hosts where the browser flow cannot run.

A key is not automatically a seat credential. The API decides by request shape:
the same key without the Vibe client shape bills the API allowance. The provider
adds that shape to every request, which is why a key that fails through another
client can still work here.

### A `401` is usually the tenant, not the token

The id token is the bearer, and the API rejects it when the request does not
name the billed organization and workspace. The two headers are added by a
header function that OMP resolves on every request, so a sign-in takes effect on
the next turn without a restart. An API key needs no tenant headers, and storing
one records no tenant binding for that key; another account's ids cannot ride along.

The two mechanisms are separate and neither substitutes for the other. The
tenant headers identify the billed tenant and authenticate nothing; a refresh
replaces the token pair and leaves the tenant as it was. A sign-in writes both,
which is why one `/login` repairs either.

### A `402` names the spent allowance in its code

A `402` is not one condition, and the body decides which. Code `2303` with
`API budget exhausted.` means the turn drew the API allowance: either the client
shape was lost, or the API credit was spent by other traffic. Code `2304` with
`Vibe budget exhausted.` means the shape worked and the seat's included usage is
spent, which no client change can fix.

The meters separate the two cases. A rising seat meter with a flat API meter
means the shape is intact. A rising API meter means the shape was lost or
altered. On a seat that should still have credit, a `402` is the drift
signature: check `metadata.client_name` and `metadata.call_source` first, then
the user agent and affinity, then the tenant headers. `metadata.call_source` is
the field that routes a turn to the Vibe seat; drop it and the same credential
bills the API allowance.

A `402` from the budget probe is a different thing again: it reports a billing
condition on the organization and says nothing about the shape of a chat
request. Read the code before drawing a conclusion from any `402`.

Vendor policy is a separate risk. Third-party harness use of a seat is subject
to Mistral's allowance rules, and a measured shape is not a promise that the
seat keeps paying. When a shaped request starts returning `402` on an account
that used to succeed, report the change; do not treat it as a local fault.

## Where credentials and meters live

| Item | Location | Notes |
|---|---|---|
| Id token, refresh token, expiry, tenant | OMP's credential store under `~/.omp/agent` | Keyed by the exact provider id; written only by OMP |
| Vibe API key | The same store, marked as an API-key credential | Long-lived, no refresh token |
| Organization and workspace ids | Identity-suffixed metadata under the active profile's OMP agent directory | Mode `0600`; bound to profile/endpoint/credential; requests use the selected token's explicit binding |
| Seat and API meters | Native host usage cache plus identity-bound metadata fallback | Mode `0600` for metadata; additionally workspace-bound; no selected credential means no displayed meter |
| Credential block | OMP's agent database, table `auth_credential_blocks` | Written by OMP after a refresh throw |
| Block row columns | `provider_key`, `block_scope`, `blocked_until_ms` | `mistral-vibe`, `oauth-refresh-failure`, epoch milliseconds |

Metadata caches authenticate nothing, and deleting them does not revoke a
credential. Request tenant headers come only from the selected token's explicit
binding, populated from its credential tenant; a plain key needs no tenant.
Missing or mismatched metadata is never replaced with another account's cache.
Legacy unbound files are ignored rather than migrated.

## Refresh failures and credential blocks

Mistral rotates the refresh token on every successful refresh, so a refresh
token is single-use. The pair in OMP's store is always the pair from the last
successful exchange. When the token endpoint commits a rotation and the response
never arrives, the stored token is already invalid and its replacement was never
delivered. No client-side recovery exists: the remedy is one `/login` when the
endpoint answers again.

The provider resolves the tenant before it sends the token POST. A tenant
lookup that failed after the exchange would burn the only usable refresh token,
so the order is deliberate and the failure is reported without spending the
token:

```text
Vibe tenant is not cached (<detail>). Run /login mistral-vibe again; the refresh token was not used.
```

A refresh that throws makes OMP block the provider for five minutes, with scope
`oauth-refresh-failure`. While the block is active, OMP answers
`No API key found for mistral-vibe` without calling Mistral. The block is the
common cause of that message, and it lapses on its own.

Inspect the rows:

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
`where provider_key = 'mistral-vibe'`. The `sqlite3` command line tool is a
prerequisite for this check and is not installed by default everywhere.

Clearing a block is a local operation and does not repair a credential:

```sh
sqlite3 "$HOME/.omp/agent/agent.db" \
  "delete from auth_credential_blocks where provider_key = 'mistral-vibe'"
```

An invalid refresh token stays invalid, so the next refresh throws again and a
new block is written. A successful sign-in replaces the credential and clears
the block early, which is the only action that fixes the cause rather than the
symptom. Clear a block to test whether the block was the whole problem, not as a
repair.

A block can only come from the device-grant credential. Browser and key paths have no refresh
step, so a key credential cannot produce one.

## Timeouts and retries

Two unrelated deadlines bound a session, and confusing them sends the
investigation in the wrong direction.

| Deadline | Where it is set | Default | What it bounds |
|---|---|---|---|
| Provider request deadline | `MISTRAL_VIBE_HTTP_TIMEOUT_MS` | 15 000 ms | Each API call the provider makes: OIDC discovery, device-grant polls, the token POST, tenant discovery, budget reads, and doctor probes. Browser sign-in uses its own 30-second console deadline. |
| Stream watchdog | `providers.streamIdleTimeoutSeconds`, an OMP setting | `-1` | How long a chat stream may stay silent before OMP aborts it |

A provider call that outlives its deadline fails as if the network were down:
`doctor` prints `unreachable`, a sign-in reports a failure, a refresh ends in the
credential block, and the quota command falls back to its cache. Nothing waits
indefinitely.

Lower the deadline only for a fast local endpoint. Tenant discovery and the
token exchange cross the public internet, so a value below a few seconds turns a
slow connection into a sign-in failure. Raise it for a slow inspecting proxy.

Chat turns are not bounded by that deadline. They are bounded by OMP's stream
watchdog. Its default `-1` defers to provider and environment defaults, `0`
disables it, and `PI_STREAM_IDLE_TIMEOUT_MS` plus
`PI_OPENAI_STREAM_IDLE_TIMEOUT_MS` override it per process. The effective value
under `-1` is not measured, so treat the setting as a bound rather than a known
number. An extension cannot write OMP settings. Persist the value in OMP's
configuration, or pin it for one process, so a silence becomes a retry instead
of a wait:

```sh
omp config set providers.streamIdleTimeoutSeconds 120
omp config get providers.streamIdleTimeoutSeconds
```

```sh
export PI_STREAM_IDLE_TIMEOUT_MS=120000
```

```powershell
$env:PI_STREAM_IDLE_TIMEOUT_MS = "120000"
```

### Retry policy

| Event | Retried | Reason |
|---|---|---|
| `5xx` on the token endpoint | Yes | A transient origin or edge failure |
| `429` on the token endpoint | Yes | Throttling, expected to clear |
| Network error or deadline on the token endpoint | Yes | A dropped socket |
| `4xx` other than `429` on the token endpoint | No | `invalid_grant` cannot succeed on a retry |
| `5xx` on OIDC discovery | Yes, same rule | The discovered endpoints are cached for one hour per issuer |
| `5xx` on a chat turn | Not by the provider | OMP owns the transport and its retry policy |
| A turn with a stale id token | Refreshed first | The id token lives about 15 minutes |

The token POST is attempted three times in total, waiting 400 ms and then
800 ms, unless the failing response carried `Retry-After`. That header is
honoured in both the delay-seconds and HTTP-date forms, capped at five seconds
so a large value cannot extend a wait blindly. A `4xx` is returned at once. The
retries exist so a transient `520` on the token endpoint does not become a
five-minute block.

A chat turn is never retried by the provider. A retry after a refresh failure
lands inside the block window, which is why a turn that fails twice in a row is
worth checking against the block rows rather than retrying again.

### Environment variables are read from the process

Neither the provider nor the proxy loads a `.env` file implicitly. A variable
written into one has no effect until the file is loaded explicitly, and OMP must
be started with the variable in its own environment:

```sh
node --env-file=.env proxy/main.mjs serve
```

The repository ships `.env.example` for the standalone proxy only. The provider
reads OMP's credential store, not that file. The proxy deliberately ignores an
ambient `MISTRAL_API_KEY`, because a Studio key in that variable would be sent
as the bearer and could bill the API allowance.

`MISTRAL_VIBE_BASE` is read when the provider registers, so a change to it needs
a restart. The tenant headers are resolved per request and follow a sign-in
without one, which is why a base-URL change and a tenant fix behave differently.

## Request-shape failures

| Symptom | Cause | Action |
|---|---|---|
| `422` with `loc ["body","store"]` | OMP added `store: false` because the endpoint is not a known provider host, and the API forbids unknown keys | Keep `compat.supportsStore: false` on every model |
| `422` with `loc ["body","thinking"]` | A `thinking` field reached the API; Mistral's field is `reasoning_effort` | Keep the final provider-stream shaper's deletion and `compat.thinkingFormat: "openai"` |
| `422 extra_forbidden` naming `reasoning_content` | A replayed assistant message carried OpenAI's field | Confirm the provider stream shaped its final payload and no proxy re-added it |
| `422` naming `reasoning_effort` | A level the model does not accept reached the API | The provider rounds down to the highest accepted level at or below the request; if it still fails, that model's ladder is wrong |
| `422` after pointing the base URL at a proxy | A proxy re-serialized the body and added fields | Capture both paths and compare the bodies |
| A request without `temperature` | Final provider-stream shaping did not run, or a proxy rewrote the body | Inspect the capture; the CLI parity default is `temperature: 1` |

`store`, `thinking`, and `reasoning_content` are the three body fields measured
to fail this way. All three are controlled by the provider, so a `422` on any of
them means the request did not pass through this provider's compat and shaping
path. The likeliest reason is a base-URL override.

Through the standalone proxy the same failure arrives as a `400` with code
`upstream_schema_mismatch`, whose `param` is the rejected field name, because
that name is the fastest way to repair a drift.

## Model catalogue problems

| Symptom | Cause | Action |
|---|---|---|
| The model detail says "free" for a paid id | Every `cost` rate is zero | Give the model its list prices |
| The free tier shows a price | The free id has non-zero rates | The free tier is the one id that must stay at zero |
| Thinking text is missing, including under a print-thoughts run | `compat.mistralReasoningContentParts` is absent or false | Set it on every model; it is the only switch that parses typed thinking parts |
| Thinking appears for part of the answer only | A host that expects a string in `delta.content` drops the mixed list that closes reasoning and starts the text | Accept both a list and a string; the stream moves through three phases |
| The thinking picker offers a rejected level | Model effort mapping or final prepared-payload clamp is wrong | Check the reviewed ladder and actual request effort; do not replace utility effort with session picker state |
| `off` still produces reasoning | The model has no `none` level, so `off` omits `reasoning_effort` and the server default applies | Expected for the models whose ladder starts at `low` |
| A model disappears from `omp models` | A successful live roster omitted it, the plugin is not linked, or no credential exists | Check `/mistral-vibe status`; re-link or sign in if the roster source is not live |
| `/mistral-vibe status` says `live, empty` | The seat returned a successful empty roster for this credential | Expected; it is not a network failure and does not fall back |
| `/mistral-vibe status` says `reviewed fallback` or `cached live roster` | Discovery failed and the last usable roster is in use | Read the status detail and [evidence.md](evidence.md#omp-1948-recheck); fix connectivity or the credential |
| A malformed catalogue row is missing while the rest appear | Vibe's ADR 0014 parser skips one bad entry rather than failing the catalogue | Vendor or proxy fault; the valid rows remain live |
| A whole catalogue falls back to the reviewed rows | The top level was not a catalogue object, the request failed, or the stored roster is older than 30 days | Read the status detail; the fallback is the safe state |
| One invalid stored row shrinks the cached roster | Stored rows are revalidated and skipped individually, matching Vibe's cache parser | Expected; a live success rewrites the roster. Do not hand-edit the cache |
| A live id is missing from a plain `omp models` but present after a restart | The stock host discovery cache is provider-keyed and lives for about two hours | Expected host behavior; `session_start` forces an online refresh. The extension's own cache is identity-scoped |
| Every zero-rate row shows unknown pricing | Stock `19.4.8` does not project a per-row price state, so free and unreviewed look alike | Document the limit; do not give a row a fake price |
| A client of the standalone proxy receives `model_not_found` | The requested id is not in the active roster and matches no public alias | Read `/v1/models`; the error lists the available ids |

Membership is the seat's live roster. OMP `19.4.8` calls `fetchDynamicModels`,
and the provider registers `models: []`, so a reviewed row the seat omits is not
listed and a live id the table omits is included. Vibe's declared model-catalog
schema does not supply prices or output caps, so reviewed enrichment stays. An
unreviewed id is registered with zero rates, its vendor context and ladder, and
the 16k output policy; stock OMP renders that zero card as unknown rather than
free. The display and cache limits are in
[omp.md](omp.md#catalogue-limits-on-stock-omp); reviewed price and compaction
policy is in [models.md](models.md).

OMP also hides OAuth providers until a credential exists for them. `No models
matching "mistral-vibe"` before the first sign-in is expected; the same message
after a rename means the new provider id has no credential yet.

Catalogue rows are also silently forgiving: OMP drops an unknown model key
without an error, so a typo produces a model with missing features rather than a
failure. A missing effort ladder or a missing thinking format is a data fault,
not a transport one.

## Stream stalls and latency

OMP aborts a request when a model stream stays silent past its watchdog, and
retries the attempt, so a stall appears as a restart rather than a permanent
hang. The provider cannot change the watchdog; it owns no part of the chat
transport.

| Symptom | Reading | Action |
|---|---|---|
| The turn hangs with no output, then aborts | Upstream silence past the watchdog | Capture with timing; lower the idle limit to force an earlier retry |
| Output stops mid-answer and never resumes | A stalled connection, not a slow model | Capture: one long gap is a stall, evenly spaced small gaps are generation |
| `Decompression error: BrotliDecompressionError`, while the answer still arrives | Observed once behind the capture proxy with no `content-encoding` upstream; the cause is not established | Retry if output stops, keep the direct base for production, and record the proxy log if it repeats |
| Every turn is slow but completes | Large prompt, cold prefix cache, or a long reasoning phase | Compare the gap profile; count the `secondary_call`s in the turn |
| Slowness after a restart or a reconnect | A new process starts a new affinity value, so the cached prefix is not carried over | Expected; the session key travels in the body, but affinity cannot follow it |
| A turn is slow only when a tool runs | Each tool round trip is another model call | Count the calls; latency is per call, not per turn |

### Reading a gap profile

A healthy live turn delivered chunks 2–26 ms apart, and the stream carried no
`content-encoding`. That is the baseline.

| Profile | Reading |
|---|---|
| Uniform small gaps | The model is generating; nothing is buffering |
| A single gap near the watchdog | A stall or an upstream silence, not slowness |
| Gaps of tens of milliseconds throughout | A larger model or a heavier turn; compare against the baseline before calling it a fault |
| No stream rows at all | The capture proxy is in mock mode, the timing flag is unset, or the response was not SSE |

Timing says nothing about caching. The closing chunk reports
`prompt_tokens_details.cached_tokens` and
`completion_tokens_details.reasoning_tokens`; a repeated prefix with
`cached_tokens` at zero is a cache miss, which is a cost question rather than a
latency one.

## Capturing evidence safely

Two instruments record traffic, and they answer different questions. The
capture proxy sits between a client and the API, records what crossed the wire,
and can answer locally in mock mode. The standalone proxy is a real server with
its own credential and its own logs; use it for its own faults.

A capture of a fault takes one turn:

1. Start the capture proxy in forward mode with timing enabled.
2. Point OMP at it and restart OMP, because the base URL is read at
   registration.
3. Reproduce exactly one turn.
4. Read the request row, the upstream row, the stream-open row, and the timing
   rows for that turn.
5. Stop the proxy, unset the variable, and restart OMP to return to the default
   endpoint.

Start the capture with timing on, then set the base URL for that session:

```sh
CAPTURE_UPSTREAM=https://api.mistral.ai CAPTURE_TIMING=1 \
  CAPTURE_LOG=capture.log bun scripts/capture-proxy.ts
```

```powershell
$env:CAPTURE_UPSTREAM = "https://api.mistral.ai"
$env:CAPTURE_TIMING = "1"
$env:CAPTURE_LOG = "capture.log"
bun scripts/capture-proxy.ts
```

```sh
export MISTRAL_VIBE_BASE=http://127.0.0.1:8899/v1
```

```powershell
$env:MISTRAL_VIBE_BASE = "http://127.0.0.1:8899/v1"
```

### What a capture holds

| Recorded | Content |
|---|---|
| `authorization` | A length only: `Bearer len=<n>` |
| Keys, tokens, cookies, secrets, `x-external-*` | `<redacted>` at capture time |
| Remaining headers | As sent, including the user agent and the session header |
| `messages` | An index-to-role map, so prompt text is not written |
| `tools` | A count, not the definitions |
| `metadata` | Kept as sent |
| Upstream JSON bodies | The first 8000 characters, which covers the budget payload and an error document |
| Stream rows | `at`, `gap`, `bytes`, and `encoding` at stream open |
| Chunk text | Only with the text flag set: up to 400 characters per chunk, answer and thinking text included |

Capture logs are gitignored. They must stay local, and they must not be force
added.

### What mock mode gets wrong

Mock mode answers requests itself and never reaches Mistral, which is what makes
it safe for inspecting a request body without a usable credential. It has no
budget route and no workspace route, so a quota read falls back to the cache and
a fresh sign-in pointed at it fails at workspace discovery. Sign in before
switching the base URL, or use forward mode.

Mock mode also answers a prompt that carries tools with a tool call, so one
prompt produces two requests: a `main_call` and, after the tool result, a
`secondary_call`. That is the intended shape, not a duplicate request.

After the capture: stop the proxy, unset `MISTRAL_VIBE_BASE`, restart OMP, and
delete the log. A forward capture left running spends allowance and hides the
real endpoint from `doctor`.

## What to collect before reporting

| Item | Why it is needed |
|---|---|
| OMP version and platform | The extension surface changes between OMP releases |
| Plugin version from `omp plugin list` | Separates a code fault from a stale checkout |
| `/mistral-vibe status` and `/mistral-vibe doctor` output | Endpoint, credential presence, both probe codes and reasons |
| The exact error text, verbatim | Every table on this page keys on it |
| Whether a base URL override or a proxy was set | Explains shape drift, mock answers, and `422`s |
| The turn shape: streaming answer, tool round trip, or compaction | A secondary call has different metadata and timing |
| `auth_credential_blocks` rows for this provider, with scope and block time | Distinguishes a block from a dead token |
| Budget meters before and after one turn, percent only | Proves which allowance moved |
| Capture rows for the failing turn: request headers, upstream status, timing summary | The only evidence of what was actually sent |
| The effective `providers.streamIdleTimeoutSeconds` value | Separates a stream abort from a slow model |
| For a proxied turn, the proxy log line with its request id | Matches the failure to one hop without exposing a client identity |

A report is actionable when a maintainer can tell which row of which table
applied without holding the credential. State the layer the evidence points at,
quote the messages, and say what was already ruled out. The current release
state is recorded in [HANDOFF.md](../HANDOFF.md); when reporting against a
different build, name that build.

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
security advisory described in [SECURITY.md](../SECURITY.md) rather than a public
issue, and never paste a credential value into either.

## Choosing direct mode or the proxy

Direct mode is the provider running inside OMP: no port, no second credential,
no extra hop. The standalone proxy exists for the clients direct mode cannot
serve. Choose by what the client is, not by what fails.

| Situation | Use | Reason |
|---|---|---|
| OMP is the client | Direct | One credential, one request path, one place for a fault to sit |
| The client speaks OpenAI Chat, OpenAI Responses, or Anthropic Messages and cannot load an extension | Standalone proxy | It carries its own sign-in and translates the dialect |
| A credential must be isolated from OMP's store | Standalone proxy | It never reads OMP's store, and OMP never reads its data directory |
| The wire needs to be read for one turn | Capture proxy, forward mode | It records without changing the request |
| What a client sends must be read without a usable credential | Capture proxy, mock mode | It answers locally and spends nothing |
| A fault reproduces only through a proxy | Both, direct first | A direct run is the control that separates the proxy from the provider |

Rules that hold in both modes:

- One credential per path. A sign-in in OMP does not sign in the proxy, and a
  proxy login does not repair an OMP credential.
- Both follow the same endpoint lever: `MISTRAL_VIBE_BASE` for the provider,
  `--upstream` or the same variable for the proxy. Every credential-bearing
  request follows it, so never point it at an untrusted host or a plaintext
  remote endpoint.
- The proxy refuses a static key that has no Vibe budget. The check runs before
  the port opens. A rejected key says `static key rejected`; a key with no seat
  says `static key has no Vibe seat`; a 5xx or unreachable upstream says
  `could not verify the Vibe seat`, so an outage is not reported as a bad key.
  An ambient `MISTRAL_API_KEY` is ignored for the same reason.
- `--shape minimal` sends no Vibe client shape, so turns can bill the API
  allowance. It is a debug mode, not a daily configuration.
- A proxy adds a second place where `401`, `402`, and `422` can originate, and
  it can re-serialize a body. When a proxy is in the path, run the same turn
  direct before blaming the model.
- The proxy preserves the upstream status and code on a `402`, but the sentence
  it adds assumes the API-allowance case. Read the code and the meters.
- The proxy bounds streams with its own idle timeout, 120 s by default, which is
  separate from OMP's watchdog. A stall behind the proxy can therefore have two
  independent causes; the log line says which hop closed.
- A proxied turn is identified by an eight-character request id, present in the
  response header and in the proxy log line. The log records status, upstream
  status, and duration, never a header value or a body.

## Where to read next

| Document | Covers |
|---|---|
| [README.md](../README.md) | Project overview, quick start, command and model summaries |
| [docs/getting-started.md](getting-started.md) | Install, sign in, first turn, logout, removal |
| [docs/user-guide.md](user-guide.md) | The command, the status row, everyday configuration |
| [docs/protocol.md](protocol.md) | The wire contract: headers, body, metadata, sessions, stream |
| [docs/billing.md](billing.md) | Which allowance a turn reaches, and how both meters are read |
| [docs/models.md](models.md) | Catalogue, prices, context windows, reasoning ladders |
| [docs/omp.md](omp.md) | The OMP surface, compatibility matrix, upgrade checklist |
| [docs/architecture.md](architecture.md) | Components, request path, state ownership |
| [docs/proxy-internals.md](proxy-internals.md) | The standalone proxy's modules and translation rules |
| [proxy/README.md](../proxy/README.md) | Proxy setup, clients, endpoints, flags, limits |
| [SECURITY.md](../SECURITY.md) | Credential model, logging, proxy exposure, reporting |
| [HANDOFF.md](../HANDOFF.md) | Current release state, caveats, deferred work |
| [docs/development.md](development.md) | Repository layout, checks, release steps |
