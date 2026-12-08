# Billing: the Vibe seat and the API allowance

A Vibe account holds two independent allowances. The **Vibe seat** is the usage
included in the account's Vibe plan. The **API allowance** is the account's API
credit: included monthly API usage, then pay-as-you-go when that is enabled. A
chat turn is billed to exactly one of them, and the request decides which.

This page states the measured decision rule, the fields that select the seat, the
tenant headers, the credential lifecycle, the endpoint that reports both meters,
how to read a `402`, the vendor-policy risk, and the loop that confirms a build
still lands on the seat. It applies to the OMP extension and to the standalone
proxy; where the two differ, the difference is named.

The wire shape was captured from Vibe CLI 3.2.1 against `api.mistral.ai`.
The metadata-ablation control is dated 2026-12-04. On 2026-12-08, six live
catalogue turns through the current checkout on OMP 19.4.8 completed while
the exhausted USD 15 API meter stayed unchanged and the observed USD 150
Vibe meter increased. See the [dated evidence](evidence.md#paid-catalogue-and-billing-recheck-2026-12-08).
This repository records no credential value, account id, or tenant id.

## Two allowances

| Meter | What it pays for | Reset |
|---|---|---|
| `vibe_budget` | the usage included in the Vibe plan (the seat) | `reset_at` in the budget response; measured |
| `api_budget` | API credit: included monthly API usage, then pay-as-you-go | monthly, per vendor documentation; no reset timestamp was captured |

Both meters describe one account, and a turn moves one of them. The meters are
the only client-visible signal of attribution: the server's decision is not
observable from the request or the response.

## What selects the seat

The deciding field is `metadata.call_source`. A non-empty value routes the turn
to the Vibe seat. Without it, the API allowance is billed.

### The 2026-12-04 control

The API allowance on the test account already read 100% when the control was
run. Two chat requests were compared; they differed in whether the metadata
carried `call_source`.

| Arm | `metadata.call_source` | Response | Seat meter | API meter |
|---|---|---|---|---|
| A | absent | `402` `billing_api_budget_exhausted` | unchanged | 100% |
| B | `"vibe_code"` | `200` | rose | 100% |

Arm A could not be paid by the API allowance, which is spent. Arm B succeeded
and moved only the seat meter, so the turn was paid by the seat while the API
meter stayed where it was. This is the clearest evidence in the repository that
seat attribution depends on the metadata the client sends.

Three earlier cases, measured on the same account while building the provider,
establish the surrounding rule:

| Request carries | Result | Meter |
|---|---|---|
| the OIDC id token only | `401 Invalid API Key` | none |
| the id token and both tenant headers | `200` while the allowance lasts, `402` once spent | `api_budget` |
| the id token, both tenant headers, and the Vibe client shape | `200` | `vibe_budget` |

The last two rows differ only in the client shape: same token, same tenant, same
endpoint, different allowance.

### The client shape

| Element | Value | Where it is set |
|---|---|---|
| `user-agent` | `mistral-client-python/Mistral-Vibe/<version>` | extension header function; proxy upstream headers |
| `x-affinity` | one stable UUID per process (extension) or per conversation (proxy) | extension `provider.ts`; proxy `shape.mjs` and server |
| `metadata.client_name` | `vibe_client` | the metadata block, built once at registration in the extension and per request in the proxy |
| `metadata.call_source` | `vibe_code` | the same block |
| `x-external-organization-id`, `x-external-workspace-id` | the organization and workspace the seat bills | tenant cache, resolved per request |

`<version>` is `3.2.1` unless `MISTRAL_VIBE_VERSION` overrides it. The same value
travels in `agent_version`, `client_version` and `version`.

The metadata block carries more than these two fields. Its complete form,
including the per-call fields, belongs to [protocol.md](protocol.md).

### What must not be cleaned up

- `metadata.call_source` and `metadata.client_name` are billing-critical.
  `client_name` also guards the final payload rewrite inside this provider's
  stream wrapper; no global session request hook is registered.
- The user agent and `x-affinity` are part of the same measured shape. No
  per-field ablation was run for them, so treat them as required until a control
  removes one and the seat meter still moves.
- The tenant headers authenticate the request. Without them the API answers
  `401`; with them alone the turn bills the API allowance.
- `x-session-id` is added by the host and ignored by the API. It is neither part
  of the shape nor a substitute for any element of it.

Per-call fields (`session_id`, `message_id`, `call_type`) are rewritten as each
request leaves: in the provider stream's final payload callback for the extension,
and from the transcript in the proxy. A tool round trip keeps the message id and
reports `secondary_call`; the first call of a user turn reports `main_call`.

## Tenant headers

Both `x-external-organization-id` and `x-external-workspace-id` are required
whenever the bearer is an OIDC id token. They name the organization and
workspace the request acts for and the seat bills.

- **Discovery.** After the device grant, the client calls
  `GET {base}/users/me/workspaces?limit=100&offset=0` with the new id token. It
  picks the workspace named by `VIBE_CLI_OIDC_WORKSPACE_ID`, else the first
  workspace of the organization named by `VIBE_CLI_OIDC_ORGANIZATION_ID`, else
  the first workspace in the response.
- **Storage.** The extension binds tenant metadata to the active OMP profile,
  API endpoint, and selected credential; quota metadata also binds organization
  and workspace. Identity-suffixed files hold metadata, never tokens, under
  the active agent directory. Legacy unbound files are ignored, not migrated.
  `MISTRAL_VIBE_TENANT` and `MISTRAL_VIBE_QUOTA` override filename prefixes.
- **Per-request resolution.** Tenant headers use only the selected credential's
  explicit binding, never a last-account memo or ambient disk fallback.
  The proxy separately reads its own credential for each request.
- **Failure.** An id token without its selected tenant cannot authenticate;
  an unrelated tenant cache is not a remedy.

A Vibe API key needs no tenant headers and reads models and meters with the
bearer alone. No selected credential means no displayed meter.

## The budget endpoint

One request reports both meters:

```http
GET https://api.mistral.ai/v1/billing/budget
authorization: Bearer <id token>
x-external-organization-id: <org id>
x-external-workspace-id: <workspace id>
accept: application/json
```

A redacted reading from one account, taken while its API allowance was already
spent:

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

### Fields

| Field | Type | Meaning |
|---|---|---|
| `vibe_budget.usage_percentage` | number | seat consumption as a percentage of `initial_budget`; the only required field |
| `vibe_budget.initial_budget` | number | seat allowance for the period |
| `vibe_budget.currency` | string | ISO 4217 code used to format the amounts |
| `vibe_budget.reset_at` | string | ISO 8601 timestamp of the seat reset |
| `vibe_budget.payg_enabled` | boolean | pay-as-you-go enabled on the account |
| `api_budget.usage_percentage` | number | API allowance consumption |
| `api_budget.initial_budget` | number | API allowance |

The API meter carried only the percentage and the allowance, so only the seat
reset is captured. Both allowances reset on the first of the month; the API
reset is documented rather than measured, and the command output names no API
date.

### What the clients do with it

The extension registers a credential-scoped native usage fetcher. Startup,
turn end, and commands read the selected report from OMP's usage cache, which
owns freshness and request sharing. The independent ten-minute network poller
is removed; the pre-fix off-display polling control remains historical evidence,
not current policy. With no native surface, only exact identity-bound metadata
may be reused. No selected credential means no meter.

A response without a numeric `vibe_budget.usage_percentage`, a non-2xx status,
or a network error leaves the previous cache in place and does not fail the
login or refresh that triggered the read. Only a cache matching the selected
credential and workspace may be used; no selected access means no meter.
An API key needs no tenant, while an id token requires its own tenant.

Normalized enforced seat limits require explicit `payg === false`. PAYG true
or unknown/malformed values and API-guard counters remain metadata/notes only,
because the host has no informational-only limit flag. The thin footer remains
for monthly display; the native monthly whitelist excludes this provider.

The proxy answers `GET /v1/proxy/quota` with the same two meters, filtered to the
fields it reports, and prints a seat line from `status` and `login`.
Its `doctor` command probes `/models` and `/billing/budget` with the stored
credential and prints the status codes.

The API guard reports attribution risk; it is not a seat-blocking quota.
An exhausted API allowance can coexist with available seat budget. With PAYG
enabled, consumption above 100% can continue with billing, so it must not
automatically imply blocked-seat health. Native usage adoption must preserve
both distinctions; see [omp.md](omp.md#native-usage-and-compaction-policy).

The local pre-fix stub control recorded two adjacent `refreshQuota` calls
making two budget and two subscription requests. This is a request-count
observation, not evidence that quota reads incur billed usage.

### Reading the meters directly

```bash
curl -sS https://api.mistral.ai/v1/billing/budget \
  -H "Authorization: Bearer <id token>" \
  -H "x-external-organization-id: <org id>" \
  -H "x-external-workspace-id: <workspace id>" \
  -H "accept: application/json"
```

Omitting either tenant header turns this into the `401` case above. With a Vibe
API key, neither tenant header is needed:

```bash
curl -sS https://api.mistral.ai/v1/billing/budget \
  -H "Authorization: Bearer <Vibe API key>" \
  -H "accept: application/json"
```

The same key also reads `/billing/subscription`, which reports `plan_name`,
`payg_enabled`, `vibe_payg_enabled` and `enterprise`.

## Credential lifecycle

### Three sign-in methods

| Method | Flow | Stored credential |
|---|---|---|
| 1. Launch browser | Official console PKCE: open the approval URL, poll, exchange for an API key | A true `api_key` row; no refresh, no tenant |
| 2. Use an API key | Paste a Vibe key | A true `api_key` row; no refresh, no tenant |
| 3. Device code (experimental) | OIDC device grant: open the verification URL and enter the displayed code | An OAuth row with the id token, refresh token, and tenant |

All three are asked inside the one `mistral-vibe` login entry and replace the same
credential slot, so models, quota, and tenant state stay on one provider.

All three pass the same risk gate before any browser or network action: a prompt
that names the Mistral terms and the account risk, then a separate prompt for the
method. Only a typed `yes` accepts the risk. The host's own risk label comes from
its built-in provider catalogue and cannot be set by an
extension, so the extension sends the prompt itself.

### The API-key credential

Browser sign-in and manual paste both produce a long-lived Vibe API key. OMP
stores it as an `api_key` credential under `mistral-vibe`, not as an OAuth grant,
so no refresh token, expiry, or tenant is attached.

The key is checked before it is stored. Browser sign-in calls
`GET /v1/billing/budget` with the minted key. Manual sign-in first calls
`GET /v1/models`, then the same budget endpoint. If the response carries no
numeric `vibe_budget.usage_percentage`, the login is refused with an explanation
that the key may bill API credits instead of the seat. The proxy applies the same
budget rule before it stores the key or opens its port. A normal Studio key
authenticates but has no Vibe budget, so it is refused on both paths.

A Vibe key is not automatically a seat credential. The same key without the
client shape returned `402 billing_api_budget_exhausted`; with the shape it
returned `200` and moved only `vibe_budget`. The key is only the bearer, and both
clients use the same default shape for it.

A key credential has no tenant. The extension records an empty tenant binding
for that selected identity; the proxy keeps no tenant for a key.

### The device-grant credential

The experimental fallback stores `access` (the OIDC id token), `refresh`,
`expires` in epoch milliseconds, and the tenant discovered at sign-in. The id
token is the bearer and works only alongside the tenant headers. Sign-in uses the
CLI's public OIDC client.

The id token lives about fifteen minutes. `expires` is the token's `exp` claim
in milliseconds, falling back to `Date.now() + expires_in`. OMP compares
`expires` with the current time and calls the provider's refresh when the
credential is due; the extension schedules nothing of its own. The proxy applies
its own two-minute skew and refreshes before expiry.

### The provider id keys the credential

OMP stores a credential under the exact provider id. A build that registers
`mistral-vibe` does not read a credential written under an older id, and no
supported path migrates one: after such a change, one sign-in is required before
a turn can be served. The old row is harmless and unread. The same rule applies
to any future rename, which is why the id is not a cosmetic string.

### Refresh rotation

Mistral issues a new refresh token on every successful refresh. The old one is
spent at that moment. Both clients adopt the returned value when it is present
and keep the stored value when it is not, so the stored pair is always the pair
from the last successful exchange.

A rotation can be lost. If the token endpoint rotates the refresh token and the
response never arrives — a dropped socket, an edge error applied after the origin
committed the rotation — the stored token is already invalid and its replacement
was never delivered. This was reproduced during a token-endpoint `520` while the
chat endpoint stayed healthy. No client-side recovery exists: the next refresh
is rejected, and the remedy is one new sign-in.

```text
Vibe plan refresh failed (HTTP <status>) — run /login mistral-vibe again
```

### Tenant before refresh

A refresh token is single-use, and neither client can recover one that was spent
without a durable copy of its replacement. Each therefore protects the same
invariant at the point where it can fail:

- **Extension.** `refreshPlan()` resolves the selected credential's tenant and
  convenience quota before the single-use token POST. A tenant failure or
  cancellation during that phase aborts before spending the token. After the
  POST starts, the server may rotate before a timeout or abort reaches the
  client. The extension still honors cancellation while reading the response;
  if that discards the successor, OMP has nothing to persist and one new login
  is required. No asynchronous validation follows a successful return.
- **Proxy.** The refresh runs under a file lock with in-process single-flight.
  It writes the rotated pair atomically first, then resolves the tenant with the
  new id token and rewrites the record. A tenant lookup that fails after the
  rotation cannot cost the refresh token, because the new one is already on disk.

The extension minimizes fallible work between rotation and host persistence;
the proxy persists before tenant lookup. Neither ordering can recover a token
response lost after the server has already rotated the grant.

OMP `19.4.8` keeps a leased exchange alive when an individual caller stops
waiting. That reduces this window; it does not remove the extension's request
deadline, the host exchange deadline, or process termination. Returning a pair
to a cancelled provider call would change the cancellation contract, so the
extension does not silently bypass it.

The consequence for an operator is the same on both paths: a missing tenant is a
sign-in prompt, not a lost credential.

### Retry policy

The extension attempts a rotating refresh POST **once**. It does not replay
after `429`, `5xx`, cancellation, or an ambiguous network failure: the server
may already have consumed the single-use token. A lost rotation may require
sign-in.

Discovery, device polling, and sign-in exchange retain their bounded transient
retry behavior; they are not rotating refresh POSTs. The proxy's separate
refresh retry policy is described in [proxy-internals.md](proxy-internals.md).
Cancellation propagates through final budget/subscription parsing: aborted
validation returns no credential and writes no metadata.

### The five-minute credential block

Any throw from the extension's refresh makes OMP block the provider for five
minutes. While the block is active OMP answers `No API key found for
mistral-vibe` without calling Mistral. The row lives in OMP's
`auth_credential_blocks` table with `block_scope = "oauth-refresh-failure"` and an
absolute expiry in epoch milliseconds.

A sign-in that replaces the credential clears the block early; otherwise it
lapses on its own. Deleting the row removes the block, not the cause: an invalid
refresh token stays invalid and the next refresh blocks again. The inspection and
clearing procedure is in [diagnostics.md](diagnostics.md). The proxy has no
equivalent block; a failed refresh surfaces as `401`, and `status` reports that a
login is needed.

### Deadlines

Every outbound request the extension makes is bounded by
`MISTRAL_VIBE_HTTP_TIMEOUT_MS`, 15000 milliseconds by default. The deadline is
combined with the caller's signal, so whichever fires first wins. It covers
discovery, the device authorization and poll, the token POST, tenant discovery,
the budget read, and both doctor probes. Chat completions are outside it: the
extension does not own the chat transport, and a stalled stream is the host's
watchdog to abort.

The proxy applies a fifteen-second deadline to its OIDC, tenant and budget calls.
Chat uses its own limits: `--timeout-ms` for connect and headers and
`--idle-timeout-ms` for a silent stream, both 120 seconds by default.

## Reading a 402

A `402` is not one condition. The body's `message` and `code` name it.

| Code | Message | Condition | What it implies |
|---|---|---|---|
| `2303` | `API budget exhausted.` | included API usage is spent and pay-as-you-go is not enabled | the turn was billed to the API allowance: usually a lost client shape, sometimes credit spent by other traffic |
| `2304` | `Vibe budget exhausted.` | the Vibe usage included in the plan is spent | the shape worked and the seat is spent; wait for the reset |

The capture recorded a `402` whose body identified `billing_api_budget_exhausted`
on a chat request. The numeric codes, their messages and their conditions come
from Mistral's published error glossary, which is documentation rather than a
capture in this repository. Other `402` codes cover credits, payment failures and
spending limits; they are outside this provider's control and are not enumerated
here.

Use the meters to separate the cases:

| Observation | Reading |
|---|---|
| seat meter rises, API meter flat | the turn billed the seat; the shape is intact |
| API meter rises | the turn billed the API allowance; the shape was lost or altered |
| `402` with code `2303` on a request that should have used the seat | the request carried the tenant headers but not the client shape, or the API credit is spent elsewhere |
| `402` with code `2304` | the seat is spent and the shape is working |
| `402` from `GET /billing/budget` | a billing condition on the organization, not evidence about a chat request; read the code before concluding anything about the shape |

A `402` on a seat that should have credit is the shape-drift signature. Check
`metadata.call_source` first, then the user agent and `x-affinity`, then the
tenant headers.

The proxy preserves the upstream status and `code` on a `402` and returns a
generic explanation that assumes the API-allowance case. Read the code and the
meters, not the sentence.

## Vendor policy risk

Mistral's notice of 24 November 2026 said third-party harness usage would count
toward the API allowance from 1 December 2026. The 2026-12-04 control above
still measured seat attribution on one account, three days after that date. The
two statements have not been reconciled, and they cannot be reconciled from the
client: the server's attribution rule is not observable, only the meter that
moves.

Treat seat billing as a measured behavior, not a contractual right:

- The provider reproduces the captured client shape. It cannot prevent the
  vendor from changing the attribution rule, and it does not bypass billing.
- The account holder carries the risk. Mistral may treat this traffic as
  unexpected: an account can be limited, suspended or closed, and usage still
  counts against the Vibe plan.
- A vendor change would appear as a turn that answers `200` while the API meter
  moves, or as `402` on a request that used to work. The meters and the
  verification loop exist so that this is visible on the first turn.

This document records what was measured and when. It is not a promise about the
next billing cycle, and it does not establish that any single element of the
shape is sufficient on its own.

## Verification loop

Run this after changing the metadata or headers, after an OMP upgrade, after a
provider rename, and after any vendor notice that touches billing. It costs one
short turn and shows which meter moved.

1. **Read the baseline.** Use the curl recipe above, or `/mistral-vibe status`,
   which prints the seat percentage and the API guard. Record
   `vibe_budget.usage_percentage` and `api_budget.usage_percentage`.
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

3. **Read the captured request.** The proxy records `authorization` as a length
   only. Check both tenant headers, the user agent, `x-affinity`, and that the
   body's `metadata` still carries `client_name` and a non-empty `call_source`.
4. **Read the meters again**, with the same credential as step 1.
5. **Clean up.** Unset `MISTRAL_VIBE_BASE`, stop the proxy, and delete the log.
   Restart OMP before the next real turn: the base URL is fixed when the provider
   registers, so it does not follow the environment mid-process. The capture log
   is git-ignored; `CAPTURE_SSE` additionally records response text and must stay
   local.

| Observation | Reading |
|---|---|
| `vibe_budget` rises, `api_budget` unchanged | the shape is intact; the turn billed the seat |
| `vibe_budget` unchanged, `api_budget` rises | the shape was lost or altered; the turn billed the API allowance |
| `401` in the capture | tenant headers absent, usually a missing tenant cache |
| `402` with code `2303` | the API allowance is spent; see the two readings above |
| `402` with code `2304` | the seat is spent; the shape is working |

Removing the shape spends API credit. A capture that shows the tenant headers
but not the client shape is not a hypothesis: that request already billed
`api_budget`, and once the allowance is spent every such request answers `402`
while valid, seat-funded turns keep working. Do not verify by deleting a shape
element against an account whose API credit is not expendable. Compare a capture
against the shape table instead, or use the capture proxy's mock mode, which
answers requests itself and forwards nothing.

Both percentages are printed with two decimals. Compare them as returned. If the
seat delta is too small to read, repeat the turn, and treat any movement on the
API meter as a failure regardless of the seat figure.

For the proxy, the equivalent check is `GET /v1/proxy/quota` before and after one
request. The proxy logs completed requests and the names of dropped client
fields, not the outgoing body, so use a capture or the request-shape tests when
you need to inspect the metadata. Proxy mode `--shape minimal` is a debugging
switch: it sends no client shape, so it bills the API allowance.

## Privacy mode

`MISTRAL_VIBE_PRIVACY=strict` removes four metadata fields — `os`, `arch`,
`os_version`, `terminal_emulator` — and nothing else. The billing block stays:
`client_name`, `client_version`, `call_source`, `agent_entrypoint`, `host_kind`,
`session_id`, `message_id` and `call_type` remain, as do the user agent,
`x-affinity` and the tenant headers. The proxy's `--privacy strict` has the same
effect.

| Element | `full` (default) | `strict` |
|---|---|---|
| `os`, `arch`, `os_version`, `terminal_emulator` | sent | dropped |
| `client_name`, `client_version`, `call_source` | sent | sent |
| `session_id`, `message_id`, `call_type`, `host_kind` | sent | sent |
| user agent, `x-affinity`, tenant headers | sent | sent |

Strict mode is not anonymity: `session_id` and `message_id` still identify the
session, and the host's own `x-session-id` still goes out. Seat preservation under
strict mode follows from the shape that remains rather than from a separate
budget measurement; re-run the loop above if you edit the strip list.

Telemetry is separate from the metadata block. The Vibe CLI treats telemetry as
its own feature and the metadata block is not analytics. Deleting metadata to
turn telemetry off moves the turn to the API allowance.

## Operations

| Symptom | Cause | Action |
|---|---|---|
| `401 Invalid API Key` although a credential is stored | the tenant cache is missing or unreadable, so no `x-external-*` pair is sent | sign in again; confirm with the doctor probe |
| `402` code `2303` on a turn that used to work | the request carried the tenant headers but not the client shape, or the API credit is spent by other traffic | restore the metadata, user agent and affinity; compare both meters |
| `402` code `2304` | the seat's included usage is spent; the shape is correct | wait for the seat reset |
| `No API key found for mistral-vibe`, clears within five minutes | a refresh threw and OMP blocked the provider | wait for the block; confirm reachability with the doctor probe |
| The same message persists, and a sign-in fixes it | the refresh token was rotated and the response was lost | one sign-in; clearing the block row does not restore the token |
| Turns succeed but the seat meter stays flat | the shape drifted and billing moved to the API allowance | capture one turn, diff it against the shape table, restore what changed |
| `No API key found` immediately after a provider rename | OMP keys credentials by provider id and the old row is unread | one sign-in; the old row can stay |
| The proxy exits with `static key rejected` | the key has no Vibe budget, so it would bill API credit | use a Vibe key, or sign in with OIDC |

## Related documents

- [protocol.md](protocol.md) — the full metadata block, headers, per-call fields,
  and the stream.
- [models.md](models.md) — the models, their prices, and reasoning ladders.
- [diagnostics.md](diagnostics.md) — credential blocks, outages, stalls, and the
  capture procedure in full.
- [proxy-internals.md](proxy-internals.md) — how the proxy stores and rotates its
  credential.
- [evidence.md](evidence.md) — dated records and methods behind these statements.
- [getting-started.md](getting-started.md) — install and first sign-in.
