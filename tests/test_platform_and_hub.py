from __future__ import annotations

import base64
import json
import struct
import sys
import tempfile
import threading
import time
import unittest
import urllib.error
import urllib.request
from pathlib import Path
from unittest import mock

ROOT = Path(__file__).resolve().parents[1]
SCRIPTS = ROOT / "scripts"
if str(SCRIPTS) not in sys.path:
    sys.path.insert(0, str(SCRIPTS))

import gguf_metadata
import hardware_inventory
import hf_model_hub
import local_ai_server
import mcp_hub
from text_generation_process import TextGenerationProcess


def _write_synthetic_gguf(path: Path) -> None:
    """Create a minimal valid GGUF v3 header with arch, file_type, and KV geometry."""
    def pack_str(text: str) -> bytes:
        raw = text.encode("utf-8")
        return struct.pack("<Q", len(raw)) + raw

    def kv_str(key: str, val: str) -> bytes:
        return pack_str(key) + struct.pack("<I", 8) + pack_str(val)

    def kv_u32(key: str, val: int) -> bytes:
        return pack_str(key) + struct.pack("<I", 4) + struct.pack("<I", val)

    entries = [
        kv_str("general.architecture", "qwen2"),
        kv_str("general.name", "Qwen3-8B-Instruct"),
        kv_u32("general.file_type", 15),  # Q4_K_M
        kv_u32("qwen2.context_length", 32768),
        kv_u32("qwen2.block_count", 32),
        kv_u32("qwen2.embedding_length", 4096),
        kv_u32("qwen2.attention.head_count", 32),
        kv_u32("qwen2.attention.head_count_kv", 8),
        kv_str("tokenizer.chat_template", "{% for m in messages %}{{ m.content }}{% endfor %}"),
    ]
    header = b"GGUF" + struct.pack("<IQQ", 3, 1, len(entries)) + b"".join(entries)
    path.write_bytes(header)


class HardwareInventoryTests(unittest.TestCase):
    def test_system_memory_returns_positive_bytes(self) -> None:
        mem = hardware_inventory.system_memory()
        self.assertGreater(mem["totalBytes"], 0)
        self.assertGreaterEqual(mem["availableBytes"], 0)
        self.assertLessEqual(mem["availableBytes"], mem["totalBytes"])

    def test_estimate_model_fit_all_verdicts(self) -> None:
        fake_hw = {
            "memory": {"totalBytes": 32 * 1024**3, "availableBytes": 20 * 1024**3},
            "gpus": [{"name": "Intel Arc B580", "vendor": "intel", "deviceType": "discrete", "totalMemoryBytes": 12 * 1024**3}],
        }
        full_gpu = hardware_inventory.estimate_model_fit(5 * 1024**3, context_size=8192, hardware=fake_hw)
        self.assertEqual(full_gpu["verdict"], "full-gpu")

        partial = hardware_inventory.estimate_model_fit(11 * 1024**3, context_size=8192, hardware=fake_hw)
        self.assertEqual(partial["verdict"], "partial-offload")

        no_gpu_hw = {"memory": {"totalBytes": 32 * 1024**3, "availableBytes": 20 * 1024**3}, "gpus": []}
        cpu_only = hardware_inventory.estimate_model_fit(5 * 1024**3, context_size=8192, hardware=no_gpu_hw)
        self.assertEqual(cpu_only["verdict"], "cpu-only")

        too_large = hardware_inventory.estimate_model_fit(40 * 1024**3, context_size=8192, hardware=fake_hw)
        self.assertEqual(too_large["verdict"], "too-large")

    def test_experimental_intel_metal_uses_the_reported_shared_memory(self) -> None:
        report = {"SPDisplaysDataType": [
            {"spdisplays_vendor": "AMD", "spdisplays_vram_shared": "4 GB"},
            {"spdisplays_vendor": "Intel", "spdisplays_vram_shared": "1536 MB"},
        ]}
        hardware_inventory._intel_metal_shared_memory.cache_clear()
        self.addCleanup(hardware_inventory._intel_metal_shared_memory.cache_clear)
        with (
            mock.patch.object(hardware_inventory.sys, "platform", "darwin"),
            mock.patch.object(hardware_inventory.platform, "machine", return_value="x86_64"),
            mock.patch.object(hardware_inventory.subprocess, "run", return_value=mock.Mock(stdout=json.dumps(report))) as run,
            mock.patch.dict(hardware_inventory.os.environ, {"FERN_EXPERIMENTAL_INTEL_MAC_GGUF_SERVER": ""}),
        ):
            self.assertIsNone(hardware_inventory.experimental_intel_metal_budget())
            run.assert_not_called()
            with mock.patch.dict(hardware_inventory.os.environ, {"FERN_EXPERIMENTAL_INTEL_MAC_GGUF_SERVER": "/fern/llama-server"}):
                self.assertEqual(hardware_inventory.experimental_intel_metal_budget(), 1536 * 1024**2)
                self.assertEqual(hardware_inventory.experimental_intel_metal_budget(), 1536 * 1024**2)
            run.assert_called_once()


class GgufMetadataTests(unittest.TestCase):
    def test_reads_quant_and_kv_geometry(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            model_path = Path(tmp) / "qwen3-8b-Q4_K_M.gguf"
            _write_synthetic_gguf(model_path)
            meta = gguf_metadata.read_metadata(model_path)
            self.assertEqual(meta["general.architecture"], "qwen2")
            self.assertEqual(gguf_metadata.quantization_label(meta, model_path.name), "Q4_K_M")
            # 2 * 32 layers * 8 kv heads * 128 head_dim * 2 bytes (fp16) = 131,072 bytes/token
            self.assertEqual(gguf_metadata.kv_bytes_per_token(meta), 2 * 32 * 8 * 128 * 2)


class LocalAIServerTests(unittest.TestCase):
    def _make_server(self, *, api_key: str = "") -> local_ai_server.LocalAIServerManager:
        fake_models = [{
            "id": "qwen3-8b-local",
            "name": "Qwen3 8B Q4_K_M",
            "path": "/models/qwen3.gguf",
            "format": "gguf",
            "installed": True,
            "supportsTools": True,
            "maxContextSize": 32768,
        }]

        def fake_completion(spec, on_token, on_reasoning, _cancel):
            on_reasoning("step 1")
            on_token("Hello ")
            on_token("Fern!")
            return {
                "text": "Hello Fern!",
                "reasoning": "step 1",
                "inputTokens": 12,
                "outputTokens": 4,
                "tokensPerSecond": 48.5,
                "finishReason": "stop",
            }

        mgr = local_ai_server.LocalAIServerManager(
            list_models=lambda: fake_models,
            resident_model=lambda: {"modelId": "qwen3-8b-local"},
            run_completion=fake_completion,
        )
        mgr.start(host="127.0.0.1", port=0, cors=True, api_key=api_key)
        self.addCleanup(mgr.stop)
        return mgr

    def _request_json(self, url: str, body: dict | None = None, headers: dict | None = None) -> tuple[int, dict]:
        data = json.dumps(body).encode("utf-8") if body is not None else None
        req_headers = {"Content-Type": "application/json", **(headers or {})}
        req = urllib.request.Request(url, data=data, headers=req_headers)
        try:
            with urllib.request.urlopen(req, timeout=10) as resp:
                return resp.status, json.loads(resp.read().decode("utf-8"))
        except urllib.error.HTTPError as err:
            with err:
                return err.code, json.loads(err.read().decode("utf-8"))

    def test_openai_and_anthropic_roundtrips_and_inspector(self) -> None:
        mgr = self._make_server()
        base = mgr.status()["baseUrl"]
        assert base is not None

        code, models = self._request_json(f"{base}/v1/models")
        self.assertEqual(code, 200)
        self.assertEqual(models["data"][0]["id"], "qwen3-8b-local")
        self.assertTrue(models["data"][0]["loaded"])

        # OpenAI non-streaming
        code, chat = self._request_json(f"{base}/v1/chat/completions", {
            "model": "qwen3-8b-local",
            "messages": [{"role": "user", "content": "hi"}],
            "stream": False,
        })
        self.assertEqual(code, 200)
        self.assertEqual(chat["choices"][0]["message"]["content"], "Hello Fern!")
        self.assertEqual(chat["choices"][0]["message"]["reasoning_content"], "step 1")
        self.assertEqual(chat["timings"]["tokens_per_second"], 48.5)

        # OpenAI streaming SSE
        req = urllib.request.Request(
            f"{base}/v1/chat/completions",
            data=json.dumps({
                "model": "qwen3-8b-local",
                "messages": [{"role": "user", "content": "stream"}],
                "stream": True,
            }).encode("utf-8"),
            headers={"Content-Type": "application/json"},
        )
        with urllib.request.urlopen(req, timeout=10) as resp:
            sse_text = resp.read().decode("utf-8")
        self.assertIn("Hello ", sse_text)
        self.assertIn("Fern!", sse_text)
        self.assertIn("data: [DONE]", sse_text)

        # Anthropic non-streaming
        code, anth = self._request_json(f"{base}/v1/messages", {
            "model": "qwen3-8b-local",
            "max_tokens": 128,
            "messages": [{"role": "user", "content": "hi claude"}],
        })
        self.assertEqual(code, 200)
        self.assertEqual(anth["type"], "message")
        self.assertEqual(anth["content"][0]["text"], "Hello Fern!")

        # Anthropic streaming SSE
        req_a = urllib.request.Request(
            f"{base}/v1/messages",
            data=json.dumps({
                "model": "qwen3-8b-local",
                "max_tokens": 128,
                "stream": True,
                "messages": [{"role": "user", "content": "hi stream"}],
            }).encode("utf-8"),
            headers={"Content-Type": "application/json"},
        )
        with urllib.request.urlopen(req_a, timeout=10) as resp:
            anth_sse = resp.read().decode("utf-8")
        self.assertIn("event: message_start", anth_sse)
        self.assertIn("event: content_block_delta", anth_sse)
        self.assertIn("event: message_stop", anth_sse)

        # Embeddings
        code, emb = self._request_json(f"{base}/v1/embeddings", {"input": ["hello world"], "dimensions": 128})
        self.assertEqual(code, 200)
        self.assertEqual(len(emb["data"][0]["embedding"]), 128)

        # Inspector captured traffic
        status = mgr.status()
        self.assertGreaterEqual(status["requestCount"], 5)
        self.assertTrue(any(r["path"] == "/v1/messages" for r in status["recentRequests"]))

    def test_api_key_enforcement(self) -> None:
        mgr = self._make_server(api_key="fern-secret-key")
        base = mgr.status()["baseUrl"]
        assert base is not None

        code, _ = self._request_json(f"{base}/v1/models")
        self.assertEqual(code, 401)

        code, _ = self._request_json(f"{base}/v1/models", headers={"Authorization": "Bearer fern-secret-key"})
        self.assertEqual(code, 200)

        code, _ = self._request_json(f"{base}/v1/models", headers={"x-api-key": "fern-secret-key"})
        self.assertEqual(code, 200)

    def test_explicit_unknown_model_never_runs_resident_inference(self) -> None:
        mgr = self._make_server()
        base = mgr.status()["baseUrl"]
        chat = {"messages": [{"role": "user", "content": "Hi"}]}
        cases = {
            "/v1/chat/completions": chat,
            "/v1/completions": {"prompt": "Hi"},
            "/v1/responses": {"input": "Hi"},
            "/v1/messages": chat,
        }
        with mock.patch.object(mgr, "_run_completion") as generate:
            for endpoint, prompt in cases.items():
                with self.subTest(endpoint=endpoint):
                    code, result = self._request_json(base + endpoint, {**prompt, "model": "missing"})
                    self.assertEqual(code, 404)
                    error = result["error"]
                    if endpoint == "/v1/messages":
                        self.assertEqual(result["type"], "error")
                        self.assertEqual(error["type"], "not_found_error")
                    else:
                        self.assertEqual(error["code"], "model_not_found")
                    self.assertIn("missing", error["message"])
            generate.assert_not_called()
        for selection in ({}, {"model": "auto"}, {"model": "qwen3-8b-local"}):
            code, response = self._request_json(base + "/v1/chat/completions", {**chat, **selection})
            self.assertEqual(code, 200)
            self.assertEqual(response["model"], "qwen3-8b-local")
        configured = mgr._list_models()
        alternate = {"id": "other", "name": configured[0]["name"], "installed": True}
        with mock.patch.object(mgr, "_list_models", return_value=[*configured, alternate]):
            code, response = self._request_json(base + "/v1/chat/completions", {**chat, "model": "other"})
            self.assertEqual(code, 200)
            self.assertEqual(response["model"], "other")
            code, _ = self._request_json(base + "/v1/chat/completions", {**chat, "model": alternate["name"]})
            self.assertEqual(code, 400)

    def test_gguf_chat_preserves_tool_ids_and_other_protocols_reject_tools(self) -> None:
        mgr = self._make_server()
        base = mgr.status()["baseUrl"]
        calls = [{"id": "call_example", "type": "function",
                  "function": {"name": "lookup", "arguments": "{}"}}]
        turns = [
            {"role": "user", "content": "Look up the inventory"},
            {"role": "assistant", "content": None, "tool_calls": calls},
            {"role": "tool", "tool_call_id": "call_example", "content": "6 items"},
        ]
        tools = [{"type": "function", "function": {"name": "lookup"}}]
        with mock.patch.object(mgr, "_run_completion", return_value={"text": "6 items"}) as generate:
            code, result = self._request_json(base + "/v1/chat/completions",
                                              {"model": "auto", "messages": turns, "tools": tools})
            self.assertEqual(code, 200)
            self.assertEqual(result["choices"][0]["message"]["content"], "6 items")
            spec = generate.call_args.args[0]
            self.assertEqual(spec["tools"], tools)
            self.assertEqual(spec["messages"][1]["tool_calls"], calls)
            self.assertEqual(spec["messages"][2], turns[2])
            for endpoint, prompt in (("/v1/messages", {"messages": turns[:1]}), ("/v1/responses", {"input": "Hi"})):
                code, _ = self._request_json(base + endpoint, {**prompt, "model": "auto", "tools": tools})
                self.assertEqual(code, 400)
            code, _ = self._request_json(base + "/v1/messages", {
                "model": "auto",
                "messages": [{"role": "user", "content": [{"type": "tool_result", "tool_use_id": "call_example"}]}],
            })
            self.assertEqual(code, 400)
            self.assertEqual(generate.call_count, 1)

    def test_embedding_model_is_named_and_output_encoding_is_honored(self) -> None:
        mgr = self._make_server()
        base = mgr.status()["baseUrl"]
        _, catalog = self._request_json(base + "/v1/models")
        available = {entry["id"]: entry for entry in catalog["data"]}
        self.assertEqual(available["fern-local-embed"]["type"], "embedding")
        endpoint = base + "/v1/embeddings"
        code, error = self._request_json(endpoint, {"model": "unknown", "input": "Intel Arc"})
        self.assertEqual(code, 404)
        self.assertEqual(error["error"]["code"], "model_not_found")
        params = {"model": "fern-local-embed", "input": "Intel Arc", "dimensions": 64}
        code, data = self._request_json(endpoint, {**params, "encoding_format": "base64"})
        self.assertEqual(code, 200)
        self.assertEqual(data["model"], "fern-local-embed")
        vector = struct.unpack("<64f", base64.b64decode(data["data"][0]["embedding"]))
        _, floats = self._request_json(endpoint, params)
        self.assertEqual(len(floats["data"][0]["embedding"]), 64)
        for actual, expected in zip(vector, floats["data"][0]["embedding"]):
            self.assertAlmostEqual(actual, expected)
        self.assertEqual(self._request_json(endpoint, {**params, "dimensions": 16})[0], 400)
        self.assertEqual(self._request_json(endpoint, {**params, "encoding_format": "other"})[0], 400)

    def test_required_tool_missing_is_an_error_instead_of_a_successful_text_reply(self) -> None:
        mgr = self._make_server()
        endpoint = mgr.status()["baseUrl"] + "/v1/chat/completions"
        payload = {
            "messages": [{"role": "user", "content": "Look up the inventory."}],
            "tools": [{"type": "function", "function": {"name": "lookup"}}],
            "tool_choice": {"type": "function", "function": {"name": "lookup"}},
        }
        status, result = self._request_json(endpoint, payload)
        self.assertEqual(status, 422)
        self.assertIn("required function 'lookup'", result["error"]["message"])
        request = urllib.request.Request(endpoint, data=json.dumps({**payload, "stream": True}).encode(),
                                         headers={"Content-Type": "application/json"})
        with urllib.request.urlopen(request, timeout=10) as response:
            events = response.read().decode()
        self.assertIn("required function 'lookup'", events)
        self.assertIn("data: [DONE]", events)
        self.assertNotIn('"finish_reason": "stop"', events)


class IdleTtlTests(unittest.TestCase):
    def test_idle_ttl_setting_and_timer_cancellation(self) -> None:
        proc = TextGenerationProcess()
        self.assertEqual(proc.idle_ttl_seconds(), 0.0)
        self.assertEqual(proc.set_idle_ttl(300), 300.0)
        self.assertEqual(proc.idle_ttl_seconds(), 300.0)
        self.assertEqual(proc.set_idle_ttl(0), 0.0)
        self.assertEqual(proc.idle_ttl_seconds(), 0.0)


class HfModelHubTests(unittest.TestCase):
    def test_normalize_repo_id(self) -> None:
        self.assertEqual(hf_model_hub.normalize_repo_id("unsloth/Qwen3-8B-GGUF"), "unsloth/Qwen3-8B-GGUF")
        self.assertEqual(
            hf_model_hub.normalize_repo_id("https://huggingface.co/unsloth/Qwen3-8B-GGUF/tree/main"),
            "unsloth/Qwen3-8B-GGUF",
        )
        with self.assertRaises(ValueError):
            hf_model_hub.normalize_repo_id("../escape")

    def test_search_and_inspect_with_mocked_http(self) -> None:
        fake_search = [{
            "id": "unsloth/Qwen3-8B-GGUF",
            "downloads": 50000,
            "likes": 420,
            "tags": ["gguf", "text-generation"],
        }]
        fake_tree = [
            {"type": "file", "path": "Qwen3-8B-Q4_K_M.gguf", "lfs": {"size": 5 * 1024**3}},
            {"type": "file", "path": "Qwen3-8B-Q8_0.gguf", "lfs": {"size": 9 * 1024**3}},
            {"type": "file", "path": "mmproj-F16.gguf", "lfs": {"size": 400 * 1024**2}},
        ]
        fake_hw = {
            "memory": {"totalBytes": 32 * 1024**3, "availableBytes": 20 * 1024**3},
            "gpus": [{"name": "Intel Arc B580", "vendor": "intel", "deviceType": "discrete", "totalMemoryBytes": 12 * 1024**3}],
        }
        with mock.patch.object(hf_model_hub, "_http_get_json", return_value=fake_search):
            results = hf_model_hub.search_gguf_models("qwen3", limit=5)
        self.assertEqual(len(results), 1)
        self.assertEqual(results[0]["repoId"], "unsloth/Qwen3-8B-GGUF")

        with mock.patch.object(hf_model_hub, "_http_get_json", return_value=fake_tree):
            info = hf_model_hub.inspect_gguf_repo("unsloth/Qwen3-8B-GGUF", hardware=fake_hw)
        self.assertEqual(info["recommendedFile"], "Qwen3-8B-Q4_K_M.gguf")
        self.assertEqual(len(info["files"]), 2)
        self.assertEqual(len(info["projectors"]), 1)
        self.assertEqual(info["files"][0]["fit"]["verdict"], "full-gpu")


class McpHubTests(unittest.TestCase):
    def test_crud_and_live_stdio_probe(self) -> None:
        mock_server_code = (
            "import json, sys\n"
            "for line in sys.stdin:\n"
            "    msg = json.loads(line)\n"
            "    mid = msg.get('id')\n"
            "    method = msg.get('method')\n"
            "    if method == 'initialize':\n"
            "        out = {'jsonrpc': '2.0', 'id': mid, 'result': {'serverInfo': {'name': 'mock-mcp', 'version': '1.0'}}}\n"
            "        sys.stdout.write(json.dumps(out) + '\\n'); sys.stdout.flush()\n"
            "    elif method == 'tools/list':\n"
            "        out = {'jsonrpc': '2.0', 'id': mid, 'result': {'tools': [{'name': 'echo', 'description': 'Echo text'}]}}\n"
            "        sys.stdout.write(json.dumps(out) + '\\n'); sys.stdout.flush()\n"
        )
        with tempfile.TemporaryDirectory() as tmp:
            hub = mcp_hub.MCPHub(Path(tmp) / "mcp.json")
            self.assertEqual(hub.list_servers(), [])
            hub.upsert_server(name="demo", command=sys.executable, args=["-u", "-c", mock_server_code])
            servers = hub.list_servers()
            self.assertEqual(len(servers), 1)
            self.assertEqual(servers[0]["name"], "demo")

            probe = hub.probe_server("demo", timeout=8.0)
            self.assertTrue(probe["ok"], probe)
            self.assertEqual(probe["serverInfo"]["name"], "mock-mcp")
            self.assertEqual(probe["tools"][0]["name"], "echo")

            hub.set_enabled("demo", False)
            self.assertFalse(hub.list_servers()[0]["enabled"])
            hub.remove_server("demo")
            self.assertEqual(hub.list_servers(), [])


if __name__ == "__main__":
    unittest.main()
