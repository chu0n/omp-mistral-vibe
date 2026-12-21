# Contributing

## Scope and invariants

`omp-mistral-vibe` registers a Mistral Vibe coding seat as a native Oh My Pi
(OMP) provider under the id `mistral-vibe`. It publishes the seat's live models,
sends the Vibe client identity on every turn, and stores its credential in OMP's
credential slot. `proxy/` is an optional standalone HTTP server for clients that
cannot load an extension; `scripts/capture-proxy.ts` is the evidence instrument.

The project is unofficial and unaffiliated with Mistral AI or the OMP project. It
uses the public OAuth client and the public API surface the Vibe CLI uses, with the
account holder's own subscription. It does not bypass billing, share credentials
between people, or grant access to another account. The technique has prior art
(`vibe2api`, `mistral-gateway`, `mistral2api`, `miserable-proxy`,
`smol-omp-vibe-acp`); do not describe the project as the first implementation.

Read [docs/protocol.md](docs/protocol.md) and
[docs/evidence.md](docs/evidence.md) before changing authentication, request
shaping, or a documented claim.

**Preserve the native Vibe request contract.** Keep the selected bearer, tenant
headers, Vibe user agent, stable affinity, and metadata with
`client_name: "vibe_client"` and `call_source: "vibe_code"`. Do not silently
switch to another credential, provider, or request shape. These fields reproduce
Vibe's client behavior; they do not guarantee the vendor's billing bucket.

Billing-critical files: `vibeMetadata()` and the provider header function in
`extensions/lib/provider.ts`, `shapeRequestBody()` in `extensions/lib/request.ts`,
the wrapper in `extensions/lib/native.ts`, and `proxy/shape.mjs`. Do not tidy them,
add fields the Vibe CLI does not send, or remove a compat flag because it looks
redundant. `--shape minimal` in the proxy is a debug mode, not a supported
deployment.

## Setup

The repository is plain source: no build step, no runtime dependency. The
toolchain is OMP, Bun for the extension and capture tool, and Node `20.10` or
newer for the proxy.

1. Clone the repository and work from the checkout root.
2. Keep the default profile on the published package and test unreleased work in
   its own profile. `plugin install` and `plugin link` act on the profile named by
   `--profile`, and on the default profile when it is omitted:

   ```sh
   omp plugin install omp-mistral-vibe     # default profile: npm copy
   omp --profile omp-dev plugin link .     # test profile: this checkout
   omp --profile omp-dev plugin doctor
   omp --profile omp-dev
   ```

   See [AGENTS.md](AGENTS.md) for what each profile must contain and how to
   verify it.

   `omp-dev` keeps its own credentials, sessions, and settings under
   `~/.omp/profiles/omp-dev`; its plugin entry is a symlink to the checkout, so
   uncommitted edits load on the next session. It needs its own
   `/login mistral-vibe`. Remove it with
   `omp --profile omp-dev plugin uninstall omp-mistral-vibe`, or delete the profile
   directory. Both profiles report the same version string, so name the profile,
   not the version, when recording a result.
3. Sign in through `/login` or `omp login mistral-vibe`. The sheet asks for the
   risk first, then the method. All three methods store the one credential; see
   [docs/user-guide.md](docs/user-guide.md#alternate-sign-in).
5. Run from source: `omp -p 'hi' --model mistral-vibe/mistral-large-4-0`. Model
   references are `mistral-vibe/<wire id>`; the provider id is `mistral-vibe` and
   so is the login entry; the command is `/mistral-vibe`. OMP hides an OAuth
   provider until a credential exists.
6. Optional: `cd proxy && node main.mjs login && node main.mjs serve`.
7. Optional evidence capture: see [Capture workflow](#capture-workflow).

`MISTRAL_VIBE_BASE` moves the API base and is read when the provider registers, so
a change needs a restart. A new sign-in needs no restart, because the tenant is
resolved per request. The proxy does not read OMP's credential store and loads no
`.env` file implicitly.

Platform note: commands are identical on Windows, macOS, and Linux. The reported
machine differs because the metadata reproduces the CLI's spelling: `win32`
reports as `windows`, `x64` as `amd64`, and the terminal name comes from the
environment. POSIX `0600` is advisory on Windows.

## Repository layout

| Path | Contents |
|---|---|
| `extensions/index.ts` | Provider stream/usage registration, login entry, footer lifecycle, `/mistral-vibe`; no global request hook or independent timer |
| `extensions/lib/provider.ts` | Provider record, model projection, client identity block, header function, discovery callback, login entry |
| `extensions/lib/catalog.ts` | Live membership: fetch, boundary validation, reviewed enrichment, unknown-price rows, identity-scoped cache, failure policy |
| `extensions/lib/request.ts` | Per-call payload rewrite, turn classifier, `reasoning_content` removal, strict privacy |
| `extensions/lib/native.ts` | Provider-scoped wrapper: selected tenant headers, composed payload callback, single delegation to the guarded OpenAI adapter |
| `extensions/lib/usage.ts` | Credential-scoped native usage projection; informational API/PAYG counters |
| `extensions/lib/plan.ts`, `browser-signin.ts`, `device-auth.ts`, `http.ts`, `branding.ts` | Sign-in flows, refresh, tenant discovery, quota cache, deadline, wordmark |
| `proxy/` | Standalone server, four dialect adapters, credential store, its tests |
| `scripts/capture-proxy.ts` | Evidence tool: mock or forward the wire |
| `tests/` | Bun suite, including the provider contract and proxy files Bun discovers |
| `docs/` | Flat documentation set; start at [README.md](README.md) |

## Checks

| Command | What it proves | Needs |
|---|---|---|
| `npm run test:quick` | Native requests, streaming, billing, account selection and migration during development | Nothing; offline |
| `bun test` | The extension suite and every proxy test file | Nothing; offline |
| `npm run test:proxy` | The proxy on the runtime it ships on | Node `20.10` or newer; offline |
| `npm ci --prefix fixtures/sdk && (cd fixtures/sdk && node --test smoke.mjs)` | Pinned official OpenAI and Anthropic clients against stub-backed proxy streams | Node 22; network for the pinned SDK install only |
| `OMP_BIN=omp node scripts/omp-plugin-smoke.mjs` | Packed plugin, discovery, native identity/output limits, stream errors and terminal login | OMP version pinned in `fixtures/omp/package.json`; loopback stub only |
| `node --test scripts/release.test.mjs` | Release decisions, provenance parsing, bounded registry/attestation waits | Nothing; offline |
| `omp plugin doctor` | The linked package parses; manifest, version, health | Nothing; offline |
| `omp models mistral-vibe` | The credential's live roster with reviewed context, cap, and ladder | A stored credential |
| `/mistral-vibe doctor` | Live budget and model probes, status codes only | A signed-in credential |

`bun test` discovers the proxy files, so a proxy edit fails at the root. The Node
run is still required: it proves the package works on the runtime it ships on.
`omp plugin doctor` reports the linked package as healthy with no errors; the
number of checks depends on what else is installed, so compare the error count.
`omp plugin doctor` is the host's health check; `/mistral-vibe doctor` is this
provider's live connectivity command. Neither substitutes for the other.

Run `omp models mistral-vibe` after sign-in, and the live probe after any change
to credentials, base URL, or shaping. Live checks are not part of the automated
suite; record what you ran and observed in the change description.

## Model, price, and ladder changes

Membership is live by default; `MISTRAL_VIBE_LIVE_MODELS=0` switches to the
reviewed plan table. The provider registers a bootstrap row, `fetchDynamicModels`,
and `oauth.modifyModels`; the projection replaces the host's provider-keyed cache
with the current credential's scoped roster and restores per-row pricing and null
unreviewed limits. **Do not edit a `CATALOG` in `provider.ts`; that recipe is
obsolete.** Reviewed data lives in `REVIEWED_CATALOG` in
`extensions/lib/catalog.ts`, mirrored in `proxy/catalog.mjs`.

To add or change a reviewed row:

1. Read the vendor page. The price list gives input, cached input, and output; the
   model card gives any output cap and confirms the context window. The seat
   catalogue as the CLI caches it confirms the id, window, vision flag, and ladder,
   and records no output cap. Keep the URL and read date for
   [docs/evidence.md](docs/evidence.md).
2. Edit the `REVIEWED_CATALOG` row: `cost.input`, `cost.cacheRead`, `cost.output`
   in USD per million, `contextWindow` in tokens. Add `maxOutput` only when the
   vendor publishes a cap; delete it when a cap is withdrawn. Leave `cacheWrite` at
   0 — Mistral publishes no cache-write fee.
3. Mirror the row into `proxy/catalog.mjs`. `tests/unit.test.ts` compares the two
   tables row by row (id, name, context, vision, ladder, effective cap, all four
   rates) and fails until they agree.
4. Extend the tests: the four rates of Large 4, the output rate of Medium 3.5, the
   `maxTokens` of GLM 5.3, the zero input of the free tier, and that every other
   reviewed id is priced above zero.
5. Update [docs/models.md](docs/models.md) and the dated row in
   [docs/evidence.md](docs/evidence.md).
6. Run `bun test`, then `npm run test:proxy`, then check what the host displays.
   Restart OMP after editing the table; the default live projection replaces the
   host cache with the current credential's scoped roster.

An unreviewed live id needs no code change to be usable: it is included with zero
rates, the vendor context when present (else null), the vendor ladder, and null
planning caps; no wire cap is sent. Adding a reviewed row gives it a price, a
display name, and an exact output policy. The modifier labels the reviewed free
row `free`; do not invent a rate card to force the label. `MISTRAL_VIBE_LIVE_MODELS=0`
uses a provider-wide `pricing-status: free` rule, so a legacy API-key credential
still renders the free row correctly. In live mode, session start migrates a
single unambiguous API-key row through the supported auth API; a multi-account
store or a host without that API still needs one re-login.

Reasoning ladders: read the accepted values from the model card, do not copy a
neighbour's ladder, and omit `none` unless the vendor accepts it. `thinking.efforts`
lists picker levels; `effortMap` is generated by the clamp. `thinkingFor()` is the
reviewed fallback; `effortForLadder()` clamps against the active row's live ladder.
Extend the clamp tests (exact pass-through, adjacent boundary, `off`, unknown
model) and [docs/models.md](docs/models.md#reasoning-ladders). An undocumented
ladder is an inference; record it as one, and remove a level if a live call rejects
it.

Verifying a catalogue change: `bun test` covers parser boundaries,
empty-versus-failure, cache corruption, and discovery identity. A live check uses a
disposable profile after a credential exists. Check, in order: a novel id with no
reviewed row is listed with zero rates; one malformed entry is skipped while a
non-catalogue body falls back to the last good roster; `{models:[]}` lists nothing;
a later failure keeps that empty last-good; a smaller roster retires omitted ids;
and a second credential never sees the first one's cached roster. Remember the
stock host cache: plain `omp models` may show the previous credential's roster for
roughly two hours, while `session_start` forces an online refresh.

## Request shaping

| File | Role |
|---|---|
| `shapeRequestBody()` in `extensions/lib/request.ts` | Per-call metadata, temperature, `thinking`/`reasoning_content` removal, effort clamp |
| `vibeMetadata()` in `extensions/lib/provider.ts` and the selected-key wrapper in `extensions/lib/native.ts` | Identity block, header function, selected tenant, plan-metadata snapshot |
| `proxy/shape.mjs` | Allowlist rebuild for the four client dialects |

Keep these invariants:

- `metadata.client_name` is `vibe_client`; the extension uses it to recognise its
  own requests and leave other providers alone.
- `metadata.call_source` is `vibe_code`. The wrapper snapshots that block before
  caller hooks and re-stamps it if a replacement payload omits it.
- The user agent is `mistral-client-python/Mistral-Vibe/<version>`; `x-affinity` is
  the host session id; tenant headers come only from the selected credential.
- `compat.supportsStore` is `false`; `thinkingFormat` is `openai`;
  `maxTokensField` is `max_tokens`; `mistralReasoningContentParts` is `true`.
- `thinking` is deleted from the body and `reasoning_content` from every message.
- No implicit `max_tokens`, `prompt_cache_key`, or `stream_options` is sent. An
  explicit caller cap, a published cap, and hook replacements survive.
- Every outbound call the extension makes goes through `boundedSignal()`.

Verify the request contract against the loopback fixture first. Live turns need
the account holder's explicit authorization and risk acceptance. Account-level
budget readings cannot attribute one turn or guarantee future billing. Record
observations accurately in [docs/protocol.md](docs/protocol.md) and
[docs/models.md](docs/models.md), without changing the native contract to chase
a billing meter.

The proxy rebuilds from an allowlist; the extension composes caller `onPayload` and
shapes the prepared result last through provider `stream`, not a session request
hook. Preserve request-specific effort, explicit native cache keys, and retention
none. Chat HTTP/SSE behavior stays delegated once to the public native adapter.

## Login and credentials

Relevant code: `extensions/lib/plan.ts`, `browser-signin.ts`, `device-auth.ts`,
`provider.ts`, `index.ts`, and the proxy's `auth.mjs`, `store.mjs`, `main.mjs`.

Every explicit login passes the account-risk gate before browser/device/network
or credential actions. Browser/device OIDC verifies signed identity and tenant
binding; key methods validate coding access. A budget permission failure leaves
the meter unknown rather than rejecting an authenticated member. Keys remain
long-lived `mode: "api_key"` credentials in OMP's OAuth-shaped slot.

Refresh ordering protects a single-use grant: resolve required tenant state and
prefetch discovery/signing keys before the POST. Validate the returned ID token
and subject before storage; never replace cryptographic validation with decoded
claims. Keep optional quota/catalogue reads out of the post-rotation path.
A bounded unknown-key refetch is validation, not permission to replay the grant.

**Retry rules are per phase.** Authorization-code exchange and rotating refresh
each run once, including after ambiguous `429`, `5xx`, timeout or network loss.
Discovery and safe reads have bounded retries. Device polling keeps the protocol's
`authorization_pending`/`slow_down` pacing; those responses are not generic login
rejections. Do not copy a safe-GET retry policy onto a one-use grant. Once a
rotating POST starts, finish its bounded validation so caller cancellation alone
does not discard the replacement needed by the host.

Do not print, log, or return a credential value. The TUI prompt uses `secret:
true`; the terminal login path is host-controlled and may echo standard input, so
do not add a key to a command line or a log. Update
[SECURITY.md](SECURITY.md), [docs/omp.md](docs/omp.md), and
[docs/user-guide.md](docs/user-guide.md) in the same change.

## Proxy changes

The proxy supports OpenAI Chat Completions, legacy completions, OpenAI Responses,
and Anthropic Messages, and converts each into one upstream body. Do not add a
dialect by forwarding the client body: rebuild from an allowlist, preserve tools
and usage, and reject unsupported semantics with a clear error.

Preserve the guards: loopback bind by default; a non-loopback bind requires
`--token` unless `--allow-anonymous`; `Origin` must match `--allow-origin`; the
`Host` header is checked on a loopback bind; bodies are capped and parsed before
shaping; a static key comes only from `VIBE_API_KEY`, `--api-key`, or
`--api-key-file`; the key is validated against `vibe_budget` before the port opens;
the credential store is written atomically with mode `0600`; a data directory
inside a git worktree is refused.

Add a request and response fixture in `proxy/test/compat.test.mjs` and one
end-to-end case in `proxy/test/server.test.mjs` for a dialect change. Update
[proxy/README.md](proxy/README.md) and the wire rules in
[docs/protocol.md](docs/protocol.md). No dependency.

## Commands and status output

The handler and the unknown-argument reply both live in `extensions/index.ts`. Keep
them in step, extend `getArgumentCompletions`, document a verb in
[docs/user-guide.md](docs/user-guide.md), and test the registered handler directly.
No command prints a token or a full tenant id. The wordmark is printed above
`status`, `quota`, and `doctor`; control verbs stay plain.

## Capture workflow

`scripts/capture-proxy.ts` sits between a client and Mistral, records what crossed
the wire, and can answer every request itself. It is a diagnostic instrument: the
provider does not import it, and no turn needs it.

| Mode | Selected by | Answers requests | Reaches Mistral | Use |
|---|---|---|---|---|
| Mock | `CAPTURE_UPSTREAM` unset | Itself | No | Inspect what a client sends without spending allowance |
| Forward | `CAPTURE_UPSTREAM=<origin>` | Relays | Yes, with the caller's credential | See a real turn and its timing |

Requirements: Bun (the script calls `Bun.serve`), a free port (`CAPTURE_PORT`,
default `8899`), and a log path (`CAPTURE_LOG`, default `./capture.log`, truncated
at startup). The server binds `127.0.0.1` only and has no authentication: any local
process can send requests while it runs.

```sh
bun scripts/capture-proxy.ts
CAPTURE_UPSTREAM=https://api.mistral.ai CAPTURE_TIMING=1 \
  CAPTURE_LOG=capture.log bun scripts/capture-proxy.ts
```

| Variable | Default | Effect |
|---|---|---|
| `CAPTURE_PORT` | `8899` | Listen port on `127.0.0.1` |
| `CAPTURE_LOG` | `./capture.log` | Log file, emptied at start |
| `CAPTURE_UPSTREAM` | unset | Origin for forward mode; unset selects mock |
| `CAPTURE_TIMING` | unset | One `stream` row per upstream write |
| `CAPTURE_SSE` | unset | Up to 400 characters of decoded chunk text per timing row; only with `CAPTURE_TIMING` |

`CAPTURE_SSE` records answer and thinking text, which is prompt-adjacent material.
It is opt-in; set it only for the capture that needs text, then delete the log.

For OMP, set `MISTRAL_VIBE_BASE=http://127.0.0.1:8899/v1` and restart, because the
endpoint is read at registration. A tenant discovered at sign-in applies without a
restart. For the Vibe CLI, back up `~/.vibe/config.toml`, append a provider with
`api_base` at the proxy and `preserve_api_base = true`, run the turn with a
placeholder `MISTRAL_API_KEY`, then restore the backup.

The mock answers `GET /v1/models` with `mistral-large-4-0` and `zai-glm-5-3`, and
any `/chat/completions` path with SSE: a `bash` tool call when the request has
tools and no `tool` message yet, otherwise the text `captured-ok`. It has no
`/billing/budget` and no `/users/me/workspaces`, so a quota read falls back to the
cache and a fresh sign-in pointed at it fails at workspace discovery. The mock's
tool call means one prompt produces a `main_call` and a `secondary_call`; that is
intended.

The log is one JSON object per line. `authorization` is recorded as a length,
every key, token, cookie, secret, and `x-external-*` header is `<redacted>`,
messages become an index-to-role map, and tools become a count. Forward mode adds
an upstream status row with up to 8000 characters of a non-streaming JSON body, and
timing rows with `at`, `gap`, `bytes`, and `encoding`. Reading timing: the first
gap is prefill and queueing; 2–26 ms gaps are healthy; a single gap near the
watchdog is a stall; no `stream` rows means mock mode, a non-SSE answer, or the
timing flag unset.

Safety and cleanup: keep logs local (`*.log` and `capture.log` are gitignored; do
not force-add); treat a log as account-adjacent even though credentials are
lengths; forward mode spends allowance, so use an account you own; stop the proxy,
unset `MISTRAL_VIBE_BASE`, restore any CLI config, restart OMP, and delete the log.
The capture header mapper lives inside the Bun server and has no unit test; repeat
a manual capture after changing it. The response is re-framed, so upstream headers
such as `content-encoding` are dropped; one decode error behind the proxy remains
unexplained.

## Safe live-test recipes

**Billing control.** Use a dedicated account you own. Read both meters, send one
short turn, read both again. Stop if the API meter moves; do not retry, and do not
strip fields on a production account. Record the date, the account class, and which
meter moved — never an account or tenant id.

**Non-Vibe key refusal.** Use a key from an account with no Vibe plan. Read the
budget endpoint and confirm there is no `vibe_budget`; run the key login, expect the
refusal, and confirm no credential was stored. Delete the key afterwards.

**Terminal echo.** Use a disposable profile and a sentinel that is not a real key:
`MISTRAL_VIBE_METHOD=api_key omp login mistral-vibe`, accept the risk, paste the
sentinel, and observe. The provider rejects it and stores nothing. Clear the
scrollback afterwards.

**Credential CAS.** Do not edit the credential database. Reproduce only in a
disposable profile with a scratch OAuth provider; if a real device credential is
affected, sign in again rather than retrying the refresh.

**Proxy live turn.** Keep the proxy on loopback, set a client token, and use a data
directory outside the repository. Read `/v1/proxy/quota`, send one short turn, and
read it again. Stop the server, remove the test directory, and clear the token from
the shell.

**OIDC refresh dependency.** Do not point the base at a stopped capture proxy while
a refresh is due. If a refresh fails, wait out the five-minute block and run
`/mistral-vibe doctor`.

## Releasing

Nothing on a workstation publishes. A version reaches npm only through GitHub
Actions, and a release is a version bump plus a tag.

`.github/workflows/release.yml` fires on a pushed `v*` tag. Its `publish` job
waits for the same official-SDK and packed-plugin OMP gates that
`.github/workflows/check.yml` runs, then runs `bun test`, compares the tag with
`package.json`, and runs `npm run check:pack`. `scripts/release.mjs` publishes only
a missing artifact; if the version already exists, it skips only when the packed
integrity matches and the SLSA attestation names this repository, tag, and commit.
Post-publish it waits for bounded registry convergence and verifies the installed
artifact with `npm audit signatures` in an isolated consumer. The cryptographic
checks require the npm registry and GitHub's OIDC/attestation service, so they are
hosted-only; local runs use synthetic attestations. A workflow file proves
configuration, not that a remote run passed.

```sh
git switch main && git pull
bun test                      # know the suite is green before tagging
npm version patch             # or minor, or major
git push origin main --follow-tags
gh release create "v$(node -p "require('./package.json').version")" --generate-notes
```

The tag starts the release; `--follow-tags` pushes it. Derive the release tag from
the manifest version rather than copying an old one. `patch` for a fix with no new
surface, `minor` for a new model, command verb, or option, `major` for anything
that changes what a caller gets.

A published version is immutable; unpublishing is possible only within 72 hours,
and by then a cache may hold it. Treat every publish as permanent. A failed run
usually published nothing: fix the cause and bump again rather than reusing the
number. To warn about a bad version, `npm deprecate`.

`package.json` ships `extensions/` and `assets/mistral-logo.txt`, plus the
manifest, README, and licence. The banner, tests, `docs/`, `scripts/`, and `proxy/`
stay out. The npm README is the file as it stood at publish time, so a README edit
needs a release before npm shows it; inspect with `npm pack --dry-run`. Keep this
checkout linked; `omp plugin install` here would replace the working tree with the
registry copy. Local `npm publish` is refused by the account's second factor and is
not the route.

The proxy is source only, `private: true`, and carries no release tag.

## Evidence and documentation rules

Every load-bearing claim traces to one class: **Measured**, **Verified in code**,
**Documented**, or **Open**. `sourceVerified`, `runtimeReproduced`, and
`vendorDocumented` distinguish methods within those classes. An Open claim is not a
basis for a guarantee, and a worker-reported result is labelled until the coordinator
joins it.

- A new behavior gets a new row in [docs/evidence.md](docs/evidence.md); a
  contradicting measurement corrects the row rather than starting a second story.
- Captures are evidence, not artifacts. Do not commit a log; record the observation
  and its method.
- Dates are provenance, not narrative. Do not write session diaries.
- A vendor policy statement is not a technical guarantee; record both when they
  differ.
- Prices, ids, ladders, and context windows are sourced values. Do not infer one
  from another.
- When a vendor notice or host release changes a premise, re-measure. If that is
  impossible, mark the claim Open.
- Workers' probes and reports under `.git/omp-native-audit/` are scratch, not
  durable evidence; summarize a result before the scratch disappears.

Each fact has one home:

| Fact | Owner |
|---|---|
| Wire, auth, metadata, stream, turn identity | [docs/protocol.md](docs/protocol.md) |
| Membership, prices, limits, ladders | [docs/models.md](docs/models.md) |
| Host surface, versions, upgrade gates | [docs/omp.md](docs/omp.md) |
| Failure triage, blocks, timeouts, billing diagnosis | [docs/diagnostics.md](docs/diagnostics.md) |
| Commands, status row, environment, logout | [docs/user-guide.md](docs/user-guide.md) |
| Proxy operation | [proxy/README.md](proxy/README.md) |
| Dated results, methods, open questions | [docs/evidence.md](docs/evidence.md) |
| Reporting and trust boundaries | [SECURITY.md](SECURITY.md) |

Documentation rules: keep the set flat under `docs/` and do not add subdirectories
or a generator; link relative to files that exist; use angle-bracket placeholders
(`<id token>`, `<org id>`, `<session id>`), never a credential, tenant id, email, or
absolute local path; use the second person in guides and the present tense; write
professional, direct English with no emoji, asides, "simply", "just", or
"obviously"; do not describe planned work as shipped. A behavior change updates the
owning page and the evidence row in the same commit. New commands, flags,
variables, and error messages are documented where a user will look, not only in
the changelog. The relative-link and heading-anchor check is manual; run it after a
documentation edit.

Changelog convention: each release opens with its commit link; every
Added/Changed/Fixed bullet ends with the commit that implemented it, repeating the
link when one commit covers several bullets. Verification bullets are measurements
and need no link; do not repeat a suite count that the evidence ledger owns.

## Commits and review

- One concern per commit. Do not mix a code change with a documentation rewrite or
  a formatting pass.
- Use an imperative subject; explain the behavior and the evidence in the body,
  including the checks you ran.
- If a commit changes a test count, state the old and new counts.
- If a commit changes billing or credentials, include redacted before/after meter
  readings, or the reason a live check was not possible.
- LF endings are enforced by `.gitattributes`; a CRLF write appears as a whole-file
  diff.

Review the whole change, not only the diff. For shaping, check the complete client
identity, the absence of `store`/`thinking`, the reasoning field, the tenant
headers, and agreement between extension and proxy. For credentials, check the
gate, all login methods, the refresh ordering, the API-key no-refresh path, and the
absence of credential output. For the proxy, check the bind rules, token
comparison, Origin and Host guards, body cap, allowlist, and data-directory
refusal. At least one reviewer other than the author should review a billing-shape
or credential-path change; a test run alone is not a review.

Never commit a `.env`, `*.log`, `capture.log`, credential export, a copy of
`~/.omp/agent/agent.db`, a tenant or quota cache, `proxy/credentials.json`,
`*.key`, or a proxy data directory. Check the staged diff for secrets before every
commit.

## Code conventions

Extension: TypeScript ESM loaded as source, no build or bundler. Relative imports
keep the `.js` specifier although the file is `.ts` (`./lib/provider.js`). Use
`node:` built-ins and the host's `fetch`; no runtime dependency. Captured values
live in the catalogue, not in command code. A provider id is persisted state; do
not rename `mistral-vibe` without a migration plan and a sign-in note. Comments
explain behavior or a constraint, not history.

Proxy: plain `.mjs`, Node `20.10` or newer, no TypeScript, no build step, no
dependency. Tests use `node --test`; do not use Bun-only APIs. Credential writes go
through the atomic writer and the lock. A secret never appears in a log line, an
error message, or a response header; header values are logged as a fingerprint or a
length. `--shape minimal` and `--allow-anonymous` stay documented risk modes, never
defaults.

Both: keep the two catalogues in sync (the suite compares them); use
`boundedSignal()` for every extension-initiated HTTP call (default 15 seconds,
`MISTRAL_VIBE_HTTP_TIMEOUT_MS`); error messages may include a status code and a
short vendor reason but never a bearer, refresh token, tenant id, body, or header
value; wire values are captured, never invented. Open technical questions belong in
[docs/evidence.md](docs/evidence.md) with the test that would settle them.
