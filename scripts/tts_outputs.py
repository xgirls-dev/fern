"""Locate and validate completed speech takes."""
from __future__ import annotations

import errno
import os
import re
import wave
from contextlib import suppress
from pathlib import Path


def valid_job_id(value: object) -> bool:
    # Existing sessions can have a millisecond timestamp instead of a UUID.
    return isinstance(value, str) and re.fullmatch(
        r"(?:[0-9]{13}|[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})", value
    ) is not None


def take_name(job_id: str) -> str:
    return f"qwen3-tts-{job_id}.wav"


class TakeSavePending(RuntimeError):
    pass


def take_stage(outputs: Path, job_id: str) -> Path:
    return outputs / f".speech-{job_id}"


def publish_staged_take(outputs: Path, job_id: str) -> dict[str, str | int | float] | None:
    stage = take_stage(outputs, job_id)
    if stage.is_symlink():
        return None
    ready = stage / "ready.wav"
    name = take_name(job_id)
    take = read_take(ready, published_name=name)
    if take is None:
        return None
    try:
        ready.replace(outputs / name)
    except OSError as error:
        action = "Free up disk space" if error.errno == errno.ENOSPC else "Check the output folder"
        raise TakeSavePending(f"The take is ready to save. {action} and retry saving.") from error
    with suppress(OSError):
        stage.rmdir()
    return take


def record_admission(data_dir: Path, job_id: str) -> bool:
    directory = data_dir / "speech-requests"
    directory.mkdir(parents=True, exist_ok=True)
    try:
        # Reserve the ID before starting inference so a restart cannot replay it.
        with (directory / job_id).open("xb"):
            return True
    except FileExistsError:
        return False


def read_take(path: Path, *, published_name: str | None = None) -> dict[str, str | int | float] | None:
    try:
        if path.is_symlink():
            return None
        with path.open("rb") as file, wave.open(file, "rb") as audio:
            frames, rate = audio.getnframes(), audio.getframerate()
            if not frames or not rate or audio.getnchannels() != 1 or audio.getsampwidth() != 2:
                return None
            # A truncated file can still have a readable header and frame count.
            audio.setpos(frames - 1)
            if len(audio.readframes(1)) != 2:
                return None
            created_at = os.fstat(file.fileno()).st_mtime_ns // 1_000_000
    except (FileNotFoundError, IsADirectoryError, ValueError, EOFError, wave.Error):
        return None
    name = published_name or path.name
    return {"name": name, "url": f"/outputs/{name}", "sampleRate": rate, "duration": frames / rate, "createdAt": created_at}
