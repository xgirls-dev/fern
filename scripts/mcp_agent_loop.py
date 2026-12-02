"""Agentic MCP tool discovery cache, approval gate, and multi-step execution loop for Fern Chat."""
from __future__ import annotations

import json
import re
import threading
import time
from typing import Any, Callable

_READ_ONLY_RE = re.compile(
    r"(?:^|[_-])(read|list|get|search|find|inspect|describe|stat|status|diff|log|show|view|cat|head|tail|count|check|ping|info|help)(?:$|[_-])",
    re.IGNORECASE,
)


_DANGEROUS_TOOL_TOKENS = (
    "write", "delete", "remove", "drop", "create", "update", "edit", "patch",
    "exec", "run", "shell", "kill", "post", "put", "push", "commit", "query",
    "sql", "fetch", "http", "curl", "eval", "rm", "mv", "cp", "chmod", "chown",
    "upload", "download", "send", "mail", "navigate", "click", "type", "set",
    "reset", "install", "start", "stop",
)


def is_read_only_tool(tool_name: str) -> bool:
    """Return True when a tool name strongly indicates a non-mutating local read action."""
    if not tool_name:
        return False
    lowered = tool_name.lower()
    tokens = [tok for tok in re.split(r"[^a-z0-9]+", lowered) if tok]
    if any(word in lowered for word in ("write", "delete", "remove", "drop", "create", "update", "edit", "patch", "exec", "shell", "kill", "commit", "query", "sql", "fetch", "http", "curl", "eval", "upload", "download", "install", "navigate")):
        return False
    if any(tok in _DANGEROUS_TOOL_TOKENS for tok in tokens):
        return False
    return bool(_READ_ONLY_RE.search(tool_name))


class ToolApprovalBroker:
    """Thread-safe approval gate allowing the UI to approve/deny mutating MCP tool calls mid-stream."""

    def __init__(self) -> None:
        self._lock = threading.Lock()
        self._pending: dict[tuple[str, str], dict[str, Any]] = {}
        self._always_allowed: set[str] = set()

    def is_always_allowed(self, qualified_name: str) -> bool:
        with self._lock:
            return qualified_name in self._always_allowed

    def mark_always_allowed(self, qualified_name: str) -> None:
        with self._lock:
            self._always_allowed.add(qualified_name)

    def request_approval(
        self,
        job_id: str,
        call_id: str,
        qualified_name: str,
        cancel_event: threading.Event,
        *,
        timeout: float = 120.0,
    ) -> str:
        """Block until the user approves/denies, the job cancels, or timeout expires."""
        if self.is_always_allowed(qualified_name):
            return "allow"
        event = threading.Event()
        entry: dict[str, Any] = {"event": event, "decision": "deny", "qualifiedName": qualified_name}
        key = (job_id, call_id)
        with self._lock:
            self._pending[key] = entry
        try:
            deadline = time.monotonic() + timeout
            while time.monotonic() < deadline:
                if cancel_event.is_set():
                    return "deny"
                if event.wait(timeout=0.15):
                    decision = str(entry.get("decision") or "deny")
                    if decision == "always":
                        self.mark_always_allowed(qualified_name)
                        return "allow"
                    return decision
            return "deny"
        finally:
            with self._lock:
                self._pending.pop(key, None)

    def resolve(self, job_id: str, call_id: str, decision: str) -> bool:
        clean = decision if decision in ("allow", "always", "deny") else "deny"
        with self._lock:
            entry = self._pending.get((job_id, call_id))
            if not entry:
                return False
            entry["decision"] = clean
            if clean == "always" and entry.get("qualifiedName"):
                self._always_allowed.add(str(entry["qualifiedName"]))
            entry["event"].set()
            return True

    def clear_always_allowed(self) -> None:
        with self._lock:
            self._always_allowed.clear()

    def cancel_job(self, job_id: str) -> None:
        with self._lock:
            keys = [k for k in self._pending if k[0] == job_id]
            for k in keys:
                entry = self._pending.pop(k)
                entry["decision"] = "deny"
                entry["event"].set()


APPROVAL_BROKER = ToolApprovalBroker()

_TOOL_CACHE_LOCK = threading.Lock()
_TOOL_CACHE: dict[str, tuple[float, list[dict[str, Any]]]] = {}
_TOOL_CACHE_TTL = 60.0


def invalidate_tool_cache(server_name: str | None = None) -> None:
    with _TOOL_CACHE_LOCK:
        if server_name:
            _TOOL_CACHE.pop(server_name, None)
        else:
            _TOOL_CACHE.clear()


def discover_tools_for_servers(
    hub: Any,
    server_names: list[str] | None,
    *,
    timeout: float = 5.0,
) -> tuple[list[dict[str, Any]], dict[str, tuple[str, str]]]:
    """Return (openai_tools, qualified_name -> (server, tool)) for enabled & selected MCP servers."""
    if not server_names:
        return [], {}
    requested = {str(name).strip() for name in server_names if isinstance(name, str) and name.strip()}
    if not requested:
        return [], {}
    enabled_servers = [s["name"] for s in hub.list_servers() if s.get("enabled") and s["name"] in requested]
    openai_tools: list[dict[str, Any]] = []
    lookup: dict[str, tuple[str, str]] = {}
    now = time.monotonic()

    for name in enabled_servers:
        cached = None
        with _TOOL_CACHE_LOCK:
            entry = _TOOL_CACHE.get(name)
            if entry and (now - entry[0]) < _TOOL_CACHE_TTL:
                cached = entry[1]
        if cached is None:
            try:
                probe = hub.probe_server(name, timeout=timeout)
                cached = list(probe.get("tools") or [])
            except Exception:
                # Never poison the 60s tool cache on transient startup/probe failures.
                cached = []
            else:
                with _TOOL_CACHE_LOCK:
                    _TOOL_CACHE[name] = (now, cached)

        for tool in cached:
            tool_name = str(tool.get("name") or "").strip()
            if not tool_name:
                continue
            qualified = f"mcp__{name}__{tool_name}"
            lookup[qualified] = (name, tool_name)
            openai_tools.append({
                "type": "function",
                "function": {
                    "name": qualified,
                    "description": str(tool.get("description") or f"MCP tool {tool_name} from {name}")[:240],
                    "parameters": tool.get("inputSchema") if isinstance(tool.get("inputSchema"), dict) else {"type": "object", "properties": {}},
                },
            })

    return openai_tools, lookup


def parse_tool_arguments(raw: Any) -> dict[str, Any]:
    if isinstance(raw, dict):
        return raw
    if isinstance(raw, str) and raw.strip():
        try:
            parsed = json.loads(raw)
            if isinstance(parsed, dict):
                return parsed
        except ValueError:
            pass
    return {}


def execute_mcp_calls(
    *,
    hub: Any,
    job_id: str,
    calls: list[dict[str, Any]],
    tool_lookup: dict[str, tuple[str, str]],
    cancel_event: threading.Event,
    on_events: Callable[[list[dict[str, Any]]], None],
    on_phase: Callable[[str], None],
    existing_events: list[dict[str, Any]],
    auto_approve_read_only: bool = True,
) -> tuple[list[dict[str, Any]], list[dict[str, Any]]]:
    """Execute one round of MCP tool calls with approval checks, returning (tool_messages, updated_events)."""
    tool_messages: list[dict[str, Any]] = []
    events = list(existing_events)

    def _emit_events() -> None:
        on_events([dict(item) for item in events])

    for idx, call in enumerate(calls):
        if cancel_event.is_set():
            raise InterruptedError()
        fn = call.get("function") if isinstance(call.get("function"), dict) else {}
        qualified = str(fn.get("name") or call.get("name") or "")
        if qualified not in tool_lookup:
            continue
        server_name, tool_name = tool_lookup[qualified]
        call_id = str(call.get("id") or f"mcp-call-{len(events) + idx + 1}")
        args = parse_tool_arguments(fn.get("arguments") if fn else call.get("arguments"))
        needs_approval = not (auto_approve_read_only and is_read_only_tool(tool_name)) and not APPROVAL_BROKER.is_always_allowed(qualified)

        event_record: dict[str, Any] = {
            "id": call_id,
            "server": server_name,
            "tool": tool_name,
            "qualifiedName": qualified,
            "args": args,
            "status": "pending_approval" if needs_approval else "running",
            "requiresApproval": needs_approval,
            "output": None,
            "error": None,
            "latencyMs": None,
        }
        events.append(event_record)
        _emit_events()

        if needs_approval:
            on_phase(f"Waiting for approval: {server_name} · {tool_name}")
            decision = APPROVAL_BROKER.request_approval(job_id, call_id, qualified, cancel_event)
            if cancel_event.is_set():
                raise InterruptedError()
            if decision == "deny":
                event_record["status"] = "denied"
                event_record["error"] = "Denied by user."
                _emit_events()
                tool_messages.append({
                    "role": "tool",
                    "name": qualified,
                    "tool_call_id": call_id,
                    "content": json.dumps({"ok": False, "error": "The user denied permission to run this tool."}),
                })
                continue
            event_record["status"] = "running"
            _emit_events()

        on_phase(f"Running {server_name} · {tool_name}…")
        started = time.perf_counter()
        try:
            res = hub.call_tool(server_name, tool_name, args, timeout=20.0)
            latency_ms = res.get("latencyMs") or round((time.perf_counter() - started) * 1000, 1)
            event_record["latencyMs"] = latency_ms
            if res.get("ok"):
                text = str(res.get("text") or "")
                event_record["status"] = "complete"
                event_record["output"] = text[:8000]
                tool_content = text[:16_000]
            else:
                err = str(res.get("error") or "Tool returned an error.")
                event_record["status"] = "error"
                event_record["error"] = err[:1000]
                tool_content = json.dumps({"ok": False, "error": err[:2000]})
        except Exception as exc:
            event_record["latencyMs"] = round((time.perf_counter() - started) * 1000, 1)
            event_record["status"] = "error"
            event_record["error"] = str(exc)[:1000]
            tool_content = json.dumps({"ok": False, "error": str(exc)[:2000]})

        _emit_events()
        tool_messages.append({
            "role": "tool",
            "name": qualified,
            "tool_call_id": call_id,
            "content": tool_content,
        })

    return tool_messages, [dict(item) for item in events]


BUILTIN_MCP_RECIPES: list[dict[str, Any]] = [
    {
        "id": "filesystem",
        "name": "filesystem",
        "title": "Local Filesystem",
        "description": "Read, search, and inspect files inside an allowed local directory.",
        "command": "npx",
        "args": ["-y", "@modelcontextprotocol/server-filesystem", "."],
    },
    {
        "id": "git",
        "name": "git",
        "title": "Git Repository",
        "description": "Inspect git status, diffs, commits, branches, and history locally.",
        "command": "uvx",
        "args": ["mcp-server-git", "--repository", "."],
    },
    {
        "id": "fetch",
        "name": "fetch",
        "title": "Web Fetch",
        "description": "Fetch web pages and documentation as clean markdown.",
        "command": "uvx",
        "args": ["mcp-server-fetch"],
    },
    {
        "id": "sqlite",
        "name": "sqlite",
        "title": "SQLite Database",
        "description": "Query and inspect local SQLite databases safely.",
        "command": "uvx",
        "args": ["mcp-server-sqlite", "--db-path", "data/local.db"],
    },
    {
        "id": "playwright",
        "name": "playwright",
        "title": "Browser Automation",
        "description": "Navigate, snapshot, and test local or remote web apps.",
        "command": "npx",
        "args": ["-y", "@playwright/mcp@latest"],
    },
]
