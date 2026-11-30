"""Modular extension route handlers delegated from api_server.py (Arena, Project Workspace, Web Grounding, STT, MCP Recipes, Memory Budget)."""
from __future__ import annotations

from typing import Any

import mcp_agent_loop
import memory_budget
import project_workspace
import stt_runtime
import web_grounding


def handle_ext_get(handler: Any, path: str, arena_manager: Any) -> bool:
    if path == "/api/mcp/recipes":
        handler.send_json(200, {"recipes": mcp_agent_loop.BUILTIN_MCP_RECIPES}, no_store=True)
        return True

    if path == "/api/system/memory-budget":
        handler.send_json(200, memory_budget.memory_budget_snapshot(), no_store=True)
        return True

    if path == "/api/stt/status":
        handler.send_json(200, stt_runtime.stt_status(), no_store=True)
        return True

    if path.startswith("/api/text/arena/"):
        run_id = path.rsplit("/", 1)[-1].strip()
        snap = arena_manager.snapshot(run_id)
        if snap is None:
            handler.send_json(404, {"error": "Arena run not found."}, no_store=True)
        else:
            handler.send_json(200, {"arena": snap}, no_store=True)
        return True

    return False


def handle_ext_post(handler: Any, path: str, arena_manager: Any) -> bool:
    if path == "/api/text/tool-approval":
        try:
            payload = handler.read_json_body()
            resolved = mcp_agent_loop.APPROVAL_BROKER.resolve(
                str(payload.get("jobId") or ""),
                str(payload.get("callId") or ""),
                str(payload.get("decision") or "deny"),
            )
            handler.send_json(200, {"ok": resolved}, no_store=True)
        except Exception as error:
            handler.send_json(400, {"error": str(error)}, no_store=True)
        return True

    if path == "/api/text/fetch-url":
        try:
            payload = handler.read_json_body()
            result = web_grounding.fetch_url_markdown(str(payload.get("url") or ""))
            handler.send_json(200, result, no_store=True)
        except Exception as error:
            handler.send_json(400, {"error": str(error)}, no_store=True)
        return True

    if path == "/api/text/web-search":
        try:
            payload = handler.read_json_body()
            result = web_grounding.search_web_local(
                str(payload.get("query") or ""),
                max_results=int(payload.get("maxResults") or 5),
            )
            handler.send_json(200, result, no_store=True)
        except Exception as error:
            handler.send_json(400, {"error": str(error)}, no_store=True)
        return True

    if path == "/api/stt/install":
        try:
            handler.send_json(202, stt_runtime.start_stt_install(), no_store=True)
        except Exception as error:
            handler.send_json(400, {"error": str(error)}, no_store=True)
        return True

    if path == "/api/stt/transcribe":
        try:
            payload = handler.read_json_body(too_large="Audio clip exceeds 25 MB limit.")
            result = stt_runtime.transcribe_audio_base64(
                str(payload.get("audioBase64") or ""),
                str(payload.get("mimeType") or "audio/webm"),
            )
            handler.send_json(200, result, no_store=True)
        except Exception as error:
            handler.send_json(400, {"error": str(error)}, no_store=True)
        return True

    if path == "/api/project/list-files":
        try:
            payload = handler.read_json_body()
            files = project_workspace.list_project_files(
                str(payload.get("workspacePath") or ""),
                query=str(payload.get("query") or ""),
                limit=int(payload.get("limit") or 30),
            )
            handler.send_json(200, {"files": files}, no_store=True)
        except Exception as error:
            handler.send_json(400, {"error": str(error)}, no_store=True)
        return True

    if path == "/api/project/read-file":
        try:
            payload = handler.read_json_body()
            result = project_workspace.read_project_file(
                str(payload.get("workspacePath") or ""),
                str(payload.get("path") or ""),
            )
            handler.send_json(200, result, no_store=True)
        except Exception as error:
            handler.send_json(400, {"error": str(error)}, no_store=True)
        return True

    if path == "/api/text/arena":
        try:
            payload = handler.read_json_body()
            left = payload.get("left")
            right = payload.get("right")
            if not isinstance(left, dict) or not isinstance(right, dict):
                raise ValueError("Provide both left and right lane requests.")
            snap = arena_manager.start(left, right)
            handler.send_json(202, {"arena": snap}, no_store=True)
        except Exception as error:
            handler.send_json(400, {"error": str(error)}, no_store=True)
        return True

    if path == "/api/text/arena/stop":
        try:
            payload = handler.read_json_body()
            snap = arena_manager.stop(str(payload.get("runId") or ""))
            handler.send_json(200, {"arena": snap}, no_store=True)
        except Exception as error:
            handler.send_json(400, {"error": str(error)}, no_store=True)
        return True

    return False
