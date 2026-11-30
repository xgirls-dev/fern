from __future__ import annotations

import json
import sys
import unittest
import urllib.request
from pathlib import Path
from unittest import mock

ROOT = Path(__file__).resolve().parents[1]
SCRIPTS = ROOT / "scripts"
if str(SCRIPTS) not in sys.path:
    sys.path.insert(0, str(SCRIPTS))

import hardware_inventory
import hf_model_hub
import local_ai_server
import local_embeddings
import mlx_runtime


class LocalEmbeddingsTests(unittest.TestCase):
    def test_dense_projection_preserves_semantic_neighborhood(self) -> None:
        v_gpu = local_embeddings.project_dense_embedding("Intel Arc GPU Vulkan inference engine", 384)
        v_gpu_similar = local_embeddings.project_dense_embedding("Intel Arc graphics Vulkan inference", 384)
        v_unrelated = local_embeddings.project_dense_embedding("chocolate croissant pastry baking recipe", 384)
        self.assertEqual(len(v_gpu), 384)
        sim_close = local_embeddings.cosine_similarity(v_gpu, v_gpu_similar)
        sim_far = local_embeddings.cosine_similarity(v_gpu, v_unrelated)
        self.assertGreater(sim_close, sim_far + 0.35)


class ResponsesAndToolsApiTests(unittest.TestCase):
    def test_openai_responses_and_tools_endpoints(self) -> None:
        fake_models = [{"id": "qwen3-local", "name": "Qwen3", "path": "/m.gguf", "format": "gguf", "installed": True}]

        def fake_run(spec, on_token, _on_r, _c):
            on_token("Pong from Responses API")
            return {"text": "Pong from Responses API", "inputTokens": 9, "outputTokens": 5, "tokensPerSecond": 72.0}

        mgr = local_ai_server.LocalAIServerManager(
            list_models=lambda: fake_models,
            resident_model=lambda: {"modelId": "qwen3-local"},
            run_completion=fake_run,
            list_tools=lambda: [{"server": "calc", "tool": "add", "qualifiedName": "mcp__calc__add"}],
            call_tool=lambda s, t, a: {"ok": True, "server": s, "tool": t, "text": str((a.get("a") or 0) + (a.get("b") or 0))},
        )
        mgr.start(host="127.0.0.1", port=0, api_key="test-secret-key")
        self.addCleanup(mgr.stop)
        base = mgr.status()["baseUrl"]
        assert base is not None
        auth_headers = {"Content-Type": "application/json", "Authorization": "Bearer test-secret-key"}

        # POST /v1/responses
        req = urllib.request.Request(
            f"{base}/v1/responses",
            data=json.dumps({"model": "qwen3-local", "instructions": "Be brief", "input": "ping"}).encode("utf-8"),
            headers=auth_headers,
        )
        with urllib.request.urlopen(req, timeout=10) as resp:
            data = json.loads(resp.read().decode("utf-8"))
        self.assertEqual(data["object"], "response")
        self.assertEqual(data["status"], "completed")
        self.assertEqual(data["output_text"], "Pong from Responses API")
        self.assertEqual(data["output"][0]["content"][0]["text"], "Pong from Responses API")

        # GET /v1/tools
        with urllib.request.urlopen(urllib.request.Request(f"{base}/v1/tools", headers=auth_headers), timeout=10) as resp:
            tools_data = json.loads(resp.read().decode("utf-8"))
        self.assertEqual(tools_data["data"][0]["qualifiedName"], "mcp__calc__add")

        # POST /v1/tools/call (authenticated non-browser caller succeeds)
        req_call = urllib.request.Request(
            f"{base}/v1/tools/call",
            data=json.dumps({"server": "calc", "tool": "add", "arguments": {"a": 11, "b": 31}}).encode("utf-8"),
            headers=auth_headers,
        )
        with urllib.request.urlopen(req_call, timeout=10) as resp:
            call_data = json.loads(resp.read().decode("utf-8"))
        self.assertTrue(call_data["ok"])
        self.assertEqual(call_data["text"], "42")


class MlxAndMultiFormatHubTests(unittest.TestCase):
    def test_mlx_capabilities_shape(self) -> None:
        caps = mlx_runtime.mlx_capabilities()
        self.assertIn("supported", caps)
        self.assertIn("available", caps)

    def test_hardware_capabilities_present(self) -> None:
        hw = hardware_inventory.probe_hardware(force_refresh=True, include_openvino=False)
        self.assertIn("capabilities", hw)
        self.assertIn("recommendedFormat", hw["capabilities"])

    def test_hf_hub_search_supports_mlx_and_openvino_formats(self) -> None:
        captured_urls: list[str] = []

        def fake_get(url: str, **_kwargs):
            captured_urls.append(url)
            return [{"id": "mlx-community/Qwen3-8B-4bit", "downloads": 999, "likes": 88, "tags": ["mlx"]}]

        with mock.patch.object(hf_model_hub, "_http_get_json", side_effect=fake_get):
            res_mlx = hf_model_hub.search_gguf_models("qwen3", limit=5, fmt="mlx")
            res_ov = hf_model_hub.search_gguf_models("qwen3", limit=5, fmt="openvino")
        self.assertIn("filter=mlx", captured_urls[0])
        self.assertIn("filter=openvino", captured_urls[1])
        self.assertEqual(res_mlx[0]["format"], "mlx")
        self.assertEqual(res_ov[0]["format"], "openvino")


if __name__ == "__main__":
    unittest.main()
