"""Zero-VRAM local Speech-to-Text (Whisper CPU / whisper.cpp) runtime for Fern Master Composer."""
from __future__ import annotations

import base64
import importlib.util
from importlib.metadata import PackageNotFoundError, version
import json
import os
import platform
import shutil
import subprocess
import sys
import tempfile
import threading
import time
from pathlib import Path
from typing import Any

from packaging.version import Version

from stt_worker import EVENT_PREFIX, MODEL_FILES, MODEL_REVISION
from tts_generation_worker import TtsGenerationWorker

_PACKAGES = ("faster-whisper==1.2.1", "av==18.1.1", "ctranslate2==4.9.1")
_ENGINE = "faster-whisper-cpu-int8"
_SCRIPT = Path(__file__).with_name("stt_worker.py").resolve()
_WINDOW_FLAGS = getattr(subprocess, "CREATE_NO_WINDOW", 0)
_WORKER = TtsGenerationWorker(idle_timeout_seconds=180)
_WORKER_EPOCH = 0
_MODEL_LOCK = threading.Lock()
_FASTER_WHISPER_MODEL: Any = None
_LEGACY_VERIFIED = False
_INSTALL_LOCK = threading.RLock()
_INSTALL_STATE: dict[str, Any] = {
    "status": "idle",
    "phase": None,
    "error": None,
}


def _install_folder() -> Path:
    root = Path(os.environ.get("FERN_ROOT") or os.environ.get("INTEL_IRIS_ROOT") or Path(__file__).resolve().parents[1])
    models = Path(os.environ.get("FERN_MODELS_ROOT") or os.environ.get("INTEL_IRIS_MODELS_ROOT") or root / "models")
    return models / "whisper-dictation" / f"{sys.platform}-{platform.machine()}-{sys.implementation.cache_tag}"


def _managed_runtime() -> tuple[Path, Path] | None:
    folder = _install_folder()
    try:
        record = json.loads((folder / "ready.json").read_text(encoding="utf-8"))
        if record["packages"] != list(_PACKAGES) or record["revision"] != MODEL_REVISION:
            return None
        name = record["runtime"]
        if not name.startswith("runtime-") or Path(name).name != name:
            return None
        packages = folder / name
        model = Path(record["modelDir"])
        if not model.is_absolute() or not all((model / name).is_file() for name in MODEL_FILES):
            return None
        if not all((packages / name / "__init__.py").is_file() for name in ("av", "ctranslate2", "faster_whisper")):
            return None
        return packages, model
    except (OSError, ValueError, TypeError, KeyError, AttributeError):
        return None


def _faster_whisper_available() -> bool:
    if importlib.util.find_spec("faster_whisper") is None:
        return False
    try:
        # PyAV 19 removed the decoder option used through faster-whisper 1.2.1.
        return Version(version("faster-whisper")) > Version("1.2.1") or Version(version("av")).major < 19
    except PackageNotFoundError:
        return True


def stt_status() -> dict[str, Any]:
    """Return local Whisper STT availability and installer state."""
    with _INSTALL_LOCK:
        install = dict(_INSTALL_STATE)
        managed = _managed_runtime() if install["status"] in ("idle", "complete") else None
    engine = _ENGINE if managed or _LEGACY_VERIFIED else ("whisper-cli" if _cli_command() else None)
    return {
        "ready": bool(engine),
        "engine": engine,
        "installing": install["status"] == "installing",
        "installStatus": install["status"],
        "installPhase": install["phase"],
        "installError": install["error"],
    }


def _worker_environment(packages: Path, *, offline: bool) -> dict[str, str]:
    env = os.environ.copy()
    env["PYTHONPATH"] = os.pathsep.join(filter(None, (str(packages), env.get("PYTHONPATH"))))
    env.update(PYTHONNOUSERSITE="1", PYTHONUTF8="1")
    if offline:
        env["HF_HUB_OFFLINE"] = "1"
    return env


def _managed_request(
    packages: Path, request: dict[str, str], *, result_field: str, timeout: int, offline: bool,
) -> dict[str, Any]:
    return _WORKER.generate(
        key=(str(packages), _ENGINE), command=[sys.executable, "-u", str(_SCRIPT), str(packages)],
        request=request, cwd=_SCRIPT.parent, env=_worker_environment(packages, offline=offline),
        log=lambda _line: None, runtime_label="Whisper CPU", event_prefix=EVENT_PREFIX,
        result_fields=(result_field,), request_timeout_seconds=timeout,
    )


def _install_command(command: list[str], *, timeout: int) -> None:
    result = subprocess.run(
        command, capture_output=True, text=True, encoding="utf-8", errors="replace",
        timeout=timeout, creationflags=_WINDOW_FLAGS,
    )
    if result.returncode:
        lines = (result.stderr or result.stdout).strip().splitlines()
        raise RuntimeError(lines[-1] if lines else f"Whisper setup exited with code {result.returncode}.")


def _install_whisper_packages(packages: Path) -> None:
    arguments = [
        "-m", "pip", "install", "--disable-pip-version-check", "--quiet",
        "--only-binary=:all:", "--ignore-installed", "--target", str(packages), *_PACKAGES,
    ]
    if importlib.util.find_spec("pip") is not None:
        _install_command([sys.executable, *arguments], timeout=480)
        return

    # Portable Python can omit pip. Bootstrap it in a disposable venv so
    # installing optional dictation never writes to the bundled interpreter.
    with tempfile.TemporaryDirectory(prefix="installer-", dir=packages.parent) as folder:
        _install_command([sys.executable, "-m", "venv", folder], timeout=120)
        python = Path(folder) / ("Scripts/python.exe" if os.name == "nt" else "bin/python")
        _install_command([str(python), *arguments], timeout=480)


def start_stt_install() -> dict[str, Any]:
    """Install and verify an isolated CPU Whisper runtime."""
    with _INSTALL_LOCK:
        if _INSTALL_STATE["status"] == "installing":
            return stt_status()
        if _INSTALL_STATE["status"] != "failed" and (_managed_runtime() or _LEGACY_VERIFIED):
            _INSTALL_STATE.update(status="complete", phase="Local Whisper CPU runtime ready.", error=None)
            return stt_status()
        _INSTALL_STATE.update(status="installing", phase="Installing faster-whisper (CPU int8)…", error=None)

    def _run_install() -> None:
        folder = _install_folder()
        packages = None
        phase = "install the Whisper runtime"
        try:
            folder.mkdir(parents=True, exist_ok=True)
            previous = _managed_runtime()
            packages = Path(tempfile.mkdtemp(prefix="runtime-", dir=folder))
            _install_whisper_packages(packages)
            phase = "download and verify the Whisper model"
            with _INSTALL_LOCK:
                _INSTALL_STATE.update(phase="Downloading and checking the Whisper model…")
            verified = _managed_request(
                packages, {"verifyCache": str(folder / "model-cache")},
                timeout=600, offline=False, result_field="modelDir",
            )
            receipt = {
                "runtime": packages.name, "modelDir": verified["modelDir"],
                "revision": MODEL_REVISION, "packages": list(_PACKAGES),
            }
            with tempfile.NamedTemporaryFile(mode="w", dir=folder, encoding="utf-8", delete=False) as tmp:
                staged_receipt = Path(tmp.name)
                json.dump(receipt, tmp)
            try:
                staged_receipt.replace(folder / "ready.json")
            finally:
                staged_receipt.unlink(missing_ok=True)
            if previous is not None:
                shutil.rmtree(previous[0], ignore_errors=True)
            with _INSTALL_LOCK:
                _INSTALL_STATE.update(status="complete", phase="Local Whisper CPU runtime verified.", error=None)
        except Exception as exc:
            if packages is not None:
                _WORKER.close()
                shutil.rmtree(packages, ignore_errors=True)
            with _INSTALL_LOCK:
                detail = "The operation timed out." if isinstance(exc, subprocess.TimeoutExpired) else str(exc)
                _INSTALL_STATE.update(status="failed", phase=None, error=f"Could not {phase}. {detail}"[:400])

    threading.Thread(target=_run_install, daemon=True, name="fern-stt-install").start()
    return stt_status()


def unload_stt_model() -> None:
    """Release the cached CPU Whisper model from memory."""
    global _FASTER_WHISPER_MODEL, _WORKER_EPOCH
    with _INSTALL_LOCK:
        _WORKER_EPOCH += 1
    _WORKER.close()
    with _MODEL_LOCK:
        _FASTER_WHISPER_MODEL = None


def _cli_command() -> list[str] | None:
    cli = shutil.which("whisper-cli") or shutil.which("whisper")
    whisper_model = os.environ.get("FERN_WHISPER_MODEL", "").strip()
    if cli and whisper_model and Path(whisper_model).is_file():
        return [cli, "-m", whisper_model]
    if cli and Path(cli).stem.lower() != "whisper-cli":
        return [cli]
    return None


def transcribe_audio_base64(audio_base64: str, mime_type: str = "audio/webm") -> dict[str, Any]:
    global _FASTER_WHISPER_MODEL, _LEGACY_VERIFIED
    if not isinstance(audio_base64, str) or not audio_base64.strip():
        raise ValueError("No audio payload provided.")
    try:
        raw = base64.b64decode(audio_base64, validate=True)
    except Exception as exc:
        raise ValueError("Invalid base64 audio data.") from exc
    if not raw:
        raise ValueError("No audio payload provided.")
    if len(raw) > 25 * 1024 * 1024:
        raise ValueError("Audio clip exceeds 25 MB limit.")

    ext = ".wav" if "wav" in mime_type else ".ogg" if "ogg" in mime_type else ".webm"
    started = time.perf_counter()

    with tempfile.NamedTemporaryFile(suffix=ext, delete=False) as tmp:
        tmp.write(raw)
        tmp_path = Path(tmp.name)

    try:
        with _INSTALL_LOCK:
            status = stt_status()
            managed = _managed_runtime() if status["installStatus"] in ("idle", "complete") else None
            worker_epoch = _WORKER_EPOCH
        if managed is not None:
            packages, model_dir = managed
            try:
                result = _managed_request(
                    packages, {"audioPath": str(tmp_path), "modelDir": str(model_dir)},
                    timeout=270, offline=True, result_field="text",
                )
            except TimeoutError as error:
                raise RuntimeError("Whisper took too long to transcribe this audio. Try a shorter recording.") from error
            except (RuntimeError, OSError, ValueError) as error:
                _WORKER.close()
                message = f"Whisper stopped. Run setup to repair it. {error}"[:400]
                with _INSTALL_LOCK:
                    if worker_epoch == _WORKER_EPOCH and _managed_runtime() == managed:
                        try:
                            (_install_folder() / "ready.json").unlink(missing_ok=True)
                        except OSError:
                            pass
                        else:
                            shutil.rmtree(packages, ignore_errors=True)
                        _INSTALL_STATE.update(status="failed", phase=None, error=message)
                raise RuntimeError(message) from error
            if result.get("invalidAudio"):
                raise ValueError("Could not read the recording. Try recording again.")
            return {
                "text": result["text"], "engine": _ENGINE,
                "durationMs": round((time.perf_counter() - started) * 1000, 1),
            }

        # 1. Preferred: faster-whisper on CPU int8 (0 GB GPU VRAM)
        try:
            if status["installing"]:
                raise RuntimeError("Whisper setup is still running. Try dictation when Preferences shows Ready.")
            if not _faster_whisper_available():
                raise ImportError("The local Whisper environment needs setup or repair.")
            from av.error import EOFError as AudioEOFError, InvalidDataError

            with _MODEL_LOCK:
                if _FASTER_WHISPER_MODEL is None:
                    from faster_whisper import WhisperModel  # type: ignore
                    _FASTER_WHISPER_MODEL = WhisperModel("base", device="cpu", compute_type="int8")
                try:
                    segments, _ = _FASTER_WHISPER_MODEL.transcribe(str(tmp_path), vad_filter=True)
                    text = " ".join(seg.text.strip() for seg in segments if seg.text.strip()).strip()
                    _LEGACY_VERIFIED = True
                except (InvalidDataError, AudioEOFError) as exc:
                    raise ValueError("Could not read the recording. Try recording again.") from exc
            return {
                "text": text,
                "engine": _ENGINE,
                "durationMs": round((time.perf_counter() - started) * 1000, 1),
            }
        except ImportError:
            pass

        # 2. Fallback: whisper-cli (whisper.cpp) if installed on PATH
        cmd = _cli_command()
        if cmd:
            proc = subprocess.run(
                [*cmd, "-f", str(tmp_path), "--no-timestamps"],
                capture_output=True,
                text=True,
                timeout=30,
                creationflags=_WINDOW_FLAGS,
            )
            if proc.returncode == 0 and proc.stdout.strip():
                return {
                    "text": proc.stdout.strip(),
                    "engine": "whisper-cli",
                    "durationMs": round((time.perf_counter() - started) * 1000, 1),
                }

        raise RuntimeError(
            "Open Preferences and choose Install Whisper to enable local dictation."
        )
    finally:
        try:
            tmp_path.unlink(missing_ok=True)
        except OSError:
            pass
