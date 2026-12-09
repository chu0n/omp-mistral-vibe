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

**Use Mistral Vibe's coding workflow inside OMP, without running the Vibe CLI
or a separate agent process.** This plugin adds **Mistral Vibe**
(`mistral-vibe`) alongside OMP's built-in **Mistral** (`mistral`) provider.
It does not replace or modify the built-in provider.

You do **not** need this plugin merely to call Mistral models from OMP. Use the
built-in provider if its models, sign-in, and request behavior meet your needs.
This plugin is for users who specifically want:

- The Vibe account's live coding-model catalogue, with reviewed prices and
  model-specific reasoning levels.
- An explicit Vibe CLI-compatible request contract: client metadata, user agent,
  session affinity, and credential-scoped tenant headers.
- Vibe budget visibility and dedicated diagnostics inside OMP, with browser,
  API-key, and experimental device-code sign-in.

The difference is the **provider integration and request contract**, not a
different inference service or a guaranteed billing discount. Built-in sign-in
features can change between OMP versions; a browser login or Vibe-issued key
alone does not prove which allowance pays for a request.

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

Then, inside a new OMP session:

```text
/login   →   Mistral Vibe   →   yes (risk gate)   →   1 (launch browser)
```

That is the whole setup: the browser approves Mistral's official sign-in, the
console mints a long-lived Vibe API key, and turns through **Mistral Vibe** carry
the client shape that reached the Vibe seat in the dated
[billing control](https://github.com/chu0n/omp-mistral-vibe/blob/main/docs/evidence.md#r1-billing-attribution).
This is measured behavior, not a routing guarantee. Working on the source instead?
`git clone https://github.com/chu0n/omp-mistral-vibe` and run `omp plugin link .`
in the checkout.

Needs OMP, a Mistral account with an active Vibe plan or a Vibe API key, and
nothing else. No runtime dependencies, no build step.

## First turn

```sh
omp -p 'reply ok' --model mistral-vibe/mistral-large-4-0
```

A healthy turn shows a thinking block when the level is not `off`, then the
answer, then usage on the closing chunk. Check the wiring without printing the
token:

```text
/mistral-vibe doctor
```

`Endpoint <base URL>`, `Credential present`, both probe codes, and a session
prefix. A `401` means the credential or tenant headers are missing; a `402` means
a request reached the exhausted API allowance; a `520` is a Cloudflare outage at
Mistral. `omp models mistral-vibe` lists the seat's current roster after sign-in;
before a credential exists it prints `No models matching "mistral-vibe"`, which is
OMP hiding an unauthenticated OAuth provider, not an install failure.

## What it does

- Registers the Vibe seat as one native provider with one login entry and three
  methods behind a typed risk gate.
- Uses the seat's live `/model-catalog` membership by default, enriched with
  exact reviewed prices, context, and reasoning policy. The supported
  `oauth.modifyModels` projection replaces the host's provider-keyed cached rows
  with the current credential's scoped roster and restores per-row price state.
  Set `MISTRAL_VIBE_LIVE_MODELS=0` for the deterministic reviewed table when you
  do not want discovery.
- Paints the seat meter from OMP's native usage cache and shapes every request to
  match Vibe CLI 3.2.1, including typed thinking parts and reasoning clamping.
- Ships an optional standalone proxy for clients that cannot load an extension.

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
| OMP | `19.4.9` is the tested host. Live membership is the default; the projection repairs the host's provider-keyed cache. Static reviewed membership is available with `MISTRAL_VIBE_LIVE_MODELS=0`. See [docs/omp.md](https://github.com/chu0n/omp-mistral-vibe/blob/main/docs/omp.md#catalogue-limits-on-stock-omp) |
| A Mistral account with a Vibe plan, or a Vibe API key | A key comes from Code › Vibe CLI and must expose a Vibe budget |
| Bun | Runs the test suite and the capture proxy; OMP loads the TypeScript extension itself |
| Node.js `20.10` or newer | Only for the optional standalone proxy |
| Network | `https://api.mistral.ai`, the console origin, and `https://auth.mistral.ai` for the device-grant fallback |

Scope is one account holder using their own Vibe plan. Membership is the live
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
Mistral AI or the Oh My Pi project. It uses Mistral's public console sign-in and
the public API surface that the Mistral Vibe CLI uses, with the account holder's
own subscription. Vendor changes can break the request shape; the
seat-versus-allowance routing is a measured behavior, not a contractual guarantee.

Logos identify the software involved: the Mistral mark belongs to Mistral AI, and
the Oh My Pi mark belongs to the Oh My Pi project
([can1357/oh-my-pi](https://github.com/can1357/oh-my-pi), omp.sh). No trademark
right is claimed over either.
