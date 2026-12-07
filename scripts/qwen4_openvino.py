"""Isolated OpenVINO GenAI runtime for the official Qwen4 OpenVINO export."""
from __future__ import annotations

import hashlib
import json
import os
import platform
import shutil
import subprocess
import sys
import tempfile
import time
import urllib.request
import zipfile
from collections.abc import Callable
from pathlib import Path, PurePosixPath

from text_runtime_errors import TextRuntimeMissingError

FORMAT = "openvino-vlm"
MODEL_TYPES = frozenset(("qwen4_exp", "qwen4_moe"))
RUNTIME_REVISION = "20261203"
RUNTIME_RESERVE_BYTES = 768 * 1024 * 1024
PLATFORM_REASON = "Qwen4 OpenVINO requires Fern with Python 3.12 on Windows or Linux x86-64."
REQUIRED_FILES = (
    "config.json", "chat_template.jinja", "tokenizer_config.json", "preprocessor_config.json",
    "processor_config.json", "openvino_language_model.xml", "openvino_language_model.bin",
    "openvino_text_embeddings_model.xml", "openvino_text_embeddings_model.bin",
    "openvino_ngram_embeddings_model.xml", "openvino_ngram_embeddings_model.bin",
    "openvino_vision_embeddings_model.xml", "openvino_vision_embeddings_model.bin",
    "openvino_vision_embeddings_pos_model.xml", "openvino_vision_embeddings_pos_model.bin",
    "openvino_vision_embeddings_merger_model.xml", "openvino_vision_embeddings_merger_model.bin",
    "openvino_tokenizer.xml", "openvino_tokenizer.bin", "openvino_detokenizer.xml", "openvino_detokenizer.bin",
)
_WHEEL_ROOT = "https://storage.openvinotoolkit.org/wheels/nightly"
_WHEELS = {
    "win32": (
        ("openvino/openvino-2027.0.0.dev20261203-24178-cp312-cp312-win_amd64.whl",
         "f08d0e46887645770668a72097e67ed1f65e2e55562c8482ba643bf079b10da1"),
        ("openvino-genai/openvino_genai-2027.0.0.0.dev20261203-2968-cp312-cp312-win_amd64.whl",
         "0fede57e407b51f9c4e4c6cdd9175b4d44d0b06f5907135dbb0033e564749018"),
        ("openvino-tokenizers/openvino_tokenizers-2027.0.0.0.dev20261203-py3-none-win_amd64.whl",
         "e98c06268cb671299d1992cbb9afb36d79c6d6c69baab2fc9fda5b03b7763629"),
    ),
    "linux": (
        ("openvino/openvino-2027.0.0.dev20261203-24178-cp312-cp312-manylinux_2_28_x86_64.whl",
         "f9ae4c076fb19e06f35ea07eb5895fd0f71500bef9c5de1fe50a5fef5bbfe925"),
        ("openvino-genai/openvino_genai-2027.0.0.0.dev20261203-2968-cp312-cp312-manylinux_2_28_x86_64.whl",
         "99be83abb0fcc375830d89a84a6d8d225039e002c67231bd5a633436cf973504"),
        ("openvino-tokenizers/openvino_tokenizers-2027.0.0.0.dev20261203-py3-none-manylinux_2_28_x86_64.whl",
         "643d8e53fe733918c9df2b509b9abcf5964a248e3a94d1973ad526e9094bee4e"),
    ),
}
_PACKAGES = ("openvino", "openvino_genai", "openvino_tokenizers")


def supported() -> bool:
    return (
        sys.platform in _WHEELS
        and platform.machine().lower() in ("x86_64", "amd64")
        and sys.implementation.cache_tag == "cpython-312"
    )


def runtime_root(text_models: Path | None = None) -> Path:
    if text_models is None:
        root = Path(os.environ.get("FERN_ROOT") or os.environ.get("INTEL_IRIS_ROOT") or Path(__file__).resolve().parents[1])
        text_models = Path(os.environ.get("FERN_TEXT_MODEL_ROOT") or root / "models" / "text")
    return text_models / ".openvino-qwen4" / f"{sys.platform}-{RUNTIME_REVISION}"


def installed_runtime(root: Path) -> Path | None:
    try:
        name = json.loads((root / "ready.json").read_text(encoding="utf-8"))["directory"]
        if not isinstance(name, str) or not name.startswith("runtime-") or Path(name).name != name:
            return None
        directory = root / name
        if directory.resolve() != directory or not all((directory / pkg / "__init__.py").is_file() for pkg in _PACKAGES):
            return None
        return directory
    except (OSError, ValueError, TypeError, KeyError):
        return None


def find_installed_runtime(root: Path) -> Path | None:
    """Return the pinned runtime or any compatible already-working revision on disk."""
    resolved = root.resolve()
    if current := installed_runtime(resolved):
        return current
    parent = resolved.parent
    if not parent.is_dir():
        return None
    prefix = f"{sys.platform}-"
    candidates = sorted(
        (entry for entry in parent.iterdir() if entry.is_dir() and entry.name.startswith(prefix)),
        key=lambda entry: entry.name,
        reverse=True,
    )
    for candidate in candidates:
        if found := installed_runtime(candidate):
            return found
    return None


def _install_wheel(
    relative_url: str, expected_digest: str, target: Path, check_cancel: Callable[[], None],
) -> None:
    # The pinned OpenVINO wheels contain only importable packages and metadata.
    # Extract them into the overlay because packaged Fern may have no pip.
    wheel = target / "package.whl"
    try:
        checksum = hashlib.sha256()
        with urllib.request.urlopen(f"{_WHEEL_ROOT}/{relative_url}", timeout=35) as source, wheel.open("wb") as output:
            while chunk := source.read(1024 * 1024):
                check_cancel()
                checksum.update(chunk)
                output.write(chunk)
        if checksum.hexdigest() != expected_digest:
            raise RuntimeError("The Qwen4 OpenVINO runtime download failed checksum verification.")
        with zipfile.ZipFile(wheel) as archive:
            for entry in archive.infolist():
                name = PurePosixPath(entry.filename)
                if name.is_absolute() or ".." in name.parts or ":" in entry.filename or "\\" in entry.filename:
                    raise RuntimeError("The Qwen4 OpenVINO runtime contains an invalid file path.")
                check_cancel()
                archive.extract(entry, target)
    finally:
        wheel.unlink(missing_ok=True)


def _run_setup(command: list[str], check_cancel: Callable[[], None]) -> None:
    deadline = time.monotonic() + 600
    with subprocess.Popen(
        command, stdout=subprocess.PIPE, stderr=subprocess.STDOUT, text=True,
        encoding="utf-8", errors="replace", creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0),
    ) as process:
        try:
            while True:
                check_cancel()
                if time.monotonic() >= deadline:
                    raise RuntimeError("Qwen4 OpenVINO runtime setup timed out.")
                try:
                    output, _ = process.communicate(timeout=0.25)
                    break
                except subprocess.TimeoutExpired:
                    continue
        except BaseException:
            process.kill()
            process.communicate()
            raise
        if process.returncode:
            lines = output.strip().splitlines()
            raise RuntimeError(lines[-1] if lines else f"Qwen4 runtime setup exited with code {process.returncode}.")


def ensure_runtime(
    root: Path, progress: Callable[[str], None], check_cancel: Callable[[], None] = lambda: None,
    *, allow_download: bool = True, prefer_latest: bool = False,
) -> Path:
    check_cancel()
    if not supported():
        raise RuntimeError(PLATFORM_REASON)
    root = root.resolve()
    if current := (installed_runtime(root) if prefer_latest else find_installed_runtime(root)):
        return current
    if not allow_download:
        raise TextRuntimeMissingError(
            "The Qwen4 OpenVINO runtime is not installed yet. Install it in the model loader before starting a chat."
        )
    root.mkdir(parents=True, exist_ok=True)
    if shutil.disk_usage(root).free < RUNTIME_RESERVE_BYTES:
        raise RuntimeError("Free at least 0.81 GB before setting up the Qwen4 OpenVINO runtime.")
    stage = Path(tempfile.mkdtemp(prefix="runtime-", dir=root))
    published = False
    try:
        wheels = _WHEELS[sys.platform]
        for index, (path, digest) in enumerate(wheels, start=1):
            progress(f"Installing the Qwen4 OpenVINO runtime · {index} of {len(wheels)}…")
            _install_wheel(path, digest, stage, check_cancel)
        progress("Checking the Qwen4 OpenVINO runtime…")
        _run_setup([
            sys.executable, "-c",
            "import sys; sys.path.insert(0, sys.argv[1]); "
            "import openvino as ov; import openvino_genai as genai; import openvino_tokenizers; "
            "assert ov.Core().available_devices and genai.VLMPipeline and genai.ChatHistory",
            str(stage),
        ], check_cancel)
        check_cancel()
        if current := installed_runtime(root):
            return current
        marker = stage.with_suffix(".json")
        try:
            marker.write_text(json.dumps({"directory": stage.name}), encoding="utf-8")
            marker.replace(root / "ready.json")
            published = True
        finally:
            marker.unlink(missing_ok=True)
        return stage
    finally:
        if not published:
            shutil.rmtree(stage, ignore_errors=True)

