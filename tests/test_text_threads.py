"""Regression coverage for text admission, cancellation and external model safety."""
import base64
import errno
import hashlib
import io
import json
import sys
import tempfile
import threading
import time
import unittest
import urllib.request
import urllib.parse
import urllib.error
import os
from concurrent.futures import ThreadPoolExecutor
from contextlib import suppress
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import ANY, Mock, patch
from http.server import ThreadingHTTPServer

import numpy as np
from PIL import Image
import psutil

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "scripts"))
import api_server as api
import chat_documents
import text_model_download as download
from text_model_registry import ElementTree, TextModelRegistry, REQUIRED_FILES
from text_generation_process import TextGenerationProcess, TextWorkerError, build_text_worker_command
from text_generation_worker import fit_openvino_document_context, qwen4_chat_history, resolve_text_device, run as run_text_worker
from text_runtime_errors import GPU_UNAVAILABLE, TextGpuUnavailable, text_runtime_error_code
from text_model_download import INSTALL_MARKER, MINIMUM_FREE_BYTES, model_spec
from text_model_download import PREPARING_MODEL_FILES, check_download_pause


class TextThreadsTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.root = Path(self.temp.name)
        self.folder = self.root / "external-model"
        self.folder.mkdir()
        for name in REQUIRED_FILES:
            (self.folder / name).write_text('<net version="11"/>')
        (self.folder / "config.json").write_text(json.dumps({"model_type": "qwen2", "architectures": ["Qwen2ForCausalLM"]}))
        (self.folder / "tokenizer_config.json").write_text(json.dumps({"chat_template": "{{messages}}"}))
        self.registry = TextModelRegistry(self.root / "data" / "models.json")
        self.model = self.registry.add(str(self.folder))

    def test_registration_is_idempotent_and_never_removes_external_files(self):
        self.assertEqual(self.model["id"], self.registry.add(str(self.folder))["id"])
        self.assertEqual(len(self.registry.snapshot()), 1)
        self.registry.remove(self.model["id"])
        self.assertEqual(self.registry.snapshot(), [])
        self.assertTrue(all((self.folder / name).exists() for name in REQUIRED_FILES))

    def test_missing_and_malformed_exports(self):
        (self.folder / "openvino_detokenizer.xml").unlink()
        self.assertFalse(self.registry.snapshot()[0]["installed"])
        with self.assertRaisesRegex(ValueError, "detokenizer"):
            self.registry.add(str(self.folder))
        (self.folder / "openvino_detokenizer.xml").write_text('<net/>')
        (self.folder / "config.json").write_text('broken')
        self.assertFalse(self.registry.snapshot()[0]["installed"])

    def test_invalid_ir_is_rejected_before_registration(self):
        (self.folder / 'openvino_model.xml').write_text('not XML')
        with self.assertRaisesRegex(ValueError, 'valid OpenVINO IR'):
            self.registry.add(str(self.folder))

    def test_developer_benchmark_reports_measured_throughput_and_target(self):
        handler = api.Handler.__new__(api.Handler)
        handler.path = "/api/developer/benchmark"
        handler._validate_request_security = Mock(return_value=True)
        handler.read_json_body = Mock(return_value={"modelId": self.model["id"], "device": "CPU"})
        handler.send_json = Mock()
        result = {"device": "CPU", "backend": "OpenVINO", "inputTokens": 150, "outputTokens": 5,
                  "tokensPerSecond": 2.1, "runtimeTiming": {"decodeTokensPerSecond": 20.25}}

        def complete(spec, on_token, _on_reasoning, _cancel, *, device):
            self.assertEqual(spec["model"]["id"], self.model["id"])
            self.assertEqual(device, result["device"])
            on_token("Reply.")
            return result

        with (
            patch.object(api, "TEXT_MODEL_REGISTRY", self.registry),
            patch.object(api.MODEL_DECK, "primary_resident_model", return_value=None),
            patch.object(api, "_run_developer_completion", side_effect=complete) as worker,
            patch.object(api.hardware_inventory, "probe_hardware", return_value={"gpus": [{"name": "Intel Arc B390"}]}) as hardware,
        ):
            handler.do_POST()
            status, cpu = handler.send_json.call_args.args
            self.assertEqual(status, 200)
            self.assertEqual((cpu["device"], cpu["gpuName"], cpu["backend"]), ("CPU", "CPU", "OpenVINO"))
            self.assertEqual(cpu["tokensPerSecond"], 2.1)
            self.assertEqual(cpu["decodeTokensPerSecond"], 20.25)
            hardware.assert_not_called()

            result.update(device="GPU", runtimeTiming={"decodeTokensPerSecond": -1})
            handler.read_json_body.return_value["device"] = "GPU"
            handler.do_POST()
            status, gpu = handler.send_json.call_args.args
            self.assertEqual(status, 200)
            self.assertEqual(gpu["gpuName"], "Intel Arc B390")
            self.assertNotIn("decodeTokensPerSecond", gpu)

            hardware.return_value["gpus"].append({"name": "Intel Arc Pro"})
            handler.do_POST()
            self.assertEqual(handler.send_json.call_args.args[1]["gpuName"], "GPU")

            handler.read_json_body.return_value = {"modelId": "missing"}
            handler.do_POST()
            self.assertEqual(handler.send_json.call_args.args[0], 400)
            handler.read_json_body.return_value = {"device": "NPU"}
            handler.do_POST()
            self.assertEqual(handler.send_json.call_args.args[0], 400)
            self.assertEqual(worker.call_count, 3)

    def test_openvino_snapshot_checks_changed_graph_and_weights(self):
        graph = self.folder / "openvino_model.xml"
        weights = self.folder / "openvino_model.bin"
        full_graph = '<net><layers><layer type="Const"><data offset="8" size="4"/></layer></layers></net>'
        graph.write_text(full_graph)
        weights.write_bytes(b"x" * 12)
        with patch.object(ElementTree, "parse", wraps=ElementTree.parse) as parse:
            self.assertTrue(self.registry.snapshot()[0]["installed"])
            self.assertTrue(self.registry.snapshot()[0]["installed"])
            parse.assert_called_once()
            weights.write_bytes(b"x" * 11)
            damaged = self.registry.snapshot()[0]
            self.assertFalse(damaged["installed"])
            self.assertIn("openvino_model.bin is incomplete", damaged["error"])
            parse.assert_called_once()
            weights.write_bytes(b"x" * 12)
            graph.write_text(full_graph[:-1])
            malformed = self.registry.snapshot()[0]
            self.assertFalse(malformed["installed"])
            self.assertIn("openvino_model.xml is not a valid OpenVINO IR", malformed["error"])
            self.assertEqual(malformed, self.registry.snapshot()[0])
            self.assertEqual(parse.call_count, 2)
            graph.write_text(full_graph)
            restored = self.registry.snapshot()[0]
            self.assertTrue(restored["installed"], restored)
            self.assertEqual(restored["id"], self.model["id"])

    def test_status_never_initializes_native_runtime_in_http_thread(self):
        with patch.object(api, 'TEXT_MODEL_REGISTRY', self.registry), patch.object(api.importlib.util, 'find_spec', return_value=object()):
            self.assertTrue(api.text_runtime_snapshot()['runtimeAvailable'])
        with patch.object(api, 'TEXT_MODEL_REGISTRY', self.registry), patch.object(api.importlib.util, 'find_spec', return_value=None):
            self.assertFalse(api.text_runtime_snapshot()['runtimeAvailable'])

    def test_chat_runtime_only_reports_resident_live_engines(self):
        script = self.root / "engine_fixture.py"
        script.write_text("""import json, os, subprocess, sys
def emit(**data):
    print("FERN_TEXT_EVENT:" + json.dumps(data), flush=True)

engine = None
try:
    for line in sys.stdin:
        request = json.loads(line)
        if request.get("op") == "shutdown":
            break
        action = request["action"]
        if action == "gguf":
            engine = subprocess.Popen([sys.executable, "-c", "import time; time.sleep(30)"])
            emit(type="residency", model={"backend": "cpu", "device": "CPU", "enginePid": engine.pid,
                                         "gguf": {"contextSize": 4096, "loadOptions": {"flashAttention": "on"}}})
        elif action == "engine-exit":
            engine.terminate()
            engine.wait()
            engine = None
        else:
            emit(type="residency", model={"backend": "openvino", "device": "GPU"})
        emit(type="result", workerPid=os.getpid(), enginePid=engine.pid if engine is not None else None)
finally:
    if engine is not None:
        engine.terminate()
        engine.wait()
""", encoding="utf-8")
        worker = TextGenerationProcess()
        model_id = self.model["id"]

        def generate(action):
            return worker.generate(model_path=str(self.folder), device="GPU", command=[sys.executable, "-u", str(script)],
                                   request={"action": action, "modelId": model_id}, cwd=self.root, env=dict(os.environ),
                                   on_token=lambda _: None, on_phase=lambda _: None)

        try:
            with patch.object(api, "TEXT_GENERATION_WORKER", worker), patch.object(api, "TEXT_MODEL_REGISTRY", self.registry):
                self.assertIsNone(api.text_runtime_snapshot()["residentModel"])
                generate("gguf")
                self.assertEqual(api.text_runtime_snapshot()["residentModel"],
                                 {"modelId": model_id, "backend": "cpu", "device": "CPU",
                                  "gguf": {"contextSize": 4096, "loadOptions": {"flashAttention": "on"}}})
                generate("engine-exit")
                self.assertIsNone(api.text_runtime_snapshot()["residentModel"])
                generate("openvino")
                self.assertEqual(api.text_runtime_snapshot()["residentModel"],
                                 {"modelId": model_id, "backend": "openvino", "device": "GPU"})
                worker.close()
                self.assertIsNone(api.text_runtime_snapshot()["residentModel"])
                started = generate("gguf")
                worker.unload("stale-model-id")
                self.assertEqual(api.text_runtime_snapshot()["residentModel"]["modelId"], model_id)
                worker.unload(model_id)
                self.assertIsNone(api.text_runtime_snapshot()["residentModel"])
                self.assertFalse(psutil.pid_exists(started["workerPid"]))
                self.assertFalse(psutil.pid_exists(started["enginePid"]))
        finally:
            worker.close()

    def test_compute_selection_is_per_request_for_gguf_and_per_worker_for_openvino(self):
        script = self.root / "text_generation_worker.py"
        script.write_text("""import json, os, sys
for line in sys.stdin:
    request = json.loads(line)
    print("FERN_TEXT_EVENT:" + json.dumps({"type": "result", "workerPid": os.getpid(),
        "device": request.get("device", sys.argv[2])}), flush=True)
""", encoding="utf-8")
        model = self.root / "text.gguf"
        model.touch()
        worker = TextGenerationProcess()
        self.addCleanup(worker.close)

        def run(path, device):
            return worker.generate(
                model_path=str(path), device=device,
                command=build_text_worker_command(self.root, {"path": str(path)}, device),
                request={}, cwd=self.root, env=dict(os.environ),
                on_token=lambda _: None, on_phase=lambda _: None,
            )

        with patch("text_generation_process.validate_model_files"):
            gguf = [run(model, device) for device in ("GPU", "AUTO", "CPU")]
        self.assertEqual([result["device"] for result in gguf], ["GPU", "AUTO", "CPU"])
        self.assertEqual(len({result["workerPid"] for result in gguf}), 1)
        legacy = [run(self.folder, device) for device in ("GPU", "CPU")]
        self.assertEqual([result["device"] for result in legacy], ["GPU", "CPU"])
        self.assertNotEqual(legacy[0]["workerPid"], legacy[1]["workerPid"])

    def test_developer_completion_reuses_the_live_gguf_profile(self):
        script = self.root / "text_generation_worker.py"
        script.write_text("""import json, os, sys
device = sys.argv[2]
profile = None
for line in sys.stdin:
    request = json.loads(line)
    if request.get("op") == "shutdown":
        break
    current = {"contextSize": request["contextSize"], "loadOptions": request.get("loadOptions", {})}
    if current != profile:
        print("FERN_TEXT_EVENT:" + json.dumps({"type": "residency", "model": {
            "backend": "vulkan", "device": "CPU" if request.get("device", device) == "CPU" else "GPU", "gguf": current,
        }}), flush=True)
        profile = current
    print("FERN_TEXT_EVENT:" + json.dumps({"type": "result", "workerPid": os.getpid(), "gguf": profile,
                                          "requestDevice": request.get("device")}), flush=True)
""", encoding="utf-8")
        model = {**self.model, "path": str(self.root / "model.gguf"), "format": "gguf", "maxContextSize": 32768}
        other = {**model, "id": "other-model", "path": str(self.root / "other.gguf")}
        profile = {"contextSize": 12289, "loadOptions": {"gpuLayers": 12, "microBatch": 256}}
        worker = TextGenerationProcess()
        self.addCleanup(worker.close)
        deck = Mock(worker_for_model=Mock(return_value=worker), speculative_config=Mock(return_value=None))

        with (
            patch.object(api, "MODEL_DECK", deck),
            patch.object(api, "SCRIPTS", self.root),
            patch.object(api, "_developer_busy_reason", return_value=None),
            patch("text_generation_process.validate_model_files"),
        ):
            loaded = worker.generate(
                model_path=model["path"], device="AUTO",
                command=[str(Path(sys.executable)), "-u", str(script), model["path"], "AUTO"],
                request={"op": "load", "modelId": model["id"], **profile}, cwd=self.root, env=dict(os.environ),
                on_token=lambda _: None, on_phase=lambda _: None,
            )
            revision = worker.residency_revision()
            reply = api._run_developer_completion(
                {"model": model, "messages": [{"role": "user", "content": "Hello."}]},
                lambda _: None, lambda _: None, threading.Event(),
            )
            self.assertEqual(reply["workerPid"], loaded["workerPid"])
            self.assertEqual(reply["gguf"], profile)
            self.assertEqual(worker.residency_revision(), revision)
            forced = api._run_developer_completion(
                {"model": model, "messages": [{"role": "user", "content": "Hello."}]},
                lambda _: None, lambda _: None, threading.Event(), device="CPU",
            )
            self.assertEqual(forced["requestDevice"], "CPU")
            self.assertEqual(worker.resident_model()["device"], "CPU")
            cold = api._run_developer_completion(
                {"model": other, "messages": [{"role": "user", "content": "Hello."}]},
                lambda _: None, lambda _: None, threading.Event(),
            )
            self.assertEqual(cold["gguf"], {"contextSize": 16384, "loadOptions": {}})
            self.assertEqual(worker.resident_model()["modelId"], other["id"])

    def test_superseded_idle_timer_cannot_eject_the_model(self):
        worker = TextGenerationProcess()
        worker._residency = (Mock(), {"modelId": self.model["id"]})
        old_timer = threading.Timer(60, worker._on_idle_timeout)
        current_timer = threading.Timer(60, worker._on_idle_timeout)
        worker._idle_timer = current_timer

        with patch.object(worker, "_unload_locked") as unload:
            with patch.object(threading, "current_thread", return_value=old_timer):
                old_timer.function()
            unload.assert_not_called()

            with patch.object(threading, "current_thread", return_value=current_timer):
                current_timer.function()
            unload.assert_called_once_with(self.model["id"])

    def test_unload_releases_engine_when_the_worker_cannot_reap_it(self):
        script = self.root / "unload_fixture.py"
        script.write_text("""import json, os, subprocess, sys, time
sys.stdin.readline()
engine = subprocess.Popen([sys.executable, "-c", "import time; time.sleep(30)"],
                          stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
for event in (
    {"type": "residency", "model": {"backend": "cpu", "device": "CPU", "enginePid": engine.pid,
                                    "modelPlacement": {"gpuLayers": 0, "totalLayers": 25}}},
    {"type": "result", "workerPid": os.getpid(), "enginePid": engine.pid},
):
    print("FERN_TEXT_EVENT:" + json.dumps(event), flush=True)
sys.stdin.readline()
if sys.argv[1] == "hang":
    time.sleep(30)
os._exit(0)
""", encoding="utf-8")
        model_id = self.model["id"]
        for mode in ("exit", "hang"):
            with self.subTest(mode=mode):
                worker = TextGenerationProcess()
                engine = None
                try:
                    started = worker.generate(
                        model_path=str(self.folder), device="CPU", command=[sys.executable, "-u", str(script), mode],
                        request={"modelId": model_id}, cwd=self.root, env=dict(os.environ),
                        on_token=lambda _: None, on_phase=lambda _: None,
                    )
                    engine = psutil.Process(started["enginePid"])
                    self.assertEqual(engine.ppid(), started["workerPid"])
                    self.assertEqual(worker.resident_model(), {
                        "modelId": model_id, "backend": "cpu", "device": "CPU",
                        "modelPlacement": {"gpuLayers": 0, "totalLayers": 25},
                    })
                    with patch("text_generation_process.UNLOAD_TIMEOUT", 0.25):
                        worker.unload(model_id)
                    self.assertFalse(psutil.pid_exists(started["workerPid"]))
                    self.assertIsNone(worker.resident_model())
                    with suppress(psutil.NoSuchProcess):
                        self.assertEqual(engine.status(), psutil.STATUS_ZOMBIE)
                finally:
                    worker.close()
                    if engine is not None:
                        with suppress(psutil.NoSuchProcess):
                            engine.kill()

    def test_qwen4_openvino_uses_vision_pipeline_and_resets_history_between_requests(self):
        from PIL import Image

        image_path = self.root / "red.png"
        Image.new("RGB", (6, 4), "red").save(image_path)
        first = {"op": "generate", "messages": [{"role": "user", "content": "What color?", "imagePath": str(image_path)}],
                 "systemPrompt": "Use one word.", "temperature": 0, "topP": 0.95, "maxNewTokens": 10}
        second = {**first, "messages": [{"role": "user", "content": "Fresh conversation."}]}
        input_stream = io.StringIO("".join(json.dumps(request) + "\n" for request in (first, second, {"op": "shutdown"})))
        pipeline = Mock()
        pipeline.get_generation_config.side_effect = SimpleNamespace
        history = Mock(side_effect=lambda turns: SimpleNamespace(turns=turns, set_extra_context=Mock()))
        load = Mock(return_value=pipeline)
        def generate(_history, *, images, generation_config, streamer):
            self.assertTrue(generation_config.apply_chat_template)
            self.assertEqual(streamer("Done."), "running")
            return SimpleNamespace(texts=["Done."], perf_metrics=SimpleNamespace(
                get_num_input_tokens=lambda: 8, get_num_generated_tokens=lambda: 2,
                get_throughput=lambda: SimpleNamespace(mean=37.125 if images else -1.0),
            ))
        pipeline.generate.side_effect = generate
        module = SimpleNamespace(VLMPipeline=load, ChatHistory=history, SchedulerConfig=SimpleNamespace,
                                 StreamingStatus=SimpleNamespace(RUNNING="running"))
        core = Mock()
        core.get_property.return_value = "Intel Arc B390"
        runtime = SimpleNamespace(Tensor=lambda pixels: pixels, Core=lambda: core, get_version=lambda: "2027.0.0-test")
        startup_clock = iter((0, 0.125, 0.125, 0.375, 0.375, 0.5, 0.5, 0.75))
        with (
            patch.dict(sys.modules, {"openvino_genai": module, "openvino": runtime}),
            patch("qwen4_openvino.ensure_runtime", return_value=self.root),
            patch("text_generation_worker.resolve_text_device", return_value="GPU"),
            patch("text_generation_worker.time", SimpleNamespace(perf_counter=lambda: next(startup_clock, 1.0))),
            patch("text_generation_worker.sys.path", list(sys.path)),
            patch("text_generation_worker.sys.stdin", input_stream),
            patch("text_generation_worker.emit") as emit,
        ):
            self.assertEqual(run_text_worker(str(self.folder), "GPU", "--qwen4-openvino"), 0)
        load.assert_called_once()
        self.assertEqual(load.call_args.args, (str(self.folder.resolve()), "GPU"))
        core.get_property.assert_called_once_with("GPU", "FULL_DEVICE_NAME")
        emit.assert_any_call({"type": "residency", "model": {"backend": "openvino", "device": "GPU",
                             "openvinoTarget": {"name": "Intel Arc B390", "runtimeVersion": "2027.0.0-test"}}})
        self.assertEqual(pipeline.finish_chat.call_count, 2)
        a, b = pipeline.generate.call_args_list
        self.assertEqual(a.args[0].turns, [
            {"role": "system", "content": "Use one word."},
            {"role": "user", "content": "<ov_genai_image_0>\nWhat color?"},
        ])
        a.args[0].set_extra_context.assert_called_once_with({"enable_thinking": False, "reasoning_effort": "off"})
        self.assertEqual(a.kwargs["images"][0].shape, (4, 6, 3))
        self.assertEqual(b.kwargs["images"], [])
        self.assertEqual(b.args[0].turns[-1]["content"], "Fresh conversation.")
        results = [call.args[0] for call in emit.call_args_list if call.args[0]["type"] == "result"]
        self.assertEqual([reply.get("backend") for reply in results], ["OpenVINO", "OpenVINO"])
        self.assertEqual(results[0]["context"], {"images": 1, "imageNames": ["red.png"]})
        self.assertEqual(results[1]["context"], {"images": 0, "imageNames": []})
        self.assertEqual(results[0]["runtimeTiming"]["decodeTokensPerSecond"], 37.125)
        self.assertNotIn("decodeTokensPerSecond", results[1]["runtimeTiming"])
        for key in ("runtimeSetupMs", "deviceDiscoveryMs", "modelReadyMs"):
            self.assertEqual(results[0]["runtimeTiming"][key], 250)
            self.assertNotIn(key, results[1]["runtimeTiming"])
        self.assertEqual(build_text_worker_command(self.root, {"path": self.folder, "format": "openvino-vlm"}, "GPU")[-1],
                         "--qwen4-openvino")

    def test_openvino_documents_keep_the_latest_prompt_and_complete_recent_turns(self):
        system = {"role": "system", "content": "Follow the attached reference."}
        earlier = [
            {"role": "user" if index % 2 == 0 else "assistant", "content": str(index) * 19_975}
            for index in range(4)
        ]
        latest = {"role": "user", "content": "What is the harbor signal?", "imagePath": "red.png"}
        passages = [{"name": "Harbor.txt", "location": "Paragraph 1", "text": "The signal is two green flashes."}]
        messages = [system, *earlier, latest]
        fitted, sources, omitted = fit_openvino_document_context(messages, passages, 4096)
        self.assertEqual(omitted, 2)
        self.assertEqual(fitted[:-1], [system, *earlier[-2:]])
        self.assertEqual(fitted[-1]["imagePath"], latest["imagePath"])
        self.assertTrue(fitted[-1]["content"].startswith(latest["content"]))
        self.assertIn(passages[0]["text"], fitted[-1]["content"])
        self.assertEqual(sources[0]["excerpt"], passages[0]["text"])
        self.assertLessEqual(sum(len(turn["content"]) for turn in fitted), 80_000)
        short, _, omitted = fit_openvino_document_context([system, *earlier[:2], latest], passages, 4096)
        self.assertEqual(omitted, 0)
        self.assertEqual(short[:-1], [system, *earlier[:2]])

    def test_openvino_load_reuses_pipeline_for_system_prompt_and_sampling_changes(self):
        base = {"op": "generate", "messages": [{"role": "user", "content": "Hello."}],
                "systemPrompt": "Keep it short.", "temperature": 0.8, "topP": 0.95, "maxNewTokens": 64}
        document = {"name": "Workshop.txt", "location": "Section 1", "text": "The intake code is ZY-4179.",
                    "documentId": "doc-" + "b" * 64, "passageIndex": 0}
        follow_up = {**base, "systemPrompt": "Explain the details.", "temperature": 0.25, "topP": 0.8,
                     "maxNewTokens": 120, "sampling": {"topK": 16}, "contextSize": 4096, "documentPassages": [document]}
        stream = io.StringIO("".join(json.dumps(request) + "\n" for request in ({"op": "load"}, base, follow_up, {"op": "shutdown"})))
        pipeline = Mock()
        pipeline.get_generation_config.side_effect = SimpleNamespace
        def generate(_prompts, _config, streamer):
            streamer("")
            streamer("Done.")
            return SimpleNamespace(texts=["Done."], perf_metrics=SimpleNamespace(
                get_num_input_tokens=lambda: 12, get_num_generated_tokens=lambda: 2,
                get_num_prefix_cache_hit_tokens=lambda: 3,
                raw_metrics=SimpleNamespace(token_infer_durations=[14_000, 7_000]),
            ))

        pipeline.generate.side_effect = generate
        load = Mock(return_value=pipeline)
        with (
            patch.dict(sys.modules, {"openvino_genai": SimpleNamespace(LLMPipeline=load)}),
            patch("text_generation_worker.resolve_text_device", return_value="CPU"),
            patch("text_generation_worker.sys.stdin", stream),
            patch("text_generation_worker.emit") as emit,
        ):
            self.assertEqual(run_text_worker(str(self.folder), "CPU"), 0)
        load.assert_called_once()
        self.assertEqual([call.args[0][0]["content"] for call in pipeline.get_tokenizer.return_value.apply_chat_template.call_args_list],
                         [base["systemPrompt"], follow_up["systemPrompt"]])
        self.assertEqual([call.args[1].temperature for call in pipeline.generate.call_args_list], [0.8, 0.25])
        self.assertEqual([call.args[1].max_new_tokens for call in pipeline.generate.call_args_list], [64, 120])
        self.assertEqual(pipeline.generate.call_args.args[1].top_k, 16)
        template = pipeline.get_tokenizer.return_value.apply_chat_template
        self.assertIn(document["text"], template.call_args.args[0][-1]["content"])
        results = [call.args[0] for call in emit.call_args_list if call.args[0]["type"] == "result"]
        load_timing = results[0]["runtimeTiming"]
        self.assertEqual({key: results[0][key] for key in ("type", "backend", "device")},
                         {"type": "result", "backend": "openvino", "device": "CPU"})
        self.assertGreaterEqual(load_timing["runtimeSetupMs"], 0)
        self.assertGreaterEqual(load_timing["deviceDiscoveryMs"], 0)
        self.assertGreaterEqual(load_timing["modelReadyMs"], 0)
        for reply in results[1:]:
            self.assertEqual(reply.get("backend"), "OpenVINO")
            timing = reply["runtimeTiming"]
            self.assertEqual(timing["prefillMs"], 14)
            self.assertEqual(timing["decodeMs"], 7)
            self.assertEqual(timing["evaluatedPromptTokens"], 9)
            self.assertEqual(timing["cachedPromptTokens"], 3)
            self.assertGreaterEqual(timing["contextPreparationMs"], 0)
            self.assertGreaterEqual(timing["firstOutputChunkMs"], 0)
            self.assertNotIn("modelReadyMs", timing)
        self.assertNotIn("documentSources", results[1])
        source, = results[-1]["documentSources"]
        self.assertEqual(source["excerpt"], document["text"])
        self.assertEqual(source["name"], document["name"])
        self.assertEqual(source["location"], document["location"])
        self.assertEqual(source["reference"]["documentId"], document["documentId"])
        self.assertEqual(source["reference"]["passageIndex"], 0)
        self.assertEqual(source["reference"]["quotedCharacters"], len(document["text"]))
        self.assertEqual([call.args[0]["type"] for call in emit.call_args_list].count("residency"), 1)
        self.assertEqual([call.args[0]["text"] for call in emit.call_args_list
                          if call.args[0]["type"] == "phase" and "text" in call.args[0]], [
            "Loading the OpenVINO model…", "Preparing conversation…", "Waiting for the first token…",
            "Preparing conversation…", "Waiting for the first token…",
        ])

    def test_text_model_status_surfaces_fresh_install_disk_and_companion_requirements(self):
        with patch.object(api, "TEXT_MODEL_REGISTRY", self.registry), patch.object(api, "apple_silicon", return_value=False):
            recommendations = {item["id"]: item for item in api.text_runtime_snapshot()["recommendedModels"]}
        gemma = recommendations["gemma-4-e4b-gguf"]
        self.assertEqual(gemma["bytes"], 5_150_682_240)
        self.assertEqual(gemma["minimumFreeBytes"], gemma["bytes"] + MINIMUM_FREE_BYTES)
        self.assertEqual(gemma["projectorBytes"], 559_874_848)
        self.assertTrue(gemma["supportsTools"])
        self.assertNotIn("projectorBytes", recommendations[api.DEFAULT_TEXT_MODEL_ID])
        self.assertFalse(recommendations[api.DEFAULT_TEXT_MODEL_ID]["supportsTools"])

    def test_managed_removal_and_legacy_unlink_through_the_api(self):
        root = (self.root / "downloads").resolve()
        spec = model_spec(api.DEFAULT_TEXT_MODEL_ID)
        downloaded = root / spec["folder"]
        downloaded.mkdir(parents=True)
        for name in set(REQUIRED_FILES).union(file["path"] for file in spec["files"]):
            source = self.folder / name
            (downloaded / name).write_bytes(source.read_bytes() if source.exists() else b"fixture")
        marker = {"modelId": api.DEFAULT_TEXT_MODEL_ID, "verifiedChecksums": True,
                  **{key: spec[key] for key in ("name", "repo", "revision", "format")}}
        marker_path = downloaded / INSTALL_MARKER
        marker_path.write_text(json.dumps(marker), encoding="utf-8")
        extra = downloaded / "my-notes.txt"
        extra.write_text("Personal notes", encoding="utf-8")
        managed = self.registry.add(str(downloaded))

        with (
            patch.object(api, "TEXT_MODEL_ROOT", root),
            patch.object(api, "TEXT_MODEL_REGISTRY", self.registry),
            patch.object(api, "apple_silicon", return_value=False),
            patch.object(api.TEXT_GENERATION_WORKER, "close") as close_worker,
            ThreadingHTTPServer(("127.0.0.1", 0), api.Handler) as server,
        ):
            worker = threading.Thread(target=server.serve_forever, daemon=True)
            worker.start()
            base = f"http://127.0.0.1:{server.server_port}/api/text"

            def remove(model_id, **options):
                request = urllib.request.Request(f"{base}/models/remove",
                    data=json.dumps({"modelId": model_id, **options}).encode(),
                    headers={"Content-Type": "application/json"})
                with urllib.request.urlopen(request, timeout=5) as response:
                    return json.load(response)

            try:
                with urllib.request.urlopen(f"{base}/status", timeout=5) as response:
                    status = json.load(response)
                self.assertEqual({item["id"]: item["ownership"] for item in status["models"]},
                                 {self.model["id"]: "linked", managed["id"]: "managed"})
                original = next(item for item in status["recommendedModels"] if item["id"] == api.DEFAULT_TEXT_MODEL_ID)
                self.assertEqual(original["repairModelId"], managed["id"])
                with self.assertRaises(urllib.error.HTTPError) as refused:
                    remove(self.model["id"], action="remove-download")
                with refused.exception as response:
                    self.assertEqual(response.code, 400)
                    self.assertIn("could not verify this download", json.load(response)["error"])
                self.assertTrue((self.folder / "openvino_model.bin").is_file())
                marker_path.write_text(json.dumps({**marker, "revision": "0" * 40}), encoding="utf-8")
                with self.assertRaises(urllib.error.HTTPError) as mismatched:
                    remove(managed["id"], action="remove-download")
                with mismatched.exception as response:
                    self.assertEqual(response.code, 400)
                repair = urllib.request.Request(f"{base}/models/install",
                    data=json.dumps({"modelId": api.DEFAULT_TEXT_MODEL_ID, "repair": True}).encode(),
                    headers={"Content-Type": "application/json"})
                with self.assertRaises(urllib.error.HTTPError) as unverified_repair:
                    urllib.request.urlopen(repair, timeout=5)
                with unverified_repair.exception as response:
                    self.assertEqual(response.code, 400)
                    self.assertIn("own verified downloads", json.load(response)["error"])
                self.assertTrue((downloaded / "openvino_model.bin").is_file())
                marker_path.write_text(json.dumps(marker), encoding="utf-8")
                close_worker.reset_mock()
                deleted = remove(managed["id"], action="remove-download")
                close_worker.assert_called_once()
                self.assertEqual([item["id"] for item in deleted["models"]], [self.model["id"]])
                recommendation = next(item for item in deleted["recommendedModels"] if item["id"] == api.DEFAULT_TEXT_MODEL_ID)
                self.assertFalse(recommendation["installed"])
                self.assertEqual(list(downloaded.iterdir()), [extra])
                self.assertEqual(extra.read_text(encoding="utf-8"), "Personal notes")
                self.assertEqual(remove(self.model["id"])["models"], [])
                self.assertTrue(all((self.folder / name).is_file() for name in REQUIRED_FILES))
            finally:
                server.shutdown()
                worker.join(timeout=5)

    def test_openvino_repair_rebuilds_missing_tokenizer_at_the_registered_path(self):
        root = (self.root / "downloads").resolve()
        model_id = api.DEFAULT_TEXT_MODEL_ID
        spec = model_spec(model_id)
        folder = root / spec["folder"]
        folder.mkdir(parents=True)
        for name in set(REQUIRED_FILES).union(item["path"] for item in spec["files"]):
            source = self.folder / name
            (folder / name).write_bytes(source.read_bytes() if source.exists() else b"fixture")
        manifest = []
        for item in spec["files"]:
            data = (folder / item["path"]).read_bytes()
            manifest.append({"path": item["path"], "size": len(data), "algorithm": "sha256", "digest": hashlib.sha256(data).hexdigest()})
        spec = {**spec, "files": manifest}
        (folder / INSTALL_MARKER).write_text(json.dumps({"modelId": model_id, "verifiedChecksums": True,
            **{key: spec[key] for key in ("name", "repo", "revision", "format")}}), encoding="utf-8")
        registered = self.registry.add(str(folder))
        missing = "openvino_detokenizer.xml"
        (folder / missing).unlink()
        self.assertFalse(self.registry.snapshot()[-1]["installed"])
        finished = threading.Event()
        install = api.run_text_model_install
        fetch = Mock(side_effect=AssertionError("Verified OpenVINO files should be reused."))
        request_api = SimpleNamespace(Request=urllib.request.Request, urlopen=fetch)

        def complete(*args):
            try:
                install(*args)
            finally:
                finished.set()

        def convert(stage, _progress):
            for name in ("openvino_tokenizer.xml", "openvino_tokenizer.bin", missing, "openvino_detokenizer.bin"):
                (stage / name).write_bytes((self.folder / name).read_bytes())

        with (
            patch.object(api, "TEXT_MODEL_ROOT", root),
            patch.object(api, "TEXT_MODEL_REGISTRY", self.registry),
            patch.object(api, "apple_silicon", return_value=False),
            patch.object(api, "TEXT_MODEL_DOWNLOAD_PAUSE", None),
            patch.dict(api.TEXT_MODEL_INSTALL, {"id": None, "status": "idle"}, clear=True),
            patch.object(api, "run_text_model_install", side_effect=complete),
            patch.object(api.TEXT_GENERATION_WORKER, "close"),
            patch.object(download, "model_spec", return_value=spec),
            patch.object(download, "convert_tokenizers", side_effect=convert),
            patch.object(download, "urllib", SimpleNamespace(request=request_api)),
            ThreadingHTTPServer(("127.0.0.1", 0), api.Handler) as server,
        ):
            worker = threading.Thread(target=server.serve_forever, daemon=True)
            worker.start()
            try:
                request = urllib.request.Request(f"http://127.0.0.1:{server.server_port}/api/text/models/install",
                    data=json.dumps({"modelId": model_id, "repair": True}).encode(),
                    headers={"Content-Type": "application/json"})
                with urllib.request.urlopen(request, timeout=5) as response:
                    self.assertEqual(response.status, 202)
                    self.assertEqual(json.load(response)["modelInstall"]["operation"], "repair")
                self.assertTrue(finished.wait(5))
                self.assertEqual(api.TEXT_MODEL_INSTALL["status"], "complete", api.TEXT_MODEL_INSTALL.get("error"))
                self.assertEqual(api.TEXT_MODEL_INSTALL["phase"], "Repaired and verified.")
                self.assertEqual(api.TEXT_MODEL_INSTALL["timings"]["downloadedBytes"], 0)
                self.assertIn("registrationMs", api.TEXT_MODEL_INSTALL["timings"])
                fetch.assert_not_called()
                record = next(item for item in self.registry.snapshot() if item["id"] == registered["id"])
                self.assertEqual(record["path"], str(folder))
                self.assertTrue(record["installed"])
                self.assertTrue((folder / missing).is_file())
            finally:
                server.shutdown()
                worker.join(timeout=5)

    def test_gguf_publication_releases_loaded_weights_and_shared_companions_only(self):
        folder = self.root / "managed"
        unrelated = self.root / "managed-neighbor" / "another.gguf"
        registered = [
            {"id": "lang", "path": str(folder / "model.gguf")},
            {"id": "vision", "path": str(unrelated), "projectorPath": str(folder / "projector.gguf")},
            {"id": "draft-client", "path": str(unrelated)},
            {"id": "unrelated", "path": str(unrelated)},
        ]
        active = [{"modelId": model["id"]} for model in registered]
        active[2]["gguf"] = {"loadOptions": {"draftModelPath": str(folder / "draft.gguf")}}
        with (patch.object(api.TEXT_MODEL_REGISTRY, "snapshot", return_value=registered),
              patch.object(api.MODEL_DECK, "resident_models", return_value=active),
              patch.object(api.MODEL_DECK, "unload_model") as unload):
            api.release_text_models_using(folder)
        self.assertEqual([call.args[0] for call in unload.call_args_list], ["lang", "vision", "draft-client"])

    def test_pause_is_job_scoped_and_finishes_before_resume_or_local_install(self):
        downloading = threading.Event()
        allow_pause = threading.Event()
        preparing = threading.Event()
        allow_install = threading.Event()
        pauses = []

        def install(_model, _root, progress, *, pause, repair=False, timings, before_publish=None):
            self.assertFalse(repair)
            self.assertIsNone(before_publish)
            pauses.append(pause)
            if len(pauses) == 1:
                timings.downloaded_bytes = 12
                timings.transfer_total_bytes = 60
                timings.transfer_file_bytes = {"model.bin": 24}
                progress("Downloading model weights…")
                downloading.set()
                if not allow_pause.wait(5):
                    raise RuntimeError("The pause fixture did not release.")
                check_download_pause(pause)
                raise AssertionError("The first install should be paused.")
            progress(PREPARING_MODEL_FILES)
            preparing.set()
            if not allow_install.wait(5):
                raise RuntimeError("The install fixture did not release.")
            return self.folder

        def await_status(expected):
            deadline = time.monotonic() + 5
            while time.monotonic() < deadline:
                with api.TEXT_MODEL_INSTALL_LOCK:
                    if api.TEXT_MODEL_INSTALL["status"] == expected:
                        return
                time.sleep(0.01)
            self.fail(f"Expected the download to reach {expected}.")

        with ThreadingHTTPServer(("127.0.0.1", 0), api.Handler) as server:
            serving = threading.Thread(target=server.serve_forever, daemon=True)
            serving.start()
            base = f"http://127.0.0.1:{server.server_port}/api/text/models/install"

            def post(payload, suffix=""):
                request = urllib.request.Request(base + suffix, data=json.dumps(payload).encode(),
                                                 headers={"Content-Type": "application/json"})
                try:
                    with urllib.request.urlopen(request, timeout=5) as response:
                        return response.status, json.load(response)
                except urllib.error.HTTPError as error:
                    with error:
                        return error.code, json.load(error)

            with (patch.object(api, "TEXT_MODEL_REGISTRY", self.registry),
                  patch.object(self.registry, "add", return_value=self.model) as register,
                  patch.object(api, "TEXT_MODEL_ROOT", self.root),
                  patch.object(api, "apple_silicon", return_value=False),
                  patch.object(api, "TEXT_MODEL_DOWNLOAD_PAUSE", None),
                  patch.object(api, "model_download_free_bytes", return_value=0) as free_bytes,
                  patch.object(api, "install_text_model", side_effect=install),
                  patch.object(api.MODEL_DECK, "close_all") as unload,
                  patch.dict(api.TEXT_MODEL_INSTALL, {"id": None, "status": "idle", "phase": None, "error": None}, clear=True)):
                try:
                    model = {"modelId": api.DEFAULT_TEXT_MODEL_ID}
                    destination = self.root / api.text_model_catalog()[api.DEFAULT_TEXT_MODEL_ID]["folder"]
                    destination.mkdir()
                    notes = destination / "local-model-notes.txt"
                    notes.write_text("Keep this", encoding="utf-8")
                    code, conflict = post(model)
                    self.assertEqual(code, 400)
                    self.assertIn("already contains local files", conflict["error"])
                    self.assertEqual(api.TEXT_MODEL_INSTALL["status"], "idle")
                    self.assertEqual(notes.read_text(encoding="utf-8"), "Keep this")
                    destination.rename(self.root / "local-model-files")
                    code, space_error = post(model)
                    self.assertEqual(code, 400)
                    self.assertIn("Free another", space_error["error"])
                    self.assertEqual(api.TEXT_MODEL_INSTALL["status"], "idle")
                    self.assertFalse(downloading.is_set())
                    unload.assert_not_called()
                    recommended = next(entry for entry in api.text_runtime_snapshot()["recommendedModels"]
                                       if entry["id"] == api.DEFAULT_TEXT_MODEL_ID)
                    self.assertEqual(recommended["spaceShortfallBytes"], recommended["minimumFreeBytes"])
                    free_bytes.return_value = recommended["minimumFreeBytes"]
                    code, initial = post(model)
                    self.assertEqual(code, 202)
                    self.assertTrue(downloading.wait(5))
                    first = initial["modelInstall"]["id"]
                    self.assertEqual(post({"jobId": "older-job"}, "/pause")[1]["modelInstall"]["status"], "downloading")
                    pausing = post({"jobId": first}, "/pause")[1]["modelInstall"]
                    self.assertEqual(pausing["status"], "pausing")
                    self.assertEqual(pausing["transferProgress"], {"receivedBytes": 24, "totalBytes": 60})
                    self.assertEqual(post(model)[0], 400)
                    register.assert_not_called()
                    allow_pause.set()
                    await_status("paused")
                    self.assertEqual(api.TEXT_MODEL_INSTALL["timings"]["downloadedBytes"], 12)
                    self.assertFalse(api.text_model_install_running())
                    register.assert_not_called()

                    code, resumed = post(model)
                    self.assertEqual(code, 202)
                    self.assertTrue(preparing.wait(5))
                    second = resumed["modelInstall"]["id"]
                    self.assertNotEqual(first, second)
                    self.assertEqual(post({"jobId": second}, "/pause")[1]["modelInstall"]["status"], "preparing")
                    self.assertFalse(pauses[-1].is_set())
                    allow_install.set()
                    await_status("complete")
                    self.assertEqual(api.TEXT_MODEL_INSTALL["timings"]["downloadedBytes"], 0)
                    register.assert_called_once()
                finally:
                    allow_pause.set()
                    allow_install.set()
                    server.shutdown()
                    serving.join(5)

    def test_simultaneous_chat_image_uploads_share_one_file_without_blocking_stop(self):
        image = io.BytesIO()
        Image.new("RGB", (16, 16), "green").save(image, format="PNG")
        data = "data:image/png;base64," + base64.b64encode(image.getvalue()).decode("ascii")
        both_decoding = threading.Barrier(3, timeout=5)
        resume_decode = threading.Event()
        cancel = threading.Event()
        decode = api.decode_flux_reference_image

        def decode_together(value):
            both_decoding.wait()
            if not resume_decode.wait(timeout=7):
                raise TimeoutError("Timed out waiting for Stop.")
            return decode(value)

        with ThreadingHTTPServer(("127.0.0.1", 0), api.Handler) as server:
            worker = threading.Thread(target=server.serve_forever, daemon=True)
            worker.start()
            base = f"http://127.0.0.1:{server.server_port}/api/text"

            def post(endpoint, payload):
                request = urllib.request.Request(f"{base}/{endpoint}", data=json.dumps(payload).encode(),
                                                 headers={"Content-Type": "application/json"})
                try:
                    with urllib.request.urlopen(request, timeout=5) as response:
                        return response.status, json.load(response)
                except urllib.error.HTTPError as error:
                    with error:
                        return error.code, json.load(error)

            try:
                with (
                    patch.object(api, "DATA_DIR", self.root),
                    patch.object(api, "decode_flux_reference_image", side_effect=decode_together),
                    patch.dict(api.TEXT_JOB, {"id": "attach-running", "threadId": "text-thread-attach", "status": "running"}),
                    patch.object(api, "TEXT_CANCEL_EVENT", cancel),
                    patch.object(api.TEXT_GENERATION_WORKER, "request_stop") as request_stop,
                    patch.object(api.INTEL_MEDIA, "interrupt"),
                    ThreadPoolExecutor(max_workers=2) as uploads,
                ):
                    first = uploads.submit(post, "images", {"image": data})
                    second = uploads.submit(post, "images", {"image": data})
                    try:
                        both_decoding.wait()
                        status, receipt = post("stop", {"requestId": "attach-running", "threadId": "text-thread-attach"})
                        self.assertEqual(status, 202, receipt)
                        self.assertTrue(cancel.is_set())
                        request_stop.assert_called_once_with(cancel)
                    finally:
                        resume_decode.set()
                    responses = [first.result(), second.result()]
                    self.assertEqual([status for status, _ in responses], [201, 201], responses)
                    name = responses[0][1]["image"]
                    self.assertEqual(responses[1][1]["image"], name)
                    with Image.open(api.chat_image_path(name)) as stored:
                        self.assertEqual(stored.size, (16, 16))
                        self.assertEqual(stored.getpixel((0, 0)), (0, 128, 0))
                    self.assertEqual(list((self.root / "references").iterdir()), [self.root / "references" / name])
            finally:
                server.shutdown()
                worker.join(timeout=5)

    def test_document_extraction_does_not_block_stop(self):
        extracting = threading.Event()
        resume_extraction = threading.Event()
        cancel = threading.Event()
        read_parts = chat_documents._document_parts
        name = "Étage & 北 notes.txt"
        note = b"Review the glaze under daylight."
        identity = {"requestId": "document-running", "threadId": "text-thread-document", "jobOnly": True}

        def read_later(data, suffix):
            extracting.set()
            if not resume_extraction.wait(8):
                raise TimeoutError("Timed out waiting for Stop.")
            return read_parts(data, suffix)

        with ThreadingHTTPServer(("127.0.0.1", 0), api.Handler) as server:
            worker = threading.Thread(target=server.serve_forever, daemon=True)
            worker.start()

            def post(endpoint, payload, headers=None):
                url = f"http://127.0.0.1:{server.server_port}/api/text/{endpoint}"
                if headers is None:
                    payload = json.dumps(payload).encode()
                    headers = {"Content-Type": "application/json"}
                request = urllib.request.Request(url, data=payload, headers=headers)
                with urllib.request.urlopen(request, timeout=5) as response:
                    return response.status, json.load(response)

            try:
                with (
                    patch.object(api, "DATA_DIR", self.root),
                    patch.object(chat_documents, "_document_parts", side_effect=read_later),
                    patch.dict(api.TEXT_JOB, {"id": identity["requestId"], "threadId": identity["threadId"], "status": "running"}),
                    patch.object(api, "TEXT_CANCEL_EVENT", cancel),
                    patch.object(api.TEXT_GENERATION_WORKER, "request_stop") as request_stop,
                    patch.object(api.INTEL_MEDIA, "interrupt"),
                    ThreadPoolExecutor(max_workers=1) as uploads,
                ):
                    headers = {"Content-Type": "application/octet-stream",
                               "X-Fern-Document-Name": urllib.parse.quote(name)}
                    attached = uploads.submit(post, "documents", note, headers)
                    try:
                        self.assertTrue(extracting.wait(5))
                        status, receipt = post("stop", identity)
                        self.assertEqual(status, 202, receipt)
                        self.assertTrue(cancel.is_set())
                        request_stop.assert_called_once_with(cancel)
                        self.assertFalse(attached.done())
                    finally:
                        resume_extraction.set()
                    status, result = attached.result()
                    self.assertEqual(status, 201, result)
                    document = result["document"]
                    self.assertEqual(document["name"], name)
                    self.assertEqual(document["bytes"], len(note))
                    self.assertTrue((self.root / "chat-documents" / (document["id"] + ".json")).is_file())

                    legacy = {"name": name, "content": base64.b64encode(note).decode("ascii")}
                    self.assertEqual(post("documents", legacy), (201, result))
                    with patch.object(api, "MAX_DOCUMENT_BYTES", len(note) - 1):
                        with self.assertRaises(urllib.error.HTTPError) as oversized:
                            post("documents", note, headers)
                    self.assertEqual(oversized.exception.code, 400)
                    with oversized.exception as response:
                        self.assertIn("20 MB", json.load(response)["error"])
            finally:
                server.shutdown()
                worker.join(timeout=5)

    def test_chat_image_admitted_before_local_reset_cannot_publish_after_it(self):
        revision = api.CHAT_ATTACHMENT_STORAGE_REVISION
        with (
            patch.object(api, "DATA_DIR", self.root),
            patch.object(api, "decode_flux_reference_image", return_value=Image.new("RGB", (16, 16), "green")),
            patch.object(api, "CHAT_ATTACHMENT_STORAGE_REVISION", revision + 1),
            self.assertRaisesRegex(ValueError, "Local data was cleared"),
        ):
            api.store_chat_image("fixture", revision)
        self.assertFalse((self.root / "references").exists())

    def test_chat_document_admitted_before_local_reset_cannot_publish_after_it(self):
        revision = api.CHAT_ATTACHMENT_STORAGE_REVISION
        directory = self.root / "chat-documents"
        content = base64.b64encode(b"Review the glaze under daylight.").decode("ascii")
        with (
            patch.object(api, "CHAT_ATTACHMENT_STORAGE_REVISION", revision + 1),
            self.assertRaisesRegex(ValueError, "Local data was cleared. Attach the document again."),
        ):
            api.store_document(directory, "Notes.txt", content, storage_guard=api.publish_chat_attachment(revision, "document"))
        self.assertFalse(directory.exists())

    def test_subprocess_reuse_switch_and_interrupt(self):
        script = self.root / 'fake_worker.py'
        script.write_text('''import sys,json,time
for line in sys.stdin:
    request=json.loads(line)
    print('FERN_TEXT_EVENT:'+json.dumps({'type':'phase','text':'ready'}),flush=True)
    if request.get('block'): time.sleep(60)
    print('FERN_TEXT_EVENT:'+json.dumps({'type':'result','text':'ok'}),flush=True)
''')
        worker = TextGenerationProcess()
        started = threading.Event()
        def generate(device='GPU', block=False):
            return worker.generate(model_path=str(self.folder), device=device, command=[sys.executable, '-u', str(script)], request={'block':block}, cwd=self.root, env=dict(os.environ), on_token=lambda _: None, on_phase=lambda _: started.set())
        try:
            self.assertEqual(generate()['text'], 'ok')
            first = worker._process
            generate()
            self.assertIs(worker._process, first)
            generate('CPU')
            self.assertIsNot(worker._process, first)
            self.assertIsNotNone(first.poll())
            started.clear()
            with ThreadPoolExecutor(1) as pool:
                request = pool.submit(generate, 'CPU', True)
                self.assertTrue(started.wait(5))
                worker.interrupt()
                with self.assertRaises((RuntimeError, OSError)):
                    request.result(timeout=8)
            self.assertEqual(generate()['text'], 'ok')
        finally:
            worker.close()

    def test_worker_exit_with_memory_failure_retains_tokens_and_allows_a_fresh_request(self):
        script = self.root / "memory_worker.py"
        script.write_text(
            "import json, sys\n"
            "request = json.loads(sys.stdin.readline())\n"
            "def emit(**event): print('FERN_TEXT_EVENT:' + json.dumps(event), flush=True)\n"
            "if request['fail']:\n"
            "    emit(type='token', text='A partial answer')\n"
            "    print('OpenVINO: CL_MEM_OBJECT_ALLOCATION_FAILURE', flush=True)\n"
            "    sys.exit(1)\n"
            "emit(type='result', text='Recovered')\n",
            encoding="utf-8",
        )
        worker = TextGenerationProcess()
        tokens = []

        def generate(fail):
            return worker.generate(model_path=str(self.folder), device="GPU", command=[sys.executable, "-u", str(script)],
                                   request={"fail": fail}, cwd=self.root, env=dict(os.environ),
                                   on_token=tokens.append, on_phase=lambda _: None)

        try:
            with self.assertRaises(TextWorkerError) as error:
                generate(True)
            self.assertEqual(error.exception.code, "out-of-memory")
            self.assertEqual(tokens, ["A partial answer"])
            self.assertEqual(generate(False)["text"], "Recovered")
        finally:
            worker.close()

    def test_stream_stop_preserves_worker_and_falls_back_for_a_stall(self):
        script = self.root / "cancellable_worker.py"
        script.write_text('''import json, sys, time
def emit(kind, **fields):
    print("FERN_TEXT_EVENT:" + json.dumps({"type": kind, **fields}), flush=True)
for line in sys.stdin:
    mode = json.loads(line).get("mode")
    if mode in ("cancel", "stall", "prefill"):
        if mode != "prefill":
            emit("cancellable")
        emit("phase", text="ready to cancel")
        if mode != "cancel":
            time.sleep(60)
        else:
            assert json.loads(sys.stdin.readline()) == {"op": "cancel"}
            emit("token", text="Ignore this late token.")
            emit("cancelled")
            continue
    if mode == "after-stop":
        time.sleep(1.1)
    emit("result", text="ok")
''')
        worker = TextGenerationProcess()
        ready = threading.Event()
        tokens = []

        def generate(mode, cancel_event=None):
            return worker.generate(
                model_path=str(self.folder), device="GPU", command=[sys.executable, "-u", str(script)],
                request={"mode": mode}, cwd=self.root, env=dict(os.environ), cancel_event=cancel_event,
                on_token=tokens.append, on_phase=lambda phase: ready.set() if phase == "ready to cancel" else None,
            )

        try:
            self.assertEqual(generate("warmup")["text"], "ok")
            first = worker._process
            with ThreadPoolExecutor(1) as pool:
                for mode, error in (("cancel", InterruptedError), ("stall", RuntimeError), ("prefill", RuntimeError)):
                    ready.clear()
                    cancel = threading.Event()
                    future = pool.submit(generate, mode, cancel)
                    try:
                        self.assertTrue(ready.wait(5))
                        worker.request_stop(threading.Event())
                        self.assertFalse(future.done())
                        cancel.set()
                        worker.request_stop(cancel)
                        worker.request_stop(cancel)
                        with self.assertRaises(error):
                            future.result(timeout=6)
                    finally:
                        if not future.done():
                            worker.interrupt()
                    if mode == "cancel":
                        self.assertEqual(generate("after-stop")["text"], "ok")
                        self.assertIs(worker._process, first)
                        self.assertEqual(tokens, [])
            self.assertIsNotNone(first.poll())
            self.assertEqual(generate("next")["text"], "ok")
            self.assertIsNot(worker._process, first)
        finally:
            worker.close()

    def test_corrupt_registry_is_not_silently_overwritten(self):
        self.registry.path.write_text('broken')
        with self.assertRaisesRegex(ValueError, "preserved"):
            self.registry.add(str(self.folder))
        self.assertEqual(self.registry.path.read_text(), 'broken')

    def test_cancel_before_worker_launch(self):
        event = threading.Event()
        event.set()
        worker = TextGenerationProcess()
        self.addCleanup(worker.close)
        args = dict(device="GPU", command=[], request={}, cwd=self.root, env={}, on_token=lambda _: None,
                    on_phase=lambda _: None, cancel_event=event)
        with patch('text_generation_process.subprocess.Popen') as launch:
            with self.assertRaises(InterruptedError):
                worker.generate(model_path=str(self.folder), **args)
            event.clear()
            with patch("text_generation_process.validate_model_files", side_effect=lambda _: event.set()):
                with self.assertRaises(InterruptedError):
                    worker.generate(model_path=str(self.root / "chat.gguf"), **args)
            launch.assert_not_called()

    def test_stop_between_worker_launch_and_request_releases_the_child(self):
        worker = TextGenerationProcess()
        self.addCleanup(worker.close)
        stop = threading.Event()
        started = []

        def stop_at_start(_phase):
            started.append(worker._process)
            stop.set()
            worker.request_stop(stop)

        args = dict(model_path=str(self.folder), device="GPU", request={}, cwd=self.root, env=dict(os.environ),
                    command=[sys.executable, "-u", "-c", "import sys; sys.stdin.readline()"], on_token=lambda _: None)
        with self.assertRaises(InterruptedError):
            worker.generate(**args, on_phase=stop_at_start, cancel_event=stop)

        child, = started
        self.assertIsNotNone(child.poll())
        self.assertIsNone(worker._process)

    def test_stop_during_validation_keeps_a_resident_workers_idle_timer(self):
        worker = TextGenerationProcess()
        self.addCleanup(worker.close)
        worker.set_idle_ttl(60)
        stop = threading.Event()
        script = (
            "import sys\n"
            "for request in sys.stdin:\n"
            "    print('FERN_TEXT_EVENT:{\"type\":\"residency\",\"model\":{\"backend\":\"cpu\",\"device\":\"CPU\"}}', flush=True)\n"
            "    print('FERN_TEXT_EVENT:{\"type\":\"result\",\"text\":\"ready\"}', flush=True)\n"
        )
        args = dict(model_path=str(self.root / "chat.gguf"), device="CPU", request={"modelId": self.model["id"]},
                    cwd=self.root, env=dict(os.environ), command=[sys.executable, "-u", "-c", script],
                    on_token=lambda _: None, on_phase=lambda _: None)
        with patch("text_generation_process.validate_model_files") as validate:
            self.assertEqual(worker.generate(**args)["text"], "ready")
            resident = worker._process
            idle_timer = worker._idle_timer
            self.assertIsNotNone(idle_timer)
            validate.side_effect = lambda _: stop.set()
            with self.assertRaises(InterruptedError):
                worker.generate(**args, cancel_event=stop)
            self.assertIs(worker._idle_timer, idle_timer)
            self.assertIs(worker._process, resident)
            self.assertEqual(worker.resident_model()["modelId"], self.model["id"])

    def test_eof_after_stop_preserves_partial_output(self):
        event = threading.Event()
        def terminate(**kwargs):
            api.append_text_event("cancel-test", token="partial output")
            event.set()
            raise RuntimeError("The text worker exited before returning a result.")
        with patch.object(api, 'TEXT_MODEL_REGISTRY', self.registry), patch.object(api.TEXT_GENERATION_WORKER, 'generate', side_effect=terminate), patch.object(api.GENERATION_WORKER, 'close'), patch.object(api.QWEN_GENERATION_WORKER, 'close'), patch.object(api.TTS_GENERATION_WORKER, 'close'), patch.object(api.flux2, 'release_pipeline'), patch.dict(api.TEXT_JOB, {'id': 'cancel-test', 'status': 'running', 'partialText': ''}, clear=True):
            api.run_text_generation({'modelId': self.model['id'], 'device': 'AUTO'}, 'cancel-test', event)
            self.assertEqual(api.TEXT_JOB['status'], 'stopped')
            self.assertEqual(api.TEXT_JOB['partialText'], 'partial output')
            self.assertIsNone(api.TEXT_JOB['error'])
            self.assertIsNone(api.TEXT_JOB['failureDiagnostics'])

    def test_text_failure_keeps_the_structured_stage_after_worker_logs(self):
        script = self.root / "failing_worker.py"
        script.write_text(
            "import json, sys\n"
            "def emit(**event): print('FERN_TEXT_EVENT:' + json.dumps(event), flush=True)\n"
            "sys.stdin.readline()\n"
            "emit(type='runtime', backend='openvino', device='GPU')\n"
            "emit(type='phase', stage='loading-model', text='Loading the OpenVINO model…')\n"
            "print('Private runtime log: /local/model.xml', flush=True)\n"
            "emit(type='error', error='Could not allocate GPU memory.', traceback='Private traceback')\n",
            encoding="utf-8",
        )
        worker = TextGenerationProcess()

        def load_worker(**kwargs):
            return worker.generate(**{**kwargs, "command": [sys.executable, "-X", "utf8", str(script)]})

        try:
            with (patch.object(api, "TEXT_MODEL_REGISTRY", self.registry),
                  patch.object(api.TEXT_GENERATION_WORKER, "generate", side_effect=load_worker),
                  patch.object(api, "append_text_event", wraps=api.append_text_event) as events,
                  patch.object(api.flux2, "release_pipeline"),
                  patch.dict(api.TEXT_JOB, {"id": "failure-test", "status": "running"}, clear=True)):
                api.run_text_generation({"modelId": self.model["id"], "device": "AUTO"}, "failure-test", threading.Event())
                job = api.text_job_snapshot()
                self.assertEqual(job["status"], "failed")
                self.assertEqual(job["error"], "Could not allocate GPU memory.")
                self.assertEqual(job["failureDiagnostics"], {
                    "stage": "loading-model", "runtime": "openvino", "backend": "openvino",
                    "requestedDevice": "AUTO", "device": "GPU",
                })
                self.assertEqual([event.kwargs["phase"] for event in events.call_args_list if "phase" in event.kwargs], [
                    "Starting the text worker…", "Loading the OpenVINO model…",
                ])
        finally:
            worker.close()

    def test_auto_never_falls_back_to_cpu(self):
        import types
        with patch.dict(sys.modules, {'openvino': types.SimpleNamespace(Core=lambda: types.SimpleNamespace(available_devices=['CPU']))}):
            with self.assertRaisesRegex(TextGpuUnavailable, "Choose CPU explicitly") as automatic:
                resolve_text_device('AUTO')
            self.assertEqual(text_runtime_error_code(automatic.exception), GPU_UNAVAILABLE)
            with self.assertRaisesRegex(TextGpuUnavailable, "OpenVINO GPU device is not available"):
                resolve_text_device('GPU')
            self.assertEqual(resolve_text_device('CPU'), 'CPU')

    def test_unavailable_documents_fail_the_reply_before_starting_inference(self):
        directory = self.root / "chat-documents"
        present = api.store_document(directory, "Notes.txt", base64.b64encode(b"Meet on Monday.").decode("ascii"))
        missing_ids = ["doc-" + suffix * 64 for suffix in ("a", "b")]
        with (
            patch.object(api, "DATA_DIR", self.root),
            patch.object(api, "TEXT_MODEL_REGISTRY", self.registry),
            patch.object(api.TEXT_GENERATION_WORKER, "generate") as generate,
            patch.dict(api.TEXT_JOB, {"id": "missing-documents", "status": "running", "partialText": ""}, clear=True),
        ):
            api.run_text_generation({
                "modelId": self.model["id"], "device": "CPU", "contextSize": 4096,
                "messages": [{"role": "user", "content": "When should I go?"}],
                "documentIds": [present["id"], *missing_ids],
            }, "missing-documents", threading.Event())
            job = api.text_job_snapshot()
            self.assertEqual(job["status"], "failed")
            self.assertEqual(job["unavailableDocumentIds"], missing_ids)
            self.assertEqual(job["failureDiagnostics"]["stage"], "finding-documents")
            generate.assert_not_called()

    def test_stop_during_document_lookup_skips_remaining_passages(self):
        directory = self.root / "chat-documents"
        document = api.store_document(directory, "Warehouse.txt", b"Warehouse badge notes. " * 500)
        cancel = threading.Event()
        original_terms = chat_documents._terms
        scanned_passages = 0

        def stop_while_ranking(text):
            nonlocal scanned_passages
            if len(text) > 100:
                scanned_passages += 1
                cancel.set()
            return original_terms(text)

        with (
            patch.object(api, "DATA_DIR", self.root),
            patch.object(api, "TEXT_MODEL_REGISTRY", self.registry),
            patch.object(api.TEXT_GENERATION_WORKER, "generate") as generate,
            patch.object(chat_documents, "_terms", side_effect=stop_while_ranking),
            patch.dict(api.TEXT_JOB, {"id": "document-stop", "status": "running", "partialText": ""}, clear=True),
        ):
            api.run_text_generation({
                "modelId": self.model["id"], "device": "CPU", "contextSize": 1024,
                "messages": [{"role": "user", "content": "Find the warehouse badge."}],
                "documentIds": [document["id"]],
            }, "document-stop", cancel)
            job = api.text_job_snapshot()
            self.assertEqual(job["status"], "stopped")
            self.assertIsNone(job["error"])
            self.assertEqual(scanned_passages, 1)
            generate.assert_not_called()

    def test_reply_records_documents_left_out_after_passages_are_fitted(self):
        directory = self.root / "chat-documents"
        first = api.store_document(directory, "Schedule.txt", b"The atlas workshop begins at noon.")
        second = api.store_document(directory, "Schedule.txt", b"The dispatch workshop begins at two.")
        payload = {
            "modelId": self.model["id"], "device": "CPU", "contextSize": 1024,
            "messages": [{"role": "user", "content": "When does the workshop start?"}],
            "documentIds": [first["id"], second["id"]],
            "maxNewTokens": 128, "seed": 1, "temperature": 0, "topP": 0.9,
        }

        def generate(**kwargs):
            request = kwargs["request"]
            passages = request["documentPassages"]
            self.assertEqual({passage["documentId"] for passage in passages}, {first["id"], second["id"]})
            _, sources, _ = chat_documents.add_document_context(
                request["messages"], passages, input_budget, lambda turns: len(turns[-1]["content"]), chars_per_unit=1,
            )
            return {"text": "Here is the schedule.", "documentSources": sources}

        with (patch.object(api, "DATA_DIR", self.root),
              patch.object(api, "TEXT_MODEL_REGISTRY", self.registry),
              patch.object(api.TEXT_GENERATION_WORKER, "generate", side_effect=generate)):
            for input_budget, expected_sources in ((420, [first["id"]]), (1024, [first["id"], second["id"]])):
                with (self.subTest(input_budget=input_budget),
                      patch.dict(api.TEXT_JOB, {"id": "coverage", "status": "running", "partialText": ""}, clear=True)):
                    api.run_text_generation(payload, "coverage", threading.Event())
                    job = api.text_job_snapshot()
                    self.assertEqual(job["status"], "complete", job.get("error"))
                    self.assertEqual([source["reference"]["documentId"] for source in job["result"]["documentSources"]], expected_sources)
                    self.assertEqual(job["result"].get("omittedDocumentNames"),
                                     ["Schedule.txt"] if len(expected_sources) == 1 else None)

    def test_chat_image_tool_returns_an_artifact_to_the_same_text_worker(self):
        event = threading.Event()
        call = {"id": "image-call", "type": "function", "function": {"name": "generate_image", "arguments": '{"prompt":"red teapot"}'}}
        image = {"name": "teapot.png", "width": 512, "height": 512}
        image_settings = {"width": 768, "height": 512, "steps": 6, "guidance": 1, "seed": 19}
        metrics = {"device": "GPU", "text": "", "outputTokens": 8, "inputTokens": 12, "generationSeconds": 0.3}
        initial_context = {"size": 4096, "compactedMessages": 0, "imageNames": ["selected.png"]}
        review_context = {"size": 4096, "compactedMessages": 0, "imageNames": ["teapot.png"]}
        with patch.object(api, 'TEXT_MODEL_REGISTRY', self.registry), \
             patch.object(api.TEXT_GENERATION_WORKER, 'generate', side_effect=[
                 {**metrics, "toolCalls": [call], "context": initial_context},
                 {**metrics, "text": "The image is ready.", "context": review_context},
             ]) as reply, patch.object(api.TEXT_GENERATION_WORKER, 'close') as close_text, \
             patch.object(api.GENERATION_WORKER, 'close') as close_image, \
             patch.object(api, 'generate_chat_image', return_value=image) as generate_image, \
             patch.dict(api.TEXT_JOB, {'id': 'test-tool', 'status': 'running', 'partialText': ''}, clear=True):
            api.run_text_generation({
                "modelId": self.model["id"], "device": "AUTO", "imageModel": "4b-lora", "imageSettings": image_settings,
                "threadId": "text-thread-test", "selectedImageName": "selected.png",
                "unavailableImageNames": ["missing.png", "missing.png", "selected.png"],
                "messages": [
                    {"role": "user", "content": "Earlier image.", "imagePath": str(self.root / "older.png")},
                    {"role": "assistant", "content": "Earlier response."},
                    {"role": "user", "content": "Draw a teapot.", "imagePath": str(self.root / "selected.png")},
                ],
                "maxNewTokens": 512, "seed": 1, "temperature": 0, "topP": 0.9,
            }, "test-tool", event)
            self.assertEqual(api.TEXT_JOB["status"], "complete")
            self.assertEqual(api.TEXT_JOB["image"], image)
            self.assertEqual(api.TEXT_JOB["partialText"], "")
            generate_image.assert_called_once_with("4b-lora", "red teapot", "text-thread-test", "test-tool", event, image_settings,
                                                   message_image=str(self.root / "selected.png"), on_image=ANY)
            self.assertEqual(len(reply.call_args_list), 1)
            first = reply.call_args_list[0].kwargs["request"]
            self.assertEqual(first["tools"][0]["function"]["name"], "generate_image")
            self.assertFalse(api.TEXT_JOB["result"].get("visionChecked", False))
            self.assertNotIn("selectedImageName", first)
            self.assertNotIn("unavailableImageNames", first)
            close_text.assert_not_called()
            close_image.assert_not_called()

    def test_saved_chat_image_survives_restart_and_can_be_inspected_without_rendering(self):
        (self.root / "poster.png").write_bytes(b"fixture artifact")
        image = {"name": "poster.png", "width": 512, "height": 512, "modelLabel": "Klein 4B", "prompt": "Red circle"}
        thread_id = "text-thread-poster"
        metadata = {**image, "source": "chat", "threadId": thread_id, "chatJobId": "original"}
        vision_model = {**self.model, "supportsVision": True, "format": "gguf", "maxContextSize": 65536}
        with patch.object(api, "OUTPUTS", self.root), \
             patch.object(self.registry, "snapshot", return_value=[vision_model]), \
             patch.object(api, "TEXT_MODEL_REGISTRY", self.registry), \
             patch.object(api, "gguf_runtime_supported", return_value=True), \
             patch.object(api, "_model_runtime_readiness", return_value={"runtimeReady": True, "runtimeBackend": "vulkan", "runtimeLabel": "Vulkan", "runtimeMissingReason": None}), \
             patch.object(api.gallery_store, "get_image_metadata", return_value=metadata), \
             patch.object(api.gallery_store, "metadata_snapshot", return_value={"poster.png": metadata}), \
             patch.object(api.TEXT_GENERATION_WORKER, "generate", return_value={"text": "A red circle."}) as inspect, \
             patch.object(api, "generate_chat_image") as render, \
             patch.dict(api.TEXT_JOB, {"id": "inspection", "status": "running"}, clear=True):
            self.assertEqual(api.recover_chat_images(thread_id, "original"), [image])
            self.assertEqual(api.recover_chat_images("text-thread-other", "original"), [])
            attempt = {"threadId": thread_id, "image": "poster.png", "modelId": self.model["id"]}
            with self.assertRaisesRegex(ValueError, "saved image from this conversation"):
                api.prepare_image_inspection({**attempt, "threadId": "text-thread-other"})
            loading = {"contextSize": 12_288, "loadOptions": {"flashAttention": "off", "promptBatch": 1024}}
            with self.assertRaisesRegex(ValueError, "Prompt batch size"):
                api.prepare_image_inspection({**attempt, "contextSize": 1024, "loadOptions": {"promptBatch": 2048}})
            generation = api.prepare_image_inspection({**attempt, **loading, "threadId": "text-thread-fork", "imageThreadId": thread_id})
            self.assertEqual(generation["threadId"], "text-thread-fork")
            api.run_text_generation(generation, "inspection", threading.Event())
            self.assertEqual(api.TEXT_JOB["status"], "complete")
            self.assertTrue(api.TEXT_JOB["result"]["visionChecked"])
            self.assertEqual(inspect.call_args.kwargs["request"]["messages"][0]["imagePath"], str(self.root.resolve() / "poster.png"))
            self.assertEqual({key: inspect.call_args.kwargs["request"][key] for key in loading}, loading)
            self.assertNotIn("tools", inspect.call_args.kwargs["request"])
            render.assert_not_called()
            self.assertEqual(len(list(self.root.glob("*.png"))), 1)

    def test_http_admission_and_role_validation(self):
        server = ThreadingHTTPServer(('127.0.0.1', 0), api.Handler)
        serving = threading.Thread(target=server.serve_forever, daemon=True)
        serving.start()
        def post(messages, request_id, path='/api/text/generate', *, expected_error=None, expected_code=None, **extra):
            data = {'requestId': request_id, 'threadId': 'text-thread-test', 'modelId': self.model['id'], 'messages': messages}
            data.update(extra)
            request = urllib.request.Request(f'http://127.0.0.1:{server.server_port}{path}', data=json.dumps(data).encode(), headers={'Content-Type': 'application/json'})
            try:
                with urllib.request.urlopen(request) as response:
                    return response.status
            except urllib.error.HTTPError as error:
                if expected_error is not None or expected_code is not None:
                    receipt = json.load(error)
                    if expected_error is not None:
                        self.assertEqual(receipt["error"], expected_error)
                    if expected_code is not None:
                        self.assertEqual(receipt["errorCode"], expected_code)
                return error.code
        try:
            with patch.object(api, 'DATA_DIR', self.root), patch.object(api, 'TEXT_MODEL_REGISTRY', self.registry), patch.object(api, 'run_text_generation') as generate, patch.object(api, 'text_runtime_snapshot', return_value={}), patch.object(api, 'start_qwen_turbo_setup') as start_qwen_setup, patch.dict(api.TEXT_JOB, {'status': 'idle'}, clear=True), patch.dict(api.TTS_JOB, {'status': 'idle'}), patch.dict(api.FLUX_JOB, {'status': 'idle', 'output': None}), patch.dict(api.QWEN_JOB, {'status': 'idle'}):
                gguf_model = {**self.model, "format": "gguf", "maxContextSize": 65_536, "installed": True,
                              "supportsTools": True, "supportsVision": True}
                long_turn = {"role": "user", "content": "long input " * 2_000}
                history = [{"role": role, "content": "History"} for role in ("user", "assistant")]
                with (
                    patch.object(self.registry, "snapshot", return_value=[gguf_model]),
                    patch.object(api, "gguf_runtime_supported", return_value=True),
                    patch.object(api, "start_text_job", return_value=None) as start,
                ):
                    self.assertEqual(post(history * 160 + [long_turn], "long-gguf", contextSize=24_789, maxNewTokens=15_100), 202)
                    payload = start.call_args.args[0]
                    self.assertEqual(payload["contextSize"], 24_789)
                    self.assertEqual(payload["maxNewTokens"], 15_100)
                    self.assertEqual(payload["messages"][-1], long_turn)
                    self.assertEqual(len(payload["messages"]), 321)
                    self.assertEqual(post([long_turn], "oversized-output", contextSize=24_789, maxNewTokens=24_790), 400)
                    start.reset_mock()
                    z_image = {"id": "z-image-turbo", "label": "Z-Image Turbo", "installed": True}
                    driver_reason = "No Intel Vulkan GPU was found. Update the Intel graphics driver, restart Fern, and retry."
                    with (
                        patch.object(api, "apple_silicon", return_value=False),
                        patch.object(api.MODEL_MANAGER, "snapshot", return_value=[z_image]),
                        patch.object(api, "qwen_turbo_model_ready", return_value=False),
                        patch.object(api.custom_image_registry.MODEL_REGISTRY, "snapshot", return_value=[]),
                        patch.object(api.INTEL_MEDIA, "device_status", return_value=("unavailable", driver_reason)) as probe,
                    ):
                        self.assertEqual(post([{"role": "user", "content": "Create an image."}], "vulkan-missing",
                                              imageModel=z_image["id"], expected_error=driver_reason), 400)
                        probe.assert_called_once_with(z_image["id"], wait=True)
                        start.assert_not_called()
                self.assertEqual(post([{'role': role, 'content': 'hi'} for role in ['user', 'user', 'assistant']], 'invalid'), 400)
                self.assertEqual(post([{'role':'user','content':'hi'}], 'bad-seed', seed=-1), 400)
                self.assertEqual(post([{'role': 'user', 'content': 'hi'}], 'expired', admitBefore=1), 400)
                self.assertEqual(api.TEXT_JOB['status'], 'idle')
                with ThreadPoolExecutor(2) as pool:
                    results = list(pool.map(lambda i: post([{'role': 'user', 'content': 'hello'}], str(i)), range(2)))
                self.assertEqual(sorted(results), [202, 400])
                accepted = api.text_job_snapshot()["id"]
                self.assertEqual(post([{"role": "user", "content": "hello"}], accepted, jobOnly=True), 202)
                generate.assert_called_once()
                self.assertEqual(post([], 'image', '/api/flux2/generate'), 409)
                self.assertEqual(post([], 'audio', '/api/tts/generate'), 400)
                self.assertEqual(post([], 'remove', '/api/text/models/remove'), 400)
                # Reset process-local state while keeping the original admission receipt.
                with patch.dict(api.TEXT_JOB, {"status": "idle"}, clear=True):
                    for thread in ("text-thread-test", "text-thread-different"):
                        self.assertEqual(post([{"role": "user", "content": "hello"}], accepted,
                                              threadId=thread, expected_code="chat-request-replayed"), 409)
                    with patch.object(api.storage_manager, "reserve_request", side_effect=OSError(errno.ENOSPC, "disk full")):
                        self.assertEqual(post([{"role": "user", "content": "hello"}], "disk-full",
                                              expected_code="chat-request-storage"), 503)
                    self.assertEqual(api.text_job_snapshot(), {"status": "idle"})
                    generate.assert_called_once()
                api.TEXT_JOB['status'] = 'idle'
                api.QWEN_JOB['status'] = 'setting_up'
                self.assertEqual(post([{'role':'user','content':'hi'}], 'qwen-busy'), 400)
                self.assertEqual(post([], 'tts-qwen-busy', '/api/tts/setup', model='qwen3-tts-12hz-0.6b-base'), 400)
                api.QWEN_JOB['status'] = 'idle'
                api.TEXT_JOB['status'] = 'running'
                self.assertEqual(post([], 'qwen-start-busy', '/api/models/install', model=api.QWEN_TURBO_MODEL_ID), 400)
                start_qwen_setup.assert_not_called()
                api.TEXT_JOB['status'] = 'idle'
                api.FLUX_JOB['status'] = 'running'
                self.assertEqual(post([{'role':'user','content':'hi'}], 'image-busy'), 400)
                api.FLUX_JOB['status'] = 'idle'
                api.TTS_JOB['status'] = 'running'
                self.assertEqual(post([{'role':'user','content':'hi'}], 'audio-busy'), 400)
        finally:
            server.shutdown()
            server.server_close()

    def test_qwen4_skips_a_damaged_earlier_image_and_keeps_the_selected_image(self):
        valid = ["oldest.png", "older.png", "recent.png", "newer.png", "selected.png"]
        damaged = "damaged.png"
        for index, name in enumerate(valid, start=1):
            Image.new("RGB", (8, 8), (index, 0, 0)).save(self.root / name)
        (self.root / damaged).write_bytes(b"damaged image")
        # The same asset appears in the conversation and is selected again in
        # the current turn. It should receive just one slot, assigned to the current turn.
        paths = [*valid[:3], damaged, valid[3], valid[4], valid[4]]
        messages = [
            {"role": "user", "content": name, "imagePath": str(self.root / name)} for name in paths
        ]
        messages[-2].update(role="assistant", content="The selected image was generated here.")
        genai = SimpleNamespace(ChatHistory=Mock())
        with patch.dict(sys.modules, {"openvino": SimpleNamespace(Tensor=lambda data: data)}):
            _, images, names, unavailable = qwen4_chat_history(genai, messages)
            with self.assertRaisesRegex(ValueError, "image for this message"):
                qwen4_chat_history(genai, [messages[3]])
        self.assertEqual(names, valid[1:])
        self.assertEqual(unavailable, [damaged])
        np.testing.assert_array_equal([image[0, 0] for image in images], [[2, 0, 0], [3, 0, 0], [4, 0, 0], [5, 0, 0]])
        turns = genai.ChatHistory.call_args.args[0]
        self.assertEqual([turn["content"] for turn in turns], [
            "oldest.png", "older.png\n[Earlier image 1]", "recent.png\n[Earlier image 2]",
            "damaged.png", "newer.png\n[Earlier image 3]", "The selected image was generated here.",
            "Earlier image 1: <ov_genai_image_0>\nEarlier image 2: <ov_genai_image_1>\n"
            "Earlier image 3: <ov_genai_image_2>\n<ov_genai_image_3>\nselected.png",
        ])

        result = {"context": {"images": len(names), "imageNames": names, "unavailableImageNames": unavailable}}
        api.record_text_image_context(result, {
            "messages": messages, "selectedImageName": "selected.png",
            "unavailableImageNames": ["missing.png", damaged],
        })
        self.assertEqual(result["context"], {
            "images": 4, "imageNames": valid[1:], "omittedImages": 1,
            "unavailableImages": 2, "reusedImageName": "selected.png",
        })

    def test_http_reincludes_only_a_saved_image_owned_by_the_chat(self):
        path = self.root / "selected.png"
        path.write_bytes(b"fixture artifact")
        server = ThreadingHTTPServer(("127.0.0.1", 0), api.Handler)
        threading.Thread(target=server.serve_forever, daemon=True).start()
        thread_id = "text-thread-check"
        model = {**self.model, "supportsVision": True, "format": "gguf"}
        library = {"selected.png": {"source": "chat", "threadId": thread_id}}

        missing_upload = "chat-image-" + "a" * 32 + ".png"

        def submit(request_id, name, owner=thread_id, source=None, previous=()):
            payload = {"requestId": request_id, "threadId": owner, "modelId": model["id"],
                       "messages": [*previous, {"role": "user", "content": "Describe the picture.", "includedImage": name}]}
            if source:
                payload["messages"][-1]["imageThreadId"] = source
            request = urllib.request.Request(
                f"http://127.0.0.1:{server.server_port}/api/text/generate",
                data=json.dumps(payload).encode(), headers={"Content-Type": "application/json"},
            )
            return urllib.request.urlopen(request)

        try:
            with patch.object(api, "DATA_DIR", self.root), \
                 patch.object(api, "OUTPUTS", self.root), \
                 patch.object(self.registry, "snapshot", return_value=[model]), \
                 patch.object(api, "TEXT_MODEL_REGISTRY", self.registry), \
                 patch.object(api.gallery_store, "metadata_snapshot", return_value=library), \
                 patch.object(api, "text_runtime_snapshot", return_value={}), \
                 patch.object(api, "gguf_runtime_supported", return_value=True), \
                 patch.object(api, "run_text_generation") as generate, \
                 patch.dict(api.TEXT_JOB, {"status": "idle"}, clear=True):
                with self.assertRaisesRegex(urllib.error.HTTPError, "400"):
                    submit("wrong", path.name, "text-thread-another")
                with self.assertRaisesRegex(urllib.error.HTTPError, "400"):
                    submit("path", "../selected.png")
                with self.assertRaisesRegex(urllib.error.HTTPError, "400"):
                    submit("wrong-source", path.name, "text-thread-fork", "text-thread-another")
                with submit("valid", path.name, "text-thread-fork", thread_id) as response:
                    self.assertEqual(response.status, 202)
                self.assertEqual(generate.call_args.args[0]["messages"][0]["imagePath"], str(path.resolve()))
                self.assertEqual(generate.call_args.args[0]["selectedImageName"], path.name)
                api.TEXT_JOB["status"] = "idle"
                with submit("copy", path.name, "text-thread-copy", source=thread_id, previous=[
                    {"role": "user", "content": "Earlier upload.", "image": missing_upload},
                    {"role": "assistant", "content": "Earlier reply."},
                ]) as response:
                    self.assertEqual(response.status, 202)
                request = generate.call_args.args[0]
                self.assertEqual(request["messages"][-1]["imagePath"], str(path.resolve()))
                self.assertNotIn("imagePath", request["messages"][0])
                self.assertEqual(request["selectedImageName"], path.name)
                self.assertEqual(request["unavailableImageNames"], [missing_upload])
        finally:
            server.shutdown()
            server.server_close()

    def test_model_load_uses_the_text_slot_without_sending_a_prompt(self):
        ready = threading.Event()
        resident = {"modelId": self.model["id"], "backend": "openvino", "device": "CPU"}
        with (
            patch.object(api, "DATA_DIR", self.root),
            patch.object(api, "TEXT_MODEL_REGISTRY", self.registry),
            patch.object(api, "TEXT_GENERATION_WORKER") as worker,
            patch.object(api, "apple_silicon", return_value=False),
            patch.object(api, "TEXT_CANCEL_EVENT", None),
            patch.dict(api.TEXT_JOB, id=None, threadId=None, status="idle"),
            ThreadingHTTPServer(("127.0.0.1", 0), api.Handler) as server,
        ):
            def load(**kwargs):
                if not ready.wait(5):
                    raise TimeoutError("Waited for the test to release model loading.")
                worker.resident_model.return_value = resident
                return {"type": "result", "backend": "openvino", "device": "CPU"}

            worker.generate.side_effect = load
            worker.resident_model.return_value = None
            threading.Thread(target=server.serve_forever, daemon=True).start()
            base = f"http://127.0.0.1:{server.server_port}/api/text"

            def post(path, payload):
                request = urllib.request.Request(base + path, data=json.dumps(payload).encode(),
                                                 headers={"Content-Type": "application/json"})
                with urllib.request.urlopen(request, timeout=5) as response:
                    return response.status, json.load(response)

            payload = {"requestId": "load-model", "threadId": "text-thread-preload", "modelId": self.model["id"],
                       "device": "CPU", "contextSize": 4096, "jobOnly": True}
            try:
                with patch.object(api.MODEL_DECK, "is_loading", return_value=True):
                    with self.assertRaises(urllib.error.HTTPError) as busy_deck:
                        post("/models/load", payload)
                    with busy_deck.exception as rejection:
                        self.assertIn("active Model Deck load", rejection.read().decode())
                code, response = post("/models/load", payload)
                self.assertEqual(code, 202)
                self.assertTrue(response["textJob"]["modelLoad"])
                self.assertEqual(response["textJob"]["status"], "running")
                with self.assertRaises(urllib.error.HTTPError) as busy:
                    post("/generate", {**payload, "requestId": "ordinary-reply",
                                       "messages": [{"role": "user", "content": "Hello"}]})
                with busy.exception as rejection:
                    self.assertIn("already running", rejection.read().decode())
                ready.set()
                deadline = time.monotonic() + 5
                while True:
                    with urllib.request.urlopen(base + "/job", timeout=5) as response:
                        job = json.load(response)
                    if job["status"] != "running" or time.monotonic() >= deadline:
                        break
                    time.sleep(.01)
                self.assertEqual(job["status"], "complete")
                self.assertEqual(job["partialText"], "")
                self.assertEqual(job["residentModel"], resident)
                self.assertEqual(job["residentModels"], [{"slotId": "slot-a", **resident}])
                request = worker.generate.call_args.kwargs["request"]
                self.assertEqual(request["op"], "load")
                self.assertEqual(request["contextSize"], 4096)
                self.assertNotIn("messages", request)
            finally:
                ready.set()
                server.shutdown()

    def test_cancelled_load_only_unloads_a_new_engine(self):
        model_id = self.model["id"]
        resident = {"modelId": model_id, "backend": "openvino", "device": "CPU"}
        payload = {"modelLoad": True, "modelId": model_id, "device": "CPU", "contextSize": 4096}

        for mode in ("before-load", "reuse", "new"):
            with (
                self.subTest(mode=mode),
                patch.object(api, "TEXT_MODEL_REGISTRY", self.registry),
                patch.object(api, "TEXT_GENERATION_WORKER") as worker,
                patch.object(api, "apple_silicon", return_value=False),
                patch.dict(api.TEXT_JOB, id="load", modelId=model_id, status="running"),
            ):
                cancel = threading.Event()
                worker.resident_model.return_value = resident
                worker.residency_revision.side_effect = (1, 2 if mode == "new" else 1)

                def load(**_kwargs):
                    cancel.set()
                    return {"type": "result", "backend": "openvino", "device": "CPU"}

                def unload(_model_id):
                    worker.resident_model.return_value = None

                worker.generate.side_effect = load
                worker.unload.side_effect = unload
                if mode == "before-load":
                    cancel.set()
                api.run_text_generation(payload, "load", cancel)

                self.assertEqual(api.TEXT_JOB["status"], "stopped")
                self.assertEqual(worker.generate.call_count, 0 if mode == "before-load" else 1)
                if mode == "new":
                    worker.unload.assert_called_once_with(model_id)
                    self.assertEqual(api.TEXT_JOB["residentModels"], [])
                else:
                    worker.unload.assert_not_called()
                    self.assertEqual(api.TEXT_JOB["residentModels"], [{"slotId": "slot-a", **resident}])

    def test_unload_guard_and_registry_through_the_api(self):
        with (
            patch.object(api, "TEXT_MODEL_REGISTRY", self.registry),
            patch.object(api, "TEXT_GENERATION_WORKER") as worker,
            ThreadingHTTPServer(("127.0.0.1", 0), api.Handler) as server,
        ):
            threading.Thread(target=server.serve_forever, daemon=True).start()
            base = f"http://127.0.0.1:{server.server_port}/api/text"
            model_id = self.model["id"]

            def unload(model):
                request = urllib.request.Request(f"{base}/models/unload",
                    data=json.dumps({"modelId": model}).encode(), headers={"Content-Type": "application/json"})
                with urllib.request.urlopen(request, timeout=5) as response:
                    return json.load(response)

            try:
                worker.resident_model.return_value = {"modelId": model_id, "backend": "openvino", "device": "GPU"}
                with patch.dict(api.TEXT_JOB, status="running"):
                    with self.assertRaises(urllib.error.HTTPError) as busy:
                        unload(model_id)
                    with busy.exception as response:
                        self.assertEqual(response.code, 409)
                with self.assertRaises(urllib.error.HTTPError) as invalid:
                    unload("")
                with invalid.exception as response:
                    self.assertEqual(response.code, 400)
                worker.unload.assert_not_called()
                with patch.dict(api.TEXT_JOB, status="complete"):
                    worker.unload.side_effect = lambda _model: setattr(worker.resident_model, "return_value", None)
                    self.assertEqual(unload(model_id), {"residentModel": None, "residentModels": []})
                    worker.unload.assert_called_once_with(model_id)
                    with urllib.request.urlopen(f"{base}/status", timeout=5) as response:
                        status = json.load(response)
                    self.assertTrue(status["supportsModelUnload"])
                    self.assertIsNone(status["residentModel"])
                    self.assertEqual(status["job"]["status"], "complete")
                    self.assertEqual([(model["id"], model["installed"]) for model in status["models"]], [(model_id, True)])
                self.assertTrue(all((self.folder / name).is_file() for name in REQUIRED_FILES))
                worker.close.assert_not_called()
            finally:
                server.shutdown()

    def test_job_only_status_and_targeted_stop(self):
        server = ThreadingHTTPServer(("127.0.0.1", 0), api.Handler)
        threading.Thread(target=server.serve_forever, daemon=True).start()
        base = f"http://127.0.0.1:{server.server_port}/api/text"
        cancel = threading.Event()

        def stop(request_id, **extra):
            payload = {"requestId": request_id, "jobOnly": True, **extra}
            request = urllib.request.Request(f"{base}/stop", data=json.dumps(payload).encode())
            with urllib.request.urlopen(request) as response:
                return json.load(response)["textJob"]

        try:
            with patch.dict(api.TEXT_JOB, {"id": "running", "threadId": "text-thread-running", "status": "running", "partialText": "Partial"}, clear=True), \
                 patch.object(api, "TEXT_CANCEL_EVENT", cancel), \
                 patch.object(api.TEXT_GENERATION_WORKER, "request_stop") as request_stop, \
                 patch.object(api.INTEL_MEDIA, "interrupt"), \
                 patch.object(api, "text_runtime_snapshot", side_effect=AssertionError("Job polling must skip the catalog")):
                with urllib.request.urlopen(f"{base}/job") as response:
                    self.assertEqual(json.load(response)["partialText"], "Partial")
                self.assertEqual(stop("stale")["id"], "running")
                self.assertFalse(cancel.is_set())
                request_stop.assert_not_called()
                self.assertEqual(stop("running", threadId="text-thread-running")["phase"], "Stopping generation…")
                self.assertTrue(cancel.is_set())
                request_stop.assert_called_once_with(cancel)
        finally:
            server.shutdown()
            server.server_close()

    def test_stop_before_admission_does_not_start_or_interrupt_a_job(self):
        server = ThreadingHTTPServer(("127.0.0.1", 0), api.Handler)
        threading.Thread(target=server.serve_forever, daemon=True).start()
        base = f"http://127.0.0.1:{server.server_port}/api/text"
        identity = {"requestId": "pending", "threadId": "text-thread-pending", "jobOnly": True}
        other_job = {"id": "pending", "threadId": "text-thread-other", "status": "running", "partialText": "Keep this reply"}

        def post(path, payload):
            request = urllib.request.Request(f"{base}/{path}", data=json.dumps(payload).encode())
            with urllib.request.urlopen(request, timeout=3) as response:
                self.assertEqual(response.status, 202)
                return json.load(response)

        try:
            with patch.dict(api.TEXT_JOB, other_job, clear=True), \
                 patch.dict(api.TEXT_PENDING_STOPS, clear=True), \
                 patch.object(api, "TEXT_MODEL_REGISTRY", self.registry), \
                 patch.object(api, "run_text_generation") as generate, \
                 patch.object(api.TEXT_GENERATION_WORKER, "request_stop") as request_stop, \
                 patch.object(api.INTEL_MEDIA, "interrupt") as interrupt_media:
                with api.JOB_ADMISSION_LOCK:
                    self.assertEqual(post("stop", identity), {"cancelledBeforeStart": True})
                payload = {**identity, "modelId": self.model["id"], "messages": [{"role": "user", "content": "Cancelled."}]}
                for _ in range(2):
                    stopped = post("generate", payload)["textJob"]
                    self.assertEqual((stopped["id"], stopped["threadId"], stopped["status"]),
                                     (identity["requestId"], identity["threadId"], "stopped"))
                self.assertEqual(api.text_job_snapshot(), other_job)
                generate.assert_not_called()
                request_stop.assert_not_called()
                interrupt_media.assert_not_called()
        finally:
            server.shutdown()
            server.server_close()

    def test_job_event_stream_delivers_deltas_and_the_authoritative_final_reply(self):
        server = ThreadingHTTPServer(("127.0.0.1", 0), api.Handler)
        threading.Thread(target=server.serve_forever, daemon=True).start()
        base = f"http://127.0.0.1:{server.server_port}/api/text"
        def read_frame(response):
            line = response.readline()
            self.assertTrue(line.startswith(b"data: "), line)
            self.assertEqual(response.readline(), b"\n")
            return json.loads(line[6:])

        job = {"id": "reply", "threadId": "text-thread-reply", "status": "running",
               "partialText": "Start ☕", "partialReasoning": "", "phase": "Loading model…"}
        result = {"device": "GPU", "text": "The final reply.", "inputTokens": 5, "outputTokens": 4, "generationSeconds": 0.2}
        payload = {"modelId": self.model["id"], "device": "AUTO", "seed": 1, "temperature": 0, "topP": 1, "maxNewTokens": 30}
        endpoint = f"{base}/job/events?jobId=reply&threadId="
        try:
            with patch.dict(api.TEXT_JOB, job, clear=True), \
                 patch.object(api, "TEXT_MODEL_REGISTRY", self.registry), \
                 patch.object(api.TEXT_GENERATION_WORKER, "generate", return_value=result), \
                 patch.object(api.INTEL_MEDIA, "close"), patch.object(api.flux2, "release_pipeline"), \
                 patch.object(api, "TEXT_JOB_STREAM_HEARTBEAT", 0.2):
                with urllib.request.urlopen(endpoint + "text-thread-other", timeout=2) as other:
                    self.assertEqual(read_frame(other), {"job": None})
                    self.assertEqual(other.read(), b"")
                with urllib.request.urlopen(endpoint + job["threadId"], timeout=2) as events:
                    self.assertEqual(events.headers.get_content_type(), "text/event-stream")
                    self.assertEqual(read_frame(events), {"job": job})
                    self.assertEqual(read_frame(events), {"heartbeat": True})
                    api.append_text_event(job["id"], phase="Generating…", token=" café", reasoning="Review")
                    self.assertEqual(read_frame(events), {"append": {
                        "phase": "Generating…", "text": " café", "reasoning": "Review",
                    }})
                    with urllib.request.urlopen(f"{base}/job", timeout=2) as polled:
                        self.assertEqual(json.load(polled)["partialText"], "Start ☕ café")
                    api.run_text_generation(payload, job["id"], threading.Event())
                    for _ in range(10):
                        frame = read_frame(events)
                        if frame != {"heartbeat": True}:
                            break
                    self.assertIn("job", frame)
                    completed = frame["job"]
                    self.assertEqual((completed["status"], completed["partialText"]), ("complete", result["text"]))
                    self.assertEqual(events.read(), b"")
                with urllib.request.urlopen(endpoint + job["threadId"], timeout=2) as finished:
                    self.assertEqual(read_frame(finished)["job"], completed)
        finally:
            server.shutdown()
            server.server_close()

    def test_enhance_prompt_supports_slot_b_custom_system_prompt_and_real_errors(self):
        server = ThreadingHTTPServer(("127.0.0.1", 0), api.Handler)
        threading.Thread(target=server.serve_forever, daemon=True).start()
        url = f"http://127.0.0.1:{server.server_port}/api/enhance-prompt"

        def post(body):
            req = urllib.request.Request(
                url, data=json.dumps(body).encode("utf-8"),
                headers={"Content-Type": "application/json"},
            )
            try:
                with urllib.request.urlopen(req, timeout=3) as resp:
                    return resp.status, json.load(resp)
            except urllib.error.HTTPError as err:
                return err.code, json.load(err)

        try:
            gguf_model = {**self.model, "format": "gguf", "name": "Gemma 4 5B"}
            slot_b_resident = {"slotId": "slot-b", "modelId": gguf_model["id"], "device": "GPU",
                               "backend": "vulkan", "gguf": {"contextSize": 8192, "loadOptions": {}}}
            worker_mock = Mock()
            worker_mock.generate.return_value = {"text": "<think>plan</think>A sunlit fox in watercolor"}
            with patch.object(self.registry, "snapshot", return_value=[gguf_model]), \
                 patch.object(api, "TEXT_MODEL_REGISTRY", self.registry), \
                 patch.object(api.MODEL_DECK, "is_loading", return_value=False), \
                 patch.object(api.MODEL_DECK, "primary_resident_model", return_value=None), \
                 patch.object(api.MODEL_DECK, "resident_models", return_value=[slot_b_resident]), \
                 patch.object(api.MODEL_DECK, "worker_for_model", return_value=worker_mock):
                status, data = post({"prompt": "a fox", "systemPrompt": "Use watercolor terms only."})
                self.assertEqual(status, 200)
                self.assertEqual(data["prompt"], "A sunlit fox in watercolor")
                self.assertEqual(worker_mock.generate.call_args.kwargs["request"]["systemPrompt"], "Use watercolor terms only.")

                # Real worker failures must surface clearly instead of claiming no model is loaded.
                worker_mock.generate.side_effect = RuntimeError("Context overflow")
                status, data = post({"prompt": "a fox"})
                self.assertEqual(status, 400)
                self.assertIn("Context overflow", data["error"])
                self.assertNotIn("No text model is loaded", data["error"])
        finally:
            server.shutdown()
            server.server_close()


if __name__ == '__main__':
    unittest.main()
