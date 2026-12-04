# Handoff

State of `omp-mistral-vibe` at handoff, what is proven, what is deferred, and
what still needs a live check. Read this with [README.md](README.md) and the
[documentation map](docs/README.md).

## Snapshot

| Item | Value |
|---|---|
| Branch | `main`, no remote configured |
| Head | fresh `main`: baseline, provider feature, login/status fix |
| Checks | `bun test` 99 pass / 0 fail; `npm run test:proxy` 65 pass / 0 fail; `omp plugin doctor` 3 ok |
| Links | 0 broken across all Markdown |
| Provider id | `mistral-vibe`; models are `mistral-vibe/<wire id>` |
| OMP state | Every provider credential, session, history row, and log was cleared on the test machine before handoff |

## What is done

- Seat billing shape: the request carries the Vibe client metadata and tenant
  headers, so a turn reaches the Vibe plan instead of the API allowance
  (B-1..B-6, [billing](docs/billing.md)).
- Prices: every non-free model carries real USD-per-million `input`,
  `output`, and `cacheRead` rates (M-2, [pricing](docs/pricing.md)).
- Thinking: per-model effort ladders, clamped per call, with
  `compat.mistralReasoningContentParts` for the typed thinking stream
  (P-22, P-23, [reasoning](docs/reasoning.md)).
- Login: `/login` shows one **Mistral Vibe** group with **Launch browser
  (Recommended)** and **Use an API key** inside it. The browser row keeps the
  device grant (`Enter code:` through `onAuth`, O-16). The key row prints the
  official key page and asks for a Vibe key; the key is stored inside OMP's
  OAuth credential with `mode: "api_key"`, never refreshed, and the request
  shape still bills the Vibe plan (O-24, O-25, B-15, B-16). The key row is an
  OAuth alias (`mistral-vibe-api-key`) with
  `storeCredentialsAs: "mistral-vibe"`. OMP's custom OAuth rows omit
  `loginGroup`; a non-enumerable getter keyed to the two ids supplies it for
  the nested group.
- Status: bare `/mistral-vibe` and `/mistral-vibe status` return the same
  aligned table (provider, endpoint, billing, API budget, reset, session,
  metadata, thinking). `quota` remains the one-line meter.
- Logo: `assets/mistral-logo.txt` is printed above `status`, `quota`, and
  `doctor` output. `display` controls stay plain.
- Auth resilience: 15 s deadline on every outbound call, 400/800 ms retries,
  `Retry-After` honoured and capped, OIDC discovery cached for one hour
  (B-10, B-11).
- Quota: `/mistral-vibe quota` prints
  `$used/$total (x.xx% used) | Resets on yyyy/mm/dd`. The status bar paints
  `● 🦊 Mistral Vibe: …` at session start, after every turn, and every ten
  minutes; `/mistral-vibe display text|bar|off` switches or hides it, and
  `display ctx on|off` toggles the fraction. The bar uses muted `░` for unused
  cells and collapses to one block under 80 columns (O-18, O-22, O-23).
- Proxy: optional standalone OpenAI-compatible server under `proxy/`, zero
  dependencies, device login or an explicit key, loopback default, client
  token and Origin/Host guards, `0600` credential store, redacted logs.
- Documentation: user guide, command reference, diagnostics, capture proxy,
  porting guide, protocol pages, proxy design and security pages.

## Required next step

Run `/login` in OMP, open **Mistral Vibe**, then choose **Launch browser
(Recommended)** or **Use an API key**. Both write the `mistral-vibe` credential.
The old `vibe` row was intentionally cleared. Until then OMP falls back to
`mistral/devstral-medium-latest`, which bills the API allowance.

Then confirm, in this order:

1. `omp models mistral-vibe` lists 6 models (OMP hides an OAuth provider until
   it has a credential, so this fails before login — O-15).
2. The model menu shows prices, not "free", for the five paid ids. This is a
   UI check that unit tests cannot cover; the free tier is only
   `zai-glm-5-3-flash-vibe-free`.
3. One turn streams thinking, then text.
4. `/mistral-vibe quota` prints the formatted meter with a reset date.
5. Optional: one turn through `proxy/` with `--shape vibe` still reaches the
   seat meter.

## Persistent caveats

| ID | Caveat | Practical effect |
|---|---|---|
| Q-1 | The `headers` function receives no request or session context | `x-affinity` stays per process; `prompt_cache_key` carries the session instead (O-6, P-18) |
| Q-2 | Seat billing depends on the vendor accepting the client shape | A future Mistral change can move traffic to the API allowance; re-measure after any notice (C-6) |
| Q-3 | DeepSeek's documented reasoning levels are not public | The clamp offers four levels from accepted live calls |
| Q-4 | Discovery hooks do not fire for extensions yet | The catalogue is static in `extensions/lib/provider.ts` |
| Q-6 | Effective watchdog under `providers.streamIdleTimeoutSeconds = -1` is unmeasured | Set `120` explicitly if streams stall: `omp config set providers.streamIdleTimeoutSeconds 120` |
| Q-7 | One `BrotliDecompressionError` appeared behind the capture proxy | Production traffic does not use the proxy; the capture tool sets `encoding: null` |
| O-15 | Provider ids key credentials | Renaming again costs one `/login`; no alias is possible |
| — | Pre-rename sessions store `vibe/<model>` | A restored session falls back to the default model; switch the model once |
| C-6 | Mistral's 24 November 2026 notice moves third-party harness usage to the API allowance from 1 December 2026 | Vendor-policy risk, not a technical guarantee; document it for proxy users |

## Deferred

- **Push.** No remote exists. Add one and push when ready; nothing was pushed
  from this checkout.
- **Custom deployment.** The official wizard's **Other** branch (a
  Mistral-compatible deployment on another domain) is not implemented. OMP
  fixes `provider.baseUrl` at registration, so a custom domain needs a
  restart-aware configuration design; `MISTRAL_VIBE_BASE` still works when set
  before launch.
- **Terminal key echo.** The TUI `/login` masks the API-key field because the
  plugin sends `secret: true`. The terminal `omp login mistral-vibe-api-key`
  path uses plain readline and echoes stdin, so its scrollback can retain the
  key. The plugin never logs or prints it; use a dedicated key.
- **Login grouping shim.** OMP 19.4.3 drops `loginGroup` from custom OAuth
  rows. `extensions/lib/login-group.ts` installs a non-enumerable
  `Object.prototype` getter that returns the group only for the two Vibe ids.
  Remove it when OMP carries the field for custom providers. Risk: global
  accessor, but it is non-enumerable and returns `undefined` for every other
  id.
- **Live TUI check.** `/login` was verified in an isolated profile: one
  **Mistral Vibe** row opens the two nested methods. The key mask and logo
  remain manual checks.
- **Commit authors.** Every commit carries the repository owner's GitHub
  noreply identity (username plus a numeric id). Rewrite the author and
  committer before the first push if the repository must be handle-free;
  there is no remote yet, so hashes are safe to change.
- **Vibe session locks.** Outside this repository: after the Vibe CLI exits,
  `rm -f ~/.vibe/logs/session/active/child-*.lock` clears the 12 one-byte
  guards left by the documentation subagents. They cannot be removed while
  the app server runs, and they hold no data.
- **Vibe prompt recall.** `~/.vibe/vibehistory` is a flat list of typed
  prompts with no session ids, so it was left in place. Clear it with
  `: > ~/.vibe/vibehistory` if recall history must go too.
- **Formatting.** About 15 prose lines exceed 80 columns after the rename;
  cosmetic only.
- **Proxy live turn.** The proxy has unit and integration tests but was not
  exercised end to end against a live seat after the rename.
- **RPC login dialog.** OMP's RPC login path in 19.4.3 supplies only `onAuth`,
  so an RPC client sees the URL plus instructions and cannot copy the code with
  Enter. The interactive dialog parses the same `Enter code:` text (O-16).

## Gotchas for the next agent

- OMP's RPC mode kills slow handlers when stdin closes. Keep it open:
  `(printf '%s\n' '{"id":"1","type":"prompt","message":"/mistral-vibe doctor"}'; sleep 20) | omp --mode rpc`.
- A provider with only OAuth does not appear in `omp models` before a
  credential exists.
- The capture proxy needs `CAPTURE_TIMING` before `CAPTURE_SSE` records chunk
  text.
- The proxy ignores ambient `MISTRAL_API_KEY` on purpose. Pass `--api-key`,
  `--api-key-file`, or `VIBE_API_KEY` to bill the API allowance.
- Never log or commit a credential, tenant id, or absolute path. The capture
  proxy records `Authorization` as a length and `x-external-*` as
  `<redacted>`.

## Verification commands

```bash
bun test                       # extension, 99
npm run test:proxy             # proxy, 65
omp plugin doctor              # loaded, 0 errors
omp models mistral-vibe        # after /login: 6 rows with prices
```

The evidence ledger IDs cited here are defined in
[docs/findings.md](docs/findings.md).
