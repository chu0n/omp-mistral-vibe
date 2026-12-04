# omp-mistral-vibe

```text
              ______ _____ ____ _____ ____ ____ __
    █▄ ▄█    |   |  |_   _|  __|_   _| __ \  _ |  |
    █▀█▀█    |      |_| |_|__  | | | |    <    |  |__
   ▀▀▀ ▀▀▀   |__|_|_|_____|____| |_| |__|_|__|_|_____|
```

Mistral Vibe's plan as a native Oh My Pi (OMP) provider: `api.mistral.ai`,
OMP's own `/login`, OMP's own sessions, and no side process of any kind.

The provider registers six models on the Vibe seat, prices them at Mistral's
public list rates so OMP's spend meter is meaningful, maps each model's real
reasoning ladder, and reproduces the request shape that keeps a turn on the
**Vibe plan** instead of the **API allowance**. It exists because those are two
separate budgets: a request that merely authenticates is billed to the API
credit; a request that also looks like the Vibe client is billed to the seat.

Both supported credentials can reach the seat:

- **Launch browser** — the Vibe account's OIDC device-code flow.
- **Use an API key** — a Vibe key generated from Code › Vibe CLI.

The API-key path is not OMP's generic `api_key` method; it is a second OAuth
login row. The key is stored inside the model provider's OAuth credential, and
every request still carries the Vibe client shape. A key used without that shape
falls back to the API allowance; the provider exists precisely to prevent that.

The repository also carries two companions. `proxy/` is an optional standalone
server for clients that are not OMP; it speaks OpenAI Chat Completions, OpenAI
Responses, and Anthropic Messages. `scripts/capture-proxy.ts` is the evidence
tool behind the protocol and billing findings. Neither is needed to run the
provider.

## What it does

| Concern | Behavior |
|---|---|
| Transport | OpenAI-compatible Chat Completions against `https://api.mistral.ai/v1`. |
| Authentication | `/login` shows one **Mistral Vibe** group with **Launch browser (Recommended, at your own risk)** and **Use an API key (at your own risk)**. Both methods store into the same `mistral-vibe` OAuth credential. The browser flow keeps and refreshes the OIDC pair; the key flow stores a long-lived key and never calls the refresh endpoint. |
| Billing | The request carries the Vibe client shape, so turns bill the seat and the API meter stays flat. |
| Models | Wire ids, context windows and vision flags from the seat catalogue; reasoning levels from the vendor model cards; prices from Mistral's list prices. |
| Reasoning | Each model's accepted `reasoning_effort` values, resolved through OMP's real thinking keys and clamped per call. |
| Thinking display | Mistral streams typed thinking content parts; a compat flag lets OMP render them. |
| Sessions | OMP session ids travel in `metadata.session_id`; `message_id` and `call_type` are derived from the outgoing transcript. |
| Headers | A header function, resolved per request, so tenant headers follow a login without a restart. |
| Process model | No child process, no bundled Python, no keyring slot. The extension opens no socket; only the optional `proxy/` listens locally. |
| Privacy | Optional strict mode drops the machine fingerprint while keeping the billing block. |
| Evidence | A capture proxy that can mock or forward the wire, with credentials and tenant ids redacted. |

Non-goals: bypassing Mistral's billing, sharing credentials between people, and
replacing OMP's session, plugin, or skill systems. The provider is a normal
extension; everything else stays native to the host.

## Quick start

### Requirements

| Requirement | Detail |
|---|---|
| Oh My Pi `19.4.3` | The tested release; `19.4.1` and `19.4.2` share the extension surface. The typed-thinking compat flag exists from `18.14.0`; see [docs/omp/compatibility.md](docs/omp/compatibility.md). |
| Bun | OMP loads the TypeScript extension itself; Bun runs the test suite and the capture proxy. |
| A Mistral account with an active Vibe plan, or a Vibe API key | The browser flow uses the account's OIDC id token; the key flow uses a key generated from Code › Vibe CLI. Both are billed to the Vibe plan by the request shape. |
| No runtime dependencies | The repository is plain TypeScript loaded by OMP. |

### Install

From a local checkout:

```bash
git clone <repository-url> omp-mistral-vibe
cd omp-mistral-vibe
omp plugin link .
```

`omp plugin link` points OMP's plugin directory at the checkout, so edits are
live on the next start. Verify the provider after signing in (next section):

```bash
omp models mistral-vibe
```

The `mistral-vibe` group lists the six models with their context windows and
reasoning levels; OMP addresses each one as `mistral-vibe/<wire id>`. Before
sign-in the provider is hidden, so this command prints `No models matching
"mistral-vibe"` (O-15). If the group is still missing after sign-in, the
extension is not loaded: re-run the link from the checkout and start a new OMP
session.

### Sign in

Inside OMP:

```
/login
```

OMP shows one **Mistral Vibe (Launch browser or API key)** row; opening it
shows the two methods in the official Vibe CLI words:

```text
╭─ Mistral Vibe ────────────────────────────────────────────────╮
│ ❯ Launch browser (Recommended, at your own risk)              │
│   Use an API key (at your own risk)                           │
╰───────────────────────────────────────────────────────────────╯
```

| Method | Official text | What it does |
|---|---|---|
| **Launch browser** (Recommended) | Sign in to Mistral AI Studio and finish setup automatically. | Runs the Vibe account's device-code flow; approve the short code in the browser. |
| **Use an API key** | Already have a key? Paste it manually instead. | Accepts a Vibe key from Code › Vibe CLI and stores it as a long-lived credential. |

Both methods stop at an account-risk gate first: the plugin explains that the
Vibe seat belongs to the official client, that another harness may be treated
as unexpected traffic, and that the account can be limited or closed. It links
[Mistral's terms](https://legal.mistral.ai/terms) and the
[Vibe repository](https://github.com/mistralai/mistral-vibe), then accepts only
`yes`. No browser, device code, or API request starts before that answer, and no
credential is stored after a refusal. OMP's native `loginWarning` exists only
for catalogue providers, so the plugin sends the same prompt itself (O-26).

OMP's custom OAuth rows do not carry `loginGroup`, which is why the plugin adds
a non-enumerable getter keyed only to the two Vibe ids. The picker sees one
group; every other provider still reads `undefined`. It also shortens the nested
labels, while the terminal list keeps the prefixed names. The group has two OAuth
ids behind it (`mistral-vibe` and `mistral-vibe-api-key`), and both write the one
credential the model provider reads. This is a host compatibility bridge, not a
second model provider.

From a terminal, the rows are addressable directly:

```text
omp login mistral-vibe            # Launch browser
omp login mistral-vibe-api-key    # Use an API key
```

The terminal provider list has no group header; it shows **Mistral Vibe — Launch
browser (Recommended, at your own risk)** and **Mistral Vibe — Use an API key
(at your own risk)** at the end. The direct commands above are unambiguous.

The browser method currently signs in to **Mistral AI** only. The official
wizard's **Other** branch (a Mistral-compatible deployment on another domain) is
deferred because OMP fixes a provider's `baseUrl` when it registers; changing it
requires a restart-aware configuration design.

The API-key screen shows the official links before the prompt:

```text
Get your Mistral API key
Visit https://chat.mistral.ai/code/extensions?focus=key to generate or copy your Vibe key
Learn more about Vibe configurations
https://github.com/mistralai/mistral-vibe?tab=readme-ov-file#configuration
```

Create the key with **Code › Vibe CLI**; the same key works in Free mode, on a
paid plan, and with pay-as-you-go enabled. The provider validates it against
`GET /v1/models` before accepting it. It is stored in OMP's credential store and
never written to this repository or printed by this plugin.

**Why the key still uses the Vibe plan.** The API key alone is treated as an API
client and draws the API allowance. The provider adds the Vibe client shape on
every turn — the Vibe `user-agent`, a stable `x-affinity`, and the `metadata`
block with `client_name: "vibe_client"` and `call_source: "vibe_code"` — so the
same key is served from the Vibe allowance. This was measured: the key alone
returned `402 billing_api_budget_exhausted`, while the shaped request returned
`200` and moved only `vibe_budget` (B-15, B-16).

The browser flow shows the verification link in the accent color (`Ctrl+click`,
`Cmd+click` on macOS), the server's code on the `Enter code:` line, and a hint:
pressing Enter copies the code and opens the browser. The same flow is available
as `omp login mistral-vibe`. Hosts without the device-code callback get the
`onAuth` fallback and the progress line (O-16).

Sign-in stores:

- **Launch browser:** the OIDC id token, refresh token, and the organization and
  workspace the seat is billed to.
- **Use an API key:** the key itself, with `mode: "api_key"` and no refresh
  token; `refreshPlan()` returns it unchanged.
- A cached copy of the seat meters for `/mistral-vibe`.

The provider's header function is resolved on every request, so the tenant
headers take effect on the next turn without restarting OMP (O-20, P-18). An
older credential stored under the previous provider id is not read; the rename
costs one sign-in (O-15). Switching between the two methods is one `/login`:
OMP keeps one credential per provider.

Check the wiring without printing the token (the wordmark is above this block in
the actual output):

```
/mistral-vibe doctor
```

```
Endpoint <base URL>
Credential present
Billing HTTP 200 | Models HTTP 200
Session <session id prefix>
```

A `520` is a Cloudflare outage at Mistral; `401` means the credential is missing
or invalid; `402` means a request was billed to the API allowance and that
allowance is exhausted. A non-200 probe carries a short reason, for example
`HTTP 401 (Invalid API Key)`. See
[docs/guides/diagnostics.md](docs/guides/diagnostics.md).

### First turn

```
/model mistral-vibe/mistral-large-4-0
```

then send a normal turn, or run headless:

```bash
omp -p 'reply ok' --model mistral-vibe/mistral-large-4-0
```

Thinking follows the level picked in OMP's model picker, and the provider clamps
it to what the model accepts. The closing chunk reports usage: `prompt_tokens`,
`completion_tokens`, `prompt_tokens_details.cached_tokens` and
`completion_tokens_details.reasoning_tokens` (P-19). Sessions, resume, delete,
plugins and skills are OMP's own and need no configuration here.

## Commands

| Command | Output |
|---|---|
| `/mistral-vibe` or `/mistral-vibe status` | The status table: provider and catalogue count, endpoint, seat meter, API-allowance guard, reset date, session prefix, metadata mode, thinking note. Also paints the status-bar meter. |
| `/mistral-vibe quota` | The seat meter line, fetched live through OMP's credential registry when possible, otherwise the cache. Also paints the status-bar meter. |
| `/mistral-vibe doctor` | Credential presence plus live HTTP probes of the billing and model endpoints, with a short reason on a non-200. Never prints the token. |
| `/mistral-vibe display text|bar|off` | Switches or hides the status-bar form; saves it to `~/.omp/mistral-vibe-ui.json`. Bare `display` prints the current mode, the context setting, and a preview. |
| `/mistral-vibe display ctx on|off` | Shows or hides the `ctx tokens/window` suffix; off by default because OMP's footer already reports context. |

The wordmark at the top of this file is printed above `/mistral-vibe`,
`/mistral-vibe quota`, `/mistral-vibe status`, and `/mistral-vibe doctor`.
Control verbs such as `display` stay plain so the art does not get in the way.

Quota format, fixed to `en-US`:

```
$<used>/$<budget> (<percent>% used) | Resets on <date>
```

The same reading appears in OMP's status bar, in an interactive session. Two
forms, switched with `/mistral-vibe display text|bar`:

```
● 🦊 Mistral Vibe: <percent>% ($<used>/$<budget>)
● 🦊 Mistral Vibe: █▏░░░░░░░░ <percent>% [· ctx <tokens>/<window>]
● 🦊 Mistral Vibe: ▄ <percent>% <$used>/$<budget>   (narrow terminal)
```

The filled circle means the meters are under 30 minutes old; it becomes `○`
after that. The bar is ten cells: accent `█▏▎▍▌▋▊▉` for used, muted `░` for
unused. Under 80 columns it collapses to Vibe's battery cell plus the compact
money totals: `▁▂▃▄▅▆▇█`, filled from the bottom with OMP's `borderMuted` as the
dim remainder. The `ctx` suffix is opt-in and comes from `ctx.getContextUsage()`. It
repaints at session start, after every turn, and every ten minutes (O-18,
O-22). `/mistral-vibe` also completes its verbs and display modes in the TUI.

Status format (`/mistral-vibe` and `/mistral-vibe status`):

```text
Mistral Vibe · status
┌────────────┬───────────────────────────────────────────┐
│ Provider   │ mistral-vibe · <count> models              │
│ Endpoint   │ <base URL>                                 │
│ Billing    │ Vibe plan · <percent>% used · <used> / <budget> │
│ API budget │ <percent>% used · <budget> cap             │
│ Resets     │ <date>                                    │
│ Session    │ <session id prefix>                       │
│ Metadata   │ CLI parity (os, arch, terminal)           │
│ Thinking   │ per-model ladder                          │
└────────────┴───────────────────────────────────────────┘
```

The table is one tuple per row; widths are measured, not hard-coded. The model
count is the length of the catalogue, not a literal, and `API budget` is a guard
rather than a target: it must stay flat while turns run on the seat. If it
moves, the request shape has drifted.

Doctor failure example:

```
Billing HTTP 401 (Invalid API Key) | Models HTTP 401 (Invalid API Key)
```

Full reference, including failure behavior and the status-bar timer:
[docs/guides/commands.md](docs/guides/commands.md).

## Models

| Model | Context | Max out | Vision | Reasoning | USD per M: in · cached · out |
|---|---|---|---|---|---|
| `mistral-vibe/mistral-large-4-0` | 1M | 32k¹ | yes | low, medium, high | 0.70 · 0.07 · 2.10 |
| `mistral-vibe/mistral-medium-latest` | 256k | 32k¹ | yes | none, high | 1.50 · 0.15 · 7.50 |
| `mistral-vibe/zai-glm-5-3` | 1M | 128k | no | low, high, max | 1.40 · 0.14 · 4.40 |
| `mistral-vibe/zai-glm-5-3-flash` | 1M | 128k | yes | low, high, max | 0.15 · 0.03 · 0.50 |
| `mistral-vibe/zai-glm-5-3-flash-vibe-free` | 256k | 32k¹ | yes | low, high, max | free tier |
| `mistral-vibe/deepseek-v4-1-flash-1017` | 1M | 128k | yes | none, low, high, max² | 0.30 · 0.007 · 1.20 |

¹ Mistral publishes no output cap for Large 4 or Medium 3.5; the provider keeps
a defensive 32k cap, also used for the free tier.

² DeepSeek's documented levels are incomplete; the four listed were accepted by
the live API. See [docs/reasoning.md](docs/reasoning.md).

The price column is what the same tokens would cost on the API. The seat bills
as a subscription; the rates exist so OMP's spend display reflects real usage
instead of saying "free". A fourth rate, `cacheWrite`, is zero for every id.
Zero cost is reserved for the free-tier id because OMP prints "free" only when
every rate is zero. Details and update procedure:
[docs/pricing.md](docs/pricing.md).

## Billing in one page

Measured on a live account by reading `GET /v1/billing/budget` around turns:

| Request carries | Result | Meter |
|---|---|---|
| the id token alone | `401 Invalid API Key` | none |
| the id token plus the tenant headers | accepted, until the credit is spent | `api_budget` |
| the id token, the tenant headers, and the Vibe client shape | `200` | `vibe_budget` |

The Vibe client shape is the CLI's user agent, a stable `x-affinity`, and the
`metadata` block with `client_name: "vibe_client"` and `call_source:
"vibe_code"`. Per-call fields (`message_id`, `call_type`, `session_id`,
`reasoning_effort`, `temperature`, `prompt_cache_key`) are rewritten as each
request leaves OMP, because OMP's static `extraBody` cannot express them.

The seat meter resets monthly and carries `reset_at`; the API meter's monthly
reset is documented but its payload has no timestamp (B-12), which is why
`/mistral-vibe` reports a seat reset date and no API-allowance one.

A vendor notice dated 24 November 2026 said third-party harness usage would
count toward the API allowance from 1 December 2026 (B-7, C-6). The measured
shape still reached the seat at capture time; that is a policy risk, not a
technical guarantee, and it is re-measurable with the budget endpoint (Q-2).

The evidence, the budget endpoint and the credential lifecycle are in
[docs/billing.md](docs/billing.md); the wire contract is in
[docs/protocol/requests.md](docs/protocol/requests.md).

## Thinking

OMP 19.x has no `thinkingLevelMap`; that key exists only in the pi type
definitions. The real projection is the model-level
`thinking: { mode: "effort", efforts, effortMap }` together with
`compat.reasoningEffortMap`. The provider populates `thinking.effortMap` from
each model's ladder, so the picker offers exactly the accepted levels, and the
request hook clamps any wider level (`minimal` to the nearest low, `xhigh` and
`max` down to the highest accepted value).

Mistral's wire field is `reasoning_effort`. A `thinking` field is rejected with
`422 extra_forbidden` and is removed before the request leaves. Thinking comes
back as typed content parts, which OMP parses only with
`compat.mistralReasoningContentParts: true` (undocumented, v18.14.0+). The
stream moves through typed thinking parts, a mixed list that closes reasoning
and starts the text, then a plain string for the answer, so a client must accept
both a list and a string in `delta.content` (P-23).

OMP can replay an OpenAI `reasoning_content` field in the assistant message;
Mistral's schema has no such field and answers `422`. The CLI names the same
field on its provider side (`reasoning_field_name`, default
`reasoning_content`, C-5), and the request shaper strips it on every call
(P-22).

Mechanics: [docs/reasoning.md](docs/reasoning.md). Stream shape:
[docs/protocol/streaming.md](docs/protocol/streaming.md).

## Sessions

`metadata.session_id` is OMP's session id, so it survives resume and matches the
identity the CLI would persist. `message_id` is derived from the session id and
the transcript's user-message count, so it stays fixed across a tool round trip
and grows on the next user turn; the first call of a turn is `main_call`, tool
round trips and compaction are `secondary_call` (S-3). OMP's `turn_start` event
fires per model call, not per user turn, so it is not used as the boundary
(S-2).

OMP 19.4.1 has no per-request header hook. The header function receives no
session context, so `x-affinity` is one UUID per process and cannot follow the
session (P-18). `prompt_cache_key` is set to the session id instead, which is
the documented hint for the automatic prefix cache. On a two-turn session the
first assistant message reported 11 437 input tokens with `cacheRead: 0`, and
the second reported 266 input tokens with `cacheRead: 11 264` (P-21).

Sessions, delete, plugins and skills remain OMP's own. Details:
[docs/protocol/sessions.md](docs/protocol/sessions.md).

## Privacy

Requests carry what the CLI carries: operating system, architecture, OS version
and terminal name, derived from the running machine.
`MISTRAL_VIBE_PRIVACY=strict` removes those four fields and keeps the rest of
the metadata, including the billing keys and the tenant headers, because
removing them would move the turn to the API allowance (B-13).

No token is logged, written to a cache, or printed by a command. The plugin
sends no telemetry of its own (C-1). The capture proxy records `Authorization`
as a length only and replaces tenant headers with `<redacted>`; SSE text capture
is opt-in because prompts may contain sensitive material. See
[SECURITY.md](SECURITY.md).

## Configuration

| Variable | Effect |
|---|---|
| `MISTRAL_VIBE_BASE` | API base URL. Default `https://api.mistral.ai/v1`; set it to a proxy's `/v1` URL to capture traffic. Read when the provider registers, so a change needs a restart. |
| `MISTRAL_VIBE_VERSION` | Version claimed in the metadata and user agent. Default `3.2.0`. |
| `MISTRAL_VIBE_TENANT`, `MISTRAL_VIBE_QUOTA`, `MISTRAL_VIBE_UI` | Override the tenant, quota, and status-display cache paths. |
| `MISTRAL_VIBE_STATUS` | `text`, `bar`, or `off`; pins the status form and overrides the saved choice. |
| `MISTRAL_VIBE_CONTEXT` | `on`/`off` (or `1`/`0`); pins the context suffix. |
| `MISTRAL_VIBE_BAR` | `full` or `mini`; overrides the width-based bar choice. |
| `MISTRAL_VIBE_ICON` | Glyph before the label. Default `🦊`; set any monochrome glyph your font has, or `-` to hide it. |
| `MISTRAL_VIBE_PRIVACY` | `strict` drops the machine fingerprint, keeps the billing block. |
| `MISTRAL_VIBE_HTTP_TIMEOUT_MS` | Deadline for one outbound request, default `15000`. Bounds login, refresh, quota, tenant discovery and doctor probes. |
| `VIBE_CLI_OIDC_ISSUER`, `VIBE_CLI_OIDC_CLIENT_ID`, `VIBE_CLI_OIDC_AUDIENCE`, `VIBE_CLI_OIDC_SCOPE` | Override the OIDC client settings. Defaults match the public CLI client. |
| `VIBE_CLI_OIDC_ORGANIZATION_ID`, `VIBE_CLI_OIDC_WORKSPACE_ID` | Choose the billed workspace at sign-in, as the CLI does. |
| `CAPTURE_PORT`, `CAPTURE_LOG`, `CAPTURE_UPSTREAM`, `CAPTURE_TIMING`, `CAPTURE_SSE` | Capture proxy controls. |

There is no required environment variable. Defaults target the public Mistral
API and the public CLI client. Changing `MISTRAL_VIBE_BASE` needs a restart
because the base URL is fixed at registration; a new login does not, because the
header function is resolved per request.

### Vibe CLI settings

The CLI's own configuration is separate from this provider. It explains what the
CLI would do, not what the plugin does (C-1 to C-4).

| Setting | Value | Relationship |
|---|---|---|
| `enable_telemetry` | `true` (default) | A CLI feature, separate from the request `metadata` block. Telemetry is not part of the seat-billing shape, and the plugin sends none (C-1). |
| `enable_otel`, `include_project_context` | `false`, `true` (defaults) | OpenTelemetry and project context are CLI-side switches with no effect on this provider (C-1). |
| `auth_mechanism` | `api_key` | The CLI's own auth state, which may be `api_key`. Its browser PKCE flow on loopback port 8766 is independent of the plugin's device grant (C-2). |
| `api_stream_idle_timeout`, `api_timeout` | `300` s, `720` s (defaults) | CLI network limits. OMP has its own stream watchdog, and the plugin has a 15 s deadline for its own HTTP calls (C-4, O-13). |

## Optional proxy

OMP users need nothing beyond the extension. For other clients, `proxy/` is a
standalone server that speaks OpenAI Chat Completions, legacy completions,
OpenAI Responses, and Anthropic Messages, and converts each into the
Vibe-shaped request. Node.js
20.10 or newer, no dependencies, loopback by default, `node main.mjs login`
then `node main.mjs serve` on `127.0.0.1:8790`. It never reads the CLI's
credential store and refuses an unauthenticated non-loopback bind.

Setup, endpoints, token handling and limits:
[proxy/README.md](proxy/README.md). The proxy's own documentation, including
its design and security pages, starts at
[docs/proxy/README.md](docs/proxy/README.md).

## Evidence tooling

`scripts/capture-proxy.ts` is the instrument behind the protocol and billing
findings. It has two modes:

- **Mock** (default): answers every request itself, so a harness can be driven
  without any traffic reaching Mistral. The first chat response includes a tool
  call, which captures both a `main_call` and a `secondary_call` in one prompt.
- **Forward** (`CAPTURE_UPSTREAM`): a true reverse proxy. It relays requests and
  streams the answer back while logging what crossed the wire.

Point the provider at it with `MISTRAL_VIBE_BASE=http://127.0.0.1:8899/v1` and
restart OMP. Logs record `Authorization` as a length only and tenant headers as
`<redacted>`. Usage, log schema and safety rules:
[docs/guides/capture-proxy.md](docs/guides/capture-proxy.md).

## Documentation map

| Document | Purpose |
|---|---|
| [docs/README.md](docs/README.md) | Map of the documentation, audiences and conventions. |
| [docs/architecture.md](docs/architecture.md) | Components, request lifecycle, design decisions. |
| [docs/findings.md](docs/findings.md) | Evidence ledger: every finding with status and location. |
| [docs/billing.md](docs/billing.md) | Seat versus API allowance, budget endpoint, credential lifecycle. |
| [docs/pricing.md](docs/pricing.md) | Model catalogue, prices, limits, update procedure. |
| [docs/reasoning.md](docs/reasoning.md) | Effort ladders, clamping, typed thinking parts. |
| [docs/protocol/requests.md](docs/protocol/requests.md) | Chat request contract, headers, metadata, rejected fields. |
| [docs/protocol/streaming.md](docs/protocol/streaming.md) | SSE framing, typed content parts, observed timing. |
| [docs/protocol/sessions.md](docs/protocol/sessions.md) | Session identity, turn boundaries, cache affinity. |
| [docs/omp/extension-api.md](docs/omp/extension-api.md) | The OMP extension surface this provider relies on. |
| [docs/omp/compatibility.md](docs/omp/compatibility.md) | Version matrix and upgrade policy. |
| [docs/guides/install.md](docs/guides/install.md) | Install, sign in, verify, uninstall. |
| [docs/guides/commands.md](docs/guides/commands.md) | Every `/mistral-vibe` verb and its output. |
| [docs/guides/diagnostics.md](docs/guides/diagnostics.md) | Stalls, outages, credential blocks, timeouts. |
| [docs/guides/capture-proxy.md](docs/guides/capture-proxy.md) | The evidence tool. |
| [docs/guides/porting.md](docs/guides/porting.md) | Build the same provider for another harness. |
| [docs/proxy/README.md](docs/proxy/README.md) | The optional standalone proxy: setup, design, security. |

## Porting to another harness

The reusable part is not the TypeScript; it is the contract:

1. Obtain an id token and a refresh token through the CLI's public OIDC client.
2. Discover the organization and workspace the seat bills to.
3. Send the Vibe client shape, not just the bearer.
4. Replace the bearer and tenant headers on every request, so a login takes
   effect without a restart.
5. Map the model's reasoning ladder to the host's effort levels and clamp.
6. Parse typed thinking parts, and accept both a list and a string in
   `delta.content`.
7. Strip OpenAI's `reasoning_content` before replaying an assistant message.
8. Price every paid model, or the host will label it free.
9. Use the host's session id for `metadata.session_id` and the prefix-cache
   hint.
10. Verify with the budget endpoint: the seat meter moves, the API meter does
    not.

The step-by-step recipe, capability matrix, test checklist and anti-patterns are
in [docs/guides/porting.md](docs/guides/porting.md).

## Development

```bash
bun test
```

The suite covers login and refresh, tenant selection, retry behavior and
`Retry-After`, request shaping, metadata, reasoning clamps, pricing, quota
formatting, the status-bar meter, and the transcript-derived turn fields. It
does not need a credential; live probes do.

Repository layout:

```
extensions/          provider registration, commands, hooks
extensions/lib/      protocol shaping, auth, catalogue, HTTP deadline
assets/              the Mistral wordmark printed by the command
scripts/             capture proxy (evidence tool)
proxy/               optional standalone server for non-OMP clients
tests/               unit tests
docs/                architecture, protocol, billing, guides, findings
```

Contribution rules, evidence discipline and change procedures:
[CONTRIBUTING.md](CONTRIBUTING.md).

## Compatibility

Tested against OMP `19.4.3`. `compat.mistralReasoningContentParts` requires
`18.14.0` or newer. The pi type definitions shipped under
`~/.omp/plugins/node_modules` describe keys OMP never shipped and are not a
compatibility contract.

Before upgrading OMP, run the checklist in
[docs/omp/compatibility.md](docs/omp/compatibility.md): the projection
whitelist, the thinking keys, the header function, the discovery hooks and the
pricing label are the surfaces most likely to change.

Sessions recorded before the provider rename store the old `vibe/<model>` id.
OMP cannot resolve it, so a restored session falls back to the configured
default model; switch the model in that session, or start a new one.

## Security

Credentials stay in OMP's store. The plugin writes two cache files (tenant and
quota) with mode `0600`; neither contains a token. Logs never contain a
credential, and the capture proxy redacts tenant headers. See
[SECURITY.md](SECURITY.md) for the threat model and reporting instructions.

## License

MIT, see [LICENSE](LICENSE).

This is an unofficial integration. It is not affiliated with or endorsed by
Mistral AI or the Oh My Pi project. It uses the public OAuth client and the
public API surface that the Mistral Vibe CLI uses, with the account holder's own
subscription. It does not bypass billing, share credentials, or grant access to
anyone else's account. Vendor changes can break the request shape; the findings
ledger and the diagnostics guide exist to make such a break visible and quick to
repair.
