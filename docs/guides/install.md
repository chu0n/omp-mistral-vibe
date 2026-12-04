# Install and sign in

This guide links the provider into OMP from a local checkout, verifies that OMP
loaded it, signs in with the device grant, and runs a first turn. Wire-level
claims are cited from [../findings.md](../findings.md) by ID; the output shapes
of `/mistral-vibe` are documented in [commands.md](commands.md).

Installing adds no child process, no Python and no keyring slot. The extension
registers one provider, three event hooks and one slash command, and OMP runs
them in its own process.

## Prerequisites

| Requirement | Why | Check |
|---|---|---|
| OMP 19.4.3 | The extension surface in use is the 19.4.3 one (O-14); `19.4.1` and `19.4.2` share it, and the compat keys this provider sets are read by all three (O-11, O-12) | `omp --version` prints `omp/19.4.3` |
| Bun | Runs the unit suite and the capture proxy; OMP loads the TypeScript extension itself, so Bun is not a runtime dependency of a turn | `bun --version` |
| A Mistral account with a Vibe plan | The credential is the plan's OIDC **id token**, and the seat is what a turn is billed to (B-1, B-4) | The plan is visible in the Mistral account |
| A local checkout of this repository | The plugin is linked from the working tree; it is not published to a registry | `package.json` at the root |
| Network access to `https://api.mistral.ai` and `https://auth.mistral.ai` | Chat, catalogue and meters; device grant and token refresh | A `200` from `/mistral-vibe doctor` after sign-in |

There is no build step. `package.json` points OMP at `./extensions/index.ts`,
and the imports resolve at load time.

## Install from a checkout

Run the link from inside the checkout:

```sh
cd <checkout>
omp plugin link .
```

A path argument works from any directory (`omp plugin link <checkout>`); the
dot form keeps the examples independent of where the checkout lives.

Confirm that OMP recorded the plugin:

```sh
omp plugin list
omp plugin doctor
```

| Check | Expected |
|---|---|
| `omp plugin list` | An entry named `omp-mistral-vibe` with the version from `package.json` |
| `omp plugin doctor` | A `plugin:omp-mistral-vibe` line and a summary with zero errors |

Start a new OMP session (or restart the running one) so the extension is loaded
for `/login` and the model picker.

## Verify the provider

The extension registers the provider id `mistral-vibe`. Ask OMP for its models:

```sh
omp models mistral-vibe
```

Before a credential exists, OMP hides OAuth providers, so this command prints
`No models matching "mistral-vibe"`. Sign in first; the same message after a
rename means the new provider id has no credential yet (O-15).

OMP prints a `mistral-vibe (6)` group with one row per model and the columns
`model`, `context`, `max-out`, `thinking` and `images`. The values come from
`CATALOG` in `extensions/lib/provider.ts`, and OMP addresses each row as
`mistral-vibe/<wire id>`:

| Model id | Context | Max out | Thinking in the picker | Images |
|---|---|---|---|---|
| `mistral-large-4-0` | 1M | 32K | low, medium, high | yes |
| `mistral-medium-latest` | 262K | 32K | high | yes |
| `zai-glm-5-3` | 1M | 128K | low, high, max | no |
| `zai-glm-5-3-flash` | 1M | 128K | low, high, max | yes |
| `zai-glm-5-3-flash-vibe-free` | 262K | 32K | low, high, max | yes |
| `deepseek-v4-1-flash-1017` | 1M | 128K | low, high, max | yes |

Two details of that display follow from the ladder in the code, not from the
catalogue:

- Medium 3.5 accepts `none` and `high`; only `high` is offered in the picker,
  because `none` is the "off" level rather than a thinking level (R-3).
- `off` sends `none` for Medium 3.5 and DeepSeek V4.1 Flash, and omits
  `reasoning_effort` for the models whose ladder has no `none` (R-2, R-5).

Before sign-in, `/mistral-vibe` (same as `/mistral-vibe status`) reports the
wiring and an empty billing line (the wordmark is omitted from this sample):

```text
Mistral Vibe · status
┌────────────┬──────────────────────────────────┐
│ Provider   │ mistral-vibe · 6 models          │
│ Endpoint   │ <base URL>                       │
│ Billing    │ unknown — run /login             │
│ API budget │ unknown                          │
│ Resets     │ unknown                          │
│ Session    │ <session id prefix>              │
│ Metadata   │ <privacy mode>                   │
│ Thinking   │ per-model ladder                 │
└────────────┴──────────────────────────────────┘
```

A missing group, or an unknown `/mistral-vibe` command, means OMP did not load
the extension: re-run `omp plugin link .` from the checkout and restart.

## Sign in

In the TUI, run `/login`; from a terminal, pick one of the two direct commands.
OMP shows one **Mistral Vibe (Launch browser or API key)** row; opening it
shows the two methods in the official Vibe CLI words:

```text
╭─ Mistral Vibe ────────────────────────────────────────────────╮
│ ❯ Launch browser (Recommended, at your own risk)              │
│   Use an API key (at your own risk)                           │
╰───────────────────────────────────────────────────────────────╯
```

| Method | Official text | Result |
|---|---|---|
| **Launch browser** (Recommended) | Sign in to Mistral AI Studio and finish setup automatically. | The Vibe account device-code flow below. |
| **Use an API key** | Already have a key? Paste it manually instead. | A Vibe key generated from Code › Vibe CLI, stored as a long-lived credential. |

```text
omp login mistral-vibe            # Launch browser
omp login mistral-vibe-api-key    # Use an API key
```

The terminal provider list has no group header; it shows **Mistral Vibe — Launch
browser (Recommended, at your own risk)** and **Mistral Vibe — Use an API key
(at your own risk)** at the end. OMP's custom OAuth rows omit `loginGroup`, so the plugin installs a
non-enumerable getter keyed to the two ids. The alias stores into
`mistral-vibe`, so both methods feed the same models and credential.

### The account-risk gate

Both methods ask for an explicit acknowledgement before they do anything. OMP
renders it in the modal login sheet, so it is a bordered box before any browser
or key screen. The prompt names the risk, carries the Mistral terms and the Vibe
source links, and accepts only `yes`:

```text
⚠ Mistral Vibe: use at your own risk

Mistral Vibe is a personal coding seat for the official client, not a
general-purpose API plan. This plugin reuses your Vibe sign-in from another
harness, so Mistral may treat the traffic as unexpected: the account can be
limited, suspended, or closed, and usage still counts against your Vibe plan.

Mistral terms: https://legal.mistral.ai/terms
Vibe source and docs: https://github.com/mistralai/mistral-vibe

You accept the risk for this account and anything it incurs.
Type "yes" to accept the risk and continue
e.g., yes
>
```

OMP owns the sheet border and builds its title from the selected row, so the
border reads `Launch browser (Recommended, at your own risk)` or `Use an API key
(at your own risk)`; the plugin cannot add a separate `Login to Mistral Vibe`
heading.

Until the answer is `yes`, the plugin opens no browser, requests no device code,
and sends no API request. A blank answer or `no` ends the sign-in with
`Mistral Vibe sign-in cancelled: risk not accepted`; no credential is stored.
Escape is handled by OMP before the answer reaches the plugin, so it closes the
sheet with `Login cancelled` instead. The prompt is sent with
`riskAcknowledgement: true`, so OMP's RPC login path
allows this one non-secret prompt before `onAuth` and still refuses secret
input there (O-26). OMP's catalogue-level `loginWarning` cannot be set by an
extension provider, so the plugin sends the same prompt shape itself.

The browser method currently signs in to **Mistral AI** only. The official
wizard's **Other** branch (a Mistral-compatible deployment on another domain) is
deferred because OMP fixes a provider's `baseUrl` when it registers; changing it
requires a restart-aware configuration design.

`Use an API key` first prints the official key page and configuration link:

```text
Get your Mistral API key
Visit https://chat.mistral.ai/code/extensions?focus=key to generate or copy your Vibe key
Learn more about Vibe configurations
https://github.com/mistralai/mistral-vibe?tab=readme-ov-file#configuration
```

then asks `Paste API key`. The key is validated against `GET {base}/models` and
stored with `mode: "api_key"`; `refreshPlan()` never calls the token endpoint for
it. The key is never printed by the plugin, and it is not read from an unrelated
`MISTRAL_API_KEY` variable.

The key still bills the Vibe plan. A raw API request with the same key returns
`402 billing_api_budget_exhausted`; the provider adds the Vibe client shape, and
the shaped request returns `200` while only `vibe_budget` moves (B-15, B-16).
This is the reason the key path exists and the reason the shape is not optional.

### What the browser prompt shows

The provider sends OMP `onAuth({url, instructions})`, which the interactive
login dialog renders as a copyable action when the instructions match OMP's
`Enter code: <code>` pattern (O-16):

| Line | Content |
|---|---|
| Link | The server's `verification_uri`, in the accent color; `Ctrl+click` (`Cmd+click` on macOS) opens it |
| Code | `Enter code: <user code>`; pressing Enter copies the code and opens the browser, and the hint changes to `Code copied to clipboard` |
| Status | `Waiting for authentication...` until approval or expiry |

Approving in the browser finishes the poll; no code has to be selected or pasted
back into the terminal. OMP receives the URL and code through `onAuth`. A richer
host can receive the same values through `onDeviceCode`, but OMP 19.4.3 does not
call it. The device grant, poll interval, `slow_down` handling, token exchange,
and refresh path are identical either way.

The code expires after the server's `expires_in` (ten minutes when omitted).
Polling uses the server's `interval` (5 seconds when omitted, never below one
second) and grows by 5 seconds on `slow_down`; it stops at that deadline.

A host that offers no browser callback receives the progress line instead:

```
Waiting for browser authorization (code: <user code>)…
```

### Outcomes

| Result | Message | Meaning |
|---|---|---|
| Risk not accepted | `Mistral Vibe sign-in cancelled: risk not accepted` | Blank answer or `no`; nothing was opened or sent |
| Sheet closed | `Login cancelled` | Escape or close; nothing was opened or sent |
| Approved | The prompt closes; the credential is stored | Continue to the first turn |
| Not approved in time | `Vibe plan sign-in timeout: device approval did not finish in time` | Run `/login` again |
| Rejected or failed | `Vibe plan sign-in failed: <detail>` | The detail is the OAuth error, for example a denied approval |
| No device code | `Vibe plan sign-in failed: device authorization returned no code` | The issuer did not answer the device request |
| No workspace | `Vibe workspace discovery failed (HTTP <code>)` | `GET {base}/users/me/workspaces` failed |
| Empty account | `Vibe account has no workspace to bill` | The account has no workspace for this client |
| No refresh token | `Vibe plan sign-in returned no refresh token` | The grant did not include `offline_access`; check the scope override |
| Empty API key | `Vibe API key is required` | The prompt was submitted blank; run `/login` again |
| Rejected API key | `Vibe API key rejected (HTTP <code>)` | `GET /models` refused the key; generate a new Vibe key |

Every outbound call the plugin makes carries a deadline, default 15 seconds
(`MISTRAL_VIBE_HTTP_TIMEOUT_MS`). A dead socket therefore fails the sign-in or
the probe instead of blocking the session.

### What sign-in stores

| Item | Location | Notes |
|---|---|---|
| Id token, refresh token, expiry, tenant | OMP's credential store in `~/.omp/agent/agent.db` | OMP-managed; the id token is the bearer (B-1) |
| Vibe API key, `mode: "api_key"`, no refresh | The same OMP credential store | Long-lived; `refreshPlan()` returns it unchanged |
| Organization and workspace ids | `~/.omp/mistral-vibe-tenant.json` | Mode `0600`; read on every request through an in-memory cache |
| Last seat meters | `~/.omp/mistral-vibe-quota.json` | Mode `0600`; no token |

The id token lives about 15 minutes and OMP refreshes it through the same public
OIDC client before it expires (B-8, B-9). Mistral rotates the refresh token on
every refresh, so the stored refresh token changes silently (B-10). An API key
has no expiry and no refresh path.

For the browser method, the billed workspace is the first one the account
lists, unless `VIBE_CLI_OIDC_WORKSPACE_ID` or `VIBE_CLI_OIDC_ORGANIZATION_ID`
names another, which is how the CLI chooses (B-8). Set those variables before
`/login` if the account has several workspaces. An API key is not tied to the
cached tenant; the key path reads the meters without tenant headers.

### The renamed provider id

OMP keys credentials by the exact provider id (O-15). A credential written
under an older id, such as `vibe`, is never read again, and no supported path
migrates it: after installing a build that registers `mistral-vibe`, one
`/login` is required. The old row does no harm; it is simply unread.

No restart is needed after sign-in. The provider's headers are a function that
OMP resolves on every request, so the tenant headers appear on the next turn
(O-20, P-18). A change to `MISTRAL_VIBE_BASE` still needs a restart, because the
base URL is fixed when the provider registers.

## First turn

Pick a `mistral-vibe/...` model in the model picker, or run headless:

```sh
omp -p 'reply ok' --model mistral-vibe/mistral-large-4-0
```

A healthy first turn shows the answer, a thinking block when the level is not
`off`, and a usage block on the closing chunk: `prompt_tokens`,
`completion_tokens`, `prompt_tokens_details.cached_tokens` and
`completion_tokens_details.reasoning_tokens` (P-19). A first turn reported
`cached_tokens: 0`. `/mistral-vibe quota` afterwards should move the seat meter
(B-4); if it stays flat while `status` shows the API-allowance meter rising, the
request shape is wrong, not the account.

Each request carries the pieces the seat is billed on; a turn that drops one of
them fails or bills the wrong meter. The exact body and headers are in
[../protocol/requests.md](../protocol/requests.md).

| Piece | Value in a request |
|---|---|
| Bearer | The OIDC id token (B-1) |
| `x-external-organization-id`, `x-external-workspace-id` | The cached tenant; without them the API answers `401` (B-2) |
| `user-agent` | `mistral-client-python/Mistral-Vibe/<version>` (B-5) |
| `x-affinity` | One UUID per OMP process (B-5, P-18) |
| Body `metadata` | The CLI's block, with `client_name: "vibe_client"` and `call_source: "vibe_code"` (B-5) |
| Body `store`, `thinking` | Never sent; both are rejected with `422` (P-3, P-4) |

## The seat meter in the status bar

In an interactive session, the provider paints a meter and refreshes it at
session start, after every turn, and every ten minutes, through a timer OMP owns
and clears when the session shuts down (O-18, O-22). Two forms, switched with
`/mistral-vibe display text|bar` and saved in `~/.omp/mistral-vibe-ui.json`:

```
● 🦊 Mistral Vibe: <percent>% ($<used>/$<budget>)
● 🦊 Mistral Vibe: █▏░░░░░░░░ <percent>% [· ctx <tokens>/<window>]
● 🦊 Mistral Vibe: ▄ <percent>% <$used>/$<budget>   (narrow terminal)
```

`●` is accent while the meters are under 30 minutes old and `○` dim afterwards.
`display off` hides the row, `display ctx on` adds the context fraction (off by
default because OMP already reports it), and `MISTRAL_VIBE_STATUS`,
`MISTRAL_VIBE_CONTEXT`, and `MISTRAL_VIBE_BAR` pin the three choices.
`/mistral-vibe` and `/mistral-vibe status` repaint whenever their live read
succeeds. The full line stays in the command output; the status bar carries the
short form.

## Logout

`/logout` removes the stored credential. It is a TUI command; OMP 19.4.3 still has no
`omp logout` subcommand.

| Removed | Kept |
|---|---|
| The credential in `~/.omp/agent/agent.db` | The tenant cache |
| The ability to start a Vibe turn | The quota cache (last known meters) |
| | OMP sessions and their transcripts |

After logout, `/mistral-vibe status` still prints the endpoint and the metadata
line, and `Billing` falls back to `unknown until /login` unless a cached meter
survives.

## Uninstall

Remove the link, then the two cache files:

```sh
omp plugin uninstall omp-mistral-vibe
rm -f "$HOME/.omp/mistral-vibe-tenant.json" "$HOME/.omp/mistral-vibe-quota.json"
```

```powershell
omp plugin uninstall omp-mistral-vibe
Remove-Item "$env:USERPROFILE\.omp\mistral-vibe-tenant.json" -ErrorAction SilentlyContinue
Remove-Item "$env:USERPROFILE\.omp\mistral-vibe-quota.json" -ErrorAction SilentlyContinue
```

`omp plugin uninstall` is the verb that removes a linked checkout, that is the
unlink step for this plugin; confirm with `omp plugin list` that the entry is
gone.

| Step | Effect |
|---|---|
| `omp plugin uninstall omp-mistral-vibe` | OMP stops loading the provider, the hooks and the command |
| Remove the two cache files | The next sign-in rediscovers the tenant and the meters |
| `/logout` first, if desired | The credential does not stay in OMP's store after the plugin is gone |

Two consequences of the cache layout matter during cleanup:

- The credential is independent of the plugin. Uninstalling leaves it in place;
  re-link the plugin and run `/logout` if it must be removed.
- Deleting the tenant cache while a credential remains leaves requests without
  the tenant headers until the next sign-in or token refresh rewrites the file.
  A turn in that window answers `401` (B-2), so sign in again after cleanup.

If `MISTRAL_VIBE_TENANT` or `MISTRAL_VIBE_QUOTA` were set, remove the paths they
name instead of the defaults.

## Environment configuration

| Variable | Default | Effect | Read |
|---|---|---|---|
| `MISTRAL_VIBE_BASE` | `https://api.mistral.ai/v1` | API base URL; the capture proxy takes it over | At provider registration |
| `MISTRAL_VIBE_VERSION` | `3.2.0` | Version claimed in the user agent and in `metadata` | When the module loads |
| `MISTRAL_VIBE_TENANT` | `~/.omp/mistral-vibe-tenant.json` | Tenant cache path | Every read and write |
| `MISTRAL_VIBE_QUOTA` | `~/.omp/mistral-vibe-quota.json` | Quota cache path | Every read and write |
| `MISTRAL_VIBE_PRIVACY` | unset (full) | `strict` drops `os`, `arch`, `os_version` and `terminal_emulator` from the metadata and keeps the billing fields | Every request |
| `MISTRAL_VIBE_HTTP_TIMEOUT_MS` | `15000` | Deadline for one outbound request; bounds login, refresh, quota, tenant discovery and doctor probes | Every outbound call |
| `VIBE_CLI_OIDC_ISSUER` | `https://auth.mistral.ai` | OIDC issuer for discovery, device grant and refresh | Sign-in and refresh |
| `VIBE_CLI_OIDC_CLIENT_ID` | The CLI's public client (B-8) | Device-grant client id | Sign-in and refresh |
| `VIBE_CLI_OIDC_AUDIENCE` | `https://api.mistral.ai` | Requested audience | Sign-in |
| `VIBE_CLI_OIDC_SCOPE` | `openid offline_access email profile` | Requested scope; dropping `offline_access` removes the refresh token | Sign-in |
| `VIBE_CLI_OIDC_ORGANIZATION_ID` | unset | Prefer a workspace in this organization at sign-in | Sign-in |
| `VIBE_CLI_OIDC_WORKSPACE_ID` | unset | Bill this workspace at sign-in | Sign-in |

Capture-proxy variables are listed once in
[capture-proxy.md](capture-proxy.md#environment-variables).

A timeout lower than a slow tenant lookup needs makes sign-in fail with a
timeout message; the default is generous enough for a cold connection.

## Platform notes

| Platform | Paths | Shells | Notes |
|---|---|---|---|
| Windows | `%USERPROFILE%\.omp\` in PowerShell and cmd; `$HOME/.omp/` in Git Bash and WSL | PowerShell, cmd, Git Bash | The cache files are requested with mode `0600`, which NTFS treats as advisory; access follows the profile directory's ACL. Paths with spaces need quoting. |
| macOS | `$HOME/.omp/` | zsh (default), bash | Same layout as Linux; `omp` must be on `PATH` |
| Linux | `$HOME/.omp/` | sh, bash, zsh | `0600` is enforced. Install `sqlite3` if the credential-block query in [diagnostics.md](diagnostics.md#credential-blocks) is needed |

All commands in this guide run from the checkout with a relative path, so they
work unchanged on every platform. A path containing spaces must be quoted; the
dot form avoids the issue.

## Troubleshooting

| Symptom | First check | Detail |
|---|---|---|
| `omp models` has no `mistral-vibe` group | `omp plugin list` and the working directory of `omp plugin link` | Re-link from the checkout, restart |
| `/mistral-vibe` is an unknown command | Same as above | The command ships with the extension |
| `/login` lists no **Mistral Vibe** | `omp plugin doctor` | The provider is registered by the same extension |
| Turns answer `401` right after upgrading | Whether a credential exists under `mistral-vibe` | The old `vibe` row is unread; sign in once (O-15) |
| Sign-in fails at workspace discovery | The HTTP code in the message | [diagnostics.md](diagnostics.md#authentication-and-billing-failures) |
| Turns answer `401` with a fresh credential | Whether the tenant cache exists | [diagnostics.md](diagnostics.md#authentication-and-billing-failures) |
| Turns answer `402` | Whether the request carries the Vibe client shape | [diagnostics.md](diagnostics.md#authentication-and-billing-failures) |
| `No API key found for mistral-vibe` | OMP's credential block for the provider | [diagnostics.md](diagnostics.md#credential-blocks) |
| `doctor` reports `unreachable` | The network, a proxy, and the 15 s deadline | [diagnostics.md](diagnostics.md#timeouts) |
| The model detail says "free" | The `cost` rates of that id | [diagnostics.md](diagnostics.md#model-catalogue-problems) |
| Thinking text is missing | `compat.mistralReasoningContentParts` and the level | [diagnostics.md](diagnostics.md#model-catalogue-problems) |

Prices, context windows and the reasoning ladders are documented in
[../pricing.md](../pricing.md) and [../reasoning.md](../reasoning.md); the OMP
surface this provider depends on is in
[../omp/compatibility.md](../omp/compatibility.md).
