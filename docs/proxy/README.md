# Proxy documentation

This directory documents `proxy/`, the optional standalone proxy in this
repository. It speaks OpenAI Chat Completions, OpenAI Responses, and Anthropic
Messages, and converts all three into one Vibe-shaped upstream request. It is a
separate artifact from the OMP extension: the extension registers a provider
inside OMP, the proxy is a local HTTP server for any supported client, and
neither imports the other.

The root [documentation map](../README.md) covers the extension. These pages
cover the proxy. Where a statement is shared, it cites the evidence ledger in
[findings](../findings.md) rather than restating the evidence.

## Documents

| Document | Audience | Purpose |
|---|---|---|
| [proxy/README](../../proxy/README.md) | user | Install, sign in, run, point a client at it, every route and flag, limits, vendor risk. |
| [design](design.md) | integrator, maintainer | Module map, request lifecycle, shaping and translation rules, the HTTP surface, configuration precedence, portability, tests, and the findings each behaviour implements. |
| [security](security.md) | user, maintainer, security reviewer | Threat model, credential storage, client authentication, loopback and origin guards, redaction, OIDC rotation, known limits. |

## Reading paths

**Install and use.** [proxy/README](../../proxy/README.md) only. It carries the
sign-in prompt wording, the routes, the flags, the environment, and the client
recipes, so a user never needs the design pages.

**Integrate or port.** [design](design.md) →
[protocol/requests](../protocol/requests.md) →
[protocol/streaming](../protocol/streaming.md) → [billing](../billing.md).
The design page states what the proxy does; the protocol pages state the wire
contract it reproduces; the billing page states why the shape matters.

**Review the security posture.** [security](security.md) →
[findings](../findings.md) → the repository [SECURITY](../../SECURITY.md). The
security page lists the assets and the guards; the ledger carries the evidence
for the billing and credential claims; the repository policy covers reporting.

**Maintain.** [design](design.md) → [findings](../findings.md) →
[proxy/README](../../proxy/README.md). The maintenance section of the design
page names the single table to edit for a model change and the checks that
follow it.

## Conventions

- **Finding IDs.** Claims that depend on a capture or a vendor statement cite
  an entry from [findings](../findings.md), such as `B-5` or `P-23`; the
  ledger defines the prefixes. A claim that is code-level is stated as such
  and cites the module.
- **Placeholders, not values.** `<user code>`, `<verification URI>`,
  `<client token>`, `<vibe key>`, `<data dir>`, `<org id>`, and `<workspace id>`
  stand in for values. No document here carries a credential, a tenant id, an
  email address, or an absolute local path.
- **Version provenance.** Behaviour is described against the implemented
  version of `proxy/` and Node 20.10 or newer. Wire behaviour cites the
  captures taken against Vibe CLI 3.2.0 and OMP 19.4.1, as the ledger records
  them.
- **Link, do not duplicate.** The route and flag tables live in
  [proxy/README](../../proxy/README.md); the design page links to them and
  documents only the rules behind them.

## Scope

These pages describe the shipped proxy: three client dialects, six seat models,
one credential, one local server. They do not describe legacy
`/v1/completions`, embeddings, OCR, audio, files, batches, server-side
Responses state, Anthropic `count_tokens`, multiple accounts, or a management
interface; the proxy implements none of those.
