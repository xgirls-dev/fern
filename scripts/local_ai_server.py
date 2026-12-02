"""OpenAI (/v1/*) and Anthropic (/v1/messages) compatible local developer API server for Fern."""
from __future__ import annotations

import hashlib
import hmac
import json
import math
import queue
import threading
import time
import urllib.parse
import uuid
from collections import deque
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from typing import Any, Callable

import local_embeddings

MAX_INSPECTOR_ENTRIES = 60
DEFAULT_DEVELOPER_PORT = 1234
MAX_EMBEDDING_INPUTS = 128
MAX_EMBEDDING_TOTAL_CHARS = 1_000_000


def _is_loopback_host_header(host_header: str | None) -> bool:
    if not host_header:
        return True
    raw = host_header.strip().lower()
    if raw.startswith("["):
        host = raw.split("]", 1)[0] + "]"
        return host == "[::1]"
    host = raw.split(":", 1)[0]
    return host in ("127.0.0.1", "localhost", "::1")


def _normalize_openai_tool_calls(tool_calls: Any) -> list[dict[str, Any]]:
    if not isinstance(tool_calls, list) or not tool_calls:
        return []
    normalized: list[dict[str, Any]] = []
    for tc in tool_calls:
        if not isinstance(tc, dict):
            continue
        fn = tc.get("function") if isinstance(tc.get("function"), dict) else {}
        raw_args = tc.get("arguments")
        if raw_args is None:
            raw_args = fn.get("arguments")
        if isinstance(raw_args, str):
            args_str = raw_args
        elif raw_args is None:
            args_str = "{}"
        else:
            args_str = json.dumps(raw_args, ensure_ascii=False)
        normalized.append({
            "id": str(tc.get("id") or f"call_{uuid.uuid4().hex[:12]}"),
            "type": "function",
            "function": {
                "name": str(tc.get("name") or fn.get("name") or ""),
                "arguments": args_str,
            },
        })
    return normalized


def _is_loopback_origin(origin: str | None) -> bool:
    """Only allow browser CORS origins from local loopback hosts or Electron app://."""
    if not origin:
        return False
    raw = origin.strip()
    if raw == "app://-":
        return True
    parsed = urllib.parse.urlparse(raw)
    if parsed.scheme not in ("http", "https"):
        return False
    host = (parsed.hostname or "").lower()
    return host in ("127.0.0.1", "localhost", "::1")


def _normalize_openai_messages(raw_messages: Any) -> tuple[str | None, list[dict[str, str]]]:
    if not isinstance(raw_messages, list) or not raw_messages:
        raise ValueError("Provide a non-empty 'messages' list.")
    system_parts: list[str] = []
    messages: list[dict[str, str]] = []
    for item in raw_messages:
        if not isinstance(item, dict):
            raise ValueError("Each message must be an object.")
        role = str(item.get("role") or "").strip().lower()
        content = item.get("content")
        if isinstance(content, list):
            text_parts = []
            for block in content:
                if isinstance(block, dict) and block.get("type") in ("text", "input_text"):
                    text_parts.append(str(block.get("text") or ""))
                elif isinstance(block, str):
                    text_parts.append(block)
            text = "\n".join(part for part in text_parts if part)
        else:
            text = "" if content is None else str(content)
        if role in ("system", "developer"):
            if text.strip():
                system_parts.append(text.strip())
        elif role in ("user", "assistant", "tool"):
            messages.append({"role": "user" if role == "tool" else role, "content": text})
    if not messages:
        raise ValueError("Provide at least one user or assistant message.")
    return ("\n\n".join(system_parts) if system_parts else None), messages


def _normalize_anthropic_messages(payload: dict[str, Any]) -> tuple[str | None, list[dict[str, str]]]:
    system_raw = payload.get("system")
    system_prompt: str | None = None
    if isinstance(system_raw, str) and system_raw.strip():
        system_prompt = system_raw.strip()
    elif isinstance(system_raw, list):
        parts = [
            str(block.get("text") or "")
            for block in system_raw
            if isinstance(block, dict) and block.get("type") == "text"
        ]
        if any(parts):
            system_prompt = "\n\n".join(p for p in parts if p)
    _, messages = _normalize_openai_messages(payload.get("messages"))
    return system_prompt, messages


def _hash_embedding(text: str, dimensions: int = 384) -> list[float]:
    return local_embeddings.project_dense_embedding(text, dimensions=dimensions)


class LocalAIServerManager:
    """Lifecycle and request inspector for Fern's OpenAI + Anthropic compatible local server."""

    def __init__(
        self,
        *,
        list_models: Callable[[], list[dict[str, Any]]],
        resident_model: Callable[[], dict[str, Any] | None],
        run_completion: Callable[[dict[str, Any], Callable[[str], None], Callable[[str], None], threading.Event], dict[str, Any]],
        cancel_completion: Callable[[threading.Event], None] | None = None,
        list_tools: Callable[[], list[dict[str, Any]]] | None = None,
        call_tool: Callable[[str, str, dict[str, Any]], dict[str, Any]] | None = None,
    ) -> None:
        self._list_models = list_models
        self._resident_model = resident_model
        self._run_completion = run_completion
        self._cancel_completion = cancel_completion
        self._list_tools = list_tools
        self._call_tool = call_tool
        self._lock = threading.RLock()
        self._server: ThreadingHTTPServer | None = None
        self._thread: threading.Thread | None = None
        self._config: dict[str, Any] = {
            "host": "127.0.0.1",
            "port": DEFAULT_DEVELOPER_PORT,
            "cors": True,
            "apiKey": "",
        }
        self._started_at: float | None = None
        self._requests: deque[dict[str, Any]] = deque(maxlen=MAX_INSPECTOR_ENTRIES)
        self._request_count = 0

    def status(self) -> dict[str, Any]:
        with self._lock:
            running = self._server is not None
            actual_port = int(self._server.server_address[1]) if running and self._server else int(self._config["port"])
            host = str(self._config["host"])
            return {
                "running": running,
                "host": host,
                "port": actual_port,
                "baseUrl": f"http://{host}:{actual_port}" if running else None,
                "openaiBaseUrl": f"http://{host}:{actual_port}/v1" if running else None,
                "anthropicBaseUrl": f"http://{host}:{actual_port}" if running else None,
                "cors": bool(self._config["cors"]),
                "requireAuth": bool(self._config.get("apiKey")),
                "startedAt": self._started_at,
                "requestCount": self._request_count,
                "recentRequests": list(self._requests),
            }

    def record_request(self, entry: dict[str, Any]) -> None:
        with self._lock:
            self._request_count += 1
            self._requests.appendleft(entry)

    def clear_requests(self) -> None:
        with self._lock:
            self._requests.clear()

    def start(
        self,
        *,
        host: str = "127.0.0.1",
        port: int = DEFAULT_DEVELOPER_PORT,
        cors: bool = True,
        api_key: str = "",
    ) -> dict[str, Any]:
        host_value = host.strip() if isinstance(host, str) else "127.0.0.1"
        if host_value not in ("127.0.0.1", "0.0.0.0", "localhost"):
            raise ValueError("Host must be 127.0.0.1, localhost, or 0.0.0.0.")
        if type(port) is not int or not (0 <= port <= 65535):
            raise ValueError("Port must be between 0 and 65535.")
        key_value = api_key.strip() if isinstance(api_key, str) else ""
        if host_value == "0.0.0.0" and not key_value:
            raise ValueError("Set an API key before exposing the local server on 0.0.0.0.")
        with self._lock:
            if self._server is not None:
                self.stop()
            manager = self

            class DevAPIHandler(BaseHTTPRequestHandler):
                server_version = "Fern-OpenAI/1.0"

                def log_message(self, format: str, *args: Any) -> None:
                    pass

                def _send_cors(self) -> None:
                    if not cors:
                        return
                    origin = self.headers.get("Origin")
                    if _is_loopback_origin(origin):
                        self.send_header("Access-Control-Allow-Origin", origin)  # type: ignore[arg-type]
                        self.send_header("Vary", "Origin")
                        self.send_header("Access-Control-Allow-Methods", "GET, POST, OPTIONS")
                        self.send_header(
                            "Access-Control-Allow-Headers",
                            "Authorization, Content-Type, x-api-key, anthropic-version",
                        )

                def _check_origin(self) -> bool:
                    if host_value in ("127.0.0.1", "localhost") and not _is_loopback_host_header(self.headers.get("Host")):
                        self._send_json(403, {"error": {"message": "Non-loopback Host header blocked.", "type": "permission_error"}})
                        return False
                    origin = self.headers.get("Origin")
                    if origin and not _is_loopback_origin(origin):
                        self._send_json(403, {"error": {"message": "Cross-origin requests from non-loopback origins are blocked.", "type": "permission_error"}})
                        return False
                    return True

                def _check_auth(self) -> bool:
                    if not key_value:
                        return True
                    auth = self.headers.get("Authorization") or ""
                    x_api_key = self.headers.get("x-api-key") or ""
                    ok = hmac.compare_digest(auth, f"Bearer {key_value}") or hmac.compare_digest(x_api_key, key_value)
                    if not ok:
                        self._send_json(401, {"error": {"message": "Invalid API key.", "type": "authentication_error"}})
                    return ok

                def _send_json(self, code: int, payload: dict[str, Any]) -> None:
                    if code >= 400 and not getattr(self, "_body_consumed", False):
                        try:
                            unread = int((self.headers.get("Content-Length") or "0").strip())
                        except ValueError:
                            unread = 0
                        if 0 < unread <= 65536:
                            try:
                                self.rfile.read(unread)
                                self._body_consumed = True
                            except OSError:
                                pass
                    raw = json.dumps(payload, ensure_ascii=False).encode("utf-8")
                    self.send_response(code)
                    self.send_header("Content-Type", "application/json; charset=utf-8")
                    self.send_header("Content-Length", str(len(raw)))
                    self._send_cors()
                    self.end_headers()
                    self.wfile.write(raw)

                def _read_json(self) -> dict[str, Any]:
                    self._body_consumed = True
                    raw_len = (self.headers.get("Content-Length") or "0").strip()
                    try:
                        length = int(raw_len)
                    except ValueError as err:
                        raise ValueError("Invalid Content-Length header.") from err
                    if length <= 0:
                        return {}
                    if length > 32 * 1024 * 1024:
                        raise ValueError("Request body exceeds 32 MB limit.")
                    prev_timeout = self.connection.gettimeout()
                    try:
                        self.connection.settimeout(30.0)
                        raw = self.rfile.read(length)
                    finally:
                        try:
                            self.connection.settimeout(prev_timeout)
                        except OSError:
                            pass
                    if len(raw) < length:
                        raise ValueError("Truncated JSON request body.")
                    parsed = json.loads(raw.decode("utf-8"))
                    if not isinstance(parsed, dict):
                        raise ValueError("JSON body must be an object.")
                    return parsed

                def _resolve_model(self, requested: str | None) -> dict[str, Any]:
                    models = [m for m in manager._list_models() if m.get("installed", True)]
                    if not models:
                        raise ValueError("No local text models are installed in Fern. Install a model in Models -> Text first.")
                    if requested:
                        target = requested.strip().lower()
                        for model in models:
                            if str(model.get("id", "")).lower() == target or str(model.get("name", "")).lower() == target:
                                return model
                    resident = manager._resident_model()
                    if resident:
                        for model in models:
                            if model.get("id") == resident.get("modelId"):
                                return model
                    return models[0]

                def do_OPTIONS(self) -> None:
                    origin = self.headers.get("Origin")
                    if origin and not _is_loopback_origin(origin):
                        self.send_response(403)
                        self.end_headers()
                        return
                    self.send_response(204)
                    self._send_cors()
                    self.end_headers()

                def do_GET(self) -> None:
                    if not self._check_origin():
                        return
                    parsed = urllib.parse.urlparse(self.path)
                    if parsed.path in ("/health", "/api/health"):
                        self._send_json(200, {"ok": True, "service": "fern-local-ai"})
                        return
                    if not self._check_auth():
                        return
                    if parsed.path in ("/v1/models", "/api/v0/models"):
                        started = time.perf_counter()
                        resident = manager._resident_model()
                        resident_id = resident.get("modelId") if resident else None
                        created = int(time.time())
                        data = []
                        for model in manager._list_models():
                            if not model.get("installed", True):
                                continue
                            data.append({
                                "id": model["id"],
                                "object": "model",
                                "created": created,
                                "owned_by": "fern",
                                "name": model.get("name", model["id"]),
                                "format": model.get("format", "gguf"),
                                "loaded": model["id"] == resident_id,
                                "context_length": model.get("maxContextSize") or 8192,
                            })
                        self._send_json(200, {"object": "list", "data": data})
                        manager.record_request({
                            "id": uuid.uuid4().hex[:10],
                            "timestamp": time.time(),
                            "method": "GET",
                            "path": parsed.path,
                            "model": None,
                            "status": 200,
                            "latencyMs": round((time.perf_counter() - started) * 1000, 1),
                            "stream": False,
                        })
                        return
                    if parsed.path == "/v1/tools":
                        started = time.perf_counter()
                        tools = manager._list_tools() if manager._list_tools else []
                        self._send_json(200, {"object": "list", "data": tools})
                        manager.record_request({
                            "id": uuid.uuid4().hex[:10], "timestamp": time.time(), "method": "GET",
                            "path": "/v1/tools", "model": None, "status": 200,
                            "latencyMs": round((time.perf_counter() - started) * 1000, 1), "stream": False,
                        })
                        return
                    self._send_json(404, {"error": {"message": f"Unknown endpoint: {parsed.path}", "type": "invalid_request_error"}})

                def do_POST(self) -> None:
                    if not self._check_origin():
                        return
                    parsed = urllib.parse.urlparse(self.path)
                    if not self._check_auth():
                        return
                    if parsed.path == "/v1/chat/completions":
                        self._handle_openai_chat()
                        return
                    if parsed.path == "/v1/completions":
                        self._handle_openai_completions()
                        return
                    if parsed.path == "/v1/responses":
                        self._handle_openai_responses()
                        return
                    if parsed.path == "/v1/messages":
                        self._handle_anthropic_messages()
                        return
                    if parsed.path == "/v1/embeddings":
                        self._handle_embeddings()
                        return
                    if parsed.path == "/v1/tools/call":
                        self._handle_tool_call()
                        return
                    self._send_json(404, {"error": {"message": f"Unknown endpoint: {parsed.path}", "type": "invalid_request_error"}})

                def _handle_tool_call(self) -> None:
                    started = time.perf_counter()
                    if manager._call_tool is None:
                        self._send_json(501, {"error": {"message": "MCP tool execution is not configured.", "type": "server_error"}})
                        return
                    # Never allow browser-originated requests or unauthenticated callers to execute local MCP tools.
                    sec_fetch = (self.headers.get("Sec-Fetch-Site") or "").strip().lower()
                    if self.headers.get("Origin") or (sec_fetch and sec_fetch != "none"):
                        self._send_json(403, {"error": {"message": "Browser-originated MCP tool execution is blocked.", "type": "permission_error"}})
                        return
                    if not key_value:
                        self._send_json(403, {"error": {"message": "Set an API key in Developer settings before invoking /v1/tools/call.", "type": "permission_error"}})
                        return
                    try:
                        body = self._read_json()
                        server_name = str(body.get("server") or "").strip()
                        tool_name = str(body.get("tool") or "").strip()
                        args = body.get("arguments") if isinstance(body.get("arguments"), dict) else {}
                        result = manager._call_tool(server_name, tool_name, args)
                        self._send_json(200, result)
                        manager.record_request({
                            "id": uuid.uuid4().hex[:10], "timestamp": time.time(), "method": "POST",
                            "path": "/v1/tools/call", "model": f"{server_name}.{tool_name}", "status": 200,
                            "latencyMs": round((time.perf_counter() - started) * 1000, 1), "stream": False,
                        })
                    except Exception as error:
                        self._send_json(400, {"error": {"message": str(error), "type": "invalid_request_error"}})

                def _handle_openai_responses(self) -> None:
                    """OpenAI Responses API (/v1/responses) compatible with Codex CLI and OpenAI Agents SDK."""
                    started = time.perf_counter()
                    resp_id = f"resp_{uuid.uuid4().hex[:20]}"
                    msg_id = f"msg_{uuid.uuid4().hex[:20]}"
                    model_id: str | None = None
                    stream = False
                    try:
                        body = self._read_json()
                        stream = bool(body.get("stream", False))
                        model = self._resolve_model(body.get("model"))
                        model_id = str(model["id"])
                        instructions = str(body.get("instructions") or "").strip() or None
                        raw_input = body.get("input")
                        if isinstance(raw_input, str) and raw_input.strip():
                            messages = [{"role": "user", "content": raw_input}]
                            system_prompt = instructions
                        elif isinstance(raw_input, list) and raw_input:
                            sys_in, messages = _normalize_openai_messages(raw_input)
                            system_prompt = "\n\n".join(p for p in (instructions, sys_in) if p) or None
                        else:
                            raise ValueError("Field 'input' must be a non-empty string or list of message objects.")
                        max_tokens = body.get("max_output_tokens") or 1024
                        request_spec = {
                            "model": model,
                            "systemPrompt": system_prompt,
                            "messages": messages,
                            "maxNewTokens": max(1, min(int(max_tokens), 32768)),
                            "temperature": float(body["temperature"]) if body.get("temperature") is not None else 0.7,
                            "topP": float(body["top_p"]) if body.get("top_p") is not None else 0.9,
                            "seed": int(body["seed"]) if body.get("seed") is not None else None,
                            "stopSequences": [],
                            "responseFormat": (body.get("text") or {}).get("format") if isinstance(body.get("text"), dict) else None,
                        }
                    except Exception as error:
                        self._send_json(400, {"error": {"message": str(error), "type": "invalid_request_error"}})
                        return

                    cancel = threading.Event()
                    created_at = int(time.time())
                    if not stream:
                        chunks: list[str] = []
                        try:
                            result = manager._run_completion(request_spec, chunks.append, lambda _r: None, cancel)
                            output_text = "".join(chunks) or str(result.get("text") or "")
                            in_toks = int(result.get("inputTokens") or 0)
                            out_toks = int(result.get("outputTokens") or 0)
                            tps = float(result.get("tokensPerSecond") or 0.0)
                            self._send_json(200, {
                                "id": resp_id,
                                "object": "response",
                                "created_at": created_at,
                                "status": "completed",
                                "model": model_id,
                                "output": [{
                                    "id": msg_id,
                                    "type": "message",
                                    "status": "completed",
                                    "role": "assistant",
                                    "content": [{"type": "output_text", "text": output_text, "annotations": []}],
                                }],
                                "output_text": output_text,
                                "usage": {
                                    "input_tokens": in_toks,
                                    "output_tokens": out_toks,
                                    "total_tokens": in_toks + out_toks,
                                },
                                "timings": {"tokens_per_second": round(tps, 2)},
                            })
                            manager.record_request({
                                "id": resp_id, "timestamp": time.time(), "method": "POST", "path": "/v1/responses",
                                "model": model_id, "status": 200, "latencyMs": round((time.perf_counter() - started) * 1000, 1),
                                "promptTokens": in_toks, "completionTokens": out_toks,
                                "tokensPerSecond": round(tps, 1), "stream": False,
                            })
                        except Exception as error:
                            self._send_json(500, {"error": {"message": str(error), "type": "server_error"}})
                        return

                    # Streaming SSE path for OpenAI Responses API
                    self.send_response(200)
                    self.send_header("Content-Type", "text/event-stream; charset=utf-8")
                    self.send_header("Cache-Control", "no-cache")
                    self._send_cors()
                    self.end_headers()

                    def send_event(name: str, data: dict[str, Any]) -> None:
                        self.wfile.write(f"event: {name}\ndata: {json.dumps(data)}\n\n".encode("utf-8"))
                        self.wfile.flush()

                    events: queue.Queue[tuple[str, Any]] = queue.Queue()

                    def worker() -> None:
                        try:
                            res = manager._run_completion(
                                request_spec,
                                lambda text: events.put(("token", text)),
                                lambda _r: None,
                                cancel,
                            )
                            events.put(("done", res))
                        except Exception as exc:
                            events.put(("error", str(exc)))

                    t = threading.Thread(target=worker, daemon=True)
                    t.start()
                    status_code = 200
                    err_msg = None
                    result_meta: dict[str, Any] = {}
                    accumulated: list[str] = []
                    try:
                        self.connection.settimeout(10)
                        send_event("response.created", {
                            "type": "response.created",
                            "response": {"id": resp_id, "object": "response", "created_at": created_at, "status": "in_progress", "model": model_id, "output": []},
                        })
                        send_event("response.output_item.added", {
                            "type": "response.output_item.added",
                            "output_index": 0,
                            "item": {"id": msg_id, "type": "message", "status": "in_progress", "role": "assistant", "content": []},
                        })
                        while True:
                            try:
                                kind, item = events.get(timeout=15.0)
                            except queue.Empty:
                                self.wfile.write(b": ping\n\n")
                                self.wfile.flush()
                                continue
                            if kind == "token":
                                accumulated.append(item)
                                send_event("response.output_text.delta", {
                                    "type": "response.output_text.delta",
                                    "item_id": msg_id, "output_index": 0, "content_index": 0, "delta": item,
                                })
                            elif kind == "done":
                                result_meta = item or {}
                                full_text = "".join(accumulated) or str(result_meta.get("text") or "")
                                in_toks = int(result_meta.get("inputTokens") or 0)
                                out_toks = int(result_meta.get("outputTokens") or 0)
                                send_event("response.output_text.done", {
                                    "type": "response.output_text.done",
                                    "item_id": msg_id, "output_index": 0, "content_index": 0, "text": full_text,
                                })
                                send_event("response.completed", {
                                    "type": "response.completed",
                                    "response": {
                                        "id": resp_id, "object": "response", "created_at": created_at, "status": "completed", "model": model_id,
                                        "output": [{
                                            "id": msg_id, "type": "message", "status": "completed", "role": "assistant",
                                            "content": [{"type": "output_text", "text": full_text, "annotations": []}],
                                        }],
                                        "output_text": full_text,
                                        "usage": {"input_tokens": in_toks, "output_tokens": out_toks, "total_tokens": in_toks + out_toks},
                                    },
                                })
                                break
                            elif kind == "error":
                                status_code = 500
                                err_msg = str(item)
                                send_event("response.failed", {
                                    "type": "response.failed",
                                    "response": {"id": resp_id, "object": "response", "status": "failed", "error": {"message": err_msg}},
                                })
                                break
                    except (BrokenPipeError, ConnectionResetError, TimeoutError, OSError):
                        cancel.set()
                        if manager._cancel_completion is not None:
                            try:
                                manager._cancel_completion(cancel)
                            except Exception:
                                pass
                    finally:
                        t.join(timeout=2)
                        manager.record_request({
                            "id": resp_id, "timestamp": time.time(), "method": "POST", "path": "/v1/responses",
                            "model": model_id, "status": status_code, "latencyMs": round((time.perf_counter() - started) * 1000, 1),
                            "promptTokens": int(result_meta.get("inputTokens") or 0),
                            "completionTokens": int(result_meta.get("outputTokens") or 0),
                            "tokensPerSecond": round(float(result_meta.get("tokensPerSecond") or 0.0), 1),
                            "stream": True,
                            **({"error": err_msg} if err_msg else {}),
                        })

                def _handle_embeddings(self) -> None:
                    started = time.perf_counter()
                    try:
                        body = self._read_json()
                        raw_input = body.get("input")
                        if isinstance(raw_input, str):
                            texts = [raw_input]
                        elif isinstance(raw_input, list) and all(isinstance(x, str) for x in raw_input):
                            texts = raw_input
                        else:
                            raise ValueError("Field 'input' must be a string or list of strings.")
                        if len(texts) > MAX_EMBEDDING_INPUTS:
                            raise ValueError(f"At most {MAX_EMBEDDING_INPUTS} inputs are allowed per embeddings request.")
                        if sum(len(t) for t in texts) > MAX_EMBEDDING_TOTAL_CHARS:
                            raise ValueError("Total embedding input length exceeds 1,000,000 characters.")
                        model_name = str(body.get("model") or "fern-local-embed")
                        dims = int(body.get("dimensions") or 384)
                        dims = max(64, min(dims, 2048))
                        data = [
                            {"object": "embedding", "index": idx, "embedding": _hash_embedding(text, dims)}
                            for idx, text in enumerate(texts)
                        ]
                        tokens = sum(max(1, len(text.split())) for text in texts)
                        self._send_json(200, {
                            "object": "list",
                            "data": data,
                            "model": model_name,
                            "usage": {"prompt_tokens": tokens, "total_tokens": tokens},
                        })
                        manager.record_request({
                            "id": uuid.uuid4().hex[:10],
                            "timestamp": time.time(),
                            "method": "POST",
                            "path": "/v1/embeddings",
                            "model": model_name,
                            "status": 200,
                            "latencyMs": round((time.perf_counter() - started) * 1000, 1),
                            "promptTokens": tokens,
                            "stream": False,
                        })
                    except Exception as error:
                        self._send_json(400, {"error": {"message": str(error), "type": "invalid_request_error"}})

                def _handle_openai_completions(self) -> None:
                    """OpenAI legacy /v1/completions endpoint for IDE FIM & coding plugins."""
                    started = time.perf_counter()
                    req_id = f"cmpl-{uuid.uuid4().hex[:16]}"
                    model_id: str | None = None
                    stream = False
                    try:
                        body = self._read_json()
                        stream = bool(body.get("stream", False))
                        prompt_raw = body.get("prompt")
                        prompt = prompt_raw[0] if isinstance(prompt_raw, list) and prompt_raw else str(prompt_raw or "")
                        if not prompt.strip():
                            raise ValueError("Provide a non-empty 'prompt' string.")
                        model = self._resolve_model(body.get("model"))
                        model_id = str(model["id"])
                        max_tokens = body.get("max_tokens") or 512
                        stop = body.get("stop")
                        stop_sequences = [stop] if isinstance(stop, str) else (stop if isinstance(stop, list) else [])
                        request_spec = {
                            "model": model,
                            "systemPrompt": None,
                            "messages": [{"role": "user", "content": prompt}],
                            "maxNewTokens": max(1, min(int(max_tokens), 32768)),
                            "temperature": float(body["temperature"]) if body.get("temperature") is not None else 0.2,
                            "topP": float(body["top_p"]) if body.get("top_p") is not None else 0.95,
                            "seed": int(body["seed"]) if body.get("seed") is not None else None,
                            "stopSequences": [str(s) for s in stop_sequences[:8]],
                            "responseFormat": body.get("response_format"),
                        }
                    except Exception as error:
                        self._send_json(400, {"error": {"message": str(error), "type": "invalid_request_error"}})
                        return
                    cancel = threading.Event()
                    created = int(time.time())
                    if not stream:
                        chunks: list[str] = []
                        try:
                            result = manager._run_completion(request_spec, chunks.append, lambda _r: None, cancel)
                            text = "".join(chunks) or str(result.get("text") or "")
                            prompt_toks = int(result.get("inputTokens") or 0)
                            comp_toks = int(result.get("outputTokens") or 0)
                            tps = float(result.get("tokensPerSecond") or 0.0)
                            self._send_json(200, {
                                "id": req_id,
                                "object": "text_completion",
                                "created": created,
                                "model": model_id,
                                "choices": [{"text": text, "index": 0, "finish_reason": result.get("finishReason") or "stop"}],
                                "usage": {"prompt_tokens": prompt_toks, "completion_tokens": comp_toks, "total_tokens": prompt_toks + comp_toks},
                                "timings": {"tokens_per_second": round(tps, 2)},
                            })
                            manager.record_request({
                                "id": req_id, "timestamp": time.time(), "method": "POST", "path": "/v1/completions",
                                "model": model_id, "status": 200, "latencyMs": round((time.perf_counter() - started) * 1000, 1),
                                "promptTokens": prompt_toks, "completionTokens": comp_toks,
                                "tokensPerSecond": round(tps, 1), "stream": False,
                            })
                        except Exception as error:
                            self._send_json(500, {"error": {"message": str(error), "type": "server_error"}})
                        return

                    # Streaming SSE path for /v1/completions
                    self.send_response(200)
                    self.send_header("Content-Type", "text/event-stream; charset=utf-8")
                    self.send_header("Cache-Control", "no-cache")
                    self._send_cors()
                    self.end_headers()

                    events: queue.Queue[tuple[str, Any]] = queue.Queue()

                    def worker() -> None:
                        try:
                            res = manager._run_completion(
                                request_spec,
                                lambda text: events.put(("token", text)),
                                lambda _r: None,
                                cancel,
                            )
                            events.put(("done", res))
                        except Exception as exc:
                            events.put(("error", str(exc)))

                    t = threading.Thread(target=worker, daemon=True)
                    t.start()
                    status_code = 200
                    err_msg = None
                    result_meta: dict[str, Any] = {}
                    try:
                        self.connection.settimeout(10)
                        while True:
                            try:
                                kind, item = events.get(timeout=15.0)
                            except queue.Empty:
                                self.wfile.write(b": ping\n\n")
                                self.wfile.flush()
                                continue
                            if kind == "token":
                                chunk = {
                                    "id": req_id, "object": "text_completion", "created": created, "model": model_id,
                                    "choices": [{"text": item, "index": 0, "finish_reason": None}],
                                }
                                self.wfile.write(f"data: {json.dumps(chunk)}\n\n".encode("utf-8"))
                                self.wfile.flush()
                            elif kind == "done":
                                result_meta = item or {}
                                final_chunk = {
                                    "id": req_id, "object": "text_completion", "created": created, "model": model_id,
                                    "choices": [{"text": "", "index": 0, "finish_reason": result_meta.get("finishReason") or "stop"}],
                                }
                                self.wfile.write(f"data: {json.dumps(final_chunk)}\n\n".encode("utf-8"))
                                self.wfile.write(b"data: [DONE]\n\n")
                                self.wfile.flush()
                                break
                            elif kind == "error":
                                status_code = 500
                                err_msg = str(item)
                                self.wfile.write(f"data: {json.dumps({'error': {'message': err_msg}})}\n\n".encode("utf-8"))
                                self.wfile.write(b"data: [DONE]\n\n")
                                self.wfile.flush()
                                break
                    except (BrokenPipeError, ConnectionResetError, TimeoutError, OSError):
                        cancel.set()
                        if manager._cancel_completion is not None:
                            try:
                                manager._cancel_completion(cancel)
                            except Exception:
                                pass
                    finally:
                        t.join(timeout=2)
                        manager.record_request({
                            "id": req_id, "timestamp": time.time(), "method": "POST", "path": "/v1/completions",
                            "model": model_id, "status": status_code, "latencyMs": round((time.perf_counter() - started) * 1000, 1),
                            "promptTokens": int(result_meta.get("inputTokens") or 0),
                            "completionTokens": int(result_meta.get("outputTokens") or 0),
                            "tokensPerSecond": round(float(result_meta.get("tokensPerSecond") or 0.0), 1),
                            "stream": True,
                            **({"error": err_msg} if err_msg else {}),
                        })

                def _handle_openai_chat(self) -> None:
                    started = time.perf_counter()
                    req_id = f"chatcmpl-{uuid.uuid4().hex[:16]}"
                    model_id: str | None = None
                    stream = False
                    try:
                        body = self._read_json()
                        stream = bool(body.get("stream", False))
                        model = self._resolve_model(body.get("model"))
                        model_id = str(model["id"])
                        system_prompt, messages = _normalize_openai_messages(body.get("messages"))
                        max_tokens = body.get("max_completion_tokens") or body.get("max_tokens") or 1024
                        stop = body.get("stop")
                        stop_sequences = [stop] if isinstance(stop, str) else (stop if isinstance(stop, list) else [])
                        request_spec = {
                            "model": model,
                            "systemPrompt": system_prompt,
                            "messages": messages,
                            "maxNewTokens": max(1, min(int(max_tokens), 32768)),
                            "temperature": float(body["temperature"]) if body.get("temperature") is not None else 0.7,
                            "topP": float(body["top_p"]) if body.get("top_p") is not None else 0.9,
                            "seed": int(body["seed"]) if body.get("seed") is not None else None,
                            "stopSequences": [str(s) for s in stop_sequences[:8]],
                            "responseFormat": body.get("response_format"),
                            "tools": body.get("tools") if isinstance(body.get("tools"), list) else None,
                            "toolChoice": body.get("tool_choice"),
                        }
                    except Exception as error:
                        self._send_json(400, {"error": {"message": str(error), "type": "invalid_request_error"}})
                        manager.record_request({
                            "id": req_id, "timestamp": time.time(), "method": "POST", "path": "/v1/chat/completions",
                            "model": model_id, "status": 400, "latencyMs": round((time.perf_counter() - started) * 1000, 1),
                            "stream": stream, "error": str(error),
                        })
                        return

                    cancel = threading.Event()
                    created = int(time.time())
                    if not stream:
                        chunks: list[str] = []
                        reasoning_chunks: list[str] = []
                        try:
                            result = manager._run_completion(request_spec, chunks.append, reasoning_chunks.append, cancel)
                            content = "".join(chunks) or str(result.get("text") or "")
                            reasoning = "".join(reasoning_chunks) or str(result.get("reasoning") or "")
                            prompt_toks = int(result.get("inputTokens") or 0)
                            comp_toks = int(result.get("outputTokens") or 0)
                            tps = float(result.get("tokensPerSecond") or 0.0)
                            msg: dict[str, Any] = {"role": "assistant", "content": content}
                            if reasoning:
                                msg["reasoning_content"] = reasoning
                            tool_calls = _normalize_openai_tool_calls(result.get("toolCalls"))
                            if tool_calls:
                                msg["tool_calls"] = tool_calls
                            finish_reason = "tool_calls" if msg.get("tool_calls") else (result.get("finishReason") or "stop")
                            self._send_json(200, {
                                "id": req_id,
                                "object": "chat.completion",
                                "created": created,
                                "model": model_id,
                                "choices": [{
                                    "index": 0,
                                    "message": msg,
                                    "finish_reason": finish_reason,
                                }],
                                "usage": {
                                    "prompt_tokens": prompt_toks,
                                    "completion_tokens": comp_toks,
                                    "total_tokens": prompt_toks + comp_toks,
                                },
                                "timings": {"tokens_per_second": round(tps, 2)},
                            })
                            manager.record_request({
                                "id": req_id, "timestamp": time.time(), "method": "POST", "path": "/v1/chat/completions",
                                "model": model_id, "status": 200, "latencyMs": round((time.perf_counter() - started) * 1000, 1),
                                "promptTokens": prompt_toks, "completionTokens": comp_toks,
                                "tokensPerSecond": round(tps, 1), "stream": False,
                            })
                        except Exception as error:
                            self._send_json(500, {"error": {"message": str(error), "type": "server_error"}})
                            manager.record_request({
                                "id": req_id, "timestamp": time.time(), "method": "POST", "path": "/v1/chat/completions",
                                "model": model_id, "status": 500, "latencyMs": round((time.perf_counter() - started) * 1000, 1),
                                "stream": False, "error": str(error),
                            })
                        return

                    # Streaming SSE path
                    self.send_response(200)
                    self.send_header("Content-Type", "text/event-stream; charset=utf-8")
                    self.send_header("Cache-Control", "no-cache")
                    self._send_cors()
                    self.end_headers()

                    events: queue.Queue[tuple[str, Any]] = queue.Queue()

                    def worker() -> None:
                        try:
                            res = manager._run_completion(
                                request_spec,
                                lambda text: events.put(("token", text)),
                                lambda text: events.put(("reasoning", text)),
                                cancel,
                            )
                            events.put(("done", res))
                        except Exception as exc:
                            events.put(("error", str(exc)))

                    t = threading.Thread(target=worker, daemon=True)
                    t.start()
                    status_code = 200
                    err_msg = None
                    result_meta: dict[str, Any] = {}
                    try:
                        self.connection.settimeout(10)
                        first_chunk = {
                            "id": req_id, "object": "chat.completion.chunk", "created": created, "model": model_id,
                            "choices": [{"index": 0, "delta": {"role": "assistant"}, "finish_reason": None}],
                        }
                        self.wfile.write(f"data: {json.dumps(first_chunk)}\n\n".encode("utf-8"))
                        self.wfile.flush()
                        while True:
                            try:
                                kind, payload_item = events.get(timeout=15.0)
                            except queue.Empty:
                                self.wfile.write(b": ping\n\n")
                                self.wfile.flush()
                                continue
                            if kind == "token":
                                chunk = {
                                    "id": req_id, "object": "chat.completion.chunk", "created": created, "model": model_id,
                                    "choices": [{"index": 0, "delta": {"content": payload_item}, "finish_reason": None}],
                                }
                                self.wfile.write(f"data: {json.dumps(chunk)}\n\n".encode("utf-8"))
                                self.wfile.flush()
                            elif kind == "reasoning":
                                chunk = {
                                    "id": req_id, "object": "chat.completion.chunk", "created": created, "model": model_id,
                                    "choices": [{"index": 0, "delta": {"reasoning_content": payload_item}, "finish_reason": None}],
                                }
                                self.wfile.write(f"data: {json.dumps(chunk)}\n\n".encode("utf-8"))
                                self.wfile.flush()
                            elif kind == "done":
                                result_meta = payload_item or {}
                                tool_calls = _normalize_openai_tool_calls(result_meta.get("toolCalls"))
                                if tool_calls:
                                    tc_chunk = {
                                        "id": req_id, "object": "chat.completion.chunk", "created": created, "model": model_id,
                                        "choices": [{
                                            "index": 0,
                                            "delta": {
                                                "tool_calls": [
                                                    {"index": idx, **tc}
                                                    for idx, tc in enumerate(tool_calls)
                                                ],
                                            },
                                            "finish_reason": None,
                                        }],
                                    }
                                    self.wfile.write(f"data: {json.dumps(tc_chunk)}\n\n".encode("utf-8"))
                                finish_reason = "tool_calls" if tool_calls else (result_meta.get("finishReason") or "stop")
                                final_chunk = {
                                    "id": req_id, "object": "chat.completion.chunk", "created": created, "model": model_id,
                                    "choices": [{"index": 0, "delta": {}, "finish_reason": finish_reason}],
                                }
                                self.wfile.write(f"data: {json.dumps(final_chunk)}\n\n".encode("utf-8"))
                                prompt_toks = int(result_meta.get("inputTokens") or 0)
                                comp_toks = int(result_meta.get("outputTokens") or 0)
                                stream_opts = body.get("stream_options") if isinstance(body.get("stream_options"), dict) else {}
                                if stream_opts.get("include_usage") or prompt_toks > 0 or comp_toks > 0:
                                    usage_chunk = {
                                        "id": req_id, "object": "chat.completion.chunk", "created": created, "model": model_id,
                                        "choices": [],
                                        "usage": {
                                            "prompt_tokens": prompt_toks,
                                            "completion_tokens": comp_toks,
                                            "total_tokens": prompt_toks + comp_toks,
                                        },
                                    }
                                    self.wfile.write(f"data: {json.dumps(usage_chunk)}\n\n".encode("utf-8"))
                                self.wfile.write(b"data: [DONE]\n\n")
                                self.wfile.flush()
                                break
                            elif kind == "error":
                                status_code = 500
                                err_msg = str(payload_item)
                                self.wfile.write(f"data: {json.dumps({'error': {'message': err_msg}})}\n\n".encode("utf-8"))
                                self.wfile.write(b"data: [DONE]\n\n")
                                self.wfile.flush()
                                break
                    except (BrokenPipeError, ConnectionResetError, TimeoutError, OSError):
                        cancel.set()
                        if manager._cancel_completion is not None:
                            try:
                                manager._cancel_completion(cancel)
                            except Exception:
                                pass
                    finally:
                        t.join(timeout=2)
                        manager.record_request({
                            "id": req_id, "timestamp": time.time(), "method": "POST", "path": "/v1/chat/completions",
                            "model": model_id, "status": status_code, "latencyMs": round((time.perf_counter() - started) * 1000, 1),
                            "promptTokens": int(result_meta.get("inputTokens") or 0),
                            "completionTokens": int(result_meta.get("outputTokens") or 0),
                            "tokensPerSecond": round(float(result_meta.get("tokensPerSecond") or 0.0), 1),
                            "stream": True,
                            **({"error": err_msg} if err_msg else {}),
                        })

                def _handle_anthropic_messages(self) -> None:
                    started = time.perf_counter()
                    msg_id = f"msg_{uuid.uuid4().hex[:16]}"
                    model_id: str | None = None
                    stream = False
                    try:
                        body = self._read_json()
                        stream = bool(body.get("stream", False))
                        model = self._resolve_model(body.get("model"))
                        model_id = str(model["id"])
                        system_prompt, messages = _normalize_anthropic_messages(body)
                        max_tokens = body.get("max_tokens") or 1024
                        stop_sequences = body.get("stop_sequences") if isinstance(body.get("stop_sequences"), list) else []
                        request_spec = {
                            "model": model,
                            "systemPrompt": system_prompt,
                            "messages": messages,
                            "maxNewTokens": max(1, min(int(max_tokens), 32768)),
                            "temperature": float(body["temperature"]) if body.get("temperature") is not None else 0.7,
                            "topP": float(body["top_p"]) if body.get("top_p") is not None else 0.9,
                            "seed": None,
                            "stopSequences": [str(s) for s in stop_sequences[:8]],
                        }
                    except Exception as error:
                        self._send_json(400, {"type": "error", "error": {"type": "invalid_request_error", "message": str(error)}})
                        return

                    cancel = threading.Event()
                    if not stream:
                        chunks: list[str] = []
                        try:
                            result = manager._run_completion(request_spec, chunks.append, lambda _r: None, cancel)
                            content = "".join(chunks) or str(result.get("text") or "")
                            in_toks = int(result.get("inputTokens") or 0)
                            out_toks = int(result.get("outputTokens") or 0)
                            tps = float(result.get("tokensPerSecond") or 0.0)
                            self._send_json(200, {
                                "id": msg_id,
                                "type": "message",
                                "role": "assistant",
                                "model": model_id,
                                "content": [{"type": "text", "text": content}],
                                "stop_reason": "max_tokens" if result.get("finishReason") == "length" else "end_turn",
                                "stop_sequence": None,
                                "usage": {"input_tokens": in_toks, "output_tokens": out_toks},
                            })
                            manager.record_request({
                                "id": msg_id, "timestamp": time.time(), "method": "POST", "path": "/v1/messages",
                                "model": model_id, "status": 200, "latencyMs": round((time.perf_counter() - started) * 1000, 1),
                                "promptTokens": in_toks, "completionTokens": out_toks,
                                "tokensPerSecond": round(tps, 1), "stream": False,
                            })
                        except Exception as error:
                            self._send_json(500, {"type": "error", "error": {"type": "api_error", "message": str(error)}})
                        return

                    # Anthropic SSE stream
                    self.send_response(200)
                    self.send_header("Content-Type", "text/event-stream; charset=utf-8")
                    self.send_header("Cache-Control", "no-cache")
                    self._send_cors()
                    self.end_headers()

                    def send_event(name: str, data: dict[str, Any]) -> None:
                        self.wfile.write(f"event: {name}\ndata: {json.dumps(data)}\n\n".encode("utf-8"))
                        self.wfile.flush()

                    events: queue.Queue[tuple[str, Any]] = queue.Queue()

                    def worker() -> None:
                        try:
                            res = manager._run_completion(
                                request_spec,
                                lambda text: events.put(("token", text)),
                                lambda _r: None,
                                cancel,
                            )
                            events.put(("done", res))
                        except Exception as exc:
                            events.put(("error", str(exc)))

                    t = threading.Thread(target=worker, daemon=True)
                    t.start()
                    result_meta: dict[str, Any] = {}
                    status_code = 200
                    err_msg = None
                    try:
                        self.connection.settimeout(10)
                        send_event("message_start", {
                            "type": "message_start",
                            "message": {
                                "id": msg_id, "type": "message", "role": "assistant", "content": [],
                                "model": model_id, "stop_reason": None, "stop_sequence": None,
                                "usage": {"input_tokens": 0, "output_tokens": 0},
                            },
                        })
                        send_event("content_block_start", {
                            "type": "content_block_start", "index": 0, "content_block": {"type": "text", "text": ""},
                        })
                        while True:
                            try:
                                kind, item = events.get(timeout=15.0)
                            except queue.Empty:
                                self.wfile.write(b": ping\n\n")
                                self.wfile.flush()
                                continue
                            if kind == "token":
                                send_event("content_block_delta", {
                                    "type": "content_block_delta", "index": 0,
                                    "delta": {"type": "text_delta", "text": item},
                                })
                            elif kind == "done":
                                result_meta = item or {}
                                send_event("content_block_stop", {"type": "content_block_stop", "index": 0})
                                send_event("message_delta", {
                                    "type": "message_delta",
                                    "delta": {
                                        "stop_reason": "max_tokens" if result_meta.get("finishReason") == "length" else "end_turn",
                                        "stop_sequence": None,
                                    },
                                    "usage": {"output_tokens": int(result_meta.get("outputTokens") or 0)},
                                })
                                send_event("message_stop", {"type": "message_stop"})
                                break
                            elif kind == "error":
                                status_code = 500
                                err_msg = str(item)
                                send_event("error", {"type": "error", "error": {"type": "api_error", "message": err_msg}})
                                break
                    except (BrokenPipeError, ConnectionResetError, TimeoutError, OSError):
                        cancel.set()
                        if manager._cancel_completion is not None:
                            try:
                                manager._cancel_completion(cancel)
                            except Exception:
                                pass
                    finally:
                        t.join(timeout=2)
                        manager.record_request({
                            "id": msg_id, "timestamp": time.time(), "method": "POST", "path": "/v1/messages",
                            "model": model_id, "status": status_code, "latencyMs": round((time.perf_counter() - started) * 1000, 1),
                            "promptTokens": int(result_meta.get("inputTokens") or 0),
                            "completionTokens": int(result_meta.get("outputTokens") or 0),
                            "tokensPerSecond": round(float(result_meta.get("tokensPerSecond") or 0.0), 1),
                            "stream": True,
                            **({"error": err_msg} if err_msg else {}),
                        })

            server = ThreadingHTTPServer((host_value, port), DevAPIHandler)
            thread = threading.Thread(target=server.serve_forever, name="fern-local-ai-server", daemon=True)
            thread.start()
            self._server = server
            self._thread = thread
            self._config = {"host": host_value, "port": int(server.server_address[1]), "cors": bool(cors), "apiKey": key_value}
            self._started_at = time.time()
            return self.status()

    def stop(self) -> dict[str, Any]:
        with self._lock:
            server = self._server
            thread = self._thread
            self._server = None
            self._thread = None
            self._started_at = None
        if server is not None:
            server.shutdown()
            server.server_close()
        if thread is not None:
            thread.join(timeout=3)
        return self.status()
