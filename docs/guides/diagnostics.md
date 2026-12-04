# Diagnose slow turns, stalls, and outages

This guide maps an observed symptom to a cause recorded in
[../findings.md](../findings.md), then to an action. Start with the two
read-only checks, because they separate a wiring fault from an upstream fault.

## Triage order

| Step | Command | Tells you |
|---|---|---|
| 1 | `/mistral-vibe status` | Which endpoint is in use, whether the credential exists, whether the API-allowance meter is moving |
| 2 | `/mistral-vibe doctor` | Whether the credential is accepted by the API and the models route |
| 3 | The exact error text | Which row of the tables below applies |
| 4 | A capture, if the failure is intermittent | What actually crossed the wire; see [capture-proxy.md](capture-proxy.md) |

A `200` from `doctor` with a failing turn points at the request shape or the
stream, not at connectivity. A `401` from `doctor` points at the credential or
the tenant headers, not at the model.

## Authentication and billing failures

| Symptom | Cause | Action | Evidence |
|---|---|---|---|
| `401 Invalid API Key` on a turn, with a credential present | The request carried the id token but not `x-external-organization-id` / `x-external-workspace-id` | Check that `~/.omp/mistral-vibe-tenant.json` exists and holds both ids; sign in again — the header function applies it on the next request | B-2, O-20 |
| `401` on `/mistral-vibe doctor` | Same as above, or the cached id token is no longer accepted | `/login`, then re-run `doctor` | B-2, B-9 |
| `401` immediately after upgrading from an older build | The credential is keyed by provider id, and the old `vibe` row is never read | `/login` once to create a `mistral-vibe` credential | O-15 |
| `Vibe API key rejected (HTTP 401)` during login | The pasted key is invalid, revoked, or not a Mistral key | Generate a new Vibe key at Code › Vibe CLI and paste it again; the plugin validates with `GET /models` before storing | B-15, O-25 |
| `402 billing_api_budget_exhausted` after choosing an API key | The key is valid but the request lost the Vibe client shape, so it drew the API allowance | Check the provider's `user-agent`, `x-affinity`, and metadata; this is shape drift, not a bad key | B-15, F-3 |
| `402 billing_api_budget_exhausted` | The request is shaped like an API client, not the Vibe client, so it bills the API allowance and that allowance is spent | Restore the client shape: `user-agent`, `x-affinity`, metadata with `call_source: "vibe_code"` | B-3, F-3 |
| `402` on a turn that otherwise looks correct | The client shape is missing or was stripped before the request left | Inspect a request capture; confirm the provider, not a passthrough, is serving the model | B-3, B-6 |
| `/mistral-vibe status` shows `API allowance used` rising | Turns are billing the API allowance while the seat stays flat | Treat as shape drift, not as a quota problem | B-4 |
| `No API key found for mistral-vibe`, clears by itself within five minutes | OMP blocked the provider after a refresh throw (scope `oauth-refresh-failure`) | Wait for the block to expire; no action if the block clears | B-11, F-1 |
| `No API key found for mistral-vibe`, does not clear | The refresh token was rotated and the response never arrived, so the stored token is dead | `/login` once, when the token endpoint answers | B-10, F-2 |
| `Vibe plan refresh failed (HTTP <code>) — run /login mistral-vibe again` | A non-retryable answer from the token endpoint, for example `invalid_grant` | `/login`; if the code is `4xx`, retrying the same credential cannot help | B-10 |
| Sign-in says `Vibe workspace discovery failed (HTTP <code>)` | `GET /users/me/workspaces` failed during login | Check the code; `5xx` is upstream, `401` is the fresh id token | B-8 |

The `API allowance used` clause in `status` is the drift guard. It must stay
flat while turns are billed to the seat; see [../billing.md](../billing.md) for
how the bucket is chosen and how to cross-check it with the budget endpoint.

### Refresh failure after a 520

A Cloudflare `520` is an origin error, not a client error. The sequence that
matters:

| Stage | Behavior |
|---|---|
| First attempt | The token request is sent |
| `5xx`, `429` or a network error | The request is retried, up to three attempts in total |
| Waits between attempts | 400 ms after the first failure, then 800 ms (`400 × 2^attempt`), unless the server sent `Retry-After` |
| `Retry-After` | Honoured in seconds or as an HTTP date, capped at 5 seconds so a block is not extended blindly |
| `4xx` | Returned at once; a bad refresh token is not retried |
| Success | The new id token is stored; the rotated refresh token replaces the old one |
| Failure after rotation | The old refresh token is already invalid and the new one was never received |

No client can recover the last case: the only remedy is one `/login` when the
endpoint is healthy again (B-10). The retries exist so a transient `520` does
not turn into a five-minute credential block. OIDC discovery is cached for an
hour and follows the same retry rule, so a discovery outage does not repeat on
every call.

## Credential blocks

OMP stores provider blocks in its own database. Inspect the rows:

```sh
sqlite3 "$HOME/.omp/agent/agent.db" \
  "select provider_key, block_scope, blocked_until_ms from auth_credential_blocks"
```

```powershell
sqlite3 "$env:USERPROFILE\.omp\agent\agent.db" `
  "select provider_key, block_scope, blocked_until_ms from auth_credential_blocks"
```

| Column | Meaning |
|---|---|
| `provider_key` | `mistral-vibe` for this provider |
| `block_scope` | `oauth-refresh-failure` for a block created by a failed refresh |
| `blocked_until_ms` | Epoch milliseconds; the provider is served `No API key found` until then |

`blocked_until_ms` is an absolute time, so compare it with the current epoch
milliseconds rather than with a duration. Add `where provider_key =
'mistral-vibe'` to narrow the listing.

Clearing a block is a local operation and does not repair a credential:

```sh
sqlite3 "$HOME/.omp/agent/agent.db" \
  "delete from auth_credential_blocks where provider_key = 'mistral-vibe'"
```

On Windows, substitute the path form from the inspection block above. An
invalid refresh token stays invalid, so the next refresh throws again and a new
block is written. Clear a block only to test whether the block was the whole
problem; otherwise sign in again.

## Timeouts

Two unrelated deadlines bound a session, and confusing them sends the
investigation in the wrong direction.

| Deadline | Where | Default | What it bounds |
|---|---|---|---|
| Plugin request deadline | `MISTRAL_VIBE_HTTP_TIMEOUT_MS` | 15 000 ms | Login, refresh, quota, tenant discovery and doctor probes; each is one outbound request |
| Stream watchdog | `providers.streamIdleTimeoutSeconds` (O-13) | `-1`, meaning provider and environment defaults | How long a chat stream may stay silent before OMP aborts it |

A plugin call that hangs past its deadline fails as if the network were down:
`doctor` prints `unreachable`, a login prints a sign-in failure, and the quota
command falls back to its cache. Nothing waits indefinitely.

Lower the deadline only for a fast local endpoint. Tenant discovery and token
refresh cross the public internet; a value below a few seconds turns a slow
connection into a login failure. Raise it for a slow corporate proxy.

Chat turns are not bounded by the plugin deadline. They are bounded by OMP's
stream watchdog, which is the next section.

## Retries and rotation

| Event | Retried | Why |
|---|---|---|
| `5xx` on the token endpoint | Yes | Transient origin or edge failure |
| `429` on the token endpoint | Yes | Throttling, expected to clear |
| Network error or deadline on the token endpoint | Yes | Dropped socket |
| `4xx` on the token endpoint | No | `invalid_grant` and friends cannot succeed on a retry |
| `5xx` on a chat turn | No plugin-level retry | The host decides; see Idle timeout below |
| Chat turn with a stale id token | Refreshed first | The access token lives about 15 minutes (B-9) |

The chat path has no retry of its own. A failed turn is retried by OMP or by the
operator, and a retry after a refresh failure lands in the credential-block
window. The credential lifecycle, the rotation rule and the budget endpoint are
documented together in [../billing.md](../billing.md).

## Idle timeout

OMP aborts a request when a model stream stays silent past its watchdog. The
provider cannot change this: extensions cannot write settings (O-13). A long
silence therefore ends as an aborted attempt rather than as a slow answer.

| Surface | Name | Meaning |
|---|---|---|
| Setting | `providers.streamIdleTimeoutSeconds` | Seconds a stream may stay silent between events; `-1` uses provider and environment defaults, `0` disables the watchdog |
| Environment | `PI_STREAM_IDLE_TIMEOUT_MS` | The same limit in milliseconds |
| Environment | `PI_OPENAI_STREAM_IDLE_TIMEOUT_MS` | The OpenAI-specific override |

Recommendation: set an explicit value while diagnosing, so a hang becomes a
retry in two minutes.

```sh
omp config set providers.streamIdleTimeoutSeconds 120
```

```powershell
$env:PI_STREAM_IDLE_TIMEOUT_MS = "120000"
```

```sh
export PI_STREAM_IDLE_TIMEOUT_MS=120000
```

Open: the effective watchdog under `-1` is not recorded (Q-6). A fixed default
is needed before a guide can name one; `120` seconds is safe either way. Check
the current value with `omp config get providers.streamIdleTimeoutSeconds`.

## Request-shape failures

| Symptom | Cause | Action | Evidence |
|---|---|---|---|
| `422` with `loc ["body","store"]` | OMP added `store: false` because the host is not a known provider host; the API forbids unknown keys | Keep `compat.supportsStore: false` on every model; never "restore" the field | P-3, P-4, F-4 |
| `422` with `loc ["body","thinking"]` | A `thinking` field reached the API; Mistral's field is `reasoning_effort` | Keep the request hook's `delete shaped.thinking`; check `compat.thinkingFormat: "openai"` | P-3, R-6 |
| `422 extra_forbidden` naming `reasoning_content` | OMP replayed OpenAI's `reasoning_content` in an assistant message; Mistral's schema has no such field | The request shaper deletes it on every call; confirm the hook ran and no proxy re-added it | P-22 |
| `422` after pointing `MISTRAL_VIBE_BASE` at a proxy | A proxy re-serialized the body and added fields | Log the body at the proxy; compare with the captured CLI body | P-2, P-4 |
| `422` naming `reasoning_effort` | A level the model does not accept reached the API | The provider clamps to the nearest accepted level; if it still fails, the model's ladder is wrong in `CATALOG` | R-1, R-7 |
| A request without `temperature` | The request hook did not run, or a proxy rewrote the body | Inspect the capture; the CLI sends `temperature: 1` | P-5 |

`store`, `thinking` and `reasoning_content` are the three body fields measured
to fail this way (P-3, P-22). All three are controlled by the provider, so a
`422` on any of them means the request did not pass through this provider's
compat and shaping path.

## Model catalogue problems

| Symptom | Cause | Action | Evidence |
|---|---|---|---|
| The model detail says "free" for a paid id | Every `cost` rate is zero | Give the model its list prices in `CATALOG` | M-2, F-7 |
| The model detail shows a price for the free tier | The free id has non-zero rates | The free tier is the one id that must stay at zero | M-3 |
| Thinking text is missing in the TUI and under `--print-thoughts` | `compat.mistralReasoningContentParts` is absent or false | Set it on every model; it is the only switch that parses typed thinking parts | P-14, F-5 |
| Thinking appears for part of the answer only | A host that expects a string in `delta.content` drops the mixed list that closes reasoning and starts the text | Accept both a list and a string; the stream moves through three phases | P-23 |
| The thinking picker offers a level the model rejects | `thinking.effortMap` does not cover OMP's ladder | Map wider levels to accepted ones; the request hook clamps as well | O-3, R-7 |
| `off` still produces reasoning | The model has no `none` level, so `off` omits `reasoning_effort` and the server default applies | Expected for Large 4, whose default is `high` | R-2 |
| A model disappears from `omp models` | The id is missing from `CATALOG`, or the plugin is not linked | Re-link and restart | O-1, O-9 |

Catalogue rows are static: `discoverModels` and `fetchDynamicModels` never ran
for an extension provider in 19.4.1 (O-9), so the six models are exactly what
`CATALOG` lists.

## Stream and latency problems

| Symptom | Cause | Action | Evidence |
|---|---|---|---|
| The turn hangs with no output, then aborts | The upstream stayed silent past the watchdog | Capture with timing; lower the idle limit to force an earlier retry | O-13, F-6 |
| Output stops mid-answer and never resumes | A stalled connection, not a slow model | Capture: one long gap is a stall, evenly spaced small gaps are generation | P-15, F-6 |
| `Decompression error: BrotliDecompressionError`, while the answer still arrives | Observed once on a proxied turn with no `content-encoding` upstream | Retry if output stops; use the direct base for production; record the proxy log if it repeats | F-9, Q-7 |
| Every turn is slow but completes | Large prompt, cold prefix cache, or a long reasoning phase | Compare the gap profile; check whether the turn contains many `secondary_call`s | P-9, P-16 |
| Slowness after a restart or a reconnect | A new process starts a new `x-affinity`, so the cached prefix is not carried over | Expected; `prompt_cache_key` carries the session, but affinity cannot follow it | P-16, P-18, O-20 |
| A turn is slow only when a tool runs | Each tool round trip is another model call, logged as `secondary_call` | Count the calls; latency is per call, not per turn | P-9 |

### Reading the gap profile

A healthy live turn delivered chunks 2–26 ms apart, and the stream carried no
`content-encoding` (P-15). That is the baseline:

| Profile | Reading |
|---|---|
| Uniform small gaps | The model is generating; nothing is buffering |
| A single gap near the watchdog | A stall or an upstream silence, not slowness |
| Gaps of tens of milliseconds throughout | A larger model or a heavier turn; compare against the baseline before calling it a fault |
| No `stream` rows at all | The proxy is in mock mode, or the response was not SSE |

Timing says nothing about caching. The closing chunk reports
`prompt_tokens_details.cached_tokens` and
`completion_tokens_details.reasoning_tokens` (P-19); a repeated prefix with
`cached_tokens` at zero is a cache miss, which is a cost question rather than a
latency one. The cache was confirmed on a two-turn session: the second turn read
11 264 cached input tokens against 266 fresh ones (P-21).

## Capturing evidence

The full reference is [capture-proxy.md](capture-proxy.md); the short procedure
for a fault is:

1. Start the proxy in forward mode with timing enabled.
2. Point OMP at it and restart OMP so the provider re-registers.
3. Reproduce exactly one turn.
4. Read the request row, the upstream row, the stream-open row and the timing
   rows for that turn.
5. Stop the proxy, unset the variable, and restart OMP to return to the default
   endpoint.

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

```powershell
$env:MISTRAL_VIBE_BASE = "http://127.0.0.1:8899/v1"
```

```sh
export MISTRAL_VIBE_BASE=http://127.0.0.1:8899/v1
```

Capture logs are gitignored and must stay local. They contain headers, prompt
roles and, with timing plus `CAPTURE_SSE`, answer text. Credentials and tenant
ids never appear.

## Collect this before reporting

| Item | Why it is needed |
|---|---|
| OMP version and platform | The extension surface changes between OMP releases (O-14) |
| Plugin version from `omp plugin list` | Separates a code fault from a stale checkout |
| `/mistral-vibe status` and `/mistral-vibe doctor` output | Endpoint, credential presence, both probe codes and reasons |
| The exact error text, verbatim | Every table above keys on the text |
| Whether `MISTRAL_VIBE_BASE` or a proxy was set | Explains shape drift and mock answers |
| The turn shape: streaming answer, tool round trip, or compaction | A `secondary_call` has different metadata and timing (P-9, S-3) |
| `auth_credential_blocks` rows for `mistral-vibe`, with the scope and the block time | Distinguishes a block from a dead token (B-11) |
| Budget meters before and after one turn, percent only | Proves which allowance moved (B-3, B-4) |
| Capture rows for the failing turn: request headers, upstream status, timing summary | The only evidence of what was actually sent |
| The effective `providers.streamIdleTimeoutSeconds` value | Separates a stream abort from a slow model (O-13) |

## Redaction rules

| Never include | Instead |
|---|---|
| The `Authorization` value, the id token, the refresh token | `Bearer <id token>`; the proxy already logs a length only |
| `x-external-organization-id`, `x-external-workspace-id` | `<org id>`, `<workspace id>`; the proxy already writes `<redacted>` |
| A full OMP session id | The eight-character prefix that `status` prints, or `<session id>` |
| Account email, `sub` claim, workspace names | Drop them; they are not diagnostic |
| Absolute local paths | `<checkout>`, `<home>` |
| `CAPTURE_SSE` log excerpts | Nothing: they carry prompt and answer text |
| Credential-store rows from `agent.db` | Only the `auth_credential_blocks` columns above |

An incident report should be reproducible from the redacted items alone: a
maintainer must be able to tell which row of which table applied, without ever
holding the credential.
