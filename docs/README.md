# Documentation map

This documentation covers one thing: the Mistral Vibe seat consumed by a
coding agent, so that the agent uses the account's seat and not its API
allowance. It is written for four audiences — users, integrators, maintainers,
and researchers — and every load-bearing statement traces back to the evidence
ledger or to the source, not to prose alone.

## Documents

| Document | Audience | Purpose |
|---|---|---|
| [README](../README.md) | user | The provider at a glance: model table, billing in one paragraph, install, login, commands, environment. |
| [CONTRIBUTING](../CONTRIBUTING.md) | maintainer | Contribution workflow: setup, checks, change procedures, evidence discipline. |
| [SECURITY](../SECURITY.md) | user, maintainer | Supported versions, private vulnerability reporting, and the credential and logging model. |
| [docs/README](README.md) | user, integrator, maintainer, researcher | This map: audiences, reading paths, conventions, maintenance rule. |
| [architecture](architecture.md) | maintainer | Module boundaries and the path from sign-in to a streamed, shaped request. |
| [findings](findings.md) | researcher, maintainer | Canonical evidence ledger: IDs (`B-`, `P-`, `R-`, `M-`, `O-`, `S-`, `C-`, `F-`), evidence class, status, code location; open questions (`Q-`). |
| [billing](billing.md) | integrator, maintainer | Which allowance a request reaches, the request shape that decides it, and how to verify the meters. |
| [pricing](pricing.md) | user, maintainer | List prices, context windows, output caps, and their sources. |
| [reasoning](reasoning.md) | integrator, maintainer | Per-model effort ladders, the clamp, and typed thinking parts. |
| [protocol/requests](protocol/requests.md) | integrator | Headers, body keys, the metadata block, per-call fields, and the fields the API rejects. |
| [protocol/streaming](protocol/streaming.md) | integrator | SSE framing, typed content parts, and observed timing. |
| [protocol/sessions](protocol/sessions.md) | integrator | Session identity, turn boundaries, and the prefix cache. |
| [omp/extension-api](omp/extension-api.md) | integrator | The OMP extension surface: model keys that survive projection, events, and credential and session access. |
| [omp/compatibility](omp/compatibility.md) | maintainer | Version matrix: what each OMP release supports and what changed. |
| [guides/install](guides/install.md) | user | Install, sign in, and verify the provider. |
| [guides/commands](guides/commands.md) | user | The `/mistral-vibe` commands and their output. |
| [guides/diagnostics](guides/diagnostics.md) | user, maintainer | Stalls, outages, credential blocks, and the timing capture. |
| [guides/capture-proxy](guides/capture-proxy.md) | researcher, maintainer | The capture proxy: mock and forward modes, log schema, and how to point a client at it. |
| [guides/porting](guides/porting.md) | integrator | Building a Vibe-plan provider for another harness. |
| [proxy/README](../proxy/README.md) | user, integrator | The optional standalone proxy: install, sign in, serve, point a client at it, and its security and limits. |
| [proxy/design](proxy/design.md) | integrator, maintainer | The proxy's modules, request lifecycle, shaping and translation rules, error map, and limits. |
| [proxy/security](proxy/security.md) | user, maintainer | The proxy's threat model, credential store, guards, redaction, and known limits. |

## Reading paths

**Install and use.** [guides/install](guides/install.md) →
[guides/commands](guides/commands.md) → [pricing](pricing.md). The first two
get a signed-in provider serving turns; the third explains the numbers the
spend meter shows. The standalone proxy has its own install, sign-in, and
client setup in [proxy/README](../proxy/README.md).

**Understand billing.** [billing](billing.md) →
[protocol/requests](protocol/requests.md) → the `B-` findings in
[findings](findings.md). The point of the sequence is that the seat is chosen
by the request shape, not by the editor, so the relevant code is the metadata
and header construction, not the sign-in.

**Port to another harness.** [guides/porting](guides/porting.md) →
[findings](findings.md) → [protocol/requests](protocol/requests.md) →
[reasoning](reasoning.md) → [pricing](pricing.md) →
[omp/extension-api](omp/extension-api.md). The porting guide is the recipe;
the ledger is the evidence behind each step; the OMP page is what a host
surface must be able to express. A host that can set only an OpenAI base URL
uses the [standalone proxy](../proxy/README.md) instead of registering a
provider.

**Maintain and upgrade.** [architecture](architecture.md) →
[findings](findings.md) → [omp/compatibility](omp/compatibility.md) →
[guides/capture-proxy](guides/capture-proxy.md) →
[guides/diagnostics](guides/diagnostics.md). Start with the module map, then
check which release the statements depend on and how to re-measure them.

## Document conventions

- **Evidence classes live in [findings](findings.md).** Measured, Verified in
  code, Documented, and Open are defined there once. Every other document
  cites a finding ID — `(B-4)`, `(P-13)` — and does not restate its
  confidence. A claim with no finding is either code-level and marked as such
  or it does not belong in the prose.
- **Version provenance is explicit.** Any statement that can change with a
  release names the version it was checked against, inline: "captured against
  CLI 3.2.0 and OMP 19.4.1". The running list of what changed per release
  lives in [omp/compatibility](omp/compatibility.md).
- **No secrets, no personal data.** Documentation and capture logs carry no
  token, credential value, organization or workspace id, email address, or
  absolute local path. Placeholders are angle-bracketed — `<id token>`,
  `<org id>`, `<session id>`, `<workspace id>` — and API examples use
  `https://api.mistral.ai/v1`. The capture proxy records the `authorization`
  header as a length only.
- **Link, do not duplicate.** Each fact has one home. A document that needs a
  fact states it in a sentence and links to the owner, so a correction happens
  once.
- **Unsettled items go to the ledger.** A question that cannot be answered
  from a capture, the code, or a vendor document becomes a `Q-` entry in
  [findings](findings.md), not a hedge in the prose. Nothing is described as
  planned or forthcoming; the documents describe what exists.

## Maintenance rule

A change in behavior updates [findings](findings.md) and every affected
document in the same commit. A code change with a stale ledger is a defect,
not a follow-up.

1. Add or amend the finding. Keep the ID stable, set the evidence class and
   status, and point at the code location that implements it.
2. Update the documents that depend on it in the same commit — including
   [proxy/README](../proxy/README.md) when the companion's behavior changes —
   and follow the links that point at them.
3. A price, model id, context window, or output cap changes in one place in
   the code and in [pricing](pricing.md) in the same commit.
4. An OMP release updates [omp/compatibility](omp/compatibility.md) and
   re-checks [omp/extension-api](omp/extension-api.md); a capability that
   regressed is removed rather than footnoted.
5. A capture that contradicts a finding revises the finding first. The prose
   follows the ledger, never the other way round.
6. A statement that cannot be sourced is marked Open in the ledger, with the
   test that would settle it, and is not hardened in a guide.
