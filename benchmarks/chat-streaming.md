# Chat streaming benchmark

The built renderer receives a deterministic model-status snapshot, 100 text updates, and a completed response over the same server-sent events client used by Fern. The fixture sends one update every 50 ms, mixes plain text, bold text, and Unicode, and finishes with a table and a JavaScript code block. No model download is needed.

## Run on a built checkout

From the repository root, install dependencies and Playwright Chromium, build the revision, and run the benchmark.

```sh
npm ci
npx playwright install chromium
npm run build
node benchmarks/chat-streaming.mjs > chat-streaming.json
```

Run the same replay in the source-built Electron window with a fresh temporary profile. Use `FERN_E2E_VISIBLE=1` for a visible window or omit it for hidden Electron. `FERN_BENCH_STREAM_SEND=enter` uses Enter in the composer. Click is the default.

```sh
FERN_E2E_VISIBLE=1 node benchmarks/chat-streaming.mjs electron > chat-streaming-electron.json
FERN_E2E_VISIBLE=1 FERN_BENCH_STREAM_SEND=enter node benchmarks/chat-streaming.mjs electron > chat-streaming-enter.json
```

Repeat with the same opener, window visibility, recorded viewport, browser, and machine load. The script verifies that all 100 updates appeared and that the completed Markdown table and code block rendered. Keep the revision and raw JSON when comparing runs.

Set `FERN_BENCH_STREAM_WORKLOAD=prose` to send plain text until final formatting. This workload puts its marker at the end of every update, so receipt-to-frame timing covers the whole update. Compare prose runs separately from the default mixed workload.

Set `FERN_BENCH_STREAM_TRACE=1` for a diagnostic replay. The `trace` section records event receipt, DOM commit, the following render opportunity, Markdown worker round trips, and Chromium long tasks and animation frames where supported. Its `startup` fields measure time from Send to the Generate request, response headers, stream creation, stream open, and first status event. These checkpoints reflect the replay's local server and request interception. The extra observers affect timing. Use ordinary replays for paired latency comparisons.

Set `FERN_BENCH_STREAM_CODE_LINES=350` to stress syntax coloring. This replay measures the formatted reply, the first colored code, the frame with all code lines colored, and the longest frame gap while colors arrive.

Set `FERN_BENCH_STREAM_HISTORY=3000` to stream after a saved transcript. The fixture seeds the same synthetic history in each profile and opens it before sending the prompt. Compare runs with the same message count.

Set `FERN_BENCH_STREAM_INTERVAL_MS=20` for a faster replay. The JSON records the configured interval. Keep it the same across builds.

## Measure repeated Send feedback

Use a visible Electron window for the desktop Send target. Hidden windows can delay the first frame even when the reply row is already in the DOM.

```sh
FERN_E2E_VISIBLE=1 node benchmarks/chat-streaming.mjs electron send-feedback > chat-send-feedback.json
```

The replay starts with 1,000 saved messages and sends 120 short prompts in one chat. A balanced sequence alternates between pointer and Enter, lets the draft settle for two frames, and uses a deterministic reply after each Send. The report includes median, p95, and worst time overall and for each opener. Compare runs at the same actual window size, visibility, and focus.

- `inputDelayMs` starts at the browser's click or keydown timestamp and ends when the event listener starts. `inputToFeedbackMs` includes that delay.
- `replyDomMs` runs from the listener to the reply row appearing in the DOM. `domToFrameMs` covers the time between that mutation and the first sampled frame.
- `feedbackMs` runs from the listener to the first frame callback with the reply row in the DOM. `followingFrameMs` ends at the next callback and captures work scheduled after the first sample. Both callbacks are proxies for presentation.
- `unfocusedSamples` counts inputs observed while the document lacked focus. Check this count before comparing visible Electron runs.

Set `FERN_BENCH_SEND_SAMPLES` to a multiple of four from 4 through 500, or set `FERN_BENCH_STREAM_HISTORY` to choose a different starting transcript. The replay also runs in built Chromium with `renderer send-feedback`.

## Read the report

- **Send to first frame** measures the first frame opportunity after the click or Enter. **Send to reply commit** measures the first streaming row mutation in the DOM. **Send to feedback** measures the first frame with that row present.
- **Send to first event** measures Send to receipt of the first status snapshot. The fixture sends the snapshot as soon as the stream connects.
- **First text receipt to frame** measures when the first incremental text arrives in the renderer and when it is first present in a render opportunity. The per-update samples use the same boundary for each of the 100 unique markers.
- **Terminal receipt to formatted frame** measures the completed event to the first frame with the settled reply, table, and code block.
- **Longest frame gap** measures all sampled animation frames from Send through final formatting. It includes the first frame after clicking.

The Chromium fixture exercises the production renderer and streaming client. Electron also uses the real desktop window, preload, and Python application startup. The model inventory, generation request, and stream remain deterministic fixtures in both modes. The browser frame is a proxy for presentation. Real model load, inference, packaged behavior, and display scanout need separate measurements.

## Renderer baseline at 495af8e

Three fresh headless Chromium runs on November 23, 2026 used an Intel Core i5-8210Y Mac with 8 GiB RAM. All 300 updates appeared and all three final replies rendered their table and code block.

| Measurement | Result |
| --- | ---: |
| Incremental receipt to frame, pooled p95 / max | 56 ms / 412 ms |
| First text receipt to frame, range | 15–33 ms |
| Send click to reply-in-progress frame, range | 154–344 ms |
| Terminal receipt to formatted reply, range | 59–258 ms |

The incremental p95 is below the roadmap's 100 ms streaming target on this fixture. The Send row and the tail of final formatting were measured separately in the visible native window.

## Visible Electron baseline

Three fresh source-built Electron 43.2 runs per opener on the same Intel Mac used an actual content size of **1440 × 804** at 2× device scale. The requested height was 920. Each opener supplied 300 text updates across its three runs.

| Measurement | Click | Enter |
| --- | ---: | ---: |
| Reply commit after Send, range | 24–50 ms | 21–31 ms |
| Reply-in-progress frame after Send, range | 33–68 ms | 44–47 ms |
| Incremental receipt to frame, pooled p95 / max | 46 ms / 450 ms | 68 ms / 219 ms |
| Terminal receipt to formatted reply, range | 21–93 ms | 19–42 ms |

In all six runs the reply appeared on the first available frame after Send. The incremental p95 met the 100 ms target in this replay. The longest update delays still require investigation.

## Collect a real GGUF trace

Use the packaged Windows Intel GPU smoke test with the Gemma 4 E4B catalog files. From the repository root after `npm ci`, point `FERN_E2E_EXECUTABLE` at the tested build. Optionally point `FERN_E2E_TEXT_MODEL_ROOT` at an existing catalog model directory to reuse its model files.

```powershell
$env:FERN_E2E_EXECUTABLE = Resolve-Path 'apps/desktop/release/win-unpacked/Fern.exe'
node apps/desktop/e2e/gguf-smoke.mjs
```

The report in `artifacts/release-test/gemma-4-e4b-gguf.json` records text and vision with Instant and Reasoning modes. Keep the package revision, hardware, and driver alongside the report. The smoke test verifies these journeys. Use repeated matched text-only runs for a performance comparison.

- `rendererTiming` reports Send to the reply row, Generate POST, response headers, SSE connection, and first status event. It also records when answer text reached the renderer and first appeared in a frame, when the terminal event arrived, when the reply settled, and the longest gap between frames. Missing checkpoints are `null`. A status poll can confirm the job and open its stream before the POST response arrives. Frame callbacks are a presentation proxy.
- `runtimeTiming` reports conversation preparation and receipt of the first output chunk by Fern's worker. A reasoning or tool chunk can arrive before answer text. When the model loads, `runtimeSetupMs` measures runtime provisioning and validation, and `modelReadyMs` measures overall GGUF server initialization. The cold result also reports `deviceDiscoveryMs` for GPU enumeration, `serverReadyMs` from launch through the first healthy response, and `placementVerificationMs` when Fern verifies GPU placement. Server readiness includes weight loading inside llama.cpp. A reply that reuses the resident engine omits these startup measurements.
- `prefillMs`, `decodeMs`, `evaluatedPromptTokens`, and `cachedPromptTokens` come from the engine's final response when available. `generationSeconds` retains its existing request-to-terminal meaning. The model-load fields only accompany a new load, and the engine fields describe one model call. [Pinned llama.cpp timing fields](https://github.com/ggml-org/llama.cpp/blob/b12498/tools/server/server-common.cpp#L139-L151)

The `warm-stop-and-follow-up` entry runs after the first Instant text reply, while the same model is loaded. It presses Esc from the focused reply after answer text appears. It checks that the partial reply and the drafted follow-up survive, then sends the follow-up in the same chat. The follow-up must recall the review code from the interrupted prompt and reuse the loaded GPU model.

- `stopToBackendEventMs` measures Esc through receipt of the stopped SSE event. An unavailable event is `null`.
- `stopToSendReadyFrameMs` measures when the enabled Send control returns with the draft intact. `stopToSettledFrameMs` measures the frame with the settled partial reply.
- `followUp` records its first answer and engine counters from its own Send. These checkpoints measure backend stop reporting and prompt usability. GPU kernel completion and memory eviction need separate measurements.

The `unload-and-reload` entry uses **Unload model** in Chat settings after warm Stop. `unloadRequestMs` measures the local HTTP request through the complete response, after Fern confirms the model engine has exited. The test verifies empty residency, an intact draft, and a valid answer after Send creates a new model instance with the same engine settings. `reload` records its runtime and renderer timings. Repeat the smoke test in fresh profiles with the same cached model and pinned package to compare cold load, warm Stop, and explicit eviction. Record process memory or GPU counters separately when comparing memory pressure.
