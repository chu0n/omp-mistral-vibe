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

---

## Why this plugin?

**Mistral Vibe's seat models inside OMP, with no Vibe CLI and no side process.**
This plugin registers `mistral-vibe` beside OMP's built-in `mistral` provider and
leaves that provider untouched. Reach for it when you want, in one integration:

- the Vibe account's live coding roster, reviewed prices and reasoning levels;
- a Vibe CLI-compatible request contract, including client metadata, session
  affinity and credential-scoped tenant headers;
- seat budget visibility and dedicated diagnostics inside OMP, with browser OIDC
  (the workspace is chosen after the browser returns) and an explicit API-key
  method.

OMP's built-in provider also signs in to Vibe, but it mints an API key and serves
the generic Mistral catalogue. What this plugin adds is the OIDC/tenant
integration and the request contract — not a different inference service, and not
a guaranteed billing discount: neither a browser login nor a Vibe-issued key
proves which allowance pays for a request.

### A documented reference

This repository is intentionally over-documented: the sign-in and tenant ordering,
the wire contract, every host seam it relies on, and each failure class it can hit
are recorded with dates and reproducible checks under [`docs/`](docs/), including
the questions still open. A project that wants to bridge another harness, or
another seat, can read it as a specification; the extension is small, and the
docs explain why each field and guard exists.

> [!WARNING]
> **Unofficial integration; use at your own risk.** Mistral's published policy
> assigns third-party coding tools and harnesses to the **API allowance**.
> A dated test of this plugin measured Vibe-seat attribution, but neither the
> plugin nor its login can guarantee that routing now or in the future.
> API allowance or prepaid PAYG credits may be consumed, and Mistral may limit,
> lock, suspend, or ban an account. Every explicit login asks you to accept
> these risks. Choosing this provider instead of OMP's built-in Mistral is an
> explicit choice of integration—not a vendor-approved promise of seat billing.
> See [billing evidence and policy](https://github.com/chu0n/omp-mistral-vibe/blob/main/docs/evidence.md#r1-billing-attribution).

## Install

```sh
omp plugin install omp-mistral-vibe
```

To try a checkout without installing it, load the entry for one run:

```sh
omp -e /path/to/omp-mistral-vibe/extensions/index.ts
```

Then, inside a new OMP session:

```text
/login   →   Mistral Vibe   →   yes (risk gate)   →   1 (launch browser)
```

The default browser flow uses Mistral's OIDC authorization code with PKCE. OMP
stores the validated ID token and rotating refresh token; the plugin does not
borrow Vibe CLI credentials. An explicit API-key method remains, and a headless
host can pick the device grant with `MISTRAL_VIBE_METHOD=device_code`. Signing in
again adds a row OMP can route to. Turns through **Mistral Vibe** carry the client
shape that reached the Vibe seat in the dated
[billing control](https://github.com/chu0n/omp-mistral-vibe/blob/main/docs/evidence.md#r1-billing-attribution).
This is measured behavior, not a routing guarantee. Working on the source instead?
`git clone https://github.com/chu0n/omp-mistral-vibe`, then run
`omp plugin link .` in the checkout — add `--profile <name>` to keep it out of the
default profile.

Needs OMP and a Mistral account permitted to use the coding models.
No runtime dependencies, no build step.

## First turn

```sh
omp -p 'reply ok' --model mistral-vibe/mistral-large-4-0
```

Add `--mistral-vibe-max-tokens 512` for an explicit output limit.
Without that flag or an explicit SDK cap, the plugin sends no implicit ceiling.

A healthy turn shows the answer and any enabled reasoning. Complete vendor usage
frames supply token counts; missing or incomplete usage stays marked unknown.
Check the wiring without printing the token:

```text
/mistral-vibe doctor
```

`Endpoint <base URL>`, `Credential present`, both probe codes, and a session
prefix. A `401` means the credential or tenant headers were rejected. A `402`
from the billing probe does not identify the allowance used by a chat turn.
For chat errors, distinguish `billing_vibe_budget_exhausted` from
`billing_api_budget_exhausted`; HTTP status alone is not enough. A `520` is a
Cloudflare outage at Mistral. `omp models mistral-vibe` lists the seat's current roster after sign-in;
before a credential exists it prints `No models matching "mistral-vibe"`, which is
OMP hiding an unauthenticated OAuth provider, not an install failure.

## What it does

- Registers one native provider with one login entry and explicit sign-in methods
  behind a typed risk gate.
- Uses the seat's live `/model-catalog` membership by default, enriched with
  exact reviewed prices, context, and reasoning policy. The supported
  `oauth.modifyModels` projects the first stored OAuth row's roster into OMP's
  shared picker. It never uses another account's roster as a fallback.
  Set `MISTRAL_VIBE_LIVE_MODELS=0` for the deterministic reviewed table when you
  do not want discovery.
- Reads the seat meter through OMP's native usage cache. Requests use OMP's native
  Chat Completions adapter with Mistral-specific settings and Vibe routing
  metadata, without claiming the Vibe CLI version or sending machine details.
  Missing token usage remains unknown.
- The repository also holds an optional standalone proxy for clients that cannot
  load an extension. It is source-only and not part of the npm package.

## Two allowances, one request

Mistral plans can expose separate **Vibe usage** and **API usage** allowances.
When the applicable included allowance is exhausted, enabled PAYG can draw from
prepaid credits; otherwise requests may be refused. The vendor decides the
billing bucket—not the provider's display name or the presence of a Vibe budget.

In the dated 2026-12-04 control, changing `metadata.call_source` changed observed
attribution. This plugin preserves that field and the wider Vibe client shape.
That observation is not a universal routing rule: Mistral's
[current policy](https://docs.mistral.ai/admin/billing-usage/subscriptions)
assigns third-party harness usage to the API allowance. Do not assume that
OMP's built-in provider always bills API usage or that this plugin always bills
Vibe usage. The displayed account meters help monitor usage, but cannot
attribute a single turn or guarantee future charges.

The request-shape technique has public prior art (`vibe2api`, `mistral-gateway`,
`mistral2api`, `miserable-proxy`, `smol-omp-vibe-acp`). This repository's part is
the OMP-native integration, the tenant-before-refresh ordering, and the dated
evidence, not the idea.

## Requirements

| Requirement | Detail |
|---|---|
| OMP | Packed loopback smoke targets `19.8.14`. Live membership is the default; set `MISTRAL_VIBE_LIVE_MODELS=0` for the static reviewed catalogue. See [docs/omp.md](https://github.com/chu0n/omp-mistral-vibe/blob/main/docs/omp.md#catalogue-limits-on-stock-omp) |
| A Mistral account with coding-model access | A missing budget meter can reflect account permissions; it is not an authentication or billing guarantee |
| Bun | Runs the test suite and the capture proxy; OMP loads the TypeScript extension itself |
| Node.js `20.10` or newer | Only for the optional standalone proxy |
| Network | `https://api.mistral.ai` for turns and meters, `https://auth.mistral.ai` for sign-in and token refresh |

Scope is one account holder per sign-in using their own Vibe plan; OMP pools
several sign-ins of one provider, so several accounts or workspaces can be
stored and routed between. Membership is the live
seat roster by default, with reviewed enrichment and `MISTRAL_VIBE_LIVE_MODELS=0`
as the static opt-out; prices and policy are in
[docs/models.md](https://github.com/chu0n/omp-mistral-vibe/blob/main/docs/models.md).
Embeddings, OCR, audio, files, and batches are not implemented. The provider does
not bypass billing, share credentials, or replace OMP's session, plugin, or skill
systems. It is not an Agent Client Protocol server.

## Where to read next

| Task | Page |
|---|---|
| Install, verify, first turn | This page, then [docs/user-guide.md](https://github.com/chu0n/omp-mistral-vibe/blob/main/docs/user-guide.md) for alternate sign-in and settings |
| Commands, status row, environment, logout, uninstall | [docs/user-guide.md](https://github.com/chu0n/omp-mistral-vibe/blob/main/docs/user-guide.md) |
| A turn failed, stalled, or was misbilled | [docs/diagnostics.md](https://github.com/chu0n/omp-mistral-vibe/blob/main/docs/diagnostics.md) |
| The exact wire contract, metadata, stream | [docs/protocol.md](https://github.com/chu0n/omp-mistral-vibe/blob/main/docs/protocol.md) |
| Prices, context, output policy, reasoning ladders | [docs/models.md](https://github.com/chu0n/omp-mistral-vibe/blob/main/docs/models.md) |
| OMP version support, host seams, upgrade gates | [docs/omp.md](https://github.com/chu0n/omp-mistral-vibe/blob/main/docs/omp.md) |
| How a claim was established, or what is open | [docs/evidence.md](https://github.com/chu0n/omp-mistral-vibe/blob/main/docs/evidence.md) |
| What changed between releases | [CHANGELOG.md](https://github.com/chu0n/omp-mistral-vibe/blob/main/CHANGELOG.md) |
| Use the seat from a non-OMP client | [proxy/README.md](proxy/README.md) |
| Contribute, run checks, cut a release | [CONTRIBUTING.md](https://github.com/chu0n/omp-mistral-vibe/blob/main/CONTRIBUTING.md) |
| Report a vulnerability | [SECURITY.md](https://github.com/chu0n/omp-mistral-vibe/blob/main/SECURITY.md) |

## License

MIT, see [LICENSE](LICENSE).

This is an unofficial integration. It is not affiliated with or endorsed by
Mistral AI or the Oh My Pi project. It uses Mistral's public OIDC sign-in (the
API-key method stores a key the account holder provides) and the public API
surface that the Mistral Vibe CLI uses, with the account holder's own
subscription. Vendor changes can break the request shape; the
seat-versus-allowance routing is a measured behavior, not a contractual guarantee.

Logos identify the software involved: the Mistral mark belongs to Mistral AI, and
the Oh My Pi mark belongs to the Oh My Pi project
([can1357/oh-my-pi](https://github.com/can1357/oh-my-pi), omp.sh). No trademark
right is claimed over either.
