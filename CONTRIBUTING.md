# Contributing

## What this project is

`omp-mistral-vibe` registers a Mistral Vibe coding seat as a native Oh My Pi
(OMP) provider under the id `mistral-vibe`. It publishes the seat's models,
sends the Vibe client identity on every turn, and stores its credential in
OMP's own credential slot. The repository also contains `proxy/`, an optional
standalone HTTP server for clients that cannot load an OMP extension, and
`scripts/capture-proxy.ts`, the evidence tool used to inspect the wire.

The project is unofficial and unaffiliated with Mistral AI or the OMP project.
It uses the public OAuth client and public API surface that the Mistral Vibe CLI
uses, with the account holder's own subscription. It does not bypass billing,
share credentials between people, or grant access to another account.

The technique has prior art. Public projects including
`dumbzombies/vibe2api`, `Classic298/mistral-gateway`,
`Beiyu114514/mistral2api`, `teppyboy/miserable-proxy`, and
`int3rrobang/smol-omp-vibe-acp` converged on the same broad approach: reuse a
Vibe credential, reproduce the client identity, and expose an
OpenAI-compatible surface. This repository's specific contribution is the OMP
integration, the tenant-before-refresh ordering, and the dated control recorded
in [docs/evidence.md](docs/evidence.md). Do not describe the project as the
first implementation of the pattern.

Read [docs/billing.md](docs/billing.md) before changing anything that touches
authentication or request shaping. Read [docs/evidence.md](docs/evidence.md)
before adding a claim to a document.

## The rule that outranks the others

Never move traffic off the Vibe seat. The API decides the billing bucket from
the request shape: the bearer, the two tenant headers, the Vibe user agent, a
stable affinity value, and metadata with `client_name: "vibe_client"` and
`call_source: "vibe_code"`. A request that authenticates but lacks the client
shape bills the API allowance. A request that carries the shape bills the Vibe
seat. This is a measured behavior, not a vendor guarantee; the policy risk is
recorded in [docs/billing.md](docs/billing.md).

The billing-critical code is:

- `vibeMetadata()` and the provider header function in
  `extensions/lib/provider.ts`
- `shapeRequestBody()` in `extensions/lib/request.ts`
- `proxy/shape.mjs`

Do not tidy these files, add fields the Vibe CLI does not send, or remove a
compat flag because it looks redundant. The flags keep OMP's additions inside
the schema the API accepts. `--shape minimal` in the proxy is a debug mode, not
a supported deployment.

## Development setup

The repository is plain source. There is no build step and no runtime
dependency. The supported toolchain is OMP, Bun for the extension, its
tests, and the capture tool, and Node `20.10` or newer for the proxy.

The authoritative setup instructions, environment matrix, platform notes,
capture-proxy invocation, and release checklist are in
[docs/development.md](docs/development.md). Use that page rather than repeating
its commands in a new guide.

A working checkout normally follows this sequence:

1. Run `omp plugin link .` from the repository root.
2. Start a new OMP session so the extension is loaded.
3. Sign in through `/login`, or through `omp login mistral-vibe` from a
   terminal; the sheet asks for the account risk first, then the method.
4. Select a model as `mistral-vibe/<wire id>`.

The provider id is `mistral-vibe`, and it is also the one login entry.
`MISTRAL_VIBE_METHOD` selects a method for automation. OMP keys
credentials by the exact provider id, so changing the id is a sign-in event, not
a display change. Model references are `mistral-vibe/<wire id>`; the command
remains `/mistral-vibe`.

`MISTRAL_VIBE_BASE` moves the API base for the extension and is read when the
provider registers. Changing it requires a restart. A new sign-in does not
require a restart, because the provider's headers are a function resolved on
every request. The proxy is a separate package under `proxy/`; it does not read
OMP's credential store and does not load a `.env` file implicitly.

## Repository layout

| Path | Contents |
|---|---|
| `extensions/index.ts` | Extension entry point: provider registration, the `/mistral-vibe` command, request hook, session timer, and status painting. |
| `extensions/lib/` | Provider catalogue and headers (`provider.ts`), per-call shaping (`request.ts`), risk gate and login methods (`plan.ts`), console browser sign-in (`browser-signin.ts`), OIDC device-grant fallback (`device-auth.ts`), outbound deadline (`http.ts`), and the wordmark (`branding.ts`). |
| `proxy/` | The standalone `mistral-vibe-proxy` package: HTTP server, four dialect adapters, shaping, credential store, configuration, logging, and its own tests. |
| `tests/` | The Bun suite, including the provider contract and the proxy tests Bun discovers. |
| `proxy/test/` | The proxy suite on its shipped Node runtime. |
| `scripts/` | `capture-proxy.ts`, the evidence instrument. It is never loaded by OMP or by the proxy. |
| `docs/` | The flat documentation set. Start at [docs/README.md](docs/README.md). |
| `assets/` | The Mistral wordmark printed by the command. |
| Root files | `README.md`, `CONTRIBUTING.md`, `SECURITY.md`, `HANDOFF.md`, `LICENSE`, `package.json`, `.env.example`, `.gitattributes`, `.gitignore`. |

## Checks

Run the checks that match the change. The first three are offline and are the
minimum before a commit that touches code, tests, configuration, or docs. The
authoritative command reference, including the capture-proxy workflow and the
live-check procedure, is [docs/development.md](docs/development.md); the table
below states the acceptance criteria.

| Command | What it proves | Requirements |
|---|---|---|
| `bun test` | The Bun run. It includes the extension suite and the proxy tests Bun discovers. | Bun; offline |
| `npm run test:proxy` | The proxy suite on Node. | Node `20.10` or newer; offline |
| `omp plugin doctor` | The linked package parses and the host reports its health summary. It reports no errors, including a `plugin:omp-mistral-vibe` line; the total includes every installed plugin, so compare the error count. | OMP; offline |
| `omp models mistral-vibe` | Every catalogue model with context, output cap, ladder, and vision flag. | A stored `mistral-vibe` credential |
| `/mistral-vibe doctor` | Live `GET /billing/budget` and `GET /models` probes, reported as status codes only. | A stored credential and network access |

Two distinctions matter:

- `omp plugin doctor` is the host's plugin health check. `/mistral-vibe doctor`
  is this provider's live connectivity command. They are different checks and
  neither substitutes for the other.
- `bun test` discovers the proxy suite, but that is not a substitute for
  `npm run test:proxy`. The Node run proves the proxy works on the runtime it
  ships on. Run both.

Live checks are not part of the automated suite. Record what you ran and what
you observed in the change description. For a credential or shaping change,
record the seat and API meter readings before and after one short turn, with
account identifiers removed.

## Change procedures

The edit sequence and test commands for each change type are in
[docs/development.md](docs/development.md). This section states the invariants a
change must preserve and the documents it must update.

### Adding or changing a model

The catalogue is static in both packages. OMP can call `fetchDynamicModels` for
an extension provider, but a live row carries no price or reasoning ladder, so
this provider registers no hook. Take the id, context window, and
vision flag from the seat's live `GET /v1/models` response. Take the reasoning
ladder and output cap from the vendor model card. Take the price from the
vendor price page or price list.

Make the change in all of these places:

1. The `CATALOG` array in `extensions/lib/provider.ts`.
2. The mirror in `proxy/catalog.mjs`.
3. The provider tests and the proxy catalogue test.
4. [docs/models.md](docs/models.md).
5. The dated entry in [docs/evidence.md](docs/evidence.md).

Set `maxOutput` only where the vendor publishes a cap. Rows without one fall
back to `MAX_TOKENS` (32000). Keep `cacheWrite: 0`; Mistral publishes no
cache-write fee. A paid id must have at least one non-zero rate, or OMP renders
it as free. `PLAN_MODEL_COUNT` derives from the array; do not hard-code a count
in status text or tests. Restart OMP after a catalogue edit because model rows
are projected at registration.

### Changing a price

Change the extension row, the proxy row, [docs/models.md](docs/models.md), and
the evidence entry. Every record carries four USD-per-million rates: `input`,
`output`, `cacheRead`, and `cacheWrite`. The last one is zero on every current
row. A paid model with four zero rates is a defect: OMP labels it free and the
spend display stops being meaningful. State the read date in the evidence entry
so a later maintainer knows whether the price is current.

### Changing a reasoning ladder

Change the `reasoning` array in the extension and the mirror in the proxy. The
model projection maps the picker levels into `thinking.effortMap` and omits
`none` from `thinking.efforts`, because OMP sends an explicit `off` for that
case. `thinkingFor()` rounds any wider OMP level down to the highest accepted
value at or below it, never to `none`, so the picker can offer a level the model
does not accept without producing a rejected request.

A documented vendor ladder is the source. An undocumented ladder is an
inference: record it as such, and remove a level if a live call rejects it.
Extend the clamp tests and [docs/models.md](docs/models.md) in the same change.
Do not add a level because it seems plausible.

### Changing request shaping

This is the highest-risk change in the repository. The extension edits the
payload OMP is about to send; the proxy rebuilds a body from an allowlist. They
must agree on every billing field even though they implement the rewrite
differently.

Keep these invariants:

- `metadata.client_name` is `vibe_client`; the extension uses it to recognise
  its own requests and leave other providers alone.
- `metadata.call_source` is `vibe_code`.
- The user agent is `mistral-client-python/Mistral-Vibe/<version>`.
- `x-affinity` is present and stable for the process.
- Both `x-external-organization-id` and `x-external-workspace-id` are present
  when the credential needs them.
- `compat.supportsStore` is `false`; `compat.thinkingFormat` is `openai`;
  `compat.maxTokensField` is `max_tokens`; `compat.mistralReasoningContentParts`
  is `true`.
- `thinking` is deleted from the body and `reasoning_content` is deleted from
  every message.
- Every outbound call made by the extension goes through `boundedSignal()`.

Prove the change with one short live turn and a budget read before and after:
`vibe_budget.usage_percentage` moves and `api_budget.usage_percentage` does not.
If the API meter moves, stop and restore the shape rather than retrying the
turn. Update [docs/protocol.md](docs/protocol.md) and
[docs/billing.md](docs/billing.md) in the same commit.

### Changing login or credential handling

The relevant code is `extensions/lib/plan.ts`, `extensions/lib/browser-signin.ts`,
`extensions/lib/device-auth.ts`, `extensions/lib/provider.ts`,
`extensions/index.ts`, and the proxy's `auth.mjs`, `store.mjs`, and
`main.mjs`.

All three sign-in methods must pass the account-risk gate before any browser,
device code, or network action. Browser sign-in requires a `vibe_budget` from
`GET /billing/budget` after minting. Manual sign-in first validates the key
against `GET /models` and then requires the same budget. A key that
authenticates without a Vibe budget is refused and not stored. Both return a
string, which OMP stores as an `api_key` credential with no refresh token. The
device grant must discover the tenant before storing its OAuth credential.

The refresh ordering is deliberate. The extension resolves the tenant before
spending the refresh token, because OMP persists the rotated pair only after
the handler returns and the token is single-use. The proxy persists the rotated
pair before its tenant lookup, for the same reason from the opposite direction.
Do not reverse either order.

Retry only the failures that mean "try again": 5xx, 429, and network errors on
the token endpoint, with the documented delay and `Retry-After` cap. Never retry
a 4xx other than 429. Do not print, log, or return a credential value. The TUI
prompt uses `secret: true`; the terminal login path is host-controlled and may
echo standard input, so do not add a key to a command line or a log.

Update [SECURITY.md](SECURITY.md), [docs/omp.md](docs/omp.md), and
[docs/diagnostics.md](docs/diagnostics.md) in the same change.

### Changing the proxy protocol layer

The proxy supports OpenAI Chat Completions, legacy OpenAI completions, OpenAI
Responses, and Anthropic Messages. It converts each dialect into one upstream
body. Do not add a client dialect by forwarding the client body: rebuild it from
an allowlist, preserve tools and usage, and reject unsupported semantics with a
clear error instead of silently dropping them.

Preserve the proxy guards:

- Loopback bind by default.
- A non-loopback bind requires `--token` unless `--allow-anonymous` is set.
- `Origin` must match `--allow-origin`; there is no wildcard CORS.
- The `Host` header is checked on a loopback bind; use `--public-host` for a
  known external name.
- Bodies are capped and parsed before shaping.
- A static key comes only from `VIBE_API_KEY`, `--api-key`, `--api-key-file`,
  or the configured key-file variable. Ambient `MISTRAL_API_KEY` is ignored.
- The static key is validated against `vibe_budget` before the port opens.
- The credential store is written atomically with mode `0600`, and a data
  directory inside a git worktree is refused.

Add or extend tests for every dialect you touch, update
[docs/proxy-internals.md](docs/proxy-internals.md) and
[proxy/README.md](proxy/README.md), and do not introduce a dependency. The proxy
runs on Node built-ins and `fetch` only.

### Changing a command or status output

The handler and the unknown-argument reply both live in `extensions/index.ts`.
Keep them in step, update [docs/user-guide.md](docs/user-guide.md), and test the
registered handler directly. The status timer belongs to the session: start it
from `session_start`, clear it from `session_shutdown`, and do not perform
network work from `turn_end`. The wordmark is printed above `status`, `quota`,
and `doctor`; control verbs stay plain. No command prints a token or a full
tenant id.

### Changing documentation

Documentation changes follow the same rule as code changes: the evidence comes
first. Add or amend the entry in [docs/evidence.md](docs/evidence.md), then
update the page that owns the fact. Do not harden an Open claim into a
user-facing guarantee.

The documentation set is flat under `docs/`. Do not add subdirectories. Link
only to pages in this set, and use relative links. The old nested pages were
removed after their replacements landed; `docs/README.md` is the canonical
index.

## Evidence discipline

Every load-bearing claim in a guide, README, or security page must trace to one
of four evidence classes:

| Class | Meaning |
|---|---|
| Measured | Observed on the wire or in a live account, with the method and date recorded. |
| Verified in code | Confirmed against the shipped host, the vendor CLI package, or this repository's code and tests. |
| Documented | Stated by Mistral's documentation or an OMP release note, with the read date. |
| Open | Plausible or reported, not reproduced. Not a basis for code or a guarantee. |

Rules that follow from the classes:

- A new behavior gets a new entry; a contradicting measurement corrects the
  existing entry rather than creating a second explanation.
- A claim that cannot be sourced is recorded as Open, together with the test
  that would settle it. It is not softened in the prose and it is not used as a
  premise.
- Captures are evidence, not artifacts. Do not commit a capture log. Record the
  observation and its method, and keep the log local.
- Dates are provenance. Use a date to say when a vendor page was read or a
  control was run; do not write a session narrative.
- A vendor policy statement is not a technical guarantee. The measured behavior
  and the published policy can both be true; record both.
- Prices, model ids, ladders, and context windows are sourced values. Do not
  infer one from another or copy a figure without a source.
- When a vendor notice or an OMP release changes a premise, re-measure before
  updating the guide. If the measurement is not possible, mark the claim Open.

## Documentation rules

- Write in professional, direct English. Use the second person in guides and
  the present tense for behavior.
- Keep paragraphs short. Use a table only for a comparison or a reference list.
- Do not use emoji, chatty asides, or the words "simply", "just", or
  "obviously".
- Do not include a credential value, token, tenant id, account id, email
  address, absolute local path, or private conversation. Use angle-bracketed
  placeholders such as `<id token>`, `<organization id>`, and `<session id>`.
- Do not describe a planned feature as shipped. If it is not implemented, say
  so and link to the open question.
- Link, do not duplicate. Each fact has one owner:

| Fact | Owner |
|---|---|
| Which allowance a request reaches, the budget endpoint, credential lifecycle | [docs/billing.md](docs/billing.md) |
| Headers, body keys, metadata, streaming, session identity | [docs/protocol.md](docs/protocol.md) |
| Model ids, context, output caps, prices, ladders | [docs/models.md](docs/models.md) |
| OMP surface, sign-in sheet, projection, events, versions | [docs/omp.md](docs/omp.md) |
| Components, request lifecycle, state ownership | [docs/architecture.md](docs/architecture.md) |
| Proxy modules, translation rules, guards, error map | [docs/proxy-internals.md](docs/proxy-internals.md) |
| Proxy install, flags, endpoints, client setup | [proxy/README.md](proxy/README.md) |
| Setup, checks, environment, capture procedure | [docs/development.md](docs/development.md) |
| Evidence classes, measurements, open questions | [docs/evidence.md](docs/evidence.md) |
| Failures and diagnosis | [docs/diagnostics.md](docs/diagnostics.md) |
| Porting the contract to another harness | [docs/porting.md](docs/porting.md) |

- A behavior change updates the owning page and the evidence entry in the same
  commit. A code change with a stale document is a defect, not a follow-up.
- New commands, flags, variables, or error messages are documented where a user
  will look for them, not only in the changelog.
- Every changelog entry opens with its release commit:
  `Commit: [<short sha>](https://github.com/chu0n/omp-mistral-vibe/commit/<full sha>)`.
  Keep the version heading and Added/Changed/Fixed structure; the line records
  provenance, not a second summary.
- Every Added/Changed/Fixed bullet ends with the commit that implemented it:
  `— [<short sha>](https://github.com/chu0n/omp-mistral-vibe/commit/<full sha>)`.
  Repeat the link when one commit implements several bullets. Do not group
  links away from the change they describe. Verification bullets are
  measurements, not implementation, and need no link.

## Commits and review

### Commit expectations

- One concern per commit. Do not mix a code change with a documentation
  rewrite, a test-only change, or an unrelated formatting pass.
- Use an imperative subject. Explain the behavior and the evidence in the body,
  including the checks you ran.
- If a commit changes a test count, state the old and new counts.
- If a commit changes billing or credentials, include the redacted before and
  after meter readings or the reason a live check was not possible.
- Do not commit a capture log, a credential export, a copy of OMP's credential
  database, a tenant or quota cache, a proxy credential file, a `*.key` file, a
  proxy data directory, or a `.env` file. Inspect the staged diff for accidental
  secrets before every commit.
- LF endings are enforced by `.gitattributes`. A CRLF write appears as a
  whole-file diff; fix the file, do not commit the noise.

### Review expectations

Review the whole change, not only the diff. For a shaping change, check the
complete client identity, the absence of `store` and `thinking`, the reasoning
field, the tenant headers, and agreement between the extension and the proxy.
For a credential change, check the risk gate, all login methods, the refresh
ordering, the API-key no-refresh path, and the absence of credential output. For
a proxy change, check the bind rules, token comparison, Origin and Host guards,
body cap, allowlist, and data-directory refusal.

At least one reviewer other than the author should review a change to the
billing shape or the credential path. A review that only runs the test suite is
not sufficient for those files.

Before the first public push, decide whether to rewrite the existing commit
author identity. There is no remote yet, so history can be rewritten without
breaking anyone. After publication, do not rewrite shared history. The
repository has no CLA or DCO automation; decide the contribution policy before
accepting outside contributions. CI is not configured; do not claim a green
check you did not run.

### What not to commit

- `.env` or any file containing a key, token, or client secret.
- `*.log`, `capture.log`, or a capture directory.
- OMP's credential database or a copy of it.
- `proxy/credentials.json`, `proxy/tenant.json`, or a proxy data directory.
- A tenant cache, quota cache, or UI preference file.
- A generated certificate, private key, or keystore.

The repository and proxy `.gitignore` files cover the common cases. They are not
a substitute for checking the staged diff.

## Code conventions

### Extension

- TypeScript ESM, loaded as source by OMP. There is no build output and no
  bundler.
- Relative imports keep the `.js` specifier even though the file is `.ts`
  (`./lib/provider.js`). This is required by the host's module loader.
- Use `node:` built-ins and the host's `fetch`. Do not add a runtime
  dependency.
- Model ids, prices, and ladders are captured values. They live in the
  catalogue, not in a second table in the command code.
- A provider id is persisted state. Do not rename `mistral-vibe` without a
  migration plan and a sign-in note.
- Comments explain a behavior or a constraint. Do not write commit history or
  personal notes in a comment.

### Proxy

- Plain `.mjs`, Node `20.10` or newer, no TypeScript, no build step, no runtime
  dependency.
- Tests use `node --test`; do not use Bun-only APIs in the proxy or its tests.
- Credential writes go through the atomic writer and the lock. Do not write
  `credentials.json` directly.
- A client body is rebuilt from an allowlist. Do not forward an unknown field
  into the strict upstream schema.
- A secret is never written to a log line, an error message, or a response
  header. Header values are logged as a fingerprint or a length, not as text.
- The proxy does not read `MISTRAL_API_KEY` or any ambient vendor key. A static
  key is explicit.
- `--shape minimal` and `--allow-anonymous` are documented risk modes. Do not
  make either the default.

### Both packages

- No runtime dependencies. If a dependency is unavoidable, treat it as a
  security and maintenance review, not a convenience.
- Keep the two catalogues in sync. The test suite compares them row by row.
- Use `boundedSignal()` for every extension-initiated HTTP call. The default
  deadline is 15 seconds; `MISTRAL_VIBE_HTTP_TIMEOUT_MS` changes it.
- Error messages may include a status code and a short vendor reason. They must
  not include a bearer, a refresh token, a tenant id, a request body, or a
  header value.
- Wire values are captured, never invented. If a field is not in the capture,
  the host contract, or vendor documentation, do not add it.
- `package.json` is `private: true` in both packages. Do not flip it, publish,
  or tag a release without the decision recorded in [HANDOFF.md](HANDOFF.md).

## Questions and decisions

Open technical questions belong in [docs/evidence.md](docs/evidence.md), with
the test or measurement that would settle them. Release and policy decisions
belong in [HANDOFF.md](HANDOFF.md), so the next maintainer can see what is
blocked and why. Security reports follow [SECURITY.md](SECURITY.md).
