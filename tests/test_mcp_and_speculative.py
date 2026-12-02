from __future__ import annotations

import json
import subprocess
import sys
import tempfile
import unittest
import urllib.request
from pathlib import Path
from unittest import mock

ROOT = Path(__file__).resolve().parents[1]
SCRIPTS = ROOT / "scripts"
if str(SCRIPTS) not in sys.path:
    sys.path.insert(0, str(SCRIPTS))

import chat_documents
import fern_mcp_server
import gguf_runtime
import local_ai_server
import mcp_hub


class McpToolExecutionTests(unittest.TestCase):
    def test_list_all_tools_and_call_tool_live_stdio(self) -> None:
        mock_server = (
            "import json, sys\n"
            "for line in sys.stdin:\n"
            "    msg = json.loads(line)\n"
            "    mid = msg.get('id')\n"
            "    method = msg.get('method')\n"
            "    if method == 'initialize':\n"
            "        out = {'jsonrpc': '2.0', 'id': mid, 'result': {'serverInfo': {'name': 'calc', 'version': '1.0'}}}\n"
            "        sys.stdout.write(json.dumps(out) + '\\n'); sys.stdout.flush()\n"
            "    elif method == 'tools/list':\n"
            "        out = {'jsonrpc': '2.0', 'id': mid, 'result': {'tools': [{'name': 'add', 'description': 'Add two numbers', 'inputSchema': {'type': 'object', 'properties': {'a': {'type': 'number'}, 'b': {'type': 'number'}}}}]}}\n"
            "        sys.stdout.write(json.dumps(out) + '\\n'); sys.stdout.flush()\n"
            "    elif method == 'tools/call':\n"
            "        args = msg['params'].get('arguments', {})\n"
            "        total = args.get('a', 0) + args.get('b', 0)\n"
            "        out = {'jsonrpc': '2.0', 'id': mid, 'result': {'content': [{'type': 'text', 'text': str(total)}], 'isError': False}}\n"
            "        sys.stdout.write(json.dumps(out) + '\\n'); sys.stdout.flush()\n"
        )
        with tempfile.TemporaryDirectory() as tmp:
            hub = mcp_hub.MCPHub(Path(tmp) / "mcp.json")
            hub.upsert_server(name="calc", command=sys.executable, args=["-u", "-c", mock_server])

            all_tools = hub.list_all_tools(timeout=8.0)
            self.assertEqual(len(all_tools), 1)
            self.assertEqual(all_tools[0]["qualifiedName"], "mcp__calc__add")
            self.assertEqual(all_tools[0]["openaiTool"]["function"]["name"], "mcp__calc__add")

            res = hub.call_tool("calc", "add", {"a": 19, "b": 23}, timeout=8.0)
            self.assertTrue(res["ok"], res)
            self.assertEqual(res["text"], "42")


class FernAsMcpServerTests(unittest.TestCase):
    def test_jsonrpc_handshake_and_hardware_tool(self) -> None:
        init = fern_mcp_server.handle_jsonrpc_message({"jsonrpc": "2.0", "id": 1, "method": "initialize", "params": {}})
        assert init is not None
        self.assertEqual(init["result"]["serverInfo"]["name"], "fern-local-ai")

        self.assertIsNone(fern_mcp_server.handle_jsonrpc_message({"jsonrpc": "2.0", "method": "notifications/initialized"}))

        listed = fern_mcp_server.handle_jsonrpc_message({"jsonrpc": "2.0", "id": 2, "method": "tools/list", "params": {}})
        assert listed is not None
        tool_names = [t["name"] for t in listed["result"]["tools"]]
        self.assertIn("fern_hardware_info", tool_names)
        self.assertIn("fern_list_models", tool_names)
        self.assertIn("fern_search_hub", tool_names)

        called = fern_mcp_server.handle_jsonrpc_message({
            "jsonrpc": "2.0", "id": 3, "method": "tools/call",
            "params": {"name": "fern_hardware_info", "arguments": {"includeOpenVino": False}},
        })
        assert called is not None
        self.assertFalse(called["result"]["isError"])
        payload = json.loads(called["result"]["content"][0]["text"])
        self.assertIn("memory", payload)
        self.assertIn("gpus", payload)


class HybridRagTests(unittest.TestCase):
    def test_hybrid_bm25_and_trigram_cosine_ranks_semantic_and_exact_passages_first(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            filler = "\n\n".join(f"Section {i}: General gardening notes about watering ferns and soil drainage." for i in range(40))
            target = (
                "Architecture specification for LocalAIServerManager: exposes OpenAI chat completions "
                "and Anthropic messages over localhost port 1234 with Bearer authentication."
            )
            doc = chat_documents.store_document(root, "architecture.txt", f"{filler}\n\n{target}\n\n{filler}".encode("utf-8"))
            # Query uses morphological/camelCase variants ("LocalAIServer", "authenticating", "completions")
            # to verify hybrid BM25 + trigram cosine retrieval ranks the matching passage first.
            retrieved = chat_documents.retrieve_document_context(
                root,
                [doc["id"]],
                [{"role": "user", "content": "How does LocalAIServer expose chat completions and Anthropic messages?"}],
                context_size=2048,
            )
            self.assertTrue(retrieved.passages)
            self.assertIn("LocalAIServerManager", retrieved.passages[0]["text"])


class LocalCompletionsAndMultiGpuTests(unittest.TestCase):
    def test_legacy_completions_and_response_format_propagation(self) -> None:
        captured: list[dict] = []
        fake_models = [{"id": "m1", "name": "Test GGUF", "path": "/m.gguf", "format": "gguf", "installed": True}]

        def fake_run(spec, on_token, _on_r, _c):
            captured.append(spec)
            on_token('{"ok": true}')
            return {"text": '{"ok": true}', "inputTokens": 5, "outputTokens": 4, "tokensPerSecond": 60.0}

        mgr = local_ai_server.LocalAIServerManager(
            list_models=lambda: fake_models,
            resident_model=lambda: {"modelId": "m1"},
            run_completion=fake_run,
        )
        mgr.start(host="127.0.0.1", port=0)
        self.addCleanup(mgr.stop)
        base = mgr.status()["baseUrl"]
        assert base is not None

        req = urllib.request.Request(
            f"{base}/v1/completions",
            data=json.dumps({
                "model": "m1",
                "prompt": "Return JSON",
                "response_format": {"type": "json_object"},
            }).encode("utf-8"),
            headers={"Content-Type": "application/json"},
        )
        with urllib.request.urlopen(req, timeout=10) as resp:
            body = json.loads(resp.read().decode("utf-8"))
        self.assertEqual(body["object"], "text_completion")
        self.assertEqual(body["choices"][0]["text"], '{"ok": true}')
        self.assertEqual(captured[0]["responseFormat"], {"type": "json_object"})

    def test_gguf_select_device_supports_nvidia_vulkan_and_cuda(self) -> None:
        server = object.__new__(gguf_runtime.GGUFServer)
        server.backend = "vulkan"
        server.device = "NVIDIA_GPU"
        nvidia_out = subprocess.CompletedProcess([], 0, stdout="Available devices:\n  Vulkan0: NVIDIA GeForce RTX 4090\n", stderr="")
        with mock.patch("gguf_runtime.sys.platform", "win32"), \
             mock.patch("gguf_runtime.ctypes.WinDLL", create=True), \
             mock.patch("gguf_runtime.subprocess.run", return_value=nvidia_out):
            self.assertEqual(server._select_device(Path("llama-server.exe"), {}, 0), "Vulkan0")

        server.backend = "cuda"
        cuda_out = subprocess.CompletedProcess([], 0, stdout="Available devices:\n  CUDA0: NVIDIA GeForce RTX 4090\n", stderr="")
        with mock.patch("gguf_runtime.subprocess.run", return_value=cuda_out):
            self.assertEqual(server._select_device(Path("llama-server.exe"), {}, 0), "CUDA0")


if __name__ == "__main__":
    unittest.main()
