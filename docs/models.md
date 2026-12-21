# Models, prices, and reasoning

The extension **defaults to the seat's live roster** as membership. Vibe `3.2.4`
answers `/model-catalog?surface=vibe-code` with the ids the signed-in credential
may run; `MISTRAL_VIBE_LIVE_MODELS=0` switches to the deterministic reviewed table
below. The reviewed rows carry what that schema does not — prices, output policy,
display names, and ladders. Live mode keeps reviewed enrichment and the
identity-scoped fallback. The host's provider-keyed cache can still suppress a
network refresh, but the live projection replaces its rows with the current
credential's scoped roster, so another account's cached ids are not shown. The host
still passes no cancellation signal; the static opt-out avoids both dependencies.

The static opt-out also declares a provider-wide `pricing-status: free` rule. It
has exactly one zero-rate row, so the reviewed free row renders `free` even for a
legacy API-key credential. By default, the provider registers a bootstrap row to
enable OMP's supported `oauth.modifyModels` projection, then removes it; the
projection restores per-row pricing and null limits after the host allowlist
rebuild. Console-minted and pasted keys are stored in OAuth shape with `mode: "api_key"`
so that live modifier applies.

Default live membership:

| Attempt outcome | Active membership |
|---|---|
| Successful response with ids | Exactly those ids; a reviewed id keeps its reviewed price, name, and output policy |
| Successful empty response | No models. It is not an error and does not resurrect the reviewed rows |
| `401` or `403` | The stored roster is retired as a tombstone and never served. The picker keeps the reviewed rows and `/mistral-vibe status` reports `auth-rejected`; a later failure uses the reviewed floor, not the retired list |
| Network, HTTP, or parse failure | The identity-scoped last-good roster; with none, the reviewed rows labelled as fallback |
| Cancellation or deadline | Nothing published or persisted |

Rosters are scoped to profile, endpoint, credential, and tenant, and an attempt
captures that identity before its first await. A login or workspace change that
lands mid-flight therefore cannot publish or persist the reply under another
identity.

An unreviewed live row keeps the seat's context and reasoning ladder. On standard
Mistral endpoints, the extension can fill prices and local output limits from
Mistral's public model cards by exact API ID. That lookup sends no seat credentials
and cannot add models to the roster. Missing facts stay unknown, and the native
wrapper omits every implicit wire cap. A single legacy API-key row is migrated
to the OAuth shape on session start. A multi-account store or a host without the
auth API still needs one re-login for live mode. The static opt-out labels the
free row without the hook.

Prices are USD per million tokens and are Mistral's list prices for the same
tokens on the API. The seat bills as a subscription, so these numbers are not an
invoice; they exist so the host's cost readout reports a real figure instead of
"free".

## The reviewed rows

| Wire id | Display name | Context | Local budget | Vision | Wire levels | Input | Cached | Output |
|---|---|---|---|---|---|---|---|---|
| `mistral-large-4-0` | Mistral Large 4 | 1,048,576 | 32000 | yes | low, medium, high | 0.70 | 0.07 | 2.10 |
| `mistral-5-0-flash` | Mistral 5 Flash (Preview) | 1,048,576 | 256000 | yes | low, high, max | 0.21 | 0.025 | 0.60 |
| `mistral-5-0-nano` | Mistral 5 Nano (Preview) | 1,048,576 | 256000 | yes | low, high, max | 0.105 | 0.0125 | 0.30 |
| `mistral-medium-latest` | Mistral Medium 3.5 (deprecated) | 262,144 | 32000 | yes | none, high | 1.50 | 0.15 | 7.50 |
| `zai-glm-5-3` | GLM 5.3 (Mistral Hosted) | 1,048,576 | 128000 | no | low, high, max | 1.40 | 0.14 | 4.40 |
| `zai-glm-5-3-flash` | GLM 5.3 Flash | 1,048,576 | 128000 | yes | low, high, max | 0.15 | 0.03 | 0.50 |
| `zai-glm-5-3-flash-vibe-free` | GLM 5.3 Flash (Vibe free) | 262,144 | 32000 | yes | low, high, max | 0 | 0 | 0 |
| `deepseek-v4-1-flash-1017` | DeepSeek V4.1 Flash | 1,048,576 | 128000 | yes | none, low, high, xhigh, max | 0.30 | 0.007 | 1.20 |

Every value in the local-budget column is planning policy. No `max_tokens` is
sent implicitly for any row, whether or not the vendor publishes a limit. Context
and the budget are tokens; the last three columns are USD per million tokens.

Three properties are deliberate:

- `cacheWrite` is 0 on every row. Mistral publishes no separate cache-write fee,
  so the fourth cost rate stays zero everywhere.
- Context and vision come from the seat catalogue as the Vibe CLI caches it. That
  cache records no prices or output caps.
- The wire-levels column lists what the model accepts on the wire. It is not the
  same as the levels the picker shows; see [Reasoning ladders](#reasoning-ladders).

The table is the static membership (`MISTRAL_VIBE_LIVE_MODELS=0`) and the policy
data. In live mode a reviewed id the catalogue omits is not registered; a live id
the table omits keeps the seat's context and ladder. Prices and a local output
limit may come from a matching public card. The separate proxy does not fetch that feed.

Roster validity follows Vibe's ADR 0014 parser. One malformed entry — bad id,
label, or capability types, or a non-numeric advertised context — is skipped while
the other entries stay live; only a top-level payload that is not a catalogue
fails the attempt and falls back. A valid but ineligible entry (no tool calls,
another provider, a plan lock) is dropped too, so a successful roster can
legitimately be empty. A stored roster expires after Vibe's 30-day cache window;
an invalid stored row is skipped rather than discarding the snapshot.

## How models are addressed

OMP registers the provider as `mistral-vibe`, so each model is addressed as
`mistral-vibe/<wire id>`; the display name is what the picker and the model
detail show. The proxy serves the bare wire ids at its own `/v1` base and strips a
provider prefix before lookup, so `mistral-vibe/mistral-large-4-0` and
`mistral-large-4-0` both resolve. The proxy also accepts public aliases —
`mistral-large`, `mistral-large-4`, `mistral-large-latest`, `mistral-5-flash`,
`mistral-5-nano`, `mistral-medium`,
`mistral-medium-3.5`, `glm-5.3`, `glm-5.3-flash`, `deepseek-v4.1-flash` — and
always answers with the canonical seat id. An alias resolves only while its target
is in the active roster.

## Where the table lives

| Symbol | File | Role |
|---|---|---|
| `REVIEWED_CATALOG` | `extensions/lib/catalog.ts` | one reviewed row per known model: `id`, `name`, `contextWindow`, `vision`, `cost`, `reasoning`, optional `maxOutput` |
| `modelConfig()` | `extensions/lib/catalog.ts` | projects a reviewed row, plus any live facts, into the host's model shape |
| `unpricedModelConfig()` | `extensions/lib/catalog.ts` | projects a live id with zero rates, `pricingStatus: "unknown"`, the vendor context or null, the vendor ladder, and null planning limits |
| `catalogueFromLive()` | `extensions/lib/catalog.ts` | applies membership: reviewed ids keep reviewed policy, every live id is included |
| `REVIEWED_MODEL_COUNT` | `extensions/lib/catalog.ts` | enrichment length for tests; never reported as live membership |
| `CATALOG` | `proxy/catalog.mjs` | the same reviewed rows as offline policy data, with the public aliases above |
| `createRoster()` | `proxy/roster.mjs` | the proxy's live roster: fetch, identity-scoped cache, reviewed fallback, lookup |

`tests/unit.test.ts` compares the proxy table with the extension table row by row
— id, name, context window, vision flag, ladder, effective output cap, and all
four prices — so a one-sided edit fails the suite. Live membership is separate:
both packages fetch it independently and neither imports the other. The edit
procedure is in [CONTRIBUTING.md](../CONTRIBUTING.md#model-price-and-ladder-changes).

## What the host shows

`cost` has four rates: input, output, cache read, cache write. OMP drops
`pricingStatus` from an extension registration and from discovered rows. The
plugin's `oauth.modifyModels` projection runs after that rebuild and restores the
state:

| Condition | Rendering |
|---|---|
| Reviewed all-zero row | `free` after the modifier |
| Unreviewed all-zero row | `unknown`; never invented as free |
| Any rate non-zero | `fixed` (the rates alone decide) |

The static opt-out also sets a provider-wide `pricing-status: free` rule. Because
only the reviewed free row has zero rates, it renders correctly without relying on
the OAuth-only hook, including for a legacy API-key login. In live mode the
provider registers a non-empty `models` bootstrap and the OAuth-gated modifier;
console-minted and pasted Vibe keys are stored as OAuth credentials with
`mode: "api_key"`. Every reviewed paid id still needs non-zero `input` and
`output`.

## Context and output limits

| Id | Vendor-published output cap (not sent) | Local budget (`maxTokens`) | Default wire `max_tokens` |
|---|---|---|---|
| `mistral-large-4-0` | none | 32000 | omitted |
| `mistral-5-0-flash` | 256000 | 256000 | omitted |
| `mistral-5-0-nano` | 256000 | 256000 | omitted |
| `mistral-medium-latest` | none | 32000 | omitted |
| `zai-glm-5-3` | 128000 | 128000 | omitted |
| `zai-glm-5-3-flash` | 128000 | 128000 | omitted |
| `zai-glm-5-3-flash-vibe-free` | none | 32000 | omitted |
| `deepseek-v4-1-flash-1017` | 128000 | 128000 | omitted |
| Any unreviewed live id | matching public card or unknown | matching published cap or null | omitted |

`model.maxTokens` is OMP's local planning budget. The native wrapper clears it in
a request-local model clone and uses `omitMaxOutputTokens` for every implicit
request, so no planning cap reaches the wire. This matches Vibe 3.2.1: its default
`output_token_cap()` returns `None` for Mistral even when the model has a known
maximum. The registry model stays intact, so OMP's context planning still works.
For an explicit CLI ceiling, use `--mistral-vibe-max-tokens 512`. A smaller
explicit per-call ceiling wins. This limits requested output, not prompt costs.

A published cap is preserved: rows with one opt into the host's model-max clamp,
and the host's generic 64 000 ceiling does not shorten a published 128 000.

An explicit caller `maxTokens` is preserved and sent; that is the only implicit
cap the plugin adds. A caller payload hook that inserts its own limit survives.

Mistral's API reference makes `max_tokens` optional and nullable; prompt plus
`max_tokens` cannot exceed the model's context length
([client model docs](https://github.com/mistralai/client-python/blob/main/docs/models/chatcompletionrequest.md)).
Live captures of Vibe 3.2.1 confirmed no `max_tokens` on a real Large 4 turn.

The proxy sends a cap only when the client set one; `/v1/models` still reports a
published `max_output_tokens` as model metadata, not as a default request cap.

When a live row has no vendor context, the modifier supplies
`contextWindow: null` so OMP's planner knows the window is unknown; the proxy
reports `null` for the same reason. Neither is a measured vendor limit.

### Context window versus compaction threshold

The official Vibe footer uses the compaction threshold, not the hard context
window, as its context gauge denominator. A filtered local metadata read on
2026-12-08 found two cached catalogues agreeing:

| Models | Context | Cached explicit threshold | Effective threshold |
|---|---|---|---|
| Large 4, GLM 5.3, paid GLM Flash, DeepSeek | 1,048,576 | 400,000 | 400,000 |
| Medium 3.5, free GLM Flash | 262,144 | null | 202,144 |

Vibe's generic default is the bounded `min(256000, window - 60000)`, not 400,000.
A null threshold on a 262,144 window therefore yields 202,144; the four large rows
use explicit cached 400,000 overrides. Cached metadata can be stale and does not
prove backend enforcement; the method is in
[evidence.md](evidence.md#r3-models-prices-and-reasoning).

OMP `19.4.8` and newer expose `compaction.modelThresholds`. Exact
`provider/model-id` keys win over the longest matching `*` prefix. Persisted fixed
strings `"f400000"` and `"f202144"` mean exact triggers; a bare number is a base
window scaled by the configured percentage or reserve, not an exact trigger.
Persisted `"f256k"` is invalid, although interactive input normalizes suffixes.

```yaml
compaction:
  modelThresholds:
    mistral-vibe/mistral-large-4-0: f400000
    mistral-vibe/zai-glm-5-3: f400000
    mistral-vibe/zai-glm-5-3-flash: f400000
    mistral-vibe/deepseek-v4-1-flash-1017: f400000
    mistral-vibe/mistral-medium-latest: f202144
    mistral-vibe/zai-glm-5-3-flash-vibe-free: f202144
```

These are optional host policy examples, not plugin options or applied settings.
They neither change backend limits nor prove a runtime fix.

## Prices

Rates are input, cached input, and output in USD per million tokens, read from the
vendor price list and model cards rather than derived from the subscription. The
free tier is the one row whose four rates are all zero.

A price edit is not cosmetic: it changes what the host's spend readout reports,
not what Mistral charges. A stale price misreports cost; it does not change which
allowance pays for a turn. The read date is recorded in
[evidence.md](evidence.md#r3-models-prices-and-reasoning).

## Cached input

The API caches a shared prefix automatically, and cached input bills at the
cache-read rate. That rate is derived from the input rate rather than published per
model:

| Cached rate | Models | Value |
|---|---|---|
| 10% of input | Large 4, Medium 3.5, GLM 5.3 | 0.07, 0.15, 0.14 |
| 20% of input | GLM 5.3 Flash | 0.03 |
| About 2% of input | DeepSeek V4.1 Flash | 0.007 |

The free tier keeps 0 because its input rate is 0. DeepSeek's 0.007 is about 2.3%
of 0.30; the catalogue carries the vendor's own figure. When the vendor publishes
a cached rate, copy it; when it publishes only input and output, keep the ratio.

Caching is a server-side optimisation. The extension leaves OMP's cache policy
untouched — session-derived affinity, explicit request keys, and
`cacheRetention: "none"` remain authoritative — and sends no `prompt_cache_key`,
matching Vibe 3.2.1. The proxy sends no conversation key either. The wire rules
are in [protocol.md](protocol.md#prompt-cache).

## The free tier

`zai-glm-5-3-flash-vibe-free` is the only reviewed zero-priced id. Its four rates
must stay at 0 so its seat identity stays explicit in the table. The static
opt-out's provider rule declares the zero-rate state free; in live mode the
OAuth-gated modifier sets it after the host rebuild. It shares the GLM 5.3 Flash ladder (`low`,
`high`, `max`) and the 262,144-token window.

The 2026-12-08 live check also observed a seat-meter increase around the free id.
Zero display prices do not prove zero seat-meter consumption; account-level
readings can include delayed or concurrent usage. The free tier is still a seat
model: a turn on it carries the client shape and the tenant headers.

## Reasoning ladders

Reasoning effort is a property of the model, not of the provider: the accepted set
differs per id and must not be copied from a neighbour.

| Wire id | Accepted `reasoning_effort` | Default when omitted |
|---|---|---|
| `mistral-large-4-0` | low, medium, high | high |
| `mistral-medium-latest` | none, high | not documented |
| `zai-glm-5-3` | low, high, max | not documented |
| `zai-glm-5-3-flash` | low, high, max | not documented |
| `zai-glm-5-3-flash-vibe-free` | low, high, max | not documented |
| `deepseek-v4-1-flash-1017` | none, low, high, xhigh, max | not documented |

Only Large 4 publishes a default. For the other ids an omitted field is left to
the vendor, and the provider never relies on a particular outcome. DeepSeek's row
is measured from the API: a live `medium` request returned `400` with
`supported values: ['none', 'low', 'high', 'xhigh', 'max']`, a live `xhigh` turn
succeeded, and the vendor page still documents no ladder. The installed Vibe
harness lists the same positive levels and rounds an unsupported setting down.

`reasoning_effort` is the field Mistral documents and accepts. `thinking` is never
valid: the API answers `422` with `loc ["body","thinking"]`, so the extension
deletes any `thinking` key before a request leaves. It also deletes
`reasoning_content` from every message, because Mistral's assistant schema accepts
only `content`, `prefix`, `role`, and `tool_calls`. Replayed reasoning travels as
a `ThinkChunk` inside `content` with its `signature`; the provider neither builds
nor rewrites those parts.

### How a level reaches the wire

OMP resolves a level in its own step, and this provider adds one:

1. The host clamps an unserved level against `thinking.efforts` in
   `clampThinkingLevelForModel`: the nearest lower tier, else the lowest tier.
   The row declares the vendor's own ladder and no alias map, so the host does
   the rounding and the picker lists exactly what the vendor publishes.
2. The per-call clamp in `thinkingFor()` / `effortForLadder()`, applied last by
   the provider stream's composed `onPayload`. It prefers the prepared request's
   effort, never session picker state; utility requests keep their own effort.
   On a supported level it is the identity; it is the safety net for a level the
   host did not resolve.

`LEVEL_ORDER` ranks `none < minimal < low < medium < high < xhigh < max`. The
rule:

```text
entry = the active row's live ladder, else the reviewed row for the id
if level == "off": return "none" if the ladder accepts it, else its lowest positive level
if the ladder accepts level: return level
take the highest accepted level at or below the request, ignoring "none";
if none is at or below, take the lowest accepted positive level
only a ladder with no positive level falls back to "none"
```

OMP applies the same rule before the request reaches this extension
(`clampThinkingLevelForModel`, catalog `model-thinking.ts`), so the two agree on
every threshold; the per-call clamp is the last guard, not a second opinion.

An accepted level passes through unchanged; a wider level rounds down; `minimal`
maps to the lowest positive level, never to the `none` off state; an unrecognised
level clamps to the lowest positive level; an unknown model id omits the field.
The ladder travels per request from the prepared model row, so a discovery for a
different credential cannot change an in-flight turn's clamp.

| Requested | Large 4 | Medium 3.5 | GLM 5.3, Flash, free | DeepSeek |
|---|---|---|---|---|
| `minimal` | low | high | low | low |
| `low` | low | high | low | low |
| `medium` | medium | high | low | low |
| `high` | high | high | high | high |
| `xhigh` | high | high | high | xhigh |
| `max` | high | high | max | max |

`minimal` on Medium 3.5 becomes `high` because `none` is the off state; `medium`
on GLM and DeepSeek becomes `low` because the clamp rounds down.

### `off` and models that cannot disable reasoning

Native `compat.reasoningDisableMode: "none-effort"` applies to rows that accept
`none`. For other OpenAI-format reasoning rows, OMP's native default already
encodes `off` as the lowest supported effort before the payload hook. The proxy
uses the same effective rule; the plugin does not add another native effort map.

| Behaviour | Models |
|---|---|
| `off` sends `reasoning_effort: "none"` | Medium 3.5, DeepSeek V4.1 Flash |
| `off` sends the lowest positive effort (`low`) | Large 4, GLM 5.3, GLM 5.3 Flash, free GLM Flash |

`off` cannot disable reasoning on an always-reasoning model; it minimizes it.
For a genuinely non-reasoning turn, choose a model whose ladder accepts `none`.

The picker lists `thinking.efforts`, which excludes `none` because OMP sends
`off` for that state. Every offered level is a vendor level and reaches the wire
unchanged. A level the picker does not offer still clamps down to a served tier
instead of failing: the host does that rounding, not an alias table.

## Thinking content parts

Mistral streams reasoning as typed content parts, not as a `reasoning_content`
string. `delta.content` starts as a list, moves through a mixed closing list, then
becomes a plain string; a parser must accept both. OMP renders the parts only when
the model declares `compat.mistralReasoningContentParts: true`, an undocumented
key present since 18.14.0. The provider sets it on every model. The wire shape is
in [protocol.md](protocol.md#typed-content-parts).

## Provenance and uncertainty

| Item | Source | Class |
|---|---|---|
| Context windows and explicit compaction thresholds | filtered local cached catalogue read, 2026-12-08; two catalogues agree | Verified in code — localCachedMetadata; may be stale, not live enforcement |
| Live membership, empty-vs-failure, and reviewed fallback | `extensions/lib/catalog.ts` and `proxy/roster.mjs`; runtime acceptance in the stock-host controls | Verified in code |
| Wire ids and vision flags | earlier `GET /v1/models` seat capture | Measured, historical |
| Reasoning ladders | vendor model cards; the cached catalogue is consistent | Documented, plus live DeepSeek controls |
| Input, cached, and output prices | vendor price list and model cards, read 2026-12-03 | Documented |
| Output caps | vendor model cards; the catalogue cache records none | Documented |
| OMP drops `pricingStatus`; the OAuth-gated modifier restores free/unknown/fixed | host binary and source; isolated OAuth projection, 2026-12-09 | Verified in code — runtime projection |
| Typed thinking parts and the compat key | live stream and host behavior | Measured, undocumented |

Reviewed prices and caps are a dated snapshot; public cards enrich unreviewed
live rows only. Still uncertain:

- DeepSeek's documented levels are unknown; the five-value ladder is measured.
- The wire default for GLM 5.3, GLM 5.3 Flash, free GLM Flash, Medium 3.5, and
  DeepSeek is unpublished.
- A local budget for an id without a published cap is not a measured ceiling.
- `compat.mistralReasoningContentParts` could change without a release note; a
  missing flag shows up as absent thinking text, not as an error.
- Default membership follows the seat. A public API release does not imply Vibe
  entitlement. `MISTRAL_VIBE_LIVE_MODELS=0` uses only the reviewed table.
