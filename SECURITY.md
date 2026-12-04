# Security policy

## Supported versions

The 0.1.x line is supported for both packages: the extension in `package.json`
and the proxy in `proxy/package.json`. Other versions receive no fixes.

## Reporting a vulnerability

Use the repository's private security advisory (Security, then "Report a
vulnerability"). Do not open a public issue when the report involves a
credential, a token, a tenant id, a proxy token or a capture log: those are
live material and an issue is visible before it can be fixed.

## Credential model

**Extension.** The plugin supports two credentials in OMP's OAuth slot:

- **Launch browser:** the account's OIDC **id token** is the access value, with
  a rotating refresh token and expiry (B-1).
- **Use an API key:** a Vibe API key is the access value, marked
  `mode: "api_key"`; it has no refresh token and is never refreshed (B-15).

OMP persists either credential in `~/.omp/agent/agent.db`. The plugin never
writes a credential file.

- The id token lives about 15 minutes; OMP refreshes it before expiry (B-9).
- Mistral rotates the refresh token on every refresh. A rotation whose response
  is lost cannot be recovered client-side and needs one `/login` (B-10, F-2).
- The API key is long-lived. The TUI `/login` field is masked because the
  plugin sends `secret: true`; the terminal `omp login mistral-vibe-api-key`
  path does not mask echoed stdin, so that terminal may retain the pasted line
  in scrollback. The plugin never logs or prints the key. Use a dedicated key
  and rotate it if needed.
- The provider id is `mistral-vibe`. OMP keys credentials by the exact id, so a
  credential under an older id is never read and cannot be migrated; one
  `/login` after the rename is required (O-15).
- Two caches are created with mode `0600`: `mistral-vibe-tenant.json`
  (organization and workspace ids) and `mistral-vibe-quota.json` (seat meters).
  Neither holds a token or authenticates anything. The tenant cache is only
  used by the browser credential; an API key reads the meters without it.

**Proxy.** `mistral-vibe-proxy` keeps its own credential in a per-user data directory:
`%APPDATA%\mistral-vibe-proxy`, `~/Library/Application Support/mistral-vibe-proxy`, or
`$XDG_CONFIG_HOME/mistral-vibe-proxy`. `credentials.json` and `tenant.json` are mode
`0600`, written through a temporary file and an atomic rename, and a lock file
serialises refreshes. The proxy refuses a data directory inside a git worktree.

A static key is used only when passed explicitly: `VIBE_API_KEY`, `--api-key`,
`--api-key-file` or `MISTRAL_VIBE_PROXY_API_KEY_FILE`. Ambient `MISTRAL_API_KEY` is
deliberately ignored, because a Studio key there would silently bill the API
allowance instead of the seat.

## Logging

**Capture proxy (`scripts/`).** `authorization` is recorded as a length only,
`Bearer len=<n>`. Every other header is logged as sent, so a capture carries
the tenant headers, `x-session-id` and the user agent; `messages` are reduced to
role summaries and `tools` to a count, while `metadata` is kept. Forward mode
logs JSON responses up to 8000 characters (model list, budget).
`CAPTURE_TIMING=1` logs one row per chunk; adding `CAPTURE_SSE=1` records up to
400 characters of each chunk's text — answer and thinking content — so such a
log stays on the machine that produced it.

**Proxy (`proxy/`).** Logs carry request metadata — id, method, path, status,
upstream status, and for a turn the model and stream flag — never a header
value, a credential or a body. A redaction pass also replaces bearer tokens,
JWT-shaped strings and known secrets. The workspace id appears only as an
eight-character prefix, in `login`, `status` and the proxy-status payload; no
token is printed.

`.gitignore` covers `*.log` and `capture.log`; `proxy/.gitignore` covers
`*.key`, `.data/` and `credentials.json`.

## Proxy exposure

- **Loopback by default.** `serve` binds `127.0.0.1:8790`. A non-loopback bind
  without `--token` is refused unless `--allow-anonymous` accepts the risk.
- **Client token.** With `--token`, every `/v1` request must send it as a
  bearer, compared in constant time; `/healthz` is unauthenticated and reports
  liveness only. Without a token, any local process can spend the seat.
- **Origin and Host.** A request carrying `Origin` must match `--allow-origin`;
  there is no wildcard CORS. On a loopback bind the `Host` header is checked
  against the bound address, which blocks DNS rebinding.
- **Bounded input.** Bodies are capped (`--max-body-bytes`) and rebuilt from an
  allowlist rather than forwarded; every response carries `x-request-id`.
- **Vendor risk.** The proxy is unofficial and unaffiliated. Third-party harness
  use of a seat is subject to Mistral's allowance rules, and the measured shape
  is not a guarantee that the seat keeps paying (C-6, Q-2). Personal,
  single-account use only; it shares no credentials.

## Privacy

`MISTRAL_VIBE_PRIVACY=strict`, honoured by both packages, removes four metadata
fields before a request leaves: `os`, `arch`, `os_version` and
`terminal_emulator`. It does not touch the billing block, because the seat
depends on it (B-5, B-13).

| Data | Default | `strict` |
|---|---|---|
| bearer token, tenant headers | sent | sent |
| `user-agent`, `x-affinity`, `prompt_cache_key` | sent | sent |
| billing metadata: `client_name`, `call_source`, `call_type`, `session_id`, `message_id`, `host_kind` | sent | sent |
| machine fields: `os`, `arch`, `os_version`, `terminal_emulator` | sent | dropped |
| prompt text, tool definitions, model id | sent | sent |

Strict mode is a fingerprint control, not an anonymity control: the session id,
the workspace and the conversation still reach Mistral. The plugin sends no
telemetry (C-1); its traffic goes only to the configured API base and issuer.

## Trust boundaries

`MISTRAL_VIBE_BASE` replaces `https://api.mistral.ai/v1` for the extension, and
every credential-bearing request follows it: turns, the budget read, model and
workspace discovery. A host that receives it receives the bearer token. It is a
debugging control for the capture proxy; never point it at an untrusted host or
a plaintext remote endpoint.

The proxy exposes the same lever as `--upstream` or `MISTRAL_VIBE_BASE`, and the
same rule applies. OIDC overrides (`VIBE_CLI_OIDC_ISSUER` and its siblings, in
either package) move sign-in and refresh traffic, carrying the device code and
the refresh token. Leave them unset outside a test. `--shape minimal` sends no
Vibe client shape, so turns can bill the API allowance; it is a debug mode.

## Dependencies and review surface

Neither package has a runtime dependency. OMP loads `extensions/index.ts` as
TypeScript and the proxy runs on Node 20.10+ built-ins, so the files here are
the files that run: no build step, bundle or installed module to audit. Network
requests start in `fetch` calls to the API base or the configured issuer.
`bun test` runs the extension suite and the proxy tests it discovers;
`cd proxy && node --test test/` runs the proxy on its shipped runtime.

## Out of scope

- Vulnerabilities in OMP itself; report them upstream.
- Vulnerabilities in Mistral's service.
- Account configuration: workspace choice, seat status, credential store.
- A deliberate `--allow-anonymous` bind outside loopback, which is an
  operator's configuration decision.

Evidence for the claims above, with IDs, is in
[docs/findings.md](docs/findings.md). Capture controls are in
[docs/guides/capture-proxy.md](docs/guides/capture-proxy.md); proxy flags and
endpoints are in `proxy/README.md`.
