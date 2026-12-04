# Contributing

## What this project is

`omp-mistral-vibe` registers the Mistral Vibe plan as a normal OMP provider:
Chat Completions against `api.mistral.ai`, OMP's own credential store, no child
process. `extensions/` is the provider; `proxy/` is an optional standalone
OpenAI-compatible server over the same seat. The catalogue is static, the
request shape is captured from Vibe CLI 3.2.0, and
[docs/findings.md](docs/findings.md) is the evidence ledger behind both.

## The one rule

Never move traffic off the Vibe seat. The API picks the billing bucket by
request shape, not by the editor or the process (B-6): the OIDC id token as
bearer, the account's `x-external-organization-id` and `x-external-workspace-id`
headers, and the Vibe client shape — `user-agent:
mistral-client-python/Mistral-Vibe/<version>`, a stable `x-affinity`, and
`metadata` with `client_name: "vibe_client"` and `call_source: "vibe_code"`
(B-5). Without the tenant headers the token is an invalid API key (B-2); without
the shape the turn bills the API allowance and ends in `402
billing_api_budget_exhausted` (B-3, F-3). See [docs/billing.md](docs/billing.md).

Both implementations are billing-critical: `vibeMetadata()` and the header
function in `extensions/lib/provider.ts`, `extensions/lib/request.ts`, and
`proxy/shape.mjs`. Do not tidy them, add fields the CLI does not send, or drop
`compat.supportsStore: false` (P-3, O-11). `--shape minimal` is a debug mode.

## Development setup

Requirements: OMP 19.4.1, the release the extension surface was verified
against ([compatibility](docs/omp/compatibility.md)); Bun for the extension, its
tests and the capture tool; Node 20.10 or newer only for `proxy/`. No runtime
dependencies and no build step.

1. Clone the repository and work from the checkout root.
2. Link the extension: `omp plugin link .`; `omp plugin list` then shows
   `omp-mistral-vibe@0.1.0`.
3. Sign in: `/login` shows one **Mistral Vibe** group with **Launch browser
   (Recommended)** and **Use an API key**. The terminal equivalents are
   `omp login mistral-vibe` and `omp login mistral-vibe-api-key`; both store the
   one `mistral-vibe` credential.
4. Run from source: `omp -p 'hi' --model mistral-vibe/mistral-large-4-0`. A new
   OMP process loads the linked TypeScript, so an edit applies on restart.
5. Optional: run the proxy — `cd proxy`, `node main.mjs login`, then
   `node main.mjs serve` on `127.0.0.1:8790/v1` — or point extension turns at
   the capture proxy with `MISTRAL_VIBE_BASE`
   ([guide](docs/guides/capture-proxy.md)).

The provider id is `mistral-vibe`; repository and package names are unchanged.
OMP keys credentials by the exact id, so a checkout that used an older id needs
one `/login`, and nothing migrates the old row (O-15). Model references are
`mistral-vibe/<model>`; the command stays `/mistral-vibe`.

Commands are identical on Windows, macOS and Linux; only the reported machine
differs.

- **Windows.** `omp` resolves from `PATH`; PowerShell and Git Bash run the same
  commands. `win32` reports as `windows`, `x64` as `amd64` (P-10), and the proxy
  stores its data under `%APPDATA%`.
- **macOS.** `arch` passes through, so Apple silicon reports `arm64` (P-10);
  `TERM_PROGRAM` names the terminal (P-11).
- **Linux.** The terminal name comes from `KITTY_WINDOW_ID`, `WEZTERM_PANE`,
  `GHOSTTY_RESOURCES_DIR` or `ALACRITTY_LOG` (P-11).

## Repository layout

| Path | Contents |
|---|---|
| `extensions/` | Entry point `index.ts`: provider, `/mistral-vibe`, request hook, metering timer. |
| `extensions/lib/` | `provider.ts` catalogue and metadata, `request.ts` shaping, `plan.ts` credentials and caches, `device-auth.ts` OIDC, `http.ts` outbound deadline. |
| `proxy/` | `mistral-vibe-proxy`, a second package: OpenAI-compatible server, Node 20.10+, no dependencies, own tests. |
| `scripts/` | `capture-proxy.ts`, the evidence tool. |
| `tests/`, `proxy/test/` | The extension suite under Bun, the proxy suite under `node --test`. |
| `docs/` | Reference docs; `findings.md` is the ledger, `README.md` the index. |

## Checks

| Check | Proves | Needs |
|---|---|---|
| `bun test` | Bun's whole run: `tests/unit.test.ts` plus the proxy's `.test.mjs` files (99 tests, 6 files) | Nothing; offline |
| `cd proxy && node --test test/` | The proxy on its shipped runtime (65 tests, 5 files) | Nothing; offline |
| `omp plugin doctor` | The linked package parses; manifest, version, health | Nothing; offline |
| `omp models mistral-vibe` | Six ids with context, cap and ladder | A stored credential (O-15) |
| `/mistral-vibe doctor` | Live budget and model probes, status codes only | A signed-in credential |

`bun test` already discovers the proxy files, so a proxy edit fails at the root;
the Node run proves the package works on the runtime it ships on. Run the model
list after sign-in, and the live probe after any change to credentials, base URL
or shaping.

## Change procedures

### Adding a model

Take the id, context window and vision flag from the live catalogue, the ladder
from the vendor model card, and the price from the vendor page (M-1, M-3, M-5).
Add the `CATALOG` entry in `extensions/lib/provider.ts` with `maxOutput` where
published (M-4) and mirror it in `proxy/catalog.mjs`, which has no discovery.
Cover registration, ladder, clamp and price in `tests/unit.test.ts`, and the
mirror in the proxy suite; `statusText()` reads `PLAN_MODEL_COUNT`, so no literal
count is edited. Add the row to [docs/pricing.md](docs/pricing.md) and the `M-`
row to the [ledger](docs/findings.md).

### Changing a price

Three edits — the extension `CATALOG`, `proxy/catalog.mjs`, and
[docs/pricing.md](docs/pricing.md) — then amend M-3 with its read date. Every
record carries four rates and `cacheWrite` is zero for all six. A paid id must
not end up with four zero rates, or OMP labels it free (M-2, O-5, F-7).

### Changing a reasoning ladder

Edit the extension's `reasoning` array and the proxy's mirror. `thinkingFor()`
clamps other levels through `LEVEL_ORDER`; `thinking.efforts` omits `none`,
which OMP sends as `off`, and the clamp maps it to `none` only where accepted
(O-3, R-7). A documented ladder is the source; an undocumented one stays Open
until a live call accepts every level (R-5, Q-3). Extend the clamp tests and
[docs/reasoning.md](docs/reasoning.md).

### Adding a command verb

The handler and the unknown-argument reply both live in `extensions/index.ts`;
keep them in step, document the verb in
[docs/guides/commands.md](docs/guides/commands.md), and test it by calling the
registered handler directly, as the `doctor` test does (O-19).

### Touching request shaping

Billing-critical in both packages: `shapeRequestBody()` in
`extensions/lib/request.ts`, `vibeMetadata()` and the header function in
`provider.ts`, and `proxy/shape.mjs`. Prove the change with a budget read before
and after one turn: `vibe_budget.usage_percentage` moves and `api_budget` does
not (B-4). Compare the capture with
[docs/protocol/requests.md](docs/protocol/requests.md), confirm the shaper still
strips the OpenAI `reasoning_content` field the schema rejects (P-22), and amend
the `B-` or `P-` row in the same commit. The proxy rebuilds the body from an
allowlist while the extension edits OMP's payload; they must agree on every
billing field. New extension requests go through `boundedSignal()` in
`extensions/lib/http.ts` — 15 seconds by default,
`MISTRAL_VIBE_HTTP_TIMEOUT_MS` to change it — or a login, a refresh or a doctor
probe can hang.

## Evidence discipline

- Every load-bearing claim carries a finding ID; new behavior gets a new row,
  and a contradicting capture amends it rather than starting a second story.
- Rows are **Measured**, **Verified in code**, **Documented** or **Open**. Open
  is not a basis for code until a test or a capture promotes it.
- Captures are evidence, not artifacts: `*.log` and `capture.log` are ignored,
  so cite the ID instead of pasting a log into a document.

## Documentation rules

- No secrets, credential values, tenant ids, emails or absolute local paths;
  use `<id token>`, `<org id>`, `<session id>`.
- No session narrative: third person, present tense, dates only as provenance
  ("captured against CLI 3.2.0 and OMP 19.4.1").
- Link, do not duplicate: the ledger owns observations, `proxy/README.md` owns
  the proxy's own behavior, and the guides summarize and link.
- A behavior change updates the ledger and the page describing it in the same
  commit; new pages are listed in [docs/README.md](docs/README.md).

## Commits and review

- One concern per commit, with the changed behavior in the message.
- Prove first: `bun test`, `cd proxy && node --test test/`,
  `omp plugin doctor`, and on the billing path one live turn with the budget
  read before and after.
- Never commit a capture log, a credential export (`omp auth`), a copy of
  `~/.omp/agent/agent.db`, the tenant and quota caches,
  `proxy/credentials.json`, a `*.key` file, or a proxy data directory. The proxy
  refuses a data directory inside a git worktree.
- Review a shaping change for the whole client shape, a flat `api_budget`, an
  accepted reasoning level, and agreement between the extension and the proxy.

## Code conventions

- The extension is TypeScript ESM loaded as source; relative imports keep the
  `.js` specifier (`./lib/provider.js`) although the file is `.ts`.
- The proxy is plain `.mjs` on Node 20.10+, with no TypeScript and no
  dependencies; its tests use `node --test`, so no Bun-only APIs there.
- Neither package has a runtime dependency: `node:` built-ins and the host's
  `fetch`.
- The proxy never reads ambient `MISTRAL_API_KEY`; a static key comes only from
  `VIBE_API_KEY`, `--api-key` or `--api-key-file`.
- Comments explain behavior and constraints, not history, and cite the finding
  they protect.
- Wire values are captured, never invented; ids, ladders, headers and compat
  keys come from a capture, the OMP binary or vendor docs. The extension and the
  proxy each hold a copy by design.
- LF endings: `.gitattributes` pins `* text=auto eol=lf`, so a CRLF write shows
  as a whole-file diff.
