# Architecture

The repository publishes one Mistral Vibe seat to coding agents in two forms. The
primary form is an Oh My Pi (OMP) extension: it registers the seat as an ordinary
provider inside the host process, so OMP keeps ownership of login, sessions,
transport, and the status line. The second form is a standalone HTTP proxy for
clients that cannot load an extension. A third component, the capture proxy, is a
maintainer tool for recording the wire and is never loaded by a host.

The extension is a normal plugin with no child process, no Python runtime, and no
keyring slot. Its work is threefold: discover the seat's current models and
enrich them, rewrite each outgoing body so the request carries the Vibe client
shape, and obtain a credential the API accepts.

This page describes components, the request path, state ownership, and the
reasoning behind the module split. The wire contract itself is
[protocol.md](protocol.md); the host surface is [omp.md](omp.md).

The technique is not unique to this repository, and the documents here make no
claim to it: other projects reproduce the same client shape for other harnesses.
What is specific to this repository is the implementation described below and the
measurements recorded in [evidence.md](evidence.md).

## Component map

```mermaid
flowchart LR
  subgraph HOST["OMP host (stock native surface)"]
    REG["provider registry"]
    USAGE["native usage cache"]
    CRED["credential store"]
    TR["HTTP transport"]
    FOOT["status line"]
  end
  subgraph EXT["extensions/"]
    IDX["index.ts"]
    PROV["lib/provider.ts"]
    CAT["lib/catalog.ts"]
    REQ["lib/request.ts"]
    NATIVE["lib/native.ts"]
    METER["lib/usage.ts"]
    PLAN["lib/plan.ts"]
    DEV["lib/device-auth.ts"]
    HTTP["lib/http.ts"]
    BRAND["lib/branding.ts"]
  end
  subgraph STATE["Local state"]
    TEN["tenant cache"]
    QUO["quota cache"]
    ROS["roster cache"]
    UI["display preferences"]
  end
  API["api.mistral.ai"]
  AUTH["auth.mistral.ai"]
  IDX -->|registerProvider| REG
  REG -->|provider stream| NATIVE
  IDX -->|ui.setStatus| FOOT
  IDX --> PROV
  IDX --> CAT
  IDX --> PLAN
  IDX --> BRAND
  PROV --> CAT
  PROV --> PLAN
  CAT --> ROS
  CAT --> API
  NATIVE -->|delegate once| TR
  NATIVE --> REQ
  NATIVE --> PLAN
  REQ --> CAT
  REG --> METER
  METER --> PLAN
  USAGE --> IDX
  PLAN --> DEV
  PLAN --> HTTP
  DEV --> HTTP
  PLAN --> TEN
  PLAN --> QUO
  IDX --> UI
  LG --> PROV
  CRED --> TR
  TR --> API
  DEV --> AUTH
  PLAN --> API
```

| Component | Role |
|---|---|
| OMP host | Registers the provider, projects each model through its internal allowlist, owns the credential store, the session store, the transport, and the chat stream watchdog. Calls `fetchDynamicModels` and resolves a provider header function on every request. |
| `extensions/index.ts` | Registers the provider stream, usage adapter, login entry, thin footer lifecycle, and `/mistral-vibe`; no global request hook or independent poll timer. |
| `extensions/lib/provider.ts` | Description of the client and the provider record: the metadata block, the header function, the per-model compat flags, the login entry, and the discovery callback that defers membership to `catalog.ts`. |
| `extensions/lib/catalog.ts` | Live membership: fetch, boundary validation, reviewed enrichment, unknown-pricing projection, identity-scoped roster cache, and the failure policy behind every outcome. |
| `extensions/lib/request.ts` | The per-call rewrite that a static body block cannot express, including the turn classifier, the `reasoning_content` strip, and the per-row effort clamp. |
| `extensions/lib/native.ts` | Composes request payload callbacks, applies selected-credential tenant headers, passes the active row's ladder, shapes last, and delegates once to OMP's public OpenAI adapter. |
| `extensions/lib/usage.ts` | Reads selected-credential quota with the host fetch/signal and returns scoped native usage reports without treating informational counters as enforcement. |
| `extensions/lib/plan.ts` | The risk gate and the method menu, the three sign-in flows, refresh, tenant discovery and its cache, quota reads and their cache, and the token-endpoint retry policy. |
| `extensions/lib/browser-signin.ts` | The official console PKCE flow: URL validation, polling, retry/backoff, and the API-key exchange. |
| `extensions/lib/device-auth.ts` | OIDC discovery and the experimental device grant. Provider-agnostic apart from the token shape it returns. |
| `extensions/lib/http.ts` | One deadline for every outbound request the extension makes itself. |
| `extensions/lib/branding.ts` | Reads the wordmark from `assets/` and prepends it to command output. |
| Tenant cache | The organization and workspace the request names, mode `0600`. |
| Quota cache | The last seat and API meters, mode `0600`, no token. |
| Roster cache | The last successful live catalogue for one profile, endpoint, credential, and tenant; model facts only, no token. |
| Display preferences | The status-bar form and context-suffix choice, mode `0600`. |
| `api.mistral.ai` | `https://api.mistral.ai/v1` for chat, models, workspaces, and budget. |
| `console.mistral.ai` (or `MISTRAL_VIBE_CONSOLE`) | The browser sign-in that mints a long-lived Vibe API key. |
| `auth.mistral.ai` | The OIDC issuer used only by the experimental device grant and its refresh. |

The host addresses each published model as `mistral-vibe/<wire id>`; only the wire
id reaches the API. Catalogue values and their sources are in
[models.md](models.md).

Two further trees stand beside the extension and share no code with it. `proxy/`
is an independent Node.js server that serves OpenAI Chat Completions, legacy
completions, OpenAI Responses, and Anthropic Messages clients, accepting a
browser-minted key, a static Vibe key, or the experimental OIDC sign-in, and
rebuilding the same wire shape from an allowlist. A static key is validated against the budget endpoint before the port
opens, so a plain Studio key is refused rather than billed. It loads no `.env`
file implicitly; `--env-file` and `.env.example` cover that need. See
[proxy-internals.md](proxy-internals.md) and [../proxy/README.md](../proxy/README.md).
`scripts/capture-proxy.ts` records and optionally forwards traffic so a claim
about the wire can be re-measured.

## Request lifecycle

Sign-in happens once per credential, and OMP drives it:

1. `/login` lists one **Mistral Vibe** entry. Selecting it opens the risk gate,
   then the method list (browser, API key, device code).
2. The gate takes a typed `yes` before any link is opened or any request is
   sent; a blank answer or `no` throws and stores nothing. The method is asked on
   the next prompt, so no method runs before consent. OMP keeps each answered
   prompt as history and cannot clear it, so the printed rule is only a divider.
3. The browser method then asks its sign-in target, the choice Vibe renders as a
   sub-screen: Mistral AI, or a custom console origin. The origin comes from the
   answer, else the configured console. A host that refuses this prompt (OMP's
   RPC login) keeps the configured console.
4. The browser method polls the console, exchanges the approval for an API key, and
   validates its `vibe_budget`. Method 2 validates a pasted key against
   `GET /models` and the same budget check. Method 3 completes the
   OIDC flow, reads the workspace list, and caches the tenant.
5. Every method stores the same `mistral-vibe` credential. Browser and key methods
   store a long-lived API key with no refresh; the device method stores the
   id token and refresh token.

A refresh resolves its selected tenant and convenience quota before spending the
single-use token. The rotating POST runs once; no asynchronous validation follows
rotation before return to OMP for persistence.

A turn then follows this path:

```mermaid
sequenceDiagram
  autonumber
  participant OMP as OMP host
  participant NATIVE as native.ts
  participant PLAN as plan.ts
  participant REQ as request.ts
  participant ADAPTER as OMP OpenAI adapter
  participant API as api.mistral.ai
  OMP->>NATIVE: provider stream(prepared model, mapped options)
  NATIVE->>PLAN: tenantForAccess(selected apiKey)
  PLAN-->>NATIVE: exact selected tenant, or none
  NATIVE->>ADAPTER: delegate once with scoped headers and onPayload
  ADAPTER->>NATIVE: prepared payload
  NATIVE->>NATIVE: compose caller onPayload
  NATIVE->>REQ: shape last using payload effort
  REQ-->>ADAPTER: rewritten billing body; native cache policy unchanged
  ADAPTER->>API: POST /v1/chat/completions
  API-->>OMP: native parsed stream
```

Ordering that the design depends on:

- Provider headers carry only the Vibe user agent and the request's session affinity.
  The provider-scoped stream receives the exact selected request key, removes
  stale tenant-header copies case-insensitively, and adds only that identity's
  explicit tenant. Plain API keys carry neither tenant header.
- Discovery captures profile, endpoint, credential, and tenant before its first
  await; only the newest attempt may publish status; a cancellation writes
  nothing. Vibe's parser skips one malformed entry and fails only a non-catalogue
  payload; valid but ineligible entries are dropped; a missing context or output
  cap stays explicit `null`; a stored roster expires after 30 days.
- A refresh resolves the selected tenant and convenience quota before the
  rotating token POST. OMP persists only after the handler returns, so the
  extension makes that POST once and performs no asynchronous validation after
  rotation. Cancellation during final validation returns no credential or
  metadata writes; a lost rotation response can still require sign-in.
- Provider `stream` registration, not a global session request event, wraps the
  prepared model and API-mapped options. The wrapper composes caller `onPayload`
  and shapes its result last. Installed title/eval/compaction coverage still
  needs coordinator proof; a source seam alone does not establish coverage.
- Turn fields are read from the session id and the outgoing `messages` array. The
  user-message count gives the message id and the last role gives the call type.
  A turn-start event fires once per model call and cannot delimit a user turn, so
  the provider registers no turn or compaction event for this purpose.
- The shaper strips replayed `reasoning_content` and unsupported `thinking`.
  It prefers the prepared payload's request-specific effort, never the session
  picker. Native cache policy owns explicit keys and `cacheRetention: "none"`.
- The thin custom footer reads selected-credential reports from OMP's usage
  cache at startup, turn end, and commands. The independent ten-minute poller
  is removed; the host owns freshness and request sharing.
- Matching credential invalidation clears the row; revision checks reject
  late repaint after invalidation or shutdown. Idle logout has no guaranteed
  removal event; the next normal credential read clears a missing login.

## Module responsibilities

| File | Responsibility |
|---|---|
| `extensions/index.ts` | Registers the provider/login, wires the thin footer lifecycle and credential invalidation, and serves `/mistral-vibe`. |
| `extensions/lib/provider.ts` | Describes the client and the provider record: metadata block, header function, per-model compat flags, the login entry, and the discovery callback. Membership and pricing policy live in `catalog.ts`. |
| `extensions/lib/catalog.ts` | Owns membership and enrichment: the reviewed table, boundary-validated live entries, unknown-price rows, the identity-scoped roster cache, and the success/failure/`401` policy. |
| `extensions/lib/request.ts` | Rewrites the per-call fields as the body leaves, strips `reasoning_content`, derives the turn from the transcript, and applies strict privacy mode. |
| `extensions/lib/native.ts` | Owns provider-scoped delegation, exact selected-tenant headers, and final request shaping; the host's guarded native stream retains cancellation, stall/timeout handling, and parsing. |
| `extensions/lib/usage.ts` | Projects selected-credential quota into native usage; enforced seat limits require explicit `payg === false`. |
| `extensions/lib/plan.ts` | Owns the credential lifecycle: the gate, the method choice, all three login flows, refresh, tenant choice and cache, quota cache, and the token retry policy. |
| `extensions/lib/browser-signin.ts` | Owns console PKCE sign-in, URL validation, polling, and the API-key exchange. |
| `extensions/lib/device-auth.ts` | Owns OIDC discovery and the experimental device grant, parameterised by environment and an injectable `fetch`. |
| `extensions/lib/http.ts` | Combines the caller's abort signal with a per-request deadline, default fifteen seconds. |
| `extensions/lib/branding.ts` | Loads the wordmark once and tolerates its absence. |
| `scripts/capture-proxy.ts` | Evidence tool: mock and forward modes, timing rows, optional SSE text capture. |
| `tests/unit.test.ts` | Contract checks for shaping, headers, pricing, and the auth flow. |
| `proxy/` | Standalone server for non-OMP clients; see its own pages. |

Dependencies point one way. `index.ts` calls the modules; `request.ts` and
`provider.ts` call `catalog.ts` for the reviewed fallback and the projection;
`catalog.ts` calls `plan.ts` for the base URL, headers, and the scoped cache path;
`plan.ts` and `device-auth.ts` take their deadline from `http.ts` and import
nothing from the provider, so both can be reused unchanged by another harness.

The current state of the suites is recorded in [development.md](development.md) and
re-checked before release. Commands are in that page.

## State ownership

| State | Owner | Where | Lifetime |
|---|---|---|---|
| ID token, refresh token, expiry, tenant, subject (device-grant fallback) | OMP credential store, keyed by the exact provider id | OMP's agent database under `~/.omp/agent` | Until logout, or a five-minute block after a failed refresh |
| Vibe API key, no refresh token | The same credential store, marked as an API-key credential | OMP's agent database under `~/.omp/agent` | Until logout or a new sign-in |
| Organization and workspace | Extension: selected-credential tenant binding and metadata cache | Identity-suffixed metadata under the active OMP agent directory, mode `0600` | Bound to profile, endpoint, and credential; request headers use the selected token's binding only |
| Seat and API meters | Extension: quota metadata cache | Identity-suffixed metadata under the active OMP agent directory, mode `0600` | Also bound to organization/workspace; no selected credential means no meter; old unbound files are ignored |
| Live roster | Extension: catalogue cache | Identity-suffixed metadata file, mode `0600`, model facts only | Bound to profile, endpoint, credential, and tenant; written only after a successful fetch; read only for the matching identity |
| Status-bar entry | Thin footer consuming host usage reports | Host UI state, key `mistral-vibe` | Startup/turn-end/command reads; no private poll timer; guarded against late repaint; idle logout clears on next read |
| Display preferences | Extension: preference file | `~/.omp/mistral-vibe-ui.json`, mode `0600` | Until changed by `/mistral-vibe display` |
| Turn identity | `request.ts`, derived per call | The outgoing `messages` array | None: recomputed every request, so it survives restarts by construction |
| Affinity UUID | `provider.ts`, module scope | Process memory, static header value | Process lifetime |
| OMP session id | OMP session manager | OMP's session store | The session, across resume |
| Stream watchdog and host settings | OMP | OMP configuration | Host-owned; extensions cannot write settings |

The tenant cache, the quota cache, the live-roster cache, and the display
preference file are the only state the extension writes itself. All are created
`0600`, all can be redirected to another path through an environment variable for
tests, and none holds a token. The tenant cache is used only by the experimental device-grant credential; a
browser-minted or static API key reads the meters without it.

## Design decisions

| Decision | Reason | Consequence |
|---|---|---|
| No child process, no Python, no keyring slot | The API accepts the minted Vibe API key and the Vibe client shape directly. The device grant remains as an explicit fallback. | The provider reproduces the client identity itself, and any surface the official CLI gains later has to be reimplemented here. |
| One login entry, gate then method | OMP's list shows one row per OAuth id, and a row per method would put the risk gate behind the host's method screen. | The sheet asks the gate first, then the method list; `MISTRAL_VIBE_METHOD` selects a method for automation, and a host that refuses a prompt falls back to its default. |
| Provider-scoped stream | Prepared request options carry the selected key and native policy. | Provider headers keep identity/affinity only; wrapper supplies exact selected-tenant headers and delegates once to the public adapter. |
| Live membership with reviewed enrichment | The seat's `/model-catalog` is the only authority on which ids a credential may run, while its schema has no prices or output caps. | `models: []` plus discovery make a successful roster authoritative; reviewed rows supply price/output policy and the labelled cold-start fallback. Unreviewed ids are included with zero rates and the 16k policy; stock renders them as unknown pricing. See [models.md](models.md). |
| Shape prepared payload last | Caller effort, callbacks, and native cache policy must remain authoritative. | Compose `onPayload`; no session-picker override, global request hook, or shaper-inserted cache key. |
| Strip `reasoning_content` from the transcript | The API's assistant schema has no such field and answers `422` to a replayed one. | The shaper edits the caller's messages. Reasoning that the transcript carries as typed parts is untouched. |
| Transcript-derived turn identity | A turn-start event fires per model call, so it cannot delimit a user turn. | No per-session counter is kept, and a host that trims the transcript yields a different message id. |
| Per-request deadline on the extension's own calls | A login, refresh, or probe must fail on its own deadline instead of waiting on a dead socket. | The deadline covers the extension's HTTP calls only; the chat stream is bounded by the host. |
| Optional redirect of the API base | One environment variable points every call at the capture proxy for evidence capture. | A proxied stream has produced one unexplained decode error in the host; production uses the direct base. |
| List prices for the spend meter | The host prints `free` when every cost rate is zero. | Prices are maintained data that can drift from the vendor page; a missed update misreports cost, not billing. |
| Undocumented compat key for thinking parts | The API streams typed parts and the host parses them only when the model declares the key. | The key can change without notice, and a missing flag loses reasoning text silently. |
| Do not replay rotating refresh POSTs | An ambiguous failure may follow a successful single-use rotation. | The extension attempts refresh once, with tenant/quota work before rotation; discovery and poll retries remain separate. |

## Failure handling

| Symptom | Cause | Handling |
|---|---|---|
| `No API key found for mistral-vibe` after an outage | A refresh threw and the host blocked the credential for five minutes | Wait out the block, or sign in again. |
| The same error returns on every turn after a failed refresh | A refresh token was lost in a rotation whose response never arrived | One new sign-in; no client-side recovery exists. |
| `402 billing_api_budget_exhausted` | The request lost the Vibe client shape and billed the API allowance | Restore the identity block and the per-call rewrite; compare both meters as described in [billing.md](billing.md). |
| `422 extra_forbidden` on `store` or `thinking` | A host change or a base-URL change re-enabled a rejected field | `supportsStore: false` in the compat block; `thinking` deleted on every call. |
| `422 extra_forbidden` inside a message | A replayed transcript carried `reasoning_content` | The shaper deletes it from every message before the body leaves. |
| No thinking text in the host UI | The typed-parts compat key is absent or no longer honoured | Set on every model; verify with a print-thoughts run as described in [diagnostics.md](diagnostics.md). |
| Slow or stalled turn | Upstream silence beyond the host's stream watchdog | Capture timing, then lower `providers.streamIdleTimeoutSeconds` to force a retry. |
| A zero-rate row shows unknown pricing | Stock OMP does not project a per-row price state, so free and unreviewed look alike | Expected display limit; give reviewed paid ids their list price and document the ambiguity; see [models.md](models.md). |
| A model the seat dropped is still listed | A host-side static overlay survived a successful roster | The extension registers `models: []`; check that the linked build has no static rows left |
| A live id is missing from a plain listing but present after a restart | The stock discovery cache is provider-keyed for about two hours | Expected; `session_start` forces an online refresh |
| Every model vanishes after a successful empty roster | The seat returned an empty catalogue for this credential | Expected; it is distinct from a network failure, which falls back to the scoped roster |
| A message id repeats across user turns, or a tool round trip reports `main_call` | The classifier received a trimmed message list | Keep the classifier on the outgoing `messages` array; verify with a two-call capture. |
| `Decompression error: BrotliDecompressionError` on a proxied turn, answer still arrives | Seen once behind the capture proxy with no compressed upstream body | Retry if output stops; keep the proxy off production traffic. |

Discovery, device authorization/polling, and sign-in exchange retain bounded
transient retries. The extension's **rotating refresh POST runs once**, even
on `429`, `5xx`, or a dropped response. It resolves tenant and convenience quota
before rotation and performs no asynchronous validation afterward.
The extension does not retry chat; the host owns that transport.
Its own outbound calls use `MISTRAL_VIBE_HTTP_TIMEOUT_MS`, default fifteen
seconds, and propagate cancellation through response parsing and before writes.
Only identity-matching metadata can be reused; legacy unbound cache files are
ignored, not migrated.

## Constraints

- Billing follows the request shape, not the credential type. The identity block,
  the user agent, the affinity header, and the per-call metadata are
  load-bearing; removing them moves traffic to the API allowance. Treat seat
  billing as a measured, re-checkable property rather than a guarantee; the
  vendor's published policy still routes third-party harness traffic to the API
  allowance. The measurement and its limits are in [billing.md](billing.md).
- The provider id is the credential key. Renaming it leaves the stored row
  unread, and no supported path migrates it; one sign-in follows a rename.
- The host's model projection drops unknown keys silently, so a typo in a
  catalogue key produces a model with missing features rather than an error.
- Stock OMP cannot project a per-row price state or an unknown output cap, and
  its discovery cache is keyed by provider for roughly two hours. The extension
  includes every live id, sends zero rates for an unreviewed one, refreshes
  online at session start, and scopes its own roster cache by identity. These
  are documented limits, not a host requirement. Reviewed table edits still
  need a restart or a discovery refresh.
- The extension wraps provider dispatch but owns no HTTP/SSE parser or session
  store. It delegates once to OMP's public adapter and preserves native policy.
- The extension cannot write host settings. Where a setting would help, the
  documentation names it and the command reports the effect.

## Where to read next

| Document | Covers |
|---|---|
| [getting-started.md](getting-started.md) | Install, sign in, first turn. |
| [user-guide.md](user-guide.md) | The command, the status row, and everyday configuration. |
| [protocol.md](protocol.md) | The wire contract: headers, body, metadata, sessions, stream. |
| [billing.md](billing.md) | Which allowance a turn reaches and how both meters are read. |
| [models.md](models.md) | Catalogue, prices, context windows, reasoning ladders. |
| [omp.md](omp.md) | The host surface, compatibility matrix, and upgrade checklist. |
| [proxy-internals.md](proxy-internals.md) | The standalone proxy's modules and translation rules. |
| [porting.md](porting.md) | Applying the same technique to another harness. |
| [diagnostics.md](diagnostics.md) | Stalls, outages, credential blocks, and captures. |
| [development.md](development.md) | Repository layout, checks, and release steps. |
| [evidence.md](evidence.md) | How claims in these documents were established. |
