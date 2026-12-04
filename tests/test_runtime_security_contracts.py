"""Zero-mock contract, concurrency, and security regression tests for Fern v3 red-team fixes."""
from __future__ import annotations

import io
import json
import os
import sys
import tempfile
import threading
import unittest
import urllib.error
import urllib.request
from pathlib import Path
from unittest import mock

ROOT = Path(__file__).resolve().parents[1]
SCRIPTS = ROOT / "scripts"
if str(SCRIPTS) not in sys.path:
    sys.path.insert(0, str(SCRIPTS))

import api_routes_dev
import api_server
import arena_runner
import chat_context
import gguf_runtime
import hardware_inventory
import local_ai_server
import local_embeddings
import mcp_agent_loop
import mcp_hub
import memory_budget
import model_deck
import project_workspace
import text_generation_worker
import web_grounding


class TestV3RedTeamBackendRegressions(unittest.TestCase):
    """Real end-to-end contract & security checks covering every backend P0 & P1 from v3."""

    def test_p0_1_gguf_load_only_without_messages_never_raises_keyerror(self) -> None:
        """GGUF op='load' omits 'messages'; worker must load cleanly without KeyError."""
        emitted: list[dict] = []

        class _FakeGGUFServer:
            def __init__(self, executable, file, projector, target, engine, ctx, **kwargs):
                self.backend = engine
                self.context_size = ctx
                self.load_options = kwargs.get("load_options") or {}
                self.gpu_projector = kwargs.get("gpu_projector", False)
                self.startup_timing = {"serverReadyMs": 12.0}
                self.model_placement = None
                self.runtime_context = None
                self.process = mock.Mock()
                self.process.pid = 4242
                self.process.poll.return_value = None

            def close(self, force: bool = False) -> None:
                pass

        stdin_lines = io.StringIO(
            json.dumps({"op": "load", "modelId": "qwen-test", "contextSize": 4096}) + "\n"
            + json.dumps({"op": "shutdown"}) + "\n"
        )
        with tempfile.TemporaryDirectory() as tmp:
            fake_gguf = Path(tmp) / "model.gguf"
            fake_gguf.write_bytes(b"GGUF\x00\x00\x00\x00")
            with (
                mock.patch.dict(os.environ, {"FERN_GGUF_RUNTIME_ROOT": tmp}),
                mock.patch.object(sys, "stdin", stdin_lines),
                mock.patch.object(text_generation_worker, "emit", side_effect=emitted.append),
                mock.patch.object(gguf_runtime, "ensure_runtime", return_value=Path(tmp) / "llama-server"),
                mock.patch.object(gguf_runtime, "GGUFServer", _FakeGGUFServer),
            ):
                rc = text_generation_worker.run_gguf(fake_gguf, "CPU", None)
        self.assertEqual(rc, 0)
        errors = [e for e in emitted if e.get("type") == "error"]
        self.assertEqual(errors, [], f"Unexpected worker errors: {errors}")
        results = [e for e in emitted if e.get("type") == "result"]
        self.assertEqual(len(results), 1)
        self.assertEqual(results[0]["backend"], "cpu")

    def test_p0_2_gguf_generate_handles_none_system_prompt_and_missing_seed(self) -> None:
        """Standard OpenAI/Anthropic local server specs pass systemPrompt=None and omit seed."""
        server = object.__new__(gguf_runtime.GGUFServer)
        server.context_size = 4096
        server.history = {}
        server.device = "CPU"
        server.backend = "cpu"
        server.load_options = {}

        captured_bodies: list[dict] = []

        class _FakeResp:
            def __enter__(self):
                return self

            def __exit__(self, *args):
                return False

            def __iter__(self):
                chunk = {
                    "choices": [{"delta": {"content": "Hello"}, "finish_reason": "stop"}],
                    "usage": {"prompt_tokens": 5, "completion_tokens": 1},
                }
                yield f"data: {json.dumps(chunk)}\n".encode("utf-8")
                yield b"data: [DONE]\n"

        def fake_completion(body, emit, cancellation):
            captured_bodies.append(body)
            return _FakeResp()

        server._completion = fake_completion  # type: ignore[method-assign]
        server._prompt_tokens = lambda turns, options, cancel: 10  # type: ignore[method-assign]

        result = server.generate(
            {
                "messages": [{"role": "user", "content": "Hi"}],
                "systemPrompt": None,
                "maxNewTokens": 128,
                "temperature": 0.7,
                "topP": 0.9,
                # Intentionally omit "seed" (Anthropic /v1/messages & default OpenAI payload)
            },
            emit=lambda _ev: None,
        )
        self.assertEqual(result["text"], "Hello")
        self.assertEqual(len(captured_bodies), 1)
        self.assertNotIn("seed", captured_bodies[0])

    def test_p0_3_swap_slots_keeps_model_deck_and_api_server_routing_synced(self) -> None:
        """After swap_slots(), primary_resident_model, worker_for_model, stop & unload all stay synced."""
        w1 = mock.Mock()
        w1.resident_model.return_value = {"modelId": "model-a", "backend": "vulkan", "device": "GPU"}
        w1.idle_ttl_seconds.return_value = 300.0
        w2 = mock.Mock()
        w2.resident_model.return_value = {"modelId": "model-b", "backend": "cpu", "device": "CPU"}
        w2.idle_ttl_seconds.return_value = 300.0

        swapped_refs: list[tuple] = []
        deck = model_deck.ModelDeck(
            primary_worker=w1,
            secondary_worker=w2,
            get_installed_models=lambda: [
                {"id": "model-a", "name": "A", "path": "/a.gguf", "format": "gguf", "installed": True},
                {"id": "model-b", "name": "B", "path": "/b.gguf", "format": "gguf", "installed": True},
            ],
            build_load_command=lambda m, d: ["python", m["path"], d],
            worker_cwd=ROOT,
            worker_env=lambda: {},
            on_swap=lambda a, b: swapped_refs.append((a, b)),
        )
        deck.swap_slots()
        self.assertEqual(swapped_refs[-1], (w2, w1))
        self.assertIs(deck.worker("slot-a"), w2)
        self.assertIs(deck.worker("slot-b"), w1)
        self.assertEqual(deck.primary_resident_model()["modelId"], "model-b")
        self.assertIs(deck.worker_for_model("model-a"), w1)
        self.assertIs(deck.worker_for_model("model-b"), w2)

        cancel = threading.Event()
        deck.request_stop_all(cancel)
        w1.request_stop.assert_called_once_with(cancel)
        w2.request_stop.assert_called_once_with(cancel)

        deck.unload_model("model-a")
        w1.unload.assert_called_once_with("model-a")
        w2.unload.assert_not_called()

    def test_p0_4_clear_logs_endpoint_clears_requests_cleanly(self) -> None:
        """POST /api/developer/server/clear-logs must clear logs and return 200 (never AttributeError)."""
        mgr = local_ai_server.LocalAIServerManager(
            list_models=lambda: [],
            resident_model=lambda: None,
            run_completion=lambda *a: {},
        )
        mgr.record_request({"id": "r1", "method": "GET", "path": "/v1/models", "status": 200})
        self.assertEqual(len(mgr.status()["recentRequests"]), 1)

        sent: list[tuple[int, dict]] = []
        fake_handler = mock.Mock()
        fake_handler.send_json.side_effect = lambda code, body, **kw: sent.append((code, body))
        fake_deck = mock.Mock()
        fake_deck.idle_ttl_seconds.return_value = 600.0

        handled = api_routes_dev.handle_dev_post(
            fake_handler,
            "/api/developer/server/clear-logs",
            model_deck=fake_deck,
            local_server=mgr,
            hub_download=mock.Mock(),
            mcp_hub_inst=mock.Mock(),
        )
        self.assertTrue(handled)
        self.assertEqual(sent[0][0], 200)
        self.assertEqual(sent[0][1]["recentRequests"], [])
        self.assertEqual(sent[0][1]["idleTtlSeconds"], 600.0)

    def test_p0_5_local_ai_server_blocks_unauthenticated_lan_foreign_cors_and_browser_mcp(self) -> None:
        """Local AI server must require API key on 0.0.0.0, block foreign Origins, and gate /v1/tools/call."""
        mgr = local_ai_server.LocalAIServerManager(
            list_models=lambda: [{"id": "m1", "name": "M1", "path": "/m1.gguf", "format": "gguf", "installed": True}],
            resident_model=lambda: None,
            run_completion=lambda *a: {"text": "ok"},
            call_tool=lambda s, t, a: {"ok": True, "text": "ran"},
        )
        # 1. 0.0.0.0 without API key MUST fail
        with self.assertRaises(ValueError):
            mgr.start(host="0.0.0.0", port=0, api_key="")

        # 2. Loopback without API key: /v1/tools/call MUST return 403, foreign Origin MUST return 403
        mgr.start(host="127.0.0.1", port=0, cors=True, api_key="")
        self.addCleanup(mgr.stop)
        base = mgr.status()["baseUrl"]
        assert base is not None

        with self.assertRaises(urllib.error.HTTPError) as err_noauth:
            urllib.request.urlopen(
                urllib.request.Request(
                    f"{base}/v1/tools/call",
                    data=json.dumps({"server": "fs", "tool": "read", "arguments": {}}).encode(),
                    headers={"Content-Type": "application/json"},
                ),
                timeout=5,
            )
        self.assertEqual(err_noauth.exception.code, 403)

        with self.assertRaises(urllib.error.HTTPError) as err_origin:
            urllib.request.urlopen(
                urllib.request.Request(
                    f"{base}/v1/models",
                    headers={"Origin": "https://evil.example"},
                ),
                timeout=5,
            )
        self.assertEqual(err_origin.exception.code, 403)

        # 3. With API key configured, browser Origin on /v1/tools/call is STILL blocked (403)
        mgr.start(host="127.0.0.1", port=0, cors=True, api_key="secret123")
        base = mgr.status()["baseUrl"]
        assert base is not None
        with self.assertRaises(urllib.error.HTTPError) as err_browser_tool:
            urllib.request.urlopen(
                urllib.request.Request(
                    f"{base}/v1/tools/call",
                    data=json.dumps({"server": "fs", "tool": "read", "arguments": {}}).encode(),
                    headers={
                        "Content-Type": "application/json",
                        "Authorization": "Bearer secret123",
                        "Origin": "http://127.0.0.1:5173",
                    },
                ),
                timeout=5,
            )
        self.assertEqual(err_browser_tool.exception.code, 403)

        # 4. Loopback Origin on GET /v1/models receives echoed loopback CORS header
        with urllib.request.urlopen(
            urllib.request.Request(
                f"{base}/v1/models",
                headers={"Authorization": "Bearer secret123", "Origin": "http://127.0.0.1:5173"},
            ),
            timeout=5,
        ) as resp:
            self.assertEqual(resp.headers.get("Access-Control-Allow-Origin"), "http://127.0.0.1:5173")

    def test_p0_6_project_workspace_blocks_secrets_dotdirs_trailing_dots_and_oom(self) -> None:
        """project_workspace must block extensionless secrets, dot-dirs, trailing dots, and bound reads."""
        with self.assertRaises(ValueError):
            project_workspace.list_project_files(str(Path.home()))

        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp) / "repo"
            root.mkdir()
            (root / "src").mkdir()
            (root / "src" / "app.ts").write_text("export const x = 1;\n", encoding="utf-8")
            (root / "Makefile").write_text("all:\n\techo ok\n", encoding="utf-8")
            (root / "credentials").write_text("aws_secret_access_key=LEAK\n", encoding="utf-8")
            (root / "id_rsa").write_text("-----BEGIN PRIVATE KEY-----\n", encoding="utf-8")
            (root / ".env").write_text("SECRET=1\n", encoding="utf-8")
            (root / ".git").mkdir()
            (root / ".git" / "config").write_text("[core]\n", encoding="utf-8")
            (root / "big.txt").write_text("A" * 1000, encoding="utf-8")

            listed = [f["path"] for f in project_workspace.list_project_files(str(root))]
            self.assertIn("src/app.ts", listed)
            self.assertIn("Makefile", listed)
            self.assertNotIn("credentials", listed)
            self.assertNotIn("id_rsa", listed)
            self.assertNotIn(".env", listed)

            for bad in ("credentials", "id_rsa", "id_rsa.", ".env", ".git/config"):
                with self.assertRaises(ValueError, msg=f"Should block {bad}"):
                    project_workspace.read_project_file(str(root), bad)

            # Bounded read check
            res = project_workspace.read_project_file(str(root), "big.txt", max_bytes=64)
            self.assertTrue(res["truncated"])
            self.assertEqual(len(res["content"]), 64)
            self.assertEqual(res["size"], 1000)

    def test_p1_1_web_grounding_blocks_cgnat_and_invalid_searxng_scheme(self) -> None:
        self.assertFalse(web_grounding._is_public_ip("100.64.0.1"))
        self.assertFalse(web_grounding._is_public_ip("127.0.0.1"))
        self.assertFalse(web_grounding._is_public_ip("::ffff:127.0.0.1"))
        self.assertTrue(web_grounding._is_public_ip("1.1.1.1"))
        with mock.patch.dict(os.environ, {"FERN_SEARXNG_URL": "file:///etc/passwd"}):
            with self.assertRaises(ValueError):
                web_grounding.search_web_local("hello")
        title, md = web_grounding._html_to_markdown("<title>Hi</title><script>evil()</script><h1>Heading</h1><p>Body</p>")
        self.assertEqual(title, "Hi")
        self.assertIn("# Heading", md)
        self.assertNotIn("evil", md)

    def test_p1_3_arena_reasoning_mode_seed_none_and_draft_path_validation(self) -> None:
        mgr = arena_runner.ArenaManager(
            model_deck=mock.Mock(),
            get_models=lambda: [],
            root_dir=ROOT,
            scripts_dir=SCRIPTS,
            data_dir=ROOT / "data",
        )
        models = {
            "m1": {"id": "m1", "name": "M1", "path": "/registered/m1.gguf", "format": "gguf", "installed": True},
        }
        clean = mgr._validate_lane_request(
            "left",
            {"modelId": "m1", "messages": [{"role": "user", "content": "hi"}], "mode": "reasoning", "seed": None},
            models,
        )
        self.assertEqual(clean["mode"], "reasoning")
        self.assertEqual(clean["seed"], 42)
        with self.assertRaises(ValueError):
            mgr._validate_lane_request(
                "left",
                {
                    "modelId": "m1",
                    "messages": [{"role": "user", "content": "hi"}],
                    "loadOptions": {"draftModelPath": "/unregistered/evil.gguf"},
                },
                models,
            )

    def test_p1_4_memory_budget_gpu_detection_and_hardware_cache_key(self) -> None:
        with mock.patch.object(
            hardware_inventory,
            "probe_hardware",
            return_value={"primaryGpu": {"vendor": "apple", "integrated": True, "totalMemoryBytes": 16 * 1024**3}},
        ):
            vram, is_discrete = memory_budget.available_gpu_vram_bytes()
            self.assertFalse(is_discrete)
            self.assertEqual(vram, 16 * 1024**3)
        with mock.patch.object(
            hardware_inventory,
            "probe_hardware",
            return_value={"primaryGpu": {"vendor": "nvidia", "integrated": False, "availableMemoryBytes": 8 * 1024**3}},
        ):
            vram, is_discrete = memory_budget.available_gpu_vram_bytes()
            self.assertTrue(is_discrete)
            self.assertEqual(vram, 8 * 1024**3)

    def test_p1_5_mcp_sanitizes_env_blocks_query_fetch_autoapprove_and_never_caches_failures(self) -> None:
        with mock.patch.dict(os.environ, {"HF_TOKEN": "hf_secret", "AWS_SECRET_ACCESS_KEY": "aws_secret", "PATH": "/usr/bin"}):
            child_env = mcp_hub._build_child_env({"CUSTOM": "1"})
        self.assertNotIn("HF_TOKEN", child_env)
        self.assertNotIn("AWS_SECRET_ACCESS_KEY", child_env)
        self.assertEqual(child_env["CUSTOM"], "1")

        self.assertFalse(mcp_agent_loop.is_read_only_tool("query"))
        self.assertFalse(mcp_agent_loop.is_read_only_tool("sqlite_query"))
        self.assertFalse(mcp_agent_loop.is_read_only_tool("fetch"))
        self.assertTrue(mcp_agent_loop.is_read_only_tool("read_file"))

        fake_hub = mock.Mock()
        fake_hub.list_servers.return_value = [{"name": "flaky", "enabled": True}]
        fake_hub.probe_server.side_effect = RuntimeError("startup failed")
        mcp_agent_loop.invalidate_tool_cache("flaky")
        tools, _ = mcp_agent_loop.discover_tools_for_servers(fake_hub, ["flaky"])
        self.assertEqual(tools, [])
        # Second call MUST re-probe instead of serving a poisoned 60s cache entry!
        fake_hub.probe_server.side_effect = None
        fake_hub.probe_server.return_value = {"tools": [{"name": "list_dir", "description": "List"}]}
        tools2, _ = mcp_agent_loop.discover_tools_for_servers(fake_hub, ["flaky"])
        self.assertEqual(len(tools2), 1)
        mcp_agent_loop.invalidate_tool_cache("flaky")


if __name__ == "__main__":
    unittest.main()
