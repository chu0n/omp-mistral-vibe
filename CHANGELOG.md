# Changelog

All notable changes to this project are documented here. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and the project uses
[Semantic Versioning](https://semver.org/spec/v2.0.0.html). Dated measurements
behind these entries live in [docs/evidence.md](docs/evidence.md).

## [0.2.1] - 2026-12-08

### Fixed

- Republished the release because npm recorded `0.2.0` metadata without
  exposing its tarball; `0.2.0` is not installable and is superseded by this
  version.
- Includes the reviewed banner and the logo/trademark attribution in the
  packaged README.

## [0.2.0] - 2026-12-08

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

- Rebuilt the README around installation, sign-in, and the first turn.
- Recorded the released state and the release procedure in the handoff and
  development docs.

## [0.1.1] - 2026-12-05

- Published tags through GitHub Actions with npm provenance.
- Documented installation from npm.

## [0.1.0] - 2026-12-05

- First public release: the Mistral Vibe plan as an OMP provider with reviewed
  prices, thinking levels, and no child process.

[0.2.1]: https://github.com/chu0n/omp-mistral-vibe/compare/v0.2.0...v0.2.1
[0.2.0]: https://github.com/chu0n/omp-mistral-vibe/compare/v0.1.2...v0.2.0
[0.1.2]: https://github.com/chu0n/omp-mistral-vibe/compare/v0.1.1...v0.1.2
[0.1.1]: https://github.com/chu0n/omp-mistral-vibe/compare/v0.1.0...v0.1.1
[0.1.0]: https://github.com/chu0n/omp-mistral-vibe/releases/tag/v0.1.0
