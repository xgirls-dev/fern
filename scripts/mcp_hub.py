"""MCP (Model Context Protocol) server configuration store and persistent stdio tool hub for Fern."""
from __future__ import annotations

import atexit
import hashlib
import json
import os
import queue
import re
import shutil
import signal
import subprocess
import sys
import threading
import time
from pathlib import Path
from typing import Any

_NAME_PATTERN = re.compile(r"^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$")
_MAX_SERVERS = 32
_POOL_IDLE_TTL_SECONDS = 180.0
_SAFE_CHILD_ENV_KEYS = frozenset({
    "PATH", "PATHEXT", "SYSTEMROOT", "WINDIR", "COMSPEC",
    "TEMP", "TMP", "TMPDIR", "HOME", "USERPROFILE", "HOMEDRIVE", "HOMEPATH",
    "APPDATA", "LOCALAPPDATA", "PROGRAMFILES", "PROGRAMFILES(X86)", "COMMONPROGRAMFILES",
    "LANG", "LC_ALL", "LC_CTYPE", "TZ", "TERM",
    "NODE_ENV", "NPM_CONFIG_CACHE", "PYTHONUTF8", "PYTHONIOENCODING", "XDG_CONFIG_HOME", "XDG_CACHE_HOME",
})


_BLOCKED_CHILD_ENV_KEYS = frozenset({
    "PATH", "PATHEXT", "COMSPEC", "WINDIR", "SYSTEMROOT",
    "LD_PRELOAD", "LD_LIBRARY_PATH", "DYLD_INSERT_LIBRARIES", "DYLD_LIBRARY_PATH",
    "PYTHONSTARTUP", "PYTHONPATH", "NODE_OPTIONS", "BASH_ENV", "ENV",
})


def _build_child_env(extra_env: dict[str, str]) -> dict[str, str]:
    base = {k: v for k, v in os.environ.items() if k.upper() in _SAFE_CHILD_ENV_KEYS}
    for k, v in extra_env.items():
        if k.upper() in _BLOCKED_CHILD_ENV_KEYS:
            continue
        base[k] = v
    return base


def _resolve_command(command: str) -> str:
    resolved = shutil.which(command)
    return resolved if resolved else command


def _config_fingerprint(cfg: dict[str, Any]) -> str:
    payload = json.dumps(
        {"command": cfg["command"], "args": cfg["args"], "env": cfg["env"]},
        sort_keys=True,
    )
    return hashlib.sha256(payload.encode("utf-8")).hexdigest()[:16]


class _PersistentMcpClient:
    """Warm, thread-safe stdio JSON-RPC 2.0 client reused across MCP tool calls."""

    def __init__(self, name: str, cfg: dict[str, Any]) -> None:
        self.name = name
        self._cfg = cfg
        self._lock = threading.Lock()
        self._proc: subprocess.Popen[str] | None = None
        self._queue: queue.Queue[dict[str, Any] | None] = queue.Queue(maxsize=256)
        self._stderr_lines: list[str] = []
        self._next_id = 1
        self._initialized = False
        self.server_info: dict[str, Any] = {}
        self.last_used = time.monotonic()

    @property
    def pid(self) -> int | None:
        return self._proc.pid if self._proc and self._proc.poll() is None else None

    def is_alive(self) -> bool:
        return self._proc is not None and self._proc.poll() is None

    def _start_locked(self, timeout: float) -> None:
        if self.is_alive() and self._initialized:
            return
        self._close_locked()
        env = _build_child_env(self._cfg["env"])
        creationflags = getattr(subprocess, "CREATE_NO_WINDOW", 0)
        self._queue = queue.Queue(maxsize=256)
        self._stderr_lines = []
        self._next_id = 1
        self._initialized = False
        self.server_info = {}
        resolved_cmd = _resolve_command(self._cfg["command"])
        popen_kwargs: dict[str, Any] = {
            "stdin": subprocess.PIPE,
            "stdout": subprocess.PIPE,
            "stderr": subprocess.PIPE,
            "text": True,
            "encoding": "utf-8",
            "errors": "replace",
            "bufsize": 1,
            "env": env,
            "creationflags": creationflags,
        }
        if sys.platform != "win32":
            popen_kwargs["start_new_session"] = True
        proc = subprocess.Popen([resolved_cmd, *self._cfg["args"]], **popen_kwargs)
        self._proc = proc
        q = self._queue

        def _pump_stdout() -> None:
            try:
                assert proc.stdout is not None
                for raw in proc.stdout:
                    line = raw.strip()
                    if not line.startswith("{"):
                        continue
                    try:
                        payload = json.loads(line)
                    except ValueError:
                        continue
                    # Drop unsolicited JSON-RPC notifications (no 'id') before queueing so
                    # chatty servers cannot fill the queue and starve real RPC responses.
                    if not isinstance(payload, dict) or "id" not in payload or payload.get("id") is None:
                        continue
                    try:
                        q.put(payload, timeout=2.0)
                    except queue.Full:
                        continue
            except (OSError, ValueError):
                pass
            finally:
                try:
                    q.put_nowait(None)
                except queue.Full:
                    try:
                        q.get_nowait()
                        q.put_nowait(None)
                    except Exception:
                        pass

        def _pump_stderr() -> None:
            try:
                assert proc.stderr is not None
                for raw in proc.stderr:
                    if len(self._stderr_lines) < 32:
                        self._stderr_lines.append(raw.rstrip())
            except Exception:
                pass

        threading.Thread(target=_pump_stdout, daemon=True).start()
        threading.Thread(target=_pump_stderr, daemon=True).start()

        init_msg = self._rpc_locked(
            "initialize",
            {
                "protocolVersion": "2024-11-05",
                "capabilities": {},
                "clientInfo": {"name": "Fern", "version": "1.0.0"},
            },
            timeout=timeout,
        )
        if isinstance(init_msg.get("result"), dict):
            self.server_info = init_msg["result"].get("serverInfo") or {}
        notif = {"jsonrpc": "2.0", "method": "notifications/initialized"}
        assert proc.stdin is not None
        proc.stdin.write(json.dumps(notif) + "\n")
        proc.stdin.flush()
        self._initialized = True
        self.last_used = time.monotonic()

    def _rpc_locked(self, method: str, params: dict[str, Any], *, timeout: float) -> dict[str, Any]:
        proc = self._proc
        if proc is None or proc.stdin is None or proc.poll() is not None:
            raise RuntimeError("MCP server process is not running.")
        req_id = self._next_id
        self._next_id += 1
        req = {"jsonrpc": "2.0", "id": req_id, "method": method, "params": params}
        try:
            proc.stdin.write(json.dumps(req) + "\n")
            proc.stdin.flush()
        except OSError as exc:
            self._close_locked()
            raise RuntimeError(f"Failed to send RPC to MCP server '{self.name}': {exc}") from exc

        deadline = time.monotonic() + max(0.5, timeout)
        while True:
            remaining = deadline - time.monotonic()
            if remaining <= 0:
                self._close_locked()
                raise TimeoutError(f"MCP server '{self.name}' timed out waiting for '{method}'.")
            try:
                msg = self._queue.get(timeout=remaining)
            except queue.Empty:
                self._close_locked()
                raise TimeoutError(f"MCP server '{self.name}' timed out waiting for '{method}'.")
            if msg is None:
                stderr = "\n".join(self._stderr_lines).strip()
                self._close_locked()
                raise RuntimeError((stderr or f"MCP server '{self.name}' exited without responding.")[:400])
            if msg.get("id") == req_id:
                self.last_used = time.monotonic()
                return msg

    def request(self, method: str, params: dict[str, Any], *, timeout: float) -> tuple[dict[str, Any], dict[str, Any]]:
        with self._lock:
            self._start_locked(timeout=min(max(timeout, 20.0), 45.0))
            msg = self._rpc_locked(method, params, timeout=timeout)
            return msg, dict(self.server_info)

    def _close_locked(self) -> None:
        proc = self._proc
        self._proc = None
        self._initialized = False
        if proc is None:
            return
        for stream in (proc.stdin, proc.stdout, proc.stderr):
            try:
                if stream:
                    stream.close()
            except Exception:
                pass
        if proc.poll() is None:
            try:
                if sys.platform == "win32":
                    subprocess.run(
                        ["taskkill", "/F", "/T", "/PID", str(proc.pid)],
                        capture_output=True,
                        timeout=3,
                        creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0),
                    )
                else:
                    try:
                        os.killpg(proc.pid, signal.SIGTERM)
                    except ProcessLookupError:
                        pass
                    except OSError:
                        proc.terminate()
                proc.wait(timeout=1.5)
            except Exception:
                try:
                    if sys.platform != "win32":
                        os.killpg(proc.pid, signal.SIGKILL)
                    else:
                        proc.kill()
                except Exception:
                    try:
                        proc.kill()
                    except Exception:
                        pass
                try:
                    proc.wait(timeout=1.5)
                except Exception:
                    pass
        else:
            try:
                proc.wait(timeout=0.5)
            except Exception:
                pass

    def close(self) -> None:
        with self._lock:
            self._close_locked()


class MCPHub:
    """Persist, pool, and invoke MCP servers stored in Fern's data/mcp.json."""

    def __init__(self, config_path: Path) -> None:
        self._path = config_path
        self._lock = threading.RLock()
        self._pool: dict[str, tuple[str, _PersistentMcpClient]] = {}
        self._reaper_stop = threading.Event()
        self._reaper_thread = threading.Thread(target=self._idle_reaper_loop, daemon=True, name="fern-mcp-reaper")
        self._reaper_thread.start()
        atexit.register(self.shutdown)

    def _idle_reaper_loop(self) -> None:
        while not self._reaper_stop.wait(60.0):
            try:
                self._reap_idle()
            except Exception:
                pass

    def _evict_client(self, name: str) -> None:
        with self._lock:
            entry = self._pool.pop(name, None)
        if entry:
            entry[1].close()

    def close_all(self) -> None:
        """Close all pooled MCP child processes while keeping the idle reaper active."""
        with self._lock:
            entries = list(self._pool.values())
            self._pool.clear()
        for _, client in entries:
            try:
                client.close()
            except Exception:
                pass

    def shutdown(self) -> None:
        """Stop the idle reaper and close all pooled MCP child processes on exit."""
        self._reaper_stop.set()
        self.close_all()

    def _reap_idle(self) -> None:
        now = time.monotonic()
        to_close: list[_PersistentMcpClient] = []
        with self._lock:
            stale = [
                name
                for name, (_, client) in self._pool.items()
                if not client.is_alive() or (now - client.last_used) > _POOL_IDLE_TTL_SECONDS
            ]
            for name in stale:
                entry = self._pool.pop(name, None)
                if entry:
                    to_close.append(entry[1])
        for client in to_close:
            try:
                client.close()
            except Exception:
                pass

    def _get_client(self, name: str, cfg: dict[str, Any]) -> _PersistentMcpClient:
        fp = _config_fingerprint(cfg)
        self._reap_idle()
        evicted: _PersistentMcpClient | None = None
        with self._lock:
            existing = self._pool.get(name)
            if existing and existing[0] == fp and existing[1].is_alive():
                return existing[1]
            if existing:
                evicted = existing[1]
            client = _PersistentMcpClient(name, cfg)
            self._pool[name] = (fp, client)
        if evicted is not None:
            try:
                evicted.close()
            except Exception:
                pass
        return client

    def pool_pid(self, name: str) -> int | None:
        with self._lock:
            entry = self._pool.get(name)
            return entry[1].pid if entry else None

    def _read_raw(self) -> dict[str, dict[str, Any]]:
        if not self._path.is_file():
            return {}
        try:
            data = json.loads(self._path.read_text(encoding="utf-8"))
        except (OSError, ValueError):
            return {}
        servers = data.get("mcpServers") if isinstance(data, dict) else None
        if not isinstance(servers, dict):
            return {}
        clean: dict[str, dict[str, Any]] = {}
        for name, entry in servers.items():
            if not isinstance(name, str) or not _NAME_PATTERN.fullmatch(name) or not isinstance(entry, dict):
                continue
            command = str(entry.get("command") or "").strip()
            if not command:
                continue
            args = [str(a) for a in (entry.get("args") or []) if isinstance(a, (str, int, float))]
            env_raw = entry.get("env")
            env = {str(k): str(v) for k, v in env_raw.items()} if isinstance(env_raw, dict) else {}
            requires_review = entry.get("requiresReview") is True
            clean[name] = {
                "name": name,
                "transport": "stdio",
                "command": command,
                "args": args,
                "env": env,
                "enabled": bool(entry.get("enabled", True)) and not requires_review,
                "requiresReview": requires_review,
            }
        return clean

    def _write_raw(self, servers: dict[str, dict[str, Any]]) -> None:
        self._path.parent.mkdir(parents=True, exist_ok=True)
        payload = {
            "mcpServers": {
                name: {
                    "command": cfg["command"],
                    "args": cfg["args"],
                    **({"env": cfg["env"]} if cfg.get("env") else {}),
                    **({"requiresReview": True} if cfg.get("requiresReview") else {}),
                    "enabled": bool(cfg.get("enabled", True)),
                }
                for name, cfg in sorted(servers.items())
            }
        }
        tmp = self._path.with_suffix(".json.tmp")
        tmp.write_text(json.dumps(payload, indent=2) + "\n", encoding="utf-8")
        tmp.replace(self._path)

    def list_servers(self) -> list[dict[str, Any]]:
        with self._lock:
            return [
                {
                    "name": s["name"],
                    "transport": s["transport"],
                    "command": s["command"],
                    "args": s["args"],
                    "envKeys": sorted(s["env"].keys()),
                    "enabled": s["enabled"],
                    "requiresReview": s["requiresReview"],
                }
                for s in self._read_raw().values()
            ]

    def upsert_server(
        self,
        *,
        name: str,
        command: str,
        args: list[str] | None = None,
        env: dict[str, str] | None = None,
        enabled: bool = True,
    ) -> dict[str, Any]:
        if not isinstance(name, str) or not _NAME_PATTERN.fullmatch(name.strip()):
            raise ValueError("Server name must be 1–64 letters, numbers, dots, hyphens, or underscores.")
        clean_name = name.strip()
        if not isinstance(command, str) or not command.strip() or any(ch in command for ch in ("\r", "\n", "\0")):
            raise ValueError("Provide a valid executable command for the MCP server.")
        clean_args = []
        if args is not None:
            if not isinstance(args, list) or len(args) > 64:
                raise ValueError("Provide up to 64 command arguments.")
            for arg in args:
                if not isinstance(arg, str) or "\0" in arg:
                    raise ValueError("MCP arguments must be strings.")
                clean_args.append(arg)
        clean_env: dict[str, str] = {}
        if env is not None:
            if not isinstance(env, dict) or len(env) > 64:
                raise ValueError("Provide environment variables as a JSON object.")
            for k, v in env.items():
                if not isinstance(k, str) or not k.strip() or not isinstance(v, str):
                    raise ValueError("MCP environment keys and values must be strings.")
                clean_env[k.strip()] = v

        with self._lock:
            servers = self._read_raw()
            if clean_name not in servers and len(servers) >= _MAX_SERVERS:
                raise ValueError(f"Fern supports up to {_MAX_SERVERS} configured MCP servers.")
            servers[clean_name] = {
                "name": clean_name,
                "transport": "stdio",
                "command": command.strip(),
                "args": clean_args,
                "env": clean_env,
                "enabled": bool(enabled),
            }
            self._write_raw(servers)
            self._evict_client(clean_name)
            return {
                "name": clean_name,
                "transport": "stdio",
                "command": command.strip(),
                "args": clean_args,
                "envKeys": sorted(clean_env.keys()),
                "enabled": bool(enabled),
            }

    def set_enabled(self, name: str, enabled: bool, *, reviewed_import: bool = False) -> dict[str, Any]:
        with self._lock:
            servers = self._read_raw()
            if name not in servers:
                raise ValueError(f"MCP server '{name}' was not found.")
            if enabled and servers[name]["requiresReview"] and not reviewed_import:
                raise ValueError(f"Review the imported MCP server '{name}' before enabling it.")
            servers[name]["enabled"] = bool(enabled)
            if enabled:
                servers[name]["requiresReview"] = False
            self._write_raw(servers)
            if not enabled:
                self._evict_client(name)
            s = servers[name]
            return {
                "name": s["name"],
                "transport": s["transport"],
                "command": s["command"],
                "args": s["args"],
                "envKeys": sorted(s["env"].keys()),
                "enabled": s["enabled"],
                "requiresReview": s["requiresReview"],
            }

    def remove_server(self, name: str) -> None:
        with self._lock:
            servers = self._read_raw()
            if name not in servers:
                raise ValueError(f"MCP server '{name}' was not found.")
            del servers[name]
            self._write_raw(servers)
            self._evict_client(name)

    def _pooled_request(
        self,
        name: str,
        cfg: dict[str, Any],
        method: str,
        params: dict[str, Any],
        *,
        timeout: float,
        allow_retry: bool = True,
    ) -> tuple[dict[str, Any], dict[str, Any]]:
        client = self._get_client(name, cfg)
        try:
            return client.request(method, params, timeout=timeout)
        except TimeoutError:
            self._evict_client(name)
            raise
        except RuntimeError:
            self._evict_client(name)
            if not allow_retry:
                raise
            # Respawn once transparently for idempotent probes if a warm child exited between turns.
            fresh = self._get_client(name, cfg)
            return fresh.request(method, params, timeout=timeout)

    def probe_server(self, name: str, *, timeout: float = 6.0) -> dict[str, Any]:
        """Connect to (or reuse) the warm stdio MCP server, run tools/list, and return discovered tools."""
        with self._lock:
            servers = self._read_raw()
            cfg = servers.get(name)
            if cfg is None:
                raise ValueError(f"MCP server '{name}' was not found.")
            if cfg["requiresReview"]:
                raise ValueError(f"Review and enable the imported MCP server '{name}' before testing it.")

        started = time.perf_counter()
        try:
            msg, server_info = self._pooled_request(name, cfg, "tools/list", {}, timeout=timeout)
        except TimeoutError:
            raise RuntimeError(f"MCP server '{name}' did not respond within {timeout:.0f}s.")
        tools: list[dict[str, Any]] = []
        if isinstance(msg.get("result"), dict):
            raw_tools = msg["result"].get("tools") or []
            if isinstance(raw_tools, list):
                for t in raw_tools:
                    if isinstance(t, dict) and t.get("name"):
                        tools.append({
                            "name": str(t["name"]),
                            "description": str(t.get("description") or "")[:240],
                            "inputSchema": t.get("inputSchema") if isinstance(t.get("inputSchema"), dict) else {"type": "object", "properties": {}},
                        })
        return {
            "ok": True,
            "name": name,
            "serverInfo": server_info,
            "tools": tools,
            "latencyMs": round((time.perf_counter() - started) * 1000, 1),
        }

    def call_tool(
        self,
        name: str,
        tool_name: str,
        arguments: dict[str, Any] | None = None,
        *,
        timeout: float = 15.0,
    ) -> dict[str, Any]:
        """Execute a tool call against a pooled warm stdio MCP server via JSON-RPC 2.0."""
        with self._lock:
            servers = self._read_raw()
            cfg = servers.get(name)
            if cfg is None:
                raise ValueError(f"MCP server '{name}' was not found.")
            if not cfg.get("enabled", True):
                raise ValueError(f"MCP server '{name}' is disabled.")
        if not isinstance(tool_name, str) or not tool_name.strip():
            raise ValueError("Provide a valid MCP tool name.")
        args_obj = arguments if isinstance(arguments, dict) else {}

        started = time.perf_counter()
        try:
            msg, _ = self._pooled_request(
                name,
                cfg,
                "tools/call",
                {"name": tool_name.strip(), "arguments": args_obj},
                timeout=timeout,
                allow_retry=False,
            )
        except TimeoutError:
            raise RuntimeError(f"MCP tool '{name}.{tool_name}' timed out after {timeout:.0f}s.")
        except RuntimeError as exc:
            latency_ms = round((time.perf_counter() - started) * 1000, 1)
            return {"ok": False, "server": name, "tool": tool_name, "error": str(exc), "latencyMs": latency_ms}

        latency_ms = round((time.perf_counter() - started) * 1000, 1)
        if isinstance(msg.get("error"), dict):
            rpc_error = str(msg["error"].get("message") or msg["error"])
            return {"ok": False, "server": name, "tool": tool_name, "error": rpc_error, "latencyMs": latency_ms}
        call_result = msg.get("result") if isinstance(msg.get("result"), dict) else None
        if call_result is None:
            return {"ok": False, "server": name, "tool": tool_name, "error": "MCP server returned no tool result.", "latencyMs": latency_ms}
        content_blocks = call_result.get("content")
        text_parts: list[str] = []
        if isinstance(content_blocks, list):
            for block in content_blocks:
                if isinstance(block, dict) and block.get("type") == "text":
                    text_parts.append(str(block.get("text") or ""))
                elif isinstance(block, dict):
                    text_parts.append(json.dumps(block, ensure_ascii=False))
        text_output = "\n".join(text_parts) if text_parts else json.dumps(call_result, ensure_ascii=False)
        return {
            "ok": not bool(call_result.get("isError")),
            "server": name,
            "tool": tool_name,
            "isError": bool(call_result.get("isError")),
            "text": text_output[:32_000],
            "content": content_blocks if isinstance(content_blocks, list) else [],
            "latencyMs": latency_ms,
        }

    def list_all_tools(self, *, timeout: float = 5.0) -> list[dict[str, Any]]:
        """Discover all tools across enabled MCP servers in parallel and return OpenAI-compatible descriptors."""
        enabled_servers = [s for s in self.list_servers() if s.get("enabled")]
        if not enabled_servers:
            return []

        from concurrent.futures import ThreadPoolExecutor

        def _probe_one(server: dict[str, Any]) -> tuple[str, list[dict[str, Any]]]:
            try:
                probe = self.probe_server(server["name"], timeout=timeout)
                return server["name"], list(probe.get("tools") or [])
            except Exception:
                return server["name"], []

        max_workers = min(6, len(enabled_servers))
        discovered: list[dict[str, Any]] = []
        with ThreadPoolExecutor(max_workers=max_workers, thread_name_prefix="fern-mcp-probe") as pool:
            results = list(pool.map(_probe_one, enabled_servers))

        for server_name, tools in results:
            for tool in tools:
                qualified = f"mcp__{server_name}__{tool['name']}"
                discovered.append({
                    "server": server_name,
                    "tool": tool["name"],
                    "qualifiedName": qualified,
                    "description": tool.get("description") or "",
                    "inputSchema": tool.get("inputSchema") or {"type": "object", "properties": {}},
                    "openaiTool": {
                        "type": "function",
                        "function": {
                            "name": qualified,
                            "description": tool.get("description") or f"MCP tool {tool['name']} from {server_name}",
                            "parameters": tool.get("inputSchema") or {"type": "object", "properties": {}},
                        },
                    },
                })
        return discovered
