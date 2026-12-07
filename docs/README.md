# Documentation

The documentation set is flat: pages live directly under `docs/`, the proxy package keeps its README beside its code, and each page owns one concern. Pick the task you have, then follow the links for depth.

## Start here

| Page | Read it when |
|---|---|
| [getting-started.md](getting-started.md) | You have a checkout and need the provider installed, signed in, verified with a first turn, logged out, or removed. |
| [user-guide.md](user-guide.md) | The provider works and you want the commands, status bar, configuration, model choices, or privacy controls. |

New to the project? Read the [project README](../README.md) first, then getting-started.

## Guides

| Page | Read it when |
|---|---|
| [diagnostics.md](diagnostics.md) | A turn fails, stalls, or is slow; `doctor` reports an error; the meters disagree; a credential block or timeout is suspected. |
| [porting.md](porting.md) | You want the same Vibe-seat client in another harness, or you need the contract and test checklist rather than this OMP implementation. |
| [proxy/README.md](../proxy/README.md) | You want the standalone proxy: install, sign in, serve, connect a client, endpoints, flags, and limits. |

## Reference

| Page | Read it when |
|---|---|
| [billing.md](billing.md) | You need to know which allowance a turn reaches, how the budget endpoint is read, or how the credential lifecycle works. |
| [models.md](models.md) | You need the catalogue: wire ids, context windows, output caps, prices, free tier, and reasoning ladders. |
| [protocol.md](protocol.md) | You need the wire contract: headers, metadata, per-call fields, streaming, and session identity. |
| [architecture.md](architecture.md) | You need the components, request lifecycle, state ownership, or the reason behind a module boundary. |
| [omp.md](omp.md) | You need the OMP extension surface this provider relies on, the version matrix, or the upgrade gates. |
| [proxy-internals.md](proxy-internals.md) | You need the proxy's modules, dialect translation, request guards, error map, or known limits. |
| [evidence.md](evidence.md) | You need to know how a claim was established, how confident it is, or what remains open. |

## Project

| Page | Read it when |
|---|---|
| [README.md](../README.md) | You want the project overview, quick start, command and model summaries, or documentation map. |
| [HANDOFF.md](../HANDOFF.md) | You need the current release state, known caveats, and deferred work. |
| [recheck-omp-19.4.8.md](recheck-omp-19.4.8.md) | You are picking up the OMP `19.4.6`–`19.4.8` changelog triage: what was read, what is still unverified, the tests that would settle each item, and the two OMP profiles used to test. |
| [SECURITY.md](../SECURITY.md) | You need the credential model, logging rules, proxy exposure model, or the private reporting channel. |
| [LICENSE](../LICENSE) | You need the license terms. |

## Contributing

| Page | Read it when |
|---|---|
| [CONTRIBUTING.md](../CONTRIBUTING.md) | You are preparing a change: workflow, checks, evidence discipline, and change procedures. |
| [development.md](development.md) | You need local setup, the test suites, the repository layout, or the release checks. |

## Which page for which task

| Task | Read |
|---|---|
| Install, sign in, run a first turn, uninstall | [getting-started.md](getting-started.md) |
| Check usage, change the status bar, choose a model, switch sign-in method | [user-guide.md](user-guide.md) |
| Understand why a turn billed the API allowance | [billing.md](billing.md), then [diagnostics.md](diagnostics.md) |
| Look up a price, context window, output cap, or thinking level | [models.md](models.md) |
| See the exact headers and request body | [protocol.md](protocol.md) |
| Understand the code layout or a design tradeoff | [architecture.md](architecture.md) |
| Check whether an OMP release is supported | [omp.md](omp.md) |
| Diagnose `401`, `402`, a block, a timeout, or a stall | [diagnostics.md](diagnostics.md) |
| Run or connect the standalone proxy | [proxy/README.md](../proxy/README.md) |
| Change the proxy or audit its guards | [proxy-internals.md](proxy-internals.md) |
| Build the same client for another harness | [porting.md](porting.md) |
| Verify a claim or review the open questions | [evidence.md](evidence.md) |
| Run tests or prepare a release | [development.md](development.md), [CONTRIBUTING.md](../CONTRIBUTING.md) |

## Conventions

- Links are relative. Commands run from the repository root unless a heading says otherwise.
- No document carries a credential value, tenant id, account email, or absolute local path. Placeholders are angle-bracketed: `<repository-url>`, `<id token>`, `<org id>`, `<session id>`.
- A statement that can change with a release names the version it was checked against. The tested releases are listed once, in the [compatibility matrix](omp.md#compatibility-matrix).
- Each fact has one home. A page that needs a fact states it briefly and links to the owner rather than restating the detail.
- Claims are sourced from the code, a live capture, or vendor documentation. An unsettled question is recorded in [evidence.md](evidence.md) rather than softened in a guide.

## Adding or moving a page

The set is intentionally flat; do not add subdirectories under `docs/`. Add a new page to the matching section above, give it one purpose, and link it from the page that sends a reader there. A behavior change updates the page that owns it in the same commit.
