# Architecture

The provider is a single OMP extension registered under the id `mistral-vibe`.
It publishes the seat's catalogue as an OpenAI-compatible provider and shapes
each request so `api.mistral.ai` bills it to the seat. OMP owns login state,
sessions, transport, and the chat stream deadline; the extension adds a request
hook, a header function, and a status-bar meter. No child process, no Python
runtime, and no keyring slot are involved.

Wire fields, stream parsing, session behaviour, and billing mechanics belong to
the specialised documents linked at the end; this page covers components, data
flow, and the reasoning behind the module split.

## Component map

```mermaid
flowchart LR
  subgraph HOST["OMP host 19.4.3"]
    REG["registerProvider projection"]
    EVT["event bus"]
    CRED["credential store"]
    SESS["session context"]
    TR["transport"]
  end
  subgraph EXT["extensions/"]
    ENTRY["index.ts"]
    PROV["lib/provider.ts"]
    REQ["lib/request.ts"]
    AUTH["lib/plan.ts"]
    DEV["lib/device-auth.ts"]
    HTTP["lib/http.ts"]
  end
  subgraph STATE["Local state"]
    TEN["tenant cache"]
    QUO["quota cache"]
  end
  API["Mistral API"]
  ENTRY -->|"registerProvider"| REG
  ENTRY -->|"before_provider_request, session_start, session_shutdown"| EVT
  ENTRY --> PROV
  ENTRY --> AUTH
  ENTRY --> HTTP
  PROV --> AUTH
  PROV -->|"header function"| TR
  AUTH --> DEV
  AUTH --> HTTP
  AUTH --> TEN
  AUTH --> QUO
  DEV --> HTTP
  EVT --> REQ
  REQ --> PROV
  SESS -->|"session id, setInterval"| ENTRY
  ENTRY -->|"ui.setStatus"| SESS
  CRED --> TR
  REG -.->|"model rows"| TR
  TR --> API
  DEV -->|"device grant"| API
  AUTH -->|"workspaces, budget"| API
```

| Component | Role |
|---|---|
| OMP host | Registers the provider, projects each model through its whitelist (O-1), owns credentials, sessions, transport, and the chat stream watchdog; resolves a header function on every request (O-20). |
| `extensions/index.ts` | The extension entry: registration, the request hook, the session lifecycle for the status meter, and the `/mistral-vibe` command. |
| `extensions/lib/provider.ts` | The catalogue, the model projection, the client identity block, the header function, and the thinking clamp. |
| `extensions/lib/request.ts` | The per-call payload rewrite that `compat.extraBody` cannot express. |
| `extensions/lib/plan.ts` | Sign-in, refresh, tenant discovery, quota reads, the two cache files, and the token-endpoint retry. |
| `extensions/lib/device-auth.ts` | OIDC discovery and the device grant; no provider-specific policy. |
| `extensions/lib/http.ts` | One deadline for every outbound request the extension makes itself. |
| Tenant cache | The organization and workspace the request names, `0600`. |
| Quota cache | The last seat and API meters, `0600`, no token. |
| Mistral API | `https://api.mistral.ai/v1`, plus the OIDC issuer for sign-in and refresh. |

OMP addresses each published model as `mistral-vibe/<wire id>`; the wire id is
the only part the API sees. Catalogue values are in [pricing.md](pricing.md).

## Request lifecycle

```mermaid
sequenceDiagram
  autonumber
  participant OMP as OMP host
  participant ENTRY as index.ts
  participant AUTH as plan.ts
  participant DEV as device-auth.ts
  participant REQ as request.ts
  participant PROV as provider.ts
  participant API as Mistral API

  Note over OMP,API: Sign-in, once per credential
  OMP->>ENTRY: oauth.login (browser or api-key row)
  ENTRY->>AUTH: loginPlan(callbacks, method)
  alt Launch browser
    AUTH->>DEV: startDeviceLogin
    DEV->>API: OIDC discovery, device authorization, token poll
    API-->>DEV: id token and refresh token
    AUTH->>API: GET /users/me/workspaces
    AUTH->>API: GET /billing/budget
    AUTH-->>OMP: access, refresh, expires, tenant
  else Use an API key
    AUTH->>OMP: onPrompt, onProgress
    AUTH->>API: GET /models
    AUTH->>API: GET /billing/budget (no tenant)
    AUTH-->>OMP: access (key), mode api_key
  end

  Note over OMP,API: Refresh, before expiry
  OMP->>AUTH: refreshToken credentials, signal
  AUTH->>API: token POST, three attempts, Retry-After honored
  API-->>AUTH: rotated id token and refresh token
  AUTH->>API: GET /billing/budget
  AUTH-->>OMP: refreshed credential

  Note over OMP,API: Every request
  OMP->>PROV: headers function
  PROV->>AUTH: planHeaders reads the tenant
  AUTH-->>PROV: organization and workspace
  PROV-->>OMP: user agent, affinity, tenant headers
  OMP->>ENTRY: before_provider_request payload
  ENTRY->>REQ: shapeRequestBody payload, session id, level
  REQ->>REQ: strip reasoning_content, classify from messages
  REQ->>PROV: thinkingFor model, level
  REQ-->>OMP: rewritten payload
  OMP->>API: POST /chat/completions
  API-->>OMP: SSE in three phases

  Note over OMP,AUTH: Status meter
  OMP->>ENTRY: session_start
  ENTRY->>AUTH: refreshQuota token, tenant
  ENTRY->>OMP: ui.setStatus, setInterval 600000 ms
  OMP->>ENTRY: session_shutdown
  ENTRY->>OMP: clearTimer

  Note over OMP,AUTH: Quota on demand
  OMP->>ENTRY: /mistral-vibe quota
  ENTRY->>OMP: modelRegistry.getApiKeyForProvider
  ENTRY->>AUTH: refreshQuota token, tenant
  AUTH->>API: GET /billing/budget
  AUTH-->>ENTRY: meters, else the cached copy
```

Ordering that the design depends on:

- The header function is resolved on every request (O-20, P-18). It reads the
  tenant cache and the in-memory tenant memo, so a sign-in that discovers a
  tenant updates the headers of the very next turn without a restart. Q-5 is
  closed; `x-affinity` still cannot follow the session (Q-1).
- `before_provider_request` runs for every model call, tool round trips and
  compaction included, and the payload it receives already carries
  `compat.extraBody`; that is why `request.ts` recognises its own requests by the
  `client_name` marker and leaves other providers alone.
- The turn is read from the session id and the outgoing `messages` array: the
  user-message count gives `message_id`, the last message's role gives
  `call_type` (S-3). `turn_start` fires per model call and cannot delimit a user
  turn (S-2), so the provider registers no turn or compaction event, and
  compaction is classified like any other secondary call (S-4).
- The same hook removes `reasoning_content` from every message, because Mistral
  rejects that OpenAI field and carries replayed reasoning inside `content`
  (P-22).
- `/login` shows one **Mistral Vibe** group with two OAuth ids behind it:
  `mistral-vibe` runs **Launch browser** and `mistral-vibe-api-key` runs **Use an
  API key**. The alias declares `storeCredentialsAs: "mistral-vibe"`, so both
  write the one credential the model provider reads. OMP drops `loginGroup`
  from custom OAuth rows, so `login-group.ts` installs a non-enumerable
  `Object.prototype` getter that supplies the group only for those two ids
  (O-24).
- The browser branch passes `Enter code: <code>` through `onAuth`, so OMP
  renders a copyable code row. No `launchUrl` is supplied, which would add a
  second link (O-16).
- The status meter is session state: `session_start` fetches the meters, paints
  `ui.setStatus("mistral-vibe", ...)`, and arms `ctx.setInterval` at ten minutes;
  `session_shutdown` clears the timer (O-18). A headless session skips the
  watcher entirely.
- Quota reads are side effects of sign-in, refresh, the command, and the status
  watcher. A failed budget call never fails a login, a refresh, or a turn.

## Module responsibilities

| File | Symbols | Responsibility |
|---|---|---|
| `extensions/index.ts` | default export, `sessionIdOf`, `liveQuota`, `quotaLine`, `quotaStatus`, `statusText`, `table`, `doctorText`, `probe` | Registers both OAuth rows, wires `before_provider_request` and the session lifecycle, paints the status meter, and serves `/mistral-vibe`. |
| `extensions/lib/provider.ts` | `CATALOG`, `PLAN_MODEL_COUNT`, `PLAN_API_KEY_PROVIDER_ID`, `LEVEL_ORDER`, `MAX_TOKENS`, `thinkingFor`, `effortMapOf`, `modelConfig`, `models`, `createPlanProvider`, `createPlanApiKeyProvider`, `vibeMetadata`, `terminalOf`, `archOf`, `platformOf`, `planSessionId` | Owns every static description of a model and of the client, the per-request header function, the API-key login alias, and the clamp that keeps reasoning on the wire valid. |
| `extensions/lib/request.ts` | `shapeRequestBody`, `privacyMode`, `turnFieldsFor` | Rewrites the per-call fields as the request leaves, strips `reasoning_content`, and derives the turn from the transcript. |
| `extensions/lib/plan.ts` | `PLAN_PROVIDER_ID`, `LOGIN_TEXT`, `LOGIN_METHOD_NAMES`, `planBaseUrl`, `planHeaders`, `loginPlan`, `refreshPlan`, `refreshQuota`, `readQuota`, `readTenant`, `discoverTenant` | Owns the two login flows, the OIDC and API-key credential lifecycle, the tenant choice and its cache, the quota cache, and the token retry policy. |
| `extensions/lib/login-group.ts` | `installLoginGroup` | Supplies the nested `/login` group that OMP 19.4.3 omits from custom OAuth rows; scoped to the two Vibe ids. |
| `extensions/lib/branding.ts` | `logoText`, `withLogo` | Reads the wordmark from `assets/` and prepends it to command output. |
| `extensions/lib/device-auth.ts` | `oidcSettings`, `oidcEndpoints`, `startDeviceLogin`, `expiryOf`, `subjectOf` | OIDC discovery (cached, retried) and the device grant, parameterised by environment and injectable `fetch`. |
| `extensions/lib/http.ts` | `httpTimeoutMs`, `boundedSignal` | Combines the caller's abort signal with a per-request deadline (default 15 s). |
| `scripts/capture-proxy.ts` | mock and forward modes | Evidence tool; never loaded by OMP. |
| `tests/unit.test.ts` | `bun test` suite | Contract checks for shaping, headers, pricing, and the auth flow. |

Dependencies point one way: `index.ts` calls the modules, `request.ts` calls
`provider.ts`, and `provider.ts` calls `plan.ts` for headers and the base URL.
`device-auth.ts` and `plan.ts` take their deadline from `http.ts` and import
nothing from the provider, so both can be reused by another harness unchanged.

## State ownership

| State | Owner | Where | Lifetime |
|---|---|---|---|
| ID token, refresh token, expiry, tenant, subject | OMP credential store, keyed by the exact provider id (O-15) | `~/.omp/agent/agent.db` | Until logout, or a five-minute block after a failed refresh (B-11). |
| Vibe API key, `mode: "api_key"`, no refresh | The same OMP credential store | `~/.omp/agent/agent.db` | Until logout or a new `/login`; no token refresh. |
| Organization and workspace | Provider, tenant cache plus an in-memory memo | `~/.omp/mistral-vibe-tenant.json`, mode `0600` | Survives restarts; rewritten on sign-in, refresh, and discovery, and read by the header function on every request. |
| Seat and API meters | Provider, quota cache | `~/.omp/mistral-vibe-quota.json`, mode `0600` | Overwritten on every successful budget read; read by the command and the watcher as a fallback. |
| Status-bar entry | The session that owns it | OMP UI state, key `mistral-vibe` | From `session_start` to `session_shutdown`, refreshed every ten minutes. |
| Turn identity | `request.ts`, derived per call | The outgoing `messages` array | None: recomputed on every request, so it survives restarts and resume by construction. |
| Affinity UUID | `provider.ts` module scope | Process memory, static header value | Process lifetime. |
| OMP session id | OMP session manager | OMP's session store | The session, across resume (S-1). |
| Stream watchdog and other settings | OMP | OMP configuration | OMP-owned; extensions cannot write settings (O-13). |

The tenant and quota caches are the only files the provider writes. Both are
created `0600`, both can be redirected for tests (`MISTRAL_VIBE_TENANT`,
`MISTRAL_VIBE_QUOTA`), and neither holds a token. The tenant cache is used only
by the browser credential; an API key reads the meters without it. The
credential itself is stored only by OMP, so `/logout` removes the single local
copy of the refresh token or the API key.

## Design decisions and tradeoffs

| Decision | Reason | Tradeoff |
|---|---|---|
| No child process, no Python, no keyring slot | The API accepts the OIDC id token directly once the request names the tenant and the client shape (B-1, B-4, B-5). | The provider must reproduce the client identity itself, and any surface the CLI gains later has to be reimplemented. |
| One nested group, two credentials | OMP's custom OAuth list drops `loginGroup`; a scoped getter supplies it for the two Vibe ids, while the alias's `storeCredentialsAs: "mistral-vibe"` keeps one model credential (O-24). The browser path keeps the redirect-free device grant (B-8); the key path stores a long-lived key inside the OAuth credential (O-25). | The getter is a host-compatibility bridge, not an upstream extension field. It is non-enumerable and returns `undefined` for every other id; remove it when OMP supports the field natively. The key prompt is masked through `secret: true`. |
| Provider headers as a function | OMP 19.4.1 has no header hook but resolves a header function per request (O-6, O-20), which is the supported way to follow a sign-in. | The function gets no session context, so `x-affinity` stays one UUID per process and `prompt_cache_key` carries the session (P-18, Q-1). |
| Static catalogue, no discovery | `discoverModels` and `fetchDynamicModels` never ran for an extension provider in 19.4.1 (O-9). | Ids, windows, and prices are maintained by hand; a new seat model needs a code change and a release (Q-4). |
| Per-call rewrite instead of `extraBody` | `extraBody` is fixed when the model is registered, while the turn fields vary per call (S-3, O-7). | Every request passes through a hook, and the hook must recognise its own provider before touching anything. |
| Strip `reasoning_content` from the transcript | Mistral's assistant schema has no such field and answers `422` with a native provider's replay (P-22). | The shaper edits the caller's messages; reasoning that the transcript carries as typed parts stays untouched. |
| Transcript-derived turn identity | `turn_start` fires per model call, so it cannot delimit a user turn (S-2). No per-session counter is kept. | The message id depends on the message list the host actually sends, so a host that trims the transcript yields a different id (F-8). |
| Per-request deadline on outbound calls | A login, refresh, or probe must fail on its own deadline instead of waiting on a dead socket (`http.ts`). | The deadline applies to the extension's own calls only; the chat stream is bounded by OMP (O-13). |
| Optional capture proxy through `MISTRAL_VIBE_BASE` | One environment variable redirects every call through `scripts/capture-proxy.ts` for evidence capture. | A proxied stream can trip a spurious brotli decode in OMP (F-9, Q-7); production uses the direct base. |
| List prices for the meter | OMP prints `free` when all four `cost` rates are zero (M-2, O-5). | Prices are maintained data that can drift from the vendor page; a missed update misreports cost, not billing. |
| Undocumented compat key for thinking parts | Mistral streams typed parts and OMP parses them only with `mistralReasoningContentParts` (P-14, O-12). | The key can change without notice; a missing flag loses reasoning text silently (F-5). |
| Retry the token endpoint before throwing | OMP blocks a credential for five minutes after any refresh throw (B-11). | A rotation lost in flight is still unrecoverable and needs one `/login` (B-10). |

## Failure handling

The failures recorded in the ledger, and what removes each one:

| ID | Symptom | Cause | Handled by |
|---|---|---|---|
| F-1 | `No API key found for mistral-vibe` after an outage | A refresh threw and OMP blocked the credential for five minutes (B-11) | Waiting out the block, or one `/login`. |
| F-2 | The same message persists | A refresh token was lost in a rotation whose response never arrived (B-10) | One `/login`; no client-side recovery exists. |
| F-3 | `402 billing_api_budget_exhausted` | The request lost the Vibe client shape and billed the API allowance (B-3) | The identity block and the per-call rewrite; compare the meters as described in [billing.md](billing.md). |
| F-4 | `422 extra_forbidden` on `store` or `thinking` | A proxy or host changed the base URL, or a compat flag was removed | `compat.supportsStore: false`; `thinking` deleted on every call. |
| F-5 | No thinking text in OMP | `compat.mistralReasoningContentParts` absent | Set on every model; verify with a print-thoughts run. |
| F-6 | Slow or stalled turn | Upstream silence beyond OMP's stream watchdog (O-13) | Capture timing, then lower `providers.streamIdleTimeoutSeconds` to force a retry. |
| F-7 | A model shows `free` | All four `cost` rates are zero (M-2) | Give every paid id its list price; see [pricing.md](pricing.md). |
| F-8 | `message_id` repeats across user turns, or a tool round trip reports `main_call` | The transcript classifier lost its user count, or the message list is not the one sent | Keep `turnFieldsFor` on the outgoing `messages`; verify with a two-call capture. |
| F-9 | `Decompression error: BrotliDecompressionError` on a proxied turn, answer still arrives | Seen once behind the capture proxy with no compressed upstream body (Q-7) | Retry if output stops; use the direct base for production. |

The token endpoint and OIDC discovery are the only requests the provider
retries: three attempts in total, 400 ms then 800 ms apart, a server
`Retry-After` taking precedence up to a five-second cap, and no retry on 4xx. A
chat request is never retried by the provider — OMP owns the transport and its
retry policy. Every outbound call the extension makes itself is bounded by
`MISTRAL_VIBE_HTTP_TIMEOUT_MS` (default 15000). Tenant and quota reads fail soft
and return `undefined`, because neither can repair a broken credential and both
are conveniences.

Operationally, the symptoms above are separated with `CAPTURE_TIMING`,
`/mistral-vibe doctor`, and the credential-block query listed in
[guides/diagnostics.md](guides/diagnostics.md).

## Design constraints worth restating for porters

- Billing depends on request shape (B-6). The identity block, the user agent,
  and the per-call metadata are load-bearing; a cleanup that removes them moves
  traffic to the API allowance (F-3). Mistral's own notice points the same way
  (C-6), so treat seat billing as a measured, re-checkable property rather than
  a guarantee (Q-2).
- The provider id is the credential key (O-15). Renaming it leaves the old row
  unread, and no supported path migrates it: one `/login` follows a rename.
- OMP's whitelist drops unknown model keys silently (O-1), so a typo in a
  catalogue key produces a model with missing features, not an error.
- Model rows are projected at registration, so a catalogue edit needs a restart;
  the header function is not, so a tenant discovered later is picked up at once.
- The provider owns no transport, no session store, and no policy for the chat
  stream; anything that looks like a protocol feature should be checked against
  the OMP surface before it is implemented here.

## Documentation map

| Document | Covers |
|---|---|
| [README.md](../README.md) | What the provider is, install, commands, and the model table. |
| [docs/README.md](README.md) | Index and reading order. |
| [billing.md](billing.md) | Which allowance a turn reaches and how the meters are read. |
| [pricing.md](pricing.md) | Catalogue, cost rates, output caps, and the update procedure. |
| [reasoning.md](reasoning.md) | Accepted levels, resolution order, clamping, picker projection. |
| [protocol/requests.md](protocol/requests.md) | Request body, headers, and metadata block. |
| [protocol/streaming.md](protocol/streaming.md) | The three stream phases and typed content parts. |
| [protocol/sessions.md](protocol/sessions.md) | Session identity, turn boundaries, and compaction. |
| [omp/extension-api.md](omp/extension-api.md) | The model projection and event surface OMP actually implements. |
| [omp/compatibility.md](omp/compatibility.md) | Version matrix and keys that exist only in pi. |
| [guides/install.md](guides/install.md) | Installation and first sign-in. |
| [guides/commands.md](guides/commands.md) | `/mistral-vibe` and its arguments. |
| [guides/diagnostics.md](guides/diagnostics.md) | Stalls, outages, and credential blocks. |
| [guides/capture-proxy.md](guides/capture-proxy.md) | Capturing a turn with the evidence proxy. |
| [guides/porting.md](guides/porting.md) | Porting the technique to another harness. |
| [findings.md](findings.md) | The evidence ledger every claim above cites. |
