"""Regression tests for fixes from Fern's full-stack brutal audit."""
from __future__ import annotations

import http.client
import io
import json
import sys
import tempfile
import threading
import unittest
from http.server import ThreadingHTTPServer
from pathlib import Path
from unittest import mock

ROOT = Path(__file__).resolve().parents[1]
SCRIPTS = ROOT / "scripts"
if str(SCRIPTS) not in sys.path:
    sys.path.insert(0, str(SCRIPTS))

import api_server  # noqa: E402
import arena_runner  # noqa: E402
import chat_documents  # noqa: E402
import gguf_runtime  # noqa: E402
import hardware_inventory  # noqa: E402
import hf_model_hub  # noqa: E402
import importlib.util  # noqa: E402
import intel_media  # noqa: E402
import local_ai_server  # noqa: E402
import model_deck  # noqa: E402
import project_workspace  # noqa: E402
import stt_runtime  # noqa: E402
import video_jobs  # noqa: E402
import workspace_backup  # noqa: E402

flux2 = api_server.flux2


class BrutalAuditRegressionTests(unittest.TestCase):
    def test_recommends_compact_gpu_starter_only_on_verified_arc_b390(self) -> None:
        model_id = "qwen2.5-0.5b-instruct-gguf"
        with (
            mock.patch.object(api_server, "gguf_runtime_supported", return_value=True),
            mock.patch.object(api_server, "arc_b390_starter_host") as host,
            mock.patch.object(api_server.INTEL_MEDIA, "vulkan_device_status") as driver,
            mock.patch.object(api_server, "chat_image_catalog", return_value=([], {})),
        ):
            for adapter, state in (
                (False, "available"), (True, "checking"), (True, "unavailable"), (True, "failed"), (True, "available"),
            ):
                with self.subTest(adapter=adapter, state=state):
                    host.return_value = adapter
                    driver.return_value = state, None
                    driver.reset_mock()
                    snapshot = api_server.text_runtime_snapshot()
                    model = next(model for model in snapshot["recommendedModels"] if model["id"] == model_id)
                    verified = adapter and state == "available"
                    self.assertEqual(snapshot["checkingStarterGpu"], adapter and state == "checking")
                    self.assertEqual(model["recommendedDevices"], ["CPU", "GPU"] if verified else ["CPU"])
                    self.assertEqual(model.get("verifiedGpuName"), "Intel Arc B390" if verified else None)
                    self.assertEqual(model["bytes"], 491_400_032)
                    self.assertEqual(model["minimumFreeBytes"], 1_028_270_944)
                    self.assertEqual(driver.call_count, int(adapter))

    def test_flux2_klein_models_keep_warm_worker(self) -> None:
        """FLUX.2 Klein 4b/9b must be in KLEIN_MODEL_KEYS so run_flux_job does not close warm GENERATION_WORKER."""
        source = (SCRIPTS / "api_server.py").read_text(encoding="utf-8")
        self.assertIn("payload.get(\"model\") not in flux2.KLEIN_MODEL_KEYS", source)
        self.assertNotIn("payload.get(\"model\") not in flux2.LORA_MODEL_KEYS", source)
        self.assertIn("4b", flux2.KLEIN_MODEL_KEYS)
        self.assertIn("9b", flux2.KLEIN_MODEL_KEYS)

    def test_shutdown_endpoint_requires_auth_and_triggers_clean_shutdown(self) -> None:
        token = "shutdown-secret-token-9876543210"

        class AuthHandler(api_server.Handler):
            allow_cors = True
            auth_token = token

            def log_message(self, format: str, *args) -> None:
                pass

        server = ThreadingHTTPServer(("127.0.0.1", 0), AuthHandler)
        port = server.server_address[1]
        thread = threading.Thread(target=server.serve_forever, daemon=True)
        thread.start()
        try:
            # Unauthenticated POST /api/shutdown must be rejected with 401.
            conn = http.client.HTTPConnection("127.0.0.1", port, timeout=5)
            try:
                conn.request("POST", "/api/shutdown", body="{}", headers={"Content-Type": "application/json"})
                resp = conn.getresponse()
                resp.read()
                self.assertEqual(resp.status, 401)
            finally:
                conn.close()

            # Authenticated POST /api/shutdown must return 200 and stop the server cleanly.
            conn2 = http.client.HTTPConnection("127.0.0.1", port, timeout=5)
            try:
                conn2.request(
                    "POST",
                    "/api/shutdown",
                    body="{}",
                    headers={
                        "Content-Type": "application/json",
                        "Authorization": f"Bearer {token}",
                    },
                )
                resp2 = conn2.getresponse()
                body2 = json.loads(resp2.read().decode("utf-8"))
                self.assertEqual(resp2.status, 200)
                self.assertTrue(body2.get("ok"))
            finally:
                conn2.close()
            thread.join(timeout=5)
            self.assertFalse(thread.is_alive())
        finally:
            server.shutdown()
            server.server_close()

    def test_model_deck_eject_image_respects_busy_guard(self) -> None:
        class _DummyWorker:
            def resident_model(self):
                return None

            def idle_ttl_seconds(self):
                return 0.0

            def set_idle_ttl(self, seconds):
                return seconds

            def close(self):
                pass

        ejected = []
        busy = {"reason": "An image generation job is currently running."}
        deck = model_deck.ModelDeck(
            primary_worker=_DummyWorker(),
            secondary_worker=_DummyWorker(),
            get_installed_models=lambda: [],
            build_load_command=lambda m, d: [],
            worker_cwd=ROOT,
            worker_env=lambda: {},
            admission_lock=threading.RLock(),
            check_busy=lambda: busy["reason"],
            eject_image_model=lambda: ejected.append(True),
        )
        with self.assertRaises(RuntimeError):
            deck.eject_slot("image")
        self.assertEqual(ejected, [])

        busy["reason"] = None
        deck.eject_slot("image")
        self.assertEqual(ejected, [True])

    def test_hf_download_resume_restarts_cleanly_on_etag_mismatch(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            dest = root / "model.gguf"
            part = root / "model.gguf.part"
            etag = root / "model.gguf.part.etag"
            part.write_bytes(b"STALE")
            etag.write_text('"old-etag"', encoding="utf-8")

            calls: list[dict[str, str]] = []

            class _FakeResponse:
                def __init__(self, status: int, headers: dict[str, str], payload: bytes) -> None:
                    self.status = status
                    self.headers = headers
                    self._buf = io.BytesIO(payload)
                    self.closed = False

                def read(self, n: int = -1) -> bytes:
                    return self._buf.read(n)

                def close(self) -> None:
                    self.closed = True

                def __enter__(self):
                    return self

                def __exit__(self, *args):
                    self.close()

            def _fake_urlopen(req, timeout=30):
                hdrs = {k.lower(): v for k, v in req.header_items()}
                calls.append(hdrs)
                if len(calls) == 1:
                    # Simulate mismatched ETag on a 206 resume response.
                    return _FakeResponse(
                        206,
                        {"ETag": '"new-etag"', "Content-Range": "bytes 5-12/13", "Content-Length": "8"},
                        b"CORRUPT!",
                    )
                # Fresh 200 download with valid GGUF magic bytes.
                fresh = b"GGUF_VALID_WEIGHTS"
                return _FakeResponse(
                    200,
                    {"ETag": '"new-etag"', "Content-Length": str(len(fresh))},
                    fresh,
                )

            manager = hf_model_hub.HubDownloadManager(root, lambda p, proj: {"id": "test"})
            cancel = threading.Event()
            with mock.patch("urllib.request.urlopen", side_effect=_fake_urlopen):
                written = manager._download_single("org/repo", "model.gguf", dest, cancel, 0, 0)

            self.assertEqual(len(calls), 2)
            self.assertEqual(calls[0].get("if-range"), '"old-etag"')
            self.assertNotIn("range", calls[1])
            self.assertEqual(written, len(b"GGUF_VALID_WEIGHTS"))
            self.assertEqual(dest.read_bytes(), b"GGUF_VALID_WEIGHTS")
            self.assertFalse(etag.exists())

    def test_stt_unload_releases_cached_model(self) -> None:
        stt_runtime._FASTER_WHISPER_MODEL = object()
        stt_runtime.unload_stt_model()
        self.assertIsNone(stt_runtime._FASTER_WHISPER_MODEL)

    def test_intel_vulkan_device_caches_probe_by_binary_stat(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            fake_exe = Path(tmp) / "sd-cli.exe"
            fake_exe.write_bytes(b"MZ")
            intel_media._VULKAN_DEVICE_CACHE.clear()
            fake_proc = mock.Mock(returncode=0, stdout="  Vulkan0: Intel(R) Iris(R) Xe Graphics\n", stderr="")
            with mock.patch("subprocess.run", return_value=fake_proc) as run_mock:
                first = intel_media.intel_vulkan_device(fake_exe)
                second = intel_media.intel_vulkan_device(fake_exe)
            self.assertEqual(first, ("vulkan0", "Intel(R) Iris(R) Xe Graphics"))
            self.assertEqual(second, first)
            self.assertEqual(run_mock.call_count, 1)

    def test_api_server_imports_stt_runtime(self) -> None:
        self.assertIs(api_server.stt_runtime, stt_runtime)

    def test_create_runtime_archive_preserves_torch_testing(self) -> None:
        spec = importlib.util.spec_from_file_location("create_runtime_archive", SCRIPTS / "create-runtime-archive.py")
        assert spec and spec.loader
        mod = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(mod)
        self.assertNotIn("testing", mod.EXCLUDED_SITE_DIRS)

    def test_model_deck_close_all_releases_lock_before_closing_workers(self) -> None:
        """close_all() must call worker.close() outside ModelDeck._lock to avoid lock-order deadlocks."""
        lock_held_during_close: list[bool] = []
        deck_holder: list[model_deck.ModelDeck] = []

        class _CheckingWorker:
            def resident_model(self):
                return None

            def idle_ttl_seconds(self):
                return 0.0

            def set_idle_ttl(self, seconds):
                return seconds

            def close(self):
                # Try acquiring deck._lock from another thread; if close_all holds it, this fails!
                acquired: list[bool] = []

                def _probe() -> None:
                    got = deck_holder[0]._lock.acquire(blocking=False)
                    acquired.append(got)
                    if got:
                        deck_holder[0]._lock.release()

                t = threading.Thread(target=_probe)
                t.start()
                t.join(timeout=2)
                lock_held_during_close.append(not (acquired and acquired[0]))

        deck = model_deck.ModelDeck(
            primary_worker=_CheckingWorker(),
            secondary_worker=_CheckingWorker(),
            get_installed_models=lambda: [],
            build_load_command=lambda m, d: [],
            worker_cwd=ROOT,
            worker_env=lambda: {},
        )
        deck_holder.append(deck)
        deck.close_all()
        self.assertEqual(lock_held_during_close, [False, False])

    def test_arena_runner_sanitizes_messages_and_strips_image_path(self) -> None:
        class _FakeDeck:
            def worker(self, _slot_id):
                return mock.Mock()

        models_list = [
            {"id": "m-a", "name": "Model A", "path": "/a.gguf", "format": "gguf", "installed": True},
            {"id": "m-b", "name": "Model B", "path": "/b.gguf", "format": "gguf", "installed": True},
        ]
        mgr = arena_runner.ArenaManager(
            model_deck=_FakeDeck(),
            get_models=lambda: models_list,
            root_dir=ROOT,
            scripts_dir=SCRIPTS,
            data_dir=ROOT / "data",
        )
        models_map = {m["id"]: m for m in models_list}
        cleaned = mgr._validate_lane_request(
            "left",
            {
                "modelId": "m-a",
                "messages": [{"role": "user", "content": "hi", "imagePath": "C:\\Windows\\win.ini"}],
            },
            models_map,
        )
        self.assertEqual(cleaned["messages"], [{"role": "user", "content": "hi"}])
        self.assertNotIn("imagePath", cleaned["messages"][0])
        with self.assertRaises(ValueError):
            mgr._validate_lane_request(
                "left",
                {"modelId": "m-a", "messages": [{"role": "tool", "content": "x"}]},
                models_map,
            )

    def test_gguf_runtime_close_keeps_diagnostics_when_requested(self) -> None:
        fake_proc = mock.Mock()
        fake_proc.poll.return_value = 0
        calls: list[list[str]] = []

        def _fake_popen(cmd, **_kwargs):
            calls.append(list(cmd))
            return fake_proc

        wait_calls = 0

        def _fake_wait_ready(_self, _startup):
            nonlocal wait_calls
            wait_calls += 1
            if wait_calls == 1:
                raise RuntimeError("draft tokenizer mismatch")

        with (
            mock.patch.object(gguf_runtime.subprocess, "Popen", side_effect=_fake_popen),
            mock.patch.object(gguf_runtime.GGUFServer, "_wait_ready", _fake_wait_ready),
        ):
            server = gguf_runtime.GGUFServer(
                Path("llama-server.exe"),
                Path("model.gguf"),
                None,
                "CPU",
                "cpu",
                load_options={"draftModelPath": "draft.gguf", "draftMax": 8},
            )

        diag_path = Path(server.diagnostics.name)
        try:
            self.assertEqual(len(calls), 2)
            self.assertIn("--model-draft", calls[0])
            self.assertNotIn("--model-draft", calls[1])
            self.assertTrue(diag_path.is_dir())
            server.close(force=True, cleanup_diagnostics=False)
            self.assertTrue(diag_path.is_dir())
            with server.log_path.open("wb") as fh:
                fh.write(b"ok")
        finally:
            server.close(force=True, cleanup_diagnostics=True)
            self.assertFalse(diag_path.exists())

    def test_project_workspace_blocks_fern_internal_data_and_unc_paths(self) -> None:
        with self.assertRaises(ValueError):
            project_workspace.list_project_files(r"\\evil-server\share")
        data_dir = ROOT / "data"
        data_dir.mkdir(exist_ok=True)
        with self.assertRaises(ValueError):
            project_workspace.list_project_files(str(data_dir))

    def test_local_ai_server_does_not_double_encode_tool_call_arguments(self) -> None:
        raw = [
            {
                "id": "call_1",
                "type": "function",
                "function": {"name": "search", "arguments": '{"q": "fern"}'},
            },
            {
                "id": "call_2",
                "name": "calc",
                "arguments": {"x": 2},
            },
        ]
        normalized = local_ai_server._normalize_openai_tool_calls(raw)
        self.assertEqual(normalized[0]["function"]["arguments"], '{"q": "fern"}')
        self.assertEqual(json.loads(normalized[0]["function"]["arguments"]), {"q": "fern"})
        self.assertEqual(json.loads(normalized[1]["function"]["arguments"]), {"x": 2})

    def test_hardware_inventory_classifies_discrete_intel_arc_gpus(self) -> None:
        self.assertFalse(hardware_inventory._is_integrated_intel_gpu("Intel(R) Arc(TM) A770 Graphics"))
        self.assertFalse(hardware_inventory._is_integrated_intel_gpu("Intel(R) Arc(TM) B580 Graphics"))
        self.assertFalse(hardware_inventory._is_integrated_intel_gpu("Intel(R) Arc(TM) Pro A60 Graphics"))
        self.assertTrue(hardware_inventory._is_integrated_intel_gpu("Intel(R) Arc(TM) 140V GPU"))
        self.assertTrue(hardware_inventory._is_integrated_intel_gpu("Intel(R) Arc(TM) B390 Graphics"))
        self.assertTrue(hardware_inventory._is_integrated_intel_gpu("Intel(R) Iris(R) Xe Graphics"))

    def test_chat_documents_bm25_uses_real_passage_lengths(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            doc_dir = Path(tmp)
            filler = " ".join(f"fillerword{i}" for i in range(400))
            body = "\n\n".join(
                [filler for _ in range(18)]
                + ["The zirconium catalyst stabilizes the reactor core under high pressure."]
                + [filler for _ in range(18)]
            )
            stored = chat_documents.store_document(doc_dir, "notes.txt", body.encode("utf-8"))
            retrieved = chat_documents.retrieve_document_context(
                doc_dir,
                [stored["id"]],
                [{"role": "user", "content": "What does the zirconium catalyst do?"}],
                context_size=2048,
            )
            self.assertTrue(retrieved.passages)
            self.assertIn("zirconium catalyst", retrieved.passages[0]["text"])

    def test_hf_model_hub_aggregates_sharded_gguf_sizes(self) -> None:
        fake_tree = [
            {"type": "file", "path": "Model-Q4_K_M-00001-of-00003.gguf", "lfs": {"size": 2_000_000_000, "oid": "a" * 64}},
            {"type": "file", "path": "Model-Q4_K_M-00002-of-00003.gguf", "lfs": {"size": 2_000_000_000, "oid": "b" * 64}},
            {"type": "file", "path": "Model-Q4_K_M-00003-of-00003.gguf", "lfs": {"size": 1_500_000_000, "oid": "c" * 64}},
        ]
        fake_hw = {"gpus": [], "primaryGpu": None, "memory": {"totalBytes": 32 * 1024**3, "availableBytes": 24 * 1024**3}}
        with mock.patch("hf_model_hub._http_get_json", return_value=fake_tree):
            info = hf_model_hub.inspect_gguf_repo("org/sharded-model", hardware=fake_hw)
        self.assertEqual(len(info["files"]), 1)
        entry = info["files"][0]
        self.assertEqual(entry["bytes"], 5_500_000_000)
        self.assertTrue(entry["sharded"])
        self.assertEqual(entry["splitShards"], 3)
        self.assertEqual(len(entry["shardFilenames"]), 3)

    def test_workspace_backup_includes_mcp_config(self) -> None:
        self.assertIn(workspace_backup.MCP_CONFIG, workspace_backup.SINGLE_DATA_FILES)

    def test_video_jobs_enforces_model_frame_options_for_ltx23(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            jobs = video_jobs.VideoJobs(mock.Mock(), root / "cache", root / "data", root / "outputs")
            with self.assertRaisesRegex(ValueError, "video duration"):
                jobs.start({"model": "ltx23-distilled", "frames": 29}, lambda: None)

    def test_local_ai_server_streams_responses_and_completions(self) -> None:
        models = [{"id": "demo-model", "name": "Demo", "installed": True, "format": "gguf"}]

        def _fake_run(_spec, on_token, _on_reasoning, _cancel):
            on_token("Hel")
            on_token("lo")
            return {"text": "Hello", "inputTokens": 4, "outputTokens": 2, "tokensPerSecond": 42.0, "finishReason": "stop"}

        mgr = local_ai_server.LocalAIServerManager(
            list_models=lambda: models,
            resident_model=lambda: None,
            run_completion=_fake_run,
        )
        status = mgr.start(host="127.0.0.1", port=0, cors=True, api_key="")
        port = status["port"]
        try:
            conn = http.client.HTTPConnection("127.0.0.1", port, timeout=5)
            try:
                conn.request(
                    "POST",
                    "/v1/responses",
                    body=json.dumps({"model": "demo-model", "input": "hi", "stream": True}),
                    headers={"Content-Type": "application/json"},
                )
                resp = conn.getresponse()
                body = resp.read().decode("utf-8")
                self.assertEqual(resp.status, 200)
                self.assertIn("text/event-stream", resp.getheader("Content-Type") or "")
                self.assertIn("event: response.output_text.delta", body)
                self.assertIn('"delta": "Hel"', body)
                self.assertIn("event: response.completed", body)
            finally:
                conn.close()

            conn2 = http.client.HTTPConnection("127.0.0.1", port, timeout=5)
            try:
                conn2.request(
                    "POST",
                    "/v1/completions",
                    body=json.dumps({"model": "demo-model", "prompt": "def f():", "stream": True}),
                    headers={"Content-Type": "application/json"},
                )
                resp2 = conn2.getresponse()
                body2 = resp2.read().decode("utf-8")
                self.assertEqual(resp2.status, 200)
                self.assertIn("text/event-stream", resp2.getheader("Content-Type") or "")
                self.assertIn('"object": "text_completion"', body2)
                self.assertIn("data: [DONE]", body2)
            finally:
                conn2.close()
        finally:
            mgr.stop()

    def test_klein_text_encoder_normalizes_hidden_states_and_catches_width_mismatch(self) -> None:
        import numpy as np
        import flux2_klein_pipeline as flux2

        layers = tuple(np.full((1, 4, 4096), i, dtype=np.float32) for i in range(28))
        from_tuple = flux2._normalize_text_encoder_output(
            {"last_hidden_state": layers[-1], "hidden_states": layers},
            expected_width=12288,
        )
        self.assertEqual(from_tuple["prompt_embeds"].shape, (1, 4, 12288))

        from_mismatched = flux2._normalize_text_encoder_output(
            {"prompt_embeds": layers[-1], "hidden_states.9": layers[9], "hidden_states.18": layers[18], "hidden_states.27": layers[27]},
            expected_width=12288,
        )
        self.assertEqual(from_mismatched["prompt_embeds"].shape, (1, 4, 12288))

        with self.assertRaisesRegex(ValueError, "4096.*12288"):
            flux2._normalize_text_encoder_output({"last_hidden_state": layers[-1]}, expected_width=12288)


if __name__ == "__main__":
    unittest.main()
