from __future__ import annotations

import base64
import io
import json
import os
import subprocess
import sys
import tarfile
import tempfile
import threading
import time
import unittest
import zipfile
from concurrent.futures import ThreadPoolExecutor
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from unittest.mock import Mock, patch

from PIL import Image

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "scripts"))
from gguf_runtime import CompletionCancellation, GGUFServer, VulkanDriverError, _StartupLog, ensure_runtime, runtime_supported
from text_runtime_errors import ChatImageReadError, OUT_OF_MEMORY, TextRuntimeMemoryError, text_runtime_error_code


class GGUFCompletionTests(unittest.TestCase):
    def test_load_reports_memory_pressure_even_if_the_marker_is_outside_the_error_excerpt(self) -> None:
        server = GGUFServer.__new__(GGUFServer)
        server.process = Mock()
        server.process.poll.return_value = 1
        with tempfile.TemporaryDirectory() as directory:
            server.log_path = Path(directory) / "runtime.log"
            for backend, device, detail in (
                ("vulkan", "GPU", "vk::Device::allocateMemory: ErrorOutOfDeviceMemory"),
                ("cpu", "CPU", "ggml_aligned_malloc: insufficient memory (attempted to allocate 69.27 MB)"),
                ("cpu", "CPU", "mmap failed: Cannot allocate memory"),
            ):
                with self.subTest(detail=detail):
                    server.backend, server.device = backend, device
                    server.log_path.write_text(detail + "\n" + "diagnostic\n" * 900)
                    with self.assertRaises(TextRuntimeMemoryError) as failure:
                        server._wait_ready()
                    self.assertEqual(text_runtime_error_code(failure.exception), OUT_OF_MEMORY)
                    self.assertNotIn(detail, str(failure.exception))
            server.log_path.write_text("The GGUF file is malformed.")
            with self.assertRaisesRegex(RuntimeError, "GGUF file is malformed") as invalid_model:
                server._wait_ready()
            self.assertIsNone(text_runtime_error_code(invalid_model.exception))
        self.assertEqual(text_runtime_error_code(MemoryError()), OUT_OF_MEMORY)
        self.assertEqual(text_runtime_error_code(RuntimeError("CL_MEM_OBJECT_ALLOCATION_FAILURE")), OUT_OF_MEMORY)
        self.assertIsNone(text_runtime_error_code(RuntimeError("CL_OUT_OF_RESOURCES")))

    def test_runtime_readiness_polls_quickly_then_backs_off(self) -> None:
        server = GGUFServer.__new__(GGUFServer)
        server.process = Mock()
        server.process.poll.return_value = None
        server.http = Mock()
        server._request = Mock(return_value="/health")
        now = 0.0
        waits = []

        def sleep(seconds: float) -> None:
            nonlocal now
            waits.append(seconds)
            now += seconds

        def health(*_args, **_kwargs):
            nonlocal now
            if not waits:
                raise OSError("The server has not opened its listening socket.")
            if len(waits) == 1:
                now = 5.0
                return io.BytesIO(b'{"status":"loading model"}')
            return io.BytesIO(b'{"status":"ok"}')

        server.http.open.side_effect = health
        with patch("gguf_runtime.time.monotonic", side_effect=lambda: now), patch("gguf_runtime.time.sleep", side_effect=sleep):
            server._wait_ready()
        self.assertEqual(waits, [0.05, 0.4])
        self.assertEqual(server.http.open.call_count, 3)

    def test_startup_log_keeps_the_latest_completed_phase_and_measures_seen_boundaries(self) -> None:
        on_phase = Mock()
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory) / "startup.log"
            startup = _StartupLog(path, on_phase)
            startup.read()
            self.assertEqual(startup.timings(), {})
            path.write_bytes(b"0.00.890.000 I srv  llama_server: initializing ...\n"
                             b"0.01.010.000 I cmn  common_fit_a: fitting params to device memory ...\n"
                             b"0.01.400.000 I llama_context: n_ctx                 = 4096\n"
                             b"0.02.000.000 I cmn  common_fit_params: fitting params to free memory took 0.99 seconds\n"
                             b"0.02.200.000 I load_tensors: loading model tensors,")
            startup.read()
            startup.read()
            on_phase.assert_called_once_with("loading-model", "Checking model memory…")
            self.assertEqual(startup.timings(), {"engineInitializationMs": 890, "memoryFitMs": 990})
            with path.open("ab") as output:
                output.write(b" this can take a while...\n"
                             b"0.03.200.000 I llama_context: constructing llama_context\n"
                             b"0.03.300.000 I llama_context: n_ctx_seq             = 8192\n"
                             b"0.03.300.001 I llama_context: n_ctx                 = 8448\n")
            startup.read()
            on_phase.assert_called_with("loading-model", "Preparing model context…")
            self.assertEqual(startup.timings(), {"engineInitializationMs": 890, "memoryFitMs": 990, "weightLoadMs": 1000})
            with path.open("ab") as output:
                output.write(b"0.03.500.000 I cmn  common_init_: warming up the model with an empty run\n"
                             b"0.04.000.000 I load_tensors: offloaded 25/25 layers to GPU\n"
                             b"0.04.100.000 I load_tensors: offloaded 26/25 layers to GPU\n"
                             b"0.04.400.000 I load_tensors: offloaded 13/13 layers to GPU\n"
                             b"0.04.500.000 I llama_context: n_ctx                 = 2048\n"
                             b"0.05.000.000 I slot   load_model: id  0 | task -1 | new slot, n_ctx = 8192\n"
                             b"0.05.700.000 I srv  server_run_i: model loaded\n")
            startup.read(notify=False)
            self.assertEqual(on_phase.call_count, 2)
            self.assertEqual(startup.model_placement, {"gpuLayers": 25, "totalLayers": 25})
            self.assertEqual(startup.runtime_context, {"allocatedTokens": 8448, "maxTokens": 8192})
            self.assertEqual(startup.timings(), {"engineInitializationMs": 890, "memoryFitMs": 990, "weightLoadMs": 1000,
                                               "contextSetupMs": 300, "postContextSetupMs": 2200})

    def test_generation_respects_configured_and_runtime_context_limits(self) -> None:
        server = GGUFServer.__new__(GGUFServer)
        server.context_size, server.device, server.backend = 2049, "GPU", "vulkan"
        server.history, server.load_options = {}, {}
        server._prompt_tokens = Mock(return_value=64)
        server._completion = Mock(side_effect=lambda *_: io.BytesIO(b"data: [DONE]\n"))
        request = {"messages": [{"role": "user", "content": "Explain."}], "temperature": 0, "topP": 1}
        for runtime_limit, expected in ((2304, 1729), (1024, 704)):
            with self.subTest(runtime_limit=runtime_limit):
                server.runtime_context = {"allocatedTokens": 2304, "maxTokens": runtime_limit}
                result = server.generate(request, Mock())
                self.assertEqual(server._completion.call_args.args[0]["max_tokens"], expected)
                self.assertEqual(result["context"]["size"], 2049)

    def test_image_context_names_match_the_encoded_model_request(self) -> None:
        server = GGUFServer.__new__(GGUFServer)
        server.model_placement = {"gpuLayers": 25, "totalLayers": 25}
        server.context_size, server.device, server.backend = 4096, "GPU", "vulkan"
        server.history, server.load_options = {}, {}
        server._prompt_tokens = Mock(return_value=16)
        server._completion = Mock(return_value=io.BytesIO(b"data: [DONE]\n"))

        with tempfile.TemporaryDirectory() as directory:
            paths = [Path(directory) / name for name in ("older.png", "recent.png", "selected.png")]
            for path, color in zip(paths, ("red", "blue", "green"), strict=True):
                Image.new("RGB", (8, 8), color).save(path)
            history = [
                {"role": "user", "content": "Previous image.", "imagePath": str(paths[0])},
                {"role": "assistant", "content": "Previous reply.", "imagePath": str(paths[2])},
                {"role": "user", "content": "Recent image.", "imagePath": str(paths[1])},
                {"role": "assistant", "content": "Recent reply."},
                {"role": "user", "content": "Use the selected image again.", "imagePath": str(paths[2])},
            ]
            document = {"name": "Poster notes.txt", "location": "Section 1", "text": "The print border is coral.",
                        "documentId": "doc-" + "a" * 64, "passageIndex": 0}
            payload = {"messages": history, "maxNewTokens": 16, "temperature": 0,
                       "topP": 1, "seed": 0, "documentPassages": [document]}
            report = server.generate(payload, Mock())
            wire = server._completion.call_args.args[0]["messages"]
            encoded = wire[-1]["content"][0]["image_url"]["url"].split(",", 1)[1]
            self.assertEqual(base64.b64decode(encoded), paths[2].read_bytes())

            paths[1].write_bytes(b"corrupted bytes")
            server._completion.return_value = io.BytesIO(b"data: [DONE]\n")
            recovered = server.generate(payload, Mock())
            recovered_wire = server._completion.call_args.args[0]["messages"]
            self.assertEqual(recovered_wire[2]["content"], "Recent image.")
            self.assertEqual(recovered["context"]["images"], 2)
            self.assertEqual(recovered["context"]["imageNames"], ["older.png", "selected.png"])
            self.assertEqual(recovered["context"]["unavailableImageNames"], ["recent.png"])
            fallback = recovered_wire[0]["content"][0]["image_url"]["url"].split(",", 1)[1]
            self.assertEqual(base64.b64decode(fallback), paths[0].read_bytes())

            paths[2].unlink()
            with self.assertRaisesRegex(ChatImageReadError, "image for this message"):
                server.generate(payload, Mock())
            self.assertEqual(server._completion.call_count, 2)
        self.assertEqual([index for index, turn in enumerate(wire) if isinstance(turn["content"], list)], [2, 4])
        self.assertEqual(report["context"]["imageNames"], ["recent.png", "selected.png"])
        self.assertEqual(report["context"]["images"], 2)
        self.assertEqual(report["modelPlacement"], {"gpuLayers": 25, "totalLayers": 25})
        self.assertIn(document["text"], wire[-1]["content"][1]["text"])
        source, = report["documentSources"]
        self.assertEqual(source["excerpt"], document["text"])
        self.assertEqual(source["name"], document["name"])
        self.assertEqual(source["location"], document["location"])
        self.assertEqual(source["reference"]["documentId"], document["documentId"])
        self.assertEqual(source["reference"]["passageIndex"], 0)
        self.assertEqual(source["reference"]["quotedCharacters"], len(document["text"]))

    def test_compaction_reuses_only_the_same_transcript_in_one_engine(self) -> None:
        transcript = "user: Use the blue workshop poster."
        edited = "user: Use the red workshop poster."
        server = GGUFServer.__new__(GGUFServer)
        server.context_size, server.compaction_summaries = 2048, {}

        def complete(body, *_args, **_options):
            chunk = {"choices": [{"delta": {"content": body["messages"][-1]["content"]}}]}
            return io.BytesIO(b"data: " + json.dumps(chunk).encode() + b"\n\ndata: [DONE]\n\n")

        server._post = Mock(return_value={"tokens": []})
        server._completion = Mock(side_effect=complete)

        def summarize(content):
            cancellation = CompletionCancellation()
            result = server._summarize(content, Mock(), cancellation)
            self.assertFalse(cancellation.streaming)
            self.assertFalse(cancellation.summary_streaming)
            return result

        self.assertEqual(summarize(transcript), transcript)
        self.assertEqual(summarize(transcript), transcript)
        server._post.assert_called_once()
        server._completion.assert_called_once()

        self.assertEqual(summarize(edited), edited)
        for index in range(8):
            summarize(f"Earlier transcript {index}")
        self.assertEqual(len(server.compaction_summaries), 8)
        self.assertEqual(summarize(transcript), transcript)
        self.assertEqual(server._completion.call_count, 11)

    def test_stream_result_retains_the_reported_finish_reason(self) -> None:
        server = GGUFServer.__new__(GGUFServer)
        server.model_placement = None
        server.context_size = 4096
        server.load_options = {}
        server.device = "CPU"
        server.backend = "cpu"
        server.history = {}
        server._prompt_tokens = Mock(return_value=16)
        server._completion = Mock()
        request = {"messages": [{"role": "user", "content": "Explain."}], "maxNewTokens": 64,
                   "temperature": 0.5, "topP": 0.9, "seed": 11}

        for reason in ("length", "stop", None):
            with self.subTest(reason=reason):
                chunks = [
                    {"choices": [{"delta": {"role": "assistant"}}]},
                    {"choices": [{"delta": {"content": "The answer"}}]},
                    {"choices": [{"delta": {}, "finish_reason": reason}]},
                    {"choices": [], "usage": {"prompt_tokens": 16, "completion_tokens": 64}},
                ]
                encoded = b"".join(b"data: " + json.dumps(chunk).encode() + b"\n\n" for chunk in chunks)
                server._completion.return_value = io.BytesIO(encoded + b"data: [DONE]\n\n")
                cancellation = CompletionCancellation()
                result = server.generate(request, Mock(), cancellation)
                self.assertTrue(cancellation.streaming)
                self.assertEqual(result["text"], "The answer")
                self.assertEqual(result["outputTokens"], 64)
                self.assertEqual(result["finishReason"], reason)


    def test_stream_reports_engine_timings_without_counting_the_role_header_as_output(self) -> None:
        server = GGUFServer.__new__(GGUFServer)
        server.model_placement = {"gpuLayers": 0, "totalLayers": 25}
        server.context_size, server.backend, server.device = 4096, "cpu", "CPU"
        server.history, server.load_options = {}, {}
        server._prompt_tokens = Mock(return_value=16)
        request = {"messages": [{"role": "user", "content": "Explain."}], "maxNewTokens": 32,
                   "temperature": 0, "topP": 1, "seed": 0}
        chunks = [
            {"choices": [{"delta": {"role": "assistant"}}],
             "prompt_progress": {"total": 1800, "cache": 700, "processed": 700}},
            {"prompt_progress": {"total": 1800, "cache": 700, "processed": 1260}},
            {"prompt_progress": {"total": 1800, "cache": 700, "processed": 1275}},
            {"prompt_progress": {"total": 1800, "cache": 700, "processed": 1100}},
            {"prompt_progress": {"total": 1800, "cache": 700, "processed": "1300"}},
            {"prompt_progress": {"total": 1800, "cache": 700, "processed": 1800}},
            {"choices": [{"delta": {"content": "A reply"}}]},
            {"prompt_progress": {"total": 1800, "cache": 700, "processed": 1300}},
            {"choices": [{"delta": {}, "finish_reason": "stop"}]},
            {"choices": [], "usage": {"prompt_tokens": 16, "completion_tokens": 3},
             "timings": {"prompt_ms": 95.5, "predicted_ms": 200, "predicted_per_second": 15.0, "prompt_n": 6, "cache_n": 10}},
        ]
        invalid_timing = {"prompt_ms": -1, "predicted_ms": float("inf"), "predicted_per_second": float("inf"), "prompt_n": 6.5, "cache_n": True}
        measured_timing = {"prefillMs": 95.5, "decodeMs": 200, "evaluatedPromptTokens": 6, "cachedPromptTokens": 10}

        for raw, count, expected in (
            (chunks[-1]["timings"], 3, {**measured_timing, "decodeTokensPerSecond": 15}),
            (chunks[-1]["timings"], 1, measured_timing),
            (invalid_timing, 3, {}),
            (None, 3, {}),
        ):
            with self.subTest(raw=raw, count=count):
                chunks[-1]["timings"] = raw
                chunks[-1]["usage"]["completion_tokens"] = count
                encoded = b"".join(b"data: " + json.dumps(chunk).encode() + b"\n\n" for chunk in chunks)
                server._completion = Mock(return_value=io.BytesIO(encoded + b"data: [DONE]\n\n"))
                emit = Mock()
                with patch("gguf_runtime.time.perf_counter", side_effect=[10, 10.25, 10.75, 11]):
                    result = server.generate(request, emit)
                self.assertTrue(server._completion.call_args.args[0]["return_progress"])
                self.assertEqual([call.args[0] for call in emit.call_args_list], [
                    {"type": "phase", "text": "Processing prompt…"},
                    {"type": "phase", "text": "Processing prompt · 50%"},
                    {"type": "token", "text": "A reply"},
                ])
                self.assertEqual(result["runtimeTiming"], {
                    "contextPreparationMs": 250, "firstOutputChunkMs": 500, **expected,
                })
                self.assertEqual(result["generationSeconds"], 0.75)
                self.assertEqual(result["outputTokens"], count)
                self.assertEqual(result["tokensPerSecond"], count / 0.75)

    def test_interrupted_startup_kills_the_server_without_waiting_for_graceful_shutdown(self) -> None:
        process = Mock()
        process.poll.return_value = None
        with (
            patch("gguf_runtime.subprocess.Popen", return_value=process),
            patch.object(GGUFServer, "_wait_ready", side_effect=SystemExit(0)),
            self.assertRaises(SystemExit),
        ):
            GGUFServer(Path("llama-server"), Path("model.gguf"), None, "CPU", "cpu")
        process.kill.assert_called_once_with()
        process.terminate.assert_not_called()
        process.wait.assert_called_once()

    def test_only_mac_cpu_chat_skips_metal_device_initialization(self) -> None:
        process = Mock()
        process.poll.return_value = 0
        for platform, device_count in (("darwin", "0"), ("linux", "2")):
            with (
                self.subTest(platform=platform),
                patch("gguf_runtime.sys.platform", platform),
                patch.dict(os.environ, {"GGML_METAL_DEVICES": "2"}),
                patch.object(GGUFServer, "_wait_ready"),
                patch("gguf_runtime.subprocess.Popen", return_value=process) as launch,
            ):
                server = GGUFServer(Path("llama-server"), Path("model.gguf"), None, "CPU", "cpu")
                try:
                    self.assertEqual(launch.call_args.kwargs["env"]["GGML_METAL_DEVICES"], device_count)
                    self.assertEqual(os.environ["GGML_METAL_DEVICES"], "2")
                    command = launch.call_args.args[0]
                    self.assertEqual(command[command.index("--device") + 1], "none")
                finally:
                    server.close()

    def test_metal_startup_loads_and_verifies_placement_without_a_separate_probe(self) -> None:
        process = Mock()
        process.poll.return_value = 0
        on_phase = Mock()

        def launch(command, **options):
            on_phase.assert_called_once_with("selecting-device", "Preparing Apple GPU…")
            self.assertEqual(command[command.index("--device") + 1], "MTL0")
            self.assertEqual(options["env"]["GGML_METAL_DEVICES"], "1")
            self.assertIn("--mmproj-offload", command)
            self.assertIn("--log-timestamps", command)
            options["stdout"].write(b"offloaded 38/38 layers to GPU\nmtmd_backends: using MTL0 backend\n")
            return process

        with (
            patch("gguf_runtime.sys.platform", "darwin"),
            patch.dict(os.environ, {"GGML_METAL_DEVICES": "1"}),
            patch("gguf_runtime.subprocess.run") as probe,
            patch.object(GGUFServer, "_wait_ready"),
            patch("gguf_runtime.subprocess.Popen", side_effect=launch),
            patch("gguf_runtime.time.perf_counter", side_effect=[2, 2.5, 3, 3.125]),
        ):
            server = GGUFServer(
                Path("llama-server"), Path("model.gguf"), Path("projector.gguf"), "GPU", "metal",
                gpu_projector=True, on_phase=on_phase,
            )
        self.addCleanup(server.close)
        probe.assert_not_called()
        self.assertEqual(server.startup_timing, {"serverReadyMs": 500, "placementVerificationMs": 125})

    def test_metal_load_verifies_default_and_explicit_placement(self) -> None:
        for requested in (None, 12, "auto", 13, 999):
            with self.subTest(requested=requested):
                process = Mock()
                process.poll.return_value = 0

                def launch(command, **options):
                    layers = requested if requested is not None else "auto"
                    self.assertEqual(command[command.index("--n-gpu-layers") + 1], str(layers))
                    self.assertEqual(command[command.index("--fit") + 1], "on" if layers == "auto" else "off")
                    options["stdout"].write(b"offloaded 12/38 layers to GPU\n")
                    return process

                with (
                    patch("gguf_runtime.subprocess.Popen", side_effect=launch),
                    patch.object(GGUFServer, "_wait_ready"),
                ):
                    if requested in (13, 999):
                        with self.assertRaisesRegex(RuntimeError, "requested model layers"):
                            GGUFServer(Path("llama-server"), Path("model.gguf"), None, "GPU", "metal",
                                       load_options={"gpuLayers": requested})
                    else:
                        server = GGUFServer(Path("llama-server"), Path("model.gguf"), None, "GPU", "metal",
                                            load_options={} if requested is None else {"gpuLayers": requested})
                        try:
                            self.assertEqual(server.model_placement, {"gpuLayers": 12, "totalLayers": 38})
                        finally:
                            server.close()

    def test_gguf_can_keep_the_kv_cache_on_cpu_with_gpu_weights(self) -> None:
        for options in ({"gpuLayers": 12}, {"gpuLayers": 12, "offloadKvCache": False}):
            with self.subTest(options=options):
                process = Mock()
                process.poll.return_value = 0

                def launch(command, **kwargs):
                    self.assertEqual(command[command.index("--n-gpu-layers") + 1], "12")
                    self.assertEqual("--no-kv-offload" in command, options.get("offloadKvCache") is False)
                    kwargs["stdout"].write(b"offloaded 12/38 layers to GPU\n")
                    return process

                with (patch("gguf_runtime.subprocess.Popen", side_effect=launch), patch.object(GGUFServer, "_wait_ready")):
                    server = GGUFServer(Path("llama-server"), Path("model.gguf"), None, "GPU", "metal", load_options=options)
                    server.close()

    def test_worker_reports_setup_and_model_ready_only_when_loading(self) -> None:
        from text_generation_worker import run_gguf
        requests = [
            {"op": "generate", "contextSize": 4096, "messages": [{"role": "user", "content": "Hello."}]}
            for _ in range(2)
        ]
        requests.append({"op": "shutdown"})
        stream = io.StringIO("".join(json.dumps(request) + "\n" for request in requests))
        phases = []
        engine = Mock(backend="vulkan", model_placement={"gpuLayers": 24, "totalLayers": 24},
                      context_size=4096, gpu_projector=False, load_options={}, startup_timing={"serverReadyMs": 500},
                      runtime_context={"allocatedTokens": 4096, "maxTokens": 4096})
        engine.process.poll.return_value = None
        engine.process.pid = 42
        engine.generate.side_effect = lambda *_args: {"type": "result", "runtimeTiming": {"prefillMs": 10}}

        def start_engine(*_args, on_phase, **_options):
            on_phase("loading-model", "Loading model…")
            return engine

        with (
            patch.dict(os.environ, {"FERN_GGUF_RUNTIME_ROOT": "scratch"}),
            patch("text_generation_worker.sys.platform", "win32"),
            patch("text_generation_worker.sys.stdin", stream),
            patch("text_generation_worker.resolve_text_device") as python_probe,
            patch("text_generation_worker.emit", side_effect=phases.append),
            patch("text_generation_worker.time.perf_counter", side_effect=[10, 10.125, 10.25, 10.875]),
            patch("gguf_runtime.ensure_runtime", return_value=Path("llama-server")) as setup,
            patch("gguf_runtime.GGUFServer", side_effect=start_engine),
        ):
            self.assertEqual(run_gguf(Path("model.gguf"), "AUTO", None), 0)
        python_probe.assert_not_called()
        setup.assert_called_once()
        self.assertEqual(setup.call_args.args[1], "vulkan")
        self.assertFalse(setup.call_args.kwargs["allow_download"])
        self.assertEqual([event["text"] for event in phases if event["type"] == "phase" and "text" in event],
                         ["Loading model…", "Preparing conversation…", "Preparing conversation…"])
        self.assertEqual([event["model"] for event in phases if event["type"] == "residency"],
                         [{"backend": engine.backend, "device": "GPU", "enginePid": 42,
                           "gguf": {"contextSize": 4096, "loadOptions": {}},
                           "modelPlacement": {"gpuLayers": 24, "totalLayers": 24},
                           "runtimeContext": {"allocatedTokens": 4096, "maxTokens": 4096}}])
        self.assertEqual([event["runtimeTiming"] for event in phases if event["type"] == "result"], [
            {"prefillMs": 10, "runtimeSetupMs": 125, "modelReadyMs": 625, "serverReadyMs": 500},
            {"prefillMs": 10},
        ])

    def test_worker_reuses_equivalent_settings_after_a_draft_is_rejected(self) -> None:
        from text_generation_worker import _effective_gguf_load_options, run_gguf

        self.assertEqual(_effective_gguf_load_options({"promptBatch": 128}),
                         _effective_gguf_load_options({"promptBatch": 128, "microBatch": 128}))
        draft = {"draftModelPath": "draft.gguf", "draftMax": 8}
        defaults = {"flashAttention": "auto", "promptBatch": 2048, "microBatch": 512,
                    "keyCacheType": "f16", "valueCacheType": "f16", "offloadKvCache": True}
        gpu = {"gpuLayers": 12}
        # The first server starts without the requested speculative draft.
        profiles = ({**gpu, **draft}, {**gpu, **defaults, **draft}, gpu, {"gpuLayers": 8})
        pending = [
            {"op": "generate", "contextSize": 4096, "loadOptions": profile,
             "messages": [{"role": "user", "content": "Hello."}]}
            for profile in profiles
        ] + [{"op": "shutdown"}]
        servers = [
            Mock(backend="vulkan", context_size=4096, load_options=options, startup_timing={})
            for options in (gpu, {"gpuLayers": 8})
        ]
        for server in servers:
            server.process.poll.return_value = None
            server.generate.side_effect = lambda *_: {"type": "result", "runtimeTiming": {}}
        stream = io.StringIO("".join(json.dumps(request) + "\n" for request in pending))
        with (
            patch.dict(os.environ, {"FERN_GGUF_RUNTIME_ROOT": "scratch"}),
            patch("text_generation_worker.sys.platform", "linux"),
            patch("text_generation_worker.sys.stdin", stream),
            patch("text_generation_worker._prefers_vulkan_for_non_intel_gpu", return_value=False),
            patch("text_generation_worker.emit") as emit,
            patch("gguf_runtime.ensure_runtime", return_value=Path("llama-server")),
            patch("gguf_runtime.GGUFServer", side_effect=servers) as start,
        ):
            self.assertEqual(run_gguf(Path("model.gguf"), "AUTO", None), 0)
        self.assertEqual([call.kwargs["load_options"] for call in start.call_args_list], [profiles[0], profiles[-1]])
        self.assertEqual([server.generate.call_count for server in servers], [3, 1])
        self.assertEqual(sum(call.args[0]["type"] == "result" for call in emit.call_args_list), 4)

    def test_worker_loads_a_missing_projector_and_reuses_it_for_follow_up(self) -> None:
        from text_generation_worker import run_gguf
        older_photo = {"role": "user", "content": "Earlier image", "imagePath": "older.png"}
        text_followups = [{"role": "assistant" if index % 2 == 0 else "user", "content": f"Message {index}"}
                          for index in range(8)]
        requests = [
            {"op": "generate", "contextSize": 4096, "messages": [older_photo, *text_followups], "requireGpuVision": True},
            {"op": "generate", "contextSize": 4096, "messages": [{"role": "user", "imagePath": "fixture.png"}]},
            {"op": "generate", "contextSize": 4096, "messages": [{"role": "user", "content": "Another question."}]},
            {"op": "shutdown"},
        ]
        for platform, device, backends in (
            ("darwin", "CPU", ["cpu", "cpu"]),
            ("darwin", "AUTO", ["metal", "metal"]),
            ("linux", "CPU", ["cpu", "cpu"]),
            ("win32", "CPU", ["cpu", "cpu"]),
            ("win32", "AUTO", ["vulkan", "vulkan"]),
        ):
            with self.subTest(platform=platform, device=device):
                stream = io.StringIO("".join(json.dumps(request) + "\n" for request in requests))
                engines = [
                    Mock(backend=backend, context_size=4096, gpu_projector=bool(index and backend == "metal"),
                         load_options={}, startup_timing={})
                    for index, backend in enumerate(backends)
                ]
                for pid, engine in enumerate(engines, start=42):
                    engine.process.poll.return_value = None
                    engine.process.pid = pid
                    engine.generate.side_effect = lambda *_args: {"type": "result", "runtimeTiming": {}}
                with (
                    patch.dict(os.environ, {"FERN_GGUF_RUNTIME_ROOT": "scratch"}),
                    patch("text_generation_worker.sys.platform", platform),
                    patch("text_generation_worker.sys.stdin", stream),
                    patch("text_generation_worker.emit") as emit,
                    patch("gguf_runtime.ensure_runtime", return_value=Path("llama-server")),
                    patch("gguf_runtime.GGUFServer", side_effect=engines) as load,
                ):
                    projector = Path("projector.gguf")
                    self.assertEqual(run_gguf(Path("model.gguf"), device, projector), 0)
                self.assertEqual([(call.args[2], call.args[4]) for call in load.call_args_list],
                                 list(zip([None, projector], backends)))
                self.assertEqual([engine.generate.call_count for engine in engines], [1, 2])
                self.assertEqual(engines[0].generate.call_args.args[0]["messages"], requests[0]["messages"])
                residents = [
                    call.args[0]["model"] for call in emit.call_args_list if call.args[0]["type"] == "residency"
                ]
                self.assertEqual([record and record["enginePid"] for record in residents], [42, None, 43])
                self.assertNotIn("projectorDevice", residents[0])
                self.assertEqual(residents[2]["projectorDevice"], "GPU" if backends[1] == "metal" else "CPU")

    def test_windows_arc_probe_requires_the_tested_pci_adapter(self) -> None:
        import subprocess
        from gguf_runtime import windows_arc_b390

        adapter = rb"Instance ID: PCI\VEN_8086&DEV_B080&SUBSYS_22128086\3&11583659&0&10"
        with patch("gguf_runtime.sys.platform", "win32"), patch("gguf_runtime.subprocess.run") as run:
            run.return_value.stdout = adapter
            self.assertTrue(windows_arc_b390())
            run.return_value.stdout = adapter + b"\n" + rb"Instance ID: PCI\VEN_10DE&DEV_1234\1&0"
            self.assertFalse(windows_arc_b390())
            run.return_value.stdout = adapter.replace(b"B080", b"46A6")
            self.assertFalse(windows_arc_b390())
            run.side_effect = subprocess.TimeoutExpired("pnputil", 1)
            self.assertFalse(windows_arc_b390())

    def test_worker_selects_a_gguf_backend_for_models_on_arc_b390(self) -> None:
        from gguf_runtime import VulkanDriverError
        from text_generation_worker import run_gguf

        cases = (
            ("win32", "AUTO", "gemma4", True, False, False, ["vulkan"]),
            ("win32", "GPU", "gemma4", True, True, True, ["vulkan", "openvino"]),
            ("win32", "GPU", "gemma4", False, False, False, ["vulkan"]),
            ("win32", "GPU", "gemma4", False, False, True, ["openvino"]),
            ("win32", "GPU", "qwen2", True, False, True, ["vulkan"]),
            ("win32", "GPU", "qwen2", False, False, False, ["vulkan"]),
            ("win32", "GPU", "qwen3", True, False, False, ["vulkan"]),
            ("win32", "GPU", "qwen4exp", True, False, True, ["vulkan"]),
            ("win32", "CPU", "qwen4exp", True, False, False, ["cpu"]),
            ("win32", "GPU", "gpt-oss", True, False, True, ["vulkan"]),
            ("win32", "GPU", "gpt-oss", False, False, False, ["vulkan"]),
            ("win32", "CPU", "gemma4", True, False, False, ["cpu"]),
            ("linux", "GPU", "gemma4", True, False, False, ["vulkan"]),
        )
        for platform, device, architecture, adapter, driver_failure, has_openvino, expected in cases:
            with self.subTest(platform=platform, device=device, architecture=architecture,
                              driver_failure=driver_failure, has_openvino=has_openvino):
                request = {"op": "generate", "ggufArchitecture": architecture,
                           "messages": [{"role": "user", "content": "Hello."}]}
                stream = io.StringIO("".join(json.dumps(item) + "\n" for item in (request, request, {"op": "shutdown"})))
                engine = Mock(backend=expected[-1], context_size=8192, load_options={}, startup_timing={})
                engine.process.poll.return_value = None
                engine.generate.side_effect = lambda *_args: {"type": "result", "runtimeTiming": {}}

                def installed_lookup(_root, backend, **_kwargs):
                    if backend == "openvino" and has_openvino:
                        return Path("llama-server-ov")
                    if backend == "vulkan" and (not has_openvino or driver_failure):
                        return Path("llama-server-vk")
                    return None

                with (
                    patch.dict(os.environ, {"FERN_GGUF_RUNTIME_ROOT": "scratch"}),
                    patch("text_generation_worker.sys.platform", platform),
                    patch("text_generation_worker.sys.stdin", stream),
                    patch("text_generation_worker._prefers_vulkan_for_non_intel_gpu", return_value=False),
                    patch("text_generation_worker.emit") as emit,
                    patch("gguf_runtime.windows_arc_b390", return_value=adapter),
                    patch("gguf_runtime.find_installed_runtime", side_effect=installed_lookup),
                    patch("gguf_runtime.ensure_runtime", return_value=Path("llama-server")) as setup,
                    patch("gguf_runtime.GGUFServer",
                          side_effect=[VulkanDriverError("Driver unavailable"), engine] if driver_failure else [engine]),
                ):
                    engine.process.pid = 42
                    self.assertEqual(run_gguf(Path("model.gguf"), device, None), 0)
                self.assertEqual([call.args[1] for call in setup.call_args_list], expected)
                self.assertEqual([call.kwargs["architecture"] for call in setup.call_args_list], [architecture] * len(expected))
                self.assertTrue(all(call.kwargs["allow_download"] is False for call in setup.call_args_list))
                self.assertEqual(engine.generate.call_count, 2)
                self.assertEqual(sum(call.args[0]["type"] == "result" for call in emit.call_args_list), 2)

    def test_worker_avoids_openvino_when_arc_b390_vulkan_cannot_load_qwen_or_gpt_oss(self) -> None:
        from gguf_runtime import VulkanDriverError
        from text_generation_worker import run_gguf

        cases = (
            ("qwen2", 12, ["vulkan"]),
            ("qwen2", "auto", ["vulkan", "cpu"]),
            ("gpt-oss", 12, ["vulkan"]),
            ("gpt-oss", "auto", ["vulkan", "cpu"]),
        )
        for architecture, layers, expected in cases:
            options = {"gpuLayers": layers}
            with self.subTest(architecture=architecture, load_options=options):
                request = {"op": "load", "ggufArchitecture": architecture, "loadOptions": options}
                stream = io.StringIO(json.dumps(request) + '\n{"op":"shutdown"}\n')
                engine = Mock(backend="cpu", context_size=8192, load_options=options, startup_timing={}, model_placement=None)
                engine.process.pid = 42
                with (patch.dict(os.environ, {"FERN_GGUF_RUNTIME_ROOT": "scratch"}),
                      patch("text_generation_worker.sys.platform", "win32"),
                      patch("text_generation_worker.sys.stdin", stream),
                      patch("text_generation_worker.emit") as emit,
                      patch("gguf_runtime.windows_arc_b390", return_value=True),
                      patch("gguf_runtime.ensure_runtime", return_value=Path("llama-server")) as setup,
                      patch("gguf_runtime.GGUFServer", side_effect=[VulkanDriverError("Driver unavailable"), engine])):
                    self.assertEqual(run_gguf(Path("model.gguf"), "AUTO", None), 0)
                self.assertEqual([call.args[1] for call in setup.call_args_list], expected)
                event_types = [call.args[0]["type"] for call in emit.call_args_list]
                self.assertIn("result" if expected[-1] == "cpu" else "error", event_types)

    def test_automatic_gpu_allocation_failure_reuses_cpu_without_changing_context(self) -> None:
        from text_generation_worker import run_gguf

        for device, options, should_fallback in (
            ("AUTO", {}, True), ("AUTO", {"gpuLayers": "auto"}, True),
            ("AUTO", {"gpuLayers": 12}, False), ("GPU", {}, False),
        ):
            with self.subTest(device=device, options=options):
                requests = [{"op": "load", "ggufArchitecture": "qwen2", "contextSize": 6144, "loadOptions": options}]
                if should_fallback:
                    requests.append({"op": "generate", "ggufArchitecture": "qwen2", "contextSize": 6144,
                                     "loadOptions": {"gpuLayers": "auto"},
                                     "messages": [{"role": "user", "content": "Hello."}]})
                requests.append({"op": "shutdown"})
                stream = io.StringIO("".join(json.dumps(request) + "\n" for request in requests))
                engine = Mock(backend="cpu", context_size=6144, load_options=options, startup_timing={}, model_placement=None)
                engine.process.pid = 42
                engine.process.poll.return_value = None
                engine.generate.return_value = {"type": "result", "runtimeTiming": {}}
                with (patch.dict(os.environ, {"FERN_GGUF_RUNTIME_ROOT": "scratch"}),
                      patch("text_generation_worker.sys.platform", "win32"),
                      patch("text_generation_worker.sys.stdin", stream),
                      patch("text_generation_worker.emit") as emit,
                      patch("gguf_runtime.windows_arc_b390", return_value=True),
                      patch("gguf_runtime.ensure_runtime", return_value=Path("llama-server")) as setup,
                      patch("gguf_runtime.GGUFServer", side_effect=[TextRuntimeMemoryError("Out of GPU memory"), engine])):
                    self.assertEqual(run_gguf(Path("model.gguf"), device, None), 0)
                events = [call.args[0] for call in emit.call_args_list]
                if should_fallback:
                    self.assertEqual([call.args[1] for call in setup.call_args_list], ["vulkan", "cpu"])
                    self.assertEqual(engine.generate.call_count, 1)
                    self.assertIn("GPU memory could not be allocated. Loading on CPU…", [event.get("text") for event in events])
                    self.assertIn({"contextSize": 6144, "loadOptions": options},
                                  [event["model"]["gguf"] for event in events if event["type"] == "residency"])
                else:
                    self.assertEqual([call.args[1] for call in setup.call_args_list], ["vulkan"])
                    self.assertEqual([event.get("code") for event in events if event["type"] == "error"], [OUT_OF_MEMORY])

    def test_request_compute_policy_can_change_without_reusing_cpu_for_explicit_gpu(self) -> None:
        from text_generation_worker import run_gguf

        requests = [
            {"op": "generate", "device": device, "messages": [{"role": "user", "content": "Hello."}]}
            for device in ("AUTO", "CPU", "GPU")
        ] + [{"op": "shutdown"}]
        stream = io.StringIO("".join(json.dumps(request) + "\n" for request in requests))
        cpu = Mock(backend="cpu", context_size=8192, load_options={}, startup_timing={})
        cpu.process.poll.return_value = None
        cpu.generate.side_effect = lambda *_: {"type": "result", "runtimeTiming": {}}
        with (
            patch.dict(os.environ, {"FERN_GGUF_RUNTIME_ROOT": "scratch"}),
            patch("text_generation_worker.sys.platform", "win32"),
            patch("text_generation_worker.sys.stdin", stream),
            patch("text_generation_worker._prefers_vulkan_for_non_intel_gpu", return_value=False),
            patch("text_generation_worker.emit") as emit,
            patch("gguf_runtime.ensure_runtime", return_value=Path("llama-server")) as setup,
            patch("gguf_runtime.GGUFServer", side_effect=[
                TextRuntimeMemoryError("Out of GPU memory"), cpu, TextRuntimeMemoryError("Out of GPU memory"),
            ]),
        ):
            self.assertEqual(run_gguf(Path("model.gguf"), "AUTO", None), 0)
        self.assertEqual([call.args[1] for call in setup.call_args_list], ["vulkan", "cpu", "vulkan"])
        self.assertEqual(cpu.generate.call_count, 2)
        errors = [call.args[0]["code"] for call in emit.call_args_list if call.args[0]["type"] == "error"]
        self.assertEqual(errors, [OUT_OF_MEMORY])

    def test_worker_falls_back_for_openvino_gpu_shape_errors_only_before_streaming(self) -> None:
        from gguf_runtime import GGUFComputeError
        from text_generation_worker import run_gguf

        first = {"op": "generate", "contextSize": 4096, "messages": [{"role": "user", "content": "A long prompt."}]}
        follow_up = {**first, "messages": [{"role": "user", "content": "Another question."}]}
        cases = (
            ("GPU", False, "Argument shapes are inconsistent.", ["openvino", "vulkan"], 2),
            ("GPU", True, "Argument shapes are inconsistent.", ["openvino"], 0),
            ("GPU", False, "An unrelated compute error.", ["openvino"], 0),
            ("CPU", False, "Argument shapes are inconsistent.", ["cpu"], 0),
        )

        for device, streaming, detail, expected, recovered in cases:
            with self.subTest(device=device, streaming=streaming, detail=detail):
                requests = [first, *([follow_up] if recovered else []), {"op": "shutdown"}]
                stream = io.StringIO("".join(json.dumps(request) + "\n" for request in requests))
                engines = [
                    Mock(backend=backend, context_size=4096, load_options={}, startup_timing={})
                    for backend in (expected[0], "vulkan")
                ]
                initial, vulkan = engines
                for pid, engine in enumerate(engines, 51):
                    engine.process.poll.return_value = None
                    engine.process.pid = pid
                    engine.log_path.stat.return_value.st_size = 22

                def reject(_request, _emit, cancellation):
                    cancellation.streaming = streaming
                    raise GGUFComputeError("Compute error.")

                initial.generate.side_effect = reject
                initial.runtime_log_tail.return_value = detail
                vulkan.generate.side_effect = lambda *_args: {"type": "result", "runtimeTiming": {}}
                with (
                    patch.dict(os.environ, {"FERN_GGUF_RUNTIME_ROOT": "scratch"}),
                    patch("text_generation_worker.sys.platform", "win32"),
                    patch("text_generation_worker.sys.stdin", stream),
                    patch("text_generation_worker._prefers_vulkan_for_non_intel_gpu", return_value=False),
                    patch("text_generation_worker.emit") as emit,
                    patch("gguf_runtime.find_installed_runtime",
                          side_effect=lambda _root, backend, **_kw: Path("llama-ov") if backend == "openvino" else None),
                    patch("gguf_runtime.ensure_runtime", return_value=Path("llama-server")) as setup,
                    patch("gguf_runtime.GGUFServer", side_effect=engines),
                ):
                    self.assertEqual(run_gguf(Path("model.gguf"), device, None), 0)
                self.assertEqual([call.args[1] for call in setup.call_args_list], expected)
                self.assertEqual(vulkan.generate.call_count, recovered)
                event_types = [call.args[0]["type"] for call in emit.call_args_list]
                self.assertEqual(event_types.count("result"), recovered)
                self.assertEqual(event_types.count("error"), int(not recovered))
                if recovered:
                    initial.close.assert_called_once_with(force=True)
                    self.assertEqual([call.args[0] for call in vulkan.generate.call_args_list], [first, follow_up])
                    initial.runtime_log_tail.assert_called_once_with(after=22)

    def test_worker_reuses_engine_for_reply_settings_and_reloads_for_load_settings(self) -> None:
        from text_generation_worker import run_gguf
        base = {"op": "generate", "contextSize": 8192, "messages": [{"role": "user", "content": "Hello."}]}
        requests = [
            base,
            {**base, "systemPrompt": "Keep the answer short.", "temperature": 0.35, "maxNewTokens": 80},
            {**base, "loadOptions": {"flashAttention": "on"}},
            {**base, "contextSize": 4096, "loadOptions": {"flashAttention": "on"}},
            {"op": "shutdown"},
        ]
        stream = io.StringIO("".join(json.dumps(request) + "\n" for request in requests))
        engines = []

        def load(_executable, _model, _projector, _device, backend, context_size, **options):
            engine = Mock(backend=backend, context_size=context_size, startup_timing={}, **options)
            engine.process.poll.return_value = None
            engine.process.pid = len(engines) + 42
            engine.generate.side_effect = lambda *_args: {"type": "result", "runtimeTiming": {}}
            engines.append(engine)
            return engine

        with (
            patch.dict(os.environ, {"FERN_GGUF_RUNTIME_ROOT": "scratch"}),
            patch("text_generation_worker.sys.stdin", stream),
            patch("text_generation_worker.emit") as emit,
            patch("gguf_runtime.ensure_runtime", return_value=Path("llama-server")),
            patch("gguf_runtime.GGUFServer", side_effect=load),
        ):
            self.assertEqual(run_gguf(Path("model.gguf"), "CPU", None), 0)
        self.assertEqual([engine.generate.call_count for engine in engines], [2, 1, 1])
        self.assertEqual(engines[0].generate.call_args.args[0], requests[1])
        self.assertEqual(
            [call.args[0]["model"]["gguf"] for call in emit.call_args_list
             if call.args[0]["type"] == "residency" and call.args[0]["model"]],
            [
                {"contextSize": 8192, "loadOptions": {}},
                {"contextSize": 8192, "loadOptions": {"flashAttention": "on"}},
                {"contextSize": 4096, "loadOptions": {"flashAttention": "on"}},
            ],
        )

    def test_cancel_disconnects_a_completion_waiting_for_more_tokens(self) -> None:
        streaming = threading.Event()
        release = threading.Event()

        class DelayedCompletion(BaseHTTPRequestHandler):
            def do_POST(self):
                self.rfile.read(int(self.headers["Content-Length"]))
                self.send_response(200)
                self.send_header("Content-Type", "text/event-stream")
                self.end_headers()
                release.wait(5)

        with ThreadingHTTPServer(("127.0.0.1", 0), DelayedCompletion) as upstream:
            serving = threading.Thread(target=upstream.serve_forever, daemon=True)
            serving.start()
            server = GGUFServer.__new__(GGUFServer)
            server.base = f"http://127.0.0.1:{upstream.server_port}"
            server.key = "test"
            cancellation = CompletionCancellation()

            def stream():
                with server._completion({}, Mock(), cancellation) as response:
                    streaming.set()
                    return response.read()

            try:
                with ThreadPoolExecutor(1) as pool:
                    result = pool.submit(stream)
                    try:
                        self.assertTrue(streaming.wait(3))
                        cancellation.cancel()
                        with self.assertRaises(InterruptedError):
                            result.result(timeout=2)
                    finally:
                        release.set()
            finally:
                upstream.shutdown()
                serving.join()

    def test_stop_disconnects_prompt_preparation_before_starting_a_completion(self) -> None:
        for route in ("/apply-template", "/tokenize"):
            with self.subTest(route=route):
                blocked = threading.Event()
                release = threading.Event()
                routes = []

                class DelayedPreparation(BaseHTTPRequestHandler):
                    def do_POST(self):
                        self.rfile.read(int(self.headers["Content-Length"]))
                        routes.append(self.path)
                        payload = b'{"prompt":"formatted prompt","tokens":[1,2]}'
                        self.send_response(200)
                        self.send_header("Content-Length", str(len(payload)))
                        self.end_headers()
                        if self.path == route:
                            blocked.set()
                            release.wait(5)
                        try:
                            self.wfile.write(payload)
                        except OSError:
                            pass

                with ThreadingHTTPServer(("127.0.0.1", 0), DelayedPreparation) as upstream:
                    serving = threading.Thread(target=upstream.serve_forever, daemon=True)
                    serving.start()
                    engine = GGUFServer.__new__(GGUFServer)
                    engine.base, engine.key = f"http://127.0.0.1:{upstream.server_port}", "test"
                    engine.context_size, engine.history = 2048, {}
                    cancellation = CompletionCancellation()
                    emit = Mock()
                    request = {"messages": [{"role": "user", "content": "Hello."}], "maxNewTokens": 64}
                    try:
                        with ThreadPoolExecutor(1) as pool:
                            result = pool.submit(engine.generate, request, emit, cancellation)
                            try:
                                self.assertTrue(blocked.wait(3))
                                cancellation.cancel()
                                with self.assertRaises(InterruptedError):
                                    result.result(timeout=0.7)
                            finally:
                                release.set()
                    finally:
                        upstream.shutdown()
                        serving.join()

                self.assertEqual(routes, ["/apply-template"] if route == "/apply-template" else ["/apply-template", "/tokenize"])
                self.assertFalse(cancellation.completion_in_flight)
                emit.assert_not_called()

    def test_cancel_disconnects_a_private_summary_without_caching_partial_text(self) -> None:
        chunk = b'data: {"choices":[{"delta":{"content":"Partial private summary"}}]}\n\n'
        release = threading.Event()

        class DelayedSummary(BaseHTTPRequestHandler):
            def do_POST(self):
                self.rfile.read(int(self.headers["Content-Length"]))
                self.send_response(200)
                self.send_header("Content-Type", "text/event-stream")
                self.end_headers()
                self.wfile.write(chunk)
                self.wfile.flush()
                release.wait(5)

        with ThreadingHTTPServer(("127.0.0.1", 0), DelayedSummary) as upstream:
            serving = threading.Thread(target=upstream.serve_forever, daemon=True)
            serving.start()
            engine = GGUFServer.__new__(GGUFServer)
            engine.base, engine.key = f"http://127.0.0.1:{upstream.server_port}", "test"
            engine.context_size, engine.compaction_summaries = 2048, {}
            engine._post = Mock(return_value={"tokens": []})
            cancellation = CompletionCancellation()
            emit = Mock()
            try:
                with ThreadPoolExecutor(1) as pool:
                    result = pool.submit(engine._summarize, "Old chat", emit, cancellation)
                    try:
                        deadline = time.monotonic() + 3
                        while not cancellation.summary_streaming and time.monotonic() < deadline:
                            time.sleep(0.01)
                        self.assertTrue(cancellation.summary_streaming)
                        cancellation.cancel()
                        with self.assertRaises(InterruptedError):
                            result.result(timeout=2)
                    finally:
                        release.set()
            finally:
                upstream.shutdown()
                serving.join()

        emit.assert_not_called()
        self.assertTrue(cancellation.completion_in_flight)
        self.assertFalse(cancellation.streaming)
        self.assertEqual(engine.compaction_summaries, {})

    def test_worker_reloads_engine_only_when_stopping_a_completion_before_decode(self) -> None:
        from text_generation_worker import run_gguf

        requests = [
            {"op": "generate", "contextSize": 2048, "messages": [{"role": "user", "content": question}]}
            for question in ("First", "Next")
        ]
        for stopped_at in ("preparation", "prefill", "summary-decode", "reply-decode"):
            with self.subTest(stopped_at=stopped_at):
                stream = io.StringIO("".join(json.dumps(request) + "\n" for request in [*requests, {"op": "shutdown"}]))
                engines = [
                    Mock(backend="cpu", context_size=2048, load_options={}, startup_timing={})
                    for _ in range(2)
                ]
                for pid, engine in enumerate(engines, start=42):
                    engine.process.pid = pid
                    engine.process.poll.return_value = None

                answer = {"type": "result", "text": "Next", "runtimeTiming": {}}

                def generate(request, emit_generation, cancellation):
                    if request["messages"][0]["content"] == "First":
                        self.assertEqual(emit.call_args_list[-2].args[0], {"type": "cancellable"})
                        self.assertIs(emit_generation, emit)
                        cancellation.completion_in_flight = stopped_at != "preparation"
                        cancellation.summary_streaming = stopped_at == "summary-decode"
                        cancellation.streaming = stopped_at == "reply-decode"
                        raise InterruptedError("Generation stopped.")
                    return answer

                engines[0].generate.side_effect = generate
                engines[1].generate.return_value = answer

                with (
                    patch.dict(os.environ, {"FERN_GGUF_RUNTIME_ROOT": "scratch"}),
                    patch("text_generation_worker.sys.platform", "linux"),
                    patch("text_generation_worker.sys.stdin", stream),
                    patch("text_generation_worker.emit") as emit,
                    patch("gguf_runtime.ensure_runtime", return_value=Path("llama-server")),
                    patch("gguf_runtime.GGUFServer", side_effect=engines) as load,
                ):
                    self.assertEqual(run_gguf(Path("model.gguf"), "CPU", None), 0)

                self.assertEqual(load.call_count, 2 if stopped_at == "prefill" else 1)
                self.assertEqual(engines[0].generate.call_count, 1 if stopped_at == "prefill" else 2)
                self.assertIn({"type": "cancelled"}, [call.args[0] for call in emit.call_args_list])
                if stopped_at == "prefill":
                    engines[0].close.assert_called_once_with(force=True)

    def test_force_close_kills_the_runtime_without_waiting_for_graceful_shutdown(self) -> None:
        server = GGUFServer.__new__(GGUFServer)
        server.process = Mock()
        server.process.poll.return_value = None
        server.diagnostics = Mock()
        server.close(force=True)
        server.process.kill.assert_called_once_with()
        server.process.terminate.assert_not_called()
        server.diagnostics.cleanup.assert_called_once_with()


class VulkanRuntimeTests(unittest.TestCase):
    def test_gguf_output_can_use_more_than_half_of_the_available_context(self) -> None:
        server = object.__new__(GGUFServer)
        server.backend, server.device, server.context_size = "vulkan", "GPU", 4096
        server.history, server.load_options = {}, {}
        server._prompt_tokens = Mock()
        server.model_placement = None
        server._completion = Mock()
        request = {"messages": [{"role": "user", "content": "Hello."}],
                   "temperature": 0, "topP": 1, "seed": 0}
        for prompt, requested, expected in ((768, 512, 512), (768, 2450, 2450), (768, 4096, 3072), (2200, 4096, 1640)):
            with self.subTest(prompt=prompt, requested=requested):
                server._prompt_tokens.reset_mock()
                server._prompt_tokens.return_value = prompt
                server._completion.return_value = io.BytesIO(b"data: [DONE]\n")
                result = server.generate({**request, "maxNewTokens": requested}, Mock())
                self.assertEqual(server._completion.call_args.args[0]["max_tokens"], expected)
                self.assertEqual(result["maxNewTokens"], expected)
                server._prompt_tokens.assert_called_once()

    def test_download_reuse_and_repair_missing_backend_dll(self) -> None:
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)

            def download(url, target, spec, progress):
                self.assertTrue(url.endswith("-bin-win-vulkan-x64.zip"))
                self.assertEqual(spec["algorithm"], "sha256")
                with zipfile.ZipFile(target, "w") as archive:
                    archive.writestr("llama-server.exe", b"server")
                    archive.writestr("ggml-vulkan.dll", b"backend")
                    archive.writestr("mtmd.dll", b"vision")

            with patch("gguf_runtime.sys.platform", "win32"), \
                 patch("gguf_runtime.runtime_supported", return_value=True), \
                 patch("gguf_runtime.download_file", side_effect=download) as fetch:
                executable = ensure_runtime(root, "vulkan", Mock())
                self.assertEqual(fetch.call_count, 1)
                self.assertEqual(ensure_runtime(root, "vulkan", Mock()), executable)
                self.assertEqual(fetch.call_count, 1)
                (executable.parent / "ggml-vulkan.dll").unlink()
                self.assertEqual(ensure_runtime(root, "vulkan", Mock()), executable)
                self.assertEqual(fetch.call_count, 2)
                self.assertEqual((executable.parent / "ggml-vulkan.dll").read_bytes(), b"backend")
                (executable.parent / "mtmd.dll").write_bytes(b"")
                ensure_runtime(root, "vulkan", Mock())
                self.assertEqual(fetch.call_count, 3)
                self.assertEqual((executable.parent / "mtmd.dll").read_bytes(), b"vision")

    def test_qwen4_uses_a_verified_windows_runtime_without_replacing_the_existing_pin(self) -> None:
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)

            def download(url, target, spec, progress):
                with zipfile.ZipFile(target, "w") as archive:
                    archive.writestr("llama-server.exe", b"server")
                    archive.writestr("ggml-vulkan.dll", b"backend")

            with patch("gguf_runtime.sys.platform", "win32"), \
                 patch("gguf_runtime.runtime_supported", return_value=True), \
                 patch("gguf_runtime.download_file", side_effect=download) as fetch:
                existing = ensure_runtime(root, "vulkan", Mock(), architecture="qwen3")
                self.assertEqual(existing.parent.name, "llama-b12498-vulkan")
                qwen4 = ensure_runtime(root, "vulkan", Mock(), architecture="qwen4exp")
                self.assertEqual(qwen4.parent.name, "llama-b12974-vulkan")
                self.assertTrue(fetch.call_args.args[0].endswith("/b12974/llama-b12974-bin-win-vulkan-x64.zip"))
                self.assertEqual(fetch.call_args.args[2]["size"], 38599402)
                self.assertEqual(ensure_runtime(root, "cpu", Mock(), architecture="qwen4exp"), qwen4)
                self.assertTrue(existing.is_file())
                self.assertTrue(qwen4.is_file())
                self.assertEqual(fetch.call_count, 2)

    def test_reuses_existing_working_runtime_across_build_updates_and_blocks_chat_download(self) -> None:
        from gguf_runtime import RuntimeMissingError, find_installed_runtime, inspect_runtime_status
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            with patch("gguf_runtime.sys.platform", "win32"), \
                 patch("gguf_runtime.runtime_supported", return_value=True), \
                 patch("gguf_runtime.download_file") as fetch:
                # Without any runtime on disk, allow_download=False raises RuntimeMissingError.
                self.assertFalse(inspect_runtime_status(root)["runtimeReady"])
                with self.assertRaises(RuntimeMissingError) as missing:
                    ensure_runtime(root, "vulkan", Mock(), allow_download=False)
                self.assertEqual(missing.exception.code, "runtime-missing")
                fetch.assert_not_called()

                # Place an older working Vulkan build on disk (simulating a Fern update).
                older = root / "llama-b11900-vulkan"
                older.mkdir(parents=True)
                (older / "llama-server.exe").write_bytes(b"server")
                (older / "ggml-vulkan.dll").write_bytes(b"backend")
                (older / ".fern-runtime.json").write_text(
                    json.dumps({"llama-server.exe": 6, "ggml-vulkan.dll": 7}), encoding="utf-8"
                )

                # Must reuse the existing working build without downloading!
                found = find_installed_runtime(root, "vulkan", architecture="gemma4")
                self.assertEqual(found, older / "llama-server.exe")
                reused = ensure_runtime(root, "vulkan", Mock(), architecture="gemma4", allow_download=False)
                self.assertEqual(reused, older / "llama-server.exe")
                self.assertTrue(inspect_runtime_status(root, architecture="gemma4")["runtimeReady"])
                # CPU mode on Windows also reuses the installed Vulkan archive.
                self.assertEqual(ensure_runtime(root, "cpu", Mock(), allow_download=False), older / "llama-server.exe")
                fetch.assert_not_called()

                # Qwen4 still requires >= b12974, so older b11900 is not enough for qwen4exp.
                self.assertIsNone(find_installed_runtime(root, "vulkan", architecture="qwen4exp"))
                self.assertFalse(inspect_runtime_status(root, architecture="qwen4exp")["runtimeReady"])

    @unittest.skipIf(os.name == "nt", "requires Unix permissions and symlinks")
    def test_linux_tar_preserves_executable_and_repairs_shared_library(self) -> None:
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            assets = root / "assets"
            assets.mkdir()
            server = assets / "llama-server"
            server.write_bytes(b"server")
            server.chmod(0o755)
            (assets / "libggml-vulkan.so.1").write_bytes(b"backend")
            (assets / "libggml-vulkan.so").symlink_to("libggml-vulkan.so.1")

            def download(url, target, spec, progress):
                self.assertTrue(url.endswith("-bin-ubuntu-vulkan-x64.tar.gz"))
                with tarfile.open(target, "w:gz") as archive:
                    archive.add(assets, arcname="llama-b12498")

            with patch("gguf_runtime.sys.platform", "linux"), \
                 patch("gguf_runtime.runtime_supported", return_value=True), \
                 patch("gguf_runtime.download_file", side_effect=download) as fetch:
                executable = ensure_runtime(root, "vulkan", Mock())
                self.assertEqual(executable.stat().st_mode & 0o100, 0o100)
                self.assertEqual(ensure_runtime(root, "vulkan", Mock()), executable)
                self.assertEqual(fetch.call_count, 1)
                (executable.parent / "libggml-vulkan.so.1").unlink()
                ensure_runtime(root, "vulkan", Mock())
                self.assertEqual(fetch.call_count, 2)
                self.assertEqual((executable.parent / "libggml-vulkan.so").read_bytes(), b"backend")

    @unittest.skipIf(os.name == "nt", "requires Unix executable permissions")
    def test_intel_mac_uses_an_explicit_local_server_for_cpu_and_metal(self) -> None:
        variable = "FERN_EXPERIMENTAL_INTEL_MAC_GGUF_SERVER"
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            server = root / "intel-server"
            server.write_bytes(b"fixture")
            with (
                patch("gguf_runtime.sys.platform", "darwin"),
                patch("gguf_runtime.platform.machine", return_value="x86_64"),
                patch.dict(os.environ, {variable: str(server)}),
                patch("gguf_runtime.download_file") as fetch,
            ):
                self.assertFalse(runtime_supported())
                server.chmod(0o700)
                self.assertTrue(runtime_supported())
                self.assertEqual(ensure_runtime(root, "metal", Mock()), server)
                self.assertEqual(ensure_runtime(root, "cpu", Mock()), server)
                with self.assertRaisesRegex(ValueError, "Choose Metal or CPU"):
                    ensure_runtime(root, "vulkan", Mock())
                fetch.assert_not_called()
                with patch.dict(os.environ, {variable: server.name}):
                    self.assertFalse(runtime_supported())

    @unittest.skipIf(os.name == "nt", "requires Unix executable permissions")
    def test_mac_uses_one_verified_arm64_archive_for_metal_and_cpu(self) -> None:
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            assets = root / "assets"
            assets.mkdir()
            for name in ("llama-server", "libggml-metal.dylib", "libllama-server-impl.dylib", "libmtmd.dylib"):
                (assets / name).write_bytes(b"fixture")
            (assets / "llama-server").chmod(0o755)

            def download(url, target, spec, progress):
                self.assertTrue(url.endswith("-bin-macos-arm64.tar.gz"))
                self.assertEqual(spec["algorithm"], "sha256")
                with tarfile.open(target, "w:gz") as archive:
                    archive.add(assets, arcname="llama-b12498")

            with (
                patch("gguf_runtime.sys.platform", "darwin"),
                patch("gguf_runtime.platform.machine", return_value="arm64") as machine,
                patch.dict(os.environ, {"FERN_EXPERIMENTAL_INTEL_MAC_GGUF_SERVER": ""}),
                patch("gguf_runtime.download_file", side_effect=download) as fetch,
            ):
                executable = ensure_runtime(root, "metal", Mock())
                self.assertEqual(ensure_runtime(root, "cpu", Mock()), executable)
                self.assertEqual(fetch.call_count, 1)
                (executable.parent / "libmtmd.dylib").unlink()
                ensure_runtime(root, "metal", Mock())
                self.assertEqual(fetch.call_count, 2)
                machine.return_value = "x86_64"
                self.assertFalse(runtime_supported())

    @unittest.skipIf(os.name == "nt", "requires Unix executable permissions")
    def test_mac_prefers_complete_packaged_metal_without_replacing_the_downloaded_runtime(self) -> None:
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            resources = root / "Fern.app/Contents/Resources"
            packaged = resources / "runtime/llama-b12498-macos-arm64-precompiled"
            cache = root / "cache"
            upstream = cache / "llama-b12498-macos-arm64"
            needed = ("llama-server", "libggml-metal.dylib", "libllama-server-impl.dylib", "libmtmd.dylib")
            for folder, names in ((upstream, needed), (packaged, (*needed, "default.metallib", "libllama.1.dylib"))):
                folder.mkdir(parents=True)
                for name in names:
                    (folder / name).write_bytes(b"fixture")
                (folder / "llama-server").chmod(0o755)
                manifest = "runtime.json" if folder == packaged else ".fern-runtime.json"
                (folder / manifest).write_text(json.dumps(dict.fromkeys(names, len(b"fixture"))), encoding="utf-8")
            # Signing may change the sizes of packaged Mach-O files.
            (packaged / "libllama.1.dylib").write_bytes(b"signed fixture")
            with (
                patch("gguf_runtime.__file__", str(resources / "scripts/gguf_runtime.py")),
                patch("gguf_runtime.sys.platform", "darwin"),
                patch("gguf_runtime.platform.machine", return_value="arm64"),
                patch("gguf_runtime.download_file") as fetch,
            ):
                self.assertEqual(ensure_runtime(cache, "metal", Mock()), packaged.resolve() / "llama-server")
                self.assertEqual(ensure_runtime(cache, "cpu", Mock()), upstream / "llama-server")
                (packaged / "libllama.1.dylib").unlink()
                self.assertEqual(ensure_runtime(cache, "metal", Mock()), upstream / "llama-server")
                fetch.assert_not_called()

    def test_metal_rejects_a_missing_gpu_without_falling_back_to_cpu(self) -> None:
        process = Mock()
        process.poll.return_value = 1

        def launch(_command, **options):
            options["stdout"].write(b"error while handling argument \"--device\": invalid device: MTL0\n")
            return process

        with (
            patch("gguf_runtime.subprocess.Popen", side_effect=launch) as server,
            self.assertRaisesRegex(RuntimeError, "could not find an Apple GPU"),
        ):
            GGUFServer(Path("llama-server"), Path("model.gguf"), None, "GPU", "metal")
        server.assert_called_once()

    def test_missing_windows_vulkan_loader_requests_driver(self) -> None:
        server = object.__new__(GGUFServer)
        server.backend = "vulkan"
        server.device = "GPU"
        with patch("gguf_runtime.sys.platform", "win32"), patch("gguf_runtime.ctypes.WinDLL", side_effect=OSError, create=True):
            with self.assertRaisesRegex(VulkanDriverError, "could not load Vulkan") as error:
                server._select_device(Path("llama-server.exe"), {}, 0)
        self.assertEqual(error.exception.code, "intel-vulkan-driver")

    def test_missing_intel_adapter_requests_driver(self) -> None:
        server = object.__new__(GGUFServer)
        server.backend = "vulkan"
        server.device = "GPU"
        result = subprocess.CompletedProcess([], 1, stdout="Available devices:\n", stderr="")
        with patch("gguf_runtime.sys.platform", "win32"), patch("gguf_runtime.ctypes.WinDLL", create=True), \
             patch("gguf_runtime.subprocess.run", return_value=result):
            with self.assertRaisesRegex(VulkanDriverError, "compatible Intel GPU"):
                server._select_device(Path("llama-server.exe"), {}, 0)
