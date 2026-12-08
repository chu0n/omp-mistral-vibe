# Models, prices, and reasoning

The extension and the standalone proxy both treat the seat's live roster as
membership and the reviewed table below as enrichment. Vibe `3.2.1` answers
`/model-catalog?surface=vibe-code` with the ids the signed-in credential may run;
an id a successful response omits is gone, and an empty successful response is an
empty picker rather than a failure. The reviewed rows carry what that schema does
not — prices, output policy, display names, and fallback ladders — and they are
the labelled cold-start fallback when no live roster has been seen.

| Attempt outcome | Active membership |
|---|---|
| Successful response with ids | Exactly those ids; a reviewed id keeps its reviewed price, name, and output policy |
| Successful empty response | No models. It is not an error and does not resurrect the reviewed rows |
| `401` or `403` | No models: a revoked credential must not keep showing a roster |
| Network, HTTP, or parse failure | The identity-scoped last-good roster; with none, the reviewed rows labelled as fallback |
| Cancellation or deadline | Nothing published or persisted |

Rosters are scoped to profile, endpoint, credential, and tenant, and an attempt
captures that identity before its first await. A login or workspace change that
lands mid-flight therefore cannot publish or persist the reply under another
identity.

A live id with no reviewed row is still included. It keeps the vendor's context
window when present, otherwise the plugin's 262,144-token fallback, uses a
16,384-token local planning budget, and sends no implicit output cap. Stock OMP
`19.4.8`/`19.4.9` ignores a per-row price state but renders an all-zero rate card
as unknown rather than free, so the id is not mislabelled. The remaining limit is
that a genuinely free row and an unreviewed row look the same there; see
[omp.md](omp.md#catalogue-limits-on-stock-omp).

Prices are USD per million tokens and are Mistral's list prices for the same
tokens on the API. The seat bills as a subscription, so these numbers are not an
invoice; they exist so the host's cost readout reports a real figure instead of
"free".

## The reviewed rows

| Wire id | Display name | Context | Local budget | Vision | Wire levels | Input | Cached | Output |
|---|---|---|---|---|---|---|---|---|
| `mistral-large-4-0` | Mistral Large 4 | 1,048,576 | 32000 | yes | low, medium, high | 0.70 | 0.07 | 2.10 |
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

The table is policy data, not a membership list. A reviewed id the live catalogue
omits is not registered; a live id the table omits is registered with zero rates,
the vendor context and ladder, and a 16 384 local budget that is not sent as a
wire cap.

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
`mistral-large`, `mistral-large-4`, `mistral-large-latest`, `mistral-medium`,
`mistral-medium-3.5`, `glm-5.3`, `glm-5.3-flash`, `deepseek-v4.1-flash` — and
always answers with the canonical seat id. An alias resolves only while its target
is in the active roster.

## Where the table lives

| Symbol | File | Role |
|---|---|---|
| `REVIEWED_CATALOG` | `extensions/lib/catalog.ts` | one reviewed row per known model: `id`, `name`, `contextWindow`, `vision`, `cost`, `reasoning`, optional `maxOutput` |
| `modelConfig()` | `extensions/lib/catalog.ts` | projects a reviewed row, plus any live facts, into the host's model shape |
| `unpricedModelConfig()` | `extensions/lib/catalog.ts` | projects a live id with zero rates, `pricingStatus: "unknown"`, the vendor context or 262,144, the vendor ladder, and a 16 384 numeric planning budget |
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

`cost` has four rates: input, output, cache read, cache write. Stock OMP decides
an extension row's label from those rates alone, and a zero-rate extension card
renders as unknown pricing, not `free`:

| Condition | Rendering |
|---|---|
| All four rates are zero | Unknown pricing; never `free` |
| Any rate is non-zero | `$in/out` on the model row; `$in/out per M` in the detail panel |

`pricingStatus` is not projected onto an extension row by stock `19.4.8` or
`19.4.9`, so the plugin cannot label the reviewed free tier as free. It renders as
unknown, and an unreviewed id with zero rates renders the same way. That
ambiguity is a stock display limit; membership is still correct and no id is
hidden. Every reviewed paid id therefore needs non-zero `input` and `output`.

## Context and output limits

| Id | Vendor-published output cap (not sent) | Local budget (`maxTokens`) | Default wire `max_tokens` |
|---|---|---|---|
| `mistral-large-4-0` | none | 32000 | omitted |
| `mistral-medium-latest` | none | 32000 | omitted |
| `zai-glm-5-3` | 128000 | 128000 | omitted |
| `zai-glm-5-3-flash` | 128000 | 128000 | omitted |
| `zai-glm-5-3-flash-vibe-free` | none | 32000 | omitted |
| `deepseek-v4-1-flash-1017` | 128000 | 128000 | omitted |
| Any unreviewed live id | unknown | 16384 | omitted |

`model.maxTokens` is OMP's local planning budget. The native wrapper clears it in
a request-local model clone and uses `omitMaxOutputTokens` for every implicit
request, so no planning cap reaches the wire. This matches Vibe 3.2.1: its default
`output_token_cap()` returns `None` for Mistral even when the model has a known
maximum. The registry model stays intact, so OMP's context planning still works.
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

When a live row has no vendor context, the extension supplies 262,144 so OMP's
planner has a number. The proxy reports `contextWindow: null` instead, because it
has no registry that requires a number. Neither is a measured vendor limit.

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
must stay at 0 so its seat identity stays explicit in the table. On stock OMP it
renders as unknown pricing rather than free, because the host does not project a
per-row price state; that is a display limit, not a reason to give the row a fake
price. It shares the GLM 5.3 Flash ladder (`low`, `high`, `max`) and the
262,144-token window.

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

OMP resolves a level in two steps, and this provider adds a third:

1. `compat.reasoningEffortMap` — first precedence. This provider leaves it unset.
2. `thinking.effortMap` — the host's step when the first map is absent. Set on
   every model, generated by the same function that clamps the wire value.
3. The per-call clamp in `thinkingFor()` / `effortForLadder()`, applied last by
   the provider stream's composed `onPayload`. It prefers the prepared request's
   effort, never session picker state; utility requests keep their own effort.

`LEVEL_ORDER` ranks `none < minimal < low < medium < high < xhigh < max`. The
rule:

```text
entry = the active row's live ladder, else the reviewed row for the id
if level == "off": return "none" if the ladder accepts it, else omit the field
if the ladder accepts level: return level
take the highest accepted level at or below the request, ignoring "none";
if none is at or below, take the lowest accepted positive level
only a ladder with no positive level falls back to "none"
```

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

Native `compat.reasoningDisableMode: "none-effort"` applies only to Medium and
DeepSeek, which accept `none`. Other models retain omission for off.

| Behaviour | Models |
|---|---|
| `off` sends `reasoning_effort: "none"` | Medium 3.5, DeepSeek V4.1 Flash |
| `off` omits the field; the vendor default applies | Large 4, GLM 5.3, GLM 5.3 Flash, free GLM Flash |

For Large 4 the omitted field means `high`, so `off` cannot switch reasoning off
there. A caller who needs a guaranteed non-reasoning turn must choose Medium 3.5
or DeepSeek.

The picker lists `thinking.efforts`, which excludes `none` because OMP sends
`off` for that state. Because `effortMap` is built from the clamp, a level the
picker offers always has a defined wire value, and a level it does not offer still
clamps instead of failing.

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
| Zero-rate extension cards render unknown; per-row price state is not projected | host binary and source | Verified in code |
| Typed thinking parts and the compat key | live stream and host behavior | Measured, undocumented |

Prices and caps are a dated snapshot, not a live feed. Still uncertain:

- DeepSeek's documented levels are unknown; the five-value ladder is measured.
- The wire default for GLM 5.3, GLM 5.3 Flash, free GLM Flash, Medium 3.5, and
  DeepSeek is unpublished.
- A local budget for an id without a published cap is not a measured ceiling.
- `compat.mistralReasoningContentParts` could change without a release note; a
  missing flag shows up as absent thinking text, not as an error.
- Membership follows the seat, so a reviewed row can lag a vendor change until
  the table is edited; an unreviewed live id shows unknown pricing until then.
