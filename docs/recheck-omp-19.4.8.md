# Recheck: OMP 19.4.8 changelog triage

**Status: unfinished, unverified. Nothing on this page is a conclusion.**

A previous pass read the upstream changelogs for OMP `19.4.6`, `19.4.7` and
`19.4.8`, grepped the installed binaries, and proposed that the static
catalogue could be replaced with runtime discovery. That pass produced leads,
not results: no test was written, no live call was made, and no acceptance
criterion was met. Treat every claim below as a thing to disprove.

The only statements here with local evidence are the binary string counts in
[What was actually measured](#what-was-actually-measured). Everything else is a
report about someone else's report.

## Why this exists

- [HANDOFF.md](../HANDOFF.md) records `Tested OMP: 19.4.4`. This machine now
  runs `19.4.8`, and `19.4.7` is the first release in that gap whose notes name
  Mistral at all.
- The previous triage answered "what could this unlock" without checking
  whether it works. The owner rejected that framing: the answer must be
  re-derived from a test, in a separate profile, and recorded.

## Environment it was written in

| Item | Value |
|---|---|
| Repository | `I:\Data\Projects\Github\omp-mistral-vibe` |
| Branch | `dev`, local only, never pushed |
| OMP installed | `omp/19.4.8` via scoop (`oh-my-pi`) |
| Binary | `C:\Users\chu0n\scoop\apps\oh-my-pi\19.4.8\omp.exe`, ~322 MB Bun single-file |
| Older binaries kept | `19.4.1`, `19.4.3`, `19.4.4`, `19.4.5`, `19.4.7` under `scoop\apps\oh-my-pi\` — use them for string diffs |
| Default profile | `~/.omp`, npm plugin `omp-mistral-vibe@0.1.2` |
| Test profile | `omp --profile omp-dev`, symlinked to the checkout (see [Profiles](#profiles)) |

The binary is a Bun single-file build: module paths, doc strings and some type
names are readable with `grep -a`. Presence proves a code path exists in that
build. It does not prove the path runs, or that it runs for our provider.

## How to reproduce the reading pass

```sh
# release notes, per tag
curl -sS "https://api.github.com/repos/can1357/oh-my-pi/releases?per_page=15" -o rel.json
python - <<'PY'
import json
for r in json.load(open('rel.json')):
    open(f"{r['tag_name']}.md", 'w', encoding='utf-8').write(r.get('body') or '')
PY
grep -in 'mistral\|vibe' v19.4.*.md

# one pull request, to see the files it touched
curl -sS "https://api.github.com/repos/can1357/oh-my-pi/pulls/18486"
curl -sS "https://api.github.com/repos/can1357/oh-my-pi/pulls/18486/files"

# extension API reference (current main, not pinned to a tag)
curl -sSL "https://raw.githubusercontent.com/can1357/oh-my-pi/main/docs/extensions.md"

# binary strings, one version at a time
grep -a -c 'model_length' <version>/omp.exe
grep -a -c 'fetchDynamicModels' <version>/omp.exe
```

False-positive warning: `vibe` appears across `19.4.0`–`19.4.2` because OMP has
its own *vibe mode* and *vibe workers*. Those hits are unrelated to Mistral
Vibe. Only `19.4.7` names Mistral.

## Findings

Each item states its source, what was and was not checked, and the test that
would settle it. None of these are done.

### F1 — `finish_reason: "model_length"` now maps to a length stop (19.4.7)

- Source: [PR #18486](https://github.com/can1357/oh-my-pi/pull/18486), one line
  in `packages/ai/src/providers/openai-completions.ts`, plus a unit test.
- Local evidence: the string `model_length` is absent from the `19.4.5` binary
  and present in `19.4.7` and `19.4.8`.
- Why it matters: our provider registers `api: "openai-completions"`, so this
  adapter is what our turns use. Before the fix, a context-limit stop surfaced
  as a provider error.
- Not checked: that a real turn now ends as a length stop instead of an error.
  No turn was made.
- Test: point the extension at a local OpenAI-compatible stub that returns
  `finish_reason: "model_length"` and read what the host reports, then, if a
  live turn is acceptable, one turn that hits the cap.
- Record in [evidence.md](evidence.md) either way.

### F2 — `mistral-large-4` reasoning ladder (19.4.7)

- Source: same PR, `packages/catalog/src/compat/rules/providers/mistral.kdl`
  (+6 lines) and `packages/catalog/src/models.json` (1 line). The body claims
  `low`, `medium`, `high` are the accepted efforts and `minimal`/`xhigh` are
  rejected with HTTP 400.
- Our state: `extensions/lib/provider.ts` already declares
  `["low", "medium", "high"]` for `mistral-large-4-0`. The clamp therefore
  already avoids the rejected values.
- Not checked: the 400 claim against the live API. Nobody sent `minimal`.
- Consequence if it holds: the ladder can be documented as vendor-declared
  instead of inferred. Nothing in the code changes.
- Out of scope: the PR also fixes alias pricing and specs for OMP's built-in
  `mistral` provider. That is not our provider and not our code.

### F3 — `fetchDynamicModels` may replace the static catalogue (LEAD, untested)

This is the only item that could delete a known open issue, and it is the least
verified thing on this page.

- Source: `docs/extensions.md` on `main`, section on provider overrides:
  - `fetchDynamicModels` — "Extension-registered providers (`registerProvider`)
    can supply `fetchDynamicModels` for runtime model discovery; these fetches
    are hard-bounded to a 15-second timeout (`RUNTIME_DYNAMIC_MODEL_FETCH_TIMEOUT_MS`
    in `model-provider-discovery.ts`). A successful roster is cached for two
    hours before the next fetch; a failed or partial one is retried after five
    minutes."
  - `discoverModels({ accounts, baseUrl, fetch })` — documented under *Taking
    over a built-in provider*: it "fetches the provider's model list in place of
    its built-in discovery request". It is not the custom-provider hook.
- Local evidence: both strings exist in every build checked (`19.4.1`, `19.4.4`,
  `19.4.5`, `19.4.7`, `19.4.8`): `fetchDynamicModels` 48 hits, `discoverModels`
  10, `discoveryProbeTimeoutMs` 2, `discoveryDefaultMaxTokens` 2,
  `discoverProxyModels` 2. `19.4.6` is not installed, so it was not checked. The
  capability is not new; it predates the builds this repository was tested on.
- Our state: `grep -rn "fetchDynamicModels\|discoverModels" extensions/` returns
  nothing. We register `name`, `api`, `baseUrl`, `headers`, `models`, `oauth`
  and nothing else.
- So the handoff sentence "Discovery hooks did not run for an extension provider
  in the tested OMP builds" is, at best, scoped to `discoverModels`. It was
  never tested with `fetchDynamicModels`. Do not repeat the old sentence as
  fact.
- Test, in the `omp-dev` profile:
  1. Add `fetchDynamicModels` that calls `GET {baseUrl}/models` with the
     credential the hook receives, maps rows to the same shape `models` uses,
     and returns `null` on any error.
  2. Start a session, run `omp models mistral-vibe`, and count rows. Success is
     a roster that reflects the endpoint rather than the four-row table.
  3. Prove the call ran: log a line, or make the endpoint return a marker model.
  4. Prove the failure path: point the base URL at a dead port, confirm the
     session still starts and the static rows remain.
  5. Wait out, or simulate, the 15-second bound and the two-hour cache before
     writing anything down about caching.
- Acceptance for adoption: rows come from the endpoint; the static table stays
  as the failure fallback; the parity test either survives as the fallback check
  or is replaced by a recorded test of the mapping.
- Acceptance for rejection: the hook does not fire for an extension provider, or
  fires without a credential, or the roster shape cannot be produced. Record the
  observed call (or its absence) with the host build.

### F4 — invalid `models.yml` entry no longer discards valid settings (19.4.8)

- Source: 19.4.8 notes, `pi-coding-agent`, #21837.
- Relevance: users who hand-edit `models.yml` keep their provider URL, key and
  headers when one entry is malformed.
- Not checked locally. Low value for our provider, which writes no `models.yml`.
  Do not document it as our behavior.

### F5 — status line usage display after a model or account switch (19.4.8)

- Source: 19.4.8 notes, `pi-coding-agent`: "Fixed the status line's usage
  display staying blank after switching models or accounts during a usage
  refresh."
- Relevance: unknown. Our seat row is our own render, not the built-in usage
  segment. Nobody has checked whether the blank symptom was ever visible to our
  users.
- Test: render the row, switch model and account mid-refresh, compare before and
  after the upgrade.

### F6 — a failed OAuth refresh no longer disables a rotated account (19.4.8)

- Source: 19.4.8 notes, #21428: "With an updated auth broker, a failed OAuth
  refresh no longer disables an account whose credentials another session has
  already rotated. Older brokers still exhibit the previous behavior."
- Why it matters: this is the neighborhood of the "OMP credential CAS save
  issue" in [HANDOFF.md](../HANDOFF.md), where a lost rotation burns a
  single-use refresh token.
- Not checked: whether "updated auth broker" means an `omp auth-broker` upgrade
  this machine has not taken, and whether it changes the byte-exact CAS defect
  from OMP issue #20601 at all. Treat those as two separate questions.
- Test: disposable profile, device-grant credential, force a refresh, then read
  the log for the CAS strings and the broker version. Do not hand-edit the
  credential database.

### F7 — keyring hold on `agent.db` during unlock (19.4.6)

- Source: 19.4.6 notes, #21953: a pending OS keyring prompt held the database
  write lock, and other starts failed with `database is locked`.
- Relevance: Windows + keyring. Not reproduced here. Record only if a session
  start stalls behind a prompt.

### F8 — checked and not ours (do not re-investigate)

- 19.4.7, #21930: `transport: pi-native` providers losing gateway-listed models
  after a restart. We register `openai-completions`.
- 19.4.7, #21963: `--model` with an extension-registered id containing a colon
  that is not a thinking level. Our ids have no colon.
- 19.4.6–19.4.8 contain no `### Removed` section and no "breaking" marker.
  Confidence is "the release bodies say so", not "we diffed the API".

### F9 — OMP ships its own Mistral Vibe sign-in (predates this gap)

- Evidence: the binaries bundle `packages/ai/src/registry/oauth/mistral-vibe.ts`,
  register a flow named `mistral-vibe-sign-in`, and carry the strings
  "Sign in with your Mistral account and approve Mistral Vibe access",
  `/vibe/sign-in/`, `/exchange`, and a workspace entitlement error. Present in
  every binary back to `19.4.1`.
- What it does not have: the strings `vibe_budget` and `billing/budget` do not
  appear in the binary. Nothing suggests the host reads the seat meters.
- Not checked: whether that built-in flow and our `mistral-vibe` provider row
  appear as two entries in `/login`, whether they share a credential key, and
  what happens if a user picks the host's row first. This matters because the
  provider id is the credential key and must never be renamed.
- Test: fresh profile, `/login`, count the Mistral rows, read the provider id of
  whatever row the user picks (read-only inspection of `agent.db`).

## What was actually measured

Only this, on 2026-12-07:

| Check | Command | Result |
|---|---|---|
| `model_length` introduced in 19.4.7 | `grep -a -c 'model_length' <ver>/omp.exe` | `19.4.5`: 0, `19.4.7`: 2, `19.4.8`: 2 |
| discovery hooks predate the gap | `grep -a -c 'fetchDynamicModels' <ver>/omp.exe` | 48 in `19.4.1`, `19.4.4`, `19.4.5`, `19.4.7`, `19.4.8` |
| no seat meters in the host | `grep -a -c 'vibe_budget' 19.4.8/omp.exe` | 0 |
| our code passes no discovery hook | `grep -rn 'fetchDynamicModels\|discoverModels' extensions/` | no matches |

A grep is not a test. Every row above says "the string exists in that build",
nothing more.

## What a recheck must produce

1. Each of F1–F9 flipped to *reproduced* or *not reproduced*, with a date and
   the command or call that settled it, in [evidence.md](evidence.md).
2. A decision on F3 with the observed hook call attached, not with a quote from
   the docs.
3. The `Tested OMP` row in [HANDOFF.md](../HANDOFF.md) updated to the version
   that was actually exercised, and this page's status line changed from
   *unverified* only when that is true.
4. Any user-facing sentence that would change (README, `docs/models.md`,
   `docs/omp.md`) updated in the same change.

Do not delete this page. If everything here is disproven, rewrite it with the
negative results; the next reader needs to know what was tried.

## Profiles

Two OMP profiles on this machine, by design:

| Profile | Command | Plugin source | Data |
|---|---|---|---|
| default | `omp` | npm `omp-mistral-vibe@0.1.2` | `~/.omp` |
| test | `omp --profile omp-dev` | symlink to `I:\Data\Projects\Github\omp-mistral-vibe` | `~/.omp/profiles/omp-dev` |

The default profile is what a user gets from npm. The test profile loads the
checkout, so uncommitted edits to `extensions/` take effect on the next session.
Both are the same version number (`0.1.2`); tell them apart by profile, not by
`--version`.

```sh
# interactive test session
omp --profile omp-dev

# one-shot
omp --profile omp-dev -p "which models does mistral-vibe expose?"

# health
omp --profile omp-dev plugin doctor
omp --profile omp-dev plugin list

# a shell shortcut for the profile
omp --profile omp-dev --alias ompdev

# remove the test install (keeps the profile's other data)
omp --profile omp-dev plugin uninstall omp-mistral-vibe

# discard the whole test profile
rm -rf ~/.omp/profiles/omp-dev
```

The test profile has its own credential store, sessions and settings. It needs
its own `/login mistral-vibe`; the default profile's login does not carry over,
and `omp auth export`/`import` is the wrong tool for a test (see the credential
warning in [HANDOFF.md](../HANDOFF.md)).

`omp --profile omp-dev plugin doctor` reports `3 ok, 1 warnings, 0 errors`. The
warning is `package_manifest: Not created yet`, because the plugin is symlinked
rather than installed from npm; the `plugin:omp-mistral-vibe` row is still green
at `v0.1.2`. The default profile reports `5 ok, 0 warnings`. `doctor --fix` does
not clear the warning. Do not clear it by installing the npm copy into this
profile: that replaces the symlink and you are then testing the published build
without noticing.

## Talking to the Vibe session that wrote this

The session that produced this page is a Vibe CLI session:

```sh
cd /i/Data/Projects/Github/omp-mistral-vibe
vibe --resume 76381022-5c87-ac6d-a70f-88e8f6128130
```

- Resume only while it is idle; a prompt sent to a running turn is queued, not
  read.
- It is the same session, not a copy: answers there are answers here.
- If the session id is stale, list sessions with `vibe --resume` (no argument)
  and pick the one on this folder.

## Traps

- Do not present this triage, in a commit message, a release note, or a README,
  as a result. It is a reading pass.
- Do not push `dev`. It stays local until the owner says otherwise.
- Release notes are generated per package. A missing bullet is not proof that
  nothing changed; only the binary and a test are.
- `vibe` is a false positive in three of these releases.
- Each `grep -a` over the 322 MB binary takes seconds to a minute; run one
  pattern per version, not a loop over every version and pattern.
- The `omp-dev` symlink points at a Windows path through Git Bash; keep
  `plugin link`/`unlink` in Git Bash so the link target stays `I:/...`.

## Open questions for the owner

- Is a live seat turn allowed for F1 and F2, or must both be settled with a
  local stub?
- Is adopting `fetchDynamicModels` wanted at all, given it makes the release
  coupling into a runtime dependency on the endpoint?
- Should the built-in `mistral-vibe` sign-in be documented as a coexistence risk
  in the README, or left unmentioned until F9 is tested?
