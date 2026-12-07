# Recheck: OMP 19.4.8 changelog triage

**Status: settled on 2026-12-08. Eight leads were settled against `19.4.8`;
F8 was already classified as not ours and was not reopened. No seat turn was
made, no credential was used, and no allowance was spent.**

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
| F2 — `mistral-large-4` ladder | Reproduced as documented | Vendor page names `low`, `medium`, `high`; the other values are not aliases |
| F3 — `fetchDynamicModels` | Reproduced | The hook fires for an extension provider, receives the key, and keeps the static rows as fallback |
| F4 — invalid `models.yml` entry | Reproduced | The bad model is skipped; the provider's valid model, URL, key and headers survive |
| F5 — status usage after a switch | Not reproduced for this provider | The row is a `setStatus` render and survived model switches; it does not use the host usage segment |
| F6 — failed refresh vs a rotated credential | Not reproduced, not active | The fix is in the auth-broker path; no broker is configured and the local CAS is unchanged |
| F7 — keyring hold on `agent.db` | Not reproduced | The vault write now precedes the transaction; the Windows vault does not prompt |
| F8 — checked, not ours | Skipped | Recorded as unrelated in the first pass |
| F9 — built-in Mistral Vibe sign-in | Reproduced | `/login` lists two rows with different ids and no shared credential key |

## Method

Every host probe used a scratch extension outside this repository and, where a
request was needed, a local HTTP stub on loopback. The scratch extension
registered an `openai-completions` provider with a sentinel `apiKey`, a static
row, and an optional `fetchDynamicModels` hook. The stub served synthetic
`GET /models` rows and SSE chat frames. No probe reached Mistral.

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

**Result.** Reproduced as a documented vendor statement. No live request was
sent, so the exact `400` status remains unrecorded; it is an open detail with no
code consequence. No code change was needed.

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

**Decision: not adopted.** This provider still registers a static table and no
hook. A dynamic row carries no `cost` or reasoning ladder, so a naive swap would
render paid models as free or strip their effort choices. Adoption would need a
merge with the static prices, a mapping test, and a decision that a model list
should depend on the endpoint at runtime. None of that is required by the
current release. The old sentence "discovery hooks do not run for an extension
provider" was wrong for `fetchDynamicModels` and has been removed from the
guides.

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

**Result.** Not reproduced for this provider. The row is painted through the
host's `setStatus` API from the cached meter, not through the built-in usage
segment that the upstream fix changed. A model switch therefore has no path to
clear it. An account switch was not tested: that needs a second credential and
an owner decision. The fix is relevant to the host's own usage row, not to this
one.

## F6 — a failed refresh and a credential another session rotated

**Hypothesis.** The `19.4.8` broker fix changes the compare-and-set risk
recorded in [HANDOFF.md](../HANDOFF.md).

**Test.** `omp auth-broker status` was read. The installed binary and the tag
source were searched for the broker route and the local CAS path.

**Result.** Not reproduced and not active. The fix is in the remote auth-broker
store: a disable is now a compare-and-set that answers `409` when a peer has
already rotated the row. This machine has no broker configured
(`omp auth-broker status` reports none), and normal sessions use the local
SQLite store. That store still compares serialized bytes under the write lock,
so the recorded risk for a device-grant credential is unchanged. A broker race
was not reproduced; it would need a disposable broker and a synthetic OAuth
provider.

## F7 — a keyring prompt holding the database lock

**Hypothesis.** A pending OS keyring prompt during `unlock()` or `rekey()` holds
`agent.db`'s write lock and makes other starts fail with `database is locked`.

**Test.** The `19.4.8` source was read around `rekey()` and the credential
vault. Session starts were run repeatedly in disposable profiles while the
credential store was opened.

**Result.** Not reproduced. The vault key is written before the write
transaction opens, so a pending vault call no longer pins the database lock. On
Windows the vault is Credential Manager, which does not present an interactive
keyring prompt, so the original stall has no trigger here. No start stalled in
any run. A Linux Secret Service prompt was not available to test.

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
| Should `fetchDynamicModels` be adopted? | It fires, but a dynamic row has no price or ladder | an owner decision plus a mapping and merge test |
| Does a Linux Secret Service prompt still stall a start? | The Windows vault does not prompt | a Linux host with a secret-service keyring |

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
- A dynamic roster is cached. A second run with a dead endpoint can still list
  the earlier rows and skip the hook; use a fresh provider id to test a failure.

## String counts

These remain build facts, not behavior:

| Check | Result |
|---|---|
| `grep -a -c 'model_length' <ver>/omp.exe` | `19.4.5`: 0, `19.4.7`: 2, `19.4.8`: 2 |
| `grep -a -c 'fetchDynamicModels' <ver>/omp.exe` | 48 in `19.4.1`, `19.4.4`, `19.4.5`, `19.4.7`, `19.4.8` |
| `grep -a -c 'vibe_budget' 19.4.8/omp.exe` | 0 |
| `grep -a -c 'disable-if-matches' 19.4.8/omp.exe` | 4 |
