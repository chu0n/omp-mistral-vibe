# The /mistral-vibe command

`/mistral-vibe` is the provider's single command. It reports the Vibe seat
meters, the provider wiring, or a one-shot connectivity check. It never prints
the credential. `quota` and `status` read the meters live through OMP's
credential registry; `doctor` probes the API endpoints directly.

The command is registered by `extensions/index.ts` under the name
`mistral-vibe`; its description reads "Vibe status: status | quota | display
[text|bar|off|ctx] | doctor".

## Invocation

| Input | Result |
|---|---|
| `/mistral-vibe` | Same as `status` |
| `/mistral-vibe status` | The aligned status table |
| `/mistral-vibe quota` | The seat meter line, and a repaint of the status bar |
| `/mistral-vibe doctor` | Four lines: endpoint, credential, two probe results, session |
| `/mistral-vibe display` | The current status form and a preview line |
| `/mistral-vibe display text` / `display bar` / `display off` | Saves the form or hides the row; repaints or clears it |
| `/mistral-vibe display ctx on` / `display ctx off` | Adds or removes the context suffix |
| `/mistral-vibe <anything else>` | The unknown-argument message shown below |

An unrecognised verb produces:

```
Unknown mistral-vibe argument: <verb>. Try `quota`, `status`, `display` or `doctor`.
```

Arguments are trimmed and then compared exactly, so the verb is case-sensitive
and carries no extra words: `/mistral-vibe status extra` reports the whole
string `status extra` as an unknown argument. A recognised verb notifies the
TUI when `ctx.hasUI` is true and always returns the same text, which is what the
test suite reads.

The wordmark in `assets/mistral-logo.txt` is prepended to the output of the
default `status` path, `quota`, and `doctor`. Control verbs (`display` and its
sub-modes) stay plain text.

Commands also run without a TUI: OMP's RPC mode accepts a `prompt` message whose
text is the command, the handler runs, and no model request is made (O-19). That
is how a script can query `doctor` without opening a session.

The command registers `getArgumentCompletions`, so the TUI lists `status`,
`quota`, `display`, and `doctor` with a description each, then `text`, `bar`,
`off`, and `ctx`, then `on`/`off`. OMP has no extension-level placeholder field;
the description carries the verb list instead (O-23).

## Verbs

| Verb | Reads the network | Reads the credential | Writes the quota cache | Paints the status bar |
|---|---|---|---|---|
| `status` (default) | Yes, live; falls back to cache | Yes, through OMP's registry | On a live read | On a live read |
| `quota` | Same live read as `status` | Yes | On a live read | On a live read |
| `doctor` | Two `GET`s, no chat call | Yes, sent as a bearer | No | No |
| `display` | Reads live meters for the preview | Yes | On a live read | Yes |
| `display text` / `display bar` / `display off` | Reads live meters for text/bar | Yes | On a live read | Yes or clears |
| `display ctx on` / `display ctx off` | No | No | No | Repaints from cache |

The credential is fetched with
`ctx.modelRegistry.getApiKeyForProvider("mistral-vibe")` (O-10). No verb prints
it, and neither the quota line nor the doctor output contains any part of it.

## Default and `quota`

### Output

```
$<used>/$<budget> (<percent>% used) | Resets on <date>
```

| Placeholder | Value | Formatting |
|---|---|---|
| `<used>` | `budget × usedPercent ÷ 100` | Currency, fixed `en-US` locale, `narrowSymbol` |
| `<budget>` | `vibe_budget.initial_budget` | Same currency format |
| `<percent>` | `vibe_budget.usage_percentage` | Two decimals |
| `<date>` | `vibe_budget.reset_at`, first 10 characters | `YYYY/MM/DD`; `unknown` when the field is absent |

The locale is pinned to `en-US` and the currency comes from the meter, so the
line reads the same on every machine: `$22.28` for USD, the meter's own symbol
for another currency, always with a dot decimal separator.

Two optional lines can replace or follow it:

```
Vibe seat meters unknown: run /login (Mistral Vibe). They refresh at sign-in and on every token refresh.
```

```
Measured <n> minutes ago; run /mistral-vibe quota to refresh.
```

The first appears when there is no live read and no readable cache. The second
is appended when the meters come from a cache older than 30 minutes, which
happens when the live read fails throughout a long session.

### The status-bar meter

When the host has a UI, a successful read also paints OMP's persistent status
area, keyed `mistral-vibe` (O-18, O-22). Preferences are saved in
`~/.omp/mistral-vibe-ui.json` (override with `MISTRAL_VIBE_UI`): `mode` is
`text`, `bar`, or `off`; `context` is a boolean, off by default because OMP's
footer already reports context. `MISTRAL_VIBE_STATUS` and
`MISTRAL_VIBE_CONTEXT` pin each value and win over the file.

Text form:

```
● 🦊 Mistral Vibe: <percent>% ($<used>/$<budget>)
```

Bar form, ten cells: accent `█▏▎▍▌▋▊▉` for used, muted `░` for unused:

```
● 🦊 Mistral Vibe: █▏░░░░░░░░ <percent>% [· ctx <tokens>/<window>]
```

Under 80 columns it collapses to Vibe's compact battery cell plus compact money
totals:

```
● 🦊 Mistral Vibe: ▁ <percent>% <$used>/$<budget>
● 🦊 Mistral Vibe: ▄ <percent>% <$used>/$<budget>
● 🦊 Mistral Vibe: █ <percent>% <$used>/$<budget>
```

The glyph fills from the bottom with `▁▂▃▄▅▆▇█`, rounded but never empty above
0% and never full before 100%, as Vibe's `level()` gauge does. The unfilled top
is painted with OMP's `borderMuted`, which stays gray on both the dark and light
themes; `selectedBg` is nearly white on light and `statusLineBg` is the row
itself. The fill is accent below 75%, warning from 75%, and error from 90%;
`PAYG` accounts stay accent because usage past 100% is billed instead of paused.

Set `MISTRAL_VIBE_BAR=full|mini` to override the width choice. `display off`
clears the row. `●` is the "fresh" indicator (accent, under 30 minutes); it
becomes `○` in the dim color when the cache is older. The fox is the provider
mark; set `MISTRAL_VIBE_ICON` to a glyph your font renders in one color, or `-`
to hide it. The context suffix comes from `ctx.getContextUsage()`; `display ctx`
toggles it.

Three paths paint it: the `session_start` hook, immediately and then every
600 000 ms through a timer OMP manages; `turn_end`, from the cached meters, so
the context figure follows the transcript; and any `quota`, `status`, or
`display` invocation whose live read returns meters. The `session_shutdown` hook
clears the timer, so it cannot outlive the session.

The timer belongs to the session, not to the extension: an extension cannot
write OMP settings or start a background process (O-13, O-18). If the live read
fails, the last meter stays on screen; nothing is cleared on failure.

### Where the data comes from

| Step | Source |
|---|---|
| Credential | OMP's provider registry for `mistral-vibe` |
| Tenant | `~/.omp/mistral-vibe-tenant.json`, through `readTenant()` |
| Live meters | `GET {base}/billing/budget` with the id token and both tenant headers (B-1, B-2) |
| Cache | `~/.omp/mistral-vibe-quota.json`, written on every successful read |
| Base URL | `planBaseUrl()`, that is `MISTRAL_VIBE_BASE` or `https://api.mistral.ai/v1` |

The live read also stores `api_budget.usage_percentage` and
`api_budget.initial_budget` in the same cache; `status` is what displays them.
Both allowances reset on the first of the month, but only the seat meter carries
`reset_at` in the budget payload (B-12), which is why the quota line names a
reset date and the API-allowance line does not.

### Failure behavior

| Situation | Result |
|---|---|
| No credential stored | Cache line if present, otherwise the "unknown" message |
| Credential present but no tenant cache | The read still runs; tenant headers are added only when the cache has them (an API key does not need them) |
| Budget endpoint answers non-2xx | Cache line or the "unknown" message; nothing is printed about the failure |
| Budget endpoint unreachable or past the 15 s deadline | Same as above |
| `200` without `vibe_budget.usage_percentage` | Same as above |
| Cache file missing, unreadable or without `usedPercent`/`fetchedAt` | The "unknown" message |

The verb never fails. A stale or absent meter is reported in text, not as an
error, because a meter read must not break a session.

## `status`

### Output

```text
Mistral Vibe · status
┌────────────┬───────────────────────────────────────────┐
│ Provider   │ mistral-vibe · <count> models              │
│ Endpoint   │ <base URL>                                 │
│ Billing    │ Vibe plan · <percent>% used · <used> / <budget> │
│ API budget │ <percent>% used · <budget> cap             │
│ Resets     │ <date>                                    │
│ Session    │ <session id prefix>                       │
│ Metadata   │ <privacy mode>                            │
│ Thinking   │ per-model ladder                          │
└────────────┴───────────────────────────────────────────┘
```

The table is built by `table(rows)`: one tuple per field, widths measured from
the rows, no dependency. A new field is one tuple.

| Field | Source |
|---|---|
| `Provider` | `mistral-vibe` and `PLAN_MODEL_COUNT`, the length of `CATALOG` |
| `Endpoint` | `planBaseUrl()` |
| `Billing` | The same live-then-cache read as `quota` |
| `API budget` | `api_budget` from the same cache; `unknown` when absent |
| `Resets` | `vibe_budget.reset_at`, date only |
| `Session` | The first eight characters of OMP's session id |
| `Metadata` | `strict (no machine fields)` or `CLI parity (os, arch, terminal)` |
| `Thinking` | A constant; the ladders are in `CATALOG` |

When no meter is available, `Billing` reads `unknown — run /login`, `API budget`
and `Resets` read `unknown`.

The API-allowance row is the drift guard. It should stay flat while turns are
billed to the seat (B-3, B-4); movement means the request shape no longer
selects the seat.

### Failure behavior

`status` shares the quota read, so the failure table above applies to `Billing`,
`API budget`, and `Resets`. The other rows cannot fail: the endpoint is an
environment lookup, and the session id is read inside a `try` that falls back to
the provider's per-process UUID.

## `doctor`

### Output

```
Endpoint <base URL>
Credential present
Billing HTTP <code><reason> | Models HTTP <code><reason>
Session <session id prefix>
```

`Credential` reads `missing — run /login` when the registry returns nothing.
`Session` is the same eight-character prefix as in `status`.

A non-2xx answer appends a short reason in parentheses, at most 80 characters:
the JSON `detail`, `message` or `error`, an array of `msg` values joined with
`; `, an HTML body collapsed to `(upstream error page)`, or the first 80
characters of a plain-text body with whitespace collapsed.

```
Billing HTTP 401 (Invalid API Key) | Models HTTP 401 (Invalid API Key)
```

A `520` is special-cased before any body is read and prints
`HTTP 520 (Cloudflare outage)` with no reason.

### The probes

Two requests run concurrently, both with `accept: application/json`, the cached
tenant headers, `authorization: Bearer <id token>` when a credential exists, and
the plugin's request deadline (15 s by default, `MISTRAL_VIBE_HTTP_TIMEOUT_MS`).

| Probe | Request | Evidence it produces |
|---|---|---|
| Billing | `GET {base}/billing/budget` | The credential is accepted and the meters are readable |
| Models | `GET {base}/models` | The credential is accepted for the catalogue route |

Neither probe sends a body, a `user-agent` override, `x-affinity` or the
metadata block, so neither is a chat request and neither can prove which
allowance a turn would bill. That question is answered by reading the meters
before and after a turn; see [../billing.md](../billing.md).

### Reading the codes

| Output | Meaning on these probes | Action |
|---|---|---|
| `HTTP 200` | Reachable, credential accepted | None |
| `HTTP 401 (…)` | The bearer was rejected: expired or invalid id token, or the tenant headers were missing (B-2) | `/login`; check the tenant cache |
| `HTTP 402 (…)` | The API allowance is exhausted (B-3) | Verify the request shape; see [diagnostics.md](diagnostics.md) |
| `HTTP 404 (…)` | The path does not exist at this base URL | `MISTRAL_VIBE_BASE` must end in `/v1`; the capture proxy has no budget route |
| `HTTP 422 (…)` | A body field was rejected (P-3) | These probes send no body, so the base URL is not the Mistral API |
| `HTTP 429 (…)` | Throttled | Retry later; no ledger entry for this code |
| `HTTP 5xx (…)` | Upstream failure | Retry, then read [diagnostics.md](diagnostics.md) |
| `HTTP 520 (Cloudflare outage)` | Cloudflare could not reach the origin | Wait for recovery; a 520 on the token endpoint can cost a re-login (B-10, B-11) |
| `unreachable` | The `fetch` threw: DNS, TLS, a stopped proxy, or the request deadline | Check the network, the proxy, and `MISTRAL_VIBE_BASE` |

`402` has been measured on chat completions, not on these two `GET`s, and the
ledger records no probe returning it. Treat a `402` here as the same allowance
signal and check the request shape; Q-2 covers the broader seat/API question.

### What it does not test

- No chat completion, so no proof of the seat bucket.
- No explicit refresh: the probe sends whatever token the registry returns, so
  an expired token reads as `401` instead of being renewed first.
- No measured latency: a `200` says the route answers, not that a stream is
  healthy.

### Failure behavior

| Situation | Result |
|---|---|
| No credential | `Credential missing — run /login`; the probes still run unauthenticated and normally read `401` |
| Registry lookup throws | Treated as missing (`catch` returns `undefined`) |
| One probe fails, the other answers | The two results are independent; only the failing side shows the failure |
| Both probes fail to connect | `Billing unreachable` and `Models unreachable`, one per side |
| A probe exceeds the deadline | `unreachable`; the wait is bounded by `MISTRAL_VIBE_HTTP_TIMEOUT_MS` |
| Session read throws | Falls back to the provider's per-process UUID |

## Format invariants

The shapes above are stable enough to parse.

| Invariant | Holds |
|---|---|
| One meter per line, fields separated by a vertical bar | Yes |
| Percent with exactly two decimals | Yes |
| Currency, grouping and decimal separator | Yes: locale pinned to `en-US` |
| Reset date as `YYYY/MM/DD` | Yes, when the endpoint supplies it, which is the seat meter only (B-12) |
| Model count on the `Provider` row | Yes: derived from `PLAN_MODEL_COUNT` |

## Implementation map

All symbols are in `extensions/index.ts` unless stated otherwise. The quota,
tenant, base-URL and HTTP-deadline helpers live in `extensions/lib/plan.ts` and
`extensions/lib/http.ts`; `privacyMode` lives in `extensions/lib/request.ts`;
`PLAN_MODEL_COUNT`, `PLAN_PROVIDER_ID` and `PLAN_API_KEY_PROVIDER_ID` live in
`extensions/lib/provider.ts`.

| Symbol | Role |
|---|---|
| `default export` | Registers both OAuth rows, the `before_provider_request` hook, the two session hooks and the command |
| `CommandContext` | The subset of OMP's command context the handler uses: `cwd`, `hasUI`, `ui.notify`, `modelRegistry`, `sessionManager` |
| `SessionContext` | The context the status-bar hooks use: `hasUI`, `ui.setStatus`, `setInterval`, `clearTimer` |
| `sessionIdOf` | Session id for the request hook, with a fallback to `planSessionId()` |
| `sessionOf` | Session id for `status` and `doctor`, same fallback |
| `liveQuota` | Reads the credential, calls `refreshQuota`, falls back to `readQuota` |
| `quotaLine` | Formats the meter line, the "unknown" message and the staleness suffix |
| `quotaFormatter` | The fixed `en-US` currency format with `narrowSymbol` |
| `quotaStatus` | The compact status-bar string |
| `paintStatus` | Calls `ctx.ui.setStatus("mistral-vibe", …)` when the host exposes it |
| `statusText` | Builds the `status` table rows |
| `table` | Measures the two columns and draws the box |
| `doctorText` | Runs both probes and builds the four `doctor` lines |
| `probe` | One `GET`; maps a status to `HTTP <code>`, `HTTP 520 (Cloudflare outage)` or `unreachable` |
| `probeDetail` | Extracts the short reason appended to a failed probe |
| `boundedSignal` | The caller's abort signal plus the request deadline (`extensions/lib/http.ts`) |

## Add a verb

1. Add a branch to the handler in `extensions/index.ts`, next to the `doctor`
   branch, comparing the trimmed argument exactly.
2. Build one string. Call `ctx.ui.notify(text)` only when `ctx.hasUI` is true,
   then return the same text; the tests call the handler directly.
3. Reuse the existing helpers: `liveQuota` for meters, `sessionOf` for the
   session, `probe` for a single request, `planBaseUrl` and `planHeaders` for
   the target. Never read the credential for display; pass it straight to a
   request.
4. If the verb reads meters, call `paintStatus(ctx, quota)` on success so the
   status bar stays current.
5. Keep the failure style: a diagnostic verb explains the failure in the line
   (`unreachable`, `HTTP <code> (reason)`), and a meter verb falls back to the
   cache.
6. Extend the command test in `tests/unit.test.ts`, which registers the plugin
   with stub hooks and calls `registered["mistral-vibe"].handler(...)`.
7. Update the description string and this page, including the argument table.

The result should look like the existing verbs: one string, no throw, no
credential content, and a resolution that a maintainer can trace to a source
line in the implementation map above.
