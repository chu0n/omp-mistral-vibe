# User guide

This page covers daily use of the `mistral-vibe` provider after sign-in: the command, the status bar, configuration, model and thinking choices, privacy controls, and common tasks. Installation and sign-in are in [getting-started.md](getting-started.md).

## Commands

`/mistral-vibe` is the provider's only command. It reports the seat meter, the provider wiring, or a connectivity check. It never prints the credential.

| Input | Result |
|---|---|
| `/mistral-vibe` | Same as `status`. |
| `/mistral-vibe status` | The status table: provider, endpoint, both meters, reset date, session prefix, metadata mode, thinking note. Paints the status bar on a live read. |
| `/mistral-vibe quota` | The seat meter line. Paints the status bar on a live read. |
| `/mistral-vibe doctor` | Endpoint, credential presence, two probe results, session prefix. |
| `/mistral-vibe display` | The saved form, the context setting, a `MISTRAL_VIBE_STATUS` or `MISTRAL_VIBE_CONTEXT` pin when set, and a preview line. |
| `/mistral-vibe display <mode>` | `mode` is `text`, `bar`, or `off`; switches or hides the status row. |
| `/mistral-vibe display ctx <state>` | `state` is `on` or `off`; shows or hides the `ctx tokens/window` suffix. |

Arguments are trimmed and compared exactly, so a verb is case-sensitive and carries no extra words. An unrecognised verb returns:

```text
Unknown mistral-vibe argument: <verb>. Try `quota`, `status`, `display` or `doctor`.
```

The wordmark from `assets/` is printed above `status`, `quota`, and `doctor`. Control verbs stay plain so the art does not interfere.

### The status table

| Field | Meaning |
|---|---|
| `Provider` | `mistral-vibe`, the active roster count, where that roster came from (`live`, `live, cached`, `live, empty`, `cached live roster`, `reviewed fallback`, `catalogue auth rejected`, `no credential`, `discovery not run`), and the discovery detail. |
| `Endpoint` | The active API base. |
| `Billing` | The Vibe seat: percentage used, amount used, and budget. |
| `API budget` | The API allowance and its cap. This is a guard, not a target. |
| `Resets` | The seat reset date, date only. The API meter carries no timestamp in the payload. |
| `Session` | The first eight characters of the OMP session id. |
| `Metadata` | `CLI parity (os, arch, terminal)` or `strict (no machine fields)`. |
| `Thinking` | A constant note; the real ladders are per model. |

The `API budget` row must stay flat while turns run on the seat. Movement means the request shape drifted to the API allowance and needs investigation, not a new plan.

### The quota line

```text
$<used>/$<budget> (<percent>% used) | Resets on <YYYY/MM/DD>
```

- `<used>` is `budget × usedPercent ÷ 100`.
- `<percent>` has exactly two decimals.
- The currency comes from the meter, formatted with a fixed `en-US` locale and a narrow symbol.
- A missing reset timestamp prints `unknown`.
- A cached reading older than 30 minutes adds `Measured <n> minutes ago; run /mistral-vibe quota to refresh.`
- With no selected report, the command prints `Vibe seat meters unknown: check /login (Mistral Vibe) and OMP's usage refresh policy.`

When the host usage service exists, its empty or failed report is authoritative:
the command does not fetch directly or revive a disk reading. A host without
that service may read only a cache matching the selected credential and
workspace. Without a selected credential, no meter is shown. Each credential
lookup and host report read has a two-second display deadline; timeout clears
the row and a late result cannot repaint it.

## The status bar

The provider paints a thin custom row at session start, after turns, and on commands, using only the selected credential's native usage report. OMP owns cache freshness and request sharing; no independent ten-minute network timer remains.

| Form | Row |
|---|---|
| `text` | `● <icon> Mistral Vibe: <percent>% ($<used>/$<budget>)` |
| `bar` | `● <icon> Mistral Vibe: <ten-cell bar> <percent>%` with an optional `· ctx <tokens>/<window>` suffix |
| Narrow terminal | One battery cell, the percentage, and compact totals |
| `off` | No row |

- The leading `●` is accent while the meters are under 30 minutes old and becomes `○` when the cache is older.
- The ten-cell bar fills with accent blocks and leaves muted cells; it collapses to a single bottom-filled cell under 80 columns.
- With confirmed pay-as-you-go off, the narrow battery uses accent below 75%, warning from 75%, and error from 90%. Confirmed PAYG stays accent. Unknown PAYG uses a neutral bar and appends `· PAYG ?` in both text and bar modes; it does not imply an enforced cap.
- The default icon is a fox glyph. Set `MISTRAL_VIBE_ICON` to any glyph your font renders in one color, or `-` to hide it.
- The `ctx` suffix comes from OMP's context usage and is off by default because OMP's footer already reports context.

Preferences are saved in `~/.omp/mistral-vibe-ui.json` with mode `0600`. Change the path with `MISTRAL_VIBE_UI`. A matching environment variable pins the effective value, and `/mistral-vibe display` names a pin from `MISTRAL_VIBE_STATUS` or `MISTRAL_VIBE_CONTEXT`:

| Setting | Chosen by | Environment override |
|---|---|---|
| Form | `/mistral-vibe display text`, `bar`, or `off` | `MISTRAL_VIBE_STATUS` |
| Context suffix | `/mistral-vibe display ctx on` or `display ctx off` | `MISTRAL_VIBE_CONTEXT` |
| Bar width | Width of the terminal | `MISTRAL_VIBE_BAR` (`full` or `mini`) |

`display off` hides the row; it does not disable OMP's native usage service or delete metadata. Matching credential invalidation and shutdown reject late repaint. Idle logout has no immediate removal event: the next normal read without a credential clears the row.

## Configuration

There is no required environment variable. Defaults target the public Mistral API and the public CLI client.

| Variable | Default | Effect |
|---|---|---|
| `MISTRAL_VIBE_BASE` | `https://api.mistral.ai/v1` | API base. Read when the provider registers, so a change needs a restart. Use a proxy's `/v1` URL to capture traffic. |
| `MISTRAL_VIBE_CONSOLE` | `https://console.mistral.ai` | Browser sign-in console origin. Must be an `http(s)` origin without a path; read at sign-in and preselected in the sign-in-target prompt, which can override it. |
| `MISTRAL_VIBE_METHOD` | unset | `browser`, `api_key`, or `device_code`; skips the method question and asks for the warning alone. |
| `MISTRAL_VIBE_VERSION` | `3.2.1` | Version claimed in the request metadata and user agent. |
| `MISTRAL_VIBE_PRIVACY` | unset | `strict` drops the four machine fields and keeps the billing block. |
| `MISTRAL_VIBE_HTTP_TIMEOUT_MS` | `15000` | Deadline for one outbound request the provider makes itself. |
| `MISTRAL_VIBE_TENANT` | Active OMP agent directory | Tenant metadata filename prefix; an identity suffix isolates profile, endpoint, and credential. |
| `MISTRAL_VIBE_QUOTA` | Active OMP agent directory | Meter metadata filename prefix; identity also includes organization/workspace. Old unbound caches are ignored, not migrated. |
| `MISTRAL_VIBE_UI` | `~/.omp/mistral-vibe-ui.json` | Status-bar preference path. |
| `MISTRAL_VIBE_STATUS` | unset | `text`, `bar`, or `off`; pins the form over the saved choice. |
| `MISTRAL_VIBE_CONTEXT` | unset | `on` or `off`; pins the context suffix. |
| `MISTRAL_VIBE_BAR` | unset | `full` or `mini`; overrides the width-based bar. |
| `MISTRAL_VIBE_ICON` | fox glyph | Glyph before the label; `-` hides it. |
| `VIBE_CLI_OIDC_ISSUER` | `https://auth.mistral.ai` | OIDC issuer for the experimental device-grant fallback. |
| `VIBE_CLI_OIDC_CLIENT_ID` | the CLI's public client | Device-grant and refresh client id for that fallback. |
| `VIBE_CLI_OIDC_AUDIENCE` | `https://api.mistral.ai` | Requested audience. |
| `VIBE_CLI_OIDC_SCOPE` | `openid offline_access email profile` | Requested scope. Dropping `offline_access` removes the refresh token. |
| `VIBE_CLI_OIDC_ORGANIZATION_ID` | unset | Prefer a workspace in this organization at sign-in. |
| `VIBE_CLI_OIDC_WORKSPACE_ID` | unset | Bill this workspace at sign-in. |

Two rules explain most surprises:

- `MISTRAL_VIBE_BASE` is fixed when the provider registers. Change it, then restart OMP. A new sign-in does not need a restart; the provider picks up the tenant on the next turn.
- Environment pins win over the saved choice: `MISTRAL_VIBE_STATUS` overrides `/mistral-vibe display`, `MISTRAL_VIBE_CONTEXT` overrides `display ctx`, and `MISTRAL_VIBE_BAR` overrides the terminal-width choice.

The OIDC overrides apply only to the experimental device grant; they move the device code and refresh traffic. Leave them unset outside a test.

## Models and thinking

The provider publishes the seat's current models under the `mistral-vibe/`
prefix. Membership comes from the seat at discovery time, not from a fixed list:
a model the seat withdraws stops appearing, and a new one appears without a
plugin release. Reviewed rows add prices, display names, and output policy.
List them with:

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

The table lists the reviewed ids. An id the seat returns outside it is listed
too, with the vendor's own context and ladder, zero rates, and a 16k local
budget, but sends no wire cap; stock OMP renders that zero card as unknown pricing rather than free. A
401 or a successful empty roster leaves no models; a network or parse failure
falls back to the last roster for the same
profile, endpoint, credential, and tenant, or to the reviewed rows labelled as
fallback. [docs/models.md](models.md) owns the rules.

`mistral-medium-latest` is labelled deprecated in the seat catalogue. Its wire ladder also accepts `none`, which is the disabled state rather than a picker level.

Thinking follows the level selected in OMP's picker. If a level is requested that a model does not accept, the provider sends the highest accepted value at or below the request instead of failing the turn. For example, `max` on Large 4 becomes `high`, and `medium` on a GLM model becomes `low`.

`off` is a separate OMP control:

- On Medium 3.5 and DeepSeek V4.1 Flash, it sends `reasoning_effort: "none"`.
- On Large 4 and the three GLM models, it omits the field and the vendor default applies. Large 4's default is `high`, so `off` does not guarantee a non-reasoning turn there.

Thinking text arrives as typed content parts and renders only when OMP's `mistralReasoningContentParts` compatibility is present. The provider sets it on every model; OMP `18.14.0` or newer is required. If the answer arrives without thinking, see [diagnostics.md](diagnostics.md).

Prices are Mistral's public list rates for the same tokens on the API. The seat bills as a subscription, so OMP's spend display is an estimate of equivalent usage, not an invoice. The free-tier id is the only one with zero rates; stock OMP shows that zero card as unknown pricing, so zero rates are not a way to claim a label. The full table is in [models.md](models.md).

## Privacy

The provider sends what the Vibe CLI sends, derived from the running host:

| Data | Default | `MISTRAL_VIBE_PRIVACY=strict` |
|---|---|---|
| Bearer token and tenant headers | Sent | Sent |
| `user-agent`, `x-affinity`, `prompt_cache_key` | Sent | Sent |
| Billing metadata: `client_name`, `call_source`, `call_type`, `session_id`, `message_id`, `host_kind` | Sent | Sent |
| Machine fields: `os`, `arch`, `os_version`, `terminal_emulator` | Sent | Dropped |
| Prompt, tool definitions, model id | Sent | Sent |

Strict mode is a fingerprint control, not an anonymity control. The session id, the workspace, and the conversation still reach Mistral. The billing block stays because removing it would move the turn to the API allowance; the metadata is billing data, not telemetry.

The provider sends no telemetry of its own. Its traffic goes only to the configured API base, the console sign-in origin (`MISTRAL_VIBE_CONSOLE`, default `console.mistral.ai`), and, for the experimental device-grant fallback, the OIDC issuer. `MISTRAL_VIBE_BASE` moves the API base for turns, budget reads, model discovery, and workspace discovery, so point it only at a trusted host. Browser sign-in does not follow that override.

Credentials live in OMP's credential store. The tenant, meter, and status-bar caches are written with mode `0600` and contain no token. `MISTRAL_VIBE_PRIVACY` does not change the proxy; the proxy has its own `--privacy` flag. See [SECURITY.md](../SECURITY.md) and [billing.md](billing.md).

## Common tasks

| Task | Do this |
|---|---|
| Check the remaining seat budget | `/mistral-vibe quota` |
| See the seat meter and the API-allowance guard together | `/mistral-vibe status` |
| Switch the status bar to a progress bar | `/mistral-vibe display bar` |
| Hide the status row | `/mistral-vibe display off` |
| Add or remove the context fraction | `/mistral-vibe display ctx on` or `display ctx off` |
| Change model | `/model mistral-vibe/<wire id>`, or use the model picker |
| Run one prompt without the TUI | `omp -p 'reply ok' --model mistral-vibe/mistral-large-4-0` |
| Set a thinking level for one run | `omp --thinking=high -p 'reply ok' --model mistral-vibe/mistral-large-4-0` |
| Turn thinking off | Pick `off` in OMP; on Large 4 the model still reasons at its default |
| Switch from an API key to the browser flow | `/logout`, then `/login`; OMP hides a signed-in provider, and the new sign-in replaces the one credential |
| Bill a different workspace | Pick it in the browser during `/login`; only the device-grant fallback reads `VIBE_CLI_OIDC_WORKSPACE_ID` |
| Fall back to the OIDC device grant | `MISTRAL_VIBE_METHOD=device_code omp login mistral-vibe`; it is experimental |
| Use the seat from another client | Run the standalone proxy; see [proxy/README.md](../proxy/README.md) |
| Check the loaded version | `omp plugin list`, or `omp --version` for OMP |

## Troubleshooting pointers

| Symptom | First action | Page |
|---|---|---|
| `No models matching "mistral-vibe"` before sign-in | Sign in; the provider is hidden until a credential exists. | [getting-started.md](getting-started.md) |
| The model group is still missing after sign-in | Re-link the checkout and start a new session. | [getting-started.md](getting-started.md) |
| `/mistral-vibe` is an unknown command | The extension is not loaded; re-link and restart. | [getting-started.md](getting-started.md) |
| `401 Invalid API Key` on a turn | Check the credential and the tenant cache; sign in again if needed. | [diagnostics.md](diagnostics.md) |
| `402` on a turn | The API allowance is spent, the seat is spent, or another billing condition applies. Read both meters. | [billing.md](billing.md), [diagnostics.md](diagnostics.md) |
| The `API budget` row moves while the seat stays flat | Treat it as request-shape drift. | [billing.md](billing.md) |
| `No API key found for mistral-vibe` | Wait for OMP's five-minute block to clear, or sign in again if it persists. | [diagnostics.md](diagnostics.md) |
| `doctor` reports `unreachable` | Check the network, a local proxy, and the 15-second deadline. | [diagnostics.md](diagnostics.md) |
| Thinking text is missing | Check the chosen level and OMP's typed-thinking support. | [models.md](models.md), [diagnostics.md](diagnostics.md) |
| A paid model shows as free | Stock OMP renders a zero-rate extension card as unknown, not free; a reviewed zero row is the free tier, not a paid id | Check the reviewed row rather than the label. | [models.md](models.md) |
| A model vanished from the picker | The seat omitted it from a successful live roster | Expected; verify with `/mistral-vibe status`. | [models.md](models.md) |
| A new live id shows unknown pricing | No reviewed row exists yet, so the rate card is zero | Add a reviewed row if the vendor publishes prices; stock cannot label it free or unknown per row. | [omp.md](omp.md#catalogue-limits-on-stock-omp) |
| A turn stalls or is slow | Compare the gap profile and OMP's stream watchdog. | [diagnostics.md](diagnostics.md) |

For the request contract, component map, or OMP extension surface, continue with [protocol.md](protocol.md), [architecture.md](architecture.md), or [omp.md](omp.md).
