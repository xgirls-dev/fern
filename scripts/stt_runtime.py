"""Zero-VRAM local Speech-to-Text (Whisper CPU / whisper.cpp) runtime for Fern Master Composer."""
from __future__ import annotations

import base64
import importlib
import importlib.util
from importlib.metadata import PackageNotFoundError, version
import os
import shutil
import subprocess
import sys
import tempfile
import threading
import time
from pathlib import Path
from typing import Any

from packaging.version import Version

_MODEL_LOCK = threading.Lock()
_FASTER_WHISPER_MODEL: Any = None
_INSTALL_LOCK = threading.RLock()
_INSTALL_STATE: dict[str, Any] = {
    "status": "idle",
    "phase": None,
    "error": None,
}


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
    has_faster_whisper = _faster_whisper_available()
    whisper_cli = shutil.which("whisper-cli") or shutil.which("whisper")
    whisper_model = os.environ.get("FERN_WHISPER_MODEL", "").strip()
    cli_ready = bool(whisper_cli and (not whisper_cli.lower().endswith("whisper-cli") or (whisper_model and Path(whisper_model).is_file())))
    engine = "faster-whisper-cpu-int8" if has_faster_whisper else ("whisper-cli" if cli_ready else None)
    with _INSTALL_LOCK:
        install = dict(_INSTALL_STATE)
    return {
        "ready": bool(engine),
        "engine": engine,
        "installing": install["status"] == "installing",
        "installStatus": install["status"],
        "installPhase": install["phase"],
        "installError": install["error"],
    }


def start_stt_install() -> dict[str, Any]:
    """Kick off a managed 1-click installation of faster-whisper (CPU int8, 0 GB VRAM) in the active venv."""
    with _INSTALL_LOCK:
        if _INSTALL_STATE["status"] == "installing":
            return stt_status()
        if _faster_whisper_available():
            _INSTALL_STATE.update(status="complete", phase="Local Whisper CPU runtime ready.", error=None)
            return stt_status()
        _INSTALL_STATE.update(status="installing", phase="Installing faster-whisper (CPU int8)…", error=None)

    def _run_install() -> None:
        creationflags = getattr(subprocess, "CREATE_NO_WINDOW", 0)
        try:
            proc = subprocess.run(
                [sys.executable, "-m", "pip", "install", "--quiet", "faster-whisper", "av<19"],
                capture_output=True,
                text=True,
                timeout=300,
                creationflags=creationflags,
            )
            if proc.returncode != 0:
                err = (proc.stderr or proc.stdout or "pip install faster-whisper failed.").strip()[:400]
                with _INSTALL_LOCK:
                    _INSTALL_STATE.update(status="failed", phase=None, error=err)
                return
            importlib.invalidate_caches()
            with _INSTALL_LOCK:
                _INSTALL_STATE.update(status="complete", phase="Local Whisper CPU runtime installed.", error=None)
        except Exception as exc:
            with _INSTALL_LOCK:
                _INSTALL_STATE.update(status="failed", phase=None, error=str(exc)[:400])

    threading.Thread(target=_run_install, daemon=True, name="fern-stt-install").start()
    return stt_status()


def unload_stt_model() -> None:
    """Release the cached CPU Whisper model from memory."""
    global _FASTER_WHISPER_MODEL
    with _MODEL_LOCK:
        _FASTER_WHISPER_MODEL = None


def transcribe_audio_base64(audio_base64: str, mime_type: str = "audio/webm") -> dict[str, Any]:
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
        # 1. Preferred: faster-whisper on CPU int8 (0 GB GPU VRAM)
        try:
            if not _faster_whisper_available():
                raise ImportError("The local Whisper environment needs setup or repair.")
            from av.error import EOFError as AudioEOFError, InvalidDataError

            with _MODEL_LOCK:
                global _FASTER_WHISPER_MODEL
                if _FASTER_WHISPER_MODEL is None:
                    from faster_whisper import WhisperModel  # type: ignore
                    _FASTER_WHISPER_MODEL = WhisperModel("base", device="cpu", compute_type="int8")
                try:
                    segments, _ = _FASTER_WHISPER_MODEL.transcribe(str(tmp_path), vad_filter=True)
                    text = " ".join(seg.text.strip() for seg in segments if seg.text.strip()).strip()
                except (InvalidDataError, AudioEOFError) as exc:
                    raise ValueError("Could not read the recording. Try recording again.") from exc
            return {
                "text": text,
                "engine": "faster-whisper-cpu-int8",
                "durationMs": round((time.perf_counter() - started) * 1000, 1),
            }
        except ImportError:
            pass

        # 2. Fallback: whisper-cli (whisper.cpp) if installed on PATH
        whisper_cli = shutil.which("whisper-cli") or shutil.which("whisper")
        if whisper_cli:
            creationflags = getattr(subprocess, "CREATE_NO_WINDOW", 0)
            whisper_model = os.environ.get("FERN_WHISPER_MODEL", "").strip()
            cmd = [whisper_cli]
            if whisper_model and Path(whisper_model).is_file():
                cmd.extend(["-m", whisper_model])
            cmd.extend(["-f", str(tmp_path), "--no-timestamps"])
            proc = subprocess.run(
                cmd,
                capture_output=True,
                text=True,
                timeout=30,
                creationflags=creationflags,
            )
            if proc.returncode == 0 and proc.stdout.strip():
                return {
                    "text": proc.stdout.strip(),
                    "engine": "whisper-cli",
                    "durationMs": round((time.perf_counter() - started) * 1000, 1),
                }

        raise RuntimeError(
            "Local Whisper STT is not installed yet. Install `faster-whisper` in Fern's Python environment or add `whisper-cli` to PATH."
        )
    finally:
        try:
            tmp_path.unlink(missing_ok=True)
        except OSError:
            pass
