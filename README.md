<p align="center">
  <img src="https://raw.githubusercontent.com/chu0n/omp-mistral-vibe/main/assets/banner.svg" alt="omp-mistral-vibe — Mistral Vibe as a native Oh My Pi provider" width="100%">
</p>

<h1 align="center">omp-mistral-vibe</h1>

<p align="center">
  <em>The Vibe seat's models inside Oh My Pi. Native provider, no side process.</em>
</p>

<p align="center">
  <a href="https://www.npmjs.com/package/omp-mistral-vibe"><img alt="npm" src="https://img.shields.io/npm/v/omp-mistral-vibe?style=flat-square&color=111111&label=npm"></a>
  <a href="https://github.com/chu0n/omp-mistral-vibe/actions/workflows/release.yml"><img alt="release" src="https://img.shields.io/github/actions/workflow/status/chu0n/omp-mistral-vibe/release.yml?style=flat-square&color=111111&label=release"></a>
  <img alt="OMP" src="https://img.shields.io/badge/OMP-native-111111?style=flat-square">
  <a href="LICENSE"><img alt="MIT" src="https://img.shields.io/badge/license-MIT-111111?style=flat-square"></a>
</p>

<p align="center">
  <a href="#install">Install</a> &middot;
  <a href="#quick-start">Quick start</a> &middot;
  <a href="#commands">Commands</a> &middot;
  <a href="#status-bar">Status bar</a> &middot;
  <a href="#models">Models</a> &middot;
  <a href="#configuration">Configuration</a> &middot;
  <a href="#optional-proxy">Proxy</a> &middot;
  <a href="#privacy-and-security">Security</a> &middot;
  <a href="#documentation">Docs</a> &middot;
  <a href="#development">Development</a>
</p>

---

## Install

```sh
omp plugin install omp-mistral-vibe
```

Then, inside a new OMP session:

```text
/login   →   Mistral Vibe   →   yes (risk gate)   →   1 (launch browser)
```

That is the whole setup: the browser approves Mistral's official sign-in, the console mints a long-lived Vibe API key, and turns through **Mistral Vibe** carry the client shape that reached the Vibe seat in the dated [billing checks](docs/evidence.md#paid-catalogue-and-billing-recheck-2026-12-08). This is measured behavior, not a routing guarantee. Working on the source instead? `git clone https://github.com/chu0n/omp-mistral-vibe` and run `omp plugin link .` in the checkout.

Needs OMP, a Mistral account with an active Vibe plan or a Vibe API key, and nothing else. No runtime dependencies, no build step.

## Quick start

### 1. Install and confirm

```sh
omp plugin install omp-mistral-vibe
omp plugin list
omp plugin doctor
```

`omp plugin list` shows `omp-mistral-vibe@<version>`. `omp plugin doctor` lists the plugin and a summary with zero errors. Start a new OMP session afterwards.

### 2. Sign in

`/login` shows one **Mistral Vibe** row. The first prompt is the account-risk gate; the second is the method menu.

| Answer | Method | What it does |
|---|---|---|
| **1** | Launch browser (recommended) | Mistral's official console sign-in: PKCE in the browser, then an exchange for a long-lived Vibe API key. No refresh token. |
| **2** | Use an API key | Accepts a Vibe key you created yourself. It must expose a Vibe budget. |
| **3** | Device code (experimental) | OIDC device grant kept as a headless fallback. Undocumented for third-party clients; keeps a short-lived token pair. |

The gate says what the seat is and what can happen to the account, and nothing is opened or sent until you type `yes`; a refusal stores no credential. Browser sign-in then asks where to sign in — **1. Mistral AI** for the public console, **2. Other** for a self-hosted origin — and validates the returned sign-in and poll URLs before using them. The minted key is checked for a `vibe_budget` before it is stored, so a normal Studio key is refused instead of billing API credits.

Create a key by hand at Code › Vibe CLI; the sign-in screen prints `https://chat.mistral.ai/code/extensions?focus=key`.

From a terminal the same flow runs, and `MISTRAL_VIBE_METHOD` skips the method question:

```sh
omp login mistral-vibe                                   # asks for the method
MISTRAL_VIBE_METHOD=api_key omp login mistral-vibe       # pasted key
MISTRAL_VIBE_METHOD=device_code omp login mistral-vibe   # experimental OIDC fallback
```

Before sign-in, `omp models mistral-vibe` prints `No models matching "mistral-vibe"` because OMP hides an OAuth provider without a credential. That is not an installation failure.

### 3. First turn

```sh
omp -p 'reply ok' --model mistral-vibe/mistral-large-4-0
```

A healthy turn shows a thinking block when the level is not `off`, then the answer, then usage on the closing chunk: `prompt_tokens`, `completion_tokens`, `prompt_tokens_details.cached_tokens`, and `completion_tokens_details.reasoning_tokens`.

Check the wiring without printing the token:

```text
/mistral-vibe doctor
```

```text
Endpoint <base URL>
Credential present
Billing HTTP 200 | Models HTTP 200
Session <session id prefix>
```

A `520` is a Cloudflare outage at Mistral; `401` means the credential or tenant headers are missing; `402` means a request reached the API allowance and it is exhausted.

Full procedure, including logout and uninstall: [docs/getting-started.md](docs/getting-started.md).

## Why it exists

A Vibe plan carries two separate budgets: the Vibe seat (included plan usage) and the account's API allowance (API credit). The same Vibe credential can authenticate a chat request and still be billed to either one. The request shape decides which.

| Request carries | Result | Meter |
|---|---|---|
| An OIDC id token alone | `401 Invalid API Key` | None |
| The id token and both tenant headers | Accepted until the API allowance is spent, then `402` | API allowance |
| The id token, both tenant headers, and the Vibe client shape | `200` while the seat has budget | Vibe seat |

The Vibe client shape is the CLI's `user-agent` (`mistral-client-python/Mistral-Vibe/<version>`), one `x-affinity` UUID per process, and a `metadata` block with `client_name: "vibe_client"` and `call_source`. The tenant headers are `x-external-organization-id` and `x-external-workspace-id`. All of them are load-bearing. A non-empty `metadata.call_source` is the field that routes the turn to the Vibe seat; `vibe_code` is the value the CLI sends. A Vibe API key is a second valid bearer: alone it is an API client, with the same client shape it reaches the seat, which is why the key sign-in path exists.

A live control on 4 December 2026, on an account whose API allowance was already at 100%, returned `402` for the same request without `metadata.call_source` and `200` with it. The seat meter moved; the API meter stayed at 100%.

Mistral's published policy still assigns third-party harness usage to the API allowance; its notice of 24 November 2026 announced that rule, effective 1 December 2026. The control above measured seat attribution on one account after that date. The two are not reconciled: treat seat billing as measured behavior, not a guarantee. The provider prints both meters so a change becomes visible on the next turn.

The request-shape approach is not new. Public projects including `dumbzombies/vibe2api`, `Classic298/mistral-gateway`, `Beiyu114514/mistral2api`, `teppyboy/miserable-proxy`, and `int3rrobang/smol-omp-vibe-acp` have proxied the same seat. This repository's part is an OMP-native provider that resolves the tenant before spending a single-use refresh token, plus the proxy and the evidence tooling.

## Features

- A native provider with no child process, no bundled Python, no local socket, and no keyring slot.
- Three sign-in methods behind one **Mistral Vibe** entry, all behind the same risk gate, each prompt drawn as its own framed panel.
- Browser sign-in uses PKCE against `MISTRAL_VIBE_CONSOLE` (default `console.mistral.ai`), validates the returned URLs, polls with retry and backoff, and stores the minted long-lived API key.
- API-key login validated against `GET /v1/models` and the budget endpoint; a key without a Vibe budget is refused.
- Experimental device-grant login with tenant discovery, confirmed Vibe-budget validation, single-use refresh rotation, and tenant resolution before the token POST.
- A plan-labelled seat meter read from OMP's native usage cache at session start, after turns, and on commands; OMP owns refresh policy.
- The seat's live model roster, enriched with reviewed list prices, per-model context windows, and per-model reasoning levels.
- Reasoning clamping, so a level the picker offers is always one the model accepts.
- Typed thinking parts rendered through OMP's `mistralReasoningContentParts` compat flag.
- Optional strict privacy that drops the machine fingerprint and keeps the billing block.
- A standalone proxy that speaks OpenAI Chat Completions, legacy OpenAI completions, OpenAI Responses, and Anthropic Messages.

## Commands

| Command | Output |
|---|---|
| `/mistral-vibe` or `/mistral-vibe status` | Provider, active model count and roster source, endpoint, subscription, seat meter, API-allowance guard, reset date, session prefix, metadata mode, thinking note. Paints the status bar. |
| `/mistral-vibe quota` | The plan name and the seat meter, fetched live when possible, otherwise from cache. Paints the status bar. |
| `/mistral-vibe doctor` | Credential presence plus live probes of the billing and model endpoints. Never prints the token. |
| `/mistral-vibe display` | The status-bar form, the context setting, the bar style, the icon state, and a preview. |
| `/mistral-vibe display <mode>` | `mode` is `text`, `bar`, or `off`; switches or hides the status-bar form, saved to `~/.omp/mistral-vibe-ui.json`. |
| `/mistral-vibe display ctx <state>` | `state` is `on` or `off`; shows or hides the `ctx tokens/window` suffix. Works in text and bar mode. Off by default. |

The full reference is in [docs/user-guide.md](docs/user-guide.md).

## Status bar

```text
● 🦊 Mistral Vibe (Student): 28.92% ($43.38/$150.00) · ctx 12.3k/200k
● 🦊 Mistral Vibe (Student): ██▉░░░░░░░ 28% · ctx 12.3k/200k
```

The label carries the plan name, read from `/billing/subscription` beside the budget and mapped the way Vibe maps codes (`FREE`, `EDU`, `INDIVIDUAL`, `TEAM`; an unmapped code shows nothing rather than a guess). The filled dot means the meters are under thirty minutes old; the hollow dot means they come from cache.

`display text` and `display bar` switch the form, `display off` clears the row, and `display ctx on` appends the conversation's context fraction in either form. Bar mode collapses to one battery cell below eighty columns. `MISTRAL_VIBE_STATUS`, `MISTRAL_VIBE_CONTEXT`, `MISTRAL_VIBE_BAR`, and `MISTRAL_VIBE_ICON` pin the same switches from the environment.

## Models

Membership comes from the seat, not from this table. The provider registers no
static host rows: the model list is what `/model-catalog?surface=vibe-code`
answers for the signed-in credential at discovery time, so an id the seat drops
stops being listed, addressable, or accepted. The table below is the reviewed
enrichment — list prices, display names, output policy, and reasoning levels —
for the ids known when it was written, and it is also the labelled cold-start
fallback when no live roster exists yet. [docs/models.md](docs/models.md) owns
the membership and fallback rules.

| Model | Context | Output budget | Vision | Picker levels | USD per M: in · cached · out |
|---|---|---|---|---|---|
| `mistral-vibe/mistral-large-4-0` | 1M | 32k¹ (budget) | yes | low, medium, high | 0.70 · 0.07 · 2.10 |
| `mistral-vibe/mistral-medium-latest` | 262k | 32k¹ (budget) | yes | high | 1.50 · 0.15 · 7.50 |
| `mistral-vibe/zai-glm-5-3` | 1M | 128k | no | low, high, max | 1.40 · 0.14 · 4.40 |
| `mistral-vibe/zai-glm-5-3-flash` | 1M | 128k | yes | low, high, max | 0.15 · 0.03 · 0.50 |
| `mistral-vibe/zai-glm-5-3-flash-vibe-free` | 262k | 32k¹ (budget) | yes | low, high, max | 0 (free tier) |
| `mistral-vibe/deepseek-v4-1-flash-1017` | 1M | 128k | yes | low, high, xhigh, max | 0.30 · 0.007 · 1.20 |

¹ These ids publish no output cap. The reviewed row keeps a 32k local budget;
the plugin sends no `max_tokens` for them, so the API applies its own limit. An
unreviewed id uses OMP's 16384 default budget and likewise sends no cap.

`mistral-medium-latest` is labelled deprecated in the seat catalogue. Its wire ladder accepts `none` and `high`; the picker offers `high` because `off` is a separate control. The free tier is the only reviewed id with zero rates; stock OMP shows it as unknown pricing rather than free, so its zero card is a statement about the seat, not a rendered label.

A live id outside the table is listed too: reviewed enrichment supplies the
known ids, and an unreviewed id keeps the vendor's context window and ladder
with zero rates, which stock OMP `19.4.8` renders as unknown pricing rather than
free. An unreviewed id keeps a 16k local budget but sends no `max_tokens`, so
the API applies its own limit; the budget is not a backend fact. Stock OMP
cannot distinguish free from unknown for any row and cannot express an unknown
cap, so the reviewed free tier also renders as unknown there. Membership and
fallback rules are in [docs/models.md](docs/models.md), and the stock display
limits in [docs/omp.md](docs/omp.md#catalogue-limits-on-stock-omp).

Prices are Mistral's public list rates for the same tokens on the API. The seat bills as a subscription, so these figures exist to keep OMP's spend display meaningful, not to predict an invoice. Full catalogue and update procedure: [docs/models.md](docs/models.md).

## Configuration

| Variable | Effect |
|---|---|
| `MISTRAL_VIBE_METHOD` | `browser`, `api_key`, or `device_code`; skips the method question. |
| `MISTRAL_VIBE_CONSOLE` | Browser sign-in console origin; default `console.mistral.ai`. |
| `MISTRAL_VIBE_BASE` | Replaces the API base for turns, meters, model and workspace discovery. Point it only at a trusted host. |
| `MISTRAL_VIBE_PRIVACY` | `strict` drops `os`, `arch`, `os_version`, and `terminal_emulator` from the request metadata. |
| `MISTRAL_VIBE_STATUS` | `text`, `bar`, or `off`; pins the status-bar form. |
| `MISTRAL_VIBE_CONTEXT` | `on` or `off`; pins the context suffix. |
| `MISTRAL_VIBE_BAR` | `full` or `mini`; pins the bar width behaviour. |
| `MISTRAL_VIBE_ICON` | Any glyph for the status row; `-` hides it. |

Configuration is read when the provider registers, so a change applies to the next OMP session. The standalone proxy mirrors the same API-base override through `--upstream`.

## Optional proxy

OMP users need nothing beyond the extension. `proxy/` is independent and serves clients that are not OMP; it speaks OpenAI Chat Completions, legacy OpenAI completions, OpenAI Responses, and Anthropic Messages, and converts each dialect into the same Vibe-shaped upstream request.

```sh
cd proxy
node main.mjs login
node main.mjs serve
```

The default bind is `127.0.0.1:8790`; use `http://127.0.0.1:8790/v1` as the client base URL. A client token is optional on loopback and required off loopback unless `--allow-anonymous` accepts the risk.

The proxy's default `login` uses the same browser flow and stores the minted Vibe API key. `login --device-code` keeps the unsupported OIDC fallback. A static key can still be supplied through `--api-key`, `--api-key-file`, or `VIBE_API_KEY`. `serve` checks that a static key exposes a Vibe budget before opening the port and refuses it otherwise. Ambient `MISTRAL_API_KEY` is deliberately ignored, and configuration comes from flags and environment only — from the repository root, `node --env-file=.env proxy/main.mjs serve` loads a file explicitly, and `.env.example` lists the supported placeholders.

Setup, endpoints, and limits: [proxy/README.md](proxy/README.md). Internals: [docs/proxy-internals.md](docs/proxy-internals.md).

## Privacy and security

Credentials stay in OMP's credential store. The provider writes the tenant cache and the meter cache with mode `0600`; neither contains a token. It sends no telemetry of its own.

`MISTRAL_VIBE_PRIVACY=strict` removes `os`, `arch`, `os_version`, and `terminal_emulator` from the request metadata. It keeps the billing block and the tenant headers, because removing those would move the turn to the API allowance. Strict mode is a fingerprint control, not anonymity: the session id, the workspace, and the conversation still reach Mistral.

The threat model, logging rules, proxy exposure model, and private reporting channel are in [SECURITY.md](SECURITY.md).

## Requirements

| Requirement | Detail |
|---|---|
| OMP | `19.4.9` is the latest tested host, including native request, catalogue, cancellation/retry, TUI, and live billing checks. Membership uses `models: []` plus `fetchDynamicModels`; the guarded native stream owns transport behavior. Stock registration still loses free-versus-unknown pricing and requires a numeric planning budget; the plugin keeps synthetic budgets off the wire without a host patch. Earlier `19.4.8` and older checks remain historical. `18.14.0` is the typed-thinking minimum, not a full compatibility guarantee. |
| A Mistral account with an active Vibe plan, or a Vibe API key | A key is generated from Code › Vibe CLI; it must expose a Vibe budget. |
| Bun | Runs the test suite and the capture proxy. OMP loads the TypeScript extension itself. |
| Node.js `20.10` or newer | Only for the optional standalone proxy. |
| Network access to `https://api.mistral.ai`, the browser console origin (`https://console.mistral.ai` by default), and `https://auth.mistral.ai` | Chat, catalogue, meters, browser sign-in, and the optional device-grant fallback. |

There are no runtime dependencies and no build step. The repository holds three pieces: `extensions/` (the OMP provider, its login entry, the request hook, the status meter, and the `/mistral-vibe` command), `proxy/` (the optional standalone server), and `scripts/capture-proxy.ts` (the evidence tool behind the protocol and billing observations).

Scope is one account holder using their own Vibe plan. Model membership is the seat's live roster, enriched with the reviewed prices and policies in [docs/models.md](docs/models.md); embeddings, OCR, audio, files, and batches are not implemented. The provider does not bypass billing, share credentials, or replace OMP's session, plugin, or skill systems.

## Documentation

| Page | Purpose |
|---|---|
| [docs/README.md](docs/README.md) | Flat index: which page to read for which task. |
| [docs/getting-started.md](docs/getting-started.md) | Install, verify, sign in, first turn, logout, uninstall. |
| [docs/user-guide.md](docs/user-guide.md) | Commands, status bar, configuration, models, privacy. |
| [docs/diagnostics.md](docs/diagnostics.md) | Slow turns, stalls, outages, credential blocks. |
| [docs/billing.md](docs/billing.md) | Seat versus API allowance, budget endpoint, credential lifecycle. |
| [docs/models.md](docs/models.md) | Catalogue, prices, limits, reasoning ladders. |
| [docs/architecture.md](docs/architecture.md) and [docs/protocol.md](docs/protocol.md) | Components and request lifecycle; wire contract. |
| [docs/omp.md](docs/omp.md) and [docs/porting.md](docs/porting.md) | OMP extension surface and compatibility; porting to another harness. |
| [proxy/README.md](proxy/README.md) and [docs/proxy-internals.md](docs/proxy-internals.md) | Proxy operation; proxy design and guards. |
| [docs/development.md](docs/development.md) and [docs/evidence.md](docs/evidence.md) | Local setup, tests, and the release procedure; evidence ledger. |
| [CONTRIBUTING.md](CONTRIBUTING.md), [SECURITY.md](SECURITY.md), [HANDOFF.md](HANDOFF.md) | Workflow; security policy; release state. |

## Development

```sh
bun test
cd proxy && node --test test/
omp plugin doctor
```

Last verified state: `bun test` (287 tests) and the proxy suite (162 tests) pass,
and `omp plugin doctor` reports zero errors in the test profile — compare the
error count, not the total, which includes every installed plugin. Stock-host
catalogue controls and one short paid turn are dated in
[docs/evidence.md](docs/evidence.md).

```text
extensions/          provider registration, commands, request shaping, auth
extensions/lib/      live catalogue and reviewed enrichment, headers, browser sign-in, OIDC fallback, caches, HTTP deadline
assets/              the wordmark printed above commands, and the banner
scripts/             capture proxy (evidence tool)
proxy/               optional standalone server and its tests
tests/               extension unit tests
docs/                flat documentation set
```

Contribution rules, checks, and change procedures: [CONTRIBUTING.md](CONTRIBUTING.md). Local setup: [docs/development.md](docs/development.md).

## Releases

Every release is a `v*` tag. GitHub Actions runs the suite, checks the tag against `package.json`, and publishes to npm with a signed provenance statement through trusted publishing, so no token or one-time code is involved.

```sh
npm version patch            # or minor, or major
git push origin main --follow-tags
gh release create v0.1.2 --generate-notes
```

The full procedure, including what a published version means and why nothing publishes from a workstation, is in [docs/development.md](docs/development.md#releasing).

## License

MIT, see [LICENSE](LICENSE).

This is an unofficial integration. It is not affiliated with or endorsed by Mistral AI or the Oh My Pi project. It uses Mistral's public console sign-in and the public API surface that the Mistral Vibe CLI uses, with the account holder's own subscription. Vendor changes can break the request shape; the seat-versus-allowance routing is a measured behavior, not a contractual guarantee.

Logos are shown only to identify the software involved: the Mistral mark belongs to Mistral AI, and the Oh My Pi mark belongs to the Oh My Pi project ([can1357/oh-my-pi](https://github.com/can1357/oh-my-pi), omp.sh). No trademark right is claimed over either.
