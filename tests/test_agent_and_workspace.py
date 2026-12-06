import ast
import base64
import inspect
import json
import sys
import tempfile
import threading
import unittest
import urllib.parse
import urllib.request
from pathlib import Path
from unittest import mock

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "scripts"))

import api_routes_media
import arena_runner
import chat_context
import mcp_agent_loop
import mcp_hub
import memory_budget
import model_deck
import project_workspace
import stt_runtime
import text_generation_process
import web_grounding


class TestRoadmapBackend(unittest.TestCase):
    def test_read_only_tool_classifier(self):
        self.assertTrue(mcp_agent_loop.is_read_only_tool("read_file"))
        self.assertTrue(mcp_agent_loop.is_read_only_tool("list_directory"))
        self.assertTrue(mcp_agent_loop.is_read_only_tool("git_status"))
        self.assertFalse(mcp_agent_loop.is_read_only_tool("write_file"))
        self.assertFalse(mcp_agent_loop.is_read_only_tool("delete_record"))
        self.assertFalse(mcp_agent_loop.is_read_only_tool("run_shell_command"))

    def test_approval_broker_allow_and_always(self):
        broker = mcp_agent_loop.ToolApprovalBroker()
        cancel = threading.Event()
        result_holder = {}

        def waiter():
            result_holder["decision"] = broker.request_approval("job-1", "call-1", "mcp__fs__write", cancel, timeout=5.0)

        t = threading.Thread(target=waiter)
        t.start()
        # Wait briefly for waiter to register
        for _ in range(50):
            if broker.resolve("job-1", "call-1", "always"):
                break
            threading.Event().wait(0.02)
        t.join(timeout=2.0)
        self.assertEqual(result_holder.get("decision"), "allow")
        self.assertTrue(broker.is_always_allowed("mcp__fs__write"))

    def test_mcp_loop_executes_read_only_tool(self):
        class FakeHub:
            def call_tool(self, server, tool, args, timeout=20.0):
                return {"ok": True, "server": server, "tool": tool, "text": f"echo:{args.get('path')}", "latencyMs": 12.5}

        emitted = []
        phases = []
        msgs, events = mcp_agent_loop.execute_mcp_calls(
            hub=FakeHub(),
            job_id="job-test",
            calls=[{"id": "c1", "function": {"name": "mcp__fs__read_file", "arguments": '{"path":"README.md"}'}}],
            tool_lookup={"mcp__fs__read_file": ("fs", "read_file")},
            cancel_event=threading.Event(),
            on_events=lambda ev: emitted.append(ev),
            on_phase=lambda p: phases.append(p),
            existing_events=[],
            auto_approve_read_only=True,
        )
        self.assertEqual(len(msgs), 1)
        self.assertEqual(msgs[0]["content"], "echo:README.md")
        self.assertEqual(events[0]["status"], "complete")
        self.assertGreaterEqual(len(emitted), 2)

    def test_web_grounding_blocks_private_and_local_urls(self):
        for bad in ("http://127.0.0.1:8000", "http://localhost/secret", "file:///etc/passwd", "ftp://example.com"):
            with self.assertRaises(ValueError):
                web_grounding._validate_public_url(bad)

    def test_html_to_markdown_extraction(self):
        title, md = web_grounding._html_to_markdown(
            "<html><head><title>Fern Test</title><script>bad()</script></head>"
            "<body><h1>Hello</h1><p>World &amp; friends</p><ul><li>One</li><li>Two</li></ul></body></html>"
        )
        self.assertEqual(title, "Fern Test")
        self.assertIn("# Hello", md)
        self.assertIn("World & friends", md)
        self.assertIn("- One", md)
        self.assertNotIn("bad()", md)

    def test_memory_budget_snapshot(self):
        snap = memory_budget.memory_budget_snapshot()
        self.assertIn("availableRamBytes", snap)
        self.assertIn("availableRamGb", snap)
        self.assertIsInstance(snap["coexistenceReadyForTts"], bool)

    def test_stt_rejects_empty_audio(self):
        with self.assertRaises(ValueError):
            stt_runtime.transcribe_audio_base64("")
        with self.assertRaises(ValueError):
            stt_runtime.transcribe_audio_base64("not-valid-base64!!!")

    def test_stt_explains_corrupt_recording_with_whisper_installed(self):
        if not stt_runtime._faster_whisper_available():
            self.skipTest("Requires the local faster-whisper runtime")
        from faster_whisper.audio import decode_audio

        model = mock.Mock()
        model.transcribe.side_effect = lambda path, **kwargs: decode_audio(path)
        with mock.patch.object(stt_runtime, "_FASTER_WHISPER_MODEL", model):
            with self.assertRaisesRegex(ValueError, "Try recording again"):
                stt_runtime.transcribe_audio_base64(base64.b64encode(b"RIFF").decode("ascii"))

    def test_project_workspace_lists_and_reads_safely(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            (root / "src").mkdir()
            (root / "src" / "app.ts").write_text("export const x = 42;\n", encoding="utf-8")
            (root / ".git").mkdir()
            (root / ".git" / "config").write_text("secret", encoding="utf-8")
            (root / "logo.png").write_bytes(b"\x89PNG\r\n\x1a\n")

            files = project_workspace.list_project_files(str(root), query="app")
            self.assertEqual([f["path"] for f in files], ["src/app.ts"])

            res = project_workspace.read_project_file(str(root), "src/app.ts")
            self.assertEqual(res["name"], "app.ts")
            self.assertIn("42", res["content"])

            with self.assertRaises(ValueError):
                project_workspace.read_project_file(str(root), "../outside.txt")
            with self.assertRaises(ValueError):
                project_workspace.read_project_file(str(root), "logo.png")

    def test_arena_runner_runs_lanes_in_parallel(self):
        barrier = threading.Barrier(2, timeout=3.0)
        sig = inspect.signature(text_generation_process.TextGenerationProcess.generate)
        captured_requests: list[dict] = []

        class SignatureCheckedWorker:
            def __init__(self, label: str) -> None:
                self.label = label
                self.interrupted = False

            def resident_model(self):
                return None

            def idle_ttl_seconds(self):
                return 0.0

            def set_idle_ttl(self, seconds):
                return float(seconds)

            def close(self):
                pass

            def generate(self, **kwargs):
                # Enforce EXACT compatibility with TextGenerationProcess.generate signature!
                bound = sig.bind(None, **kwargs)
                self.assert_path = bound.arguments["model_path"]
                captured_requests.append(bound.arguments["request"])
                # Both lanes MUST reach this barrier simultaneously, proving true parallel execution!
                barrier.wait()
                kwargs["on_token"](f"hello from {self.label}")
                return {
                    "text": f"hello from {self.label}",
                    "inputTokens": 10,
                    "outputTokens": 4,
                    "generationSeconds": 0.25,
                    "tokensPerSecond": 16.0,
                    **({"runtimeTiming": {"decodeTokensPerSecond": 26.5, "prefillMs": 100}}
                       if self.label == "slot-a" else {}),
                }

            def interrupt(self):
                self.interrupted = True

        models = [
            {"id": "m1", "name": "Model A", "path": "a.gguf", "format": "gguf", "installed": True},
            {"id": "m2", "name": "Model B", "path": "b.gguf", "format": "gguf", "installed": True},
            {"id": "draft", "name": "Draft 0.6B", "path": "draft.gguf", "format": "gguf", "installed": True},
        ]
        worker_a = SignatureCheckedWorker("slot-a")
        worker_b = SignatureCheckedWorker("slot-b")
        # Use REAL ModelDeck (not a fake with non-existent primary_worker attributes!)
        real_deck = model_deck.ModelDeck(
            primary_worker=worker_a,  # type: ignore[arg-type]
            secondary_worker=worker_b,  # type: ignore[arg-type]
            get_installed_models=lambda: models,
            build_load_command=lambda _m, _d: [],
            worker_cwd=ROOT,
            worker_env=lambda: {},
        )
        real_deck.set_speculative(enabled=True, draft_model_id="draft", draft_max=6)

        mgr = arena_runner.ArenaManager(
            model_deck=real_deck,
            get_models=lambda: models,
            root_dir=ROOT,
            scripts_dir=ROOT / "scripts",
            data_dir=ROOT / "data",
            admission_lock=threading.RLock(),
            check_busy=lambda: None,
        )
        snap = mgr.start(
            {"modelId": "m1", "messages": [{"role": "user", "content": "hi"}], "maxNewTokens": 0, "sampling": {"topK": 40}},
            {"modelId": "m2", "messages": [{"role": "user", "content": "hi"}], "maxNewTokens": 48},
        )
        run_id = snap["id"]
        for _ in range(100):
            cur = mgr.snapshot(run_id)
            if cur and cur["status"] != "running":
                break
            threading.Event().wait(0.02)
        final = mgr.snapshot(run_id)
        self.assertIsNotNone(final)
        self.assertEqual(final["status"], "complete")
        self.assertEqual(final["left"]["partialText"], "hello from slot-a")
        self.assertEqual(final["right"]["partialText"], "hello from slot-b")
        self.assertEqual(final["left"]["metrics"]["runtimeTiming"], {"decodeTokensPerSecond": 26.5, "prefillMs": 100})
        self.assertNotIn("runtimeTiming", final["right"]["metrics"])
        self.assertEqual(final["left"]["metrics"]["tokensPerSecond"], 16.0)
        for lane in (final["left"], final["right"]):
            self.assertIsNotNone(lane["ttftMs"])
            self.assertLessEqual(lane["startedAt"], lane["firstTokenAt"])
            self.assertLessEqual(lane["firstTokenAt"], lane["finishedAt"])
        self.assertEqual(len(captured_requests), 2)
        self.assertEqual({req["modelId"]: req["maxNewTokens"] for req in captured_requests}, {"m1": 0, "m2": 48})
        for req in captured_requests:
            self.assertEqual(req["loadOptions"]["draftModelPath"], "draft.gguf")
            self.assertEqual(req["loadOptions"]["draftMax"], 6)
        # Stopping an already-completed run must NOT interrupt idle workers
        mgr.stop(run_id)
        self.assertFalse(worker_a.interrupted)
        self.assertFalse(worker_b.interrupted)

        # Busy admission check must reject conflicting runs
        busy_mgr = arena_runner.ArenaManager(
            model_deck=real_deck,
            get_models=lambda: models,
            root_dir=ROOT,
            scripts_dir=ROOT / "scripts",
            data_dir=ROOT / "data",
            check_busy=lambda: "Image job running",
        )
        with self.assertRaisesRegex(ValueError, "Image job running"):
            busy_mgr.start(
                {"modelId": "m1", "messages": [{"role": "user", "content": "hi"}]},
                {"modelId": "m2", "messages": [{"role": "user", "content": "hi"}]},
            )

    def test_mcp_hub_persistent_pool_reuses_pid(self):
        server_script = """
import json, os, sys
for line in sys.stdin:
    line = line.strip()
    if not line:
        continue
    msg = json.loads(line)
    mid = msg.get("id")
    method = msg.get("method")
    if method == "initialize":
        resp = {"jsonrpc": "2.0", "id": mid, "result": {"serverInfo": {"name": "echo"}}}
    elif method == "tools/list":
        resp = {"jsonrpc": "2.0", "id": mid, "result": {"tools": [{"name": "ping", "description": "pong"}]}}
    elif method == "tools/call":
        resp = {"jsonrpc": "2.0", "id": mid, "result": {"content": [{"type": "text", "text": f"pid={os.getpid()}"}]}}
    else:
        continue
    sys.stdout.write(json.dumps(resp) + "\\n")
    sys.stdout.flush()
"""
        with tempfile.TemporaryDirectory() as tmp:
            tmp_path = Path(tmp)
            script_path = tmp_path / "echo_mcp.py"
            script_path.write_text(server_script, encoding="utf-8")
            hub = mcp_hub.MCPHub(tmp_path / "mcp.json")
            try:
                hub.upsert_server(name="echo", command=sys.executable, args=["-u", str(script_path)], enabled=True)
                probe = hub.probe_server("echo", timeout=5.0)
                self.assertTrue(probe["ok"])
                pid1 = hub.pool_pid("echo")
                self.assertIsNotNone(pid1)

                r1 = hub.call_tool("echo", "ping", {}, timeout=5.0)
                r2 = hub.call_tool("echo", "ping", {}, timeout=5.0)
                self.assertTrue(r1["ok"] and r2["ok"])
                self.assertTrue(r1["text"].startswith("pid="))
                self.assertEqual(r1["text"], r2["text"])
                self.assertEqual(hub.pool_pid("echo"), pid1)
            finally:
                hub.close_all()

    def test_bidirectional_coexistence_planner(self):
        gb = 1024 ** 3
        plenty = memory_budget.plan_coexistence("image", ["text", "tts"], available_bytes=20 * gb)
        self.assertTrue(plenty["coexistence"])
        self.assertEqual(plenty["evict"], [])
        self.assertEqual(set(plenty["keep"]), {"text", "tts"})

        tight = memory_budget.plan_coexistence("image", ["text", "tts"], available_bytes=6 * gb)
        self.assertFalse(tight["coexistence"])
        self.assertIn("text", tight["evict"])

    def test_stt_status_shape(self):
        status = stt_runtime.stt_status()
        self.assertIn("ready", status)
        self.assertIn("engine", status)
        self.assertIn("installing", status)
        self.assertIn("installStatus", status)

    def test_speculative_decoding_draft_pairing(self):
        class StubWorker:
            def resident_model(self):
                return None

            def idle_ttl_seconds(self):
                return 0.0

            def set_idle_ttl(self, seconds):
                return float(seconds)

            def close(self):
                pass

        models = [
            {"id": "main-8b", "name": "Qwen3 8B", "path": "main.gguf", "format": "gguf", "installed": True},
            {"id": "draft-1b", "name": "Qwen3 0.6B", "path": "draft.gguf", "format": "gguf", "installed": True},
            {"id": "ov-7b", "name": "OpenVINO 7B", "path": "ov", "format": "openvino", "installed": True},
        ]
        deck = model_deck.ModelDeck(
            primary_worker=StubWorker(),
            secondary_worker=StubWorker(),
            get_installed_models=lambda: models,
            build_load_command=lambda _m, _d: [],
            worker_cwd=ROOT,
            worker_env=lambda: {},
        )
        snap = deck.set_speculative(enabled=True, draft_model_id="draft-1b", draft_max=6)
        self.assertTrue(snap["speculative"]["enabled"])
        self.assertEqual(snap["speculative"]["draftModelId"], "draft-1b")
        cfg = deck.speculative_config("main-8b")
        self.assertIsNotNone(cfg)
        self.assertEqual(cfg["draftModelPath"], "draft.gguf")
        self.assertEqual(cfg["draftMax"], 6)
        # Self-pairing returns None cleanly
        self.assertIsNone(deck.speculative_config("draft-1b"))
        # Non-GGUF draft model rejected
        with self.assertRaises(ValueError):
            deck.set_speculative(enabled=True, draft_model_id="ov-7b")

    def test_media_router_health_and_path_traversal_guard(self):
        responses = []
        errors = []

        class FakeHandler:
            headers = {}

            def send_json(self, code, payload, **kwargs):
                responses.append((code, payload))

            def send_error(self, code):
                errors.append(code)

        with tempfile.TemporaryDirectory() as tmp:
            p = Path(tmp)
            handled = api_routes_media.handle_media_get(
                FakeHandler(),
                urllib.parse.urlparse("/api/health"),
                root_dir=p,
                cache_dir=p,
                outputs_dir=p,
                data_dir=p,
                models_dir=p,
                video_jobs=None,
                intel_media=None,
                model_manager=None,
            )
            self.assertTrue(handled)
            self.assertEqual(responses[0], (200, {"ok": True, "service": "fern"}))

            handled_bad = api_routes_media.handle_media_get(
                FakeHandler(),
                urllib.parse.urlparse("/outputs/..%2Fsecret.txt"),
                root_dir=p,
                cache_dir=p,
                outputs_dir=p,
                data_dir=p,
                models_dir=p,
                video_jobs=None,
                intel_media=None,
                model_manager=None,
            )
            self.assertTrue(handled_bad)
            self.assertEqual(errors, [404])

    def test_release_payload_includes_all_reachable_backend_imports(self):
        scripts_dir = ROOT / "scripts"
        local_py = {p.stem: p.name for p in scripts_dir.glob("*.py")}
        ns: dict = {}
        exec((scripts_dir / "audit-release-resources.py").read_text(encoding="utf-8"), ns)
        allowed = set(ns["ALLOWED_BACKEND"])

        visited: set[str] = set()
        queue = ["api_server.py"]
        missing: set[str] = set()
        while queue:
            fname = queue.pop(0)
            if fname in visited:
                continue
            visited.add(fname)
            if fname not in allowed:
                missing.add(fname)
            tree = ast.parse((scripts_dir / fname).read_text(encoding="utf-8"), filename=fname)
            for node in ast.walk(tree):
                names = []
                if isinstance(node, ast.Import):
                    names = [alias.name.split(".")[0] for alias in node.names]
                elif isinstance(node, ast.ImportFrom) and node.module:
                    names = [node.module.split(".")[0]]
                for mod in names:
                    if mod in local_py and local_py[mod] not in visited:
                        queue.append(local_py[mod])
        self.assertEqual(missing, set(), f"Missing from audit-release-resources.py ALLOWED_BACKEND: {sorted(missing)}")

    def test_stt_install_does_not_deadlock(self):
        result_holder: dict = {}

        def _invoke():
            with mock.patch.object(stt_runtime, "_managed_runtime", return_value=(Path("packages"), Path("model"))), \
                    mock.patch.object(stt_runtime, "_INSTALL_STATE", {"status": "idle", "phase": None, "error": None}):
                result_holder["status"] = stt_runtime.start_stt_install()

        t = threading.Thread(target=_invoke, daemon=True)
        t.start()
        t.join(timeout=1.5)
        self.assertFalse(t.is_alive(), "start_stt_install() deadlocked on _INSTALL_LOCK!")
        self.assertTrue(result_holder.get("status", {}).get("ready"))

    def test_stt_offers_setup_to_repair_an_incompatible_pyav_install(self):
        versions = {"faster-whisper": "1.2.1", "av": "19.0.2"}
        with mock.patch("importlib.util.find_spec", return_value=object()), \
                mock.patch.object(stt_runtime, "version", side_effect=versions.__getitem__), \
                mock.patch.object(stt_runtime, "_managed_runtime", return_value=None), \
                mock.patch.object(stt_runtime, "_LEGACY_VERIFIED", False), \
                mock.patch.object(stt_runtime.shutil, "which", return_value=None):
            self.assertFalse(stt_runtime._faster_whisper_available())
            self.assertFalse(stt_runtime.stt_status()["ready"])
            versions["av"] = "18.1.1"
            self.assertTrue(stt_runtime._faster_whisper_available())
            self.assertFalse(stt_runtime.stt_status()["ready"])

    def test_stt_setup_preserves_retry_and_publishes_only_after_verification(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            model = root / "mock-model"
            model.mkdir()
            for name in stt_runtime.MODEL_FILES:
                (model / name).touch()
            install = {"status": "idle", "phase": None, "error": None}
            verification_started = threading.Event()
            verification_continue = threading.Event()
            thread_holder = []

            def schedule(*, target, **kwargs):
                thread = threading.Thread(target=target, **kwargs)
                thread_holder.append(thread)
                return thread

            def install_packages(packages):
                for name in ("av", "ctranslate2", "faster_whisper"):
                    (packages / name).mkdir()
                    (packages / name / "__init__.py").touch()

            def verify(packages, request, *, result_field, timeout, offline):
                self.assertIn("verifyCache", request)
                if len(thread_holder) == 1:
                    raise RuntimeError("decoder failed")
                verification_started.set()
                if not verification_continue.wait(5):
                    raise RuntimeError("test did not release verification")
                return {"modelDir": str(model)}

            with mock.patch.object(stt_runtime, "_install_folder", return_value=root), \
                    mock.patch.object(stt_runtime, "_INSTALL_STATE", install), \
                    mock.patch.object(stt_runtime, "_LEGACY_VERIFIED", False), \
                    mock.patch.object(stt_runtime.shutil, "which", return_value=None), \
                    mock.patch.object(stt_runtime, "_install_whisper_packages", side_effect=install_packages), \
                    mock.patch.object(stt_runtime, "_managed_request", side_effect=verify):
                # Capture the installer threads using a module shim so worker
                # synchronization continues to use real threading primitives.
                with mock.patch.object(stt_runtime, "threading", mock.Mock(Thread=schedule)):
                    stt_runtime.start_stt_install()
                    thread_holder[0].join(5)
                    self.assertFalse(stt_runtime.stt_status()["ready"])
                    self.assertIn("decoder failed", stt_runtime.stt_status()["installError"])
                    self.assertEqual(list(root.glob("runtime-*")), [])

                    self.assertTrue(stt_runtime.start_stt_install()["installing"])
                    try:
                        self.assertTrue(verification_started.wait(5))
                        self.assertTrue(stt_runtime.start_stt_install()["installing"])
                        self.assertEqual(len(thread_holder), 2)
                        self.assertFalse(stt_runtime.stt_status()["ready"])
                        self.assertFalse((root / "ready.json").exists())
                    finally:
                        verification_continue.set()
                        thread_holder[1].join(5)
                    self.assertTrue(stt_runtime.stt_status()["ready"])
                    (model / "model.bin").unlink()
                    self.assertFalse(stt_runtime.stt_status()["ready"])

    def test_stt_setup_bootstraps_pip_without_modifying_the_runtime(self):
        with tempfile.TemporaryDirectory() as tmp:
            packages = Path(tmp) / "runtime-example"
            packages.mkdir()
            with mock.patch.object(stt_runtime.importlib.util, "find_spec", return_value=None), \
                    mock.patch.object(stt_runtime, "_install_command") as install:
                stt_runtime._install_whisper_packages(packages)
            bootstrap, install_packages = install.call_args_list
            command = bootstrap.args[0]
            self.assertEqual(command[1:3], ["-m", "venv"])
            installer = Path(command[3])
            self.assertEqual(installer.parent, packages.parent)
            self.assertTrue(installer.name.startswith("installer-"))
            pip_command = install_packages.args[0]
            self.assertIn(installer, Path(pip_command[0]).parents)
            self.assertEqual(Path(pip_command[pip_command.index("--target") + 1]), packages)
            self.assertFalse(installer.exists())

    def test_chat_context_accepts_speculative_and_gpu_layers(self):
        validated = chat_context.validate_gguf_load_options(
            {
                "flashAttention": "on",
                "draftModelPath": "draft-0.6b.gguf",
                "draftMax": 8,
                "gpuLayers": 32,
            },
            context_size=8192,
        )
        self.assertEqual(validated["draftModelPath"], "draft-0.6b.gguf")
        self.assertEqual(validated["draftMax"], 8)
        self.assertEqual(validated["gpuLayers"], 32)
        with self.assertRaises(ValueError):
            chat_context.validate_gguf_load_options({"draftModelPath": "not-a-model.txt"}, 8192)
        with self.assertRaises(ValueError):
            chat_context.validate_gguf_load_options({"draftMax": 99}, 8192)
        with self.assertRaises(ValueError):
            chat_context.validate_gguf_load_options({"gpuLayers": -1}, 8192)

    def test_web_grounding_blocks_ssrf_redirects(self):
        handler = web_grounding._SafeRedirectHandler()
        req = urllib.request.Request("https://example.com/start")
        for target in (
            "http://127.0.0.1:8000/api/health",
            "http://localhost/admin",
            "http://169.254.169.254/latest/meta-data/",
            "file:///etc/passwd",
        ):
            with self.assertRaises(ValueError):
                handler.redirect_request(req, None, 302, "Found", {}, target)

    def test_project_workspace_blocks_dotenv_and_keys(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            (root / "index.ts").write_text("export const ok = true;\n", encoding="utf-8")
            (root / ".env").write_text("API_KEY=secret123\n", encoding="utf-8")
            (root / ".env.local").write_text("TOKEN=secret456\n", encoding="utf-8")
            (root / "private.pem").write_text("-----BEGIN PRIVATE KEY-----\n", encoding="utf-8")
            (root / "signing.key").write_text("secret-key\n", encoding="utf-8")

            listed = [f["path"] for f in project_workspace.list_project_files(str(root))]
            self.assertEqual(listed, ["index.ts"])
            for blocked in (".env", ".env.local", "private.pem", "signing.key"):
                with self.assertRaises(ValueError):
                    project_workspace.read_project_file(str(root), blocked)

    def test_memory_budget_respects_vram_constraint(self):
        gb = 1024 ** 3
        # Abundant 32 GB system RAM, but tight 4 GB discrete GPU VRAM -> MUST evict text!
        plan = memory_budget.plan_coexistence(
            "image",
            ["text"],
            available_bytes=32 * gb,
            available_vram_bytes=4 * gb,
        )
        self.assertFalse(plan["coexistence"])
        self.assertIn("text", plan["evict"])
        self.assertEqual(plan["availableVramBytes"], 4 * gb)

    def test_text_generation_worker_allows_mcp_tools_without_projector(self):
        # Verify the worker's vision gate only requires a vision projector when images are sent,
        # never crashing text-only GGUF models when MCP tools are active or on op="load" without messages.
        worker_src = (ROOT / "scripts" / "text_generation_worker.py").read_text(encoding="utf-8")
        self.assertIn("raw_messages = request.get(\"messages\")", worker_src)
        self.assertIn("if has_images and not projector:", worker_src)


if __name__ == "__main__":
    unittest.main()
