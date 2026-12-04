# Billing: the Vibe seat versus the API allowance

`api.mistral.ai` bills a chat request against one of two allowances: the
account's Vibe seat subscription (`vibe_budget`) or its API allowance
(`api_budget`, the account's API credit). Which one applies is decided by the
request itself, not by the client that sends it (B-6). This document states the
measured decision rule, the client shape that selects the seat, the endpoint
that reports both meters, the credential lifecycle behind it, and the loop a
maintainer runs to confirm that a build still lands on the seat.

The provider registers as `mistral-vibe`, so OMP addresses its models as
`mistral-vibe/<wire id>`. Evidence IDs refer to [findings.md](findings.md), the
ledger that records how each statement was established and how confident it is.
The wire contract is in [protocol/requests.md](protocol/requests.md), prices in
[pricing.md](pricing.md), outages and credential blocks in
[guides/diagnostics.md](guides/diagnostics.md), and the capture tool in
[guides/capture-proxy.md](guides/capture-proxy.md). Captures were taken against
Mistral Vibe CLI 3.2.0 and OMP 19.4.1.

## 1. Why the request shape decides the bucket

The API answers two independent questions about a chat request. The first is
authentication: is the bearer a credential the account can act with, and does
the request name the tenant it acts for? The second is attribution: which
allowance pays for the turn? The first question is visible as a status code.
The second is visible only in the meters, which is why every statement in this
section is a before-and-after reading of `GET /v1/billing/budget` (§3).

The bearer is the account's OIDC id token, not an API key (B-1). On its own it
is rejected as `401 Invalid API Key` (B-2), while `GET /v1/models` returns 200
with that token once the tenant headers are present (B-1) — the credential is
valid and the request is still refused, so authentication is not only about the
bearer. Adding `x-external-organization-id` and `x-external-workspace-id`
completes the authenticated request (B-3). What that request is billed to is a
further decision, taken on the client identity the request claims.

A Vibe **API key** is a second valid bearer. It reaches `/v1/models`,
`/billing/budget`, and `/billing/subscription` without tenant headers, but a
chat request with the key alone is an API client and drew
`402 billing_api_budget_exhausted` once the API allowance was spent. The same
key plus the Vibe shape returned `200` and moved only `vibe_budget` (B-15,
B-16). The shape, not the credential type, is the switch.

Three cases were measured on a live account, reading both meters around the
turn:

| # | Request carries | Result | Meter |
|---|---|---|---|
| 1 | `authorization: Bearer <id token>` only | `401 Invalid API Key` | none |
| 2 | the id token and both tenant headers | `200` while the allowance lasts; `402` once it is spent | `api_budget` |
| 3 | the id token, both tenant headers, and the Vibe client shape (§2) | `200` | `vibe_budget` |

Cases 2 and 3 differ only in the client shape: same token, same tenant, same
endpoint, different allowance (B-4, B-6). Case 1 shows that the bearer is not
enough on its own; case 2 shows that the tenant headers are not sufficient to
reach the seat. The consequence in the ledger is direct: the metadata, the user
agent and `x-affinity` are billing-critical and must not be "cleaned up".

### What a 402 means

A `402` is not one condition. The body's `message` and `code` fields name it,
and the two codes this provider can meet are:

| Code | Message | Condition | What it implies here |
|---|---|---|---|
| `2303` | `API budget exhausted.` | included monthly API usage is spent and pay-as-you-go is not enabled | the turn was billed to the API allowance: usually a lost client shape (F-3), sometimes an account that spent its API allowance elsewhere |
| `2304` | `Vibe budget exhausted.` | the Vibe budget included in the plan is spent | the shape worked and the seat is spent; wait for the seat reset (B-12) |

The ledger captured the first case as a `402` whose body identified
`billing_api_budget_exhausted` (B-3); the numeric codes, their messages and
their conditions come from Mistral's error glossary, which is documentation
rather than a capture in this repository. A `2303` is therefore not proof of a
regression on its own: read the meter in §3 before changing the request. A
`2303` on a seat that should have credit is the signature in F-3. Other `402`
codes cover credits, payment failures and spending limits; they are outside
this provider's control and are not enumerated here.

### Vendor policy and account risk

Mistral's 24 November 2026 notice said third-party harness usage would count
against the API allowance from 1 December 2026 (B-7, documented). The measured
shape is what kept traffic on the seat at capture time, and it remains a
measured behaviour rather than a contractual right: C-6 records the notice as a
vendor-policy risk, and Q-2 keeps it open. An account holder who runs a
third-party harness carries that risk. The provider reproduces the captured CLI
shape and cannot prevent the vendor from changing the attribution rule. The
meters in §3 and the loop in §5 exist so such a change becomes visible on the
first turn after it happens.

Two limits of the evidence are worth keeping in view. The ledger records the
shape as a unit: no per-field ablation was run, so no single element of §2 can
be called optional on the strength of a measurement. And the mechanism by which
the server attributes a request is not observable from the client; only the
meter that moves is. Whether the shape stays sufficient is Q-2 in
[findings.md](findings.md), section 9.

## 2. The client shape that selects the seat

The shape is four elements, sent together with the tenant headers that
authenticate the request (B-5):

| Element | Value | Set by |
|---|---|---|
| `user-agent` | `mistral-client-python/Mistral-Vibe/<version>` | the provider `headers` function, `extensions/lib/provider.ts` |
| `x-affinity` | one UUID per OMP process, stable for its lifetime | module-level `SESSION_ID`, `extensions/lib/provider.ts` |
| `metadata.client_name` | `vibe_client` | `vibeMetadata()`, `extensions/lib/provider.ts` |
| `metadata.call_source` | `vibe_code` | `vibeMetadata()`, `extensions/lib/provider.ts` |
| `x-external-organization-id`, `x-external-workspace-id` | the organization and workspace the seat bills | `planHeaders()`, inside the same header function |

`<version>` is `3.2.0` unless `MISTRAL_VIBE_VERSION` overrides it; the same
value is used in `user-agent`, `agent_version`, `client_version` and `version`.
The override exists so a build can track a newer CLI.

The tenant pair is the one element that changes at runtime. OMP 19.4.1 resolves
a provider `headers` function on every request (O-20), and the provider returns
`planHeaders()` from it, so a sign-in that discovers a tenant updates the next
turn with no restart; Q-5 is closed by that mechanism. The function receives no
request context, so `x-affinity` still cannot follow the session and the
session travels in `prompt_cache_key` instead (P-18, Q-1).

The metadata block carries more than these two fields. Its complete captured
form, its per-call fields (`session_id`, `message_id`, `call_type`) and the
rules for rewriting them are in [protocol/requests.md](protocol/requests.md);
this document does not restate the block. Per-call rewriting happens in
`shapeRequestBody()` (`extensions/lib/request.ts`): `compat.extraBody` is
merged into every request unchanged, so the turn fields are derived from the
transcript as each request leaves (S-3).

`x-session-id` is added by OMP itself and Mistral ignores it (P-6). It is
neither part of the shape nor a substitute for any element of it; the provider
neither sets it nor depends on it, and removing it left a captured answer
unchanged (P-6).

### What must not be cleaned up

- `vibeMetadata()` and the header function in `createPlanProvider()` are
  billing-critical. Removing the metadata, the user agent or `x-affinity` moves
  the turn to the API allowance (B-4, F-3).
- `metadata.client_name` has a second role: `shapeRequestBody()` recognises its
  own requests by `client_name === "vibe_client"`. Removing it stops the
  per-call rewrite of `message_id` and `call_type` as well as the billing
  shape.
- The tenant headers come from the tenant cache, read on every request through
  `planHeaders()`. A cache that is missing or unreadable yields no
  `x-external-*` pair at all, and the turn answers `401` (B-2). A sign-in
  rewrites the cache and the next request picks it up (O-20).
- `x-affinity` cannot follow the session in OMP. The CLI uses its session uuid
  for `x-affinity` (P-7); this provider uses one uuid per process and sends
  `prompt_cache_key = <session id>` instead (P-18). A harness whose header
  function receives request context should use the session id, as the CLI
  does; see [guides/porting.md](guides/porting.md).

## 3. The budget endpoint

Both meters come from one request:

```http
GET https://api.mistral.ai/v1/billing/budget
authorization: Bearer <id token>
x-external-organization-id: <org id>
x-external-workspace-id: <workspace id>
accept: application/json
```

A redacted `200` response, with the values one captured account reported (no
token, no ids):

```json
{
  "vibe_budget": {
    "usage_percentage": 15.52,
    "initial_budget": 150.0,
    "currency": "USD",
    "reset_at": "2027-01-01T00:00:00Z",
    "payg_enabled": false
  },
  "api_budget": {
    "usage_percentage": 100.0,
    "initial_budget": 15.0
  }
}
```

The API meter reads 100.0 in that capture because the account had already spent
its API credit (B-3). The two meters are independent: one turn moves one of
them.

### Fields the provider reads

| Field | Type | Meaning | Read as |
|---|---|---|---|
| `vibe_budget.usage_percentage` | number | seat consumption, percent of `initial_budget` | `usedPercent`; the only required field |
| `vibe_budget.initial_budget` | number | seat allowance for the period | `budget`, default `0` |
| `vibe_budget.currency` | string | ISO 4217 code for the amounts | `currency`; selects the symbol, default `USD` |
| `vibe_budget.reset_at` | string | ISO 8601 reset timestamp | `resetAt`; printed as `yyyy/mm/dd` |
| `vibe_budget.payg_enabled` | boolean | pay-as-you-go enabled on the account | `payg`; cached, printed by no verb |
| `api_budget.usage_percentage` | number | API allowance consumption, percent | `apiUsedPercent`, optional |
| `api_budget.initial_budget` | number | API allowance | `apiBudget`, optional |

`currency` is not cosmetic: the command formats `usage_percentage ×
initial_budget / 100` in that currency, with a fixed `en-US` locale and a
narrow symbol, so a non-dollar meter does not render as dollars. `payg_enabled`
is read and cached so that a later verb can report it; no current output prints
it. The exact formats are in [guides/commands.md](guides/commands.md).

A response without a numeric `vibe_budget.usage_percentage`, a non-2xx status or
a network error yields no update: `refreshQuota()` returns `undefined`, the
previous cache stays in place, and the login or refresh that triggered the
fetch still succeeds. A missing tenant short-circuits the call before any
request is made, so the meters stay unknown until a tenant is cached or
discovered. The GET itself is bounded by the plugin deadline (§4), 15 seconds
by default. The meters are a convenience, never a precondition for a turn.

### Reset semantics

The seat meter carries `reset_at`; the API meter carried only
`usage_percentage` and `initial_budget`, so only the seat reset is captured, and
the monthly reset of the API allowance is documented rather than measured
(B-12). Both allowances reset on the first of the month; the quota line names
the seat date and the API clause names none. `/mistral-vibe` prints the reset as
`yyyy/mm/dd`, the date part of the timestamp as sent, or `unknown` when the
field is absent.

### How the meters are cached and refreshed

The provider caches rather than polls. `refreshQuota()` issues the request at
three moments:

| Moment | Code path |
|---|---|
| Sign-in, after the device grant and tenant discovery | `loginPlan()` |
| Every successful token refresh | `refreshPlan()` |
| `/mistral-vibe`, `/mistral-vibe quota`, `/mistral-vibe status` | `liveQuota()`, through `modelRegistry.getApiKeyForProvider("mistral-vibe")` |

The command path fetches live when OMP can hand over the credential and falls
back to the cache otherwise. The cache is `~/.omp/mistral-vibe-quota.json`
(mode `0600`, no token); `MISTRAL_VIBE_QUOTA` overrides the path. The line gains
`Measured <n> minutes ago; run /mistral-vibe quota to refresh.` when the cached
reading is older than 30 minutes.

Command output formats and every verb are specified in
[guides/commands.md](guides/commands.md). In short: `/mistral-vibe` prints
`$<used>/<budget> (<pct>% used) | Resets on <yyyy/mm/dd>`, and
`/mistral-vibe status` adds the API guard clause, `API allowance used <pct>%`
followed by ` of <budget>` when the API allowance is known. That clause is the
cheap drift detector: it must stay flat across turns.

### curl recipe

```bash
curl -sS https://api.mistral.ai/v1/billing/budget \
  -H "Authorization: Bearer <id token>" \
  -H "x-external-organization-id: <org id>" \
  -H "x-external-workspace-id: <workspace id>" \
  -H "accept: application/json"
```

Omitting either tenant header turns this into the `401` case (§1). The provider
sends the bearer and both tenant headers on this request; none of the client
shape is involved, because this is not a chat request. The provider surfaces
the API meter only through `/mistral-vibe status`; the curl above is the direct
read. A `402` here is a billing condition on the organization, not evidence
about a turn: the ledger's `402` reading comes from a chat completion (B-3), so
read the `code` (§1) before drawing a conclusion about the request shape.

With a Vibe API key, neither tenant header is needed:

```bash
curl -sS https://api.mistral.ai/v1/billing/budget \
  -H "Authorization: Bearer <Vibe API key>" \
  -H "accept: application/json"
```

The same request with a key returns both meters; `/billing/subscription` returns
`plan_name`, `payg_enabled`, `vibe_payg_enabled` and `enterprise`.

## 4. Credential lifecycle

### The id token is the bearer

OMP stores the credential with `access`, which is the OIDC id token itself,
`refresh`, and `expires` in epoch milliseconds, plus the tenant discovered at
sign-in. The id token is not exchanged for an API key — it is the value the
API accepts as the bearer (B-1), and only alongside the tenant headers (B-2).
Sign-in uses the CLI's public OIDC client, so the token is the same kind the CLI
holds (B-8); client settings and endpoints live in
`extensions/lib/device-auth.ts`, and the sign-in procedure in
[guides/install.md](guides/install.md).

### The API-key credential

The login dialog's **Use an API key** option stores the pasted Vibe key in the
same OMP OAuth credential, with `mode: "api_key"` and no refresh token. The
provider's `getApiKey()` returns `credential.access`; `refreshPlan()` returns the
credential unchanged instead of calling the token endpoint. No tenant is needed:
the key reads `/billing/budget` and `/billing/subscription` with the bearer
alone, and the quota cache is warmed without `x-external-*` headers.

A Vibe key is not automatically a seat credential. The API decides by request
shape (B-4, B-6): the same key without the Vibe client shape returned
`402 billing_api_budget_exhausted`, while the shaped request returned `200` and
moved only `vibe_budget` (B-15, B-16). Therefore the key path uses the same
`vibeMetadata()` and headers as the browser path; the key is only the bearer.

The same key works in Free mode, on a paid plan, and with pay-as-you-go enabled.
Vibe Code spends the Vibe allowance before pay-as-you-go. The included monthly
usage has two separate allowances, one for Vibe usage and one for API usage; a
key used by another API client normally draws the latter, which is why the
provider's shape is billing-critical.

### The provider id is the credential key

OMP keys a stored credential by the exact provider id (O-15). A build that
registers `mistral-vibe` therefore does not read a credential written under the
older id `vibe`, and no supported read path migrates one: after installing such
a build, one `/login` is required before a turn can be served. The old row is
harmless and simply unread. The same rule applies to any future rename, which
is one more reason the id is not a cosmetic string; see
[guides/install.md](guides/install.md) for the upgrade sequence.

### A fifteen-minute life

The id token lives about fifteen minutes (B-9). `expires` is the token's `exp`
claim in milliseconds, falling back to `Date.now() + expires_in` when the claim
cannot be read. OMP compares `expires` with the current time and calls the
provider's `refreshToken` when the credential is due; the provider does not
schedule a refresh of its own. A successful refresh re-reads the budget meters
(§3) and rewrites the tenant cache, discovering the tenant only when the stored
credential has none.

### Rotation

Mistral rotates the refresh token on every successful refresh (B-10).
`refreshPlan()` adopts the new value when the response carries one and keeps
the stored value when it does not, so the pair in OMP's store is always the
pair from the last successful exchange.

### The lost rotation

If the token endpoint rotates the refresh token and the response never reaches
the client — a dropped socket, a Cloudflare 520 applied after the origin
committed the rotation — the stored refresh token is already invalid and its
replacement was never delivered (B-10). This was reproduced during a
token-endpoint 520 while the chat endpoint stayed healthy. No client-side
recovery exists: the next refresh is rejected, the provider's message names the
remedy, and OMP records a block.

```text
Vibe plan refresh failed (HTTP <status>) — run /login mistral-vibe again
```

### OMP's five-minute credential block

Any throw from `refreshToken` makes OMP block the provider for five minutes
(B-11). While the block is active, OMP answers `No API key found for
mistral-vibe` without calling Mistral. The row lives in `auth_credential_blocks`
in `~/.omp/agent/agent.db`, with `block_scope = "oauth-refresh-failure"`:

```bash
sqlite3 ~/.omp/agent/agent.db \
  "select provider_key, block_scope, blocked_until_ms from auth_credential_blocks"
```

A login that replaces the credential clears the block early; otherwise it lapses
on its own. Deleting the row removes the block, not the cause: an invalid
refresh token stays invalid and the next refresh blocks again. The full
inspection and recovery procedure is in
[guides/diagnostics.md](guides/diagnostics.md).

### Retry policy

`tokenRequest()` in `extensions/lib/plan.ts` makes three attempts in total on
the token POST. A response is returned to the caller at once when its status is
below 500 and is not 429; a 5xx, a 429, or a thrown fetch (network error, reset
socket) consumes an attempt. Between attempts the loop waits
`400 ms × 2**attempt`, so 400 ms and then 800 ms, unless the failing response
carried `Retry-After`. That header is honoured in both forms the HTTP
specification allows, delay-seconds and an HTTP date, and capped at 5000 ms so
a large or mistaken value cannot extend a wait indefinitely. A 4xx is
never retried, so a rejected grant fails at once. After the third failure the
loop throws the last error, which becomes the block above.

Two details matter when reading a failure. The loop checks the caller's signal
before each attempt and throws `token request cancelled` when OMP has already
given up. And discovery is retried too: `oidcEndpoints()` applies the same
5xx/429/network test to `/.well-known/openid-configuration`, with the same
400 ms and 800 ms waits, and caches the result for one hour per issuer before
the token POST runs. A refresh aborted mid-attempt still consumes the attempt,
because an aborted fetch surfaces as a thrown fetch.

Mistral documents `429` as a rate-limit or capacity condition carrying
`Retry-After` and the `x-ratelimit-*` headers, with codes `1300` (rate limit)
and `3505`/`3801` (capacity), and notes that a monthly limit or a limit of `0`
does not clear by retrying, so the loop's two retries suit the transient kind
and cannot fix a spent limit.

### Deadlines

Every outbound request the plugin makes is bounded by
`MISTRAL_VIBE_HTTP_TIMEOUT_MS`, 15000 milliseconds by default. The deadline is
combined with the caller's signal through `AbortSignal.any`, so OMP's abort and
the process deadline both apply and whichever fires first wins. The bound
covers the OIDC discovery GET, each device-authorization and poll POST, the
token POST, tenant discovery, the budget GET, and both doctor probes: a dead
socket fails the login, the refresh or the probe instead of holding the
session.

Chat completions are outside that bound. The provider does not own the chat
transport, and a stalled stream is OMP's watchdog to abort (O-13). The two
settings are independent: the plugin deadline can never abort a turn.

### The remedy

One `/login` (or `omp login mistral-vibe`) is the whole remedy for a lost
rotation: it runs the device grant again, stores a new id token and refresh
token, discovers the tenant, refreshes the meters, and replaces the credential
OMP had blocked (B-11, F-2). A pre-emptive login is not required: the retry loop
absorbs a transient token-endpoint error, and a rotation that completed with a
delivered response needs nothing.

## 5. Verification loop

Run this after changing anything in §2 or §6, after an OMP upgrade, after a
rename of the provider id, and after any vendor notice that touches billing. It
costs one short turn and confirms which meter moved.

1. **Read the baseline.** Use the curl recipe in §3, or
   `/mistral-vibe status`, which prints the seat percentage and the API guard.
   Record `vibe_budget.usage_percentage` and `api_budget.usage_percentage`.
2. **Capture one turn.** Start the capture proxy in forward mode in a second
   shell and point the provider at it:

   ```bash
   CAPTURE_UPSTREAM=https://api.mistral.ai CAPTURE_LOG=capture.log \
     bun scripts/capture-proxy.ts
   ```

   ```bash
   MISTRAL_VIBE_BASE=http://127.0.0.1:8899/v1 omp -p 'reply ok' \
     --model mistral-vibe/mistral-large-4-0
   ```

3. **Read the captured request.** The proxy records `authorization` as
   `Bearer len=<n>`, so the log can be read and shared without the token. Check
   the four shape elements and both tenant headers (§2), and that the body's
   `metadata` still carries `client_name` and `call_source`.
4. **Read the meters again**, with the same credential as step 1.
5. **Clean up.** Unset `MISTRAL_VIBE_BASE`, stop the proxy, and delete the log.
   Restart OMP before the next real turn: the base URL is fixed when the
   provider registers, so it does not follow the environment mid-process.
   `capture.log` is git-ignored; `CAPTURE_SSE` additionally records response
   text and must stay local.

| Observation | Reading |
|---|---|
| `vibe_budget` rises, `api_budget` unchanged | the shape is intact; the turn billed the seat (B-4) |
| `vibe_budget` unchanged, `api_budget` rises | the shape was lost or altered; the turn billed the API allowance (B-3, F-3) |
| `401` in the capture | tenant headers absent (B-2), usually a missing tenant cache |
| `402` with code `2303` | the API allowance is spent (B-3); see §1 for the two readings |
| `402` with code `2304` | the seat is spent (B-12); the shape is working |

**Removing the shape spends API credit.** A capture that shows the tenant
headers but not the client shape is not a hypothesis: that request already
billed `api_budget`, and once the allowance is spent every such request answers
`402` while valid, seat-funded turns keep working (B-3, F-3). Do not verify by
deleting a shape element against an account whose API credit is not expendable.
Compare a capture against §2 instead, or use the proxy's mock mode, which
answers requests itself and forwards nothing.

Both fractions are printed with two decimals. Compare them as returned: if the
seat delta is too small to read, repeat the turn, and treat any movement on the
API meter as a failure regardless of the seat figure.

## 6. Privacy mode and the billing block

`MISTRAL_VIBE_PRIVACY=strict` makes `shapeRequestBody()` delete four metadata
fields — `os`, `arch`, `os_version`, `terminal_emulator` — and nothing else
(`MACHINE_FIELDS` in `extensions/lib/request.ts`). The billing block stays in
place: `client_name`, `client_version`, `call_source`, `agent_entrypoint`,
`host_kind`, `session_id`, `message_id` and `call_type` remain, as do the user
agent, `x-affinity` and the tenant headers (B-13).

| Element | `full` (default) | `strict` |
|---|---|---|
| `os`, `arch`, `os_version`, `terminal_emulator` | sent | dropped |
| `client_name`, `client_version`, `call_source` | sent | sent |
| `session_id`, `message_id`, `call_type`, `host_kind` | sent | sent |
| `user-agent`, `x-affinity`, tenant headers | sent | sent |

Strict mode is not anonymity: `session_id` and `message_id` still identify the
session, and OMP's own `x-session-id` (P-6) still goes out, because the host
adds that header rather than the provider. Seat preservation under strict mode
follows from the shape that remains rather than from a separate budget
measurement (B-13); a maintainer who edits the strip list should re-run §5
rather than assume it.

Telemetry is separate from the metadata block, which is a common misreading.
The CLI defaults its own `enable_telemetry` to true and treats telemetry as a
local CLI feature, independent of the request `metadata` block; this plugin
sends no telemetry of any kind (C-1). The metadata block is not analytics and
must not be deleted to turn telemetry off: those fields are the billing shape
(§2), and removing them moves the turn to the API allowance (B-3, B-4). A
harness that offers privacy controls should apply them to its own telemetry,
not to this block.

## 7. Operations

| Symptom | Cause | Action |
|---|---|---|
| `401 Invalid API Key` although a credential is stored | the tenant cache is missing or unreadable, so the header function sends no `x-external-*` pair (B-2, O-20) | `/login` rewrites the cache and the next request uses it; confirm with `/mistral-vibe doctor` |
| `402` with code `2303` on a turn that used to work | the request carried the tenant headers but not the Vibe client shape, so it billed the API allowance (B-3, F-3) — or the account's API allowance is spent by other traffic | restore the user agent, `x-affinity` and the metadata block (§2); compare both meters as in §5 |
| `402` with code `2304` | the seat's included usage is spent; the request shape is correct (B-12) | wait for the seat reset; nothing in the provider is broken |
| `No API key found for mistral-vibe`, self-clearing within five minutes | a refresh threw and OMP blocked the provider for `oauth-refresh-failure` (B-11, F-1) | wait for the block to lapse; confirm reachability with `/mistral-vibe doctor` before retrying |
| The same message persists past five minutes, and a login fixes it | the refresh token was rotated and the response was lost, leaving a dead token in OMP's store (B-10, F-2) | one `/login`; clearing the block row does not restore the token |
| Turns succeed but the seat meter stays flat | the shape drifted, so billing moved silently to the API allowance (B-4, B-6) | capture one turn (§5), diff it against §2, and restore what changed |
| `No API key found for mistral-vibe` immediately after an upgrade from a build that registered `vibe` | OMP keys credentials by provider id, and the old row is never read (O-15) | one `/login`; the old row can stay |

Block state, retry behavior, deadlines and the outage procedure are covered in
[guides/diagnostics.md](guides/diagnostics.md); the evidence behind each row is
in [findings.md](findings.md), section 8.
