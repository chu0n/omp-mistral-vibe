# Recheck: OMP 19.4.8 changelog triage

**Status: reopened on 2026-12-08, with joined offline fixes, live catalogue/
billing checks, and a built-host catalogue acceptance verified. Dynamic
membership, honest unknown pricing, nullable limits, and credential-scoped
discovery pass on the retained pinned host patch; no published OMP release
carries it, so stock hosts stay fail-closed. Real account/refresh races,
invalid-level rejection, and interactive keyring races remain open.**

The original pass read the upstream changelogs for OMP `19.4.6`, `19.4.7` and
`19.4.8`, grepped the installed binaries, and floated the idea that the static
catalogue could be replaced with runtime discovery. It produced leads, not
results. This page replaces those leads with the observations that were made,
the commands that produced them, and the claims that remain open.

Dated evidence rows live in [evidence.md](evidence.md#omp-1948-recheck).

## Result at a glance

| Item | Result | Basis |
|---|---|---|
| F1 — `model_length` stop mapping | Reproduced | `19.4.8` reports `length`; `19.4.5` reports an error for the same stub |
| F2 — `mistral-large-4` ladder | vendorDocumented, not runtimeReproduced | Vendor statement names `low`, `medium`, `high`; rejection status is untested |
| F3 — `fetchDynamicModels` | Closed for membership and the built-host per-row contract; stock host fail-closed | Live roster authoritative, empty-versus-failure distinct, retirement and credential scope proven on a built patched host; unchanged Scoop `19.4.8` withholds unpriced ids |
| F4 — invalid `models.yml` entry | Recorded runtime control | The bad model is skipped; the provider's valid model, URL, key and headers survive |
| F5 — status usage after a switch | Reopened; model-switch negative retained | A model-only test did not clear `setStatus`; in-flight account switching is unresolved |
| F6 — failed refresh vs a rotated credential | Reopened; source claim corrected | Broker fix differs from local semantic JSON CAS; generic lost-rotation risk remains |
| F7 — keyring hold on `agent.db` | Reopened; source ordering verified | Ordering and Windows negative results do not reproduce an interactive keyring race |
| F8 — checked, not ours | Skipped | Recorded as unrelated in the first pass |
| F9 — built-in Mistral Vibe sign-in | Reproduced | `/login` lists two rows with different ids and no shared credential key |

## Method

The original host probes used scratch extensions and local HTTP stubs on
loopback, with synthetic model rows and SSE frames. Their recorded negative
results remain useful controls, not proof of the fixes now being edited.
The 2026-12-08 correction reads cached OMP tag `19.4.8` (`72d16a4…`) and Vibe
tag `3.2.1` (`0634fdb…`) source. The coordinator also ran installed-host and
plugin controls described in the evidence ledger; this documentation pass
made no account, credential, network, or inference request.

The commands were of two shapes:

```sh
# discovery, no credential needed
omp --profile <scratch> models --no-extensions -e <scratch-extension> <provider>

# one stub turn, no credential and no seat
omp --profile <scratch> --no-extensions -e <scratch-extension> \
  -p 'hi' --model <provider>/<model> --mode json --no-session
```

`--profile` kept the probes out of both the default and `omp-dev` profiles.
`--no-extensions` plus `-e` loaded only the scratch extension.

## F1 — `finish_reason: "model_length"` maps to a length stop

**Hypothesis.** On `19.4.8`, the `openai-completions` adapter turns Mistral's
`model_length` into a length stop rather than a provider error.

**Test.** A local SSE stub answered one text delta and closed with
`finish_reason: "model_length"`. `omp -p --mode json` was run against the stub
on `19.4.8`, then on `19.4.5` as a negative control.

**Result.** `19.4.8` reported `"stopReason": "length"` and a truncation notice.
The same stub on `19.4.5` reported `"stopReason": "error"` with
`Provider finish_reason: model_length`. The lead is reproduced.

## F2 — `mistral-large-4` accepts `low`, `medium`, `high`

**Hypothesis.** The ladder is `low`/`medium`/`high`, and `none`, `minimal`,
`xhigh`, and `max` are rejected rather than aliased.

**Test.** Read the vendor reasoning page on 2026-12-08. It names the three
accepted levels, recommends `high`, and states that `none`, `minimal`, `xhigh`,
and `max` are not aliases for this id. The provider's `CATALOG` already declares
the same three levels, and `thinkingFor()` clamps every other level.

**Result.** `vendorDocumented`, not `runtimeReproduced`. No live request
was sent. Acceptance/rejection and the exact `400` status remain untested;
reading a vendor statement does not reproduce backend behavior.

## F3 — `fetchDynamicModels` fires for an extension provider

**Hypothesis.** The host calls the hook, so the static catalogue could be
replaced or refreshed at runtime.

**Test.** A scratch provider registered a static row and a
`fetchDynamicModels` hook that wrote a marker, fetched `GET /models` from the
stub, and mapped the rows. It was loaded with `-e` and listed with
`omp models`. A second registration used `oauth` and no credential. A third
used a fresh provider id and a dead port.

**Result.** The hook fires on both `19.4.4` and `19.4.8`. It received the
20-character sentinel key, and received `undefined` when the OAuth registration
had no credential. The mapped rows appeared beside the static row. A successful
roster was reused on the next run inside the cache window: the hook did not run
and the earlier rows still appeared. With a dead port and a fresh provider id,
the hook logged `ECONNREFUSED`, the command still succeeded, and the static row
remained. The lead is reproduced.

**Correction and resolution.** OMP's dynamic callback returns
`ProviderModelConfig`, which carries `cost`, `thinking`, and `maxTokens`.
The coordinator's installed `19.4.8` host control preserved rich dynamic prices
and thinking. It also retained a retired static row after both nonempty and
empty successful live responses. Static-plus-dynamic is a union, not a
failure-only fallback, and that remains a **stock-host** result.

The extension no longer supplies static rows: it registers `models: []` with
`fetchDynamicModels`, so a successful live roster is the whole membership and
the union cannot retain a retired id. The reviewed table in
`extensions/lib/catalog.ts` supplies names, prices, output policy, and the
labelled cold-start fallback.

That leaves one precise dependency instead of an open adoption question:

- A reviewable success is not an error. A successful empty roster is empty; a
  failure reads the identity-scoped last-good roster, then the reviewed rows.
- `401`/`403` empties the roster rather than preserving stale models.
- An unreviewed live id needs per-row `pricingStatus` and a nullable output cap.
  Stock `19.4.8` drops both, so the extension withholds such an id and counts it
  in `/mistral-vibe status`; it never registers zero rates.
- The discovery attempt needs a cancellable `{apiKey, baseUrl, signal}` context
  and a cache namespace scoped to provider, endpoint, credential, and workspace.

The host patch over pinned `19.4.8` (`72d16a4…`) adds those fields, a
`dynamicModelsCacheScope` option, an explicit immutable
`pi.capabilities.modelCatalog` advertisement, and fail-closed handling when an
opted-in scope is absent. It is retained as
[`host-patches/omp-19.4.8-dynamic-catalogue.patch`](../host-patches/omp-19.4.8-dynamic-catalogue.patch);
no published release or installed binary carries it.

**Built-host acceptance.** A build of that patch (318 MiB `dist/omp.exe`,
`--version` `omp/19.4.8`) passed the coordinator's controls on an isolated
profile and loopback catalogue: a seven-id live roster with free/fixed/unknown
per-row status and null context/output on the novel id; a malformed payload fell
back to the last-good roster; a successful empty roster was authoritative and a
later failure kept it empty; a smaller roster retired omitted ids and kept live
context; with the upstream stopped, the same key reused its scoped roster while
a second key saw only the reviewed fallback. The identical catalogue on stock
Scoop `19.4.8` withheld the novel id, so fail-closed behavior is intact. **F3 is
closed for the membership, fallback, and per-row contract on that built host;
unchanged stock `19.4.8` remains fail-closed.** See
[omp.md](omp.md#authoritative-catalogue-contract),
[the joined evidence](evidence.md#dynamic-catalogue-joined-acceptance-2026-12-08),
and [models.md](models.md).

## F4 — an invalid `models.yml` entry is skipped alone

**Hypothesis.** One malformed model entry no longer discards the valid settings
around it.

**Test.** A disposable profile's `models.yml` declared one valid model and one
model with `contextWindow: 0`, under a provider with a stub `baseUrl`, a
sentinel key, and a marker header. `omp models` was run, then one stub turn on
the valid model.

**Result.** `omp models` printed a warning naming the skipped entry and listed
the valid model. The stub turn arrived with the provider header and the key, so
the provider's URL, key and headers survived. The lead is reproduced. This
provider writes no `models.yml`, so there is no user-facing claim to change.

## F5 — the status row after a model switch

**Hypothesis.** The host bug that blanked the usage display after a model or
account switch could blank this provider's row.

**Test.** An RPC session loaded the extension and a two-model scratch provider.
`set_model` was sent twice, with `/mistral-vibe status` between them. Every
`setStatus` event for `mistral-vibe` carried text; none cleared the row.

**Result.** The model-switch-only negative is retained: no observed event
cleared this provider's row. It uses `setStatus`, not the fixed built-in usage
segment. That distinction does not prove safety when an old account's fetch
finishes after an account switch. **F5 is reopened for the in-flight account
switch case.** No second-account or local race result settles it here.

## F6 — a failed refresh and a credential another session rotated

**Hypothesis.** The `19.4.8` broker fix changes the compare-and-set risk
recorded in [HANDOFF.md](../HANDOFF.md).

**Test.** `omp auth-broker status` was read. The installed binary and the tag
source were searched for the broker route and the local CAS path.

**Result.** The broker race was not reproduced; the earlier check recorded
no broker configured. The remote disable-if-matches fix protects against
disabling a credential another session already rotated.

The local `19.4.8` CAS is not byte-exact. In
`packages/ai/src/auth/sqlite-credential-store.ts:207–221`,
`credentialDataMatches` first checks serialized equality, then compares parsed
JSON with `Bun.deepEquals`, ignoring whitespace and key order. The historical
serialization-format defect is not evidence of that defect on this tag.
**F6 is reopened with this correction.** Semantic CAS still cannot recover a
single-use rotation whose response is lost, or guarantee every concurrent
refresh/persistence path; those are separate generic risks, not the broker fix.

## F7 — a keyring prompt holding the database lock

**Hypothesis.** A pending OS keyring prompt during `unlock()` or `rekey()` holds
`agent.db`'s write lock and makes other starts fail with `database is locked`.

**Test.** The `19.4.8` source was read around `rekey()` and the credential
vault. Session starts were run repeatedly in disposable profiles while the
credential store was opened.

**Result.** Source verification confirms that the vault key write precedes
the write transaction. The earlier Windows runs recorded no stalled start,
and the Windows vault has no interactive Secret Service prompt.
**F7 is reopened:** transaction ordering and a platform with no prompt do not
reproduce or settle the interactive-keyring race. No such race was exercised.

## F8 — checked and not ours

- `19.4.7`, #21930: `transport: pi-native` providers losing gateway-listed
  models after a restart. This provider registers `openai-completions`.
- `19.4.7`, #21963: `--model` with an extension-registered id containing a
  colon. This provider's ids have no colon.
- `19.4.6`–`19.4.8` contain no `### Removed` section and no "breaking" marker.
  That is a reading of the release bodies, not an API diff.

Not reopened.

## F9 — OMP's own Mistral Vibe sign-in

**Hypothesis.** The built-in flow and this provider's row could share a
credential key, or picking one could satisfy the other.

**Test.** RPC `get_login_providers` was called in a profile without the
extension and again with it. The built-in auth definition and the provider
registration were read.

**Result.** Reproduced as coexistence without a collision. Without the
extension the list holds one row, `mistral` / **Mistral**. With it, the list
holds `mistral` and `mistral-vibe` / **Mistral Vibe**. The built-in flow is the
same console sign-in and stores its minted key under `mistral`; this provider
stores under `mistral-vibe`. The ids differ, so neither login satisfies the
other. Picking the host row first would leave this provider unauthenticated, and
the reverse is also true. No code change; the provider id stays `mistral-vibe`.

## What remains open

| Question | Why it is open | What would settle it |
|---|---|---|
| Does the live API answer `400` for Large 4 `minimal` or `xhigh`? | The vendor page says the values are not accepted; no status code was recorded | one live call per value, with owner approval |
| Does an account switch during a usage refresh clear this provider's row? | Only one account was available; the row uses `setStatus`, not the fixed usage segment | a second credential in a disposable profile |
| Does the broker fix hold on a real two-session rotation race? | No broker is configured here | a disposable broker and a synthetic OAuth provider |
| Should and how should `fetchDynamicModels` be adopted? | Resolved for this provider: `models: []` plus discovery, with the reviewed table as enrichment/fallback; a built patched host passed discovery, retirement, empty-vs-failure, unknown-price, null-limit, and A→B/restart cache controls. Stock Scoop `19.4.8` still withholds unreviewed ids | re-run on a newer host build; no further adoption decision is open for this checkout |
| Does an interactive keyring prompt still stall a start? | Source ordering and Windows negatives are not a race reproduction | controlled interactive-keyring race, without real credentials |

## Additional audited constraints

Native `usage: UsageProvider` exists on `19.4.8`; the coordinator's synthetic
adapter worked in the installed host. That does not verify the plugin adapter.
The custom monthly footer remains necessary because the native monthly
quota whitelist omits `mistral-vibe`. API-guard percentages are informational,
and PAYG consumption past 100% is not automatically blocked-seat health.

The coordinator's pre-fix plugin control reproduced shared-cache, tenant,
request-effort, and off-display polling defects. Two adjacent quota refreshes
also made two budget and two subscription requests against a local stub.
This measures request duplication, not billed quota-read cost. None of these
controls proves a fix under concurrent development.

The native worker now reports provider-scoped stream/usage integration and a
thin custom footer without the independent poller; 74 scoped synthetic tests
passed. Auth's final report records 21 scoped regressions passed. These are
worker-reported results, not coordinator-installed-host or joined verification.
Per-row unknown pricing, null limits, and scoped discovery are now addressed by
the pinned host patch rather than left as an open design; its built acceptance
is still owed. Monthly rendering,
informational/PAYG limits, and immediate idle logout remain host constraints.

Vibe's footer denominator is its compaction threshold, not its hard context
window. A coordinator-filtered local metadata read found two cached catalogues
agreeing: Large 4, GLM 5.3, paid GLM Flash, and DeepSeek each declare 1,048,576
context and an explicit 400,000 threshold. Medium and free GLM Flash declare
262,144 context and null thresholds; the generic bounded
`min(256000, window - 60000)` gives 202,144. Generic default is not 400,000.
Plugin context values follow that cached metadata, not built-in fallback
inference; the cache may be stale and is not live enforcement evidence.
OMP exact `"f400000"` rules for the four large rows and `"f202144"` rules
for the two small rows match this cached policy. Persisted `"f256k"` is invalid,
though interactive input normalizes suffixes; bare numbers are scaled bases,
not exact triggers. See [models.md](models.md).


## Joined fix acceptance

The coordinator ran `bun test` (238 passing tests), `npm run test:proxy`
(142 passing tests), installed OMP `19.4.8` ordinary and direct utility-call
probes, synthetic-meter TUI display toggles, and packed-wordmark validation.
Host probes used `--profile omp-dev` with isolated temporary HOME directories,
synthetic runtime keys, and loopback only. The linked real test profile's
`plugin doctor` reported 3 ok, the expected absent-manifest warning, and no
errors. Exact methods are recorded in
[the joined evidence](evidence.md#joined-offline-acceptance-2026-12-08).

F3's membership and fallback contract is implemented: `models: []` plus
`fetchDynamicModels`, successful-empty distinct from failure, malformed versus
ineligible roster entries, and the identity-scoped last-good roster ahead of the
reviewed fallback. The coordinator reran the final suites
(`bun test` 288, Node proxy 162) and drove a built patched host through live
membership, retirement, empty-versus-failure, per-row free/fixed/unknown pricing,
null limits, and A→B/restart cache isolation; the identical catalogue on stock
Scoop `19.4.8` withheld the novel id. The stock host's remaining limits are
precise — per-row `pricingStatus`, explicit null caps, and a scoped discovery
cache — and the patch is retained at
[`host-patches/omp-19.4.8-dynamic-catalogue.patch`](../host-patches/omp-19.4.8-dynamic-catalogue.patch),
not installed or published. F3 is closed for the built-host contract;
unchanged Scoop `19.4.8` stays fail-closed.
F5's synthetic stale-result guards and display controls
are covered; real
in-flight account switching remains open. F6's semantic-CAS correction and
single-attempt rotating POST do not reproduce a multi-process rotation race.
F7 still needs an interactive keyring/platform control. F8 remains skipped.
No live owner gate was silently replaced by a stub result.

Later owner-approved live checks on all six catalogue ids returned `live-ok`.
For each observed window, the USD 150 seat meter increased and the exhausted
USD 15 API meter stayed unchanged. This renews the shaped-request billing
measurement on the checkout that ran it; it does not test dynamic membership,
F2's invalid-level rejection, or the host patch.
See [the live evidence](evidence.md#paid-catalogue-and-billing-recheck-2026-12-08).

The subsequent [sequential-review follow-up](evidence.md#sequential-vibe-review-follow-up-2026-12-08)
records seven code corrections, documentation/rotation-risk corrections, and
installed-host negative controls for the base-header and credential-id claims.
These controls do not close the distinct F3/F5/F6/F7 gates above.


## Profiles

Two profiles are used for the normal workflow; the recheck used disposable
profiles of its own and removed them.

| Profile | Command | Plugin source | Data |
|---|---|---|---|
| default | `omp` | npm `omp-mistral-vibe@0.1.2` | `~/.omp` |
| test | `omp --profile omp-dev` | symlink to this checkout | `~/.omp/profiles/omp-dev` |

The default profile is what a user gets from npm. The test profile loads the
checkout, so uncommitted edits to `extensions/` take effect on the next session.
Both report the same version number (`0.1.2`); tell them apart by profile, not
by `--version`.

A recheck probe should use a third, disposable profile:

```sh
omp --profile <scratch> models --no-extensions -e <scratch-extension> <provider>
omp --profile <scratch> plugin doctor
```

The plugin is not installed in that profile, so the recheck loads the extension
with `-e` and leaves both real profiles untouched. A probe that needs the
plugin's login entry uses `-e <checkout>/extensions/index.ts` as well.

## Traps

- Do not present a grep as a test. The string table below records what can be
  read from a binary; the observations above record what the host did.
- Release notes are generated per package. A missing bullet is not proof that
  nothing changed; only the binary and a test are.
- `vibe` is a false positive in three of these releases: OMP has its own vibe
  mode and vibe workers.
- Each `grep -a` over the 322 MB binary takes seconds to a minute; run one
  pattern per version.
- The `omp-dev` symlink points at a Windows path through Git Bash; keep
  `plugin link`/`unlink` in Git Bash so the link target stays `I:/...`.
- A dynamic roster is cached. On stock `19.4.8` the cache is keyed by provider
  alone, so a second run with a dead endpoint can still list the earlier rows and
  skip the hook; use a fresh provider id to test a failure. The patched host keys
  it by provider, base URL, and scope, and fails closed when the scope is absent.

## String counts

These remain build facts, not behavior:

| Check | Result |
|---|---|
| `grep -a -c 'model_length' <ver>/omp.exe` | `19.4.5`: 0, `19.4.7`: 2, `19.4.8`: 2 |
| `grep -a -c 'fetchDynamicModels' <ver>/omp.exe` | 48 in `19.4.1`, `19.4.4`, `19.4.5`, `19.4.7`, `19.4.8` |
| `grep -a -c 'vibe_budget' 19.4.8/omp.exe` | 0 |
| `grep -a -c 'disable-if-matches' 19.4.8/omp.exe` | 4 |
