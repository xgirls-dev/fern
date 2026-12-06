"""Concurrent Dual-Slot Arena streaming engine for Fern Split Chat."""
from __future__ import annotations

import os
import threading
import time
import uuid
from pathlib import Path
from typing import Any, Callable

import chat_context
from text_generation_process import build_text_worker_command


class ArenaManager:
    """Runs two local text generation slots concurrently and exposes live side-by-side snapshots."""

    def __init__(
        self,
        *,
        model_deck: Any,
        get_models: Callable[[], list[dict[str, Any]]],
        root_dir: Path,
        scripts_dir: Path,
        data_dir: Path,
        admission_lock: Any | None = None,
        check_busy: Callable[[], str | None] | None = None,
    ) -> None:
        self._deck = model_deck
        self._get_models = get_models
        self._root = root_dir
        self._scripts = scripts_dir
        self._data_dir = data_dir
        self._admission_lock = admission_lock
        self._check_busy = check_busy
        self._lock = threading.RLock()
        self._runs: dict[str, dict[str, Any]] = {}

    def is_running(self) -> bool:
        with self._lock:
            return any(run.get("status") == "running" for run in self._runs.values())

    def _validate_lane_request(self, side_name: str, req: dict[str, Any], models: dict[str, dict[str, Any]]) -> dict[str, Any]:
        mid = str(req.get("modelId") or "")
        if mid not in models:
            raise ValueError(f"Select an installed model for the {side_name} pane.")
        messages = req.get("messages")
        if not isinstance(messages, list) or not messages or any(not isinstance(m, dict) for m in messages):
            raise ValueError(f"Provide at least one chat message for the {side_name} pane.")
        sanitized_messages: list[dict[str, Any]] = []
        for m in messages[-128:]:
            role = str(m.get("role") or "").strip().lower()
            if role not in ("user", "assistant", "system"):
                raise ValueError("Arena messages must use user, assistant, or system roles.")
            content = str(m.get("content") or "")
            if len(content) > 200_000:
                raise ValueError("Arena message exceeds maximum length.")
            # Strip arbitrary filesystem keys such as imagePath so Arena cannot read arbitrary host files.
            sanitized_messages.append({"role": role, "content": content})
        system_prompt = str(req.get("systemPrompt") or "")[:32_000]
        temp = float(req.get("temperature", 0.7))
        if not 0.0 <= temp <= 2.0:
            raise ValueError("Temperature must be between 0.0 and 2.0.")
        top_p = float(req.get("topP", 0.9))
        if not 0.01 <= top_p <= 1.0:
            raise ValueError("Top P must be between 0.01 and 1.0.")
        max_new_tokens = int(req.get("maxNewTokens", 1024))
        if not 0 <= max_new_tokens <= 32768:
            raise ValueError("Max new tokens must be between 0 (automatic) and 32,768.")
        context_size = int(req.get("contextSize", 8192))
        if not 1024 <= context_size <= 2_147_483_647:
            raise ValueError("Context length must be between 1,024 and 2,147,483,647 tokens.")
        mode = str(req.get("mode") or "instant").strip().lower()
        if mode == "thinking":
            mode = "reasoning"
        if mode not in ("instant", "reasoning"):
            mode = "instant"
        allowed_drafts = {
            str(m["path"])
            for m in models.values()
            if str(m.get("format") or "gguf").lower() == "gguf" and m.get("path")
        }
        load_options = chat_context.validate_gguf_load_options(
            req.get("loadOptions"),
            context_size,
            allowed_draft_paths=allowed_drafts,
        )
        raw_seed = req.get("seed")
        seed = int(raw_seed) if raw_seed is not None else 42
        return {
            **req,
            "modelId": mid,
            "messages": sanitized_messages,
            "systemPrompt": system_prompt,
            "temperature": temp,
            "topP": top_p,
            "maxNewTokens": max_new_tokens,
            "contextSize": context_size,
            "mode": mode,
            "seed": seed,
            "loadOptions": load_options,
        }

    def start(self, left_req: dict[str, Any], right_req: dict[str, Any]) -> dict[str, Any]:
        models = {m["id"]: m for m in self._get_models() if m.get("installed")}
        clean_left = self._validate_lane_request("left", left_req, models)
        clean_right = self._validate_lane_request("right", right_req, models)

        def _admit() -> tuple[dict[str, Any], threading.Event]:
            with self._lock:
                if self.is_running():
                    raise ValueError("An Arena comparison is already running. Stop it before starting another.")
                if self._check_busy is not None:
                    reason = self._check_busy()
                    if reason:
                        raise ValueError(reason)

                run_id = f"arena-{uuid.uuid4().hex[:12]}"
                cancel_event = threading.Event()
                started_at = time.time()

                def make_lane(req: dict[str, Any], slot: str) -> dict[str, Any]:
                    return {
                        "slot": slot,
                        "modelId": str(req["modelId"]),
                        "modelName": models[str(req["modelId"])].get("name", str(req["modelId"])),
                        "status": "running",
                        "phase": "Starting…",
                        "partialText": "",
                        "partialReasoning": "",
                        "startedAt": started_at,
                        "firstTokenAt": None,
                        "finishedAt": None,
                        "ttftMs": None,
                        "tokensPerSecond": None,
                        "metrics": None,
                        "error": None,
                    }

                run = {
                    "id": run_id,
                    "status": "running",
                    "startedAt": started_at,
                    "cancel": cancel_event,
                    "workers": (worker_a, worker_b),
                    "left": make_lane(clean_left, "slot-a"),
                    "right": make_lane(clean_right, "slot-b"),
                }
                if len(self._runs) >= 12:
                    oldest = next(iter(self._runs))
                    self._runs.pop(oldest, None)
                self._runs[run_id] = run
                return run, cancel_event

        # Resolve deck workers BEFORE acquiring ArenaManager._lock so lock order
        # is strictly MODEL_DECK._lock -> ARENA_MANAGER._lock (never reversed).
        if self._admission_lock is not None:
            with self._admission_lock:
                worker_a = self._deck.worker("slot-a")
                worker_b = self._deck.worker("slot-b")
                run, cancel_event = _admit()
        else:
            worker_a = self._deck.worker("slot-a")
            worker_b = self._deck.worker("slot-b")
            run, cancel_event = _admit()

        t_left = threading.Thread(
            target=self._run_lane,
            args=(run, "left", clean_left, models[str(clean_left["modelId"])], worker_a, cancel_event),
            daemon=True,
        )
        t_right = threading.Thread(
            target=self._run_lane,
            args=(run, "right", clean_right, models[str(clean_right["modelId"])], worker_b, cancel_event),
            daemon=True,
        )
        t_left.start()
        t_right.start()
        return self.snapshot(run["id"])  # type: ignore[return-value]

    def _run_lane(
        self,
        run: dict[str, Any],
        side: str,
        req: dict[str, Any],
        model: dict[str, Any],
        worker: Any,
        cancel_event: threading.Event,
    ) -> None:
        lane = run[side]
        t0 = time.perf_counter()
        device = str(req.get("device") or "AUTO").upper()
        if device not in ("AUTO", "GPU", "CPU"):
            device = "AUTO"

        first_output: tuple[float, int] | None = None

        def record_output(field: str, token: str) -> None:
            nonlocal first_output
            if not token:
                return
            now = time.perf_counter()
            with self._lock:
                if len(lane[field]) < 262_144:
                    lane[field] += token
                characters = len(lane["partialText"]) + len(lane["partialReasoning"])
                if first_output is None:
                    first_output = (now, characters)
                    lane["firstTokenAt"] = time.time()
                    lane["ttftMs"] = round((now - t0) * 1000, 1)
                    return
                first_time, first_chars = first_output
                elapsed = now - first_time
                if elapsed >= 0.05 and characters > first_chars:
                    lane["tokensPerSecond"] = round((characters - first_chars) / (4 * elapsed), 1)

        def on_token(token: str) -> None:
            record_output("partialText", token)

        def on_reasoning(token: str) -> None:
            record_output("partialReasoning", token)

        def on_phase(phase: str) -> None:
            with self._lock:
                lane["phase"] = phase

        try:
            load_options = dict(req.get("loadOptions")) if isinstance(req.get("loadOptions"), dict) else {}
            if str(model.get("format") or "gguf").lower() == "gguf" and hasattr(self._deck, "speculative_config"):
                spec = self._deck.speculative_config(model["id"])
                if spec and "draftModelPath" not in load_options:
                    load_options["draftModelPath"] = spec["draftModelPath"]
                    load_options["draftMax"] = spec["draftMax"]
            worker_request: dict[str, Any] = {
                "op": "generate",
                "modelId": model["id"],
                "device": device,
                "messages": req.get("messages") or [],
                "systemPrompt": str(req.get("systemPrompt") or ""),
                "temperature": float(req.get("temperature", 0.7)),
                "topP": float(req.get("topP", 0.9)),
                "maxNewTokens": int(req.get("maxNewTokens", 1024)),
                "seed": int(req["seed"]) if req.get("seed") is not None else 42,
                "mode": req.get("mode", "instant"),
                "contextSize": int(req.get("contextSize", 8192)),
                "ggufArchitecture": model.get("architecture"),
            }
            if isinstance(req.get("sampling"), dict):
                worker_request["sampling"] = req["sampling"]
            if load_options:
                worker_request["loadOptions"] = load_options
            if isinstance(req.get("jsonSchema"), dict):
                worker_request["jsonSchema"] = req["jsonSchema"]
            result = worker.generate(
                model_path=str(model["path"]),
                device=device,
                command=build_text_worker_command(self._scripts, model, device),
                request=worker_request,
                cwd=self._root,
                env={
                    **os.environ,
                    "PYTHONUNBUFFERED": "1",
                    "PYTHONUTF8": "1",
                    "PYTHONIOENCODING": "utf-8",
                    "FERN_GGUF_RUNTIME_ROOT": str(self._data_dir / "gguf-runtime"),
                },
                on_token=on_token,
                on_phase=on_phase,
                on_reasoning=on_reasoning,
                on_diagnostic=lambda _d: None,
                cancel_event=cancel_event,
            )
            with self._lock:
                lane["status"] = "stopped" if cancel_event.is_set() else "complete"
                lane["phase"] = None
                if result.get("text"):
                    lane["partialText"] = result["text"]
                if result.get("reasoning"):
                    lane["partialReasoning"] = result["reasoning"]
                lane["metrics"] = {
                    "inputTokens": result.get("inputTokens", 0),
                    "outputTokens": result.get("outputTokens", 0),
                    "generationSeconds": result.get("generationSeconds", round(time.perf_counter() - t0, 2)),
                    "tokensPerSecond": result.get("tokensPerSecond", 0),
                    "modelName": lane["modelName"],
                    "device": result.get("device"),
                    "backend": result.get("backend"),
                }
                if isinstance(timing := result.get("runtimeTiming"), dict):
                    lane["metrics"]["runtimeTiming"] = timing
                lane["tokensPerSecond"] = round(float(lane["metrics"]["tokensPerSecond"] or 0), 1)
                lane["finishedAt"] = time.time()
        except InterruptedError:
            with self._lock:
                lane["status"] = "stopped"
                lane["phase"] = None
                lane["finishedAt"] = time.time()
        except Exception as exc:
            with self._lock:
                lane["status"] = "failed"
                lane["phase"] = None
                lane["error"] = str(exc)[:600]
                lane["finishedAt"] = time.time()
        finally:
            with self._lock:
                l_status = run["left"]["status"]
                r_status = run["right"]["status"]
                if l_status != "running" and r_status != "running":
                    if cancel_event.is_set():
                        run["status"] = "stopped"
                    elif l_status == "failed" and r_status == "failed":
                        run["status"] = "failed"
                    else:
                        run["status"] = "complete"

    def stop(self, run_id: str) -> dict[str, Any] | None:
        with self._lock:
            run = self._runs.get(run_id)
            if not run:
                return None
            was_running = run.get("status") == "running"
            left_running = run["left"].get("status") == "running"
            right_running = run["right"].get("status") == "running"
            cancel = run["cancel"]
            cancel.set()
            workers = run.get("workers")
        if was_running:
            if not workers:
                workers = (self._deck.worker("slot-a"), self._deck.worker("slot-b"))
            worker_a, worker_b = workers
            for active, worker in ((left_running, worker_a), (right_running, worker_b)):
                if not active:
                    continue
                try:
                    if hasattr(worker, "request_stop"):
                        worker.request_stop(cancel)
                    else:
                        worker.interrupt()
                except Exception:
                    pass
        return self.snapshot(run_id)

    def snapshot(self, run_id: str) -> dict[str, Any] | None:
        with self._lock:
            run = self._runs.get(run_id)
            if not run:
                return None
            return {
                "id": run["id"],
                "status": run["status"],
                "startedAt": run["startedAt"],
                "left": {k: v for k, v in run["left"].items()},
                "right": {k: v for k, v in run["right"].items()},
            }
