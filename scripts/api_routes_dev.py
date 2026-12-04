"""Modular Developer Platform, Model Deck, HF Hub, and MCP Hub router delegated from api_server.py."""
from __future__ import annotations

import urllib.parse
from typing import Any

import hardware_inventory
import hf_model_hub
import local_ai_server
import mcp_agent_loop
import mlx_runtime


def handle_dev_get(
    handler: Any,
    parsed: urllib.parse.ParseResult,
    *,
    model_deck: Any,
    text_worker: Any = None,
    local_server: Any,
    hub_download: Any,
    mcp_hub_inst: Any,
) -> bool:
    path = parsed.path
    resident_fn = getattr(model_deck, "primary_resident_model", None) or (
        text_worker.resident_model if text_worker is not None else (lambda: None)
    )
    ttl_fn = getattr(model_deck, "idle_ttl_seconds", None) or (
        text_worker.idle_ttl_seconds if text_worker is not None else (lambda: 0.0)
    )

    if path == "/api/hardware":
        query = urllib.parse.parse_qs(parsed.query)
        refresh = query.get("refresh", ["0"])[0] in ("1", "true", "yes")
        include_ov = query.get("openvino", ["0"])[0] in ("1", "true", "yes")
        hw = hardware_inventory.probe_hardware(force_refresh=refresh, include_openvino=include_ov)
        handler.send_json(200, {
            **hw,
            "mlx": mlx_runtime.mlx_capabilities(),
            "residentModel": resident_fn(),
            "idleTtlSeconds": ttl_fn(),
        }, no_store=True)
        return True

    if path == "/api/deck":
        query = urllib.parse.parse_qs(parsed.query)
        refresh = query.get("refresh", ["0"])[0] in ("1", "true", "yes")
        handler.send_json(200, model_deck.snapshot(force_hardware_refresh=refresh), no_store=True)
        return True

    if path == "/api/developer/server":
        handler.send_json(200, {
            **local_server.status(),
            "idleTtlSeconds": ttl_fn(),
        }, no_store=True)
        return True

    if path == "/api/hub/search":
        query = urllib.parse.parse_qs(parsed.query)
        q = query.get("q", [""])[0]
        fmt = query.get("format", ["gguf"])[0]
        try:
            limit = int(query.get("limit", ["12"])[0])
            results = hf_model_hub.search_gguf_models(q, limit=limit, fmt=fmt)
            handler.send_json(200, {"query": q, "format": fmt, "models": results}, no_store=True)
        except Exception as error:
            handler.send_json(502, {"error": f"Could not search Hugging Face: {error}"}, no_store=True)
        return True

    if path == "/api/hub/repo":
        query = urllib.parse.parse_qs(parsed.query)
        repo = query.get("repo", [""])[0]
        try:
            context = int(query.get("context", ["8192"])[0])
            info = hf_model_hub.inspect_gguf_repo(repo, context_size=context)
            handler.send_json(200, info, no_store=True)
        except ValueError as error:
            handler.send_json(400, {"error": str(error)}, no_store=True)
        except Exception as error:
            handler.send_json(502, {"error": f"Could not inspect repository: {error}"}, no_store=True)
        return True

    if path == "/api/hub/download":
        handler.send_json(200, {"download": hub_download.snapshot()}, no_store=True)
        return True

    if path == "/api/mcp/servers":
        handler.send_json(200, {"servers": mcp_hub_inst.list_servers()}, no_store=True)
        return True

    if path == "/api/mcp/tools":
        handler.send_json(200, {"tools": mcp_hub_inst.list_all_tools()}, no_store=True)
        return True

    return False


def handle_dev_post(
    handler: Any,
    path: str,
    *,
    model_deck: Any,
    text_worker: Any = None,
    local_server: Any,
    hub_download: Any,
    mcp_hub_inst: Any,
) -> bool:
    ttl_fn = getattr(model_deck, "idle_ttl_seconds", None) or (
        text_worker.idle_ttl_seconds if text_worker is not None else (lambda: 0.0)
    )
    if path == "/api/developer/server/start":
        try:
            payload = handler.read_json_body()
            host = str(payload.get("host") or "127.0.0.1").strip()
            port = int(payload.get("port") if payload.get("port") is not None else local_ai_server.DEFAULT_DEVELOPER_PORT)
            cors = bool(payload.get("cors", True))
            api_key = str(payload.get("apiKey") or "")
            status = local_server.start(host=host, port=port, cors=cors, api_key=api_key)
            handler.send_json(200, {**status, "idleTtlSeconds": ttl_fn()}, no_store=True)
        except Exception as error:
            handler.send_json(400, {"error": str(error)}, no_store=True)
        return True

    if path == "/api/developer/server/stop":
        status = local_server.stop()
        handler.send_json(200, {**status, "idleTtlSeconds": ttl_fn()}, no_store=True)
        return True

    if path == "/api/developer/server/clear-logs":
        local_server.clear_requests()
        handler.send_json(200, {**local_server.status(), "idleTtlSeconds": ttl_fn()}, no_store=True)
        return True

    if path == "/api/developer/ttl":
        try:
            payload = handler.read_json_body()
            ttl = model_deck.set_idle_ttl(float(payload.get("seconds") or 0))
            handler.send_json(200, {"idleTtlSeconds": ttl}, no_store=True)
        except Exception as error:
            handler.send_json(400, {"error": str(error)}, no_store=True)
        return True

    if path in ("/api/deck/load", "/api/deck/estimate"):
        try:
            payload = handler.read_json_body()
            slot_id = str(payload.get("slotId") or "slot-a").strip()
            model_id = str(payload.get("modelId") or "").strip()
            device = str(payload.get("device") or "AUTO").strip().upper()
            if path.endswith("/estimate"):
                estimate = model_deck.estimate_load(
                    model_id, device=device, context_size=payload.get("contextSize"), load_options=payload.get("loadOptions"),
                    slot_id=str(payload["slotId"]).strip() if payload.get("slotId") is not None else None,
                )
                handler.send_json(200, estimate, no_store=True)
                return True
            snap = model_deck.load_slot(
                slot_id, model_id, device=device, context_size=payload.get("contextSize"), load_options=payload.get("loadOptions"),
            )
            handler.send_json(202, snap, no_store=True)
        except RuntimeError as error:
            handler.send_json(409, {"error": str(error)}, no_store=True)
        except Exception as error:
            handler.send_json(400, {"error": str(error)}, no_store=True)
        return True

    if path == "/api/deck/eject" or path == "/api/deck/unload-all":
        try:
            payload = handler.read_json_body() if path == "/api/deck/eject" else {}
            slot_id = str(payload.get("slotId") or "all").strip()
            snap = model_deck.eject_slot(slot_id)
            handler.send_json(200, snap, no_store=True)
        except RuntimeError as error:
            handler.send_json(409, {"error": str(error)}, no_store=True)
        except Exception as error:
            handler.send_json(400, {"error": str(error)}, no_store=True)
        return True

    if path == "/api/deck/swap":
        try:
            snap = model_deck.swap_slots()
            handler.send_json(200, snap, no_store=True)
        except Exception as error:
            handler.send_json(409, {"error": str(error)}, no_store=True)
        return True

    if path == "/api/deck/speculative":
        try:
            payload = handler.read_json_body()
            enabled = bool(payload.get("enabled", False))
            draft_id = payload.get("draftModelId")
            draft_max = int(payload.get("draftMax") or 8)
            snap = model_deck.set_speculative(
                enabled=enabled,
                draft_model_id=str(draft_id) if draft_id else None,
                draft_max=draft_max,
            )
            handler.send_json(200, snap, no_store=True)
        except Exception as error:
            handler.send_json(400, {"error": str(error)}, no_store=True)
        return True

    if path == "/api/hub/download":
        try:
            payload = handler.read_json_body()
            repo = str(payload.get("repoId") or "")
            filename = str(payload.get("filename") or "")
            projector = payload.get("projectorFilename")
            state = hub_download.start(repo, filename, projector_filename=str(projector) if projector else None)
            handler.send_json(202, {"download": state}, no_store=True)
        except RuntimeError as error:
            handler.send_json(409, {"error": str(error)}, no_store=True)
        except Exception as error:
            handler.send_json(400, {"error": str(error)}, no_store=True)
        return True

    if path == "/api/hub/download/cancel":
        handler.send_json(200, {"download": hub_download.cancel()}, no_store=True)
        return True

    if path == "/api/mcp/servers":
        try:
            payload = handler.read_json_body()
            server = mcp_hub_inst.upsert_server(
                name=str(payload.get("name") or ""),
                command=str(payload.get("command") or ""),
                args=payload.get("args") if isinstance(payload.get("args"), list) else [],
                env=payload.get("env") if isinstance(payload.get("env"), dict) else None,
                enabled=bool(payload.get("enabled", True)),
            )
            mcp_agent_loop.invalidate_tool_cache(server["name"])
            handler.send_json(200, {"server": server, "servers": mcp_hub_inst.list_servers()}, no_store=True)
        except Exception as error:
            handler.send_json(400, {"error": str(error)}, no_store=True)
        return True

    if path == "/api/mcp/servers/toggle":
        try:
            payload = handler.read_json_body()
            enabled = payload.get("enabled", True)
            if not isinstance(enabled, bool):
                raise ValueError("Choose whether to enable or disable the MCP server.")
            server = mcp_hub_inst.set_enabled(
                str(payload.get("name") or ""), enabled,
                reviewed_import=payload.get("reviewedImport") is True,
            )
            mcp_agent_loop.invalidate_tool_cache(server["name"])
            handler.send_json(200, {"server": server, "servers": mcp_hub_inst.list_servers()}, no_store=True)
        except Exception as error:
            handler.send_json(400, {"error": str(error)}, no_store=True)
        return True

    if path == "/api/mcp/servers/remove":
        try:
            payload = handler.read_json_body()
            removed_name = str(payload.get("name") or "")
            mcp_hub_inst.remove_server(removed_name)
            mcp_agent_loop.invalidate_tool_cache(removed_name)
            handler.send_json(200, {"servers": mcp_hub_inst.list_servers()}, no_store=True)
        except Exception as error:
            handler.send_json(400, {"error": str(error)}, no_store=True)
        return True

    if path == "/api/mcp/servers/test":
        try:
            payload = handler.read_json_body()
            result = mcp_hub_inst.probe_server(str(payload.get("name") or ""))
            handler.send_json(200, result, no_store=True)
        except Exception as error:
            handler.send_json(400, {"error": str(error)}, no_store=True)
        return True

    if path == "/api/mcp/call":
        try:
            payload = handler.read_json_body()
            server_name = str(payload.get("server") or "")
            tool_name = str(payload.get("tool") or "")
            arguments = payload.get("arguments") if isinstance(payload.get("arguments"), dict) else {}
            result = mcp_hub_inst.call_tool(server_name, tool_name, arguments)
            handler.send_json(200, result, no_store=True)
        except Exception as error:
            handler.send_json(400, {"error": str(error)}, no_store=True)
        return True

    return False
