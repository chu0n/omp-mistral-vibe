# Development

This page is the working handbook for the repository: setup, layout, checks,
change procedures, evidence discipline, documentation rules, the capture-proxy
workflow, and review expectations. [CONTRIBUTING.md](../CONTRIBUTING.md) states
the contribution policy; this page supplies the detail behind it. The evidence
ledger is [evidence.md](evidence.md), and the component design is
[architecture.md](architecture.md).

The repository contains two packages that share one contract:

- `extensions/` is the OMP plugin. It registers the Vibe seat as a provider,
  shapes each request, and serves the `/mistral-vibe` command.
- `proxy/` is an optional standalone Node server for clients that are not OMP.
  It speaks Chat Completions, legacy completions, Responses, and Anthropic
  Messages.

Neither imports the other. Both reproduce the same billing shape by hand, and a
unit test compares their catalogues.

## Requirements

| Requirement | Detail |
|---|---|
| OMP | Current checkout tested on `19.4.8`: joined offline host/TUI controls, browser login, and six live model turns with meter comparisons. Live membership uses the stock `models: []` plus `fetchDynamicModels` surface; no host patch is required. Free-versus-unknown labeling and unknown caps remain stock display limits, described in [omp.md](omp.md#catalogue-limits-on-stock-omp). Older `19.4.4`, `19.4.1`, and `19.4.2` observations remain historical; see [evidence.md](evidence.md). |
| Bun | Runs the extension suite and the capture proxy; OMP loads the extension itself |
| Node.js | `20.10` or newer for `proxy/`; the entry point refuses an older runtime |
| Dependencies | None in either package; no build step |
| Credential | A Mistral account with a Vibe plan, or a Vibe API key, for live checks |

## Setup

1. Clone the repository and work from the checkout root.

2. Link the extension:

   ```sh
   omp plugin link .
   omp plugin list
   ```

   The list shows `omp-mistral-vibe` with the package version. OMP loads the
   TypeScript source, so an edit applies on the next OMP start.

   Keep the default profile on the published package and test unreleased work
   in its own profile, so a broken edit cannot reach the profile you use daily:

   ```sh
   omp plugin install omp-mistral-vibe     # default profile: npm copy
   omp --profile omp-dev plugin link .     # test profile: this checkout
   omp --profile omp-dev plugin doctor
   omp --profile omp-dev
   ```

   `omp-dev` keeps its own credentials, sessions and settings under
   `~/.omp/profiles/omp-dev`, and its `plugins/node_modules/omp-mistral-vibe`
   is a symlink to the checkout, so uncommitted edits load on the next session.
   It needs its own `/login mistral-vibe`. Remove the test install with
   `omp --profile omp-dev plugin uninstall omp-mistral-vibe`, or delete
   `~/.omp/profiles/omp-dev` to discard it whole. Both profiles report the same
   version string, so name the profile, not the version, when recording a
   result.

3. Sign in. `/login` shows one **Mistral Vibe** entry. The sheet asks for the
   typed risk acknowledgement first, then the method: **Launch browser**
   (recommended), **Use an API key**, or **Device code** (experimental). The
   terminal equivalent is:

   ```sh
   omp login mistral-vibe
   MISTRAL_VIBE_METHOD=api_key omp login mistral-vibe
   MISTRAL_VIBE_METHOD=device_code omp login mistral-vibe
   ```

   All three store the one `mistral-vibe` credential. Browser sign-in mints a
   long-lived key through the console and validates its Vibe budget; the manual
   path does the same for a pasted key. The device path is the unsupported OIDC
   fallback and keeps the token pair plus the tenant.

4. Run from source:

   ```sh
   omp -p 'hi' --model mistral-vibe/mistral-large-4-0
   ```

   Model references are `mistral-vibe/<wire id>`. The provider id is
   `mistral-vibe` and so is the login entry; the command is `/mistral-vibe`. OMP hides an OAuth provider until a credential exists, so
   `omp models mistral-vibe` prints no models before sign-in.

5. Optional: run the proxy.

   ```sh
   cd proxy
   node main.mjs login
   node main.mjs serve
   ```

6. Optional: point extension turns at the capture proxy with
   `MISTRAL_VIBE_BASE`; see the [capture workflow](#capture-proxy-workflow).

### Platform notes

Commands are identical on Windows, macOS, and Linux. The reported machine
differs, because the metadata block reproduces the CLI's spelling: `win32`
reports as `windows`, `x64` as `amd64`, and the terminal name comes from the
environment (`WT_SESSION`, `TERM_PROGRAM`, `KITTY_WINDOW_ID`, and so on), never
from the OS name. The proxy stores its credential under the per-OS data
directory described in [proxy/README.md](../proxy/README.md).

## Repository layout

| Path | Contents |
|---|---|
| `extensions/index.ts` | Provider stream/usage registration, login entry, thin footer lifecycle, `/mistral-vibe`; no global request hook or independent quota timer |
| `extensions/lib/provider.ts` | Provider record, model projection, client identity block, header function, discovery callback, and the login entry |
| `extensions/lib/catalog.ts` | Live membership: fetch, boundary validation, reviewed enrichment, unknown-price rows, identity-scoped roster cache, and the failure policy |
| `extensions/lib/request.ts` | Per-call payload rewrite, turn classifier, `reasoning_content` removal |
| `extensions/lib/native.ts` | Provider-scoped wrapper: selected tenant headers, composed payload callback, single delegation to the public OpenAI adapter |
| `extensions/lib/usage.ts` | Credential-scoped native usage projection; host-owned request sharing/cache, informational API/PAYG counters |
| `extensions/lib/plan.ts` | All three sign-in flows, refresh, tenant discovery, quota cache, token-endpoint retry |
| `extensions/lib/browser-signin.ts` | Official console PKCE, URL validation, polling, API-key exchange |
| `extensions/lib/device-auth.ts` | OIDC discovery and the experimental device grant |
| `extensions/lib/http.ts` | One deadline for every outbound call the extension makes |
| `extensions/lib/branding.ts` | Reads the wordmark from `assets/` |
| `proxy/` | Standalone OpenAI-compatible server, its tests, and its own `package.json` |
| `proxy/roster.mjs` | Proxy live roster: catalogue fetch, identity-scoped cache, reviewed fallback, and lookup |
| `proxy/test/` | Proxy suite under `node --test` |
| `scripts/capture-proxy.ts` | Evidence tool: mock or forward the wire |
| `tests/unit.test.ts` | Extension suite under `bun test` |
| `tests/native-regression.test.ts` | Synthetic provider stream, request effort/cache, selected tenants, native usage, and footer invalidation regressions |
| `tests/auth-regression.test.ts` | Synthetic cancellation, scoped metadata, rotating refresh, and PAYG parsing regressions |
| `docs/` | Flat documentation set; [README.md](README.md) is the index |
| `assets/` | The wordmark printed above command output |

## Checks

| Check | Proves | Needs |
|---|---|---|
| `bun test` | The extension suite and every proxy test file | Nothing; offline |
| `cd proxy && node --test test/` | The proxy on the runtime it ships on | Nothing; offline |
| `omp plugin doctor` | The linked package parses; manifest, version, and health | Nothing; offline |
| `omp models mistral-vibe` | The credential's live roster with reviewed context, cap, and ladder | A stored credential |
| `/mistral-vibe status` | The active roster source and count, plus discovery detail | A stored credential |
| `/mistral-vibe doctor` | Live budget and model probes, status codes only | A signed-in credential |

`bun test` discovers the proxy files, so a proxy edit fails at the root. The
Node run is still required: it proves the package works on the runtime it ships
on, and it is the suite a proxy contributor can run without Bun. `omp plugin
doctor` reports the linked package as healthy with no errors; the number of
checks depends on what else is installed.

Run `omp models mistral-vibe` after sign-in, and the live probe after any change
to credentials, base URL, or shaping.

## Change procedures

### Adding a model

Take the id, context window, and vision flag from the live seat catalogue; the
ladder from the vendor model card; the price from the vendor page. Add the
`REVIEWED_CATALOG` entry in `extensions/lib/catalog.ts` with `maxOutput` where
published, and mirror it in `proxy/catalog.mjs`. The parity test in
`tests/unit.test.ts` fails until both reviewed tables agree. Membership needs no
edit: the id already appears from discovery, and the reviewed row adds price,
name, and output policy.

Cover registration, ladder, clamp, and price in `tests/unit.test.ts`, and the
mirror in the proxy suite. `REVIEWED_MODEL_COUNT` tracks the enrichment table for
tests; report active roster membership from the host's model list, never as a
literal. Add the row to [models.md](models.md) and the ledger row to
[evidence.md](evidence.md).

### Changing a price

Three edits: the extension `REVIEWED_CATALOG`, `proxy/catalog.mjs`, and
[models.md](models.md). Then amend the ledger row with its read date. Every
record carries four rates and `cacheWrite` is zero for every reviewed id. A
reviewed paid id must not end up with four zero rates; stock OMP renders a
zero-rate extension card as unknown pricing, not free. An unreviewed live id is
included with zero rates and the 16k output policy.

### Changing a reasoning ladder

Edit the extension's `reasoning` array and the proxy's mirror. Live requests
clamp through the active row's ladder (`effortForLadder()`); `thinkingFor()` is
the reviewed fallback. `thinking.efforts` omits `none`, which OMP sends as
`off`, and the clamp maps it to `none` only where the model accepts it. A
documented ladder is the source; an undocumented one stays open until a live
call accepts every level. Extend the clamp tests and
[models.md](models.md). A vendor-declared live ladder reaches the picker without
a table edit when the vendor declares one in the live catalogue; a reviewed
row still wins for a reviewed id.

### Verifying a catalogue change

`bun test` covers the parser boundaries, empty-versus-failure, cache corruption,
and discovery identity. A live check uses a disposable profile:
`omp --profile <scratch> models -e <checkout>/extensions/index.ts mistral-vibe`
after a credential exists. Check, in order: a novel id with no reviewed row is
listed with zero rates; a malformed entry is skipped while a non-catalogue body
falls back to the last good roster;
`{models:[]}` lists nothing; a later failure keeps that empty last-good; a
smaller roster retires the omitted ids; and a second credential never sees the
first one's cached roster. Remember the stock host cache: plain `omp models` may
show the previous credential's roster for roughly two hours, while `session_start`
forces an online refresh. Do not commit a probe artifact.

### Adding a command verb

The handler and the unknown-argument reply both live in `extensions/index.ts`.
Keep them in step, extend `getArgumentCompletions`, document the verb in
[user-guide.md](user-guide.md), and test it by calling the registered handler
directly, as the `doctor` test does.

### Touching request shaping

Request shaping is billing-critical in both packages:

- `shapeRequestBody()` in `extensions/lib/request.ts`
- `vibeMetadata()` in `extensions/lib/provider.ts` and the selected-key wrapper in `extensions/lib/native.ts`
- `proxy/shape.mjs`

Prove the change with a budget read before and after one turn:
`vibe_budget.usage_percentage` moves and `api_budget` does not. Compare the
capture with [protocol.md](protocol.md), and confirm the shaper still strips the
OpenAI `reasoning_content` field the schema rejects. Amend the evidence row in
the same commit.

The proxy rebuilds from an allowlist; the extension composes caller `onPayload`
and shapes the prepared result last through provider `stream`, not a session
request hook. Preserve request-specific effort, explicit native cache keys, and
retention none. Login/refresh/quota/doctor calls use bounded caller cancellation;
chat HTTP/SSE behavior remains delegated once to the public native adapter.

### Changing a dialect adapter

Add a request and response fixture in `proxy/test/compat.test.mjs`, and one
end-to-end case in `proxy/test/server.test.mjs`. Update
[protocol.md](protocol.md) and the endpoints and limits in
[proxy/README.md](../proxy/README.md) in the same change.

## Evidence discipline

- Every load-bearing claim carries a row in [evidence.md](evidence.md); a new
  behavior gets a new row, and a contradicting capture amends the row rather
  than starting a second story.
- Rows are **Measured**, **Verified in code**, **Documented**, or **Open**. Use
  `sourceVerified`, `runtimeReproduced`, and `vendorDocumented` to distinguish
  methods within those classes. Open is not a basis for a guarantee.
- Captures are evidence, not artifacts. `*.log` and `capture.log` are ignored,
  so cite the row and the method instead of pasting a log into a document.
- A measurement records the date, the method, the account class, and the result.
  It never records a credential, a tenant id, or a message body.
- A guide states the behavior and links to the ledger. It does not carry a
  confidence label of its own.

## Documentation rules

- The documentation set is flat under `docs/`; do not add subfolders. A new page
  is listed in [docs/README.md](README.md).
- No secrets, credential values, tenant ids, emails, or absolute local paths.
  Use angle-bracket placeholders: `<id token>`, `<org id>`, `<workspace id>`,
  `<session id>`.
- Use the second person in guides and the third person in reference pages. Keep
  the present tense; dates appear only as provenance, such as "captured against
  CLI 3.2.1 and OMP 19.4.4".
- Link, do not duplicate. Each fact has one home: the ledger owns observations,
  [proxy/README.md](../proxy/README.md) owns the proxy's user-facing behavior,
  and [proxy-internals.md](proxy-internals.md) owns its design.
- A behavior change updates the ledger and every affected page in the same
  commit, including the proxy pages when the proxy changes.
- Describe what exists. A question that cannot be answered from a capture, the
  code, or a vendor document belongs in the ledger as Open, not in a guide as a
  hedge.
- Use relative links only, and link only to files that exist.

## Capture-proxy workflow

`scripts/capture-proxy.ts` sits between a client and Mistral, records what
crossed the wire, and can answer every request itself. It is a diagnostic
instrument, not part of an installation. Nothing in the provider imports it, and
no turn needs it.

### Modes

| Mode | Selected by | Answers requests | Reaches Mistral | Use |
|---|---|---|---|---|
| Mock | `CAPTURE_UPSTREAM` unset | Itself | No | Inspect what a client sends without spending allowance |
| Forward | `CAPTURE_UPSTREAM=<origin>` | Relays to the origin | Yes, with the caller's credential | See a real turn and its timing |

Forward mode is a reverse proxy: request bodies and headers pass through
unchanged, apart from the hop-by-hop headers `host` and `content-length`.

### Requirements

| Requirement | Detail |
|---|---|
| Bun | The script calls `Bun.serve`; Node cannot run it |
| A free port | `CAPTURE_PORT`, default `8899` |
| A log path | `CAPTURE_LOG`, default `./capture.log`; truncated at startup |
| A credential in the client, for forward mode | The proxy adds nothing |

The server binds `127.0.0.1` only. It is not reachable from another machine, by
design. It has no authentication: any local process can send requests while it
runs.

### Running it

```sh
bun scripts/capture-proxy.ts
```

```sh
CAPTURE_UPSTREAM=https://api.mistral.ai CAPTURE_TIMING=1 \
  CAPTURE_LOG=capture.log bun scripts/capture-proxy.ts
```

The process prints one line on start, naming the mode, the listen address, and
the log path.

### Environment

| Variable | Default | Effect |
|---|---|---|
| `CAPTURE_PORT` | `8899` | Listen port on `127.0.0.1` |
| `CAPTURE_LOG` | `./capture.log` | Log file; emptied when the process starts |
| `CAPTURE_UPSTREAM` | unset | Origin URL for forward mode; trailing slashes are stripped. Unset selects mock mode |
| `CAPTURE_TIMING` | unset | Emit one `stream` row per upstream write |
| `CAPTURE_SSE` | unset | Add up to 400 characters of decoded chunk text to each timing row; only takes effect when `CAPTURE_TIMING` is set |

`CAPTURE_SSE` records answer and thinking text, which is prompt-adjacent
material. It is opt-in and off by default. Set it only for the capture that
needs text, then delete the log.

### Pointing a client at it

For OMP, set the provider's base URL and restart, because the endpoint is read
when the provider registers:

```sh
export MISTRAL_VIBE_BASE=http://127.0.0.1:8899/v1
```

Then run the turn that needs evidence. Unset the variable and restart to return
to `https://api.mistral.ai/v1`. A login is not part of this step: the tenant
headers are resolved per request, so they follow `/login` without a restart.

For the Vibe CLI, back up `~/.vibe/config.toml`, append this entry, run the turn,
then restore the backup:

```toml
[[providers]]
name = "mistral"
api_base = "http://127.0.0.1:8899/v1"
preserve_api_base = true
backend = "mistral"
```

```sh
MISTRAL_API_KEY=dummy vibe -p 'reply ok'
```

The CLI expects `MISTRAL_API_KEY` to be set even when the proxy answers; the
placeholder satisfies it. In forward mode the real credential is supplied by the
client that talks to the proxy.

### What the mock answers

| Route | Answer |
|---|---|
| `GET /v1/models` | A mock catalogue: `mistral-large-4-0` and `zai-glm-5-3` |
| `GET /v1/models/<id>` | The first catalogue entry with that id |
| Any path ending in `/chat/completions` | SSE. The first answer carries a `bash` tool call when the request has tools and no `tool` message yet; otherwise the text `captured-ok` |
| Anything else | `404` with `{"detail":"not found"}` |

The mock has no `/billing/budget` and no `/users/me/workspaces`.
`/mistral-vibe quota` therefore falls back to its cache, and a fresh `/login`
while `MISTRAL_VIBE_BASE` points at the mock fails at workspace discovery. Sign
in before switching the base URL, or use forward mode.

The mock's tool call means one prompt produces two requests: the `main_call` and,
after the tool result, a `secondary_call`.

### Log rows

One JSON object per line, appended synchronously. No credential is recorded:
`authorization` is replaced by its length, and every key, token, cookie, secret,
or `x-external-*` header is replaced by `<redacted>`.

Every request produces one row before either mode answers it:

```json
{
  "method": "POST",
  "path": "/v1/chat/completions",
  "headers": {
    "authorization": "Bearer len=<n>",
    "user-agent": "mistral-client-python/Mistral-Vibe/3.2.1",
    "x-affinity": "<uuid>",
    "x-external-organization-id": "<redacted>",
    "x-external-workspace-id": "<redacted>",
    "content-type": "application/json",
    "accept": "text/event-stream"
  },
  "body": {
    "model": "mistral-large-4-0",
    "messages": { "0": "system", "1": "user" },
    "tools": "<n> tools",
    "temperature": 1,
    "stream": true
  }
}
```

| Field | Content |
|---|---|
| `method`, `path` | Request line; the query string is dropped from `path` |
| `headers` | Every header, lowercased; sensitive values are redacted as described above |
| `body` | The parsed JSON body; `{"raw":"<first 200 characters>"}` when the body is not JSON, `{}` when it is empty |
| `body.messages` | An index-to-role map, so prompt text is not logged |
| `body.tools` | `"<n> tools"` instead of the definitions |

Forward mode adds two row kinds. A non-streaming upstream answer records its
status and the first 8000 characters of the body. An SSE answer records
`{"upstream", "status", "stream": "open", "encoding"}`, then optionally one row
per upstream write with `at`, `gap`, `bytes`, and, with `CAPTURE_SSE`, `text`.

### Reading timing rows

| Observation | Reading |
|---|---|
| First row `gap` | Time to first event: prefill and queueing |
| Uniform 2 to 26 ms gaps | A healthy live turn |
| One gap approaching the watchdog | Upstream silence or a stalled connection, not a slow model |
| Gaps of tens to hundreds of milliseconds throughout | Generation speed for that model and answer length |
| `bytes` growing unevenly | Typed content parts of different sizes: thinking parts, the mixed closing list, then text |
| No `stream` rows | Mock mode, a non-SSE answer, or `CAPTURE_TIMING` unset |

A gap profile is evidence only when the request row above it shows the model and
the message count for that turn.

### Safety rules and cleanup

1. Keep capture logs local. `capture.log` and `*.log` are gitignored; do not
   override that with a forced add.
2. Treat a log as account-adjacent. Credentials are lengths and tenant ids are
   `<redacted>`, but session ids, model ids, and message roles are recorded.
3. Use forward mode only against an account you own: every forwarded turn spends
   seat or API allowance.
4. Stop the proxy, unset `MISTRAL_VIBE_BASE`, restore `~/.vibe/config.toml` if it
   was edited, restart OMP, and delete the log.
5. Never paste raw log lines into an issue without checking them against
   [diagnostics.md](diagnostics.md).

Two limitations matter when reading a failure: browser sign-in talks to the
configured console origin (default `console.mistral.ai`), and the experimental
device grant and refresh talk to the issuer directly, so neither appears in the
API log; and the response is re-framed, so upstream headers such as
`content-encoding` are dropped. A decode error behind the proxy is not evidence
of a compressed upstream unless the `encoding` field says so.

## Releasing

The package is on npm, but nothing on this machine publishes it. A version
reaches the registry only through GitHub Actions, and a release is a version
bump plus a tag.

### What the workflow does

`.github/workflows/release.yml` fires on any pushed tag starting with `v`:

1. `bun test` must pass.
2. The tag is compared with `package.json`. `v0.2.0` against `0.2.0` passes; a
   mismatch fails before anything is uploaded.
3. `npm run check:pack` lists the tarball and requires every shipped extension
   source, the wordmark, README, licence, and manifest, with no test, proxy, or
   repository files.
4. `npm publish --provenance` uploads the tarball with a signed statement naming
   this repository and commit. npm accepts it because the package lists that
   workflow under Settings → Trusted Publishers, so there is no token, no
   one-time code, and no security key in the release path.

`.github/workflows/check.yml` runs the same suite and pack check on every push
to `main` and on pull requests, so a broken tree fails before a tag exists.
Watch a release with `gh run list --workflow release.yml`, then
`gh run watch <id>`, or on the Actions tab.

### Cutting a version

```sh
git switch main && git pull
bun test                      # know the suite is green before tagging
npm version patch             # or minor, or major
git push origin main --follow-tags
gh release create v0.1.2 --generate-notes
```

`npm version patch` edits `package.json`, commits it, and creates the tag;
`--follow-tags` pushes the tag, and the tag is what starts the release. The tree
must be clean, or the command refuses to run.

Choosing the number: `patch` for a fix with no new surface, `minor` for a new
model, command verb, or option, `major` for anything that changes what a caller
gets from the provider. The plugin exposes no library API, so `major` is rare.

### What a version means on npm

- A published version is immutable. `npm publish` on an existing version fails,
  and the tarball cannot be replaced, only superseded.
- Unpublishing is possible only within 72 hours, and by then a cache or lockfile
  may already hold the version. Treat every publish as permanent.
- `latest` is the dist-tag everyone installs; this workflow always moves it.
- A failed run usually published nothing. Fix the cause, then bump again rather
  than reusing the number: a reused version fails if the first attempt landed.
- To warn about a bad version without deleting it:
  `npm deprecate omp-mistral-vibe@0.1.1 "reason"`.

### What ships

`package.json` lists `files: ["extensions", "assets/mistral-logo.txt"]`, so the
tarball includes the extension and its exact command wordmark asset, plus
`package.json`, `README.md` and `LICENSE`. The banner, tests, `docs/`, `scripts/`
and `proxy/` stay out. The npm README is the file as it stood at publish time;
an edit needs a release before npm shows it. Inspect contents before tagging
with `npm pack --dry-run`.

### Local publishing is not the route

`npm publish` from this machine is refused: the account requires a second factor
for writes, and trusted publishing is what CI uses instead. Do not add a token
to make it work. The only npm commands needed locally are read-only —
`npm view`, `npm pack --dry-run`, `npm trust list`.

Keep this checkout linked with `omp plugin link .`. Running
`omp plugin install omp-mistral-vibe` here would replace the working tree with
the frozen registry copy, which is what users get and not what you are editing.

## Commits and review

- One concern per commit, with the changed behavior in the message.
- Prove first: `bun test`, `cd proxy && node --test test/`, `omp plugin doctor`,
  and on the billing path one live turn with the budget read before and after.
- Never commit a capture log, a credential export, a copy of
  `~/.omp/agent/agent.db`, the tenant or quota caches, `proxy/credentials.json`,
  a `*.key` file, or a proxy data directory. The proxy refuses a data directory
  inside a git worktree.
- Review a shaping change for the whole client shape, a flat `api_budget`, an
  accepted reasoning level, and agreement between the extension and the proxy.
- Review a proxy change for the same shape, the error map, and a test that
  drives the real server over HTTP.
- Review a documentation change for a working relative link, a placeholder
  instead of a secret, and an updated ledger row.

### Code conventions

- The extension is TypeScript ESM loaded as source; relative imports keep the
  `.js` specifier (`./lib/provider.js`) although the file is `.ts`.
- The proxy is plain `.mjs` on Node 20.10 or newer, with no TypeScript and no
  dependencies; its tests use `node --test`, so no Bun-only APIs there.
- Neither package has a runtime dependency: `node:` built-ins and the host's
  `fetch`.
- The proxy never reads ambient `MISTRAL_API_KEY`; a static key comes only from
  `VIBE_API_KEY`, `--api-key`, or `--api-key-file`.
- Comments explain behavior and constraints, not history. Cite the ledger row a
  guard protects.
- Wire values are captured, never invented. Ids, ladders, headers, and compat
  keys come from a capture, the OMP binary, or vendor documentation. The
  extension and the proxy each hold a copy by design.
- LF endings: `.gitattributes` pins `* text=auto eol=lf`, so a CRLF write shows
  as a whole-file diff.
