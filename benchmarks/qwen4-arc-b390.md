# Qwen4-35B-A3B on Intel Arc B390

Fern’s benchmark defaults to OpenVINO’s official Day 0 INT4 export. The completed Arc B390 measurements on this page are the Vulkan baseline. Full-model Arc measurements for OpenVINO are pending. [OpenVINO’s Day 0 announcement](https://medium.com/openvino-toolkit/run-qwen4-on-intel-hardware-from-day-0-with-openvino-3dc637acc018)

## Run the OpenVINO benchmark

Use a Windows Fern package built from `main` with **Qwen4-35B-A3B · OpenVINO INT4** in Models → Text. The published v0.1.54 installer predates this preview. The script opens a fresh profile and verifies the **40.44 GB** model manifest from the pinned export. It sets up the pinned OpenVINO runtime and checks one cold text reply, three warm replies, and two image answers with the pipeline targeting GPU. OpenVINO’s notebook specifies CPU placement for n-gram embeddings even when the GPU is selected. [Official pinned OpenVINO export](https://huggingface.co/OpenVINO/Qwen4-35B-A3B-int4-ov/tree/78cfc0cd7567ba7bb1d5b8823bb7de06d1ecde15) · [OpenVINO notebook](https://github.com/openvinotoolkit/openvino_notebooks/tree/latest/notebooks/qwen4)

From a Fern checkout with its Node dependencies installed, run this on the Windows Arc B390 machine.

```powershell
$env:FERN_QWEN4_BACKEND = 'openvino'
$env:FERN_E2E_EXECUTABLE = 'C:\path\to\Fern.exe'
$env:FERN_QWEN4_ASSETS = 'C:\path\to\qwen4-openvino-int4'
node benchmarks/qwen4-arc-b390.mjs
```

The report at `artifacts/qwen4-openvino-arc-b390.json` includes the Windows GPU and driver, the GPU target named by the worker, the OpenVINO runtime build, and the completed samples even if a run stops early. Set `FERN_BENCH_INSTALLER` to include the installer SHA-256. Keep other GPU workloads idle for the comparison.

`decodeTokensPerSecond` records throughput measured by the inference engine after prompt processing when available. `tokensPerSecond` divides output tokens by the full generation interval, including the wait for first output, and remains comparable with the earlier reports.

For a cold OpenVINO reply, `runtimeSetupMs` measures preparing the pinned runtime and importing GenAI, `deviceDiscoveryMs` measures finding and selecting the requested OpenVINO device, and `modelReadyMs` measures constructing the pipeline. Pipeline construction includes model loading and compilation. Warm replies that reuse the loaded pipeline omit these startup timings.

## Vulkan baseline

Fern ran Qwen4-35B-A3B through llama.cpp Vulkan on Windows with the ggml-org Q4_K_M checkpoint and a 4,096-token context. llama.cpp reported **41 of 41 layers offloaded**. The runtime held about 20.1 GiB of model weights in the Vulkan buffer and 13.1 GiB in system RAM. The Windows download is 36.9 GB including the BF16 vision projector.

## Fern v0.1.54 public Windows installer

| Case | First output | Full reply | Result |
| --- | ---: | ---: | --- |
| Cold text | 768 ms after model startup | 26.85 s from Send | Correct answer |
| Warm text stream, median of three | 507 ms | 3.21 s | **24.8 tokens/s**, 70–79 output tokens |
| Vision, cold and warm | 1.98 s and 1.65 s after engine startup | 34.11 s and 1.78 s from Send | Both colors correct |

The tag-triggered build uploaded a new installer after the v0.1.54 draft was published. We downloaded the updated asset, matched its SHA-256 to GitHub's digest, and ran the packaged application on Arc B390. Fern verified the cached model and projector checksums before registering them, and all six cases passed on Vulkan. First output is measured by the inference runtime. [Tag build](https://github.com/xgirls-dev/fern/actions/runs/47299437355) · [Raw public installer results](qwen4-arc-b390-windows-v0.1.54-public.json)

## Initial Fern v0.1.54 release installer

| Case | First output | Full reply | Result |
| --- | ---: | ---: | --- |
| Cold text | 766 ms after model startup | 27.32 s from Send | Correct answer |
| Warm text stream, median of three | 510 ms | 3.21 s | **24.9 tokens/s**, 70–79 output tokens |
| Vision, cold and warm | 1.98 s and 1.65 s after engine startup | 33.87 s and 1.74 s from Send | Both colors correct |

The initial Windows installer from the [GitHub release build](https://github.com/xgirls-dev/fern/actions/runs/47294306393) was downloaded, matched against GitHub's SHA-256 digest, and installed on the Arc B390 test machine. Fern verified the cached model files against the pinned checksums and registered them through its managed model installer. All six cases passed with all 41 model layers offloaded to Vulkan. The benchmark measured first output in the inference runtime. [Raw initial installer results](qwen4-arc-b390-windows-v0.1.54.json)

## Packaged Fern v0.1.54 candidate

| Case | First output | Full reply | Result |
| --- | ---: | ---: | --- |
| Cold text | 748 ms after model startup | 34.29 s from Send | Correct answer |
| Warm text stream, median of three | 491 ms | 3.21 s | **24.8 tokens/s**, 70–79 output tokens |
| Vision, cold and warm | 2.02 s and 1.64 s after engine startup | 35.05 s and 1.82 s from Send | Both colors correct |

The locally built Windows desktop package verified the managed checkpoint and projector checksums, then ran all six cases through Fern’s packaged renderer and API. The warm rate is measured by Fern for the streamed response, and full reply time includes the request lifecycle. [Raw packaged-candidate results](qwen4-arc-b390-windows-candidate.json)

## Source-build baseline

| Case | First output | Full reply | Output |
| --- | ---: | ---: | --- |
| Cold text, two source-build launches | 0.74–5.03 s after the model became ready | 27.53–45.99 s from request | Correct short answer |
| Warm text stream, one source-build sample | 473 ms | 2.97 s | 70 output tokens, 24.5 tokens/s |
| Vision, first and subsequent source-build requests | 2.77 s and 1.63 s after the engine became ready | 35.33 s and 1.86 s from request | Correct colors |

Cold requests started a new engine. Operating-system disk and shader caches were available according to prior use on the host. Warm requests reused the running engine. The vision projector ran on CPU, and language inference stayed on Vulkan. The test host had an Intel Core Ultra X7 358H, an Arc B390 and 64 GB of shared system memory. These measurements apply to the tested settings and hardware.

## Reproduce the Vulkan baseline on Windows

Install Fern and download **Qwen4-35B-A3B · Q4_K_M** from Models. Use the matching app executable and the two model files from the pinned ggml-org revision to run the benchmark from a Fern checkout with its Node dependencies installed. The script opens a fresh profile, verifies and registers the managed files, and runs one cold text request, three warm stream requests, and two vision requests. The output records the app hash, runtime timing splits, token counts, and GPU placement.

```powershell
$env:FERN_QWEN4_BACKEND = 'vulkan'
$env:FERN_E2E_EXECUTABLE = 'C:\path\to\Fern.exe'
$env:FERN_QWEN4_ASSETS = 'C:\path\to\qwen4-gguf-and-projector'
node benchmarks/qwen4-arc-b390.mjs
```

The Vulkan report is written to `artifacts/qwen4-arc-b390.json`.

[Qwen4 model card](https://huggingface.co/Qwen/Qwen4-35B-A3B) · [Pinned Q4_K_M and BF16 files](https://huggingface.co/ggml-org/Qwen4-35B-A3B-GGUF/tree/139730111990ae9f6dee8c4660d15a3b7a127c95) · [llama.cpp b12974](https://github.com/ggml-org/llama.cpp/releases/tag/b12974)
