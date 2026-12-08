# Security policy

## Supported versions

The `0.1.x` line is supported for both packages: the OMP extension declared in
the root `package.json` and the standalone proxy declared in
`proxy/package.json`.

| Component | Supported | Tested against |
|---|---|---|
| OMP extension | `0.1.x` | OMP `19.4.4`; the extension surface was also exercised on `19.4.1` and `19.4.2` |
| Standalone proxy | `0.1.x` | Node `20.10` or newer |
| Capture proxy | Repository `main` | Development instrument only; not supported for production |

Older versions receive no fixes. There is no long-term support branch and no
backport policy yet. A security fix lands on `main` and in the next `0.1.x`
release. A change to the provider id, the credential format, or the request
shape is treated as a compatibility event, not a patch-level change.

## Reporting a vulnerability

Use the repository's private security advisory feature. Do not open a public
issue when the report involves a credential, a token, a tenant or account
identifier, a proxy client token, a capture log, or an account-specific request.
A public issue is visible before it can be fixed.

Include:

- The affected component: extension, standalone proxy, capture proxy, or a
  documentation claim.
- The version or commit you tested.
- The impact and the conditions required to trigger it.
- A minimal reproduction, with credentials and account identifiers replaced by
  placeholders.
- Whether the issue is already public or has been reported upstream.

Do not include a live credential, a refresh token, a full tenant identifier, a
proxy client token, or an unredacted capture. If a credential may have been
exposed, rotate it in the vendor console first and say that you did. Use
angle-bracketed placeholders such as `<id token>`, `<organization id>`, and
`<session id>`.

There is no response-time SLA. The maintainers will use the advisory to discuss
and coordinate the fix. A vulnerability in OMP itself, in Mistral's service, or
in a third-party client is out of scope here; report it to the relevant project.

## Credential model

### Extension

The extension uses OMP's OAuth credential slot. It offers three sign-in methods,
and all write the one credential that the model provider reads:

| Method | Stored credential | Refresh | Tenant |
|---|---|---|---|
| Launch browser (official console PKCE) | A minted Vibe API key, stored as an `api_key` row | None | Not required |
| Use an API key | A pasted Vibe API key, stored as an `api_key` row | None | Not required |
| Device code (experimental, unsupported) | The OIDC id token | A rotating refresh token and an expiry | Organization and workspace discovered at sign-in |

The model provider id is `mistral-vibe`, and it is also the one login entry: the
sheet asks for the account risk first, then the method, and writes the single
slot. OMP keys a credential by the exact provider id, so a credential stored under an
older id is unread and is not migrated. One sign-in against the current id is
the remedy.

All three methods pass an account-risk gate before any browser, device code, or
network action. The gate explains that the Vibe seat is intended for the
official client, that another harness may be treated as unexpected traffic,
that the account can be limited, suspended, or closed, and that usage still
counts against the plan. It requires a typed answer: `yes` or `1` for the
browser, `2` for an API key, `3` for the device grant. A blank answer or `no`
stores nothing. The extension sends this prompt itself because the host's own
warning is read from the built-in provider catalogue and does not apply to a
custom provider.

OMP persists the credential in its own credential store. The extension never
writes a credential file and never prints or logs the value. It writes four
local caches, all requested with mode `0600` and none containing a token:

- The tenant cache: the organization and workspace identifiers used in the
  request headers. Only the device-grant fallback uses it; browser and API-key
  credentials read the meters without it.
- The quota cache: the last seat and API meter reading.
- The live-roster cache: the last successful model catalogue for one profile,
  endpoint, credential, and tenant. Model facts only; the identity appears as a
  filename digest.
- The status-display preference file: the chosen bar form and context toggle.

The API-key path is long-lived. The key is accepted only after `GET /models`
succeeds and `GET /billing/budget` returns a numeric
`vibe_budget.usage_percentage`. A key that authenticates but exposes no Vibe
budget is refused, because it would bill the API allowance. OMP stores the
returned string as an `api_key` credential (`type: "api_key"`, source `login`).
It has no expiry, refresh token, or tenant, and the refresh handler is never
called for it.

The device-grant path stores the id token as the access value. The id token lives
about fifteen minutes. OMP refreshes it before expiry. Mistral rotates the
refresh token on every successful refresh, and the old value becomes invalid.
The extension resolves the tenant before spending the refresh token, because
OMP persists the rotated pair only after the refresh handler returns; a tenant
lookup after the exchange could lose the only usable token. If the tenant
cannot be resolved, the refresh fails without spending the token and one sign-in
remains sufficient. If a rotation response is lost, no client-side recovery
exists: one sign-in is required. OMP also blocks a provider for five minutes
after a refresh throw, during which requests report that no API key was found.

The TUI `/login` prompt masks the API key because the provider marks the prompt
`secret: true`. The terminal login path uses the host's standard input handling,
which does not mask in the tested release; its scrollback can retain the pasted
line. The provider itself never logs or prints the key. Use a dedicated key,
prefer the TUI on a shared screen, clear the scrollback after a terminal login,
and rotate the key if it may have been retained.

### Standalone proxy

`mistral-vibe-proxy` keeps its own credential in a per-user data directory. The
platform locations are listed in [proxy/README.md](proxy/README.md). The
directory contains `credentials.json` and `tenant.json`, both written with mode
`0600` through a temporary file and an atomic rename. A lock file serialises
credential writes and refreshes, including across processes. The proxy refuses a
data directory inside a git worktree.

A static key is used only when passed explicitly:

- `VIBE_API_KEY`
- `--api-key`
- `--api-key-file`
- `MISTRAL_VIBE_PROXY_API_KEY_FILE`

Ambient `MISTRAL_API_KEY` is deliberately ignored. A Studio key in that variable
would authenticate and could bill the API allowance instead of the seat. The
proxy does not read OMP's credential store, and it does not read the Vibe CLI's
credential store.

There is no implicit `.env` loading. If you keep a local environment file, load
it explicitly with Node, for example `node --env-file=.env proxy/main.mjs
serve`. The repository's `.env.example` contains placeholders only and is safe
to commit; the actual `.env` is ignored. File permissions on the environment
file are the operator's responsibility.

A static key is validated against the budget endpoint before the proxy opens
its port. A key with no `vibe_budget` is rejected and the process exits. The
client token is separate from the upstream credential: it is never forwarded
upstream, and a request without it is rejected before any vendor call.

The proxy is a single-account, single-user bridge. It is not a multi-tenant
gateway, does not pool accounts, does not share credentials between users, and
does not provide per-client authorization beyond the shared client token.

## Logging

### Extension

The extension does not log a credential. `/mistral-vibe doctor` reports
credential presence and the status code of two probes; it never prints the
bearer. Error messages may include an HTTP status and a short vendor reason, but
not a token, a request body, or a header value. The status table prints a
session id prefix and, in strict mode, a metadata note; it does not print a
tenant identifier.

### Capture proxy

`scripts/capture-proxy.ts` is a development instrument. It records:

- `authorization` as a length only, in the form `Bearer len=<n>`.
- Every key, token, cookie, secret, and `x-external-*` header as `<redacted>`.
- The remaining headers as sent, which includes `x-session-id` and the user
  agent.
- Messages as role summaries and tools as a count; the metadata block is kept.
- In forward mode, small JSON responses up to 8000 characters, such as the
  model list or the budget response.
- With `CAPTURE_TIMING=1`, one row per streamed chunk with its gap and byte
  count. Adding `CAPTURE_SSE=1` also records up to 400 characters of each
  chunk's text, which can include the answer and thinking content.

A capture log can therefore contain prompts, answers, session identifiers, and
model choices. Treat it as sensitive. Keep it on the machine that produced it,
do not commit it, and do not attach it to a public issue without redaction.
`*.log` and `capture.log` are ignored by the root `.gitignore`.

### Standalone proxy

Proxy logs carry request metadata only: request id, method, path, status,
upstream status, and for a generation the model and stream flag. They never
carry a header value, a credential, or a body. A redaction pass also replaces
bearer tokens, JWT-shaped strings, and registered secrets in the fully formatted
line, so a value that slips into an error message is still caught. The workspace
identifier appears only as an eight-character prefix in `login`, `status`, and
the proxy-status payload. No token is printed.

The proxy writes logs to standard error in text or JSON form. The client token,
the static key, and the OIDC credential are not log fields. A roster refresh logs
its outcome and counts, never the body or a credential. A debug log can
still reveal request paths, model ids, and timing; treat it as operational
metadata, not as anonymous data.

## Proxy exposure

- **Loopback by default.** `serve` binds `127.0.0.1:8790`. A non-loopback bind
  without `--token` is refused unless `--allow-anonymous` is passed. That flag
  is an explicit acceptance of the risk, not a supported production posture.
- **Client token.** With `--token`, every `/v1` request must present it as
  `Authorization: Bearer <token>`, `x-api-key`, or `api-key`. Comparison is
  constant-time. `/healthz` is unauthenticated and reports liveness only. The
  token is one shared secret; the proxy does not identify individual clients.
- **Origin.** A request carrying `Origin` must match one of the `--allow-origin`
  values. There is no wildcard CORS. An unlisted origin is refused with `403`
  before routing.
- **Host.** On a loopback bind, the `Host` header must match the bound loopback
  address and port. For an external name, list it with `--public-host`. A
  non-loopback bind without `--public-host` accepts any `Host` header; that is a
  known limit, so put the proxy behind a reverse proxy that validates the name
  if it is exposed beyond a trusted network.
- **Bounded input.** Request bodies are capped by `--max-body-bytes` (32 MiB by
  default) and rebuilt from an allowlist. The proxy does not forward an unknown
  client field into the strict upstream schema. Every response carries
  `x-request-id`.
- **No built-in TLS.** The server speaks HTTP. Keep it on loopback, or terminate
  TLS in a reverse proxy that also enforces authentication and a request-size
  limit. A client token is not encryption.
- **No rate limit.** The proxy does not implement per-client quotas or request
  throttling. It is a personal bridge, not a shared gateway.
- **Vendor risk.** The proxy is unofficial and unaffiliated. Using a Vibe seat
  from a third-party harness is subject to Mistral's allowance rules and account
  terms. The measured request shape is not a guarantee that the seat keeps
  paying, and the account can be limited, suspended, or closed. The proxy does
  not bypass billing or grant access to another account.

`--shape minimal` is a debugging mode. It sends no Vibe client shape, so turns
can bill the API allowance. Do not use it in a deployment.

## Privacy

`MISTRAL_VIBE_PRIVACY=strict` is honoured by both the extension and the proxy.
It removes four machine fields from the request metadata before the request
leaves:

| Data | Default | `strict` |
|---|---|---|
| Bearer token, tenant headers | Sent | Sent |
| `user-agent`, `x-affinity`, `prompt_cache_key` | Sent | Sent |
| Billing metadata: `client_name`, `call_source`, `call_type`, `session_id`, `message_id`, `host_kind` | Sent | Sent |
| Machine fields: `os`, `arch`, `os_version`, `terminal_emulator` | Sent | Dropped |
| Prompt text, tool definitions, model id | Sent | Sent |
| Telemetry from this project | None | None |

Strict mode is a fingerprint control, not an anonymity control. The session id,
the workspace, the model, the prompt, the tool definitions, and the conversation
still reach Mistral. The billing metadata stays because removing it would move
the turn to the API allowance. The tenant headers stay because a device-grant
credential is rejected without them.

The extension sends no telemetry of its own. Its traffic goes to the configured
API base and the configured OIDC issuer. The proxy sends no telemetry. The
capture proxy logs locally and makes no outbound call unless it is started in
forward mode.

`metadata.session_id` and `prompt_cache_key` are stable identifiers derived from
the OMP session. They are useful for cache affinity and for correlating a
request with a session, and they are not anonymous. If a deployment needs
stronger separation, use a dedicated account and a dedicated OMP profile rather
than relying on strict mode.

## Trust boundaries

- **OMP host.** The extension runs inside OMP with the host's privileges. OMP
  owns the credential store, the transport, the session store, and the chat
  stream watchdog. The extension reads the bearer through the host's credential
  registry and sends it to the configured API base. A compromised host or a
  malicious extension in the same process is outside this project's boundary.
- **Console origin.** `MISTRAL_VIBE_CONSOLE`, `--console`, and the browser
  row's sign-in-target prompt move browser sign-in. A malicious console can
  collect the PKCE approval and phish the account holder. Leave them unset, or
  point them only at a console you trust. The prompt accepts an `http(s)` origin
  without a path; it is the same trust decision as the environment variable.
- **API base.** `MISTRAL_VIBE_BASE` replaces the default API base for the
  extension. Every credential-bearing request follows it: turns, the budget
  read, model discovery, and workspace discovery. A host that receives it
  receives the bearer, the tenant headers, and the prompt. Use it only for a
  local capture proxy or a host you control; never point it at an untrusted or
  plaintext remote endpoint.
- **OIDC issuer.** `VIBE_CLI_OIDC_ISSUER` and its sibling overrides move sign-in
  and refresh traffic. That traffic carries the device code and the refresh
  token. Leave the overrides unset outside a test.
- **Proxy upstream.** `--upstream` and `MISTRAL_VIBE_BASE` have the same effect
  for the proxy. The proxy sends the bearer and the request to that host. The
  same rule applies: a trusted host only.
- **Proxy clients.** Any local process that can reach a loopback proxy without a
  token can spend the seat. With a token, any holder of that token can spend it.
  The token is a shared secret, not a user account. Do not expose the port to a
  network you do not control.
- **Capture proxy.** The capture tool forwards credentials and logs request
  metadata. It is a debugging instrument, not a production gateway. Never expose
  it beyond loopback, and never leave it in the path of normal traffic.
- **Local caches.** The tenant, quota, roster, and display caches contain account
  metadata but no token. The roster cache is a live model catalogue for the
  identity that fetched it; it is never shared across credentials, workspaces, or
  endpoints. The proxy credential files contain tokens and are
  protected by file mode and the per-user directory. On Windows the POSIX mode
  is advisory; access follows the directory ACL.
- **Model roster and reviewed policy.** Membership and the model catalogue are
  fetched over TLS from the configured API base, validated at the boundary, and
  never written into a log with account identifiers. Reviewed ids, prices, and
  ladders are maintained by hand; a wrong value misreports cost or makes a model
  unavailable; it does not grant access. An unreviewed live id is included with
  zero rates, its vendor context and ladder, and a 16 384-token local budget;
  no wire cap is sent. Stock OMP shows the zero card as unknown pricing, so it is not
  presented as free. A wrong base URL is a
  credential-leak path, which is why the base override is treated as a trust
  boundary.

## Dependencies and review surface

Neither package has a runtime dependency. OMP loads `extensions/index.ts` as
TypeScript, and the proxy runs on Node `20.10` or newer using only `node:`
built-ins and the host's `fetch`. There is no build step, bundle, installed
module, or post-install script in the runtime path. The files in this repository
are the files that run. There is no dependency lockfile because there are no
dependencies.

Development tooling is Bun for the extension, its tests, and the capture proxy;
Node for the proxy and its tests; and OMP as the host. Those tools are not
shipped by this repository. A change that adds a dependency, a build step, or a
download at install time is a security review event and should be treated as a
design change, not a convenience.

The review surface is small enough to inspect directly:

- `extensions/lib/provider.ts` and `extensions/lib/request.ts` for the client
  identity, headers, and the per-call rewrite.
- `extensions/lib/catalog.ts` for live roster fetch, boundary validation,
  enrichment, unknown-price rows, and the identity-scoped cache.
- `extensions/lib/plan.ts` and `extensions/lib/device-auth.ts` for the device
  grant, refresh, tenant discovery, and the credential lifecycle.
- `proxy/auth.mjs`, `proxy/store.mjs`, and `proxy/main.mjs` for the proxy
  credential, static-key validation, and startup checks.
- `proxy/roster.mjs` for the proxy's independent roster and its cache scope.
- `proxy/server.mjs` and `proxy/shape.mjs` for the exposure guards and the
  upstream body.
- `scripts/capture-proxy.ts` for the redaction rules.
- `SECURITY.md` and [docs/evidence.md](docs/evidence.md) for the claims that
  describe the boundary.

CI is not configured. The offline suites are run manually, and the live checks
are recorded in the change description or [docs/evidence.md](docs/evidence.md).
Do not assume a check ran because a workflow file exists.

## Out of scope

- Vulnerabilities in OMP itself, its plugin loader, its credential store, or its
  transport. Report them to the OMP project.
- Vulnerabilities in Mistral's service, OIDC issuer, console, or API.
- Account configuration: workspace choice, seat status, plan eligibility, and
  billing state.
- Mistral's attribution rule, allowance policy, or a decision to limit or close
  an account. These are vendor-policy and product risks, recorded in
  [docs/billing.md](docs/billing.md), not security vulnerabilities in this
  repository.
- A deliberate `--allow-anonymous` bind, a non-loopback bind without a token, or
  a proxy placed on an untrusted network. Those are operator configuration
  decisions.
- A local process that can reach a loopback proxy with no token. That process is
  inside the operator's trust boundary; set a token if it is not.
- Compromise of the host, the operating system, the terminal, the shell history,
  or a credential store outside this repository.
- Third-party clients, SDKs, reverse proxies, TLS terminators, and network
  middleboxes.
- Model output quality, safety, or content policy.
- The npm registry, the GitHub platform, or a future package distribution
  channel.
