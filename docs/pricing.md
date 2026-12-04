# Models, context windows, and prices

OMP renders one model row per entry the provider publishes. The catalogue is
static: OMP 19.4.1 never runs the discovery hooks for an extension provider
(O-9), so every wire id, context window, output cap, and rate is maintained by
hand in `CATALOG` in
[`extensions/lib/provider.ts`](../extensions/lib/provider.ts).

Rates are USD per million tokens and are Mistral's public list prices for the
same tokens on the API. The Vibe seat bills as a subscription, so these numbers
are not an invoice; they exist so OMP's cost readout reports a real figure
instead of "free" (see [What OMP prints](#what-omp-prints)).

## Catalogue

| Wire id | Display name | Context | Max output | Vision | Reasoning levels | Input | Cached | Output |
|---|---|---|---|---|---|---|---|---|
| `mistral-large-4-0` | Mistral Large 4 | 1,000,000 | 32000 ¹ | yes | low, medium, high | 0.70 | 0.07 | 2.10 |
| `mistral-medium-latest` | Mistral Medium 3.5 (deprecated) | 262,144 | 32000 ¹ | yes | none, high | 1.50 | 0.15 | 7.50 |
| `zai-glm-5-3` | GLM 5.3 (Mistral Hosted) | 1,000,000 | 128000 | no | low, high, max | 1.40 | 0.14 | 4.40 |
| `zai-glm-5-3-flash` | GLM 5.3 Flash | 1,000,000 | 128000 | yes | low, high, max | 0.15 | 0.03 | 0.50 |
| `zai-glm-5-3-flash-vibe-free` | GLM 5.3 Flash (Vibe free) | 262,144 | 32000 ¹ | yes | low, high, max | 0 | 0 | 0 |
| `deepseek-v4-1-flash-1017` | DeepSeek V4.1 Flash | 1,000,000 | 128000 | yes | none, low, high, max | 0.30 | 0.007 | 1.20 |

¹ Defensive cap; the vendor publishes no output limit for this id (M-4).

OMP addresses each model as `mistral-vibe/<wire id>`, after the provider id;
the display name is what the picker and the model detail show. Context and max
output are tokens, the last three columns are USD per million tokens.

Three properties of the table are deliberate:

- `cacheWrite` is 0 on every row. Mistral publishes no separate cache-write
  fee, so the fourth `cost` rate stays zero everywhere.
- The context and vision columns come from the seat catalogue as the CLI caches
  it (M-1, M-5, C-3); that cache records no output caps, which is why the cap
  column has a second source.
- `reasoning` lists the values the model accepts on the wire, which is not the
  same as the levels OMP's picker shows; see [reasoning.md](reasoning.md).

## What OMP prints

`cost` has four rates (input, output, cacheRead, cacheWrite). OMP decides the
label from the rates alone:

| Condition | Rendering |
|---|---|
| All four rates are zero | `free` |
| Any rate is non-zero | `$in/out` on the model row; `$in/out per M` in the detail panel |

`pricingStatus` (`free`, `included`, and so on) is catalog-only: OMP never
copies it to an extension model, so an extension cannot label a model
"included" or "free tier" (M-2, O-5). Zero rates are the only way to render as
free, and non-zero rates are the only way not to.

The consequence for maintenance is that every paid id needs a non-zero `input`
and `output`. A catalogue of zero rates renders every model as free and leaves
OMP's cost readout at zero while the seat continues to consume budget (F-7).
Non-zero list prices are therefore required, not cosmetic.

## Cached input

The API caches a shared prefix automatically; cached input bills at the
`cacheRead` rate (P-16). That rate is derived from the input rate rather than
published per model:

| Cached rate | Models | Value |
|---|---|---|
| 10 % of input | Large 4, Medium 3.5, GLM 5.3 | 0.07, 0.15, 0.14 |
| 20 % of input | GLM 5.3 Flash | 0.03 |
| About 2 % of input | DeepSeek V4.1 Flash | 0.007 |

The free-tier id keeps 0 because its input rate is 0. DeepSeek's 0.007 is about
2.3 % of 0.30; the catalogue carries the vendor's own figure rather than a
rounded ratio.

A vendor price change usually moves input and cached input together. When the
page publishes a cached rate, copy it; when it publishes only input and output,
keep the ratio above.

Caching is a server-side optimisation with a request-side hint:
`prompt_cache_key` is sent per session and is documented as a hint, not a
guarantee (P-17, P-18). The field itself belongs to
[protocol/requests.md](protocol/requests.md).

## Output caps

| Id | Vendor-published cap | `maxTokens` sent |
|---|---|---|
| `mistral-large-4-0` | none | 32000 |
| `mistral-medium-latest` | none | 32000 |
| `zai-glm-5-3` | 128000 | 128000 |
| `zai-glm-5-3-flash` | 128000 | 128000 |
| `zai-glm-5-3-flash-vibe-free` | none | 32000 |
| `deepseek-v4-1-flash-1017` | 128000 | 128000 |

`MAX_TOKENS` in `provider.ts` is the 32000 default; `maxOutput` on a `CATALOG`
row overrides it, and `modelConfig()` resolves the two into `maxTokens`. The
value travels as `max_tokens` (`compat.maxTokensField`, O-11), a field the CLI
itself never sends (P-2) and OMP always does (P-4).

The 32000 default covers the three ids with no published cap: Large 4, Medium
3.5, and the free tier (M-4). Treat 32000 as a defensive value for any id
without a published ceiling, not as a per-model finding.

## The free tier

`zai-glm-5-3-flash-vibe-free` is the only zero-priced id (M-3) and therefore the
only one OMP renders as free. It shares GLM 5.3 Flash's reasoning ladder
(`low`, `high`, `max`) and the 262,144-token window of the other non-1M ids
(M-5). Its four rates must stay at 0; giving it a price would make the free tier
look like a paid model and change what OMP reports for it.

## Where the table lives

| Symbol | Role |
|---|---|
| `CATALOG` | One row per model: `id`, `name`, `contextWindow`, `vision`, `cost`, `reasoning`, optional `maxOutput`. |
| `MAX_TOKENS` | The 32000 fallback for rows without `maxOutput`. |
| `modelConfig()` | Projects a row into OMP's model shape: `vision` to `input`, `maxOutput ?? MAX_TOKENS` to `maxTokens`, `cost` to `cost`, `reasoning` to the thinking ladder. |
| `models()` | Maps the catalogue; every row is projected at registration. |

`reasoning` is consumed by `thinkingFor()`, `effortMapOf()`, and
`thinking.efforts`; the ladder mechanics are in [reasoning.md](reasoning.md).

## Updating a price or a limit

1. **Read the vendor page.** The price list gives input, cached input, and
   output; the model card gives any output cap and confirms the context window.
   The CLI's cached catalogue (`~/.vibe/model_catalog_cache.json`) confirms the
   id, window, vision flag, and ladder, and records no output cap (C-3). Record
   the URL and the date for step 7 — they belong in the ledger, not in the
   catalogue.
2. **Edit the `CATALOG` row.** Set `cost.input`, `cost.cacheRead`, and
   `cost.output` in USD per million, and `contextWindow` in tokens. Add
   `maxOutput` only when the vendor publishes a cap; delete it when a cap is
   withdrawn. Leave `cacheWrite` at 0.
3. **Re-derive the cached rate.** Copy the vendor's cached figure when one is
   published; otherwise apply the ratio listed under
   [Cached input](#cached-input).
4. **Update the tests.** `tests/unit.test.ts` asserts the four rates of Large 4,
   the output rate of Medium 3.5, the `maxTokens` of GLM 5.3, the zero input of
   the free tier, and that every other id is priced above zero. A price edit
   without a test edit leaves the suite red or, worse, green on stale numbers.
5. **Run the suite.** `bun test` from the repository root.
6. **Check what OMP displays.** OMP's model detail prints `$in/out per M`; a
   factor-of-a-million error is the usual cause of a wrong panel. Model rows are
   projected when the provider is registered, so restart OMP after editing the
   catalogue.
7. **Record the change in `docs/findings.md`.** Update M-3 for prices, M-4 for
   output caps, or M-5 for windows, and move the provenance date with them. Add
   a new finding when a rule changes, not only a number.

Adding a model is the same loop plus three checks: confirm the id appears in the
seat catalogue as the CLI caches it (M-1, C-3), add its `reasoning` ladder from
the model card, and extend the picker and clamp expectations described in
[reasoning.md](reasoning.md).

## Provenance

| Item | Source | Class |
|---|---|---|
| Wire ids, context windows, vision flags | `GET https://api.mistral.ai/v1/models`, as cached by the CLI in `~/.vibe/model_catalog_cache.json` (M-1, M-5, C-3) | Measured |
| Reasoning ladders | Vendor model cards (R-1..R-5); the cached catalogue is consistent with them (C-3) | Documented |
| Input, cached, output prices | Mistral price list and model cards, read 2026-12-03 (M-3) | Documented |
| Output caps | Model cards, read 2026-12-03 (M-4); the catalogue cache records none (C-3) | Documented |
| Free-only rendering, catalog-only `pricingStatus` | OMP 19.4.1 binary (M-2, O-5) | Verified in code |
| Cached-rate ratios | P-16 | Documented |

Pages read on 2026-12-03: `docs.mistral.ai/inference/pricing`, plus the model
cards `/models/mistral-large-4-0`, `/models/mistral-medium-3-5-26-04`,
`/models/zai-glm-5-3`, `/models/zai-glm-5-3-flash`, and
`/models/deepseek-v4-flash-1017` (the DeepSeek card's slug differs from the wire
id `deepseek-v4-1-flash-1017`).

Capture environment: Mistral Vibe CLI 3.2.0 and OMP 19.4.1. Prices move; the
table is a dated snapshot, not a live feed.

## See also

- [reasoning.md](reasoning.md) — accepted levels, defaults, clamping, and the
  picker projection.
- [protocol/requests.md](protocol/requests.md) — `max_tokens`,
  `prompt_cache_key`, and the rest of the request body.
- [billing.md](billing.md) — what the seat costs and which meter a turn reaches.
- [findings.md](findings.md) — M-1 to M-5, O-5, and C-3, with evidence classes.
