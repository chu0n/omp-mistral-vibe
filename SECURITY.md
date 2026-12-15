# Security policy

## Supported versions

| Component | Supported | Tested against |
|---|---|---|
| OMP extension | Current | Tested on stock OMP `19.6.1`; earlier version-specific observations remain in the evidence ledger |
| Standalone proxy | `0.1.0`, source only (`private: true`) | Node `20.10` or newer |
| Capture proxy | Repository `main` | Development instrument; not supported for production |

Older versions receive no fixes. There is no long-term support branch or backport
policy. A security fix lands on `main` and in the next release. A change to the
provider id, the credential format, or the request shape is a compatibility event,
not a patch-level change. Dated host results are in
[docs/evidence.md](docs/evidence.md#r10-omp-1949-compatibility-recheck); a moving
registry tag is not proof of what a checkout contains.

## Reporting a vulnerability

Use the repository's private security advisory feature. Do not open a public issue
when the report involves a credential, a token, a tenant or account identifier, a
proxy client token, a capture log, or an account-specific request.

Include the affected component (extension, standalone proxy, capture proxy, or a
documentation claim), the version or commit tested, the impact and required
conditions, a minimal reproduction with placeholders, and whether the issue is
already public or reported upstream. Do not include a live credential, refresh
token, full tenant identifier, client token, or unredacted capture. If a credential
may have been exposed, rotate it in the vendor console first and say so. Use
angle-bracketed placeholders such as `<id token>`, `<organization id>`, and
`<session id>`.

There is no response-time SLA. A vulnerability in OMP, in Mistral's service, or in
a third-party client is out of scope here; report it to that project.

## Credential model

The extension uses OMP's own credential store. Explicit methods write the
credential the model provider reads:

| Method | Stored credential | Refresh | Tenant |
|---|---|---|---|
| Browser OIDC | Signature-validated ID token with issuer/client/audience/subject binding | Rotating refresh token | Organization and workspace discovered at sign-in |
| Device code | The same bound OIDC credential | Rotating refresh token | Organization and workspace discovered at sign-in |
| Console key sign-in | Minted API key, stored in OAuth shape with `mode: "api_key"` | None | Not required |
| Use an API key | Pasted key, stored in OAuth shape with `mode: "api_key"` | None | Not required |

The provider id is `mistral-vibe`, and it is also the one login entry. OMP keys a
credential by the exact provider id, so a credential stored under an older id is
unread and is not migrated; one sign-in against the current id is the remedy.

Every explicit login passes the account-risk gate before a browser, device code,
network request, or credential write. The warning names API/PAYG billing and
account restriction or ban risks. A blank answer or rejection stores nothing.
Refresh and normal turns do not ask again.

OMP persists the credential in its own store. The extension never writes a
credential file and never prints or logs the value. It writes four local caches,
all requested with mode `0600` and none containing a token:

- The tenant cache: the organization and workspace identifiers used in request
  headers. Browser and device OIDC use it.
- The quota cache: the last seat and API meter reading.
- The live-roster cache: the last successful model catalogue for one profile,
  endpoint, credential, and tenant. Model facts only; the identity appears as a
  filename digest.
- The status-display preference file: the chosen form and context toggle.

The API-key path is long-lived and validates authenticated coding access before
storage. Budget visibility is not authentication or entitlement proof: a member
may lack usage-reporting permission. A missing meter stays unknown and never
proves seat billing. Authentication rejection still fails sign-in. The refresh
handler is never called for an API-key credential.

Browser and device OIDC store the ID token as the API bearer. It lives about
fifteen minutes. Signatures, issuer, client audience, authorized party, nonce and
time claims are checked before initial storage; refresh also preserves the signed
subject. The OAuth access token is not substituted for an API ID token.

A bound ID token is sent only to the origin of its audience, or to a regional
origin the issuer's own CLI registrations declare for that audience
(`api.eu.mistral.ai`, `api.us.mistral.ai` for `api.mistral.ai`). Any other
origin, scheme downgrade, or credential in the URL is refused before the token
is attached.

Refresh uses the stored issuer/client binding, not a changed environment setting.
Discovery and signing keys are fetched before the single-use POST. After the POST
starts, a bounded rotation and validation can finish despite a cancelled turn so
the host can retain the replacement. A missing fresh ID token is not permission
to keep using an expired bearer.

The single-use grant itself is guarded by OMP, not by this plugin. The host holds
a per-row refresh lease, re-reads the row under that lease, persists the rotation
with compare-and-set, hands the lease back when another refresher's lease lapsed,
and blocks the row for five minutes after any failure it cannot read as
definitive. Its built-in providers keep no local "maybe spent" state, and neither
does this plugin: nothing about a refresh attempt is written beside the
credential. The standalone proxy records how many ambiguous attempts can have
reached the issuer under its own lock, so a process restart does not add retries.

What the plugin decides is the verdict OMP acts on. Only a failure that cannot
change disables the row: the token endpoint refused the grant (`invalid_grant`),
or the stored credential cannot address a grant at all (pre-OIDC row, missing
issuer/client binding, or a minted token with no subject). Every other failure —
a refused connection, a 4xx without `invalid_grant`, a 5xx, a dropped or
unreadable answer, a rotated token that failed validation — keeps the grant, and
OMP retries the row after its block. A spent grant then answers `invalid_grant`,
which is the only way the plugin learns the grant is dead.

OMP joins concurrent row refreshes. One serial caller can inherit a failed
exchange's verdict within five seconds, so usage and request auth do not both
send the same grant. The handoff is per process, bounded, and never written to disk.

A lost rotation response therefore gets a retry before the plugin asks for
`/login`. If the issuer spent the token and the replacement was lost, the retry
confirms the grant is dead. An old grant whose
issuer/client binding cannot be established safely needs a fresh sign-in: the
plugin does not send it to a guessed issuer.

The TUI `/login` prompt masks the API key because the provider marks the prompt
`secret: true`. The terminal login path uses the host's standard input handling,
which does not mask in the tested release; its scrollback can retain the pasted
line. The provider never logs or prints the key, refuses to quote an unrecognized
answer, and never passes the key on a command line. Use a dedicated key, prefer the
TUI on a shared screen, clear the scrollback after a terminal login, and rotate the
key if it may have been retained.

On Windows, `0600` is advisory: NTFS access follows the profile directory's ACL. A
2026-12-05 check found the proxy credential, its data directory, and the OMP cache
files inheriting only `SYSTEM`, `BUILTIN\Administrators`, and the account. Do not
claim POSIX-equivalent protection on Windows; re-read `icacls` after moving a cache
to a shared or non-profile directory.

## Standalone proxy credentials

`mistral-vibe-proxy` keeps its own credential in a per-user data directory
(locations in [proxy/README.md](proxy/README.md#credential-storage)). It contains
`credentials.json` and `tenant.json`, both written with mode `0600` through a
temporary file and an atomic rename. A lock file serialises credential writes and
refreshes, including across processes. The proxy refuses a data directory inside a
git worktree and never reads OMP's or the Vibe CLI's credential store.

A static key is used only when passed explicitly: `VIBE_API_KEY`, `--api-key`,
`--api-key-file`, or `MISTRAL_VIBE_PROXY_API_KEY_FILE`. Ambient `MISTRAL_API_KEY`
is deliberately ignored, because an ambient key could authenticate and bill the
API allowance. `serve` validates a static key against the budget endpoint before
the port opens and exits if it has no `vibe_budget`; that check confirms
visibility, not key type or future routing.

There is no implicit `.env` loading. Load a file explicitly, for example
`node --env-file=.env proxy/main.mjs serve`. `.env.example` contains placeholders
only; the actual `.env` is ignored, and its permissions are the operator's
responsibility.

The proxy is a single-account, single-user bridge. It is not a multi-tenant
gateway, does not pool accounts, and provides no per-client authorization beyond
the shared client token.

## Logging

The extension does not log a credential. `/mistral-vibe doctor` reports credential
presence and the status code of two probes; it discards response bodies and never
prints the bearer. Error messages may include an HTTP status and a short vendor
reason, not a token, a request body, or a header value. The status table prints a
session id prefix and, in strict mode, a metadata note; it does not print a tenant
identifier.

`scripts/capture-proxy.ts` records `authorization` as `Bearer len=<n>`; every key,
token, cookie, secret, and `x-external-*` header as `<redacted>`; messages as role
summaries; tools as a count; and the metadata block as sent. In forward mode it
records small JSON responses up to 8000 characters. With `CAPTURE_TIMING=1` it
records one row per streamed chunk; adding `CAPTURE_SSE=1` records up to 400
characters of chunk text, which can include answer and thinking content. A capture
log can therefore contain prompts, answers, session identifiers, and model choices.
Keep it on the machine that produced it, do not commit it, and do not attach it to
a public issue without redaction. `*.log` and `capture.log` are gitignored.

Proxy logs carry request metadata only: request id, method, path, status, upstream
status, and for a generation the model and stream flag. They never carry a header
value, a credential, or a body. A redaction pass replaces bearer tokens,
three-part JWT-shaped strings, `sk-`-prefixed keys, and registered secrets in the
fully formatted line, so a value that slips into an error message is still caught.
Tenant and subject values appear only as an eight-character prefix. Logs go to
standard error in text or JSON; there is no file sink and no retention policy.

## Proxy exposure

- **Loopback by default.** `serve` binds `127.0.0.1:8790`. A non-loopback bind
  without `--token` is refused unless `--allow-anonymous` passes. That flag is an
  explicit acceptance of the risk, not a supported production posture.
- **Client token.** With `--token`, every `/v1` request must present it as
  `Authorization: Bearer <token>`, `x-api-key`, or `api-key`. Comparison is
  constant-time over SHA-256 digests. `/healthz` is unauthenticated and reports
  liveness only. The token is one shared secret; the proxy does not identify
  individual clients.
- **Origin.** A request carrying `Origin` must match one of the `--allow-origin`
  values. There is no wildcard CORS. An unlisted origin is refused with `403`
  before routing.
- **Host.** On a loopback bind, `Host` must match the bound loopback address and
  port. For an external name, list it with `--public-host`; a non-loopback bind
  without one accepts any `Host`, so put the proxy behind a reverse proxy that
  validates the name if it is exposed beyond a trusted network.
- **Bounded input.** Bodies are capped by `--max-body-bytes` (32 MiB default) and
  rebuilt from an allowlist. Every response carries `x-request-id`.
- **No built-in TLS.** The server speaks HTTP. Keep it on loopback, or terminate
  TLS in a front end that also enforces authentication and a size limit. A client
  token is not encryption.
- **No rate limit.** There is no per-client quota or throttling. A local process
  that holds the token can consume the seat as fast as the upstream allows.
- **Vendor risk.** Using a Vibe seat from a third-party harness is subject to
  Mistral's [allowance rules](https://docs.mistral.ai/admin/billing-usage/subscriptions)
  and account terms. The measured request shape is not a guarantee that the seat
  keeps paying, and the account can be limited, suspended, or closed. Pay-as-you-go
  can charge prepaid credits on whichever allowance the vendor bills; the Vibe
  meter is not a spending cap.

`--shape minimal` is a debugging mode. It sends no Vibe client shape, so turns can
bill the API allowance. Do not use it in a deployment.

## Privacy

`MISTRAL_VIBE_PRIVACY=strict` is honored by the extension; the proxy has the same
switch as `--privacy strict`. It removes four machine fields from the request
metadata before it leaves:

| Data | Default | `strict` |
|---|---|---|
| Bearer token, tenant headers | Sent | Sent |
| `user-agent`, `x-affinity` | Sent | Sent |
| Billing metadata: `client_name`, `call_source`, `call_type`, `session_id`, `message_id`, `host_kind` | Sent | Sent |
| Machine fields: `os`, `arch`, `os_version`, `terminal_emulator` | Sent | Dropped |
| Prompt text, tool definitions, model id | Sent | Sent |
| Telemetry from this project | None | None |

Strict mode is a fingerprint control, not anonymity: the session id, the
workspace, the model, the prompt, the tool definitions, and the conversation still
reach Mistral. The billing metadata stays because it is the measured seat marker;
removing it removes that marker, while Mistral's published policy already assigns
third-party harness usage to the API allowance. The tenant headers stay because a
device-grant credential is rejected without them. The request carries no
`prompt_cache_key`; the session id and `x-affinity` are the only session-derived
identifiers.

The extension sends no telemetry of its own. Its traffic goes to the configured API
base and the configured OIDC issuer. The proxy sends no telemetry. The capture
proxy logs locally and makes no outbound call unless started in forward mode.

If a deployment needs stronger separation, use a dedicated account and a dedicated
OMP profile rather than relying on strict mode.

## Trust boundaries

- **OMP host.** The extension runs inside OMP with the host's privileges. OMP owns
  the credential store, transport, session store, and stream watchdog. A
  compromised host or a malicious extension in the same process is outside this
  project's boundary.
- **Console origin.** `MISTRAL_VIBE_CONSOLE`, `--console`, and the browser row's
  sign-in-target prompt move browser sign-in. A malicious console can collect the
  PKCE approval and phish the account holder. Leave them unset, or point them only
  at a console you trust.
- **API base.** `MISTRAL_VIBE_BASE` replaces the default API base for the
  extension. OIDC requests require the bound HTTPS origin or an explicit loopback
  capture override. Usage refuses to send a bearer whose audience cannot be
  established; an issuer's discovery document does not prove the bearer belongs
  to a particular API resource. Session start can save a legacy row's known
  audience for later usage probes; the cache keeps metadata, not the bearer.
  API keys follow the configured base. Use a loopback capture proxy only if
  you trust it with the bearer and prompts.
- **OIDC issuer.** `VIBE_CLI_OIDC_ISSUER` and its siblings choose the issuer for
  a new browser/device sign-in. Stored grants retain their binding, so an
  environment change cannot redirect their refresh traffic. Leave overrides unset
  outside a controlled deployment or test.
- **Proxy upstream and clients.** `--upstream` and `MISTRAL_VIBE_BASE` have the
  same effect for the proxy. Any local process that can reach a loopback proxy
  without a token can spend the seat; with a token, any holder can. Do not expose
  the port to a network you do not control.
- **Capture proxy.** This loopback debugging instrument forwards credentials but
  logs only fixed labels, hashed identifiers, shapes and recognized counters.
  OAuth/token endpoints and redirects are refused; bodies, logs and reads are
  bounded. Never expose it beyond loopback or leave it in normal traffic.
- **Local caches and roster.** The tenant, quota, roster, and display caches contain
  account metadata but no token. The roster cache is a live model catalogue for the
  identity that fetched it and is never shared across credentials, workspaces, or
  endpoints. Reviewed ids, prices, and ladders are hand-maintained; a wrong value
  misreports cost or makes a model unavailable; it does not grant access. The
  default is live discovery; the static opt-out uses reviewed rows. An unreviewed
  live id is included with zero rates, its vendor context and ladder when
  supplied, and null planning caps; no wire cap is sent. Browser/pasted keys are stored in OMP's OAuth slot
  with `mode: "api_key"` so the supported row modifier can restore pricing; they
  are still API keys, not refreshable grants.

## Dependencies and review surface

Neither package has a runtime dependency. OMP loads `extensions/index.ts` as
TypeScript, and the proxy runs on Node `20.10` or newer using only `node:`
built-ins and the host's `fetch`. There is no build step, bundle, installed module,
post-install script, or lockfile because there are no dependencies. The files in
this repository are the files that run.

Development tooling is Bun, Node, and OMP; it is not shipped here. A change that
adds a dependency, a build step, or a download at install time is a security review
event and a design change, not a convenience.

The review surface is small: `extensions/lib/provider.ts` and `request.ts` for the
client identity, headers, and per-call rewrite; `catalog.ts` for the roster fetch,
validation, enrichment, and cache; `plan.ts` and `device-auth.ts` for the device
grant, refresh, tenant discovery, and credential lifecycle; `proxy/auth.mjs`,
`store.mjs`, and `main.mjs` for the proxy credential and startup checks;
`proxy/roster.mjs` for its independent roster; `proxy/server.mjs` and `shape.mjs`
for the exposure guards and upstream body; `scripts/capture-proxy.ts` for the
redaction rules; and this page plus [docs/evidence.md](docs/evidence.md) for the
boundary claims.

The offline suites are run manually; no hosted CI matrix result is claimed here. Do
not assume a check ran because a workflow file exists.

## Out of scope

- Vulnerabilities in OMP, its plugin loader, credential store, or transport.
- Vulnerabilities in Mistral's service, OIDC issuer, console, or API.
- Account configuration: workspace choice, seat status, plan eligibility, billing.
- Mistral's attribution rule, allowance policy, or a decision to limit or close an
  account. These are vendor-policy risks recorded in
  [docs/diagnostics.md](docs/diagnostics.md#billing-diagnosis), not vulnerabilities
  in this repository.
- A deliberate `--allow-anonymous` bind, a non-loopback bind without a token, or a
  proxy on an untrusted network.
- A local process that can reach a loopback proxy with no token; set a token if it
  is not trusted.
- Compromise of the host, operating system, terminal, shell history, or a
  credential store outside this repository.
- Third-party clients, SDKs, reverse proxies, TLS terminators, and middleboxes.
- Model output quality, safety, or content policy.
- The npm registry, the GitHub platform, or a future distribution channel.
