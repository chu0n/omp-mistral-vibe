# Models, prices, and reasoning

The extension and the standalone proxy both treat the seat's live roster as
membership and the reviewed table below as enrichment. Vibe `3.2.1` answers
`/model-catalog?surface=vibe-code` with the ids the signed-in credential may
run; an id a successful response omits is gone, and an empty successful
response is an empty picker rather than a failure. The reviewed rows carry what
that schema does not — prices, output policy, display names, and fallback
ladders — and they are the labelled cold-start fallback when no live roster has
been seen.

| Attempt outcome | Active membership |
|---|---|
| Successful response with ids | Exactly those ids; a reviewed id keeps its reviewed price, name, and output policy |
| Successful empty response | No models. It is not an error and does not resurrect the reviewed rows |
| `401` or `403` | No models: a revoked credential must not keep showing a roster |
| Network, HTTP, or parse failure | The identity-scoped last-good roster; with none, the reviewed rows labelled as fallback |

Rosters are scoped to profile, endpoint, credential, and tenant, and an attempt
captures that identity before its first await. A login or workspace change that
lands mid-flight therefore cannot publish or persist the reply under another
identity.

Vibe's declared schema supplies reasoning levels, context windows, vision, and
tool requirements, not prices or output caps. Reviewed enrichment supplies known
prices and output policy. An id with no reviewed row is still included: it keeps
the vendor's context window and ladder, sends zero rates, and uses the plugin's
16 384-token policy. Stock OMP `19.4.8` ignores a per-row price state, but renders
an all-zero rate card as unknown rather than free, so the id is not mislabelled.
The one limit is that a genuinely free row and an unreviewed row look the same
there; see [omp.md](omp.md#catalogue-limits-on-stock-omp).

Prices are USD per million tokens and are Mistral's list prices for the same
tokens on the API. The seat bills as a subscription, so these numbers are not an
invoice; they exist so the host's cost readout reports a real figure instead of
"free".

## The reviewed rows

| Wire id | Display name | Context | Output budget | Vision | Reasoning levels | Input | Cached | Output |
|---|---|---|---|---|---|---|---|---|
| `mistral-large-4-0` | Mistral Large 4 | 1,048,576 | 32000 ¹ | yes | low, medium, high | 0.70 | 0.07 | 2.10 |
| `mistral-medium-latest` | Mistral Medium 3.5 (deprecated) | 262,144 | 32000 ¹ | yes | none, high | 1.50 | 0.15 | 7.50 |
| `zai-glm-5-3` | GLM 5.3 (Mistral Hosted) | 1,048,576 | 128000 | no | low, high, max | 1.40 | 0.14 | 4.40 |
| `zai-glm-5-3-flash` | GLM 5.3 Flash | 1,048,576 | 128000 | yes | low, high, max | 0.15 | 0.03 | 0.50 |
| `zai-glm-5-3-flash-vibe-free` | GLM 5.3 Flash (Vibe free) | 262,144 | 32000 ¹ | yes | low, high, max | 0 | 0 | 0 |
| `deepseek-v4-1-flash-1017` | DeepSeek V4.1 Flash | 1,048,576 | 128000 | yes | none, low, high, xhigh, max | 0.30 | 0.007 | 1.20 |

¹ Local budget for context planning. The vendor publishes no output limit for
this id, so no `max_tokens` is sent; 32000 is not a backend cap.

Context and max output are tokens; the last three columns are USD per million
tokens.

Three properties of the table are deliberate:

- `cacheWrite` is 0 on every row. Mistral publishes no separate cache-write fee,
  so the fourth cost rate stays zero everywhere.
- The context and vision columns come from the seat catalogue as the Vibe CLI
  caches it. That cache records no output caps, which is why the cap column has a
  second source.
- The reasoning column lists the values the model accepts on the wire. It is not
  the same as the levels the picker shows.

The table is policy data, not a membership list. A reviewed id that the live
catalogue omits is not registered; a live id that the table omits is still
registered, with zero rates, the vendor context and ladder, and a 16 384 local
budget that is not sent as a wire cap.

Roster validity follows Vibe's ADR 0014 parser. A malformed entry — bad id,
label, or capability types, or a non-numeric advertised context — is skipped
while the other entries stay live; only a top-level payload that is not a
catalogue fails the attempt and falls back. A valid but ineligible entry — no
tool calls, another provider, or a plan lock — is dropped, so a successful roster
can legitimately be empty. A stored roster expires after Vibe's 30-day cache
window; an invalid stored row is skipped rather than discarding the snapshot.

## How models are addressed

OMP registers the provider as `mistral-vibe`, so each model is addressed as
`mistral-vibe/<wire id>`; the display name is what the picker and the model
detail show. The proxy serves the bare wire ids at its own `/v1` base and strips a
provider prefix before lookup, so `mistral-vibe/mistral-large-4-0` and
`mistral-large-4-0` both resolve. The proxy also accepts a small set of public
aliases — `mistral-large`, `mistral-large-4`, `mistral-large-latest`,
`mistral-medium`, `mistral-medium-3.5`, `glm-5.3`, `glm-5.3-flash`,
`deepseek-v4.1-flash` — and always answers with the canonical seat id. An alias
resolves only while its target is in the active roster.

## Where the table lives

| Symbol | File | Role |
|---|---|---|
| `REVIEWED_CATALOG` | `extensions/lib/catalog.ts` | one reviewed row per known model: `id`, `name`, `contextWindow`, `vision`, `cost`, `reasoning`, optional `maxOutput` |
| `modelConfig()` | `extensions/lib/catalog.ts` | projects a reviewed row, plus any live facts, into the host's model shape |
| `unpricedModelConfig()` | `extensions/lib/catalog.ts` | projects a live id with `pricingStatus: unknown`, a `null` output cap, and vendor context/ladder |
| `catalogueFromLive()` | `extensions/lib/catalog.ts` | applies membership: reviewed ids keep reviewed policy, unreviewed ids are included only where the host preserves unknown state |
| `REVIEWED_MODEL_COUNT` | `extensions/lib/catalog.ts` | enrichment length for tests and documentation; never reported as live membership |
| `CATALOG` | `proxy/catalog.mjs` | the same reviewed rows as offline policy data, with the public aliases above |
| `createRoster()` | `proxy/roster.mjs` | the proxy's live roster: fetch, identity-scoped cache, reviewed fallback, and lookup |

The two reviewed tables are maintained by hand. The provider suite compares the
proxy table with the extension table row by row — id, name, context window,
vision flag, ladder, effective output cap and all four prices — so a one-sided
edit fails the suite. Live membership is separate: both packages fetch it
independently and neither imports the other.

## What the host shows

`cost` has four rates: input, output, cache read, cache write. Stock OMP decides
an extension row's label from those rates alone, and a zero-rate extension card
renders as unknown pricing, not `free`:

| Condition | Rendering |
|---|---|
| All four rates are zero | Unknown pricing; never `free` |
| Any rate is non-zero | `$in/out` on the model row; `$in/out per M` in the detail panel |

`pricingStatus` is not projected onto an extension row by stock `19.4.8`, so the
plugin cannot label the reviewed free tier as free. It renders as unknown, and an
unreviewed id with zero rates renders the same way. That ambiguity is a stock
display limit; the membership is still correct, and no id is hidden.

The maintenance consequence is direct: every reviewed paid id needs a non-zero
`input` and `output`. A live id has no reviewed price until its row is added;
until then its zero card is shown as unknown rather than guessed.

## Context and output limits

| Id | Vendor-published output cap | Local budget (`maxTokens`) | Default wire `max_tokens` |
|---|---|---|---|
| `mistral-large-4-0` | none | 32000 | omitted |
| `mistral-medium-latest` | none | 32000 | omitted |
| `zai-glm-5-3` | 128000 | 128000 | 128000 |
| `zai-glm-5-3-flash` | 128000 | 128000 | 128000 |
| `zai-glm-5-3-flash-vibe-free` | none | 32000 | omitted |
| `deepseek-v4-1-flash-1017` | 128000 | 128000 | 128000 |
| Any unreviewed live id | unknown | 16384 | omitted |

`model.maxTokens` includes local planning budgets, not just verified vendor
ceilings. For a policy-default row without a published cap, the native wrapper
clears that synthetic ceiling in a request-local model clone and uses OMP's
`omitMaxOutputTokens` field for implicit requests. The registry model stays intact.
Caller `maxTokens` requests, non-default model overrides, existing omission
settings, and caller payload-hook replacements keep their native behavior.

Explicit requests still obey OMP's provider policy. On `19.4.9`, unknown-cap
models use its generic 64 000 ceiling. A row with a published cap opts into
`clampOutputToModelMax` through the request-local clone, so its vendor ceiling
(128 000 for DeepSeek and GLM 5.3) is not shortened to the generic one. The
generic ceiling is not a measured vendor limit.
A model override equal to a planning default has no separate provenance in
stock OMP. Use explicit request `maxTokens` to enforce that same numeric limit;
the exact-value ambiguity is marked as a `shortcut:` in the source.

Mistral's API reference makes `max_tokens` optional and nullable; prompt plus
`max_tokens` cannot exceed the model's context length
([client model docs](https://github.com/mistralai/client-python/blob/main/docs/models/chatcompletionrequest.md)).
A live capture confirmed `mistral-large-4-0` sends no `max_tokens`, GLM 5.3
Flash sends `128000`, and both turns succeed.

The proxy applies the same rule through `effectiveMaxOutput()`: a client
`max_tokens` or `max_completion_tokens` wins; otherwise only a published cap is
sent, and `/v1/models` omits `max_output_tokens` when none is published.

### Context window versus compaction threshold

The official Vibe footer uses the compaction threshold, not the hard context
window, as its context gauge denominator. A filtered local metadata read on
2026-12-08 found two cached catalogues agreeing on these values:

| Models | Context window | Cached explicit threshold | Effective threshold |
|---|---|---|---|
| Large 4, GLM 5.3, paid GLM Flash, DeepSeek | 1,048,576 | 400,000 | 400,000 |
| Medium 3.5, free GLM Flash | 262,144 | null | 202,144 |

Vibe's generic default is the bounded `min(256000, window - 60000)`,
not 400,000. A null threshold on a 262,144-token window therefore yields
202,144; the four large rows use explicit cached 400,000 overrides.
The plugin's four large context entries now follow that cached metadata,
not an inference from Vibe's built-in Large 4 fallback. Cached metadata can be
stale and does not prove current backend enforcement. See
[evidence.md](evidence.md#omp-1948-recheck) for the filtered-read method.

OMP `19.4.8` already exposes `compaction.modelThresholds`. Exact
`provider/model-id` keys win over the longest matching `*` prefix.
Persisted fixed strings `"f400000"` and `"f202144"` mean exact triggers;
a bare number is a base window scaled by the configured percentage or reserve,
not an exact trigger. Persisted `"f256k"` is invalid, although interactive
typed input accepts suffixes and normalizes them before storage.
For example, existing host policy can express:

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

These are optional host policy examples, not plugin options or applied user
settings. They neither change backend limits nor prove a pending runtime fix.

## Prices

Rates are input, cached input and output, in USD per million tokens. They are
read from the vendor's price list and model cards rather than derived from the
subscription. The free tier is the one row whose four rates are all zero.

A price edit is not cosmetic: it changes what the host's spend readout reports,
not what Mistral charges. A stale price misreports cost; it does not change which
allowance pays for a turn.

## Cached input

The API caches a shared prefix automatically, and cached input bills at the
cache-read rate. That rate is derived from the input rate rather than published
per model:

| Cached rate | Models | Value |
|---|---|---|
| 10% of input | Large 4, Medium 3.5, GLM 5.3 | 0.07, 0.15, 0.14 |
| 20% of input | GLM 5.3 Flash | 0.03 |
| About 2% of input | DeepSeek V4.1 Flash | 0.007 |

The free tier keeps 0 because its input rate is 0. DeepSeek's 0.007 is about
2.3% of 0.30; the catalogue carries the vendor's own figure rather than a
rounded ratio.

A vendor price change usually moves input and cached input together. When the
page publishes a cached rate, copy it; when it publishes only input and output,
keep the ratio above.

Caching is a server-side optimisation with a request-side hint, not a guarantee.
The proxy sends a conversation key. The extension enables native
`supportsPromptCacheKey` and leaves OMP's cache policy untouched: session-derived
defaults, explicit request keys, and `cacheRetention: "none"` remain authoritative.

## The free tier

`zai-glm-5-3-flash-vibe-free` is the only reviewed zero-priced id. Its four
rates must stay at 0 so its seat identity stays explicit in the table. On stock
OMP `19.4.8` the row renders as unknown pricing rather than free, because the
host does not project a per-row price state; that is a display limit, not a
reason to give the row a fake price. It shares the GLM 5.3 Flash reasoning
ladder (`low`, `high`, `max`) and the 262,144-token window of the other non-1M
ids.

The 2026-12-08 live check also observed a seat-meter increase around the free
id. Zero display prices do not prove zero seat-meter consumption; account-level
readings can include delayed or concurrent usage. See the
[live evidence](evidence.md#paid-catalogue-and-billing-recheck-2026-12-08).

The free tier is a seat model, not an anonymous one: a turn on it still carries
the client shape and the tenant headers.

## Reasoning ladders

Reasoning effort is a property of the model, not of the provider: the accepted
set differs per id and must not be copied from a neighbour.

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
`supported values: ['none', 'low', 'high', 'xhigh', 'max']`; the vendor page
still documents no ladder. The installed Vibe harness lists the same positive
levels and rounds an unsupported setting down (`medium` to `low`).

### The wire field

`reasoning_effort` is the field Mistral documents and accepts. `thinking` is
never valid: the API answers `422` with `loc ["body","thinking"]`, so the
extension deletes any `thinking` key before a request leaves. It also deletes
`reasoning_content` from every message in the transcript, because Mistral's
assistant schema accepts only `content`, `prefix`, `role` and `tool_calls`, and a
replayed OpenAI reasoning field fails the whole turn with `422`.

Reasoning is replayed, not re-sent as an OpenAI field: a prior assistant turn
keeps a `ThinkChunk` inside `content` with its `signature`. The provider neither
builds nor rewrites those parts.

### How a level reaches the wire

OMP resolves a level in two steps, and this provider adds a third:

1. `compat.reasoningEffortMap` — first precedence. This provider leaves it unset.
2. `thinking.effortMap` — the host's step when the first map is absent. Set on
   every model.
3. The per-call clamp in `thinkingFor()`, applied last by the provider stream's
   composed `onPayload`. It prefers the prepared request's effort, never session
   picker state; utility requests keep their own effort.

The real thinking keys are the model-level
`thinking: { mode: "effort", efforts, effortMap }` and
`compat.reasoningEffortMap`. `thinkingLevelMap` is a pi key the host never reads,
and `samplingParams` is not whitelisted.

An abridged GLM 5.3 model, as the provider projects it:

```json
{
  "id": "zai-glm-5-3",
  "thinking": {
    "mode": "effort",
    "efforts": ["low", "high", "max"],
    "effortMap": {
      "minimal": "low",
      "low": "low",
      "medium": "low",
      "high": "high",
      "xhigh": "high",
      "max": "max"
    }
  },
  "compat": { "thinkingFormat": "openai", "supportsReasoningEffort": true }
}
```

`efforts` omits `none`. `effortMap` carries the six ladder levels from `minimal`
to `max` and is generated by the same function that clamps the wire value, so the
two cannot disagree.

### The clamp

`LEVEL_ORDER` ranks the levels from least to most compute:

```text
none < minimal < low < medium < high < xhigh < max
```

`thinkingFor(modelId, level)` is the reviewed fallback: it reads the reviewed
row for a model id and clamps against its ladder. A live request never uses it,
because the provider stream passes the active row's own ladder to
`effortForLadder()`:

```text
entry = the row's live ladder, else the reviewed row for modelId
if level == "off": return "none" if the ladder accepts it, else undefined
if the ladder accepts level: return level
take the highest accepted level at or below `level`, ignoring `none`;
       if no level is at or below, take the lowest accepted positive level;
       only a ladder with no positive level falls back to `none`
```

The ladder travels per request from the prepared model row, so a discovery for a
different credential cannot change an in-flight turn's clamp.

Four properties follow from the rule:

- An accepted level passes through unchanged; the clamp is not a remapping table.
- A level rounds down. `medium` on GLM and DeepSeek lands on `low`, because the
  request must not ask for more reasoning than the selected level.
- `minimal` maps to the lowest positive level, never to the `none` off state.
- An unrecognised level ranks at -1 and clamps to the lowest positive level.
  The clamp never returns a value the model rejects; an unknown model id returns
  `undefined` and the field is omitted.

The result for every level the host can request:

| Requested | Large 4 | Medium 3.5 | GLM 5.3, Flash, free | DeepSeek |
|---|---|---|---|---|
| `minimal` | low | high | low | low |
| `low` | low | high | low | low |
| `medium` | medium | high | low | low |
| `high` | high | high | high | high |
| `xhigh` | high | high | high | xhigh |
| `max` | high | high | max | max |

Two cells deserve attention. `minimal` on Medium 3.5 becomes `high`: `none` is
the off state, so a request that asks to think takes the only positive level.
`medium` on GLM and DeepSeek becomes `low` because the clamp rounds down.

### `off` and models that cannot disable reasoning

Native `compat.reasoningDisableMode: "none-effort"` applies only to Medium
and DeepSeek, which explicitly accept `none`. Other models retain omission for
off. The final shaper clamps prepared wire effort, without a session override.

| Behaviour | Models |
|---|---|
| `off` sends `reasoning_effort: "none"` | Medium 3.5, DeepSeek V4.1 Flash |
| `off` omits the field; the vendor default applies | Large 4, GLM 5.3, GLM 5.3 Flash, GLM 5.3 Flash (Vibe free) |

For Large 4 the omitted field means `high`, so `off` cannot switch reasoning off
on that id. For the three GLM ids the wire default is not documented. A caller
who needs a guaranteed non-reasoning turn must choose Medium 3.5 or DeepSeek.

### Picker versus wire value

| Layer | Value | Where |
|---|---|---|
| Picker | levels in `thinking.efforts` | the projected model configuration |
| Host mapping | `thinking.effortMap[level]` | resolution step 2 |
| Provider clamp | `thinkingFor(id, level)` | `extensions/lib/request.ts` |

`efforts` excludes `none`, so the picker holds only levels a model can be
explicitly set to. Native options map the disabled state according to each
model's reviewed policy; the shaper reads the resulting payload effort.
Medium 3.5's enabled ladder is `["high"]`.

Because `effortMap` is built from `thinkingFor`, a level the picker offers always
has a defined wire value, and a level it does not offer still clamps instead of
failing.

## Thinking content parts

Mistral streams reasoning as typed content parts rather than a
`reasoning_content` string:

```json
{
  "delta": {
    "content": [
      {
        "type": "thinking",
        "thinking": [{ "type": "text", "text": "..." }],
        "closed": true
      }
    ]
  }
}
```

A stream moves through three phases: typed thinking parts, a mixed list that
closes the reasoning and opens the text, then a plain string for the rest of the
answer. GLM always returns a list until the text phase. `delta.content` is
therefore either a list or a string, and a parser cannot settle on one shape for
the whole response.

OMP renders the thinking parts only when the model declares
`compat.mistralReasoningContentParts: true`, a compat key that has existed since
OMP 18.14.0 and is not documented. The provider sets it on every model. Without
it the answer text still arrives and the reasoning block is silently dropped.
The stream format belongs to [protocol.md](protocol.md).

## Changing a model, a price, or a ladder

### Price or limit

1. Read the vendor page. The price list gives input, cached input and output; the
   model card gives any output cap and confirms the context window. The seat
   catalogue as the CLI caches it confirms the id, window, vision flag and
   ladder, and records no output cap. Keep the URL and the date for the record in
   [evidence.md](evidence.md); they do not belong in the catalogue.
2. Edit the `REVIEWED_CATALOG` row in `extensions/lib/catalog.ts`: `cost.input`,
   `cost.cacheRead` and `cost.output` in USD per million, and `contextWindow` in
   tokens. Add `maxOutput` only when the vendor publishes a cap; delete it when a
   cap is withdrawn. Leave `cacheWrite` at 0.
3. Re-derive the cached rate: copy the vendor's cached figure when one is
   published, otherwise apply the ratio in [Cached input](#cached-input).
4. Mirror the value into `proxy/catalog.mjs` if the proxy ships in the same
   release.
5. Update the tests. The provider suite asserts the four rates of Large 4, the
   output rate of Medium 3.5, the `maxTokens` of GLM 5.3, the zero input of the
   free tier, and that every other reviewed id is priced above zero. It also
   compares the proxy table with the extension table row by row. A price edit
   without a test edit leaves the suite red or, worse, green on stale numbers.
6. Run both suites: `bun test` from the repository root, and `node --test
   proxy/test/` from `proxy/`.
7. Check what the host displays. The model detail prints `$in/out per M`; a
   factor-of-a-million error is the usual cause of a wrong panel. Reviewed rows
   are projected from discovery, so restart OMP after editing the table.

### Adding a model

A live id needs no code change to be usable when the host supports unknown
pricing: it appears with `unknown` and no invented cap. Adding a reviewed row is
how an id gains a price, a display name, and an exact output policy. The loop is
the same, plus three checks: confirm the id appears in the seat catalogue as the
CLI caches it, add its `reasoning` ladder from the model card, and extend the
picker and clamp expectations. The proxy's alias map gains a public name only if
the vendor publishes one.

### Adding or changing a ladder

1. Read the accepted values from the model card. Do not copy a neighbouring
   model's ladder; the sets are not uniform.
2. Add or edit the `reasoning` array on the `REVIEWED_CATALOG` row. Omit `none`
   unless the vendor accepts it. The clamp ranks by `LEVEL_ORDER`, not by array
   position, but the picker lists `thinking.efforts` in array order.
3. Extend the provider suite: one exact pass-through per accepted level, one
   adjacent clamp per boundary, the `off` outcome, and the `effortMap` of one
   representative model.
4. Check the picker and one live call per level through the capture proxy; the
   body must carry `reasoning_effort` and never `thinking`.
5. Record the ladder and its source in [evidence.md](evidence.md), with the date.

Re-test after any ladder or clamp change:

- every accepted level passes through unchanged;
- `minimal`, `medium` and `xhigh` clamp as the table above says;
- `off` on a model without `none` omits the field;
- an unknown model id omits the field;
- GLM 5.3 Flash and its free-tier twin map identically;
- thinking parts still render, which is the only check that exercises the compat
  flag end to end.

## Provenance and uncertainty

| Item | Source | Class |
|---|---|---|
| Context windows and explicit compaction thresholds | Coordinator's filtered local cached catalogue metadata read, 2026-12-08; two catalogues agree | Verified in code — localCachedMetadata; may be stale, not live enforcement |
| Live membership, empty-vs-failure, and reviewed fallback policy | `extensions/lib/catalog.ts` and `proxy/roster.mjs`, read 2026-12-08 | Verified in code — source read; runtime acceptance by the coordinator's acceptance run |
| Wire ids and vision flags | Earlier `GET /v1/models` seat capture | Measured, historical |
| Reasoning ladders | vendor model cards; the cached catalogue is consistent with them | Documented |
| Input, cached and output prices | vendor price list and model cards, read 2026-12-03 | Documented |
| Output caps | vendor model cards, read 2026-12-03; the catalogue cache records none | Documented |
| Zero-rate extension cards render as unknown pricing; per-row price state is not projected | host binary | Verified in code |
| Cached-rate ratios | vendor documentation; values derived from list prices | Documented |
| Typed thinking parts and the compat key | live stream and host behaviour | Measured, undocumented |

Pages read on 2026-12-03: the Mistral inference price list, and the model cards
for Large 4, Medium 3.5, GLM 5.3, GLM 5.3 Flash and DeepSeek V4.1 Flash. The
DeepSeek card's slug differs from the wire id `deepseek-v4-1-flash-1017`.

Prices and caps are a dated snapshot, not a live feed. The following remains
uncertain:

- DeepSeek V4.1 Flash's documented levels are unknown; the five-value ladder is
  measured from the API's rejection list for `medium` and a successful live
  `xhigh` turn.
- The wire default for GLM 5.3, GLM 5.3 Flash, GLM 5.3 Flash (Vibe free), Medium
  3.5 and DeepSeek is not published, so the effect of omitting `reasoning_effort`
  is unknown for those ids.
- The ids without a published output cap carry a local 32000-token budget and
  send no `max_tokens`; it is not a measured ceiling.
- `compat.mistralReasoningContentParts` is undocumented and could change without
  a release note; a missing flag shows up as absent thinking text, not as an
  error.
- Membership follows the seat, so an id the seat withdraws leaves the picker at
  the next discovery. Reviewed prices and ladders for the ids that remain are a
  dated snapshot until the table is edited; an unreviewed live id shows unknown
  pricing until a row is added.
- An unreviewed live id may arrive without a context window. The extension omits
  the field, so stock OMP applies its own default window; the proxy reports
  `contextWindow: null`. That default is a host behavior, not a measured vendor
  limit.

## Related documents

- [protocol.md](protocol.md) — `max_tokens`, `prompt_cache_key`, the metadata
  block, and the stream.
- [billing.md](billing.md) — which allowance a turn reaches and how both meters
  are read.
- [omp.md](omp.md) — the model keys the host projects and which ones it drops.
- [evidence.md](evidence.md) — dated sources and methods.
