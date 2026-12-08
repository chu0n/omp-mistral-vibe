# Getting started

This guide installs the provider from npm or from a checkout, verifies that OMP loaded it, signs in with the official browser flow, a pasted Vibe API key, or the experimental device grant, runs a first turn, and confirms that the turn reached the Vibe seat. It ends with logout and uninstall.

The provider registers one model provider, `mistral-vibe`, one login entry with three methods, and one command. It starts no child process, bundles no Python, and opens no local socket.

## Requirements

| Requirement | Detail | Check |
|---|---|---|
| OMP | The tested release is `19.4.4`; newer patch releases share the extension surface, listed in the [compatibility matrix](omp.md). `19.4.8` was rechecked for discovery, the `model_length` stop, the login rows and the status row without a live turn. Typed thinking parts require `18.14.0` or newer. | `omp --version` |
| The plugin | Installed from npm with `omp plugin install omp-mistral-vibe`, or linked from a working tree with `omp plugin link .` | `omp plugin list` |
| A Mistral account with a Vibe plan, or a Vibe API key | The browser flow mints a key tied to the plan; a pasted key must expose a Vibe budget. | The plan or key is available |
| Bun | Runs the test suite and the capture proxy. OMP loads the TypeScript extension itself. | `bun --version` |
| Network access to `https://api.mistral.ai`, the browser console origin (`https://console.mistral.ai` by default), and `https://auth.mistral.ai` | Chat, catalogue, meters, browser sign-in, and the optional device-grant fallback. | `doctor` answers after sign-in |

There is no build step. `package.json` points OMP at `./extensions/index.ts`, and the imports resolve at load time.

## Install

From the registry:

```sh
omp plugin install omp-mistral-vibe
```

Working on the source instead, run the link from inside the checkout:

```sh
cd <checkout>
omp plugin link .
```

A path argument works from any directory (`omp plugin link <checkout>`); the dot form keeps the examples independent of where the checkout lives.

Confirm that OMP recorded the plugin:

```sh
omp plugin list
omp plugin doctor
```

| Check | Expected |
|---|---|
| `omp plugin list` | An entry named `omp-mistral-vibe@<version>` |
| `omp plugin doctor` | A `plugin:omp-mistral-vibe` line and a summary with zero errors |

Start a new OMP session, or restart the running one, so the extension is loaded for `/login` and the model picker.

## Verify the provider

Ask OMP for the provider's models:

```sh
omp models mistral-vibe
```

After sign-in, OMP prints a `mistral-vibe (6)` group with one row per model and the columns `model`, `context`, `max-out`, `thinking`, and `images`. Every row is addressed as `mistral-vibe/<wire id>`. Prices, limits, and the full ladder table are in [models.md](models.md).

Before a credential exists, OMP hides an OAuth provider and the same command prints:

```text
No models matching "mistral-vibe"
```

That is expected, not an installation failure. If the group is still missing after a successful sign-in, OMP did not load the extension: re-run `omp plugin link .` from the checkout and start a new session.

## Sign in

Inside OMP:

```text
/login
```

OMP shows one **Mistral Vibe** entry. Selecting it asks for the account risk first, then for the method: type `yes` at the gate, then `1` for the browser, `2` for an API key, `3` for the device grant.

| Method | What it does | Credential |
|---|---|---|
| **1. Launch browser** (recommended) | Runs Mistral's official console sign-in with PKCE, then exchanges the approval for a long-lived Vibe API key. | The minted key, stored by OMP as an `api_key` credential |
| **2. Use an API key** | Accepts a Vibe key from Code › Vibe CLI. It must expose a Vibe budget. | The key itself, stored by OMP as an `api_key` credential |
| **3. Device code** (experimental) | OIDC device grant for hosts where the browser flow cannot run. Mistral does not document it for third-party clients. | ID token, refresh token, expiry, tenant |

All three store into the same `mistral-vibe` credential. OMP keeps one credential per provider, so switching methods is one `/logout` then `/login`, not a second account.

### The account-risk gate

The sheet asks for the risk first, on its own prompt, before the method list appears:

```text
⚠ Mistral Vibe: use at your own risk
────────────────────────────────────────────
Personal seat, not an API plan. Another harness may look like unexpected
traffic: the account can be limited, suspended, or closed, and usage still
counts against your plan.
Terms: https://legal.mistral.ai/terms
Type "yes" to accept the risk and continue
```

Until the answer is `yes` (case-insensitive and trimmed), the provider opens no browser, starts no sign-in process, and sends no API request. A blank answer or `no` ends the sign-in with `Mistral Vibe sign-in cancelled: risk not accepted`, and no credential is stored. Escape is handled by OMP before the answer reaches the provider, so it closes the sheet with `Login cancelled` instead.

The rule line is only a visual divider. OMP keeps every answered prompt on screen as history, so the gate stays visible above the method menu; it cannot be cleared.

`MISTRAL_VIBE_METHOD` preselects a method for automation, so that path asks for the warning alone and skips the menu.

### Launch browser (recommended)

1. Run `/login` and choose **Mistral Vibe**, or run:

   ```sh
   omp login mistral-vibe
   ```

2. Type **yes** at the gate, then pick the method at the next prompt (Enter is the browser):

   ```text
   Choose your sign in method
   ────────────────────────────────────────────
   1. Launch browser (recommended) — official console sign-in
   2. Use an API key — paste a key you already have
   3. Device code (experimental) — headless fallback, undocumented

   Press Enter for 1, or type 2 or 3.
   ```

3. A second prompt asks where to sign in, the same choice Vibe's wizard shows on its sign-in-target screen. Enter keeps the configured origin (`MISTRAL_VIBE_CONSOLE`, else `https://console.mistral.ai`), `1` forces Mistral AI, and `2` asks for an `http(s)` origin without a path. No request or browser action happens before this answer.

   ```text
   Choose the client to sign in to

   1. Mistral AI (recommended) — Sign in to Mistral AI Studio.
   2. Other — a self-hosted or custom console.

   Press Enter for 1, or type 2.
   ```

4. The provider starts Mistral's official console sign-in: it generates a PKCE verifier, sends its S256 challenge to `POST <console>/api/vibe/sign-in`, and checks that both returned URLs belong to the console origin, with `poll_url` also inside its `/api` path. `<console>` defaults to `https://console.mistral.ai`.
5. OMP opens the approval URL. Sign in with the Mistral account that holds the Vibe plan and approve Vibe access.
6. The provider polls every three seconds until approval. It treats `410` as expired, `denied` as refused, `429` as `Retry-After` (floored at three seconds and capped at thirty), and tolerates two consecutive transient poll failures before giving up.
7. The exchange sends the verifier and the one-time token to the console and returns a long-lived API key. The provider checks the budget endpoint for a `vibe_budget`, clears any stale tenant, and stores the key as an OMP `api_key` credential.

The browser flow talks to `MISTRAL_VIBE_CONSOLE` when set, otherwise `https://console.mistral.ai`. The value must be an `http(s)` origin without a path; the sign-in and poll APIs stay under its `/api` path. The sign-in-target prompt preselects that origin and accepts another one without editing the environment.

OMP's RPC login refuses a prompt that is not the risk gate, so a headless caller keeps the configured origin and never waits for this choice.

| Result | Message |
|---|---|
| Risk not accepted | `Mistral Vibe sign-in cancelled: risk not accepted` |
| Sheet closed | `Login cancelled` |
| Approval expired | `Mistral sign-in expired; run /login again` |
| Approval denied | `Mistral sign-in was denied` |
| Workspace cannot mint a Vibe key | `This Mistral workspace can't be used for Mistral Vibe; sign in again and pick another workspace` |
| Poll endpoint unavailable | `Mistral sign-in status stayed unavailable; run /login again` |
| No Vibe budget | `This browser sign-in returned no confirmed Vibe budget. Refusing to store it because it may bill API credits instead of the Vibe seat.` |

### Use an API key

1. Create a key in Mistral, under Code › Vibe CLI. The sign-in screen prints the page: `https://chat.mistral.ai/code/extensions?focus=key`.
2. Run `/login` and answer **2** (**Use an API key**) at the prompt, or run the terminal command:

   ```sh
   MISTRAL_VIBE_METHOD=api_key omp login mistral-vibe
   ```

3. Paste the key at the `Paste API key` prompt. The TUI masks the field. The terminal command reads from standard input without masking, so its scrollback can retain the pasted line; prefer the TUI on a shared screen.
4. The provider validates the key with `GET /v1/models`, then requires the budget endpoint to return a `vibe_budget`. A key without one is refused:

   ```text
   This key has no confirmed Vibe budget. Refusing to store it because it may bill API credits instead of the Vibe seat.
   ```

   This check is the reason a normal Studio key cannot be stored by mistake: it would authenticate and bill the API allowance.
5. On success, the key is stored in OMP's credential store as an `api_key` credential with no refresh token. The provider's refresh path returns it unchanged and never calls the token endpoint.

Browser and API-key sign-in bind no tenant to the selected key. Another account's tenant is never used. The first successful budget read warms only that identity's meter cache.

### Device code (experimental, unsupported)

This is the OIDC device grant. It is kept for hosts where the console browser flow cannot run; Mistral does not document it for third-party clients. Prefer the browser method.

1. Run `/login` and answer **3** (**Device code**) at the prompt, or run:

   ```sh
   MISTRAL_VIBE_METHOD=device_code omp login mistral-vibe
   ```

2. OMP shows the verification link in the accent color and a code row. Pressing Enter copies the code and opens the browser; approve the request there.
3. The code expires after the server's `expires_in` value, ten minutes when omitted. Polling uses the server's `interval`, five seconds when omitted and never below one second; a `slow_down` answer adds five seconds.
4. On approval, the provider exchanges the device code for an id token and a refresh token, then discovers the billed tenant with `GET /v1/users/me/workspaces?limit=100&offset=0`. It chooses the first workspace unless `VIBE_CLI_OIDC_WORKSPACE_ID` or `VIBE_CLI_OIDC_ORGANIZATION_ID` names another, writes the tenant cache, and reads the meters.

| Result | Message |
|---|---|
| Approval timed out | `Vibe plan sign-in timeout: device approval did not finish in time` |
| Rejected or failed | `Vibe plan sign-in failed: <detail>` |
| No device code | `Vibe plan sign-in failed: device authorization returned no code` |
| Workspace lookup failed | `Vibe workspace discovery failed (HTTP <code>)` |
| No workspace | `Vibe account has no workspace to bill` |
| No refresh token | `Vibe plan sign-in returned no refresh token` |

Every outbound call the provider makes carries a deadline, 15 seconds by default (`MISTRAL_VIBE_HTTP_TIMEOUT_MS`). A dead socket fails the sign-in or the probe instead of holding the session.

### What sign-in stores

| Item | Location | Notes |
|---|---|---|
| The Vibe API key from browser sign-in or manual paste (OMP `api_key` credential) | OMP's credential store, `~/.omp/agent/agent.db` | Long-lived; no refresh. This is the normal state. |
| ID token, refresh token, expiry, tenant (device-grant fallback) | The same credential store | The id token is the bearer; OMP refreshes it before expiry. |
| Organization and workspace ids | Identity-suffixed metadata under the active OMP agent directory | Mode `0600`; bound to profile, endpoint, and credential. |
| Last seat and API meters | Separate identity-suffixed metadata in the same directory | Mode `0600`; additionally workspace-bound; no token. Legacy unbound files are ignored, not migrated. |

The API-key credential is the one to prefer: browser sign-in mints it through the official console flow, and manual sign-in accepts a Vibe key you already own. It has no expiry and needs no tenant headers.

The device-grant fallback keeps an id token that lives about fifteen minutes. Its refresh token is single-use. The extension resolves tenant and convenience quota before the rotating token POST, then attempts that POST once, without automatic replay on `429`, `5xx`, or an ambiguous failure. No asynchronous validation follows rotation. Cancellation during final validation returns no credential or metadata writes. A lost rotation response may still require `/login`.

A credential is keyed by the exact provider id. The current id is `mistral-vibe`; a credential written under an older id, such as `vibe`, is never read and is not migrated. One `/login` after a rename is required.

## First turn

Pick a `mistral-vibe/...` model in the model picker, or select one explicitly:

```text
/model mistral-vibe/mistral-large-4-0
```

Then send a normal turn, or run headless:

```sh
omp -p 'reply ok' --model mistral-vibe/mistral-large-4-0
```

A healthy turn streams a thinking block when the level is not `off`, then the answer, then usage on the closing chunk: `prompt_tokens`, `completion_tokens`, `prompt_tokens_details.cached_tokens`, and `completion_tokens_details.reasoning_tokens`.

Thinking follows the level chosen in OMP's picker. The provider clamps it to a level the model accepts, so a wider picker never produces a rejected request. Reasoning behaviour and the `off` cases are in [user-guide.md](user-guide.md) and [models.md](models.md).

## Verify the seat meter

Read the seat meter:

```text
/mistral-vibe quota
```

```text
$<used>/$<budget> (<percent>% used) | Resets on <date>
```

The amounts are formatted in the meter's own currency with a fixed `en-US` locale, so the line reads the same on every machine. A missing reset date prints `unknown`. A reading older than 30 minutes adds a note that the value came from cache.

The status table shows both allowances:

```text
Mistral Vibe · status
┌────────────┬─────────────────────────────────────────────────┐
│ Provider   │ mistral-vibe · <count> models                   │
│ Endpoint   │ <base URL>                                      │
│ Billing    │ Vibe plan · <percent>% used · <used> / <budget> │
│ API budget │ <percent>% used · <budget> cap                  │
│ Resets     │ <date>                                          │
│ Session    │ <session id prefix>                             │
│ Metadata   │ <privacy mode>                                  │
│ Thinking   │ per-model ladder                                │
└────────────┴─────────────────────────────────────────────────┘
```

`Billing` is the Vibe seat. `API budget` is the guard: it must stay flat while turns run on the seat. If it moves while you are running only seat turns, treat it as request-shape drift; see [diagnostics.md](diagnostics.md).

In an interactive session the provider paints a thin status row at session start, after turns, and on commands from the selected credential's host usage report. No independent ten-minute poll timer remains. Two forms:

```text
● <icon> Mistral Vibe: <percent>% ($<used>/$<budget>)
● <icon> Mistral Vibe: <ten-cell bar> <percent>% [· ctx <tokens>/<window>]
```

The leading `●` means the meters are under 30 minutes old; it becomes `○` after that. The default icon is a fox glyph; set `MISTRAL_VIBE_ICON` to another single-color glyph, or `-` to hide it. Switch or hide the row with `/mistral-vibe display text|bar|off`; the full command reference is in [user-guide.md](user-guide.md).

## Logout

```text
/logout
```

`/logout` removes the stored credential and the ability to start a Vibe turn. Metadata caches and sessions remain, but another identity cannot reuse them. The next normal read with no selected credential clears the meter. Immediate idle-row clearing is not guaranteed: the host's `credential_disabled` event excludes user removal.

## Uninstall

Remove the link, then remove only this plugin's metadata caches in the active profile:

```sh
omp plugin uninstall omp-mistral-vibe
rm -f "<active agent dir>"/mistral-vibe-tenant*.json "<active agent dir>"/mistral-vibe-quota*.json
```

```powershell
omp plugin uninstall omp-mistral-vibe
Remove-Item "<active agent dir>\mistral-vibe-tenant*.json" -ErrorAction SilentlyContinue
Remove-Item "<active agent dir>\mistral-vibe-quota*.json" -ErrorAction SilentlyContinue
```

Replace `<active agent dir>` with the profile's OMP agent directory, or use
your explicit cache prefixes when overridden. Legacy unbound files may also be
removed; the extension does not migrate or read them.

Confirm with `omp plugin list` that the entry is gone.

| Step | Effect |
|---|---|
| `omp plugin uninstall omp-mistral-vibe` | OMP stops loading the provider, the hooks, and the command. |
| Remove the cache files | The next sign-in refreshes the meters; only the device grant rewrites the tenant. |
| `/logout` first, if desired | The credential does not stay in OMP's store after the plugin is gone. |

Two consequences matter during cleanup:

- The credential is independent of the plugin. Uninstalling leaves it in place; re-link the plugin and run `/logout` if it must be removed.
- Deleting a tenant cache does not strip the tenant carried by a stored device credential or its standard organization/project fields. If neither survives and no identity-bound cache exists, tenant recovery may require discovery during refresh or a new sign-in. API-key credentials never need tenant headers.

If `MISTRAL_VIBE_TENANT` or `MISTRAL_VIBE_QUOTA` was set, remove the scoped files matching those filename prefixes instead of the defaults.

## Platform notes

| Platform | Paths | Notes |
|---|---|---|
| Windows | `%USERPROFILE%\.omp\` in PowerShell and cmd; `$HOME/.omp/` in Git Bash and WSL | The cache files are requested with mode `0600`, which NTFS treats as advisory; access follows the profile directory's ACL. Quote paths containing spaces. |
| macOS | `$HOME/.omp/` | Same layout as Linux; `omp` must be on `PATH`. |
| Linux | `$HOME/.omp/` | `0600` is enforced. |

All commands in this guide use the dot form and relative paths, so they work unchanged on every platform.

## Troubleshooting

| Symptom | First check | Detail |
|---|---|---|
| `omp models` has no `mistral-vibe` group | `omp plugin list`; the directory used for `omp plugin link` | Re-link from the checkout and start a new session. |
| `/mistral-vibe` is an unknown command | Same as above | The command ships with the extension. |
| `/login` lists no **Mistral Vibe** | `omp plugin doctor` | The provider is registered by the same extension. |
| Turns answer `401` right after upgrading | Whether a credential exists under `mistral-vibe` | An older `vibe` row is unread; sign in once. |
| `401` with a fresh credential | Whether the tenant cache exists | [diagnostics.md](diagnostics.md) |
| `402` | Whether the request carries the Vibe client shape | [diagnostics.md](diagnostics.md) |
| `No API key found for mistral-vibe` | OMP's credential block for the provider | [diagnostics.md](diagnostics.md) |
| `doctor` reports `unreachable` | The network, a proxy, and the 15-second deadline | [diagnostics.md](diagnostics.md) |
| Thinking text is missing | The chosen level and the typed-thinking compatibility | [diagnostics.md](diagnostics.md) |

Next: [user-guide.md](user-guide.md) for daily use, or [billing.md](billing.md) for the full allowance model.
