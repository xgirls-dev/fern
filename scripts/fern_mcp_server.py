#!/usr/bin/env python3
"""Expose Fern's local AI models, hardware inventory, and HF GGUF fit analyzer as a stdio MCP Server."""
from __future__ import annotations

import json
import sys
from pathlib import Path
from typing import Any

SCRIPTS = Path(__file__).resolve().parent
if str(SCRIPTS) not in sys.path:
    sys.path.insert(0, str(SCRIPTS))

SERVER_INFO = {"name": "fern-local-ai", "version": "1.0.0"}
PROTOCOL_VERSION = "2024-11-05"

TOOLS = [
    {
        "name": "fern_hardware_info",
        "description": "Inspect this machine's GPU (Intel/NVIDIA/Apple), Intel NPU, CPU cores, and available RAM.",
        "inputSchema": {
            "type": "object",
            "properties": {
                "includeOpenVino": {"type": "boolean", "description": "Probe OpenVINO GPU/NPU devices."},
            },
        },
    },
    {
        "name": "fern_list_models",
        "description": "List all local OpenVINO and GGUF text models registered in Fern.",
        "inputSchema": {"type": "object", "properties": {}},
    },
    {
        "name": "fern_search_hub",
        "description": "Search Hugging Face for downloadable GGUF models.",
        "inputSchema": {
            "type": "object",
            "properties": {
                "query": {"type": "string", "description": "Search query (e.g. Qwen3, Gemma 4, DeepSeek)."},
                "limit": {"type": "integer", "description": "Maximum results (1-20).", "default": 8},
            },
            "required": ["query"],
        },
    },
    {
        "name": "fern_inspect_repo",
        "description": "Inspect GGUF quantizations in a Hugging Face repo with live GPU/RAM fit badges for this machine.",
        "inputSchema": {
            "type": "object",
            "properties": {
                "repo": {"type": "string", "description": "Hugging Face repo ID (owner/model)."},
                "contextSize": {"type": "integer", "description": "Context window tokens for KV cache estimate.", "default": 8192},
            },
            "required": ["repo"],
        },
    },
]


def _execute_tool(name: str, arguments: dict[str, Any]) -> tuple[str, bool]:
    if name == "fern_hardware_info":
        import hardware_inventory

        info = hardware_inventory.probe_hardware(
            force_refresh=True,
            include_openvino=bool(arguments.get("includeOpenVino", False)),
        )
        return json.dumps(info, indent=2), False

    if name == "fern_list_models":
        from text_model_registry import TextModelRegistry

        root = Path(__file__).resolve().parents[1]
        reg_path = Path(os.environ.get("FERN_TEXT_MODEL_REGISTRY", root / "data" / "text-models.json")).resolve()
        models = TextModelRegistry(reg_path).snapshot()
        return json.dumps({"models": models}, indent=2), False

    if name == "fern_search_hub":
        import hf_model_hub

        query = str(arguments.get("query") or "").strip()
        limit = max(1, min(int(arguments.get("limit") or 8), 20))
        results = hf_model_hub.search_gguf_models(query, limit=limit)
        return json.dumps({"query": query, "models": results}, indent=2), False

    if name == "fern_inspect_repo":
        import hf_model_hub

        repo = str(arguments.get("repo") or "").strip()
        ctx = int(arguments.get("contextSize") or 8192)
        info = hf_model_hub.inspect_gguf_repo(repo, context_size=ctx)
        return json.dumps(info, indent=2), False

    return f"Unknown Fern MCP tool: {name}", True


def handle_jsonrpc_message(msg: dict[str, Any]) -> dict[str, Any] | None:
    """Handle one JSON-RPC 2.0 request and return a response dict (or None for notifications)."""
    method = msg.get("method")
    msg_id = msg.get("id")
    params = msg.get("params") if isinstance(msg.get("params"), dict) else {}

    if method == "notifications/initialized" or (msg_id is None and str(method or "").startswith("notifications/")):
        return None

    if method == "initialize":
        return {
            "jsonrpc": "2.0",
            "id": msg_id,
            "result": {
                "protocolVersion": PROTOCOL_VERSION,
                "capabilities": {"tools": {}},
                "serverInfo": SERVER_INFO,
            },
        }

    if method == "ping":
        return {"jsonrpc": "2.0", "id": msg_id, "result": {}}

    if method == "tools/list":
        return {"jsonrpc": "2.0", "id": msg_id, "result": {"tools": TOOLS}}

    if method == "tools/call":
        tool_name = str(params.get("name") or "")
        arguments = params.get("arguments") if isinstance(params.get("arguments"), dict) else {}
        try:
            text, is_error = _execute_tool(tool_name, arguments)
            return {
                "jsonrpc": "2.0",
                "id": msg_id,
                "result": {
                    "content": [{"type": "text", "text": text}],
                    "isError": is_error,
                },
            }
        except Exception as error:
            return {
                "jsonrpc": "2.0",
                "id": msg_id,
                "result": {
                    "content": [{"type": "text", "text": str(error)}],
                    "isError": True,
                },
            }

    return {
        "jsonrpc": "2.0",
        "id": msg_id,
        "error": {"code": -32601, "message": f"Method not found: {method}"},
    }


def serve_stdio() -> int:
    for raw in sys.stdin:
        line = raw.strip()
        if not line:
            continue
        try:
            msg = json.loads(line)
            if not isinstance(msg, dict):
                raise ValueError("JSON-RPC payload must be an object.")
        except ValueError:
            err_resp = {
                "jsonrpc": "2.0",
                "id": None,
                "error": {"code": -32700, "message": "Parse error"},
            }
            sys.stdout.write(json.dumps(err_resp, ensure_ascii=False) + "\n")
            sys.stdout.flush()
            continue
        response = handle_jsonrpc_message(msg)
        if response is not None:
            sys.stdout.write(json.dumps(response, ensure_ascii=False) + "\n")
            sys.stdout.flush()
    return 0


if __name__ == "__main__":
    raise SystemExit(serve_stdio())
