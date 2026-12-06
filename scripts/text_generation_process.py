"""Own and reuse a model-specific text worker subprocess."""
from __future__ import annotations

import json
import logging
import os
import signal
import subprocess
import sys
import threading
from dataclasses import dataclass
from pathlib import Path
from typing import TYPE_CHECKING, Any, Callable

from gguf_metadata import validate_model_files
from qwen4_openvino import FORMAT as QWEN4_OPENVINO_FORMAT
from text_runtime_errors import INVALID_CHAT_IMAGE, OUT_OF_MEMORY, has_memory_failure

if TYPE_CHECKING:
    import psutil


EVENT_PREFIX = "FERN_TEXT_EVENT:"
STOP_TIMEOUT = 0.8
UNLOAD_TIMEOUT = 6
logger = logging.getLogger(__name__)


def build_text_worker_command(scripts: Path, model: dict[str, Any], device: str) -> list[str]:
    path = str(model["path"])
    # GGUF selects compute per request. OpenVINO GenAI initializes its
    # device once when the worker starts.
    launch_device = "AUTO" if Path(path).suffix.lower() == ".gguf" else device
    command = [str(Path(sys.executable)), "-u", str(scripts / "text_generation_worker.py"), path, launch_device]
    if projector := model.get("projectorPath"):
        command.append(str(projector))
    elif model.get("format") == QWEN4_OPENVINO_FORMAT:
        command.append("--qwen4-openvino")
    return command


class TextWorkerError(RuntimeError):
    def __init__(self, message: str, code: str | None = None) -> None:
        super().__init__(message)
        self.code = code


class _GenerationStopped(InterruptedError):
    pass


@dataclass
class _ActiveRequest:
    process: subprocess.Popen[str]
    cancel_event: threading.Event | None
    cancellable: bool = False
    stopping: bool = False
    timeout: threading.Timer | None = None


def terminate_tree(process: subprocess.Popen[str] | None) -> None:
    if process is None or process.poll() is not None:
        return
    if os.name == "nt":
        try:
            subprocess.run(
                ["taskkill", "/pid", str(process.pid), "/t", "/f"],
                stdout=subprocess.DEVNULL,
                stderr=subprocess.DEVNULL,
                check=False,
                timeout=5,
                creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0),
            )
        except (OSError, subprocess.TimeoutExpired):
            pass  # Terminate the known child directly if taskkill is unavailable.
        if process.poll() is None:
            process.terminate()
    else:
        try:
            os.killpg(os.getpgid(process.pid), signal.SIGTERM)
        except (ProcessLookupError, PermissionError, OSError):
            process.terminate()


def stop_unloaded_engine(engine: psutil.Process) -> None:
    import psutil

    try:
        if not engine.is_running() or engine.status() == psutil.STATUS_ZOMBIE:
            return
        engine.kill()
        try:
            engine.wait(timeout=2)
        except psutil.TimeoutExpired:
            # An orphan may remain a zombie until its new parent reaps it.
            if engine.is_running() and engine.status() != psutil.STATUS_ZOMBIE:
                raise
    except psutil.NoSuchProcess:
        pass
    except psutil.Error as error:
        raise OSError("The model engine did not exit.") from error


class TextGenerationProcess:
    def __init__(self) -> None:
        self._lock = threading.Lock()
        self._control_lock = threading.Lock()
        self._active: _ActiveRequest | None = None
        self._process: subprocess.Popen[str] | None = None
        self._key: tuple[str, str, tuple[str, ...]] | None = None
        self._residency: tuple[subprocess.Popen[str], dict[str, Any]] | None = None
        self._residency_revision = 0
        self._idle_ttl_seconds: float = 0.0
        self._idle_timer: threading.Timer | None = None

    def idle_ttl_seconds(self) -> float:
        with self._control_lock:
            return self._idle_ttl_seconds

    def set_idle_ttl(self, seconds: float) -> float:
        ttl = max(0.0, float(seconds))
        with self._control_lock:
            self._idle_ttl_seconds = ttl
            self._cancel_idle_timer_locked()
            if ttl > 0 and self._active is None and self._residency is not None:
                self._schedule_idle_timer_locked()
        return ttl

    def _cancel_idle_timer_locked(self) -> None:
        if self._idle_timer is not None:
            self._idle_timer.cancel()
            self._idle_timer = None

    def _schedule_idle_timer_locked(self) -> None:
        self._cancel_idle_timer_locked()
        if self._idle_ttl_seconds <= 0 or self._residency is None:
            return
        timer = threading.Timer(self._idle_ttl_seconds, self._on_idle_timeout)
        timer.daemon = True
        self._idle_timer = timer
        timer.start()

    def _on_idle_timeout(self) -> None:
        with self._lock:
            with self._control_lock:
                # A reply or preference change may have replaced this timer while it waited.
                if self._idle_timer is not threading.current_thread() or self._residency is None:
                    return
                model_id = self._residency[1]["modelId"]
            try:
                self._unload_locked(model_id)
            except Exception:
                logger.debug("Idle TTL unload skipped for %s", model_id, exc_info=True)

    def _live_residency(self) -> tuple[dict[str, Any], psutil.Process | None] | None:
        with self._control_lock:
            residency = self._residency
        if residency is None:
            return None
        worker, model = residency
        if worker.poll() is not None:
            return None
        engine = None
        if engine_pid := model.get("enginePid"):
            # GGUF weights live in the worker's server child, which can exit
            # independently while the Python worker remains available.
            try:
                import psutil
            except ImportError:
                return None
            try:
                engine = psutil.Process(engine_pid)
                parent_pid = engine.ppid()
                # A Windows virtualenv can launch the real Python worker through a redirector.
                is_child = parent_pid == worker.pid or (os.name == "nt" and psutil.Process(parent_pid).ppid() == worker.pid)
                if not is_child or engine.status() == psutil.STATUS_ZOMBIE:
                    return None
            except psutil.Error:
                return None
        with self._control_lock:
            if self._residency is residency and self._process is worker and worker.poll() is None:
                return model, engine
        return None

    def resident_model(self) -> dict[str, Any] | None:
        live = self._live_residency()
        if live is None:
            return None
        model, _ = live
        return {key: model[key] for key in (
            "modelId", "backend", "device", "gguf", "modelPlacement", "projectorDevice", "runtimeContext",
            "openvinoTarget",
        ) if key in model}

    def residency_revision(self) -> int:
        """Identify whether a load started a new resident engine or reused the existing one."""
        with self._control_lock:
            return self._residency_revision

    def _stop_unlocked(self) -> None:
        process = self._process
        with self._control_lock:
            self._cancel_idle_timer_locked()
            self._residency = None
        self._process = None
        self._key = None
        if process is None:
            return
        terminate_tree(process)
        if process.poll() is None:
            try:
                process.wait(timeout=4)
            except subprocess.TimeoutExpired:
                if os.name != "nt":
                    try:
                        os.killpg(os.getpgid(process.pid), signal.SIGKILL)
                    except (ProcessLookupError, PermissionError, OSError):
                        pass
                process.kill()
                process.wait(timeout=4)
        for stream in (process.stdin, process.stdout):
            if stream is not None:
                stream.close()

    def close(self) -> None:
        self.interrupt()
        with self._lock:
            self._stop_unlocked()

    def unload(self, model_id: str) -> None:
        with self._lock:
            self._unload_locked(model_id)

    def _unload_locked(self, model_id: str) -> None:
        live = self._live_residency()
        if live is None or live[0]["modelId"] != model_id:
            return
        _, engine = live
        process = self._process
        assert process is not None and process.stdin is not None
        try:
            # Let the idle worker reap its GGUF engine before it exits.
            process.stdin.write('{"op":"shutdown"}\n')
            process.stdin.flush()
            process.wait(timeout=UNLOAD_TIMEOUT)
        except (OSError, subprocess.TimeoutExpired):
            process.kill()
        finally:
            try:
                self._stop_unlocked()
            finally:
                # Keep the validated process handle across a worker crash or
                # timeout, when the engine might already have a new parent.
                if engine is not None:
                    stop_unloaded_engine(engine)

    def interrupt(self) -> None:
        # Terminating before acquiring _lock releases a request blocked on stdout.
        terminate_tree(self._process)

    def request_stop(self, cancel_event: threading.Event) -> None:
        with self._control_lock:
            active = self._active
            if active is None or active.cancel_event is not cancel_event or active.stopping:
                return
            active.stopping = True
            if active.cancellable:
                try:
                    assert active.process.stdin is not None
                    active.process.stdin.write('{"op":"cancel"}\n')
                    active.process.stdin.flush()
                except (OSError, ValueError):
                    pass
                else:
                    active.timeout = threading.Timer(STOP_TIMEOUT, self._force_stop, (active,))
                    active.timeout.daemon = True
                    active.timeout.start()
                    return
            terminate_tree(active.process)

    def _force_stop(self, active: _ActiveRequest) -> None:
        with self._control_lock:
            if self._active is active:
                terminate_tree(active.process)

    def generate(
        self,
        *,
        model_path: str,
        device: str,
        command: list[str],
        request: dict[str, Any],
        cwd: Path,
        env: dict[str, str],
        on_token: Callable[[str], None],
        on_phase: Callable[[str], None],
        on_reasoning: Callable[[str], None] | None = None,
        on_diagnostic: Callable[[dict[str, Any]], None] | None = None,
        cancel_event: threading.Event | None = None,
        reuse_resident_profile: bool = False,
    ) -> dict[str, Any]:
        model_file = Path(model_path)
        gguf_model = model_file.suffix.lower() == ".gguf"
        key = (str(model_file.resolve()), "AUTO" if gguf_model else device, tuple(command))
        with self._lock:
            if cancel_event is not None and cancel_event.is_set():
                raise InterruptedError("Generation stopped.")
            if reuse_resident_profile and self._key is not None and self._key[0] == key[0]:
                live = self._live_residency()
                if live is not None and live[0]["modelId"] == request.get("modelId"):
                    key = self._key
                    command = list(key[2])
                    model = live[0]
                    device = model.get("device") or device
                    if gguf := model.get("gguf"):
                        request = {**request, "contextSize": gguf["contextSize"], "loadOptions": gguf["loadOptions"]}
            if gguf_model:
                validate_model_files(model_file)
                request = {**request, "device": device}
            if cancel_event is not None and cancel_event.is_set():
                raise _GenerationStopped("Generation stopped.")
            process = self._process
            started_worker = process is None or process.poll() is not None or self._key != key
            if started_worker:
                self._stop_unlocked()
                if on_diagnostic is not None:
                    on_diagnostic({"stage": "starting-worker"})
                if cancel_event is not None and cancel_event.is_set():
                    raise _GenerationStopped("Generation stopped.")
                process = subprocess.Popen(
                    command,
                    cwd=str(cwd),
                    env=env,
                    stdin=subprocess.PIPE,
                    stdout=subprocess.PIPE,
                    stderr=subprocess.STDOUT,
                    text=True,
                    encoding="utf-8",
                    errors="replace",
                    bufsize=1,
                    start_new_session=(os.name != "nt"),
                    creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0),
                )
                self._process = process
                self._key = key
                on_phase("Starting the text worker…")

            assert process is not None and process.stdin is not None and process.stdout is not None
            active = _ActiveRequest(process, cancel_event)
            with self._control_lock:
                cancelled_before_request = cancel_event is not None and cancel_event.is_set()
                if not cancelled_before_request:
                    self._cancel_idle_timer_locked()
                    self._active = active
            if cancelled_before_request:
                if started_worker:
                    self._stop_unlocked()
                raise _GenerationStopped("Generation stopped.")
            reset_worker = False
            reported_memory_failure = False
            try:
                process.stdin.write(json.dumps(request, ensure_ascii=False) + "\n")
                process.stdin.flush()
                while True:
                    if cancel_event is not None and cancel_event.is_set():
                        self.request_stop(cancel_event)
                    raw = process.stdout.readline()
                    if not raw:
                        if reported_memory_failure:
                            raise TextWorkerError("The text runtime reported a memory allocation failure.", OUT_OF_MEMORY)
                        raise RuntimeError("The text worker exited before returning a result.")
                    line = raw.rstrip()
                    if not line.startswith(EVENT_PREFIX):
                        reported_memory_failure |= has_memory_failure(line)
                        logger.debug("Text worker: %s", line[:300])
                        continue
                    event = json.loads(line[len(EVENT_PREFIX):])
                    kind = event.get("type")
                    cancelled = cancel_event is not None and cancel_event.is_set()
                    if cancelled and kind in ("token", "reasoning", "phase", "runtime"):
                        continue
                    if kind == "residency":
                        model = event.get("model")
                        with self._control_lock:
                            self._residency = (process, {**model, "modelId": request["modelId"]}) if model and request.get("modelId") else None
                            if self._residency is not None:
                                self._residency_revision += 1
                    elif kind == "cancellable":
                        with self._control_lock:
                            active.cancellable = True
                    elif kind == "token":
                        on_token(str(event.get("text", "")))
                    elif kind == "reasoning" and on_reasoning is not None:
                        on_reasoning(str(event.get("text", "")))
                    elif kind == "phase":
                        if on_diagnostic is not None and "stage" in event:
                            on_diagnostic({"stage": event["stage"]})
                        if "text" in event:
                            on_phase(str(event["text"]))
                    elif kind == "runtime":
                        if on_diagnostic is not None:
                            on_diagnostic({"backend": event.get("backend"), "device": event.get("device")})
                    elif kind == "result":
                        if cancelled:
                            raise _GenerationStopped("Generation stopped.")
                        return event
                    elif kind == "cancelled" and cancelled:
                        raise _GenerationStopped("Generation stopped.")
                    elif kind == "error":
                        detail = str(event.get("error") or "Text generation failed.")
                        if traceback := event.get("traceback"):
                            logger.debug("Text worker traceback: %s", str(traceback)[-5000:])
                        code = event.get("code") or (OUT_OF_MEMORY if reported_memory_failure else None)
                        raise TextWorkerError(detail, code)
                    else:
                        raise RuntimeError("The text worker sent an invalid response.")
            except _GenerationStopped:
                raise
            except TextWorkerError as error:
                reset_worker = error.code != INVALID_CHAT_IMAGE
                raise
            except (OSError, json.JSONDecodeError, RuntimeError):
                reset_worker = True
                raise
            finally:
                with self._control_lock:
                    self._active = None
                    if active.timeout is not None:
                        active.timeout.cancel()
                if reset_worker:
                    self._stop_unlocked()
                else:
                    with self._control_lock:
                        if self._active is None and self._residency is not None:
                            self._schedule_idle_timer_locked()
