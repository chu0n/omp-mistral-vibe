# Streaming and typed content

Every Chat Completions call this provider makes returns a Server-Sent Events
stream rather than a JSON body, and Mistral encodes assistant output inside
that stream as typed content parts that later give way to a plain string. This
document specifies the frames, the part shapes for thinking and answer text,
the transition between the two encodings, the terminal signals, the usage and
compression observations, the timing measured on a live turn, the OMP flag that
makes thinking visible, and the diagnosis path for a stream that falls silent.
Statements carry ledger identifiers such as (P-13), resolved in
[../findings.md](../findings.md). The request side is specified in
[requests.md](requests.md); rendering and model levels in
[../reasoning.md](../reasoning.md).

## SSE framing

The response is `text/event-stream`. Each event is a single `data: ` line
followed by a blank line; the payload is one JSON chunk on that line. The
stream ends with a `data: [DONE]` event and no JSON after it (P-1, `chunk()`
and `completion()` in `scripts/capture-proxy.ts`).

```text
data: <one JSON chunk>

data: <one JSON chunk>

data: [DONE]

```

A call produces one stream, and one stream carries one assistant message.
There is no resume, no sequence number and no keep-alive event: silence is the
only idle signal, which is why the timeout in [Idle timeout](#idle-timeout)
matters.

## One chunk

The envelope is OpenAI-compatible: `id`, `object`, `created`, `model`, and a
`choices` array whose single entry holds `index`, `delta` and `finish_reason`.
The example below is pretty-printed; on the wire it is one line after `data: `.
Its `delta` was captured live (P-13); the envelope values stand for what the
capture proxy emits, and `created: 0` is the mock's placeholder rather than a
captured timestamp.

```json
{
  "id": "<chunk id>",
  "object": "chat.completion.chunk",
  "created": 0,
  "model": "mistral-large-4-0",
  "choices": [
    {
      "index": 0,
      "delta": {
        "content": [
          {
            "type": "thinking",
            "thinking": [{ "type": "text", "text": "The user wants" }],
            "closed": true
          }
        ]
      },
      "finish_reason": null
    }
  ]
}
```

`finish_reason` is `null` on every chunk that carries content and takes its
value on the last chunk of the choice: `stop` for an answer, `tool_calls` when
the model asks for a tool. A tool request is what produces the second HTTP call
of a turn (P-9).

## Typed content parts

`delta.content` starts as a list of typed parts and ends as a plain string
(P-12, P-23). Three phases follow one another within a single stream, and a
client has to accept both shapes.

| Phase | `delta.content` | What arrives |
|---|---|---|
| reasoning | list | one or more `thinking` parts |
| transition | list | the last `thinking` part closes; a `text` part opens the answer |
| answer | string | the rest of the answer text, unframed |

Two part types appear in the list phases.

| Part type | Fields | Carries |
|---|---|---|
| `thinking` | `type`, `thinking`, `closed` | reasoning text (P-13) |
| `text` | `type`, `text` | answer text (P-13) |

One reasoning fragment and one text-part fragment, verbatim in shape:

```json
{"delta":{"content":[{"type":"thinking",
  "thinking":[{"type":"text","text":"The user wants"}],"closed":true}]}}
{"delta":{"content":[{"type":"text","text":"r2-ok"}]}}
```

Four properties follow from this shape and matter when porting:

- The reasoning text is nested one level deeper than the part: a part holds a
  list of `text` fragments, so a consumer that reads `part.text` sees nothing.
- `closed` marks a finished reasoning block. It is part of the captured part,
  not a separate event, and it is what signals the transition.
- The transition chunk can carry a closed thinking part and an opening text
  part together, so a consumer must iterate the list rather than take its first
  element.
- The answer phase is a bare string. A consumer that only handles arrays drops
  the answer; one that only handles strings drops the reasoning.

The text phase itself is universal; how a stream reaches it is not. GLM keeps
returning a list until the text phase (P-23), so a client can assume neither
that the mixed transition chunk always appears nor that a string is impossible
before it has seen one.

Replay is the mirror image. OMP stores the reasoning and can send it back on a
later request, but not as OpenAI's `reasoning_content`, which Mistral's schema
rejects; the replayed form is a `ThinkChunk` inside `content` carrying its
`signature` (P-22). The request-side handling is in
[requests.md](requests.md#strict-schema-and-rejected-fields).

A client written against OpenAI's string `delta.content` sees a list first and
either drops it or renders `[object Object]`; that is the failure mode the
compat flag in [Rendering thinking in OMP](#rendering-thinking-in-omp) exists
to prevent.

## Terminator, finish reason and usage

Three signals close a stream.

| Signal | Form | Meaning |
|---|---|---|
| `finish_reason` | `"stop"` or `"tool_calls"` on the last choice chunk | why generation ended |
| usage chunk | a final chunk carrying `usage` | token counts for the call |
| `[DONE]` | `data: [DONE]` | no further events on this connection |

Usage is only requested explicitly: OMP adds `stream_options.include_usage`
and the API accepts the field (P-4). A live `CAPTURE_SSE=1` capture settled the
shape (P-19): the closing chunk carries `prompt_tokens`, `completion_tokens`,
`prompt_tokens_details.cached_tokens`, and
`completion_tokens_details.reasoning_tokens`. A first turn reported
`cached_tokens: 0`; a second turn on the same prefix read 11 264 cached tokens
(P-21). Metering does not depend on the usage chunk — the seat and API meters
are read from the budget endpoint instead (see [../billing.md](../billing.md)).

`[DONE]` is the explicit end-of-stream marker. A live stream ends with the
usage chunk (P-19), while the capture proxy's mock attaches usage to the finish
chunk. A client stops on `[DONE]` and tolerates usage either on the finish chunk
or on a chunk of its own.

## Compression

The stream is not compressed: captured responses carried no `content-encoding`
(P-15). The observation matters because a compressed SSE stream is decoded in
bursts, which looks like a stalling model while the bytes are in fact in the
decoder. The capture proxy records the header it sees when a stream opens
(`encoding` in `forward()`), and never forwards it: `fetch` has already decoded
the body, so passing the header on would make the client decode it twice.

If a future capture shows an `encoding` value, treat the timing rows as
decoder-relative, not network-relative, before drawing conclusions from them.

One anomaly is recorded against the proxy rather than the API: OMP reported
`Decompression error: BrotliDecompressionError` once on a proxied turn while
the upstream log showed `encoding: null`, so no compressed body was forwarded,
and the answer still arrived (F-9). The cause is unproven and tracked as Q-7;
the practical guidance is to retry and to keep the proxy off production
traffic. A repeat is worth capturing with the proxy log attached.

## Measured timing

`CAPTURE_TIMING=1` logs one row per upstream write with `at`, `gap` and
`bytes`. On a live turn, chunks arrived 2–26 ms apart; 26 ms was the largest
gap in that capture (P-15).

```json
{"stream":{"at":412,"gap":7,"bytes":233}}
{"stream":{"at":419,"gap":7,"bytes":58}}
{"stream":{"at":447,"gap":26,"bytes":141}}
```

The practical consequence is a wide margin: generation gaps are more than three
orders of magnitude below any plausible watchdog value, so a silent stream is a
fault rather than a slow model.

## Rendering thinking in OMP

OMP parses typed thinking parts only when the model declares
`compat.mistralReasoningContentParts: true` (P-14, O-12). The key is
undocumented, is not in OMP's published type surface, and has been present
since v18.14.0. This provider sets it on every model in `modelConfig()`, which
is why the reasoning block appears in the TUI and why
`omp -p … --print-thoughts` prints the text.

| Setting | Effect |
|---|---|
| `compat.mistralReasoningContentParts: true` | typed parts are parsed and rendered as a thinking block |
| absent or `false` | the parts are ignored; the turn shows answer text only (F-5) |

The flag is orthogonal to the effort level. `compat.thinkingFormat: "openai"`
decides what goes out on the request (`reasoning_effort`), and `thinkingFor()`
clamps the value per model; the content-parts flag decides what comes back.
Setting one without the other yields either a rejected request or a silent
reasoning block.

## Idle timeout

OMP bounds a silent stream through `providers.streamIdleTimeoutSeconds` (O-13).
The default is `-1`, which defers to the provider and environment defaults; `0`
disables the watchdog, and `PI_STREAM_IDLE_TIMEOUT_MS` and
`PI_OPENAI_STREAM_IDLE_TIMEOUT_MS` are process overrides. Extensions cannot
write settings. The effective value under `-1` is not measured (Q-6), so treat
the setting as a bound rather than a known number. Because measured inter-chunk
gaps are tens of milliseconds (P-15), any sane bound sits orders of magnitude
above normal generation.

When the watchdog fires, OMP aborts the attempt and retries, so the user sees a
restart rather than a permanent hang (F-6). A lower value turns a stalled turn
into a faster retry at the cost of aborting a legitimately slow first chunk;
`providers.streamIdleTimeoutSeconds = 120` (or
`PI_STREAM_IDLE_TIMEOUT_MS=120000`) is the value suggested in
[../guides/diagnostics.md](../guides/diagnostics.md). The setting lives in
OMP's own configuration, not in this provider.

## Diagnosing a stalled turn

The capture proxy sits between OMP and the API, relays the stream unchanged, and
logs the gaps. Its setup is described in
[../guides/capture-proxy.md](../guides/capture-proxy.md).

1. Start the proxy in forward mode with timing on, then run the turn with the
   base pointed at it:

   ```bash
   CAPTURE_UPSTREAM=https://api.mistral.ai CAPTURE_TIMING=1 \
     CAPTURE_LOG=capture.log bun scripts/capture-proxy.ts &
   MISTRAL_VIBE_BASE=http://127.0.0.1:8899/v1 omp -p 'reply ok' \
     --model mistral-vibe/mistral-large-4-0
   ```

2. Read the stream rows:

   ```bash
   jq -c 'select(.stream) | .stream' capture.log
   ```

   A uniform `gap` means the model: generation is progressing at its own pace.
   One `gap` near the watchdog value is the abort; the rows before it are the
   last bytes the client saw. No rows at all with a logged request means the
   connection never produced a first write.

3. Confirm the answer text when the gap pattern is unclear:

   ```bash
   CAPTURE_SSE=1 CAPTURE_UPSTREAM=https://api.mistral.ai \
     CAPTURE_TIMING=1 CAPTURE_LOG=capture.log bun scripts/capture-proxy.ts &
   ```

   `CAPTURE_SSE` records the first 400 characters of each write. Those logs
   contain answer text and must not be committed.

4. Separate the phases. A stalled *request* has a `body` row with no stream row
   after it; a stalled *stream* has stream rows that stop. The two point at
   different layers — the first at the connection or the credential, the second
   at generation or the upstream.

## Implementation map

- `extensions/lib/provider.ts`
  - `modelConfig()` — sets `compat.mistralReasoningContentParts: true`,
    `compat.thinkingFormat: "openai"`, and the `thinking` effort map that
    decides the level sent.
  - `thinkingFor()` — clamps a level to the model's accepted set;
    `effortMapOf()` builds the picker's map from it.
- `extensions/lib/request.ts`
  - `shapeRequestBody()` — writes `reasoning_effort`, drops any `thinking`
    field, and strips `reasoning_content` from replayed messages (P-22).
- `extensions/lib/http.ts`
  - `httpTimeoutMs()`, `boundedSignal()` — deadlines for login, refresh and
    quota calls. The response stream is bounded by OMP's watchdog, not here.
- `scripts/capture-proxy.ts`
  - `chunk()` — the SSE envelope the mock emits.
  - `completion()` — the tool-call and plain-answer streams.
  - `timedStream()` — the per-write `at`/`gap`/`bytes` rows.
  - `forward()` — relays the upstream stream and logs `encoding` at open.
- OMP, not this repository: `providers.streamIdleTimeoutSeconds` in the host
  settings, with `PI_STREAM_IDLE_TIMEOUT_MS` and
  `PI_OPENAI_STREAM_IDLE_TIMEOUT_MS` as environment overrides.

## Verification

Unit level, which pins the compat flags for every model:

```bash
bun test
```

The relevant test is `pricing is the real list price, and only the free tier is
zero`, which also asserts `compat.mistralReasoningContentParts` and
`compat.thinkingFormat` on each model entry.

Reasoning visibility cannot be checked against the mock: its streams carry a
tool call or plain text, never a thinking part. The check needs a real turn.

```bash
CAPTURE_UPSTREAM=https://api.mistral.ai CAPTURE_LOG=capture.log \
  bun scripts/capture-proxy.ts &
MISTRAL_VIBE_BASE=http://127.0.0.1:8899/v1 omp -p 'reply ok' \
  --print-thoughts --model mistral-vibe/mistral-large-4-0
```

The reasoning text prints when the compat flag is set and is missing when it is
removed (F-5). That turn spends the seat allowance. The mock remains useful for
the rest of the stream: with `tools` present it answers the first request with
a tool call, so one prompt produces both a `main_call` and a `secondary_call`
and exercises the finish-reason path.
