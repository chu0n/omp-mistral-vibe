# omp-mistral-vibe

Mistral Vibe as a native Oh My Pi (OMP) provider: the seat's six models, OMP's own login and sessions, and no side process.

Install from the registry, then sign in inside OMP:

```sh
omp plugin install omp-mistral-vibe
```

Working on the source instead:

```sh
git clone <repository-url> omp-mistral-vibe
cd omp-mistral-vibe
omp plugin link .
```

Start a new OMP session, run `/login`, and choose **Mistral Vibe**. At the single prompt, type **yes** (or **1**) to accept the risk and start **Launch browser**. The browser approves the official Mistral Vibe sign-in and the console mints a long-lived API key tied to the plan's Vibe quota. Then:

```sh
omp -p 'reply ok' --model mistral-vibe/mistral-large-4-0
```

The full procedure, including all three sign-in methods and the risk gate, is in [docs/getting-started.md](docs/getting-started.md).

## Status and scope

Version 0.1.x. The provider is tested against OMP `19.4.4`; `19.4.1` and `19.4.2` share the extension surface it uses. Typed thinking parts require OMP `18.14.0` or newer, and older releases are unsupported.

The repository contains two runnable packages and one evidence tool:

- `extensions/`: the OMP provider, its one login entry, the request hook, the status meter, and the `/mistral-vibe` command.
- `proxy/`: an optional standalone server for clients that are not OMP.
- `scripts/capture-proxy.ts`: the evidence tool behind the protocol and billing observations.

Scope is one account holder using their own Vibe plan. The extension's model catalogue is static; embeddings, OCR, audio, files, and batches are not implemented. The provider does not bypass billing, share credentials, or replace OMP's session, plugin, or skill systems.

## Why it exists

A Vibe plan carries two separate budgets: the Vibe seat (included plan usage) and the account's API allowance (API credit). The same Vibe credential can authenticate a chat request and still be billed to either one. The request shape decides which.

| Request carries | Result | Meter |
|---|---|---|
| An OIDC id token alone | `401 Invalid API Key` | None |
| The id token and both tenant headers | Accepted until the API allowance is spent, then `402` | API allowance |
| The id token, both tenant headers, and the Vibe client shape | `200` while the seat has budget | Vibe seat |

The Vibe client shape is the CLI's `user-agent` (`mistral-client-python/Mistral-Vibe/<version>`), one `x-affinity` UUID per process, and a `metadata` block with `client_name: "vibe_client"` and `call_source`. The tenant headers are `x-external-organization-id` and `x-external-workspace-id`. All of them are load-bearing. A non-empty `metadata.call_source` is the field that routes the turn to the Vibe seat; `vibe_code` is the value the CLI sends.

A Vibe API key is a second valid bearer. Alone it is an API client; with the same client shape it reaches the seat, which is why the key sign-in path exists.

A live control on 4 December 2026, on an account whose API allowance was already at 100%, returned `402` for the same request without `metadata.call_source` and `200` with it. The seat meter moved; the API meter stayed at 100%.

Mistral's published policy still assigns third-party harness usage to the API allowance; its notice of 24 November 2026 announced that rule, effective 1 December 2026. The control above measured seat attribution on one account after that date. The two are not reconciled: treat seat billing as measured behavior, not a guarantee. The provider prints both meters so a change becomes visible on the next turn.

The request-shape approach is not new. Public projects including `dumbzombies/vibe2api`, `Classic298/mistral-gateway`, `Beiyu114514/mistral2api`, `teppyboy/miserable-proxy`, and `int3rrobang/smol-omp-vibe-acp` have proxied the same seat. This repository's part is an OMP-native provider that resolves the tenant before spending a single-use refresh token, plus the proxy and the evidence tooling.

## Features

- A native provider with no child process, no bundled Python, no local socket, and no keyring slot.
- Three sign-in methods behind one **Mistral Vibe** entry: the official browser sign-in (recommended), a pasted Vibe API key, and an experimental OIDC device grant. All pass the same risk gate.
- Browser sign-in uses PKCE against `MISTRAL_VIBE_CONSOLE` (default `console.mistral.ai`), validates the returned URLs, polls with retry and backoff, and stores the minted long-lived API key.
- API-key login validated against `GET /v1/models` and the budget endpoint; a key without a Vibe budget is refused.
- Experimental device-grant login with tenant discovery, single-use refresh rotation, and tenant resolution before the token POST.
- A seat meter in the status bar, refreshed at session start, after every turn, and every ten minutes.
- Six models with Mistral list prices, per-model context windows, and per-model reasoning levels.
- Reasoning clamping, so a level the picker offers is always one the model accepts.
- Typed thinking parts rendered through OMP's `mistralReasoningContentParts` compat flag.
- Optional strict privacy that drops the machine fingerprint and keeps the billing block.
- A standalone proxy that speaks OpenAI Chat Completions, legacy OpenAI completions, OpenAI Responses, and Anthropic Messages.

## Requirements

| Requirement | Detail |
|---|---|
| OMP `19.4.4` | Tested release. `19.4.1` and `19.4.2` share the extension surface. `18.14.0` or newer is required for typed thinking parts. |
| A Mistral account with an active Vibe plan, or a Vibe API key | A key is generated from Code › Vibe CLI; it must expose a Vibe budget. |
| Bun | Runs the test suite and the capture proxy. OMP loads the TypeScript extension itself. |
| Node.js `20.10` or newer | Only for the optional standalone proxy. |
| Network access to `https://api.mistral.ai`, the browser console origin (`https://console.mistral.ai` by default), and `https://auth.mistral.ai` | Chat, catalogue, meters, browser sign-in, and the optional device-grant fallback. |

There are no runtime dependencies and no build step.

## Quick start

### 1. Install

```sh
omp plugin install omp-mistral-vibe
omp plugin list
omp plugin doctor
```

`omp plugin list` shows `omp-mistral-vibe@<version>`. `omp plugin doctor` lists the plugin and a summary with zero errors. Start a new OMP session after installing. From a checkout, `omp plugin link .` in the repository does the same job.

### 2. Sign in

Inside OMP:

```text
/login
```

Selecting **Mistral Vibe** asks for the account risk on the first prompt, then for the method. Type **yes** at the gate, then **1** for the browser, **2** for an API key, **3** for the device grant:

| Method | What it does |
|---|---|
| **1. Launch browser (recommended)** | Runs Mistral's official console sign-in: PKCE in the browser, then an exchange for a long-lived Vibe API key. No refresh token. |
| **2. Use an API key** | Accepts a Vibe key you already created. It must expose a Vibe budget. |
| **3. Device code (experimental)** | OIDC device grant kept as a headless fallback. Mistral does not document this path for third-party clients, and it keeps a short-lived token pair. |

The gate explains that the seat belongs to the official client, that another harness may be treated as unexpected traffic, and that the account can be limited, suspended, or closed. Nothing is opened and no request is sent until you type `yes`; a refusal stores no credential.

The browser method then asks where to sign in, the same choice Vibe's own sub-screen offers: **1. Mistral AI** for the public console, or **2. Other** for a self-hosted origin. Enter keeps the configured origin; the answer is asked before any request or browser action. A host that cannot ask (OMP's RPC login refuses pre-approval prompts) keeps the configured origin instead of blocking.

The browser flow opens the configured console origin (`console.mistral.ai` by default), waits for approval, and validates the returned sign-in and poll URLs before using them. It handles `410` expiry, `denied`, `429` with `Retry-After`, transient poll failures, and the workspace `9004` refusal. The minted key is checked for a `vibe_budget` before it is stored.

Create a key manually at Code › Vibe CLI. The sign-in screen prints `https://chat.mistral.ai/code/extensions?focus=key`. The provider validates the key against `GET /v1/models`, then requires the budget endpoint to return a `vibe_budget`; a normal Studio key without one is refused because it would bill API credits.

From a terminal the same flow runs, and `MISTRAL_VIBE_METHOD` skips the method question:

```sh
omp login mistral-vibe                                   # asks for the method
MISTRAL_VIBE_METHOD=api_key omp login mistral-vibe       # pasted key
MISTRAL_VIBE_METHOD=device_code omp login mistral-vibe   # experimental OIDC fallback
```

Before sign-in, `omp models mistral-vibe` prints `No models matching "mistral-vibe"` because OMP hides an OAuth provider without a credential. That is not an installation failure.

### 3. First turn

Pick a model in the picker, or run:

```sh
omp -p 'reply ok' --model mistral-vibe/mistral-large-4-0
```

A healthy turn shows a thinking block when the level is not `off`, then the answer, then usage on the closing chunk: `prompt_tokens`, `completion_tokens`, `prompt_tokens_details.cached_tokens`, and `completion_tokens_details.reasoning_tokens`.

Check the wiring without printing the token:

```text
/mistral-vibe doctor
```

```
Endpoint <base URL>
Credential present
Billing HTTP 200 | Models HTTP 200
Session <session id prefix>
```

A `520` is a Cloudflare outage at Mistral; `401` means the credential or tenant headers are missing; `402` means a request reached the API allowance and it is exhausted.

## Commands

| Command | Output |
|---|---|
| `/mistral-vibe` or `/mistral-vibe status` | Provider, endpoint, seat meter, API-allowance guard, reset date, session prefix, metadata mode, thinking note. Paints the status bar. |
| `/mistral-vibe quota` | The seat meter line, fetched live when possible, otherwise from cache. Paints the status bar. |
| `/mistral-vibe doctor` | Credential presence plus live probes of the billing and model endpoints. Never prints the token. |
| `/mistral-vibe display` | The current status-bar form, the context setting, and a preview. |
| `/mistral-vibe display <mode>` | `mode` is `text`, `bar`, or `off`; switches or hides the status-bar form, saved to `~/.omp/mistral-vibe-ui.json`. |
| `/mistral-vibe display ctx <state>` | `state` is `on` or `off`; shows or hides the `ctx tokens/window` suffix. Off by default. |

The full reference is in [docs/user-guide.md](docs/user-guide.md).

## Models

| Model | Context | Max out | Vision | Picker levels | USD per M: in · cached · out |
|---|---|---|---|---|---|
| `mistral-vibe/mistral-large-4-0` | 1M | 32k¹ | yes | low, medium, high | 0.70 · 0.07 · 2.10 |
| `mistral-vibe/mistral-medium-latest` | 262k | 32k¹ | yes | high | 1.50 · 0.15 · 7.50 |
| `mistral-vibe/zai-glm-5-3` | 1M | 128k | no | low, high, max | 1.40 · 0.14 · 4.40 |
| `mistral-vibe/zai-glm-5-3-flash` | 1M | 128k | yes | low, high, max | 0.15 · 0.03 · 0.50 |
| `mistral-vibe/zai-glm-5-3-flash-vibe-free` | 262k | 32k¹ | yes | low, high, max | 0 (free tier) |
| `mistral-vibe/deepseek-v4-1-flash-1017` | 1M | 128k | yes | low, high, max | 0.30 · 0.007 · 1.20 |

¹ Mistral publishes no output cap for these ids; the provider keeps a defensive 32k cap.

`mistral-medium-latest` is labelled deprecated in the seat catalogue. Its wire ladder accepts `none` and `high`; the picker offers `high` because `off` is a separate control. The free tier is the only id with zero rates, which is what makes OMP label it free.

Prices are Mistral's public list rates for the same tokens on the API. The seat bills as a subscription, so these figures exist to keep OMP's spend display meaningful, not to predict an invoice. Full catalogue and update procedure: [docs/models.md](docs/models.md).

## Optional proxy

OMP users need nothing beyond the extension. `proxy/` is independent and serves clients that are not OMP; it speaks OpenAI Chat Completions, legacy OpenAI completions, OpenAI Responses, and Anthropic Messages, and converts each dialect into the same Vibe-shaped upstream request.

```sh
cd proxy
node main.mjs login
node main.mjs serve
```

The default bind is `127.0.0.1:8790`; use `http://127.0.0.1:8790/v1` as the client base URL. A client token is optional on loopback and required off loopback unless `--allow-anonymous` accepts the risk.

The proxy's default `login` uses the same browser flow and stores the minted Vibe API key. `login --device-code` keeps the unsupported OIDC fallback. A static key can still be supplied through `--api-key`, `--api-key-file`, or `VIBE_API_KEY`. `serve` checks that a static key exposes a Vibe budget before opening the port and refuses it otherwise. Ambient `MISTRAL_API_KEY` is deliberately ignored.

Configuration comes from flags and environment only; there is no implicit `.env` loading. From the repository root, `node --env-file=.env proxy/main.mjs serve` loads a file explicitly, and `.env.example` lists the supported placeholders.

Setup, endpoints, and limits: [proxy/README.md](proxy/README.md). Internals: [docs/proxy-internals.md](docs/proxy-internals.md).

## Privacy and security

Credentials stay in OMP's credential store. The provider writes the tenant cache and the meter cache with mode `0600`; neither contains a token. It sends no telemetry of its own.

`MISTRAL_VIBE_PRIVACY=strict` removes `os`, `arch`, `os_version`, and `terminal_emulator` from the request metadata. It keeps the billing block and the tenant headers, because removing those would move the turn to the API allowance. Strict mode is a fingerprint control, not anonymity: the session id, the workspace, and the conversation still reach Mistral.

`MISTRAL_VIBE_BASE` replaces the API base for turns, budget reads, model discovery, and workspace discovery; it is read when the provider registers. Point it only at a trusted host. `MISTRAL_VIBE_METHOD` (`browser`, `api_key`, or `device_code`) skips the method question for automation. Browser sign-in preselects `MISTRAL_VIBE_CONSOLE` when set, otherwise `console.mistral.ai`, and the sign-in prompt can keep it, switch to Mistral AI, or enter another origin; the optional device grant and refresh use the separate OIDC issuer override. The proxy applies the same API-base override through `--upstream`.

The threat model, logging rules, proxy exposure model, and private reporting channel are in [SECURITY.md](SECURITY.md).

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
| [docs/development.md](docs/development.md) and [docs/evidence.md](docs/evidence.md) | Local setup and tests; evidence ledger. |
| [CONTRIBUTING.md](CONTRIBUTING.md), [SECURITY.md](SECURITY.md), [HANDOFF.md](HANDOFF.md) | Workflow; security policy; release state. |

## Development

```sh
bun test
cd proxy && node --test test/
omp plugin doctor
```

Current verified state: `bun test` passes 179 tests across 7 files, of which 64 are extension tests and 115 are proxy tests; the proxy suite also passes 115 tests when run alone; `omp plugin doctor` reports 5 ok, 0 warnings, 0 errors in the tested OMP `19.4.4` profile (the total includes every installed plugin).

```text
extensions/          provider registration, commands, request shaping, auth
extensions/lib/      catalogue, headers, browser sign-in, OIDC fallback, caches, HTTP deadline
assets/              the wordmark printed above status, quota, and doctor
scripts/             capture proxy (evidence tool)
proxy/               optional standalone server and its tests
tests/               extension unit tests
docs/                flat documentation set
```

Contribution rules, checks, and change procedures: [CONTRIBUTING.md](CONTRIBUTING.md). Local setup: [docs/development.md](docs/development.md).

## License

MIT, see [LICENSE](LICENSE).

This is an unofficial integration. It is not affiliated with or endorsed by Mistral AI or the Oh My Pi project. It uses Mistral's public console sign-in and the public API surface that the Mistral Vibe CLI uses, with the account holder's own subscription. Vendor changes can break the request shape; the seat-versus-allowance routing is a measured behavior, not a contractual guarantee.
