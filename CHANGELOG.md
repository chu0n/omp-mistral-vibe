# Changelog

All notable changes to this project are documented here. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and the project uses
[Semantic Versioning](https://semver.org/spec/v2.0.0.html). Dated measurements
behind these entries live in [docs/evidence.md](docs/evidence.md).

## [0.2.3] - 2026-12-08

Commit: [`a034c0c`](https://github.com/chu0n/omp-mistral-vibe/commit/a034c0c5c1ea0889aaabca96fc76fcb3a7516cf6)

### Changed

- Tenant discovery pages ten times at 100 workspaces and refuses a pinned
  workspace that is not accessible, instead of billing the first workspace.
  — [`2ee5ed9`](https://github.com/chu0n/omp-mistral-vibe/commit/2ee5ed9c18)
- The request wire now matches Vibe 3.2.1: no implicit `max_tokens`, no
  `prompt_cache_key`, no `stream_options`, `parallel_tool_calls` only with tools,
  and the host session id in `x-affinity`. An unread catalogue row gets Vibe's
  262,144 context fallback. The proxy follows the same cap and cache rules.
  — [`c54166f`](https://github.com/chu0n/omp-mistral-vibe/commit/c54166fa3c)
- The proxy consumes `stream_options` locally instead of sending it upstream,
  and forwards usage only when the client asks. — [`5454f14`](https://github.com/chu0n/omp-mistral-vibe/commit/5454f14117)
- Usage now uses the 19.4.9 request-key aggregation and last-good retention
  hooks, and the footer resets on session switch. — [`50f3fde`](https://github.com/chu0n/omp-mistral-vibe/commit/50f3fde5d0)
- Evidence and host docs record the source-runtime checks, mock capture, live
  capture, and post-fix paid turn. — [`8973881`](https://github.com/chu0n/omp-mistral-vibe/commit/89738817d6)

### Fixed

- The CI package check accepts npm's array and package-keyed JSON output
  shapes. — [`a034c0c`](https://github.com/chu0n/omp-mistral-vibe/commit/a034c0c5c1ea0889aaabca96fc76fcb3a7516cf6)

### Verification

- `bun test`: 311 passing, 0 failing.
- `npm run test:proxy`: 163 passing, 0 failing.
- Installed Vibe 3.2.1 source-runtime assertions and mock/live wire captures
  passed; the live plugin turn carried none of the removed fields and kept the
  seat meter.
- The packed `0.2.3` tarball installed into `omp-dev` passed doctor and a real
  free-model turn before tagging.

## [0.2.2] - 2026-12-08

Commit: [`3eebd5e`](https://github.com/chu0n/omp-mistral-vibe/commit/3eebd5eb34cb47c2329c1ea51b6ac408e1ecfcab)

### Added

- A regression file for usage-read races: late reads, merged credential rows,
  resolver-only disable, and doctor's selected-row lookup. — [`215051c`](https://github.com/chu0n/omp-mistral-vibe/commit/215051cfb319fdc907c152a490b038b304d9df0e)
- Catalogue ordering and retirement regressions, including a future-stamped
  cache and a cancelled rejection. — [`215051c`](https://github.com/chu0n/omp-mistral-vibe/commit/215051cfb319fdc907c152a490b038b304d9df0e)

### Changed

- The provider stream uses OMP's guarded `streamOpenAICompletions` adapter from
  `register-builtins`, so host cancellation, stall/timeout handling, and retry
  coordination stay native on `19.4.9`. — [`215051c`](https://github.com/chu0n/omp-mistral-vibe/commit/215051cfb319fdc907c152a490b038b304d9df0e)
- Payload shaping snapshots the plan billing block before caller hooks and
  re-stamps the seat marker if a replacement payload omits it. Replacement
  fields still win; strict privacy still drops only the machine fingerprint. — [`215051c`](https://github.com/chu0n/omp-mistral-vibe/commit/215051cfb319fdc907c152a490b038b304d9df0e)
- Rows with a published cap opt into the host's model-max clamp, so a vendor
  `128000` ceiling is not shortened to OMP's generic `64000` ceiling. — [`215051c`](https://github.com/chu0n/omp-mistral-vibe/commit/215051cfb319fdc907c152a490b038b304d9df0e)
- Refresh prefers the host's normalized `orgId`/`projectId` over the plugin's
  shadow tenant. — [`215051c`](https://github.com/chu0n/omp-mistral-vibe/commit/215051cfb319fdc907c152a490b038b304d9df0e)

### Fixed

- **Billing identity:** a caller payload replacement can no longer erase the
  metadata that routes the turn to the Vibe seat instead of the API allowance. — [`215051c`](https://github.com/chu0n/omp-mistral-vibe/commit/215051cfb319fdc907c152a490b038b304d9df0e)
- **Output caps:** published 128 000 caps now survive implicit and explicit
  requests; planning budgets remain off the wire. — [`215051c`](https://github.com/chu0n/omp-mistral-vibe/commit/215051cfb319fdc907c152a490b038b304d9df0e)
- **Catalogue races:** a rejected credential retires its stored roster, a slower
  older attempt cannot overwrite a newer roster, a stale rejection cannot undo
  a newer success, and a future-stamped roster is ignored. — [`215051c`](https://github.com/chu0n/omp-mistral-vibe/commit/215051cfb319fdc907c152a490b038b304d9df0e)
- **Usage races:** a read that lands after the selected row changes is
  revalidated and dropped instead of painting the old meter; a merged host
  report matches through every contributing `credentialIds` entry; an untagged
  report clears on a resolver-only disable; doctor probes the session row. — [`215051c`](https://github.com/chu0n/omp-mistral-vibe/commit/215051cfb319fdc907c152a490b038b304d9df0e)
- **Plan metadata:** a failed secondary quota read keeps the cached plan name;
  OAuth without org/project recovers the bearer-bound tenant. — [`215051c`](https://github.com/chu0n/omp-mistral-vibe/commit/215051cfb319fdc907c152a490b038b304d9df0e)
- **Proxy:** a `401`/`403` retires the identity-scoped roster cache, so a later
  failure serves reviewed rows instead of the revoked live roster. — [`215051c`](https://github.com/chu0n/omp-mistral-vibe/commit/215051cfb319fdc907c152a490b038b304d9df0e)

### Verification

- `bun test`: 307 passing, 0 failing, 810 assertions across 11 files.
- `npm run test:proxy`: 162 passing, 0 failing.
- Installed OMP `19.4.9`: joined request-shape control passed omitted planning
  caps, published 128 000 caps, caller replacement re-stamping, metadata, and
  reasoning clamp; stock catalogue checks A through E passed.
- Real TUI: a synthetic merged-row report with a rotated token rendered
  `Mistral Vibe: 25.00%`.
- One live DeepSeek turn stopped normally; the Vibe seat meter increased and
  the exhausted API meter stayed unchanged.

## [0.2.1] - 2026-12-08

Commit: [`b909803`](https://github.com/chu0n/omp-mistral-vibe/commit/b9098030cb7dd40339a43cfd9253220e3353fbef)

### Changed

- Republished so the packaged README carries the reviewed banner and the
  logo/trademark attribution.

## [0.2.0] - 2026-12-08

Commit: [`49f8d07`](https://github.com/chu0n/omp-mistral-vibe/commit/49f8d077b63b8be0a601894b89df955b1261177a)

The first release built around the live Vibe seat catalogue and OMP's native
provider hooks.

### Added

- **Live model discovery.** The provider registers `models: []` and implements
  `fetchDynamicModels`, so `/model-catalog?surface=vibe-code` decides which
  models exist. A retired id disappears; a new id appears without a plugin
  release.
- **Identity-scoped catalogue cache.** The fallback roster is keyed by profile,
  endpoint, credential, and tenant. It never serves one account's models to
  another, and `session_start` forces an online refresh.
- **Unreviewed live models.** An id without a reviewed price is listed with zero
  rates, an explicit unknown pricing state, the vendor context window when
  supplied, and the vendor reasoning ladder.
- **Native OMP usage reporting.** Seat and API meters come from OMP's usage
  service; no separate poller. PAYG true, false, missing, and malformed values
  keep their distinction.
- **Isolated sign-in and refresh.** Browser, API-key, and device-code flows keep
  their credential, tenant, and quota state per profile. A cancelled login
  writes nothing.
- **Standalone proxy discovery.** The optional proxy has its own live roster,
  identity-scoped cache, request acceptance, and unknown-price rows.
- **Command wordmark.** The packaged `assets/mistral-logo.txt` ships with the
  extension.

### Changed

- **Membership is live, not static.** The reviewed six-model table is now
  enrichment and cold-start fallback. It no longer keeps a model that the seat
  has retired.
- **No invented output cap.** A local budget is used for context planning only.
  The plugin sends `max_tokens` only when the vendor publishes a cap or the
  caller sets one explicitly; otherwise the API applies its own limit.
- **Seat meter requires a positive allowance.** A budget response without a
  positive `initial_budget` is not shown as a meter, matching Vibe's account
  view.
- **Catalogue parsing follows Vibe's ADR 0014.** One malformed row is skipped
  while the rest stay live; only a payload that is not a catalogue fails the
  attempt. A stored roster expires after 30 days.

### Fixed

- **Authentication:** cancellation no longer replays a rotated refresh token;
  tenant and quota state are credential-scoped; device sign-in validates the
  seat before storing a credential.
- **Native requests:** request shaping, thinking levels, cache policy, stop
  reasons, and utility calls use OMP's provider APIs rather than a side process.
- **Proxy streaming:** upstream SSE errors are preserved, tool names are complete
  before publication, stream locks initialize correctly, accounting closes on
  every path, body reads are bounded, and Responses item indexes match.
- **Catalogue edge cases:** successful empty rosters are distinct from failures;
  a failed refresh keeps the same credential's last-good roster; a smaller
  successful roster retires omitted ids; the reviewed rows remain the explicit
  fallback.
- **Packaging:** the command wordmark is included in the npm tarball.

### Verification

- `bun test`: 290 passing, 0 failing.
- `npm run test:proxy`: 162 passing, 0 failing.
- Live checks on OMP 19.4.8: the six reviewed ids completed turns; the USD 150
  Vibe seat meter increased while the exhausted USD 15 API meter stayed
  unchanged.
- Stock-host catalogue acceptance covered live membership, malformed-row skip,
  successful empty, retirement, offline reuse, and credential isolation.
- Seven live capture-proxy turns on `mistral-large-4-0` accepted `low`,
  `medium`, and `high`; foreign levels were clamped client-side, and no request
  carried an invented `max_tokens`.

### Known limits

- Stock OMP `19.4.8` cannot carry a per-row free/unknown price state, so a
  zero-rate extension row renders as unknown pricing. The plugin reports this
  instead of inventing a price.
- Stock OMP's own model cache is keyed by provider id for roughly two hours.
  Plain `omp models` can show the previous credential's roster until a refresh;
  a session start forces the plugin's online refresh.
- Real in-flight account switching, multi-process refresh rotation, and an
  interactive keyring race remain open in
  [docs/recheck-omp-19.4.8.md](docs/recheck-omp-19.4.8.md).

### Upgrade

```sh
omp plugin upgrade omp-mistral-vibe
```

Start a new OMP session so the provider is loaded again. Existing credentials
keep working; the first session start fetches the live roster. On a stock
`19.4.8` host, the display limits above are expected.

## [0.1.2] - 2026-12-05

Commit: [`31964b1`](https://github.com/chu0n/omp-mistral-vibe/commit/31964b1b44e4d5a6e558eb18a7200433e9e555f0)

### Added

- The first README banner and the npm/GitHub/CI/licence badge row.
- An anchor navigation row and a restructured quick start above the rationale.
- Documentation for the plan label, framed login prompts, and status-bar
  switches.
- The release procedure in `docs/development.md`: tag-driven workflow, version
  match, trusted publishing, and what a published version means.
- A handoff updated to the released state.

### Changed

- README rebuilt around installation, sign-in, and the first turn.

### Fixed

- The README no longer sends readers to a checkout-only install when the
  package is on npm.

## [0.1.1] - 2026-12-05

Commit: [`d484d79`](https://github.com/chu0n/omp-mistral-vibe/commit/d484d79138af070877f9cc1330c2ffd0884f26cb)

### Added

- A GitHub Actions release workflow that runs the suite, compares the pushed
  tag with `package.json`, and publishes through npm trusted publishing with
  provenance.
- Registry installation instructions in the README.

### Changed

- The README leads with `omp plugin install omp-mistral-vibe`; the checkout link
  remains for development.
- Test counts in the documentation follow the suite.

### Fixed

- Publishing no longer depends on a local npm credential or a one-time code.

## [0.1.0] - 2026-12-05

Commit: [`83c1bb0`](https://github.com/chu0n/omp-mistral-vibe/commit/83c1bb0356ebd5fd8b7fdc17c4b63a26cb9fcd86)

### Added

- Native OMP provider for the Mistral Vibe plan with no child process.
- Browser, API-key, and device-code sign-in behind one risk gate.
- Six reviewed models with prices, context windows, and reasoning levels.
- Seat meter, `/mistral-vibe` command, and typed thinking parts.
- Standalone proxy and the capture-proxy evidence tool.

[0.2.0]: https://github.com/chu0n/omp-mistral-vibe/compare/v0.1.2...49f8d07
[0.2.1]: https://github.com/chu0n/omp-mistral-vibe/compare/v0.1.2...v0.2.1
[0.1.1]: https://github.com/chu0n/omp-mistral-vibe/commit/d484d79
[0.1.2]: https://github.com/chu0n/omp-mistral-vibe/releases/tag/v0.1.2
[0.1.0]: https://github.com/chu0n/omp-mistral-vibe/releases/tag/v0.1.0
