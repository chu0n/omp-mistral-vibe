# The capture proxy

`scripts/capture-proxy.ts` is the repository's evidence tool. It sits between a
client and Mistral, records exactly what crossed the wire, and answers every
request itself in mock mode. The protocol and streaming findings in
[../findings.md](../findings.md) rest on captures like these, and the billing
findings on the request shape they record; the symptoms it resolves are listed
in [diagnostics.md](diagnostics.md).

It is a diagnostic instrument, not part of a normal installation. Nothing in
the provider imports it, and no turn needs it.

## Modes

| Mode | Selected by | Answers requests | Reaches Mistral | Use |
|---|---|---|---|---|
| Mock | `CAPTURE_UPSTREAM` unset | Itself | No | Inspect what a client sends without spending allowance |
| Forward | `CAPTURE_UPSTREAM=<origin>` | Relays to the origin | Yes, with the caller's credential | See a real turn and its timing |

Mock mode exists so a request body can be read without a usable credential at
all. Forward mode is a reverse proxy: request bodies and headers pass through
unchanged, apart from the two hop-by-hop headers `host` and `content-length`.

## Requirements

| Requirement | Detail |
|---|---|
| Bun | The script calls `Bun.serve`; Node cannot run it |
| A free port | `CAPTURE_PORT`, default `8899` |
| A log path | `CAPTURE_LOG`, default `./capture.log`; truncated at startup |
| For forward mode, a credential in the client | The proxy adds nothing |

The server binds `127.0.0.1` only. It is not reachable from another machine, by
design.

## Running it

```sh
bun scripts/capture-proxy.ts
```

```sh
CAPTURE_UPSTREAM=https://api.mistral.ai CAPTURE_TIMING=1 \
  CAPTURE_LOG=capture.log bun scripts/capture-proxy.ts
```

```powershell
$env:CAPTURE_UPSTREAM = "https://api.mistral.ai"
$env:CAPTURE_TIMING = "1"
$env:CAPTURE_LOG = "capture.log"
bun scripts/capture-proxy.ts
```

A different port, mock mode:

```sh
CAPTURE_PORT=9111 bun scripts/capture-proxy.ts
```

```powershell
$env:CAPTURE_PORT = "9111"; bun scripts/capture-proxy.ts
```

The process prints one line on start, naming the mode, the listen address and
the log path.

### Environment variables

| Variable | Default | Effect |
|---|---|---|
| `CAPTURE_PORT` | `8899` | Listen port on `127.0.0.1` |
| `CAPTURE_LOG` | `./capture.log` | Log file; emptied when the process starts |
| `CAPTURE_UPSTREAM` | unset | Origin URL for forward mode; trailing slashes are stripped. Unset selects mock mode |
| `CAPTURE_TIMING` | unset | Emit one `stream` row per upstream write |
| `CAPTURE_SSE` | unset | Add up to 400 characters of decoded chunk text to each timing row; only takes effect when `CAPTURE_TIMING` is set |

## Pointing a client at it

### OMP

Set the provider's base URL and restart OMP, because the endpoint is read when
the provider registers.

```powershell
$env:MISTRAL_VIBE_BASE = "http://127.0.0.1:8899/v1"
```

```sh
export MISTRAL_VIBE_BASE=http://127.0.0.1:8899/v1
```

Then run the turn that needs evidence. Unset the variable and restart to return
to `https://api.mistral.ai/v1`. A login is not part of this step: the tenant
headers are resolved per request, so they follow `/login` without a restart
(O-20).

### The Vibe CLI

The CLI reads its provider list from `~/.vibe/config.toml`. Back the file up,
append an entry, run the turn, then restore the backup:

```toml
[[providers]]
name = "mistral"
api_base = "http://127.0.0.1:8899/v1"
preserve_api_base = true
backend = "mistral"
```

```sh
MISTRAL_API_KEY=dummy vibe -p 'reply ok'
```

```powershell
$env:MISTRAL_API_KEY = "dummy"; vibe -p "reply ok"
```

The CLI expects `MISTRAL_API_KEY` to be set, even when the proxy answers; the
placeholder value satisfies it. In forward mode the real credential is supplied
by the client that talks to the proxy, not by the proxy itself.

## What the mock answers

| Route | Answer |
|---|---|
| `GET /v1/models` | A two-model catalogue: `mistral-large-4-0` and `zai-glm-5-3` |
| `GET /v1/models/<id>` | The first catalogue entry with that id |
| Any path ending in `/chat/completions` | SSE. The first answer carries a `bash` tool call when the request has tools and no `tool` message yet; otherwise the text `captured-ok` |
| Anything else | `404` with `{"detail":"not found"}` |

Two consequences follow from that route table:

- The mock has no `/billing/budget` and no `/users/me/workspaces`.
  `/mistral-vibe quota` therefore falls back to its cache, and a fresh `/login`
  while `MISTRAL_VIBE_BASE` points at the mock fails at workspace discovery.
  Sign in before switching the base URL, or use forward mode.
- The mock's tool call means one prompt produces two requests: the `main_call`
  and, after the tool result, a `secondary_call` (P-9).

## Log schema

One JSON object per line, appended synchronously. No credential is recorded:
`authorization` is replaced by its length, and every `x-external-*` header is
replaced by `<redacted>`.

### Request rows

Every request produces one row, before either mode answers it.

```json
{
  "method": "POST",
  "path": "/v1/chat/completions",
  "headers": {
    "authorization": "Bearer len=<n>",
    "user-agent": "mistral-client-python/Mistral-Vibe/3.2.0",
    "x-affinity": "<uuid>",
    "x-external-organization-id": "<redacted>",
    "x-external-workspace-id": "<redacted>",
    "content-type": "application/json",
    "accept": "text/event-stream"
  },
  "body": {
    "model": "mistral-large-4-0",
    "messages": { "0": "system", "1": "user" },
    "tools": "<n> tools",
    "temperature": 1,
    "stream": true
  }
}
```

| Field | Content |
|---|---|
| `method`, `path` | Request line; the query string is dropped from `path` |
| `headers` | Every header, lowercased. `authorization` is `Bearer len=<n>`, where `<n>` is the token length; any `x-external-*` value is `<redacted>` |
| `body` | The parsed JSON body; `{"raw":"<first 200 characters>"}` when the body is not JSON, `{}` when it is empty |
| `body.messages` | An index-to-role map, so prompt text is not logged |
| `body.tools` | `"<n> tools"` instead of the definitions |

Tenant ids are redacted at capture time, so a log can be attached to a report
without editing it first. The values still travel upstream; only the log is
rewritten.

### Upstream rows

Forward mode, non-streaming answer (a model list, a budget read, an error):

```json
{"upstream":"https://api.mistral.ai","status":200,"response":"{\"vibe_budget\":{...}}"}
```

`response` holds the first 8000 characters of the body, which is enough for the
budget payload and for any error document.

### Stream rows

Forward mode, SSE answer: one row when the stream opens, then optionally one row
per upstream write.

```json
{"upstream":"https://api.mistral.ai","status":200,"stream":"open","encoding":null}
{"stream":{"at":0,"gap":31,"bytes":37}}
{"stream":{"at":31,"gap":12,"bytes":64}}
```

| Field | Content |
|---|---|
| `status` | The upstream status |
| `encoding` | The upstream `content-encoding`; `null` on a live turn (P-15) |
| `at` | Milliseconds since the stream was opened |
| `gap` | Milliseconds since the previous write; for the first row, since the stream opened |
| `bytes` | Size of the decoded chunk |
| `text` | Present only with `CAPTURE_SSE`; the first 400 characters of the decoded chunk |

The `encoding` field is the one that explains a buffering suspicion: a
compressed body arrives in decompressor-sized bursts, and an uncompressed one
arrives as the model emits it.

`CAPTURE_SSE` records answer and thinking text, which is prompt-adjacent
material. It is opt-in and off by default. It has no effect unless
`CAPTURE_TIMING` is also set, because the timing transform is where the text is
captured; set both together when the text is genuinely needed.

Mock mode writes request rows only. Timing and upstream rows exist only where a
real upstream answers.

## Reading timing rows

| Observation | Reading |
|---|---|
| First row `gap` | Time to first event: prefill and queueing |
| Uniform 2–26 ms gaps | A healthy live turn (P-15) |
| One gap approaching the watchdog | Upstream silence or a stalled connection, not a slow model (F-6) |
| Gaps of tens to hundreds of milliseconds throughout | Generation speed for that model and answer length |
| `bytes` growing unevenly | Typed content parts of different sizes: thinking parts, the mixed closing list, then text (P-13, P-23) |
| No `stream` rows | Mock mode, a non-SSE answer, or `CAPTURE_TIMING` unset |

A gap profile is evidence only when the request row above it shows the model and
the message count for that turn.

## Limitations

| Limitation | Consequence |
|---|---|
| Binds `127.0.0.1` only | No capture from a container, a VM or another host without a tunnel |
| Plain HTTP | No TLS termination; the client must accept an `http://` base URL |
| Bun runtime | `bun` is required; the script cannot be run with `node` |
| Response re-framing | An SSE answer is returned with only `content-type`, `cache-control` and `connection`; upstream headers, including `content-encoding`, are dropped because `fetch` has already decoded the body |
| Decoded byte counts | `bytes` measures decoded chunks, not wire bytes, so it is not a bandwidth measurement |
| Request summarisation | `messages` are reduced to roles and `tools` to a count; prompt and tool text never appear in a request row |
| Truncation | Upstream JSON bodies stop at 8000 characters; a non-JSON request body stops at 200 |
| No authentication | Any local process can send requests through the proxy while it runs |
| Synchronous logging | A very large capture slows the proxy and can distort timing rows |
| OIDC is not proxied | Sign-in and refresh talk to the issuer directly; the proxy only fronts the API base URL |
| Spurious decode error | OMP reported `BrotliDecompressionError` once through the proxy while the answer still arrived; the cause is Open (F-9, Q-7) |

The last two rows matter when reading a capture of a failure: the token endpoint
never appears in the log, so a `520` there is established from the client error,
and a decode error behind the proxy is not evidence of a compressed upstream
unless the `encoding` field says so.

## Safety rules

1. Keep capture logs local. `capture.log` and `*.log` are gitignored; do not
   override that with a forced add.
2. Treat a log as account-adjacent. Credentials are lengths and tenant ids are
   `<redacted>`, but session ids, model ids and message roles are recorded.
3. Enable `CAPTURE_SSE` only for the capture that needs text, then delete the
   log.
4. Use forward mode only against an account you own: every forwarded turn spends
   seat or API allowance.
5. Restore the CLI `config.toml` backup and unset `MISTRAL_VIBE_BASE`
   afterwards, then restart OMP.
6. Never paste raw log lines into an issue without checking them against
   [diagnostics.md](diagnostics.md#redaction-rules).

## What each capture establishes

| Capture | Mode | Establishes |
|---|---|---|
| A headless CLI turn | Mock | The CLI body keys and `temperature: 1` (P-2, P-5) |
| A headless CLI turn | Mock | The client shape: user agent, `x-affinity`, metadata with `call_source: "vibe_code"` (B-5) |
| A CLI turn across a resume | Mock | `session_id` equal to the persisted session, and the `message_id` counter (P-7, P-8) |
| An OMP turn | Mock or forward | The fields OMP adds: `stream_options`, `max_tokens`, `x-session-id`; and `store` where compat does not suppress it (P-4, P-6) |
| A live SSE answer | Forward | Typed `delta.content` parts, thinking and text (P-12, P-13) |
| A live SSE answer with thinking | Forward | The three phases: typed thinking, a mixed closing list, then a plain string (P-23) |
| A live SSE answer with timing | Forward | Chunks 2–26 ms apart, no `content-encoding` (P-15) |
| A live SSE answer end to end | Forward | The closing usage chunk with cached and reasoning token counts (P-19) |
| A budget read through the proxy | Forward | The two meters in one payload, the cross-check for the seat/API split (B-3, B-4) |
| A turn with `store` present | Forward | The `422` that names `["body","store"]` (P-3, P-4) |

Each row is reproducible on a fresh checkout with the commands above; the ledger
records the confidence and the date for every one of them.

## Cleanup

Stop the proxy, unset `MISTRAL_VIBE_BASE`, restore `~/.vibe/config.toml` if it
was edited, restart OMP, and delete the log. A forward capture left running
spends allowance and hides the real endpoint from `doctor`.
