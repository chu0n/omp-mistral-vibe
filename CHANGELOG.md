# Changelog

All notable changes are documented here. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and the project uses
[Semantic Versioning](https://semver.org/spec/v2.0.0.html). Dated methods and
results behind these entries live in [docs/evidence.md](docs/evidence.md); suite
counts and acceptance matrices are not repeated here.

## [Unreleased]

## [0.6.1] - 2026-12-24

### Fixed

- Keep the Vibe meter available when Mistral reports entitlement without a
  currency budget. Show a weekly allowance when supplied, and let OMP enforce
  it only when PAYG is off and a future reset is known.
- Leave sampling to the server for Mistral 5 Flash and Nano on public Mistral
  endpoints and expose their 100-image budget to OMP. Custom endpoints still
  receive caller settings.
- Clear the footer immediately when the displayed credential is removed through
  OMP `19.8.14`'s native `credentials.onGeneration`; token rotation keeps it.
- Clear stale usage limits when Mistral confirms a seat no longer has an allowance.
- Keep device-code poll waits abortable through the platform timer path so
  headless cancellation and timer-driven tests agree.

### Changed

- Keep the sign-in method prompt inside OMP's login sheet so the browser link
  remains visible; the workspace question still uses the host picker.
- Include the signed-in email and workspace display name in `/usage` report
  metadata for a formal account label.
- Track OMP `19.8.14` and Vibe `3.2.9`. Their Mistral request, model, billing,
  and provider-extension contracts require no plugin wire changes; the packed
  smoke now pins `19.8.14`.

## [0.6.0] - 2026-12-21

### Added

- Enrich newly available Vibe models with public list prices and local output
  budgets. Flash and Nano can appear as soon as the seat allows them, without a
  plugin update. Public model cards never grant access to models.
- `npm run test:quick` runs the offline native regression checks.

### Changed

- Refresh the seat roster after session activity without clearing OMP's shared
  catalogue cache. The request still uses the selected credential and workspace.
- Target OMP `19.8.6`. Leave Large 4 sampling to the public server, as Vibe has
  done since `3.2.5`. Never send a local planning budget as an implicit wire cap.

## [0.5.1] - 2026-12-16

Commits: [`57ae386`](https://github.com/chu0n/omp-mistral-vibe/commit/57ae38630b08eb9a0e6b8354e528e6b5f37a6adc), [`c5249ed`](https://github.com/chu0n/omp-mistral-vibe/commit/c5249edc4d9d8b673909883ac6dd6ee49d1adc44), [`85976a1`](https://github.com/chu0n/omp-mistral-vibe/commit/85976a1321183d49756283269fe4e0ea2eed4d05), [`3367cf8`](https://github.com/chu0n/omp-mistral-vibe/commit/3367cf80154bd0818bcee64852e5c7b39bae9041), [`ff1d8a8`](https://github.com/chu0n/omp-mistral-vibe/commit/ff1d8a8afdd10655253242032f7433ac4a13a18b)
Commits: [`d349587`](https://github.com/chu0n/omp-mistral-vibe/commit/d349587dc5d88cd7edbc95fff4c211e02957b95a), [`ee62321`](https://github.com/chu0n/omp-mistral-vibe/commit/ee6232116c8f30423e8db69da4bd1aafafa6e7c6), [`9972b0a`](https://github.com/chu0n/omp-mistral-vibe/commit/9972b0a35b2e87e587b3cf1d2dc4493c3ac98d19), [`6621b78`](https://github.com/chu0n/omp-mistral-vibe/commit/6621b78ae1ae731103d4141e18950fa544e26510), [`8b929df`](https://github.com/chu0n/omp-mistral-vibe/commit/8b929df2c168a12302125f97b649c8e4f2019595)

### Fixed

- Sampling follows the host: a provider-default temperature stays omitted
  instead of being forced to 1, an explicit `top_p` under greedy sampling is
  kept, and `min_p`/`repetition_penalty` are removed because the vendor
  rejects them with HTTP 400.

### Changed

- The sign-in accept step uses the session's searchable workspace picker when
  the host exposes one, and keeps the numbered prompt for CLI, headless and
  picker-refusing hosts. Cancelling the picker stores nothing.
- Verified against OMP `19.7.0`: the fixture pin, packed-plugin smoke and
  compatibility matrix target it, and `19.6.1` stays documented as a verified
  host. No extension-provider API changed, so the plugin needs no code change.
- The smoke accepts the `19.7.0` login confirmation, which names the provider id
  and the stored `api-key:<digest>` where `19.6.1` used the display label.

## [0.5.0] - 2026-12-16

Commits: [`904c3ab`](https://github.com/chu0n/omp-mistral-vibe/commit/904c3ab95d9fb9a41c3170486365d5d5551d6026), [`045cf56`](https://github.com/chu0n/omp-mistral-vibe/commit/045cf566d191cfd49d86124da4759021bc273f41), [`50525f4`](https://github.com/chu0n/omp-mistral-vibe/commit/50525f41db8d859338f2ad4db5cf8236a195a5e2), [`09b1d89`](https://github.com/chu0n/omp-mistral-vibe/commit/09b1d89a8fbffcf71937c0abbd3a580948fadbd9), [`3bf4eb5`](https://github.com/chu0n/omp-mistral-vibe/commit/3bf4eb5462ad3998ea85af1b603c7d8441851d62), [`4c7c509`](https://github.com/chu0n/omp-mistral-vibe/commit/4c7c509efc28c57ac885ba29e88b0bbeb93f4555), [`37fdd1e`](https://github.com/chu0n/omp-mistral-vibe/commit/37fdd1e1f7d81e7c6a562844c116a1f47d30c686), [`f6f2043`](https://github.com/chu0n/omp-mistral-vibe/commit/f6f204322e269531ee28a71f9a28fe759c2b5eb2)
Commits: [`fb137e8`](https://github.com/chu0n/omp-mistral-vibe/commit/fb137e8841b2718b8b840b7516be9cd9327060ab), [`5af20d6`](https://github.com/chu0n/omp-mistral-vibe/commit/5af20d61cd88166f77aff8a8b0723df484a0eff0), [`ac4f398`](https://github.com/chu0n/omp-mistral-vibe/commit/ac4f3985213a9d94784f33116265d1bcdb4de0ce), [`8ea067f`](https://github.com/chu0n/omp-mistral-vibe/commit/8ea067f5d3ecae2e0ff4c7de2231336c3e40c228), [`1d13129`](https://github.com/chu0n/omp-mistral-vibe/commit/1d131294ca5bc085d107b95a456aa70ac250dcb3), [`e3cc5ef`](https://github.com/chu0n/omp-mistral-vibe/commit/e3cc5ef10dd74aeb3c47d50c0b5dc9d0c19e9904), [`9b7ba79`](https://github.com/chu0n/omp-mistral-vibe/commit/9b7ba79a665f4cf025a65ef88d221d5affe79056), [`be65fac`](https://github.com/chu0n/omp-mistral-vibe/commit/be65fac9186c3d1e6714e1c7c29ae84ea3b4e28d), [`bf513db`](https://github.com/chu0n/omp-mistral-vibe/commit/bf513db8268c48a0f6a10903cbf672571684103e)

### Fixed

- A profile that names its agent directory with `PI_CODING_AGENT_DIR` inherits
  the shared display preferences from that directory's root, so the legacy file
  is found without reading the invoking user's home directory.
- The tenant binding is written under one name per bearer and read under the
  same rule, so a catalogue discovery in a later process finds the workspace
  instead of sending the seat token without tenant headers.
- Native requests now ask for the stream's usage chunk and drop
  `parallel_tool_calls`, matching a captured Vibe 3.2.4 request. OMP's cost and
  context accounting gets the numbers the CLI reports.
- A seat signed in for the global Mistral API may use the regional API origins
  Vibe's own registrations declare for it (`api.eu.mistral.ai`,
  `api.us.mistral.ai`). Any other origin still refuses the bearer.

### Changed

- The login menu matches Vibe 3.2.4: **Sign in with your Mistral account**
  (recommended) and **Use an API key**. The console-key row and the experimental
  device-code row are gone; the device grant stays reachable through
  `MISTRAL_VIBE_METHOD=device_code` for headless hosts.
- After the browser returns, sign-in names the approved account and asks which
  organization and workspace to bill. Nothing is stored until that answer
  arrives, so a link click alone cannot adopt an account the user did not choose.
  `VIBE_CLI_OIDC_ORGANIZATION_ID` / `VIBE_CLI_OIDC_WORKSPACE_ID` skip the question.
- Native requests use the live model catalogue's default temperature when OMP
  leaves temperature unset. An explicit temperature still wins.
- A sign-in is filed under its subject and workspace, so several accounts, and
  several workspaces of one account, are separate rows that OMP pools and routes
  between. Signing in again to the same workspace replaces that row, and a pasted
  key is filed by a digest of the key.
- Each stored row reports its own seat meter, so `/usage` shows a column per
  account and OMP's routing sees every seat.
- `check:pack` scans every packed file for key and token shapes, so a credential
  cannot reach a published tarball unnoticed.
- The billing explanation is corrected against an independent controlled
  measurement: `metadata.call_source` named the bucket, while model, `stream`,
  headers and `user-agent` did not. README, diagnostics and the evidence ledger
  say so now, the README opening is shorter, and it points at this repository as
  a documented reference for similar integrations.
- The plugin keeps no local "maybe spent" record of a refresh attempt: OMP's
  per-row lease, row re-read and compare-and-set persistence are the guard, as
  for its built-in providers. Markers written by earlier builds are no longer
  read.
- A refresh failure that cannot change disables the credential; everything else
  keeps the grant for OMP's next attempt, so a lost rotation response costs one
  retry instead of a fresh sign-in.
- OMP joins concurrent refreshes for a row. A failed exchange can hand its verdict
  to one immediate caller for the same grant without another POST.
- Only a single, positively identified legacy API key is migrated at session
  start. Rotating credentials are never copied to a new row during startup.
- A row written before the workspace joined the row identity is removed at
  session start once the row that replaced it exists, so one seat is one row.
  Only that duplicate is dropped, by id, and its grant is never copied.
- A session refreshes at most six stale catalogue scopes, each with its own
  tenant headers and each once per process, so several accounts keep accurate
  model lists without a burst of discovery calls.
- Pasted and console-minted keys report their seat meter again: OMP hands a
  usage probe a projection that drops the credential mode.
- A usage report no longer carries the workspace as `projectId`, which OMP uses
  to merge reports: two accounts in one workspace keep separate meters.
- Usage probes require an OIDC audience from the stored row or its bound metadata.
  Opening a session saves the stored binding so later `omp usage` processes can
  probe older sign-ins safely. A missing audience or moved origin sends nothing.
- The shared model picker no longer borrows another account's roster, even in the
  same workspace. `status` reports the selected credential's discovery separately.
  On session start, missing or stale rosters for usable stored rows are fetched
  in order under one deadline before the shared picker is rebuilt.
- Refresh failures now say whether the grant was sent, instead of claiming it was
  not consumed when the exchange had already run.
- Status-row preferences are saved per profile. A profile without its own file
  still reads the shared file earlier builds wrote.

### Fixed

- Ignore oversized native catalogue cache files and rebuild them after a
  successful fetch.
- The standalone proxy no longer rescans earlier fragments of an incomplete
  stream event.
- The standalone proxy refuses inference redirects and bounds upstream event
  and response sizes. Oversized replies fail instead of exhausting memory.
- Sign-in and refresh errors for out-of-window OIDC tokens suggest checking the
  system clock. The existing five-minute validation tolerance is unchanged.

- Browser sign-in now suggests device-code login when the registered callback
  port is already in use. See [compatibility evidence](docs/evidence.md#r36-omp-1960-and-vibe-323-2026-12-13).
- A rejected Vibe account sign-in during a turn points to `/login mistral-vibe`
  instead of reporting an invalid API key. OMP still owns credential recovery.
- The footer discards a pending quota read if the selected workspace changes,
  even when OMP keeps the same credential row.
- A token-endpoint 4xx without `invalid_grant` (rate limit, firewall page), a 5xx
  and a connection that never opened keep the refresh token usable, so OMP
  retries the row instead of asking for a sign-in.
- The uninstall guide lists every local file the plugin writes.
- An authoritative empty catalogue stays empty during an outage. Cache
  publication no longer blocks OMP while retrying Windows rename failures, and
  subsequent writes remove abandoned temporary files.
- An explicitly expired device code is not displayed or polled. If the issuer
  omits the lifetime, the client allows ten minutes. An unreadable successful
  poll asks for a new sign-in without replaying the code.
- The standalone proxy keeps unspent grants, removes rejected grants, and gives
  ambiguous rotations one deciding retry.
- Native requests discard supplied Authorization and tenant overrides so the
  host's selected bearer and row determine authentication.

## [0.4.0] - 2026-12-13

### Added

- Browser OIDC sign-in with PKCE, alongside device code and explicit API-key
  methods. OMP owns the credential; Vibe CLI tokens are not borrowed.
- `--mistral-vibe-max-tokens` sets an explicit native output ceiling without
  introducing a default ceiling or raising a smaller per-call limit.

### Changed

- Follow Vibe 3.2.2's greedy-sampling rule: zero temperature sends `top_p: 1`.
  The proxy accepts supported `top_p` values and minimizes always-on reasoning
  when `off` is requested.
- Authenticate coding access independently of budget visibility. Members without
  usage-reporting permission can sign in with an unknown meter.

### Fixed

- Preserve vendor context windows for newly discovered models and the selected
  OIDC tenant in native usage reports.
- Keep request identities stable across tools/retries without count or
  same-millisecond content collisions.
- Mark missing token usage as unknown and reject a successful empty truncated
  stream.
- Preserve published output limits above OMP's generic 64,000-token ceiling.
- Validate OIDC signatures and grant binding before storing or refreshing
  credentials; never redirect an existing rotating grant through changed
  environment settings.
- Record refresh attempts before sending them, blocking replay after a process
  exits, a response is lost, or the host has not yet saved its replacement.
- Bound capture traffic and logs, redact untrusted labels, and preserve
  successful wire bytes and response metadata.

## [0.3.5] - 2026-12-09

### Changed

- README explains when to choose the separate Mistral Vibe provider over OMP's
  built-in Mistral, and distinguishes measured billing behavior from vendor
  policy, PAYG exposure, and account risks. Runtime behavior is unchanged.

## [0.3.4] - 2026-12-09

### Changed

- Chat sampling controls the proxy cannot honor now return `unsupported_parameter`
  instead of silently changing the requested behavior.
- Anthropic tool calls wait for the complete streamed identity before delivery;
  text continues streaming. Proxy roster fallback rejects future timestamps and
  snapshots older than 30 days.
- CI checks the packed plugin in OMP and exercises the proxy with the official
  OpenAI and Anthropic SDKs. Release recovery verifies the artifact and provenance
  before skipping an already published version.
- Every explicit native and proxy sign-in requires acceptance of API/PAYG billing
  and account restriction or ban risks. Accepted sign-ins keep the native flow;
  budget visibility does not guarantee billing attribution.

### Fixed

- Device approval respects both the issuer lifetime and request deadline, including
  polling waits, transient failures, and cancellation.
- Sign-in distinguishes an unavailable budget service from an absent Vibe
  allowance without accepting an unconfirmed credential.
- Catalogue ordering survives scope eviction and sibling pruning across processes.
  Native SQLite coordination releases abandoned writer locks automatically;
  contended cache operations yield without blocking the host.
- Quota and tenant cache replacement no longer exposes partial files to readers.
- Responses and Anthropic stream starts no longer duplicate text or thinking;
  Anthropic tool arguments are delivered once.
- Native quota display shares one two-second budget across account lookup,
  report reading, and the final account check.
- Session switches and shutdown cancel in-flight discovery and prevent delayed
  credential lookups from starting obsolete work. Stock OMP still supplies no
  immediate caller-cancellation signal.
- Budget reads recover from interrupted response bodies without retrying malformed
  or oversized JSON. A lost refresh response reports possible grant consumption
  without replaying the single-use request.

## [0.3.3] - 2026-12-09

Commits: [`153ceca`](https://github.com/chu0n/omp-mistral-vibe/commit/153ceca42c08a361dba34b97f8a840978515bf49)

### Fixed

- A device-code login with a non-numeric `expires_in` or `interval` from the issuer
  now keeps the local 600-second expiry fallback and RFC 8628's five-second polling
  default instead of ending at once or polling without a delay.

## [0.3.2] - 2026-12-09

Commits: [`c84c134`](https://github.com/chu0n/omp-mistral-vibe/commit/c84c13422e0ce4a9db809f72d08b9e9c77905733), [`5367a4e`](https://github.com/chu0n/omp-mistral-vibe/commit/5367a4e229a733ab63893a12a1fbe9931afd2257), [`381a544`](https://github.com/chu0n/omp-mistral-vibe/commit/381a5444bfc6ddcaa4ec4a2085ea49ea328f0b91), [`87cea2a`](https://github.com/chu0n/omp-mistral-vibe/commit/87cea2a83767355934676403aabc1212798d48b4), [`f72b341`](https://github.com/chu0n/omp-mistral-vibe/commit/f72b3414f651cb59f7e5a1a9eea977478c42866e), [`d4d485c`](https://github.com/chu0n/omp-mistral-vibe/commit/d4d485c500bb80b7c525f11fd8629d0515eb245b)

### Changed

- A model row declares only the vendor's thinking ladder. The effort map is gone:
  OMP already rounds an unserved level down to the nearest lower tier, so the
  picker shows exactly the levels the vendor publishes and nothing is aliased.

### Fixed

- An empty roster left behind by an older version no longer empties the model
  picker: a successful empty answer is marked, and an unmarked empty file falls
  back to the reviewed rows.
- A vendor thinking value outside OMP's vocabulary is dropped, and the declared
  ladder is sorted, so an unexpected value cannot reach the wire.
- Roster writes are atomic and the roster size is capped, so a second process
  never reads a half-written file and a runaway payload cannot grow it.
- A catalogue whose every row is unreadable is treated as a failed fetch and
  keeps the reviewed rows, instead of being published as an empty roster.
- A projected model row no longer inherits the template's tokenizer, cache
  policy, extended window, or header hooks.
- Discovery finishes at 12 seconds, inside OMP's own 15-second budget, so the
  request is cancelled instead of outliving the host's timer.
- Before a credential exists the single bootstrap row is labelled
  `Mistral Vibe (sign in)` instead of pretending to be a model.
- A roster write is ordered by attempt start, so a late reply from one process
  cannot overwrite another process's newer roster or rejection.
- The proxy treats a catalogue whose every row is unreadable as a failed fetch
  instead of caching an empty roster, rejects Anthropic `stop_sequences`,
  `top_k`, and `top_p` with `unsupported_parameter` instead of dropping them,
  asks for a new login when a stored credential has no expiry, keeps a one-hour
  lifetime when a refresh omits `exp`, and surfaces the failing device-login step.
- Cache files and the tenant memo no longer grow with every token rotation.
- The proxy keeps the reviewed floor when its cached roster is empty, and legacy
  completions reject `stop`, `top_p`, `presence_penalty`, `frequency_penalty`,
  `seed`, and `logit_bias` instead of dropping them silently.

## [0.3.1] - 2026-12-09

Commits: [`9fdeb91`](https://github.com/chu0n/omp-mistral-vibe/commit/9fdeb91e48c3e7ce8e448cdff822a4276e8f88f5), [`3571934`](https://github.com/chu0n/omp-mistral-vibe/commit/35719347f4bdf65b5f82237a3f9c55a94dac990c)

### Changed

- An auth rejection is stored as a tombstone, never as membership. A later
  transport failure serves the reviewed table instead of an empty picker, and a
  revoked credential keeps the reviewed floor while `/mistral-vibe status` still
  reports `auth-rejected`. — [`9fdeb91`](https://github.com/chu0n/omp-mistral-vibe/commit/9fdeb91e48c3e7ce8e448cdff822a4276e8f88f5)
- `CHANGELOG.md` ships in the npm tarball, and a release tag extracts the
  matching section before publishing and creates or updates the GitHub release
  from it. A missing section fails the job before anything is published. — [`3571934`](https://github.com/chu0n/omp-mistral-vibe/commit/35719347f4bdf65b5f82237a3f9c55a94dac990c)

### Fixed

- Migration of a legacy API key keeps the credential's `source`, account id, and
  email, so account routing, subscription detection, and session pins survive,
  and the old key field is no longer copied into the OAuth row. — [`9fdeb91`](https://github.com/chu0n/omp-mistral-vibe/commit/9fdeb91e48c3e7ce8e448cdff822a4276e8f88f5)
- Live projection and discovery read the cache scope from one source, so one
  credential cannot read another scope's roster file. — [`9fdeb91`](https://github.com/chu0n/omp-mistral-vibe/commit/9fdeb91e48c3e7ce8e448cdff822a4276e8f88f5)

## [0.3.0] - 2026-12-09

Commit: [`82bead3`](https://github.com/chu0n/omp-mistral-vibe/commit/82bead3b6e07374bfcd6e61ff0b694ce6d1f20f8)

### Changed

- The default membership is the live Vibe roster; `MISTRAL_VIBE_LIVE_MODELS=0`
  selects the reviewed table. The live projection replaces the host's
  provider-keyed cached rows with the current credential's scoped roster. — [`5efef84`](https://github.com/chu0n/omp-mistral-vibe/commit/5efef847b50658f5721d6ca1659632f948a72127)
- Browser and pasted Vibe keys are stored as OAuth-shaped credentials with an
  API-key marker, so OMP's supported `oauth.modifyModels` hook can run in live
  mode. Session start migrates a single legacy API-key row through the supported
  auth API; the `MISTRAL_VIBE_LIVE_MODELS=0` static path labels the free row
  without the hook. — [`f79efb4`](https://github.com/chu0n/omp-mistral-vibe/commit/f79efb4), [`d98a955`](https://github.com/chu0n/omp-mistral-vibe/commit/d98a955), [`2135a85`](https://github.com/chu0n/omp-mistral-vibe/commit/2135a85)
- The modifier restores `pricingStatus` and null unreviewed planning limits after
  the host allowlist rebuild, and replaces this provider's provider-keyed cached
  rows with the current credential's scoped roster while passing every other
  provider through; no host patch is used. — [`5efef84`](https://github.com/chu0n/omp-mistral-vibe/commit/5efef84), [`f79efb4`](https://github.com/chu0n/omp-mistral-vibe/commit/f79efb4)
- Consolidated the reader-facing documentation to one page per task and one
  evidence ledger. — [`5cf2fca`](https://github.com/chu0n/omp-mistral-vibe/commit/5cf2fca8ac11e921df9e70c3a0f3c81819d10dc4)
- The check workflow runs on Ubuntu and Windows for `main` and `dev`; the release
  workflow runs the proxy suite before publishing. — [`f758e57`](https://github.com/chu0n/omp-mistral-vibe/commit/f758e57)

### Fixed

- Native login honors `Retry-After` seconds and dates, request and usage tenant
  binding prefers the standard workspace IDs, control-plane JSON is bounded, and
  the unused host-cache hook is gone. — [`eeea985`](https://github.com/chu0n/omp-mistral-vibe/commit/eeea9855fb3c9ded04a426e4ebb00e916f07f2a8)
- Proxy refresh no longer replays a rotating grant, workspace pins fail closed,
  roster lookup stays request-local, seat allowance is checked before storage,
  and control-plane JSON is bounded. — [`5ef815f`](https://github.com/chu0n/omp-mistral-vibe/commit/5ef815f419b707b4f06db93b3dd16afb050b01fb)
- The proxy suite lists its seven test files explicitly, so Node 22 runs it on
  Linux and Windows. — [`7a2bd8f`](https://github.com/chu0n/omp-mistral-vibe/commit/7a2bd8fb2a0b61d0822c12b0161f1ac0072ac73a)
- The live modifier now returns the whole provider catalog, preserving other
  providers' rows; the session-start key migration uses the atomic OAuth upsert
  so a concurrent login cannot be replaced, and a rejected credential's retired
  roster stays retired when the cache is unwritable. — [`82bead3`](https://github.com/chu0n/omp-mistral-vibe/commit/82bead3b6e07374bfcd6e61ff0b694ce6d1f20f8)

## [0.2.3] - 2026-12-08

Commit: [`a034c0c`](https://github.com/chu0n/omp-mistral-vibe/commit/a034c0c5c1ea0889aaabca96fc76fcb3a7516cf6)

### Changed

- Tenant discovery pages ten times at 100 workspaces and refuses a pinned
  workspace that is not accessible, instead of billing the first workspace.
  — [`2ee5ed9`](https://github.com/chu0n/omp-mistral-vibe/commit/2ee5ed9c18)
- The request wire matches Vibe 3.2.1: no implicit `max_tokens`, no
  `prompt_cache_key`, no `stream_options`, `parallel_tool_calls` only with tools,
  and the host session id in `x-affinity`. An unread catalogue row gets Vibe's
  262,144 context fallback. The proxy follows the same cap and cache rules.
  — [`c54166f`](https://github.com/chu0n/omp-mistral-vibe/commit/c54166fa3c)
- The proxy consumes `stream_options` locally instead of sending it upstream and
  forwards usage only when the client asks. — [`5454f14`](https://github.com/chu0n/omp-mistral-vibe/commit/5454f14117)
- Usage uses the `19.4.9` request-key aggregation and last-good retention hooks,
  and the footer resets on session switch. — [`50f3fde`](https://github.com/chu0n/omp-mistral-vibe/commit/50f3fde5d0)

### Fixed

- The CI package check accepts npm's array and package-keyed JSON output shapes.
  — [`a034c0c`](https://github.com/chu0n/omp-mistral-vibe/commit/a034c0c5c1ea0889aaabca96fc76fcb3a7516cf6)

### Verification

- Release checks, wire parity, and packed-candidate acceptance:
  [docs/evidence.md](docs/evidence.md#r15-release-verification-023).

## [0.2.2] - 2026-12-08

Commit: [`3eebd5e`](https://github.com/chu0n/omp-mistral-vibe/commit/3eebd5eb34cb47c2329c1ea51b6ac408e1ecfcab)

### Added

- Regressions for usage-read races (late reads, merged credential rows,
  resolver-only disable, doctor's selected-row lookup) and for catalogue ordering
  and retirement. — [`215051c`](https://github.com/chu0n/omp-mistral-vibe/commit/215051cfb319fdc907c152a490b038b304d9df0e)

### Changed

- The provider stream uses OMP's guarded `streamOpenAICompletions` from
  `register-builtins`, so host cancellation, stall/timeout handling, and retry
  coordination stay native on `19.4.9`. — [`215051c`](https://github.com/chu0n/omp-mistral-vibe/commit/215051cfb319fdc907c152a490b038b304d9df0e)
- Payload shaping snapshots the plan billing block before caller hooks and
  re-stamps the seat marker if a replacement payload omits it. Replacement fields
  still win; strict privacy still drops only the machine fingerprint. — [`215051c`](https://github.com/chu0n/omp-mistral-vibe/commit/215051cfb319fdc907c152a490b038b304d9df0e)
- Rows with a published cap opt into the host's model-max clamp, so a vendor
  `128000` ceiling is not shortened to the generic `64000`. — [`215051c`](https://github.com/chu0n/omp-mistral-vibe/commit/215051cfb319fdc907c152a490b038b304d9df0e)
- Refresh prefers the host's normalized `orgId`/`projectId` over the plugin's
  shadow tenant. — [`215051c`](https://github.com/chu0n/omp-mistral-vibe/commit/215051cfb319fdc907c152a490b038b304d9df0e)

### Fixed

- **Billing identity:** a caller payload replacement can no longer erase the
  metadata that routes the turn to the seat. **Output caps:** published 128 000
  caps survive implicit and explicit requests. **Catalogue races:** a rejected
  credential retires its roster, a slower older attempt cannot overwrite a newer
  one, and a future-stamped roster is ignored. **Usage races:** a read landing
  after the selected row changes is dropped, merged rows match through every
  `credentialIds` entry, and doctor probes the session row. **Plan metadata:** a
  failed secondary quota read keeps the cached plan name. **Proxy:** a `401`/`403`
  retires the identity-scoped roster cache. — [`215051c`](https://github.com/chu0n/omp-mistral-vibe/commit/215051cfb319fdc907c152a490b038b304d9df0e)

### Verification

- Hardening controls and the live turn: [docs/evidence.md](docs/evidence.md#r9-native-hardening).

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

- **Live model discovery.** `models: []` plus `fetchDynamicModels`, so
  `/model-catalog?surface=vibe-code` decides which models exist. A retired id
  disappears; a new id appears without a plugin release.
- **Identity-scoped catalogue cache.** The fallback roster is keyed by profile,
  endpoint, credential, and tenant; `session_start` forces an online refresh.
- **Unreviewed live models.** An id without a reviewed price is listed with zero
  rates, an explicit unknown pricing state, the vendor context when supplied, and
  the vendor ladder.
- **Native OMP usage reporting.** Seat and API meters come from OMP's usage
  service; no separate poller. PAYG true, false, missing, and malformed values keep
  their distinction.
- **Isolated sign-in and refresh.** Browser, API-key, and device-code flows keep
  their credential, tenant, and quota state per profile. A cancelled login writes
  nothing.
- **Standalone proxy discovery.** The proxy has its own live roster,
  identity-scoped cache, request acceptance, and unknown-price rows.
- **Command wordmark.** The packaged `assets/mistral-logo.txt` ships with the
  extension.

### Changed

- **Membership is live, not static.** The reviewed table is enrichment and
  cold-start fallback; it no longer keeps a model the seat retired.
- **No invented output cap.** A local budget is used for context planning only;
  the API applies its own limit unless the caller sets one.
- **Seat meter requires a positive allowance**, matching Vibe's account view.
- **Catalogue parsing follows Vibe's ADR 0014.** One malformed row is skipped;
  only a payload that is not a catalogue fails the attempt. A stored roster expires
  after 30 days.

### Fixed

- **Authentication:** cancellation no longer replays a rotated refresh token;
  tenant and quota state are credential-scoped; device sign-in validates the seat
  before storing a credential.
- **Native requests:** shaping, thinking levels, cache policy, stop reasons, and
  utility calls use OMP's provider APIs rather than a side process.
- **Proxy streaming:** upstream SSE errors are preserved, tool names are complete
  before publication, accounting closes on every path, body reads are bounded, and
  Responses item indexes match.
- **Catalogue edge cases:** successful empty rosters are distinct from failures; a
  failed refresh keeps the same credential's last-good roster; a smaller roster
  retires omitted ids.
- **Packaging:** the command wordmark is included in the tarball.

### Verification

- Stock-host catalogue acceptance, live billing, and request limits:
  [docs/evidence.md](docs/evidence.md#r6-stock-host-catalogue-acceptance).

### Known limits

- Stock OMP cannot carry a per-row free/unknown price state, so a zero-rate
  extension row renders as unknown pricing; the plugin reports this instead of
  inventing a price.
- The stock model cache is provider-keyed for roughly two hours, so a plain
  listing can show the previous credential's roster until a refresh.
- Real in-flight account switching, multi-process rotation, and an
  interactive-keyring race remain untested and are listed in
  [docs/evidence.md](docs/evidence.md#r18-open-questions).

### Upgrade

```sh
omp plugin upgrade omp-mistral-vibe
```

Start a new OMP session so the provider is loaded again. Existing credentials keep
working; the first session start fetches the live roster.

## [0.1.2] - 2026-12-05

Commit: [`31964b1`](https://github.com/chu0n/omp-mistral-vibe/commit/31964b1b44e4d5a6e558eb18a7200433e9e555f0)

### Added

- The first README banner and badge row, an anchor navigation row, and a
  restructured quick start above the rationale.
- Documentation for the plan label, framed login prompts, and status-bar switches.
- The tag-driven release procedure: version match, trusted publishing, and what a
  published version means.
- A handoff updated to the released state.

### Changed

- README rebuilt around installation, sign-in, and the first turn.

### Fixed

- The README no longer sends readers to a checkout-only install when the package
  is on npm.

## [0.1.1] - 2026-12-05

Commit: [`d484d79`](https://github.com/chu0n/omp-mistral-vibe/commit/d484d79138af070877f9cc1330c2ffd0884f26cb)

### Added

- A release workflow that runs the suite, compares the pushed tag with
  `package.json`, and publishes through npm trusted publishing with provenance.
- Registry installation instructions.

### Changed

- README leads with `omp plugin install omp-mistral-vibe`; the checkout link
  remains for development.

### Fixed

- Publishing no longer depends on a local npm credential or a one-time code.

## [0.1.0] - 2026-12-05

Commit: [`83c1bb0`](https://github.com/chu0n/omp-mistral-vibe/commit/83c1bb0356ebd5fd8b7fdc17c4b63a26cb9fcd86)

### Added

- Native OMP provider for the Mistral Vibe plan with no child process.
- Browser, API-key, and device-code login behind one risk gate.
- Six reviewed models with prices, context windows, and reasoning levels.
- Seat meter, `/mistral-vibe` command, and typed thinking parts.
- Standalone proxy and the capture-proxy evidence tool.

[0.4.0]: https://github.com/chu0n/omp-mistral-vibe/compare/v0.3.5...v0.4.0
[0.2.0]: https://github.com/chu0n/omp-mistral-vibe/compare/v0.1.2...49f8d07
[0.2.1]: https://github.com/chu0n/omp-mistral-vibe/compare/v0.1.2...v0.2.1
[0.1.1]: https://github.com/chu0n/omp-mistral-vibe/commit/d484d79
[0.1.2]: https://github.com/chu0n/omp-mistral-vibe/releases/tag/v0.1.2
[0.1.0]: https://github.com/chu0n/omp-mistral-vibe/releases/tag/v0.1.0
