# User guide

This page covers daily use of the `mistral-vibe` provider after sign-in: the
command, the status row, configuration, model and thinking choices, privacy,
logout, and removal. The install path and one happy-path first turn are in
[README.md](../README.md); contributor detail is in
[CONTRIBUTING.md](../CONTRIBUTING.md).

## Alternate sign-in

`/login` lists one **Mistral Vibe** entry. It asks for the account risk first,
then an explicit sign-in method. OMP owns the resulting `mistral-vibe` credential.

| Method | What it does | Stored credential |
|---|---|---|
| **Browser OIDC** (default) | Authorization code with PKCE at Mistral's issuer; returns to `127.0.0.1:8766/callback` | Validated ID token, rotating refresh token, expiry, tenant and issuer/client binding |
| **Use an API key** | Validates a key you already own against the coding API | The key, stored as an OAuth-shaped credential with `mode: "api_key"` |
| **Device code** | Explicit OIDC alternative for headless or remote hosts | The same bound OIDC credential shape |
| **Console key sign-in** | Legacy console PKCE flow that mints a long-lived API key | OAuth-shaped credential with `mode: "api_key"` |

A failed browser OIDC attempt does not silently mint a key or switch methods.

From a terminal, `MISTRAL_VIBE_METHOD` selects the method and asks for the warning
alone:

```sh
omp login mistral-vibe                                  # asks for the method
MISTRAL_VIBE_METHOD=browser_oidc omp login mistral-vibe  # browser OIDC
MISTRAL_VIBE_METHOD=api_key omp login mistral-vibe       # pasted key
MISTRAL_VIBE_METHOD=device_code omp login mistral-vibe  # headless OIDC
MISTRAL_VIBE_METHOD=browser omp login mistral-vibe      # legacy console key
```

Create a key by hand at Code › Vibe CLI; the sign-in screen prints
`https://chat.mistral.ai/code/extensions?focus=key`. The TUI masks the pasted
field. The terminal command does not mask, so its scrollback can retain the line;
prefer the TUI on a shared screen, and rotate the key if it may have been retained.

The legacy console-key method then asks where to sign in: **1. Mistral AI** for the public
console, **2. Other** for a self-hosted origin. Enter keeps `MISTRAL_VIBE_CONSOLE`,
else `https://console.mistral.ai`; the answer comes before any request. OMP's RPC
login refuses a prompt that is not the risk gate, so it keeps the configured origin
and never waits for this choice. A self-hosted console works at sign-in; the turn
API base is separate and fixed at registration (see
[Configuration](#configuration)).

| Result | Message |
|---|---|
| Risk not accepted | `Mistral Vibe sign-in cancelled: risk not accepted` |
| Sheet closed | `Login cancelled` |
| Approval expired | `Mistral sign-in expired; run /login again` |
| Approval denied | `Mistral sign-in was denied` |
| Workspace cannot mint a Vibe key | `This Mistral workspace can't be used for Mistral Vibe; sign in again and pick another workspace` |
| Poll endpoint unavailable | `Mistral sign-in status stayed unavailable; run /login again` |
| Budget not visible | Sign-in can succeed after authenticated coding access is confirmed; the meter stays unknown |

Budget visibility does not prove key type or which allowance a later turn bills.
A member can lack permission to read organization usage. The status row and API
meter report account-level usage; they cannot attribute one turn.

Browser OIDC follows Vibe 3.2.2's default method. Its ID token lives about fifteen
minutes and its refresh token rotates. The plugin verifies the token and binds
refresh to the issuer/client that issued the grant; changing an environment
override does not redirect an existing refresh token. Keys remain an explicit
long-lived alternative with no refresh. Neither method guarantees seat billing.

## Commands

`/mistral-vibe` is the provider's only command. It reports the seat meter, the
provider wiring, or a connectivity check, and never prints the credential.

| Input | Result |
|---|---|
| `/mistral-vibe` | Same as `status` |
| `/mistral-vibe status` | The status table: provider, endpoint, both meters, reset date, session prefix, metadata mode, thinking note. Paints the status row on a live read |
| `/mistral-vibe quota` | The seat meter line, live when possible, otherwise from cache |
| `/mistral-vibe doctor` | Endpoint, credential presence, two probe results, session prefix |
| `/mistral-vibe display` | The saved form, the context setting, any environment pin, and a preview |
| `/mistral-vibe display <mode>` | `text`, `bar`, or `off`; switches or hides the row |
| `/mistral-vibe display ctx <state>` | `on` or `off`; shows or hides the `ctx tokens/window` suffix |

Arguments are trimmed and compared exactly, so a verb is case-sensitive. An
unrecognized verb returns:

```text
Unknown mistral-vibe argument: <verb>. Try `quota`, `status`, `display` or `doctor`.
```

The wordmark from `assets/` is printed above `status`, `quota`, and `doctor`.
Control verbs stay plain so the art does not interfere.

### The status table

| Field | Meaning |
|---|---|
| `Provider` | `mistral-vibe` |
| `Selected catalogue` | Discovery outcome, count when known, and any error detail for the session's selected credential |
| `Global picker` | Number of rows OMP offers for this provider. OMP shares the picker across the pool, so it can differ from the selected catalogue |
| `Endpoint` | The active API base |
| `Billing` | The Vibe seat: percentage used, amount used, and budget |
| `API budget` | The API allowance and its cap. A guard, not a target |
| `Resets` | The seat reset date. The API meter carries no timestamp |
| `Session` | The first eight characters of the session id |
| `Metadata` | `CLI parity (os, arch, terminal)` or `strict (no machine fields)` |
| `Thinking` | A constant note; the real ladders are per model |

The `API budget` row must stay flat while turns run on the seat. Movement means the
request shape drifted to the API allowance and needs investigation, not a new plan.

### The quota line

```text
$<used>/$<budget> (<percent>% used) | Resets on <YYYY/MM/DD>
```

- `<used>` is `budget × usedPercent ÷ 100`, in the meter's own currency with a
  fixed `en-US` locale.
- `<percent>` has exactly two decimals. A missing reset timestamp prints `unknown`.
- A cached reading older than 30 minutes adds a note to refresh.
- With no selected report, the command prints `Vibe seat meters unknown: check
  /login (Mistral Vibe) and OMP's usage refresh policy.`

When the host usage service exists, its empty or failed report is authoritative:
the command does not fetch directly or revive a disk reading. A host without that
service may read only a cache matching the selected credential and workspace; with
no selected credential, no meter is shown. The credential lookup, host report
read, and final account re-check share one two-second display deadline; timeout
clears the row and a late result cannot repaint it.

## The status row

The provider paints a thin custom row at session start, after turns, and on
commands, using only the selected credential's native usage report. OMP owns cache
freshness and request sharing; no independent network timer exists.

| Form | Row |
|---|---|
| `text` | `● <icon> Mistral Vibe: <percent>% ($<used>/$<budget>)` |
| `bar` | `● <icon> Mistral Vibe: <ten-cell bar> <percent>%` with an optional `· ctx <tokens>/<window>` suffix |
| Narrow terminal | One battery cell, the percentage, and compact totals |
| `off` | No row |

- The leading `●` is accent while the meters are under 30 minutes old and becomes
  `○` when the cache is older.
- The bar fills with accent blocks and leaves muted cells; it collapses to a single
  bottom-filled cell under 80 columns.
- With confirmed pay-as-you-go off, the narrow battery uses accent below 75%,
  warning from 75%, and error from 90%. Confirmed PAYG stays accent. Unknown PAYG
  uses a neutral bar and appends `· PAYG ?` in both forms; it does not imply an
  enforced cap.
- The default icon is a fox glyph. `MISTRAL_VIBE_ICON` accepts any glyph, or `-` to
  hide it. The `ctx` suffix is off by default because OMP's own footer reports
  context.

Preferences are saved per profile in `<active agent dir>/mistral-vibe-ui.json`
with mode `0600` (`MISTRAL_VIBE_UI` moves it). A profile without its own file
reads the shared `~/.omp/mistral-vibe-ui.json` earlier builds wrote. Environment
pins win over the saved choice:

| Setting | Chosen by | Environment override |
|---|---|---|
| Form | `display text`, `bar`, or `off` | `MISTRAL_VIBE_STATUS` |
| Context suffix | `display ctx on` or `off` | `MISTRAL_VIBE_CONTEXT` |
| Bar width | Terminal width | `MISTRAL_VIBE_BAR` (`full` or `mini`) |

`display off` hides the row; it does not disable OMP's usage service or delete
metadata. Matching invalidation and shutdown reject a late repaint. Idle logout has
no immediate removal event: the next normal read without a credential clears the
row.

## Configuration

There is no required environment variable. Defaults target the public Mistral API
and the public CLI client.

| Variable | Default | Effect |
|---|---|---|
| `MISTRAL_VIBE_BASE` | `https://api.mistral.ai/v1` | API base. Read when the provider registers, so a change needs a restart |
| `MISTRAL_VIBE_CONSOLE` | `https://console.mistral.ai` | Legacy console-key sign-in origin; an `http(s)` origin without a path |
| `MISTRAL_VIBE_METHOD` | unset | `browser_oidc`, `api_key`, `device_code`, or legacy `browser`; skips the method question |
| `MISTRAL_VIBE_VERSION` | `3.2.2` | Version claimed in the metadata and user agent |
| `MISTRAL_VIBE_PRIVACY` | unset | `strict` drops the four machine fields and keeps the billing block |
| `MISTRAL_VIBE_HTTP_TIMEOUT_MS` | `15000` | Deadline for one outbound request the provider makes itself |
| `MISTRAL_VIBE_TENANT` | active agent directory | Tenant metadata filename prefix; an identity suffix isolates profile, endpoint, and credential |
| `MISTRAL_VIBE_QUOTA` | active agent directory | Meter metadata filename prefix; identity also includes organization/workspace. Old unbound caches are ignored |
| `MISTRAL_VIBE_UI` | `<active agent dir>/mistral-vibe-ui.json` | Status-row preference path |
| `MISTRAL_VIBE_STATUS`, `MISTRAL_VIBE_CONTEXT`, `MISTRAL_VIBE_BAR`, `MISTRAL_VIBE_ICON` | unset | Pin the row form, the context suffix, the bar width, or the icon |
| `VIBE_CLI_OIDC_ENABLED` | enabled | `0`, `false`, `no`, or `off` chooses the legacy console-key default |
| `VIBE_CLI_OIDC_FLOW` | browser | `device` selects the device-grant default |
| `VIBE_CLI_OIDC_ISSUER` | `https://auth.mistral.ai` | Issuer for a new browser/device login |
| `VIBE_CLI_OIDC_CLIENT_ID` | the CLI's public client | Client id for a new login; existing grants retain their binding |
| `VIBE_CLI_OIDC_AUDIENCE` | `https://api.mistral.ai` | Requested audience |
| `VIBE_CLI_OIDC_SCOPE` | `openid offline_access email profile` | Requested scope. Dropping `offline_access` removes the refresh token |
| `VIBE_CLI_OIDC_ORGANIZATION_ID` | unset | Prefer a workspace in this organization at sign-in |
| `VIBE_CLI_OIDC_WORKSPACE_ID` | unset | Bill this workspace at sign-in |

Two rules explain most surprises:

- `MISTRAL_VIBE_BASE` is fixed when the provider registers; change it, then
  restart OMP. A new sign-in does not need a restart, because the tenant is resolved
  per request. A deployment whose console and API hosts differ needs both settings.
- Environment pins win over the saved choice: `MISTRAL_VIBE_STATUS` overrides
  `display`, and so on.

OIDC issuer/client/audience overrides apply to new browser and device sign-ins.
Stored grants retain their original binding. Leave overrides unset outside a test. Vibe's split-horizon
mode — a console that returns sign-in URLs on an unreachable host and rewrites the
origin — is not implemented: the client rejects a returned URL outside the
configured console origin rather than re-homing it. The plugin is an OMP provider,
not an Agent Client Protocol server.

### Explicit output limit

`--mistral-vibe-max-tokens 512` requests an output cap for this provider through
OMP's native extension flags. There is no default cap. A smaller explicit
per-call cap stays smaller; invalid, zero or fractional values fail before a
request. The flag limits requested output, not input cost or vendor billing.

## Models and thinking

The provider publishes the seat's current models under the `mistral-vibe/` prefix.
Membership comes from the seat at discovery time, not a fixed list: a model the
seat withdraws stops appearing, and a new one appears without a plugin release.
Reviewed rows add prices, display names, and output policy.

```sh
omp models mistral-vibe
```

| Model | Picker levels | `off` sends |
|---|---|---|
| `mistral-vibe/mistral-large-4-0` | low, medium, high | No field; the vendor default is `high` |
| `mistral-vibe/mistral-medium-latest` | high | `none` |
| `mistral-vibe/zai-glm-5-3` | low, high, max | No field |
| `mistral-vibe/zai-glm-5-3-flash` | low, high, max | No field |
| `mistral-vibe/zai-glm-5-3-flash-vibe-free` | low, high, max | No field |
| `mistral-vibe/deepseek-v4-1-flash-1017` | low, high, xhigh, max | `none` |

Membership is live by default. An id outside the reviewed table is listed with
the vendor context and ladder, unknown prices, and no wire cap. OMP gives this
provider one picker. It projects the first stored OAuth row's roster, never a
sibling's, even if the session uses a sibling. Use a separate OMP profile for an
independent picker. A successful empty roster stays empty during an outage.
Authentication rejection retires the cached roster. If the projected row has no
usable roster, the picker uses the reviewed table. Opening a session warms
missing or stale rosters for usable rows within one discovery deadline, without
waiting to start your turn.
`MISTRAL_VIBE_LIVE_MODELS=0` uses the reviewed table without discovery.
[models.md](models.md) owns the rules, and
[docs/omp.md](omp.md#catalogue-limits-on-stock-omp) owns the display limits.

`mistral-medium-latest` is labelled deprecated in the seat catalogue; its wire
ladder also accepts `none`, which is the disabled state rather than a picker level.

Thinking follows the level selected in OMP's picker. If a level is requested that
a model does not accept, the provider sends the highest accepted value at or below
the request instead of failing the turn: `max` on Large 4 becomes `high`, and
`medium` on a GLM model becomes `low`. `off` is a separate OMP control; on Medium
3.5 and DeepSeek it sends `reasoning_effort: "none"`, and on Large 4 and the GLM
models it omits the field so the vendor default applies. Large 4 therefore still
reasons at `high` under `off`.

Thinking text arrives as typed content parts and renders only when OMP's
`mistralReasoningContentParts` compatibility is present. The provider sets it on
every model; OMP `18.14.0` or newer is required.

Prices are Mistral's public list rates for the same tokens on the API. The seat
bills as a subscription, so OMP's spend display is an estimate, not an invoice.

## Privacy

`MISTRAL_VIBE_PRIVACY=strict` drops `os`, `arch`, `os_version`, and
`terminal_emulator` from the request metadata and keeps everything else. The
Vibe identity block stays; reproducing it does not guarantee a billing allowance.
The tenant headers stay because browser and device OIDC credentials need their
selected organization and workspace. Strict mode is a fingerprint control, not anonymity: the session id, the
workspace, the model, and the conversation still reach Mistral.

The provider sends no telemetry of its own. Its traffic goes to the configured API
base, the console sign-in origin for legacy console-key login, and the OIDC issuer
for browser/device OIDC.
Credentials live in OMP's store; the local caches hold no token. The proxy has its
own `--privacy` flag. See [SECURITY.md](../SECURITY.md).

## Several accounts or workspaces

OMP pools credentials per provider and routes between them, so one profile can
hold more than one `mistral-vibe` sign-in. Run `/login mistral-vibe` again for
each account, or for another workspace of the same account: a sign-in is filed
under its subject and workspace, so a second workspace adds a row instead of
replacing the first, and signing in to the same workspace again replaces that
row. Pasted API keys are separate rows too, filed by a digest of the key.

What OMP does with the rows:

| Behaviour | Detail |
|---|---|
| Selection | A session sticks to its row while the row is usable; sessions spread across rows by session id |
| Per-row meters | Each row's seat meter is probed, so `/usage` shows a column per account and `/mistral-vibe status` follows the session's row |
| Failover | A 401, a 402 or a usage-limit 429 moves the turn to a sibling row, and that row is parked for the reset the server names |
| Dead grant | A row whose grant cannot be refreshed is disabled; the others keep working |

`/logout` lists the rows and removes the one you choose. `/session pin` holds a
session to one row; `/session unpin` releases it. Use `status` to see which row
the session is using and its own meter.

A row written by a build before 0.5 keeps the older identity, which has no
workspace in it. It keeps working, and its own refresh gives it the current
identity. If you sign in to that workspace again first, the two rows describe one
seat: the older one is removed at session start, and its refresh grant is never
copied.

## Logout and uninstall

```text
/logout
```

`/logout` removes the stored credential and the ability to start a Vibe turn.
Metadata caches and sessions remain, but another identity cannot reuse them. The
next normal read with no selected credential clears the meter. Immediate idle-row
clearing is not guaranteed: the host's `credential_disabled` event excludes user
removal.

To remove the plugin, then this plugin's local files in the active profile:

```sh
omp plugin uninstall omp-mistral-vibe
rm -f "<active agent dir>"/mistral-vibe-* "$HOME/.omp/mistral-vibe-ui.json"  # the second path: earlier builds
```

```powershell
omp plugin uninstall omp-mistral-vibe
Remove-Item "<active agent dir>\mistral-vibe-*" -ErrorAction SilentlyContinue
Remove-Item "$env:USERPROFILE\.omp\mistral-vibe-ui.json" -ErrorAction SilentlyContinue
```

`mistral-vibe-*` covers the tenant, quota and catalogue caches, the catalogue
coordination file `mistral-vibe-catalog.sqlite`, and the status-row preferences.
Builds before 0.4.1 also left `mistral-vibe-refresh-quarantine.*.json` markers,
which nothing reads now; remove them after `/logout`.

| Step | Effect |
|---|---|
| `omp plugin uninstall omp-mistral-vibe` | OMP stops loading the provider, hooks, and command |
| Remove the local files | The next read refreshes metadata; browser and device OIDC retain their credential-bound tenant |
| `/logout` first, if desired | The credential does not stay in OMP's store after the plugin is gone |

Two consequences matter during cleanup. The credential is independent of the
plugin: uninstalling leaves it in place, so re-link and run `/logout` if it must be
removed. Deleting a tenant cache does not strip the tenant carried by a stored
device credential or its standard organization/project fields; if neither
survives and no identity-bound cache exists, tenant recovery may need discovery
during refresh or a new sign-in. API-key credentials never need tenant headers.
If `MISTRAL_VIBE_TENANT`, `MISTRAL_VIBE_QUOTA`, `MISTRAL_VIBE_CATALOG` or
`MISTRAL_VIBE_UI` was set, remove the files matching those prefixes.

## Platform notes

| Platform | Paths | Notes |
|---|---|---|
| Windows | `%USERPROFILE%\.omp\` in PowerShell and cmd; `$HOME/.omp/` in Git Bash and WSL | The caches are requested with mode `0600`, which NTFS treats as advisory; access follows the profile directory's ACL. Quote paths with spaces |
| macOS | `$HOME/.omp/` | Same layout as Linux; `omp` must be on `PATH` |
| Linux | `$HOME/.omp/` | `0600` is enforced |

## Common tasks

| Task | Do this |
|---|---|
| Check the remaining seat budget | `/mistral-vibe quota` |
| See the seat meter and the API-allowance guard together | `/mistral-vibe status` |
| Switch the row to a progress bar | `/mistral-vibe display bar` |
| Hide the status row | `/mistral-vibe display off` |
| Add or remove the context fraction | `/mistral-vibe display ctx on` or `display ctx off` |
| Change model | `/model mistral-vibe/<wire id>`, or use the picker |
| Refresh the live catalogue | `omp models refresh`, then `omp models mistral-vibe` |
| Run one prompt without the TUI | `omp -p 'reply ok' --model mistral-vibe/mistral-large-4-0` |
| Set a thinking level for one run | `omp --thinking=high -p 'reply ok' --model mistral-vibe/mistral-large-4-0` |
| Switch from an API key to the browser flow | `/logout`, then `/login`; the new sign-in replaces the one credential |
| Select a different OIDC workspace | Set `VIBE_CLI_OIDC_WORKSPACE_ID` and sign in again; API-key flows use the key's own scope |
| Use the Vibe-shaped integration from another client | Run the standalone proxy; see [proxy/README.md](../proxy/README.md); billing risks still apply |
| Check the loaded version | `omp plugin list`, or `omp --version` for OMP |

## Troubleshooting pointers

| Symptom | First action | Page |
|---|---|---|
| `No models matching "mistral-vibe"` before sign-in | Sign in; the provider is hidden until a credential exists | [README.md](../README.md) |
| The model group is still missing after sign-in | Re-link the checkout and start a new session | [CONTRIBUTING.md](../CONTRIBUTING.md#setup) |
| `/mistral-vibe` is an unknown command | The extension is not loaded; re-link and restart | [CONTRIBUTING.md](../CONTRIBUTING.md#setup) |
| `401 Invalid API Key` on a turn | Check the credential and the tenant; sign in again if needed | [diagnostics.md](diagnostics.md#authentication-and-billing-failures) |
| `402` on a turn | Read both meters and the code | [diagnostics.md](diagnostics.md#a-402-names-the-spent-allowance-in-its-code) |
| The `API budget` row moves while the seat stays flat | Treat it as request-shape drift | [diagnostics.md](diagnostics.md#billing-diagnosis) |
| `No API key found for mistral-vibe` | Wait for the five-minute block, or sign in again if it persists | [diagnostics.md](diagnostics.md#refresh-failures-and-credential-blocks) |
| `doctor` reports `unreachable` | Check the network, a local proxy, and the deadline | [diagnostics.md](diagnostics.md#reading-the-doctor-output) |
| Thinking text is missing | Check the chosen level and OMP's typed-thinking support | [models.md](models.md#thinking-content-parts) |
| The free model shows unknown | A legacy API-key credential or a multi-account store skipped the live modifier | [models.md](models.md#what-the-host-shows) |
| A model vanished from the picker | Live mode is on and the seat omitted it from a successful roster | [models.md](models.md) |
| A new live id shows unknown pricing | No reviewed row exists yet; live mode only | [omp.md](omp.md#catalogue-limits-on-stock-omp) |
| A turn stalls or is slow | Compare the gap profile and the stream watchdog | [diagnostics.md](diagnostics.md#stream-stalls-and-latency) |
