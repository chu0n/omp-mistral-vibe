# Recheck: OMP 19.4.8 changelog triage

**Status: historical recheck on stock `19.4.8`. Dynamic membership and fallback
work without a host patch; free-versus-unknown labeling, an unknown output cap,
and the roughly two-hour provider-keyed host cache remain documented display
limits. The later `19.4.9` hardening round closed the in-flight usage-read race
and prefers host `orgId`/`projectId` on refresh; the generic lost-refresh-response
and interactive-keyring limits remain. See
[the 19.4.9 evidence](evidence.md#native-hardening-round-2026-12-08).**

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
| F2 — `mistral-large-4` ladder | Reproduced through the plugin | Live turns accept `low`/`medium`/`high`; `off`, `minimal`, `xhigh`, and `max` are clamped client-side, so no invalid wire value is sent |
| F3 — `fetchDynamicModels` | Closed for stock membership and fallback; display limits stated | Live roster authoritative, empty-versus-failure distinct, retirement and identity scoping rerun on stock `19.4.8`; zero rates render unknown; no policy `max_tokens` is sent |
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

**Result.** Reproduced through the plugin on 2026-12-08. Seven
capture-proxy turns on `omp-dev` with `mistral-large-4-0` returned clean stops:
`low`, `medium`, and `high` went out unchanged; `off` and `minimal` mapped to
`low`; `xhigh` and `max` mapped to `high`. The plugin therefore never sends a
level outside the reviewed ladder, so raw rejection of `none`/`minimal`/`xhigh`
/`max` remains a vendor statement rather than an observed `400`. No turn carried
`max_tokens`.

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

That leaves no host dependency:

- Membership is exactly the successful roster; the reviewed table is enrichment.
- A successful empty roster is empty; a failure reads the extension's
  identity-scoped last-good roster, then the reviewed rows.
- `401`/`403` empties the roster rather than preserving stale models.
- An unreviewed live id is included with zero rates, its vendor context and
  ladder, and a 16 384 local budget; no wire cap is sent. Stock `19.4.8` renders a
  zero-rate extension card as unknown pricing, so the id is not presented as
  free, and the reviewed free tier renders the same way.
- The extension captures profile, endpoint, credential, and tenant before its
  first await and keys its own cache by that identity. The stock host's model
  cache remains provider-keyed for roughly two hours; `session_start` forces an
  online refresh.

The residual limits are display and host-cache limits, not membership limits.
Unknown versus free cannot be labeled per row, an unknown cap cannot be carried,
and a plain `omp models` can show the previous credential's roster until a
refresh. See [omp.md](omp.md#catalogue-limits-on-stock-omp) and
[models.md](models.md).

**F3 is closed for stock membership and fallback on plugin-only behavior, with
those display and cache limits stated.** No host patch is required, shipped, or
part of this scope. F3 does not claim per-row free/unknown labeling or an
unknown output cap, which stock OMP cannot provide.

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
finishes after an account switch. **F5 was settled for the plugin on `19.4.9`:** a read that lands after the
selected row changes is revalidated and dropped instead of painting the old
meter. A host account-switch event still does not exist. See
[the hardening evidence](evidence.md#native-hardening-round-2026-12-08).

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
**F6 remains a generic host limit:** semantic CAS cannot recover a single-use
rotation whose response is lost. The plugin now prefers host-normalized
`orgId`/`projectId` over its shadow tenant, so a host workspace change is not
reverted on refresh. See
[the hardening evidence](evidence.md#native-hardening-round-2026-12-08).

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
| Should and how should `fetchDynamicModels` be adopted? | Resolved for this provider on stock hosts: `models: []` plus discovery, with the reviewed table as enrichment/fallback. Display limits label zero rates as unknown, and no cap is sent without a published one | no further adoption decision is open; a newer host that adds per-row pricing/caps would be a separate capability, not this plugin's dependency |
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
Free-versus-unknown labeling and unknown caps are stock display limits, not open
design questions; no host patch is part of this scope. Monthly rendering,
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
reviewed fallback. The coordinator's rerun recorded `bun test` 290
and Node proxy 162 passing; the stock-host and live results follow in
[evidence.md](evidence.md#stock-host-catalogue-acceptance-2026-12-08).
On stock `19.4.8` the remaining limits are display-only — free versus unknown
cannot be labeled per row, an unknown cap cannot be carried, and the host model
cache is provider-keyed for roughly two hours. F3 is closed for stock membership
and fallback with those limits stated; no host patch is part of the scope.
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
the raw rejection of a foreign reasoning level (the plugin clamps before sending),
or the stock-host acceptance, which was rerun separately.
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
  alone and lives for roughly two hours, so a second run with a dead endpoint can
  still list the earlier rows and skip the hook; use a fresh provider id to test
  a failure, and force an online refresh for an account switch.

## String counts

These remain build facts, not behavior:

| Check | Result |
|---|---|
| `grep -a -c 'model_length' <ver>/omp.exe` | `19.4.5`: 0, `19.4.7`: 2, `19.4.8`: 2 |
| `grep -a -c 'fetchDynamicModels' <ver>/omp.exe` | 48 in `19.4.1`, `19.4.4`, `19.4.5`, `19.4.7`, `19.4.8` |
| `grep -a -c 'vibe_budget' 19.4.8/omp.exe` | 0 |
| `grep -a -c 'disable-if-matches' 19.4.8/omp.exe` | 4 |
