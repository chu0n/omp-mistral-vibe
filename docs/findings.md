# Findings ledger

Every load-bearing observation behind this provider: what was established, how
it was established, how confident it is, and where it lives in the code. This
file is the source of truth for the other documents. Update it whenever a
capture, a vendor doc, or an OMP release changes a statement here.

Evidence classes:

| Tag | Meaning |
|---|---|
| **Measured** | Observed on the wire or in a live account while building this provider (capture proxy, live turn, budget endpoint). |
| **Verified in code** | Confirmed against the shipped OMP binary, its embedded JavaScript, or the Mistral CLI package. |
| **Documented** | Stated by Mistral's public documentation or an OMP release note. |
| **Open** | Plausible or reported, not reproduced. Do not build on it without a new test. |

Capture environment: Mistral Vibe CLI 3.2.0, Oh My Pi (OMP) 19.4.1 for the
original wire captures and 19.4.3 for the login and API-key checks,
`api.mistral.ai` as the upstream, and the account's own Vibe seat. No credential
value is recorded in this repository.

---

## 1. Billing: how a request reaches the Vibe seat

| ID | Finding | Evidence | Status |
|---|---|---|---|
| B-1 | The OIDC **id token** is accepted as the bearer; `GET /v1/models` returns 200 with it once the tenant headers are present. A Vibe API key is a second accepted bearer and does not need those headers (B-16). | Live request accepted; `/v1/models` returns 200. | Measured |
| B-2 | Without the tenant headers, a chat completion with the id token alone is rejected with `401 Invalid API Key`. | Live `POST /chat/completions`. | Measured |
| B-3 | Adding `x-external-organization-id` and `x-external-workspace-id` authenticates the request but bills the **API allowance**. | Budget endpoint: `api_budget.usage_percentage` moved; with the allowance spent the API answered `402 billing_api_budget_exhausted`. | Measured |
| B-4 | Adding the Vibe client shape on top of B-3 bills the **Vibe seat**. | Budget endpoint: `vibe_budget.usage_percentage` moved, `api_budget` stayed flat. | Measured |
| B-5 | The client shape is: `user-agent: mistral-client-python/Mistral-Vibe/<version>`, a stable `x-affinity`, and a JSON `metadata` block with `client_name: "vibe_client"` and `call_source: "vibe_code"`. | Captured CLI request reproduced byte-for-byte in shape; live turns billed to the seat. | Measured |
| B-6 | The seat choice is decided by request shape, not by the editor, the process, or a header OMP adds. | Same token and tenant headers produced different buckets with and without the shape. | Measured |
| B-7 | Mistral's 24 November 2026 notice said third-party harness usage would move to the API allowance from 1 December 2026. The shape above is what keeps traffic on the seat at capture time. | Vendor notice. | Documented |

**Consequence:** `vibeMetadata()` in `extensions/lib/provider.ts` and the
per-call rewrite in `extensions/lib/request.ts` are billing-critical. Do not
"clean up" the metadata, the user agent, or `x-affinity`.

### Budget endpoint

`GET {base}/billing/budget` with the id token and both tenant headers
returns two meters:

```json
{
  "vibe_budget": {
    "usage_percentage": 15.52,
    "initial_budget": 150.0,
    "currency": "USD",
    "reset_at": "2027-01-01T00:00:00Z",
    "payg_enabled": false
  },
  "api_budget": { "usage_percentage": 100.0, "initial_budget": 15.0 }
}
```

The provider caches `vibe_budget` (and the API meter for the guard line) at
sign-in, on every token refresh, and on any `/mistral-vibe` verb that reads the
meters live (default, `quota`, `status`).

### Credential lifecycle

| ID | Finding | Evidence | Status |
|---|---|---|---|
| B-8 | The device grant uses the CLI's public OIDC client: issuer `https://auth.mistral.ai`, client id `829da7e7-628f-4795-829a-8cca609c76d4`, audience `https://api.mistral.ai`, scope `openid offline_access email profile`. | Read from the CLI package; reproduced live. | Verified in code |
| B-9 | The access token is the id token and lives about 15 minutes; OMP refreshes it through the refresh token before expiry. | Token claims plus observed refresh cadence. | Measured |
| B-10 | Mistral rotates the refresh token on every successful refresh. If the response is lost after rotation, the old refresh token is invalid and the new one was never delivered. | Reproduced during a Cloudflare 520 on the token endpoint; no client-side recovery exists. | Measured |
| B-11 | OMP blocks a provider for five minutes after any refresh throw (`auth_credential_blocks`, `block_scope = "oauth-refresh-failure"`), then serves "No API key found" until the block expires or a login replaces the credential. | `~/.omp/agent/agent.db`; reproduced. | Verified in code |
| B-12 | The budget response's seat meter carries `reset_at`; the API meter carried only `usage_percentage` and `initial_budget`. Only the seat reset timestamp is therefore captured; the monthly reset of the API meter is documented, not measured. | Live budget reads (seat reset); vendor documentation (API reset). | Measured (seat reset); Documented (API reset) |
| B-13 | Strict privacy removes `os`, `arch`, `os_version`, and `terminal_emulator` from the metadata; the billing keys (`client_name`, `call_source`, `agent_entrypoint`, `host_kind`) and the headers stay. Seat preservation under strict mode follows from that shape rather than from a separate budget measurement. | Unit test plus the shape rule (B-4, B-5). | Verified in code |
| B-14 | Budget rejection carries a numeric code in the error body: `2303` means the Vibe seat budget is exhausted, `2304` means the Vibe budget is exhausted ("Vibe budget exhausted."), and the plain `billing_api_budget_exhausted` string covers the API allowance. Both numeric codes and their messages come from the vendor error glossary; no 402 was raised in a capture. | Mistral error glossary. | Documented |
| B-15 | A Vibe API key alone is an API client: `POST /chat/completions` with the key and no Vibe client shape returned `402 billing_api_budget_exhausted` because the API allowance was already spent. The same key plus the Vibe shape returned `200`; `vibe_budget` rose by about 0.0000018 percentage points while `api_budget` did not move. | Live requests with the session's Vibe key. | Measured |
| B-16 | A Vibe API key can read `GET /v1/billing/budget` and `GET /v1/billing/subscription` with the bearer alone; neither tenant header is required. The response exposes both meters and `plan_name` / `payg_enabled` / `vibe_payg_enabled` / `enterprise`. | Live requests with the same key. | Measured |

The provider makes three attempts in total on the token endpoint (two retries,
400 ms then 800 ms) for 5xx, 429, and network errors, and never on 4xx, so a
transient Cloudflare error does not consume the credential block. A
`Retry-After` header, in seconds or as an HTTP date, replaces the computed
delay and is capped at 5000 ms. `oidcEndpoints()` retries on the same schedule
and then caches the discovery document for one hour. A lost rotation still
needs one `/login`.

`auth_credential_blocks` rows can be inspected and cleared locally; clearing a
block does not make an invalid refresh token valid:

```
sqlite3 ~/.omp/agent/agent.db \
  "select provider_key, block_scope, blocked_until_ms from auth_credential_blocks"
```

---

## 2. Chat Completions wire shape

Captured from the CLI and from OMP through `scripts/capture-proxy.ts`.

| ID | Finding | Evidence | Status |
|---|---|---|---|
| P-1 | One `POST {base}/chat/completions` per model call, `accept: text/event-stream`, SSE response. | Capture. | Measured |
| P-2 | CLI body keys: `model`, `messages`, `temperature: 1`, `stream`, `metadata`, `tools`, `parallel_tool_calls`, `reasoning_effort`. No `max_tokens`, no `stream_options`, no `store`. | Capture. | Measured |
| P-3 | The API rejects unknown body keys strictly (`extra_forbidden`). `store` fails with `422 loc ["body","store"]`; `thinking` fails with `422 loc ["body","thinking"]`. | Live 422 responses. | Measured |
| P-4 | OMP adds `stream_options.include_usage`, a `max_tokens` cap, and (for unknown hosts) `store: false`. The first two are accepted; `store` must be suppressed. | OMP request capture plus 422. | Measured |
| P-5 | `reasoning_effort` is the reasoning field. `temperature: 1` is what the CLI sends. | Capture. | Measured |
| P-6 | OMP also adds `x-session-id`; Mistral ignores it. | Capture; behavior unchanged when removed. | Measured |

### Headers

| Header | Source | Value |
|---|---|---|
| `authorization` | OMP credential store | `Bearer <OIDC id token>` |
| `user-agent` | provider | `mistral-client-python/Mistral-Vibe/<version>` |
| `x-affinity` | provider | one UUID per OMP process |
| `x-external-organization-id` | tenant cache or credential | account organization |
| `x-external-workspace-id` | tenant cache or credential | account workspace |
| `x-session-id` | OMP | OMP session id; ignored by Mistral |

### Metadata block

Captured verbatim (values are per machine and per session):

```json
{
  "agent_entrypoint": "cli",
  "agent_version": "3.2.0",
  "client_name": "vibe_client",
  "client_version": "3.2.0",
  "os": "windows",
  "arch": "amd64",
  "os_version": "10.0.26300",
  "version": "3.2.0",
  "terminal_emulator": "windows_terminal",
  "session_id": "<session uuid>",
  "call_type": "main_call",
  "call_source": "vibe_code",
  "host_kind": "local",
  "message_id": "user-turn-<32 hex>-1"
}
```

| ID | Finding | Evidence | Status |
|---|---|---|---|
| P-7 | `session_id` equals the CLI's persisted session id and its `x-affinity`; it survives resume. | Capture across resume. | Measured |
| P-8 | `message_id` is `user-turn-` + 32 hex + a per-user-turn counter. | Capture. | Measured |
| P-9 | The first model call of a user turn is `main_call`; tool round trips and compaction are `secondary_call`. | Capture of a bash round trip. | Measured |
| P-10 | `arch` uses Go spelling (`amd64`); `os` is `windows`; `os_version` is the platform release (`10.0.26300`). | Capture vs. Node values. | Measured |
| P-11 | `terminal_emulator` follows the environment (`windows_terminal`, `vscode`, `kitty`, `wezterm`, `ghostty`, `alacritty`, `jetbrains`, `iterm2`, `apple_terminal`, `hyper`, `cursor`, else `unknown`). | Derived from the environment variables the CLI reads; unit tests. | Verified in code |

### Streaming

| ID | Finding | Evidence | Status |
|---|---|---|---|
| P-12 | `delta.content` is a list of typed parts, not a string. | Capture. | Measured |
| P-13 | A thinking part is `{"type":"thinking","thinking":[{"type":"text","text":"..."}],"closed":true}`; answer text is `{"type":"text","text":"..."}`. | Capture. | Measured |
| P-14 | OMP renders these parts only with `compat.mistralReasoningContentParts: true` (undocumented, present since v18.14.0). | `--print-thoughts` output and TUI block. | Measured |
| P-15 | The SSE stream carries no `content-encoding`; chunks arrived 2–26 ms apart on a live turn. | `CAPTURE_TIMING` captures. | Measured |
| P-19 | A live stream ends with a usage chunk: `prompt_tokens`, `completion_tokens`, `prompt_tokens_details.cached_tokens`, `completion_tokens_details.reasoning_tokens`. A first turn reported `cached_tokens: 0`. | `CAPTURE_SSE` capture. | Measured |
| P-21 | The automatic prefix cache was confirmed on a two-turn session: the first assistant message reported 11 437 input tokens and `cacheRead: 0`; the second reported 266 input tokens and `cacheRead: 11 264`. | OMP session usage record. | Measured |

### Prompt cache

| ID | Finding | Evidence | Status |
|---|---|---|---|
| P-16 | The API caches a shared prefix automatically; cached input bills at the `cacheRead` rate (10 % of input for most models, 20 % for GLM Flash, about 2 % for DeepSeek). | Vendor docs; rates derived from list prices. | Documented |
| P-17 | `prompt_cache_key` is a documented hint; the CLI does not send it and relies on `x-affinity`. | Capture. | Measured |
| P-18 | OMP 19.4.1 has no `before_provider_headers` hook, but provider and model `headers` may be a **function** re-evaluated on every request (O-20). The tenant ids therefore update after login; the function receives no session context, so `x-affinity` stays one UUID per process and `prompt_cache_key` carries the session. | Binary inspection and a live mock-provider test; see O-6, O-20. | Measured |
| P-22 | Mistral's assistant message schema has `content`, `prefix`, `role`, `tool_calls`; it has no `reasoning_content`. OMP can emit that OpenAI field when replaying a transcript, and the API then answers `422 extra_forbidden`. The request shaper strips it. Reasoning replay uses a `ThinkChunk` inside `content` plus `signature`. | Vendor API schema and error glossary; live 422 from a native provider. | Documented + Measured |
| P-23 | Thinking streams in three phases: typed thinking parts, a mixed list that closes the reasoning and starts the text, then a plain string for the answer. GLM always returns a list until the text phase. A client must accept both a list and a string in `delta.content`. | Vendor reasoning page; live capture. | Documented + Measured |

---

## 3. Reasoning

| ID | Finding | Evidence | Status |
|---|---|---|---|
| R-1 | Accepted `reasoning_effort` values differ per model. | Vendor model cards; live calls. | Documented |
| R-2 | Large 4 accepts `low`, `medium`, `high`; default when omitted is `high`. | Vendor documentation. | Documented |
| R-3 | Medium 3.5 accepts `none`, `high`. | Vendor documentation. | Documented |
| R-4 | GLM 5.3 and GLM 5.3 Flash accept `low`, `high`, `max`. | Vendor documentation. | Documented |
| R-5 | DeepSeek V4.1 Flash's accepted levels are not documented; the provider offers `none`, `low`, `high`, `max` and clamps nearest. | Inference; live calls accepted all four. | Measured (acceptance) |
| R-6 | A `thinking` field is never valid on this API. | 422. | Measured |
| R-7 | OMP resolves a level through `compat.reasoningEffortMap`, then `thinking.effortMap`. The provider populates only `thinking.effortMap` and additionally clamps per call, so a wider OMP picker cannot produce a rejected value. | OMP binary; unit tests. | Verified in code |

---

## 4. Models, context, and price

| ID | Finding | Evidence | Status |
|---|---|---|---|
| M-1 | The seat catalogue (`GET /v1/models`) supplies the six ids, their context windows, and vision flags. The reasoning levels come from each vendor model card (R-1..R-5), not from the catalogue payload. | Live `/v1/models`; cached by the CLI at `~/.vibe/model_catalog_cache.json`. | Measured |
| M-2 | OMP prints **free** when every `cost` rate is zero; `pricingStatus` is catalog-only and never copied for an extension model. | OMP binary (`formatCost`, `isFree`). | Verified in code |
| M-3 | List prices at capture time: Large 4 0.70 / 0.07 / 2.10; Medium 3.5 1.50 / 0.15 / 7.50; GLM 5.3 1.40 / 0.14 / 4.40; GLM Flash 0.15 / 0.03 / 0.50; DeepSeek 0.30 / 0.007 / 1.20 (USD per million input / cached input / output). The model record carries a fourth rate, `cacheWrite`, set to 0 for every id. The free-tier id is the only zero-priced one. | Vendor pricing pages. | Documented |
| M-4 | Large 4 and Medium 3.5 publish no output cap; GLM and DeepSeek publish 128000. The provider keeps a defensive 32000 cap for the three ids without a published cap (Large 4, Medium 3.5, and the free tier). | Vendor model cards. | Documented |
| M-5 | Context windows: 1M for Large 4, GLM 5.3, GLM Flash, DeepSeek; 256k for Medium 3.5 and the free-tier id. | `/v1/models` (`max_context_length`). | Measured |

Prices and limits are one table in `extensions/lib/provider.ts` (`CATALOG`).

---

## 5. OMP extension surface (19.4.1)

Everything below was checked against `omp.exe` 19.4.1, its embedded JavaScript,
and its behavior. The pi 1.7.0 type definitions that ship under
`~/.omp/plugins/node_modules` use their own version scheme and describe keys OMP
never reads; they are not OMP's contract.

| ID | Finding | Evidence | Status |
|---|---|---|---|
| O-1 | `registerProvider` projects each model through an internal whitelist, so unknown model keys are dropped silently. | Binary inspection; behavior. | Verified in code |
| O-2 | `thinkingLevelMap` is a pi-only key: zero occurrences in the OMP 19.4.1 binary and no mention in OMP's published docs or release notes. | Binary and documentation search. | Verified in code |
| O-3 | The real thinking keys are the model-level `thinking: { mode: "effort", efforts: string[], effortMap: Record<string,string> }` and `compat.reasoningEffortMap`. | Binary inspection and live picker. | Verified in code |
| O-4 | `samplingParams` is not whitelisted. | Binary inspection. | Verified in code |
| O-5 | `pricingStatus` is catalog-only; zero-cost extension models render as free. | Binary inspection. | Verified in code |
| O-6 | `before_provider_headers` exists in pi, never in OMP 19.4.1. Provider and model `headers` may be a plain object or a function; a function is resolved on every request (O-20). | Binary and documentation search; live test. | Verified in code |
| O-7 | `before_provider_request` can rewrite the payload; `after_provider_response` observes only. | Binary inspection. | Verified in code |
| O-8 | `turn_start` delivers `{ turnIndex, timestamp }` and `session_before_compact` fires before compaction. Both exist; the provider no longer registers either, because `turn_start` fires per model call (S-2). | Binary inspection. | Verified in code |
| O-9 | `discoverModels` and `fetchDynamicModels` are documented hooks but never ran for an extension provider in 19.4.1 (`omp models`, `omp models refresh`, and an agent turn all tested). | Behavior test. | Verified in code |
| O-10 | Extensions get `ctx.modelRegistry.getApiKeyForProvider(providerId)` and `ctx.sessionManager.getSessionId()`; there is no `getCredential`. | Type surface and runtime. | Verified in code |
| O-15 | Provider ids may contain hyphens; `mistral-vibe` registers and resolves. Credentials are keyed by exact provider id. Renaming leaves the old `vibe` row unread; one `/login` is required because no supported read path can migrate it. Until that login, `omp models` reports `No models matching "mistral-vibe"`, because OMP hides OAuth providers that have no credential. | `agent.db` schema; live registration; live `omp models`. | Measured |
| O-16 | OMP 19.4.3's OAuth controller exposes `onAuth`, `onPrompt`, `onProgress` and `onManualCodeInput`, not `onDeviceCode`. The interactive dialog matches `Enter code: <code>` in the `onAuth` instructions and renders the code as a copyable row; `launchUrl` adds a second shortcut line, so it is omitted. The terminal/RPC login path also receives only `onAuth`. | 19.4.3 `packages/ai/src/registry/oauth/types.ts`, `packages/coding-agent/src/ui/overlays/panels/login-dialog.tsx`. | Verified in source |
| O-17 | `after_provider_response` fires once at the response headers stage for a 2xx, carries `status`, headers, `requestId`, and `metadata` only: no usage, body, or error. It does not fire on 4xx, 5xx, or a destroyed stream. | Temporary extension and mock upstream. | Measured |
| O-18 | Persistent UI is `ctx.ui.setStatus(key, text)` or `setWidget`; managed timers are `ctx.setInterval`, `ctx.setTimeout`, `ctx.clearTimer`. `api.setInterval` does not exist. | Runtime context dump and live frames. | Measured |
| O-19 | A registered command runs headlessly through RPC `prompt`: send `{"id":"<id>","type":"prompt","message":"/mistral-vibe doctor"}`; no model request is made. Omitting `id` sends the text to the model instead. | RPC protocol test. | Measured |
| O-20 | A provider or model `headers` function is awaited and resolved on every request; mutating the header object in place also affects the next request, but not the current one. This is the supported way to follow a login or a tenant change. | Mock provider, two turns. | Measured |
| O-21 | `session_start` and `session_shutdown` fire around an OMP session and hand the handler the same context surface as an event (`ui`, managed timers, model registry). They are used for the quota watcher. | Live RPC session. | Measured |
| O-22 | The event context exposes `getContextUsage()` returning `{tokens, contextWindow, percent}` and `ui.theme.fg(color, text)` / `ui.theme.bg(color, text)`; a status line can therefore show a live context fraction, use the active theme, and paint a dim track behind a partially filled glyph. `statusLineBg` is the row's own fill, so a track must use a distinct key; `borderMuted` stays gray on both built-in themes, while `selectedBg` is nearly white on light. `turn_end` fires on a settled turn and is cheap enough to repaint from cached meters. | `pi-coding-agent` 19.4.x type definitions and `turn_end` event contract; 19.4.3 theme proxy, status-line renderer and `bg("statusLineBg", ...)` call site. | Verified in code |
| O-23 | Extension commands expose `getArgumentCompletions(prefix)` returning `{ value, label, description }` items, which OMP renders as argument suggestions. OMP has no extension-level `argumentHint`, so a placeholder cannot be set; the command description carries the verb list. | `pi-coding-agent` types and `interactive-mode` command mapping. | Verified in code |
| O-24 | OMP 19.4.3 has no `onSelect` in the OAuth controller; `/login` only renders text prompts. The interactive picker groups built-in providers from the catalog `login-group` rules (`auth/_order.kdl`), but `getOAuthProviders()` maps custom providers to `{id,name,available,storeCredentialsAs}` and drops `loginGroup`. A non-enumerable `Object.prototype` getter scoped to the two Vibe ids restores the field for those custom rows; the picker then renders one nested **Mistral Vibe** group. The clean upstream fix is to copy `loginGroup` from custom providers. | 19.4.3 `packages/ai/src/registry/oauth/{types,index}.ts`, `packages/coding-agent/src/ui/overlays/pickers/oauth-selector.tsx`; live `/login` with `OMP_SKIP_SETUP=1` in an isolated profile. | Verified in source and live |
| O-25 | OMP's provider-level `apiKey` creates a generic `api_key` auth method whose only prompt is `Enter API key`; it is separate from the extension's OAuth credential. An OAuth-only extension can store a pasted Vibe key inside the OAuth credential, and must implement `oauth.getApiKey(credential)` because OMP's `toAuth` calls it. `OAuthPrompt` uses `secret: true`; the older `type: "secret"` field is ignored and does not mask the TUI. `storeCredentialsAs` routes both key and OAuth results to the model provider. | 19.4.3 `packages/ai/src/registry/oauth/types.ts`, `packages/ai/src/auth/oauth.ts`, `login-dialog.tsx`; live alias login start. | Verified in source and unit tests |
| O-26 | OMP's risk gate is catalogue-only: `OAuthProviderInfo.loginWarning` adds `(at your own risk)` to the name, and `OAuthController.login()` prompts `⚠ <name>: use at your own risk` plus `Type "yes" to accept the risk and continue` with `placeholder: "yes"` and `riskAcknowledgement: true` before calling the provider's `login()`. `loginRiskWarning()` returns `undefined` for a custom provider, so an extension must send that prompt itself. The flag is functional in RPC: `login` rejects a prompt before `onAuth` unless `riskAcknowledgement` is true, while still rejecting `secret` prompts. The login dialog does not style the flag specially; it renders the message, the `e.g., yes` placeholder, the input, and the cancel/submit hint. | 19.4.3 `packages/ai/src/auth/oauth.ts`, `packages/coding-agent/src/ui/overlays/panels/login-dialog.tsx`, RPC login handler; embedded source around `riskAcknowledgement`. | Verified in source and unit tests |
| O-11 | `compat.supportsStore: false` suppresses OMP's `store: false`; `compat.maxTokensField: "max_tokens"` names the CLI's field; `compat.thinkingFormat: "openai"` sends `reasoning_effort`. | Request captures. | Measured |
| O-12 | `compat.mistralReasoningContentParts: true` enables typed thinking-part parsing (v18.14.0+, undocumented). | `--print-thoughts`, TUI. | Measured |
| O-13 | OMP 19.4.1 bounds a silent stream through `providers.streamIdleTimeoutSeconds` (default `-1`: provider and environment defaults; `0` disables the watchdog). `PI_STREAM_IDLE_TIMEOUT_MS` and `PI_OPENAI_STREAM_IDLE_TIMEOUT_MS` are environment overrides. `httpIdleTimeoutMs` is not an OMP key (it belongs to pi). Extensions cannot write settings. | `omp config get/list`; binary string search. | Verified in code |
| O-14 | The extension API version in use is 19.4.3 (rechecked after the 19.4.2 and 19.4.3 releases; the projection, header function, event names, and command path are unchanged). | Release notes and live registration. | Verified in code |

See [omp/extension-api.md](omp/extension-api.md) for the full projection table
and [omp/compatibility.md](omp/compatibility.md) for the version matrix.

---

## 6. Session identity

| ID | Finding | Evidence | Status |
|---|---|---|---|
| S-1 | OMP's session id is stable across resume; `ctx.sessionManager.getSessionId()` returns it from commands and request hooks. | Runtime. | Verified in code |
| S-2 | OMP's `turn_start` fires for every model call, not once per user turn: a two-call tool round trip opened two turns and produced two different `message_id` values, both `main_call`. The transcript is the reliable turn boundary. | Live capture through the proxy. | Measured |
| S-3 | The provider derives `message_id` as `user-turn-<sha256(sessionId:userCount)[0..32]>-<userCount>` and derives `call_type` from the last message role (`user` is `main_call`, anything else is `secondary_call`). A tool round trip therefore keeps the id and reports `secondary_call`. | Code path; unit test; live capture. | Verified in code |
| S-4 | Compaction has no separate marker; its request is classified from the transcript like any other secondary call. | Design consequence of S-3. | Verified in code |

---

## 7. Key names, files, and environment

### OMP model keys used

```
id, name, input, cost, contextWindow, maxTokens, reasoning
thinking: { mode: "effort", efforts, effortMap }
headers
compat.thinkingFormat
compat.supportsReasoningEffort
compat.maxTokensField
compat.supportsStore
compat.mistralReasoningContentParts
compat.extraBody
```

### OMP events used

```
before_provider_request
session_start
session_shutdown
```

`session_start` paints the seat meter and starts a ten-minute timer;
`session_shutdown` clears it (O-18). `turn_start` and `session_before_compact`
exist but are not used: see S-2.

### Local state

| Path | Content | Mode |
|---|---|---|
| `~/.omp/mistral-vibe-tenant.json` | chosen organization and workspace ids | `0600` |
| `~/.omp/mistral-vibe-quota.json` | last seat meters, no token | `0600` |
| `~/.omp/agent/agent.db` | OMP credential, blocks, session store | OMP-managed |

Cache paths can be redirected with `MISTRAL_VIBE_TENANT` and
`MISTRAL_VIBE_QUOTA` (tests do this).

### Environment variables

| Variable | Effect |
|---|---|
| `MISTRAL_VIBE_BASE` | API base URL; used to point the provider at the capture proxy. Default `https://api.mistral.ai/v1`. |
| `MISTRAL_VIBE_VERSION` | Version claimed in metadata, user agent, and `agent_version`. Default `3.2.0`. |
| `MISTRAL_VIBE_TENANT`, `MISTRAL_VIBE_QUOTA` | Override the tenant and quota cache paths. |
| `MISTRAL_VIBE_PRIVACY` | `strict` drops `os`, `arch`, `os_version`, `terminal_emulator` from the metadata and keeps the billing block. |
| `MISTRAL_VIBE_HTTP_TIMEOUT_MS` | Deadline for one outbound request (default 15000). Bounds login, refresh, OIDC discovery, quota, tenant, and doctor calls. |
| `VIBE_CLI_OIDC_ISSUER`, `VIBE_CLI_OIDC_CLIENT_ID`, `VIBE_CLI_OIDC_AUDIENCE`, `VIBE_CLI_OIDC_SCOPE` | Override the OIDC client settings. |
| `VIBE_CLI_OIDC_ORGANIZATION_ID`, `VIBE_CLI_OIDC_WORKSPACE_ID` | Choose the billed workspace at sign-in, as the CLI does. |
| `CAPTURE_PORT`, `CAPTURE_LOG`, `CAPTURE_UPSTREAM`, `CAPTURE_TIMING`, `CAPTURE_SSE` | Capture proxy knobs. `CAPTURE_SSE` records chunk text only when `CAPTURE_TIMING` is also set. |

### Mistral endpoints used

| Endpoint | Purpose |
|---|---|
| `POST {base}/chat/completions` | turns |
| `GET {base}/models` | catalogue (the CLI caches it) |
| `GET {base}/billing/budget` | seat and API meters |
| `GET {base}/users/me/workspaces` | tenant discovery at sign-in |
| `{issuer}/.well-known/openid-configuration` | device and token endpoints |
| device authorization and token endpoints | login and refresh |

---

## 7.1 Vibe CLI configuration (2026-12-03)

Read from the installed CLI 3.2.0 (`vibe config schema`, `~/.vibe/config.toml`,
`cache.toml`, `model_catalog_cache.json`). These are CLI-local facts, separate
from the extension; they explain what the CLI would do, not what the plugin does.

| ID | Finding | Evidence |
|---|---|---|
| C-1 | `enable_telemetry` defaults to **true**; this machine sets it false. OpenTelemetry is off by default (`enable_otel=false`) and `include_project_context` defaults true. Telemetry is a CLI feature, separate from the request `metadata` block; the plugin sends no telemetry. | `vibe config schema`; config.toml |
| C-2 | The current CLI auth mechanism is `api_key`. Its browser sign-in is a PKCE flow against the Vibe server (`POST /vibe/sign-in`, poll, exchange), not the OIDC device grant the plugin uses. The plugin's device grant against the same public OIDC client is independent of the CLI's state. | `auth_mechanism.json`; CLI source (`browser_sign_in.py`, `http_browser_sign_in_gateway.py`) |
| C-3 | The per-account model catalogue cache confirms the six ids, context windows, vision flags, and ladders used by `CATALOG`; it records no output caps. | `model_catalog_cache.json` |
| C-4 | CLI network defaults: `api_stream_idle_timeout=300` s, `api_timeout=720` s, `api_retry_max_elapsed_time=300` s. OMP's watchdog is a separate setting (O-13). | `vibe config schema` |
| C-5 | A CLI provider can name its reasoning field (`reasoning_field_name`, default `reasoning_content`), and a model row can set temperature, top_p, max output, and prices. | `vibe config schema` |
| C-6 | Mistral's 24 November 2026 notice says third-party harness usage counts toward the API allowance from 1 December 2026. The measured shape still reached the seat at capture time; this is a vendor-policy risk, not a technical guarantee (Q-2). | Vendor notice dated 24 November 2026 (B-7). |
| C-7 | Vibe 3.2.0's browser sign-in is PKCE S256 against `POST {api_base}/vibe/sign-in`; the response carries `process_id`, `sign_in_url`, `poll_url` and `expires_at`. Poll until `completed`, then `POST {api_base}/vibe/sign-in/{process_id}/exchange` with `exchange_token` and `code_verifier` returns an `api_key`. The user-provided `console.mistral.ai/codestral/cli/authenticate?process_id=…&complete_token=…` URL is the console approval link for that flow. The plugin keeps the device grant; this is documented for a future optional browser path. | Installed CLI source (`browser_sign_in.py`, `http_browser_sign_in_gateway.py`). |

---

## 8. Failure modes seen in practice

| ID | Symptom | Cause | Handling |
|---|---|---|---|
| F-1 | `No API key found for mistral-vibe` after an outage | refresh throw blocked the credential for five minutes | wait for the block, or `/login` |
| F-2 | Same message indefinitely | refresh token lost after a rotation whose response never arrived | `/login` once |
| F-3 | `402 billing_api_budget_exhausted` | request lacks the Vibe client shape, so it bills the API allowance | restore the metadata/user-agent/affinity block |
| F-4 | `422 extra_forbidden` on `store` or `thinking` | a proxy or host changed the base URL, or a compat flag was removed | `compat.supportsStore: false`; never send `thinking` |
| F-5 | Thinking text missing in OMP | `compat.mistralReasoningContentParts` absent | set it; verify with `--print-thoughts` |
| F-6 | Slow or stalled turn | upstream silence longer than OMP's stream watchdog, or a stalled connection | capture with `CAPTURE_TIMING`; lower `providers.streamIdleTimeoutSeconds` to force a retry |
| F-7 | Model detail says "free" | all four `cost` rates are zero | give every paid id its list price |
| F-8 | `message_id` repeats across user turns, or a tool round trip reports `main_call` | the transcript classifier lost its user count, or the message list is not the one sent | keep `turnFieldsFor` on the outgoing `messages`; verify with a two-call capture |
| F-9 | `Decompression error: BrotliDecompressionError` from OMP on a proxied turn, while the answer still arrived | Observed once through the capture proxy; the upstream stream logged `encoding: null`, so the proxy did not forward a compressed body. The error did not stop the turn. | Open: retry if output stops; use the direct base for production. Record the proxy log if it repeats. |

---

## 9. Open questions

| ID | Question | Why it matters |
|---|---|---|
| Q-1 | Whether OMP will pass request or session context to the per-request `headers` function. | Would let `x-affinity` follow the session instead of the process (O-20). |
| Q-2 | Whether the Vibe client shape stays sufficient for seat billing after future Mistral changes. | The seat/API split is the reason this provider exists; re-measure the budget meters after any vendor notice. |
| Q-3 | DeepSeek's documented reasoning levels. | The clamp currently offers four levels based on accepted live calls. |
| Q-4 | Whether discovery hooks (`discoverModels`, `fetchDynamicModels`) start firing for extensions in a later OMP release. | Would replace the static catalogue with the live seat catalogue. |
| Q-5 | ~~Whether OMP re-registers an extension provider after `/login`~~ **Answered:** it does not, but a `headers` function is resolved per request, so tenant headers update without a restart (O-20). The provider now uses that form. | Closed. |
| Q-6 | The effective watchdog value under `providers.streamIdleTimeoutSeconds = -1`. | A fixed default is needed before a guide can name one; `120` seconds is a safe explicit value either way. |
| Q-7 | Whether the capture proxy's streamed `Response` can trigger a spurious brotli decode in OMP. | F-9 appeared once behind the proxy with no `content-encoding` upstream; production traffic does not use the proxy. |
