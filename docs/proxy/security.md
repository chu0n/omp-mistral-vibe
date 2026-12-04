# Proxy security

This page states the security model of `proxy/`: what it holds, who can reach
it, what it writes, and where the boundaries are. It describes the shipped
implementation; the billing and credential evidence behind the claims is in
[findings](../findings.md).

## Assets

| Asset | Where it lives | Why it matters |
|---|---|---|
| OIDC id token and refresh token | Credential file, process memory | Acting as the account; the refresh token is single-use (B-10) |
| Static Vibe key, when used | Environment, key file, or process memory | Same authority as the token pair |
| Organization and workspace ids | Credential file, tenant file, request headers | Identify the billed tenant |
| Conversation content | Process memory and the upstream request | Prompts and answers may be sensitive |
| Client token | Process memory | Grants use of the proxy, not of the account directly |

## Trust boundaries

```mermaid
flowchart LR
  BROWSER[Browser page] -.->|Origin header| PROXY[mistral-vibe-proxy]
  LOCAL[Local process] -->|client token or loopback| PROXY
  PROXY -->|bearer, tenant headers| API[Mistral API]
  PROXY -->|device code, refresh| IDP[OIDC issuer]
  PROXY -->|0600 files| DISK[Data directory]
```

- **The client is untrusted.** It supplies a model id, a body, and optionally a
  client token. Nothing it sends is forwarded verbatim except the message
  content, and no client header reaches the upstream.
- **The upstream and the issuer are trusted endpoints.** `--upstream` and the
  OIDC overrides move where the credential is sent; treat both as debugging
  controls, because every credential-bearing request follows them.
- **The data directory is the at-rest boundary.** It is per user, created
  `0700`, and holds `0600` files.
- **The operator is trusted.** Anyone who can read the credential file can act
  as the account until the token is rotated or the session is revoked.

## Credential storage

| Property | Implementation |
|---|---|
| Location | `--data-dir`, else `MISTRAL_VIBE_PROXY_HOME`, else the per-OS user directory |
| Files | `credentials.json`, `tenant.json`, `credentials.lock` |
| Mode | `0600` on POSIX; advisory on Windows |
| Write | Temporary file in the same directory, `fsync`, `rename` |
| Partial write | Impossible by construction; a crash leaves the old file intact |
| Worktree guard | `serve` and `login` refuse a data directory inside a git worktree |
| Keyring | Not used: it would require a native addon or a child process |

The credential file holds the id token, the refresh token, the expiry, the
refresh generation, the subject, and the tenant ids. It is the only place a
token is written. The proxy does not read the Vibe CLI's store, does not read
OMP's credential store, and does not spawn a process to reach either.

`--api-key`, `--api-key-file`, and `VIBE_API_KEY` select a static key. Ambient
`MISTRAL_API_KEY` is deliberately ignored, because a Studio key in that
variable would be sent as the bearer and could bill the API allowance rather
than the seat. `test/config.test.mjs` pins the rule.

## Client authentication

| Setting | Behaviour |
|---|---|
| `--token` unset, loopback bind | Any client that can reach the port may use the credential; the startup banner warns |
| `--token` set | The token is required on every route except `/healthz` and `OPTIONS`; accepted as `Authorization: Bearer`, `x-api-key`, or `api-key` |
| Non-loopback bind | Refused at startup unless `--token` is set or `--allow-anonymous` is passed |
| Comparison | SHA-256 digests compared with `timingSafeEqual`, plus a length check |
| Failure | `401` with `invalid_api_key`; the supplied value is never logged |

The token is a single shared secret, not a per-client identity: there is no
revocation list, no per-client quota, and no audit trail that distinguishes two
clients holding the same token.

## Network exposure

### Loopback by default

The default bind is `127.0.0.1:8790`. A non-loopback bind without a token is a
configuration error, not a warning, unless `--allow-anonymous` states the risk
explicitly. The proxy serves plain HTTP; TLS belongs to a front end on the same
machine if one is needed.

### Host guard

On a loopback bind, the `Host` header must be `127.0.0.1:<port>`,
`localhost:<port>`, or `[::1]:<port>`, with the port the socket is actually
listening on. This blocks DNS-rebinding requests that resolve a name to
loopback but carry a foreign `Host`.

On a non-loopback bind with one or more `--public-host` values, the header must
match the bound host or one of those values. Without `--public-host`, any
`Host` is accepted because the external name is unknown to the process; this is
a documented limit, not an oversight.

### Origin guard and CORS

A request that carries `Origin` must match an `--allow-origin` value exactly.
The value is normalized to an origin, so a path or query cannot widen it. There
is no wildcard. An allowed origin receives its own value in
`access-control-allow-origin`, a `Vary: origin`, and the methods `GET`, `POST`,
and `OPTIONS`; the allowlist includes `authorization`, `content-type`,
`x-api-key`, `api-key`, and the Anthropic and OpenAI beta headers. Any other
origin receives `403` and no CORS headers. `OPTIONS` is answered before the
client token check, because a browser preflight cannot carry an
`Authorization` header.

### Body handling

The body limit defaults to 32 MiB and is checked while reading, not after
buffering. A body above it answers `413` and closes the connection. Every model
request must declare `application/json`; anything else is `415`.

### Request identity

Every response the router writes carries an `x-request-id` of eight
hexadecimal characters and an `x-mistral-vibe-proxy` version header. The same request
id appears in the log line, so a report can be matched to a log without
exposing a client identity.

## Logging and redaction

Logs go to stderr as text or JSON (`--log-format`). A request line records the
request id, method, path, status, duration, and the upstream status; it never
records headers, query strings, or bodies.

| Event | Fields | Never includes |
|---|---|---|
| `request` | id, method, path, status, ms, upstream | headers, body, query |
| `request.rejected` | id, method, path, reason (`host`, `origin`, `token`) | the supplied token |
| `request.fields_dropped` | id, field names at debug level | field values, message text |
| `upstream.error` | id, upstream status, mapped code | upstream body text, HTML |
| `chat.completed` | id, model, stream flag, upstream status | prompt or answer text |
| `chat.stream_failed` | id, error code | body text |
| `credential.refreshed` | refresh generation | tokens, tenant ids |
| `credential.stored` | kind only | tokens, subject |

Before a line is written, a last-gate redactor replaces three shapes:
`Bearer <value>`, a three-part JWT-shaped string, and an `sk-`-prefixed key. It
also replaces any registered secret of eight characters or more; the client
token and the static key are registered at startup when they meet that length.
The gate runs on the fully formatted line, so a secret that reached a field
name or an error message is still caught.

In output and logs, tenant and subject values never appear in full.
`/v1/proxy/status`, `login`, and `status` print an eight-character prefix; the
budget and status handlers do not echo the token.

## Error surfaces

Client errors use the OpenAI envelope and never include a credential. An
upstream failure keeps its status and code where the code is meaningful: a
`402` remains a `402` with the upstream code, and a `422` becomes a `400` whose
`param` is the rejected field, because that field name is the fastest way to
repair a schema drift. An upstream body is read up to 8 KiB, parsed for a code,
message, and location, and not echoed; an HTML outage page is reduced to the
status number in the message.

A failed refresh is split by cause: a 5xx, a 429, or a network failure
produces `503` with `Retry-After: 30`, while any other 4xx means the grant is
dead and produces `401` with the login remedy. Unlike OMP, which blocks a
provider for five minutes after a refresh failure (B-11), the proxy does not
lock the credential; the next request tries again.

## OIDC rotation

Refresh tokens are single-use (B-10), so a lost rotation is unrecoverable
without a new login. Three measures bound the risk:

1. A refresh runs under an exclusive lock, so two processes cannot trade the
   same refresh token at once.
2. The rotated pair is written before the caller uses the new access token, so
   a crash after the exchange cannot leave the store holding the old token.
3. A transient token-endpoint failure is retried three times in total and then
   reported as `503`; the credential is not marked dead.

Any other 4xx from the token endpoint is treated as final: the manager marks
the credential as needing login, and every later request answers `401` with the
remedy until a new login replaces the record.

## Known limits

- POSIX modes are advisory on Windows; the per-user directory is the boundary.
- No keyring, by design; a native addon or child process would break the
  zero-dependency and no-child-process rules.
- The client token is a single shared secret, with no per-client identity,
  quota, or revocation list.
- There is no rate limiting. A local process that holds the token can consume
  the seat as fast as the upstream allows.
- Logs are the only audit trail, and they are written to stderr; there is no
  file sink and no retention policy.
- The proxy serves plain HTTP on loopback. It does not terminate TLS.
- `--upstream` and the OIDC overrides move credential-bearing traffic; a
  redirect to an untrusted host hands over the bearer.
- Image content is forwarded unchanged and is not validated.
- `--shape minimal` sends no Vibe client shape and may bill the API allowance;
  it exists for debugging, not for daily use.
- The vendor may change how third-party harness traffic is billed (C-6, Q-2).
  That is outside the proxy's control and outside its threat model.

## Reporting

Report a vulnerability through the repository's private security advisory, as
[SECURITY](../../SECURITY.md) describes. Do not open a public issue when the
report involves a token, a tenant id, or a capture log, and do not include a
credential value in any report.
