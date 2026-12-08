# Handoff

Status: local fixes remain unreleased. Latest compatibility checks use stock
OMP `19.4.9`; earlier six-model billing checks used `19.4.8`. Membership remains
the seat's live roster with reviewed enrichment, without a host patch.
Native stall/cancellation, request limits, catalogue identity, TUI, and live
seat billing passed the [19.4.9 recheck](docs/evidence.md#omp-1949-compatibility-recheck-2026-12-08).
A second hardening round fixed a caller-payload billing bypass, catalogue
publish/auth-rejection ordering, usage-read account races, merged-row footer
selection, and the proxy's rejected-roster cache; see
[the hardening evidence](docs/evidence.md#native-hardening-round-2026-12-08).
A Vibe 3.2.1 parity pass then removed implicit output caps and host cache/usage
hints, moved affinity to the host session id, and paged strict tenant discovery;
see [the wire check](docs/evidence.md#vibe-321-wire-parity-check-and-fix-2026-12-08).
Release tables remain historical records, not publication approval.

The OMP `19.4.6`–`19.4.8` recheck remains open for its other findings and is
recorded in
[docs/recheck-omp-19.4.8.md](docs/recheck-omp-19.4.8.md). Joined local auth,
native, proxy, packaged-asset, and TUI controls pass. Real catalogue turns
move the observed Vibe meter while the exhausted API meter stays unchanged;
those turns remain measurements on the older shipped checkout. In-flight
usage-read revalidation is fixed; the generic lost-refresh-response and
interactive-keyring limits remain. Commands and confidence
classes are in
[docs/evidence.md](docs/evidence.md#paid-catalogue-and-billing-recheck-2026-12-08).

## Snapshot

| Item | State at this handoff |
|---|---|
| Repository | https://github.com/chu0n/omp-mistral-vibe, public |
| Branch | `dev`, local only, no upstream; never push, tag, open a PR, or release from it |
| Head | Local fix commits after `9aec2fe`; inspect the local `dev` history |
| Remote | `origin`, HTTPS |
| Tags | `v0.1.0`, `v0.1.1`, `v0.1.2` |
| Working tree | Fixes remain local on `dev`; owner previews `README.md` and `assets/banner.svg` stay outside this task |
| Untracked entries | No generated probe, cache, credential, or package artifact belongs in a commit |
| Provider id | `mistral-vibe` |
| Login entry | `mistral-vibe` (one row; two prompts: the risk gate, then the method) |
| Models | Live membership from `/model-catalog?surface=vibe-code`; `REVIEWED_CATALOG` in `extensions/lib/catalog.ts` supplies names, prices, output policy, and the labelled fallback. Status reports active membership, never the enrichment length |
| Host catalogue behavior | Stock OMP `19.4.8` and `19.4.9` ignore a per-row `pricingStatus` and require numeric registration budgets. Every returned id remains included; zero-rate rows render as unknown. No host patch or capability flag is required |
| Tested OMP | Current checkout: `19.4.9`; earlier `19.4.8` and older results remain historical |
| Installed, tested | `19.4.9`: joined request-shape control, catalogue A–E, synthetic rotated-token TUI, and one live DeepSeek turn after the hardening edits (normal stop; seat meter increased, API meter unchanged). Earlier `19.4.8` six-id billing turns remain historical |
| Test profile | `omp --profile omp-dev`, symlinked to this checkout; the default profile keeps the npm copy |
| Extension version | `package.json`: `0.2.2`; published as `latest` |
| Proxy version | `0.1.0`, `private: true`, source only |
| Runtime dependencies | None in either package |
| License | MIT, held by the repository owner |
| Offline tests | Coordinator rerun after the Vibe-parity edits: `bun test` 311 pass, 0 fail, 816 assertions, 11 files; `npm run test:proxy` 163 pass, 0 fail. Earlier 310/163, 307/162, and 290/162 counts remain historical |
| Host plugin doctor | `omp --profile omp-dev plugin doctor`: 3 ok, expected `package_manifest: Not created yet` warning, 0 errors; keep the checkout link |
| Release status | `0.2.2` is `latest` on npm with signed provenance; every published version has a GitHub release |
| CI | `.github/workflows/release.yml`, triggered by a `v*` tag |

The latest scoped acceptance above is recorded in the evidence ledger. Release
and older verification tables below remain historical. Two early publications
were recorded: `0.1.0` locally and `0.1.1` from the workflow with provenance.
The npm package page carries the README as it stood at publish time, so a README
edit needs a release before it shows there.

### Releases

| Version | How it was published | State |
|---|---|---|
| `0.1.2` | release workflow, provenance signed | `latest` on npm, carries the rebuilt README and banner |
| `0.1.1` | release workflow, provenance signed | superseded, first trusted-publishing run |
| `0.1.0` | local `npm publish`, second factor by hand | superseded, GitHub release |

## How to read this handoff

- **Shipped** means the behavior exists in the working tree and has been
  exercised by a test, a code inspection, or a recorded live check. It does not
  mean published or released.
- **Verified** means there is a recorded result: a passing test, a reproducible
  code path, or a dated measurement. **Not verified** means no such record
  exists, even if the code looks correct.
- Evidence classes and dated measurements live in
  [docs/evidence.md](docs/evidence.md). This page states the operational
  consequence and the next action; it does not replace the evidence page.
- No credential, token, tenant or account identifier, or absolute local path
  appears here by design. Use angle-bracketed placeholders in any test note.

## Current state

### Components

| Component | Role | Entry point |
|---|---|---|
| OMP extension | Registers one model provider and its one login entry (browser, API key, device code, each asked after the risk gate); shapes each request, serves `/mistral-vibe`, paints the status row | `extensions/index.ts` |
| Standalone proxy | Serves OpenAI Chat Completions, legacy completions, OpenAI Responses, and Anthropic Messages from the same Vibe-shaped upstream request | `proxy/main.mjs` |
| Capture proxy | Mock or forward the wire for evidence; never loaded by a host | `scripts/capture-proxy.ts` |
| Documentation | Flat set under `docs/`, plus root policy pages | [docs/README.md](docs/README.md) |

The extension and the proxy do not import each other. They hold separate copies
of the reviewed table and the request shape by design. A test compares the two
reviewed tables row by row; each package discovers membership independently.

### Live catalogue membership

The plugin registers no fixed list. It uses the stock OMP `19.4.8` surface:
`models: []` with `fetchDynamicModels`, reading
`/model-catalog?surface=vibe-code` with the resolved key and tenant headers:

| Outcome | Active membership |
|---|---|
| Successful roster | Exactly those ids; a reviewed id keeps its reviewed name, price, and output policy |
| Successful empty roster | No models, and never the reviewed rows |
| Network, HTTP, or parse failure | The last roster stored by the extension for the same profile, endpoint, credential, and tenant; with none, the reviewed rows labelled as fallback |
| `401` / `403` | No models |
| Cancellation or deadline | Nothing published or written |

The reviewed rows in `extensions/lib/catalog.ts` keep price and output policy;
they are not a membership list. An unreviewed live id is included with zero
rates, its vendor context when present, a vendor ladder, and a 16 384 local
budget that is not sent as a wire cap. Stock OMP `19.4.8` ignores a per-row
`pricingStatus`, but its source renders an all-zero rate card as unknown pricing,
so the new id does not appear free. Status reports the active model count and the
roster outcome; it never reports the reviewed-table length.

The proxy does the same independently in `proxy/roster.mjs`: fetch at startup
and on request with a 15-minute reuse window, an identity-scoped cache file
named by a digest of upstream, credential, and tenant, the reviewed rows as
fallback, and the same list/detail/alias/request-acceptance consequences. Its
`models` command prints reviewed policy data and says so.

Stock limits are display and cap limits, not membership limits:

- A row's price label cannot distinguish free from unknown. The reviewed free
  tier and an unreviewed id both render as unknown on stock OMP; the reviewed
  paid rows render per-million figures.
- An unknown output cap cannot be expressed. The plugin sends no `max_tokens`
  for a model with no published cap; 32 000 (reviewed) and 16 384 (unreviewed)
  are local budgets, not backend facts.
- The host's own model cache is keyed by provider for roughly two hours. Plain
  `omp models` can therefore show the previous credential's roster until a
  refresh; `session_start` forces an online refresh. The extension's own roster
  cache is identity-scoped and never supplies another credential's models.

The extension-side design notes learned from the concurrency work: Vibe's own
parser skips one malformed entry while a top-level shape failure fails the
catalogue; a valid but ineligible entry is dropped; the roster cache expires
after 30 days; discovery captures the identity before its first await; and only
the newest attempt may publish status.

### Historical shipped behavior and verification

The paragraphs in this subsection describe the shipped `0.1.2` checkout and its
dated checks. They are history, not the current catalogue behavior.

**Provider and catalogue (historical).** That build registered one provider as
`mistral-vibe` with six static models: `mistral-large-4-0`,
`mistral-medium-latest`, `zai-glm-5-3`, `zai-glm-5-3-flash`,
`zai-glm-5-3-flash-vibe-free`, and `deepseek-v4-1-flash-1017`.
`omp models mistral-vibe` printed six rows in the tested profile. Each row
carried a context window, an output cap, a vision flag, a reasoning ladder, and
four USD-per-million cost rates. The free tier was the only all-zero row; every
paid row had non-zero input and output rates.

**Billing shape.** Every turn carries the Vibe identity: the
`mistral-client-python/Mistral-Vibe/<version>` user agent, one stable
`x-affinity` per process, and metadata with `client_name: "vibe_client"` and
`call_source: "vibe_code"`. The device-grant credential also carries
`x-external-organization-id` and `x-external-workspace-id`. The request shaper
rewrites `session_id`, `message_id`, and `call_type` per call, leaves native
prompt-cache keys and retention policy untouched, sets `temperature: 1` when
absent, strips `thinking` and replayed `reasoning_content`, and clamps the
prepared request's effort without reading a session picker.
`compat.supportsStore` remains `false`, `compat.thinkingFormat` is `openai`, `compat.maxTokensField` is
`max_tokens`, and `compat.mistralReasoningContentParts` is `true`.

**Billing control.** On 2026-12-04, on one account whose API allowance was
already at 100 percent, the same chat request without `metadata.call_source`
returned `402`; with `call_source: "vibe_code"` it returned `200`. The seat meter
moved and the API meter stayed at 100 percent. This is a measured behavior on
one account and one day, not a vendor guarantee. The vendor's published policy
still says third-party harness usage counts toward the API allowance. Treat the
result as a re-checkable measurement and a policy risk.

**Sign-in.** `/login` shows one **Mistral Vibe** row. The first prompt is the
account-risk gate: a short warning, a rule line, the terms link, and a typed
`yes`. The next prompt is the method menu: **Launch browser** (recommended),
**Use an API key**, **Device code** (experimental, unsupported); Enter takes the
browser. Every prompt is one panel: a rule above and below the body, with the
choice hint on a line after the bottom rule. Nothing reaches the network before
the gate. The browser method then
asks its sign-in target — Mistral AI, or a custom console origin — the choice
Vibe renders as a sub-screen inside the same row. `MISTRAL_VIBE_CONSOLE`
preselects the origin; the answer can keep it, force Mistral AI, or enter
another `http(s)` origin. OMP's RPC login refuses a prompt that is not the risk
gate, so that host keeps the configured origin and never waits on the question. Browser and manual
sign-in return a plain Vibe API-key string, which OMP stores as an `api_key`
credential (no expiry, refresh token, or tenant). The API-key method validates
the key with `GET /models` and then requires a numeric
`vibe_budget.usage_percentage`; a key without a Vibe budget is refused and is
not stored. The device grant also requires a confirmed Vibe budget before
returning an OAuth object with the OIDC id token, refresh token, expiry, tenant,
and subject. All three write the one `mistral-vibe` credential.

**OIDC lifecycle correction.** The extension resolves the selected tenant and
convenience quota before a rotating refresh POST. That POST now runs once:
no automatic replay on `429`, `5xx`, or ambiguous network failure. No
asynchronous validation follows rotation. Discovery/poll/sign-in retries remain
separate. Cancellation in final validation returns no credential or metadata
writes. OMP still owns persistence after return; a lost rotation can need login.

An abort or timeout after the server consumes the rotating token can still
discard the successor before OMP persists it; that requires a new login.
The pre-POST ordering does not eliminate this separate loss window.

**Native integration.** Provider `stream` registration delegates once to OMP's
public OpenAI adapter after composing caller `onPayload`. Provider headers
carry only client identity and process affinity; tenant headers come solely
from the exact selected request key's explicit binding, with stale header
copies removed. Plain keys remain tenant-free. No global session request hook
or independent HTTP/SSE implementation remains.

**Native checks (2026-12-05).** `omp models mistral-vibe` printed the six rows
that build registered,
`omp -p` answered `native-ok`, and `omp --mode rpc` ran `/mistral-vibe status`,
`quota`, `doctor`, and `display` with the text the TUI shows. Session start
emitted a `setStatus` for `mistral-vibe` reading
`● 🦊 Mistral Vibe: 24.84% ($37.26/$150.00)`, and `get_login_providers` listed
the three Vibe rows. A browser start reached the real console approval URL.
`solve it`: these are the checks the provider can run without a human.

**Commands and UI.** `/mistral-vibe` and `/mistral-vibe status` print the same
aligned table: provider and model count, endpoint, seat meter, API guard, reset
date, session prefix, metadata mode, and thinking note. `/mistral-vibe quota`
prints the seat line. `/mistral-vibe doctor` prints endpoint, credential
presence, two probe results, and session prefix. `/mistral-vibe display
text|bar|off` and `display ctx on|off` control the status row. The wordmark is
printed above `status`, `quota`, and `doctor`; control verbs stay plain. The row
reads the selected report at startup, turn end, and commands. Native usage owns
freshness/request sharing; the independent ten-minute poll timer is removed.

**Proxy billing.** A paid `mistral-medium-latest` turn through the proxy moved
`vibe_budget` from `24.975038%` to `24.975065%` on 2026-12-05 while `api_budget`
stayed at `100%`. That is the dated end-to-end control for the proxy's client
shape, taken with `/v1/proxy/quota` before and after.

**Proxy.** The proxy serves four client dialects: OpenAI Chat Completions,
legacy OpenAI completions, OpenAI Responses, and Anthropic Messages. It
supports OIDC or a static Vibe key. A static key comes only from `VIBE_API_KEY`,
`--api-key`, `--api-key-file`, or `MISTRAL_VIBE_PROXY_API_KEY_FILE`; ambient
`MISTRAL_API_KEY` is ignored. A static key is validated against the budget
endpoint before the port opens, and a key without `vibe_budget` is rejected.
There is no implicit `.env` loading; `node --env-file` is supported and
`.env.example` contains placeholders. The server binds loopback by default,
refuses a non-loopback bind without a token unless `--allow-anonymous` is set,
checks the client token in constant time, requires an allowlisted `Origin` when
one is sent, checks `Host` on a loopback bind, caps the body, rebuilds the
upstream body from an allowlist, writes credentials atomically with mode `0600`,
serialises refresh with a lock, and refuses a data directory inside a git
worktree.

**Capture tool.** The capture proxy has mock and forward modes. It records
`authorization` as a length only, redacts every key, token, cookie, secret, and
`x-external-*` header, reduces messages to role summaries, records tools as a
count, keeps the metadata block, and records forward-mode JSON responses up to
8000 characters. `CAPTURE_TIMING` records one row per streamed chunk;
`CAPTURE_SSE` adds up to 400 characters of chunk text and is opt-in.

**Historical offline checks.** The earlier handoff records 179 tests across
7 files under Bun and 115 tests across 6 files on Node, plus a healthy plugin
doctor. These counts are not a current acceptance gate or proof of pending
fixes. Record the coordinator's final scoped checks after integration.

### Shipped but not fully verified

| Item | Why it matters | How to verify |
|---|---|---|
| Real non-Vibe key rejection | Unit tests mock the budget response; no real Studio key has been pasted into the sign-in path. A regression would store a key that bills API credits. | Use a key from an account with no Vibe budget, pre-check the budget endpoint, run the key login, expect the refusal, confirm no credential was stored, delete the key. |
| TUI key mask | Read in upstream source at `142a6b6`: `ui/styles/panels/login-dialog.ts` renders a `secret` field as `•` per character. The wordmark is recorded in a real host session (2026-12-05). | Optional visual confirmation in an isolated profile; no code change needed. |
| Model menu prices | The suite cannot assert a rendered menu. The rule it depends on is recorded: the host marks a row free only when all four cost rates are zero, and the five paid ids carry non-zero input and output rates. | Optional visual confirmation in the model picker; no code change needed. |
| Terminal key echo | Read in upstream source at `142a6b6`: `cli/oauth-terminal.ts` prompts with plain `readline` and applies no mask, so a terminal sign-in with the API-key method echoes the pasted key. The TUI masks the same prompt. | Use the TUI for the key method; the terminal form is for automation. |
| OMP credential CAS on `19.4.4` | Read in upstream source at `142a6b6`: refresh persists through `tryUpdateAuthCredentialIfMatches` with a lease, and a lost compare-and-set logs `OAuth refresh lost its compare-and-set; exchanged token not saved` instead of overwriting a peer rotation. No such line appears in this session's logs, but a refresh race was not reproduced. | Reproduce only in a disposable profile with two processes refreshing one credential. |
| Native usage and thin footer | Joined native usage and synthetic-meter TUI display controls passed on `19.4.8`; the custom monthly row remains necessary because native monthly rendering excludes `mistral-vibe`. | Real in-flight account switching and immediate idle logout notification remain separate gates; see the joined evidence. |
| Effective stream idle timeout | OMP's default `providers.streamIdleTimeoutSeconds = -1` defers to provider and environment defaults; the effective value is unmeasured. | Run a deliberately silent mock stream and time the abort, or set `120` explicitly and document that value. |
| Capture-proxy redaction | The header mapper lives inside the Bun server, so it has no unit test; a manual run on 2026-12-05 logged `authorization` as `Bearer len=19` and `<redacted>` for `cookie`, `x-api-key`, and both `x-external-*` headers. | Repeat the manual capture after any change to the mapper, or move it into a module the Node suite can import. |
| Windows file modes | `0600` is requested, but NTFS treats POSIX mode as advisory. A check on 2026-12-05 found `credentials.json`, the proxy data directory, and the OMP quota cache inheriting only `SYSTEM`, `BUILTIN\Administrators`, and the account itself. | Re-read `icacls` after any move to a shared or non-profile directory. |
| Custom deployment | The browser row's **Other** target covers a custom console origin, but the turn API base is fixed at registration and only moves through `MISTRAL_VIBE_BASE` before launch. | Add a restart-aware API-base setting only if a real deployment needs it; the console side is covered. |
| RPC login code copy | The RPC login path supplies only `onAuth`; an RPC client sees the URL and instructions but cannot copy the code with Enter. | Use the interactive dialog for the code row; treat RPC as a text-only fallback. |
| Old provider-id sessions | Sessions that reference the old `vibe/<model>` id cannot resolve the current provider. | Switch the model once in a restored session, or start a new session. |
| Official SDK coverage in CI | The proxy's Responses and Anthropic paths were exercised with the official SDKs during development, but those checks are not in the automated suite. | Add fixture or integration tests before claiming continuous SDK compatibility. |
| Documentation link check | A repository-wide relative-link check passed over the flat set on 2026-12-05 (18 files, 0 broken); the check is not part of the automated suite. | Rerun the check after any documentation edit and before the first push. |

## Decisions and rationale

| Decision | Rationale | Consequence |
|---|---|---|
| Use OMP's OAuth slot for all sign-in methods | OMP's generic `apiKey` method is a separate auth method with a single `Enter API key` prompt; it does not produce the risk gate, the method choice, or the browser target choice. | One OAuth entry covers all three methods and writes `mistral-vibe`; switching methods is one `/logout` and `/login`. |
| Recommend browser sign-in, keep the manual key | Browser sign-in is the official console flow and mints the same long-lived API-key credential, so it removes the refresh path, the rotation loss, and the five-minute credential block without asking the user to create a key first. Manual paste remains for users who already own one. | The browser row is marked recommended; the API-key row stays supported, and both store an `api_key` credential. |
| Put the risk gate in the extension | OMP's own login warning is read from the built-in provider catalogue and does not apply to a custom provider. | The extension sends the warning itself and requires a typed answer (`yes`/`1`, `2`, `3`); a refusal stores nothing and opens nothing. |
| Preserve the captured client shape exactly | The seat-versus-API decision is measured on the request shape, not on the credential type or the editor. | The metadata, user agent, affinity, tenant headers, and compat flags are billing-critical and must not be simplified. |
| Live membership with reviewed enrichment | Vibe's declared model-catalog schema lacks prices and output caps, while the seat is the only authority on which ids a credential may run. | `models: []` plus discovery makes the roster authoritative; reviewed rows keep price/output policy and the labelled fallback. An unreviewed id is included with zero rates, vendor context when present, and a 16 384 local budget that is not sent as a
  wire cap; stock renders zero rates as unknown. |
| Selected-credential tenant headers | Provider-scoped stream receives the exact request key and prepared native options. | Remove stale model/caller tenant copies and add only that identity's explicit tenant; retain process affinity and native cache policy. |
| Resolve the tenant before spending the refresh token | OMP persists the rotated pair only after the handler returns; the refresh token is single-use. | A discovery failure aborts before the token POST and leaves one sign-in as recovery. |
| Keep the proxy as a separate package | The extension serves OMP; the proxy serves clients that cannot load an extension. | No shared import, no shared credential store, two independently discovered rosters, one reviewed-table contract test. |
| Loopback, token, allowlist, and 0600 by default | The proxy holds a seat credential and is not a multi-user gateway. | Off-loopback use requires an explicit token and an operator decision; `--allow-anonymous` is a documented risk. |
| No implicit `.env` loading | A `.env` in the working tree is a credential-leak path, and a Studio key in an ambient variable can bill the wrong allowance. | The proxy reads explicit flags and variables; a `.env` must be loaded with Node's `--env-file`. |
| Strict privacy keeps the billing block | Removing the billing metadata would move the turn to the API allowance. | Strict mode drops the machine fingerprint only; it is not an anonymity mode. |
| One login entry, gate then method | OMP lists one row per OAuth id and offers no in-dialog method picker; a row per method would show the gate only after the method screen. | The sheet asks the gate first, then the method menu; `MISTRAL_VIBE_METHOD` serves automation, and a host that refuses a prompt falls back to its default. |
| Use the OIDC device grant, not the OIDC browser flow | Vibe enables OIDC only with `VIBE_CLI_OIDC_ENABLED` and then offers a browser or device flow. A browser flow needs a loopback callback server inside the host process for the same id-token credential the device grant already returns. | The third row stays the device grant; no listening port, works headless and interactive. |
| Leave the environment-key form to the host | Vibe reads `MISTRAL_API_KEY` from the environment or `~/.vibe/.env`. OMP resolves env keys from catalog entries and registry defs; an extension provider has no `envKeys` field, and `apiKey: "!command"` would add a child process the provider exists without. | The OMP credential store is the only source; docs say so. |
| Use a flat documentation set | One page per concern; the old documentation set mixed audiences and duplicated facts. | Thirteen pages live directly under `docs/`; the sixteen old pages were deleted after their replacements landed. |
| Acknowledge prior art | Other public projects converged on the same proxy pattern. | The project claims the OMP integration, the tenant-before-refresh ordering, and the dated control, not the idea. |

## Open issues

The entries below are the known unresolved issues. Each states what is known,
what is not known, the practical effect, and the next action. Do not convert an
open item into a guarantee in a user-facing page.

### OMP 19.4.8 changelog triage (reopened 2026-12-08)

The earlier scratch-extension and local-stub controls remain recorded, without
a live seat turn or credential. They do not settle all races or verify the
runtime changes being edited concurrently.

- `model_length` mapped to `length` on `19.4.8` and an error on `19.4.5`
  in the recorded local control.
- `fetchDynamicModels` fires and preserves rich cost/thinking/output metadata.
  The extension registers `models: []`, so a successful roster is the whole
  list on stock `19.4.8`; no host change is needed or shipped. Its display
  limits are unknown-versus-free labeling and an inexpressible unknown cap.
- F2 is a vendor-documented ladder, not a reproduced backend rejection.
- The built-in `mistral` sign-in and this provider's `mistral-vibe` row are two
  login entries with different ids and separate credentials.
- An invalid `models.yml` entry is skipped alone; the provider's valid model,
  URL, key and headers survive.
- The model-switch-only status negative is retained, but F5 is reopened:
  it does not settle an old quota request completing after an account switch.
- F6 is reopened with the source correction: local `19.4.8` credential CAS
  matches parsed JSON semantically, not byte-exactly. The broker fix is separate
  from generic single-use rotation loss.
- F7 is reopened: source-verified transaction ordering and Windows starts
  without stalls do not reproduce an interactive-keyring race.
- Native usage exists, but the monthly footer whitelist, informational API
  guard, and PAYG health semantics constrain adoption.

The remaining questions and retained negative controls are in
[docs/recheck-omp-19.4.8.md](docs/recheck-omp-19.4.8.md), with dated methods
and classes in [docs/evidence.md](docs/evidence.md#omp-1948-recheck).

### Vendor policy versus measured `call_source`

Mistral's notice dated 24 November 2026 says third-party harness usage counts
toward the API allowance from 1 December 2026. The measured control on
2026-12-04 still reached the seat when `metadata.call_source` was present. Both
statements are true as recorded: the policy is a vendor statement, and the
control is one account on one day.

The practical effect is that seat attribution can change without a release
here. The risk gate tells the user that the account can be limited, suspended,
or closed. The documentation states a measured behavior and a vendor-policy
risk, never a guarantee. Re-measure both meters after any vendor notice, and do
not run a destructive 402 control on a production account to prove a point.

### Real non-Vibe key rejection test

The code path is verified in unit tests: the key must pass `GET /models`, then
`GET /billing/budget` must return a numeric `vibe_budget.usage_percentage`; if it
does not, the login throws and no credential is stored. The exact message is
`This key has no confirmed Vibe budget. Refusing to store it because it may bill
API credits instead of the Vibe seat.`

No real non-Vibe key has been tested. This matters because a key that
authenticates but has no Vibe budget is the failure mode the check exists to
prevent. A Vibe key is not a negative test even if the account also has API
credit; the budget response would still contain a Vibe meter.

To verify, use a key from an account with no Vibe plan, or a key independently
known to expose no `vibe_budget`. Read the budget endpoint with that key first
and confirm there is no seat meter. Run the key login, expect the refusal,
confirm no credential was written, and delete the key. Record the result in
[docs/evidence.md](docs/evidence.md).

### OMP credential CAS and generic rotation loss

The old byte-exact claim does not describe OMP `19.4.8`. Cached tag source
`packages/ai/src/auth/sqlite-credential-store.ts:207–221` shows
`credentialDataMatches`: it first compares serialized strings, then parses
both values and calls `Bun.deepEquals`. Whitespace and key order therefore
do not cause the historical serialization-format mismatch on this tag.
The old issue report is not a current reproduction.

The broker's disable-if-matches fix protects a different path: a failing
refresh must not disable a credential that a peer already rotated. No broker
race was reproduced. Semantic local CAS also cannot recover a rotation response
lost after a single-use refresh token was spent, or guarantee every persistence
race. Preserve tenant-before-token ordering; prefer the browser/API-key
credential when OIDC is unnecessary. If a rotation really is lost, sign in
again; retrying the spent token cannot recover the discarded pair.

OMP owns its credential store. Do not hand-edit it or use an external writer;
that remains a state-integrity rule, not a claim that harmless JSON formatting
breaks the `19.4.8` CAS.

### OMP background poller

The historical built-in-provider issue and pre-fix plugin controls remain in
the evidence ledger. The old plugin timer polled while hidden, and adjacent
quota calls made two budget plus two subscription requests; neither observation
measures billed quota-read cost.

The native worker removed that independent poller. Startup, turn end, and
commands read selected reports from OMP's native usage cache, with host-owned
freshness/request sharing. Matching credential invalidation clears the row;
revision guards reject stale repaint after invalidation or shutdown.
`credential_disabled` excludes user logout, so immediate idle logout clearing
is still blocked on a public removal event. The next read without credentials
clears the row.

Joined coordinator checks supersede the earlier worker-only reports:
238 Bun tests and 142 Node tests passed, alongside installed-host stream,
utility-call, usage, and TUI controls. These synthetic checks are separate
from the later live billing measurement. Authoritative roster/unknown-price/
scoped-discovery, monthly rendering, and informational/PAYG-limit semantics
remain host constraints. Only explicit non-PAYG seat allowance becomes an
enforced limit; API guard and true/unknown PAYG remain metadata/notes.

### OIDC refresh host dependency

A device-grant refresh is not host-independent. It needs:

- The OIDC issuer for discovery and the token POST.
- The API base for `GET /users/me/workspaces` when neither the credential nor
  the tenant cache has a tenant.

The extension resolves the tenant first and only then spends the refresh token.
If the tenant is missing and the API base is unreachable, the refresh fails
before the token POST, which preserves the refresh token but produces a failed
refresh and OMP's five-minute credential block. If the issuer is unreachable,
the refresh fails at discovery or at the token POST. If the tenant is cached and
the API base is down, the refresh can still succeed through the issuer, but the
next turn fails at the API base.

The practical rule: do not point `MISTRAL_VIBE_BASE` at a temporary capture
proxy, a stopped local server, or an untrusted host during a refresh window.
Keep the tenant cache intact. If a refresh fails, wait out the block and check
`/mistral-vibe doctor`; if the refresh token was already rotated and lost, one
`/login` is required.

### Sign-in sheet order

OMP's login list holds one row per OAuth id, and its custom-provider mapping
drops `loginGroup`, so a row per method would make the risk gate appear only
after the host's method screen. The extension therefore registers one **Mistral
Vibe** entry whose flow asks the gate first, then the method list (browser, API
key, device code). No method runs before the typed `yes`.

That shape is forced by the host. OMP's login sheet keeps every answered question
as history, and the only wholesale reset is `showAuth`, which also launches the
browser; an extension has no way to clear a block. The short warning plus a rule
line keeps the leftover gate small. Built-in flows accept the same history, and
their multi-question providers simply append.

The consequence is deliberate: the list is shorter, the warning is not buried
behind a method choice, and the terminal/automation path selects a method with
`MISTRAL_VIBE_METHOD` (`browser`, `api_key`, or `device_code`), which asks for the
gate alone. A host that refuses a prompt falls back to its default: the browser
for the menu, the configured console for the target question. `/login` lists one
row per provider, so a signed-in Vibe entry disappears from the picker until
`/logout` — that is host behavior.

A cancel is not a refusal. OMP's terminal prompt rejects with `Login cancelled`
and aborts no signal, so the method and target prompts rethrow anything that says
"cancel" (or arrives with an aborted signal) and keep their default only for a
host that cannot prompt at all. A typed answer is never quoted in an error, so a
key pasted at the menu stays out of scrollback, and the menu also accepts
`api_key` and `device_code`, the spellings the environment variable documents.

### Terminal key echo

The TUI `/login` dialog masks the API-key field because the provider marks the
prompt `secret: true`. The terminal sign-in path uses the host's standard input
handling, which does not mask in the tested release;
its scrollback can retain the pasted line. The provider never logs or prints the
key, refuses to quote an unrecognized answer back, and never passes the key on a
command line.

Upstream source at `142a6b6` confirms it: `cli/oauth-terminal.ts` prompts with
plain `readline` and no mask, while `ui/styles/panels/login-dialog.ts` masks a
`secret` field in the TUI. Treat the terminal path as unmasked. Use a
dedicated key, prefer the TUI on a shared screen, clear the scrollback after a
terminal login, and rotate the key if it may have been retained.

### ACP alternative

An Agent Client Protocol server is a different integration surface from this
repository. The project ships an OMP extension and an HTTP proxy; it does not
ship an ACP server. The prior-art project `int3rrobang/smol-omp-vibe-acp` takes
that route.

An ACP path would need its own credential handling, session mapping, tool
execution, and permission model. It would not reuse the OMP extension's
in-process hooks, and it would not be covered by the proxy's HTTP tests. Do not
advertise ACP support, and do not treat the HTTP proxy as an ACP server. If ACP
is pursued, treat it as a separate design with its own threat model and release
surface.

### Publishing and release decisions

Decided on 2026-12-05 and carried out the same day:

- **Repository.** Public at https://github.com/chu0n/omp-mistral-vibe, owner
  `chu0n`, default branch `main`, pushed over HTTPS through the account's
  credential helper.
- **Package.** The extension is published to npm as `omp-mistral-vibe`; `0.1.1`
  is `latest`. `files` ships `extensions/` plus the manifest, README and licence,
  so tests, `docs/`, `scripts/` and `proxy/` never reach the registry.
- **Release vehicle.** A pushed `v*` tag starts `.github/workflows/release.yml`,
  which runs the suite, compares the tag with `package.json`, and publishes with
  `--provenance` through npm trusted publishing. No token, no one-time code and
  no security key sit in the release path.
- **Versioning.** Semver, one tag per release, procedure in
  [development.md](docs/development.md). Published versions are immutable; the
  72-hour unpublish window is not a rollback plan.
- **Licence and identity.** MIT, held by the repository owner. Commits use the
  account's noreply address, so no author rewrite was needed before the push.
- **Contribution policy.** Issues and pull requests on GitHub; no CLA or DCO
  automation.
- **Proxy.** Source only and still `private: true`; it is not published and
  carries no release tag.
- **Advisory setup.** Not configured. Reports go through the channel in
  [SECURITY.md](SECURITY.md).

### Live catalogue membership

Membership is the live roster, implemented in the working tree. The extension
registers `models: []` with `fetchDynamicModels`; the proxy fetches the same
endpoint in `proxy/roster.mjs`. A reviewed id keeps its reviewed name, price, and
output policy; an id the seat omits leaves the roster; a successful empty roster
is empty; a failure reads the last roster for the same profile, endpoint,
credential, and tenant, then the labelled reviewed fallback. `401`/`403` empties
the roster. See the current-state section above for the full table.

A live id with no reviewed row is included with zero rates, its vendor context
when present, and the 16k conservative output policy. Stock `19.4.8` ignores the
per-row `pricingStatus` field but renders an all-zero rate card as unknown, so
the id does not appear free. The plugin never withholds a live id.

What still needs attention:

- **Display limits on stock OMP.** Free versus unknown cannot be distinguished
  per row, and an unknown output cap cannot be expressed. The reviewed free
  tier also renders unknown. Only a published cap is sent; 32k and 16k are local
  budgets, not backend facts.
- **Host model cache.** The stock host caches a discovery result under the
  provider id for roughly two hours. Plain `omp models` can show the previous
  credential's roster until a refresh; `session_start` forces an online refresh,
  and the extension's own cache is identity-scoped.
- **Reviewed data drift.** Prices, display names, and output policy remain
  hand-maintained, and reviewed ids still resolve their ladder from the reviewed
  row. A vendor change is a data edit, not a release-blocking membership edit.
- **Malformed versus ineligible.** A malformed roster entry is skipped, as
  Vibe's ADR 0014 parser does; only a non-catalogue top level fails the attempt.
  A valid but unrunnable entry is dropped too, so a roster can legitimately be
  empty. A stored roster older than Vibe's 30-day cache is ignored.
- **Aliases** in the proxy resolve only while their target is live, so a removed
  model is not reachable through an old public name.

Before every release, re-read the seat catalogue and the vendor model cards and
price pages. Update the reviewed rows, the parity test, and the evidence row
together. A model rename remains a session-compatibility event: old sessions
reference the old id and fall back to the default model.

### DeepSeek reasoning levels

The provider offers `none`, `low`, `high`, `xhigh`, and `max` for
`deepseek-v4-1-flash-1017`. The vendor documentation does not publish a complete
ladder for this id. A live `medium` request returned `400` with those five
supported values; the installed Vibe harness lists the same positive levels and
can turn reasoning off. This is measured acceptance, not a vendor contract. The
picker omits `none` because OMP sends `off` for that case; the clamp rounds an
unsupported OMP level down, never to `none`.

If the vendor publishes a ladder, use it and remove any level it does not list.
If a live call rejects a level, remove it, update the clamp tests, and update
[docs/models.md](docs/models.md).

### Stream idle timeout

OMP bounds a silent stream through `providers.streamIdleTimeoutSeconds`. The
default is `-1`, which defers to provider and environment defaults; `0` disables
the watchdog. `PI_STREAM_IDLE_TIMEOUT_MS` and
`PI_OPENAI_STREAM_IDLE_TIMEOUT_MS` are process overrides. Extensions cannot
write OMP settings. The effective value under `-1` is not measured, so a guide
must not name a fixed default.

The practical recommendation is to set an explicit bound if streams stall:

```sh
omp config set providers.streamIdleTimeoutSeconds 120
```

Measured inter-chunk gaps on a healthy live turn were 2 to 26 milliseconds, far
below any plausible watchdog value. A silent stream is therefore a fault, not a
slow model. The proxy has separate `--idle-timeout-ms` and `--timeout-ms`
controls, both 120000 by default; they are not the same setting as OMP's
watchdog.

### Deferred items

**Old sessions.** Sessions recorded before the provider rename store
`vibe/<model>` references. OMP cannot resolve them against `mistral-vibe`; a
restored session falls back to the default model. Switch the model once in that
session, or start a new session. Do not rename the provider again without a
migration plan.

**Custom deployment.** The browser row's **Other** target asks for a custom
console origin, so sign-in against a self-hosted console works at runtime and
`MISTRAL_VIBE_CONSOLE` preselects it. The turn API base is a separate setting:
OMP fixes `provider.baseUrl` at registration, so `MISTRAL_VIBE_BASE` must be set
before launch and is not a runtime switch. A deployment whose console and API
hosts differ needs both. Vibe's split-horizon mode, where the console returns
sign-in URLs on a host the client cannot reach and the CLI rewrites the origin,
is not implemented: the client rejects a returned URL outside the configured
console origin rather than re-homing it.

**RPC login dialog.** OMP's RPC login path supplies only `onAuth`, so an RPC
client sees the URL and instructions but cannot copy the code with Enter. The
interactive dialog parses the same `Enter code:` text and renders a copyable
row. Do not describe the RPC path as equivalent.

**Brotli decode error.** One `BrotliDecompressionError` appeared behind the
capture proxy while the upstream log showed no content encoding and the answer
still arrived. Production traffic does not use the capture proxy. If it
recurs, record the proxy log, retry, and use the direct base; the cause is
unproven.

**Windows file modes.** The extension and proxy request `0600` for local state,
but Windows treats POSIX mode as advisory. A check on 2026-12-05 showed the
proxy credential, its data directory, and the OMP cache files inheriting only
`SYSTEM`, `BUILTIN\Administrators`, and the account, so access follows the
profile directory's ACL. Do not claim POSIX-equivalent protection on Windows.

**CI and automated link checks.** There is no CI workflow. The repository-wide
relative-link check is manual; it passed over the flat set on 2026-12-05 (18
files, 0 broken) and is not part of an automated gate. Add both before the
first public release, or state that the checks are manual.

**Capture and logger tests.** The proxy logger's redaction pass now has a unit
test covering bearer values, JWT-shaped ids, registered secrets, and both
output formats. The capture header mapper still has no unit test because it
lives inside the Bun server; a manual capture on 2026-12-05 confirmed the
mapping.

**Official SDK coverage.** The proxy's Responses and Anthropic paths were
exercised with the official SDKs during development, but those checks are not
in the automated suite. Add fixture or integration tests before claiming
continuous SDK compatibility.

## Remaining gates

Joined offline, installed-host, package-content, documentation-link, and
synthetic TUI checks are recorded in the evidence ledger. Owner-approved live
turns on all six current ids also completed on `19.4.8`; before/after readings
showed the USD 150 seat percentage increasing while the exhausted USD 15 API
percentage stayed unchanged. No new inference failure was observed.

These checks do not authorize publication or close the remaining gates:

1. **Stock catalogue display and cache limits:** OMP cannot distinguish free
   from unknown per row or express an unknown cap, and its model cache is
   provider-keyed for roughly two hours. These are host limits the plugin
   documents, not plugin defects and not a reason for a host patch.
2. **Account and credential races:** a real in-flight account switch, broker
   rotation race, and lost-rotation persistence path remain untested. Use
   disposable synthetic credentials, never edit the credential database.
3. **Interactive keyring:** this Windows platform has no interactive Secret
   Service prompt, so its negative results cannot settle that platform's race.
4. **Non-Vibe key rejection:** mocked validation passes, but no real key from an
   account without a Vibe budget was supplied for the negative control.
5. **Host UI limits:** native monthly rendering, informational/PAYG semantics,
   and immediate idle logout notification still require public host support.
   Synthetic footer toggles passed; key-mask and paid-picker visual checks
   remain distinct from the command and catalogue tests.
6. **Live coverage limits:** catalogue smoke checks do not test every reasoning
   level, invalid-level rejection, advertised token ceilings, or a new proxy
   billing control. Historical proxy results remain dated observations.

Keep F2 vendorDocumented, F3 closed for stock membership and fallback (display
and cap limits noted), and F5/F6/F7 open for their exact remaining cases.
Preserve negative controls. Record any new test in
[docs/evidence.md](docs/evidence.md) before changing a claim. Do not push,
tag, publish, or release from local `dev`.

## Risks

| Risk | Trigger | Effect | Mitigation |
|---|---|---|---|
| Vendor policy or account action | Mistral changes attribution or treats the traffic as unexpected | Turns bill the API allowance, or the account is limited, suspended, or closed | Keep the risk gate, state the policy risk, prefer the API key, re-measure after notices. |
| Request-shape drift | A cleanup removes metadata, the user agent, affinity, tenant headers, or a compat flag | Turns silently bill the API allowance and end in `402` when it is spent | Treat the shape as billing-critical, review it as a unit, require a before/after meter check. |
| Refresh-token burn | A rotation response is lost, or a CAS save fails after the exchange | The device-grant credential is dead and needs `/login` | Prefer the API key, keep tenant-before-refresh ordering, do not edit the credential row. |
| Concurrent refresh or persistence loss | A single-use rotation is spent but its replacement is not durably available | The device-grant credential may need `/login` | Prefer the API key, preserve ordering, and distinguish generic loss from semantic CAS and the broker fix. |
| Background poller disables a credential | A usage refresh receives `invalid_grant` | A usable device-grant credential is disabled | Prefer the API key; watch the log; re-login if disabled. |
| Proxy exposure | A non-loopback bind without a token, a leaked client token, or a permissive Origin | Another process or user can spend the seat | Loopback by default, require a token, keep the Origin allowlist, terminate TLS in a trusted reverse proxy. |
| Base or issuer override | `MISTRAL_VIBE_BASE`, `--upstream`, or an OIDC override points at an untrusted or plaintext host | Bearer, tenant headers, device code, or refresh token is exposed | Treat the override as a trust boundary; use it only for a local capture or a controlled host. |
| Live-roster or enrichment drift | A seat model, context window, cap, or reviewed price changes | A stale reviewed price misreports spend; a stale assumption about membership is corrected by discovery | Re-read the seat catalogue and vendor pages before every release; update both reviewed tables and the parity test. Membership itself needs no release |
| Host display feature mistaken for plugin behavior | A host price label or cap behavior is described as something the plugin guarantees | Users expect free/unknown distinction or an unknown cap the stock host cannot provide | Describe display limits; the plugin only guarantees membership, fallback, and a finite output policy |
| Stock model cache is provider-keyed | The host caches a discovery result for about two hours under the provider id | Plain `omp models` can show the previous credential's roster until a refresh; the extension's own cache is identity-scoped | `session_start` forces an online refresh; treat a stale plain listing as a host-cache effect, not a plugin claim |
| Documentation or evidence drift | A behavior changes without the owning page or evidence entry | Users and maintainers act on a stale claim | Update the owning page and the evidence entry in the same commit; review links. |
| Joined fixes lack final evidence | Concurrent edits outpace the historical check record | An unverified checkout is mistaken for release-ready | Record scoped auth/native/proxy checks, package contents, links, and evidence after integration. |
| Windows ACL | A local cache or proxy data directory is created on NTFS | POSIX `0600` is advisory | Verify the profile ACL; do not claim POSIX-equivalent protection. |
| Capture log with prompt text | `CAPTURE_SSE=1` records answer and thinking text | Prompt-adjacent material is stored on disk | Keep the log local, delete it after the capture, never commit or paste it unredacted. |
| Package publication before review | `private: true` is flipped or a package is published with local state | Credentials, logs, or an unreviewed API surface become public | Do not publish before the blockers are cleared; review the package contents and `.gitignore`. |
| Prior-art attribution | The project is described as the first implementation | Inaccurate public claim and avoidable friction | Credit the prior art; claim only the OMP integration, tenant-before-refresh ordering, and dated control. |

## Tips and tricks

- `omp models mistral-vibe` prints `No models matching "mistral-vibe"` before a
  credential exists. That is expected: OMP hides an OAuth provider until it has
  a credential. Do not treat it as an install failure.
- `omp plugin link .` points OMP at the checkout. A new session is required to
  load the extension. Membership is refreshed at session start and on the host's
  discovery schedule; a reviewed-row edit needs a new session or refresh.
- Two profiles exist on this machine. `omp --profile omp-dev` is the test
  profile: `~/.omp/profiles/omp-dev`, whose
  `plugins/node_modules/omp-mistral-vibe` is a symlink to this checkout, so
  uncommitted edits load on the next session. The default profile keeps the npm
  copy. Both report `0.1.2`, so name the profile, not the version, when recording
  a result.
- Use the dated evidence rows rather than a local session identifier to locate
  the audit record. No resumed session or old negative result verifies a new fix.
- A tenant discovered at sign-in applies to the next turn without a restart,
  because the provider's headers are a function. `MISTRAL_VIBE_BASE` is
  different: the provider's base URL is fixed at registration, so a base change
  needs a restart.
- `CAPTURE_TIMING=1` must be set before `CAPTURE_SSE=1` has any effect. The SSE
  text is opt-in because it records answer and thinking content.
- The RPC path requires an `id` on the prompt object. Without it, the text goes
  to the model instead of the command. Keep standard input open long enough for
  the handler to finish.
- `/mistral-vibe doctor` sends no user-agent override, no affinity, and no
  metadata. It proves the endpoint and bearer, not the billing shape. Use one
  short turn with the meters for that.
- The independent ten-minute quota timer is removed; the thin footer consumes
  native usage reports. Hiding it does not disable the host usage service.
  Immediate idle logout notification remains unavailable.
- Browser and API-key credentials have no refresh path. When a device-grant
  credential is failing and you do not need OIDC, switching to the key removes an
  entire class of failure.
- Tenant headers use only the selected request key's explicit binding, never
  ambient metadata. A credential carrying a tenant establishes that binding;
  a plain key clears its own tenant and sends neither tenant header.
- The proxy's `--port 0` selects a free port, which is useful for tests. Keep
  `--data-dir` outside the repository; the proxy refuses a data directory inside
  a git worktree.
- The proxy does not read ambient `MISTRAL_API_KEY`. Use `VIBE_API_KEY`,
  `--api-key`, or `--api-key-file` intentionally. A Studio key authenticates but
  has no Vibe budget and is refused at startup.
- There is no implicit `.env` loading. Load a file explicitly with
  `node --env-file=.env proxy/main.mjs serve`. Keep the file out of the
  repository and out of shell history.
- A bearer, refresh token, tenant id, or proxy client token must never appear in
  a log, an error message, a screenshot, or a test fixture. Use a length, a
  fingerprint, or `<redacted>`.
- The credential-block query in [docs/diagnostics.md](docs/diagnostics.md)
  separates a temporary five-minute block from a dead refresh token. Clearing a
  block does not make a rotated-away token valid.
- `MISTRAL_VIBE_HTTP_TIMEOUT_MS` bounds the extension's own calls, not the chat
  stream. Do not set it below the network's real latency; the default is 15
  seconds.
- If a stream stalls, set `providers.streamIdleTimeoutSeconds` to `120`
  explicitly. Do not claim a fixed effective default under `-1`; it is
  unmeasured.
- `omp models mistral-vibe` shows the picker's ladder, which omits `none`. The
  accepted wire ladder for an id can include `none`; the clamp handles `off`.
  Do not infer the full accepted set from the model row alone.
- A model menu price check is manual. A passing unit test proves the cost block,
  not what OMP renders.

## Verification commands

### Offline

Run from the repository root.

```sh
git status --short
bun test
npm run test:proxy
omp --profile omp-dev plugin doctor
```

Expected in the local `dev` checkout, without touching the default profile:

| Command | Expected |
|---|---|
| `bun test` | All tests pass; current dated counts are in [the evidence ledger](docs/evidence.md) |
| `npm run test:proxy` | All tests pass on Node; current dated counts are in the ledger |
| `omp --profile omp-dev plugin doctor` | No errors; the checkout link has one expected `package_manifest: Not created yet` warning |
| `git status --short` | Local `dev`; owner preview changes are not a reason to revert files or push |

Registry versions and attestations above are historical release records, not
checks to run against the network during offline acceptance.

### Provider, with a credential

```sh
omp models mistral-vibe
omp -p 'reply ok' --model mistral-vibe/mistral-large-4-0
```

Expected: the ids the seat currently returns in that credential's roster, each
with reviewed context, cap, and ladder where a reviewed row exists; one streamed
turn with thinking text when the level is not `off`, then answer text and usage
on the closing chunk.

Interactive commands:

```text
/mistral-vibe doctor
/mistral-vibe quota
/mistral-vibe status
/mistral-vibe display text
/mistral-vibe display bar
/mistral-vibe display off
```

Expected: `doctor` prints endpoint, credential presence, two probe results, and
a session prefix; `quota` prints a formatted seat line with a reset date or
`unknown`; `status` prints the table and the API guard row.

RPC form, for a headless check. The `id` is required and standard input must
stay open:

```sh
(printf '%s\n' '{"id":"1","type":"prompt","message":"/mistral-vibe doctor"}'; sleep 10) | omp --mode rpc
```

### Billing meters

Use environment variables, not values on the command line. Do not paste the
response into a public issue without redacting the identifiers.

```sh
curl -sS https://api.mistral.ai/v1/billing/budget \
  -H "Authorization: Bearer $VIBE_TOKEN" \
  -H "x-external-organization-id: $VIBE_ORG" \
  -H "x-external-workspace-id: $VIBE_WORKSPACE" \
  -H 'accept: application/json'
```

For an API-key credential, omit the two tenant headers. The response carries
`vibe_budget` and `api_budget`; a turn on the seat moves the first and leaves
the second flat.

### Proxy

From `proxy/`:

```sh
node main.mjs --version
node main.mjs login
node main.mjs status
node main.mjs serve --port 8790
```

With a client token, set it in the environment and send it as a bearer:

```sh
curl -s http://127.0.0.1:8790/v1/models \
  -H "Authorization: Bearer $MISTRAL_VIBE_PROXY_TOKEN"
```

```sh
curl -s http://127.0.0.1:8790/v1/chat/completions \
  -H 'content-type: application/json' \
  -H "Authorization: Bearer $MISTRAL_VIBE_PROXY_TOKEN" \
  -d '{"model":"mistral-large-4-0","messages":[{"role":"user","content":"reply ok"}]}'
```

Use the same base for `/v1/responses` and `/v1/messages`; the dialect examples
are in [proxy/README.md](proxy/README.md). Read `/v1/proxy/quota` before and
after a turn.

Static key, kept in a file outside the repository:

```sh
node main.mjs serve --api-key-file <path outside the repository>/vibe.key
```

A Studio key with no `vibe_budget` must fail before the port opens, with
`static key rejected` and a pointer to use a Vibe key or OIDC.

Explicit environment file, from the repository root:

```sh
node --env-file=.env proxy/main.mjs serve
```

There is no implicit loading; the command above is the supported form.

### Safe live-test procedures

**Billing control.** Use a dedicated account you own. Read both meters before
the turn, send one short turn, and read both meters again. Stop if the API meter
moves; do not retry the turn, and do not strip fields on a production account to
prove the mechanism. Record the date, the account class, and which meter moved.
Do not record an account or tenant identifier.

**Non-Vibe key rejection.** Use a key from an account with no Vibe plan. Read
the budget endpoint with that key and confirm there is no `vibe_budget`. Run the
key login, expect the exact refusal, and confirm no credential was stored. Do
not use a Vibe key for this test. Delete the key from the vendor console after
the test.

**Terminal echo.** Use a disposable profile and a sentinel string that is not a
real key. Run `MISTRAL_VIBE_METHOD=api_key omp login mistral-vibe`, accept the risk, paste the
sentinel, and observe whether it is echoed. The provider rejects it; no
credential is stored. Do not use a real key, and clear the scrollback
afterwards.

**CAS reproduction.** Do not edit the credential database. If you need a
reproduction, use a disposable profile and a scratch OAuth provider, not the
Vibe credential. Watch for the CAS strings in the OMP log. If a real device-grant
credential is affected, sign in again; do not retry the refresh.

**Proxy live turn.** Keep the proxy on loopback, set a client token, and use a
data directory outside the repository. Sign in with OIDC or a static Vibe key,
read `/v1/proxy/quota`, send one short Chat turn, and read the quota again.
Confirm the seat meter moved and the API meter did not. Stop the server, remove
the test data directory, and clear the token from the shell.

**OIDC refresh host dependency.** Do not point the base at a stopped capture
proxy while a refresh is due. Keep the tenant cache; if a refresh fails, wait
out OMP's five-minute block and run `/mistral-vibe doctor`. If the tenant lookup
fails, the refresh token was not spent; one `/login` is still enough.

## What must not be done

- Do not commit a credential, a token, a tenant or account identifier, a
  capture log, OMP's credential database, a tenant or quota cache,
  `proxy/credentials.json`, a `*.key` file, a proxy data directory, or a `.env`
  file.
- Do not hand-edit OMP's credential database or import/export credentials with
  an external tool. `19.4.8` uses semantic JSON CAS; state integrity and
  single-use rotation loss remain concerns independent of whitespace/key order.
- Do not rename `mistral-vibe` without a migration
  plan. The credential is keyed by the exact provider id.
- Do not remove or rename the billing metadata, the Vibe user agent,
  `x-affinity`, the tenant headers, or a compat flag. Do not add a field the
  Vibe CLI does not send.
- Do not add `store` or `thinking` to the body, and do not replay
  `reasoning_content` in an assistant message.
- Do not let the proxy read ambient `MISTRAL_API_KEY`. A static key is explicit
  only.
- Do not bind the proxy off loopback without a token, expose the capture proxy,
  or use `--allow-anonymous` outside a controlled test.
- Do not point `MISTRAL_VIBE_BASE`, `--upstream`, or an OIDC override at an
  untrusted or plaintext host.
- Do not use `--shape minimal` in a deployment. It can bill the API allowance.
- Do not claim vendor approval, guaranteed seat billing, or ACP support. The
  project is unofficial, unaffiliated, and personal-use only.
- Do not publish, tag, push, flip `private`, or change repository visibility
  without explicit authorisation. None is granted by this handoff.
- Do not push `dev`, open a pull request from it, or release from it. It is a
  local branch; the owner reviews the working tree first.
- Do not present [docs/recheck-omp-19.4.8.md](docs/recheck-omp-19.4.8.md)
  as universally settled or as proof of a pending fix. Append scoped measured
  outcomes, retain negative results, and leave untested races explicitly open.
- Do not add documentation subdirectories or restore the deleted legacy pages;
  the flat set under `docs/` is the canonical one.
- Do not invent a model id, price, context window, output cap, or reasoning
  level. Take each from the seat catalogue, the vendor model card, or the vendor
  price page, and record the read date.
- Do not run a live billing test on an account you do not own, or paste an
  unredacted meter response into a public issue.
- Do not add a runtime dependency, a build step, or a post-install script
  without a security and maintenance review.
