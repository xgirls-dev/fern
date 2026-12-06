"""Pinned installer for Fern's recommended chat models."""
from __future__ import annotations

import hashlib
import http.client
import io
import json
import math
import os
import re
import shutil
import socket
import sys
import time
import urllib.error
import urllib.request
from contextlib import contextmanager, nullcontext
from pathlib import Path, PurePosixPath
from threading import Event
from typing import Callable

import qwen4_openvino
from text_model_registry import REQUIRED_FILES, inspect_model

CATALOG_PATH = Path(__file__).with_name("text_model_catalog.json")
DEFAULT_MODEL_ID = "qwen3-4b-instruct-2507"
REQUIRED_MODEL_FILES = (
    "config.json",
    "generation_config.json",
    "openvino_model.bin",
    "openvino_model.xml",
    "tokenizer.json",
    "tokenizer_config.json",
    "vocab.json",
)
MINIMUM_FREE_BYTES = 512 * 1024 * 1024
INSTALL_MARKER = ".fern-text-model.json"
PREPARING_MODEL_FILES = "Preparing downloaded model files…"
WAITING_FOR_MODEL_FILES = "Waiting for Windows to release model files…"
# MoveFileEx can report access denied, a sharing or lock violation, or an open memory mapping.
_WINDOWS_REPLACE_RETRY_ERRORS = frozenset({5, 32, 33, 1224})


class TextModelDownloadPaused(Exception):
    pass


class TextModelDownloadPause(Event):
    """Enable cancellable reads for an interactive model download."""

    def bind_response(self, connection: socket.socket, *args, **kwargs) -> http.client.HTTPResponse:
        check_download_pause(self)
        return http.client.HTTPResponse(_PausableDownloadReader(connection, self), *args, **kwargs)


class _PausableDownloadReader(io.RawIOBase):
    def __init__(self, connection: socket.socket, pause: TextModelDownloadPause) -> None:
        self.connection = connection
        self.pause = pause
        self.timeout = connection.gettimeout()
        connection.settimeout(0.05 if self.timeout is None else min(0.05, self.timeout))
        # Keep the underlying socket alive when urllib hands it to the response.
        self.lifetime = connection.makefile("rb", buffering=0)

    def makefile(self, _mode: str) -> io.BufferedReader:
        return io.BufferedReader(self)

    def readable(self) -> bool:
        return True

    def fileno(self) -> int:
        return self.connection.fileno()

    def readinto(self, buffer) -> int:
        deadline = time.monotonic() + self.timeout if self.timeout is not None else None
        while True:
            check_download_pause(self.pause)
            try:
                return self.connection.recv_into(buffer)
            except TimeoutError:
                # Keep polling the same socket. A timed-out socket.makefile reader cannot be reused.
                if deadline is not None and time.monotonic() >= deadline:
                    raise

    def close(self) -> None:
        try:
            if hasattr(self, "lifetime"):
                self.lifetime.close()
        finally:
            super().close()


class _DownloadResponseHandler:
    """Keep the original connection, including across redirects and proxies."""

    def __init__(self, pause: TextModelDownloadPause) -> None:
        super().__init__()
        self.pause = pause

    def do_open(self, http_class, request, **connection_args):
        def make_connection(*args, **kwargs):
            connection = http_class(*args, **kwargs)
            connection.response_class = self.pause.bind_response
            return connection

        return super().do_open(make_connection, request, **connection_args)


class _PausableHTTPHandler(_DownloadResponseHandler, urllib.request.HTTPHandler):
    pass


class _PausableHTTPSHandler(_DownloadResponseHandler, urllib.request.HTTPSHandler):
    pass


class ModelInstallTimings:
    """Accumulate backend timings for one text model install or repair."""

    def __init__(self) -> None:
        self.started_ns = time.perf_counter_ns()
        self.downloaded_bytes = 0
        self.transfer_total_bytes = 0
        self.transfer_file_bytes: dict[str, int] = {}
        self.durations_ns = dict.fromkeys((
            "unloadMs", "requestMs", "readMs", "writeMs", "checksumMs", "prepareMs", "publishMs", "registrationMs",
        ), 0)

    @contextmanager
    def measure(self, stage: str):
        started = time.perf_counter_ns()
        try:
            yield
        finally:
            self.durations_ns[stage] += time.perf_counter_ns() - started

    def snapshot(self) -> dict[str, int]:
        return {
            "elapsedMs": round((time.perf_counter_ns() - self.started_ns) / 1_000_000),
            "downloadedBytes": self.downloaded_bytes,
            **{stage: round(duration / 1_000_000) for stage, duration in self.durations_ns.items()},
        }

    def transfer_progress(self) -> dict[str, int] | None:
        if not self.transfer_total_bytes:
            return None
        return {"receivedBytes": sum(self.transfer_file_bytes.values()), "totalBytes": self.transfer_total_bytes}


def _measure(timings: ModelInstallTimings | None, stage: str):
    return timings.measure(stage) if timings is not None else nullcontext()


def check_download_pause(pause: Event | None) -> None:
    if pause is not None and pause.is_set():
        raise TextModelDownloadPaused()


def _publish_repaired_files(
    stage: Path, folder: Path, files: set[str], progress: Callable[[str], None],
) -> None:
    delays = iter((0.05, 0.1, 0.2, 0.4, 0.8, 1.0))
    waiting = False
    # Share one retry budget across all files and publish the marker last.
    for name in (*sorted(files), INSTALL_MARKER):
        while True:
            try:
                os.replace(stage / name, folder / name)
                break
            except OSError as error:
                if getattr(error, "winerror", None) not in _WINDOWS_REPLACE_RETRY_ERRORS:
                    raise
                delay = next(delays, None)
                if delay is None:
                    raise
                if not waiting:
                    progress(WAITING_FOR_MODEL_FILES)
                    waiting = True
                time.sleep(delay)


def catalog() -> dict:
    data = json.loads(CATALOG_PATH.read_text(encoding="utf-8"))
    if not isinstance(data, dict) or DEFAULT_MODEL_ID not in data:
        raise RuntimeError("Fern's recommended text model catalog is invalid.")
    return data


def available_on_platform(spec: dict) -> bool:
    platforms = spec.get("platforms")
    return (platforms is None or sys.platform in platforms) and (
        spec.get("format") != qwen4_openvino.FORMAT or qwen4_openvino.supported()
    )


def model_spec(model_id: str) -> dict:
    spec = catalog().get(model_id)
    if not isinstance(spec, dict):
        raise ValueError("Choose a supported recommended text model.")
    if not re.fullmatch(r"[\w.-]+/[\w.-]+", spec.get("repo", "")):
        raise ValueError("The text model repository ID is invalid.")
    if not re.fullmatch(r"[a-f0-9]{40}", spec.get("revision", "")):
        raise RuntimeError("The text model revision is not pinned.")
    folder = PurePosixPath(spec.get("folder", ""))
    if folder.is_absolute() or len(folder.parts) != 1 or folder.name in ("", ".", ".."):
        raise ValueError("The text model install directory is invalid.")
    seen = set()
    for file in spec.get("files", []):
        path = PurePosixPath(file.get("path", ""))
        if path.is_absolute() or ".." in path.parts or "\\" in file.get("path", "") or path.as_posix() != file.get("path"):
            raise ValueError("The text model manifest contains an invalid path.")
        if file["path"] in seen or not isinstance(file.get("size"), int) or file["size"] <= 0:
            raise ValueError("The text model manifest contains a duplicate or invalid file.")
        algorithm = file.get("algorithm")
        expected_length = 64 if algorithm == "sha256" else 40 if algorithm == "git-sha1" else 0
        if not expected_length or not re.fullmatch(rf"[a-f0-9]{{{expected_length}}}", file.get("digest", "")):
            raise ValueError("The text model manifest contains an invalid checksum.")
        seen.add(file["path"])
    required = qwen4_openvino.REQUIRED_FILES if spec.get("format") == qwen4_openvino.FORMAT else REQUIRED_MODEL_FILES
    if spec.get("format") == "gguf":
        model = spec.get("modelFile")
        projector = spec.get("projectorFile")
        required = (model,) if projector is None else (model, projector)
        if any(not isinstance(filename, str) or not filename.endswith(".gguf")
               or PurePosixPath(filename).name != filename for filename in required):
            raise ValueError("The GGUF catalog must specify a valid model file and any companion projector file.")
        if model == projector:
            raise ValueError("The model and projector must be separate GGUF files.")
    if not set(required).issubset(seen):
        raise ValueError("The text model manifest is missing required files.")
    return spec


def model_download_free_bytes(root: Path) -> int | None:
    # A fresh profile may not have created the model directory yet.
    for path in (root, *root.parents):
        try:
            return shutil.disk_usage(path).free
        except FileNotFoundError:
            continue
        except OSError:
            return None
    return None


def model_download_details(
    spec: dict, *, root: Path | None = None, free_bytes: int | None = None,
) -> dict[str, int | list[str]]:
    files = spec["files"]
    size = sum(file["size"] for file in files)
    reserve = MINIMUM_FREE_BYTES
    if spec.get("format") == qwen4_openvino.FORMAT and (
        root is None or not qwen4_openvino.installed_runtime(qwen4_openvino.runtime_root(root))
    ):
        reserve += qwen4_openvino.RUNTIME_RESERVE_BYTES
    minimum_free = size + reserve
    details: dict[str, int | list[str]] = {"bytes": size, "minimumFreeBytes": minimum_free}
    # Resume and repair determine the remaining requirement after checking hashes.
    if (root is not None and free_bytes is not None and free_bytes < minimum_free
            and not (root / spec["folder"]).exists() and not has_partial_download(root, spec)):
        details["spaceShortfallBytes"] = minimum_free - free_bytes
    if devices := spec.get("recommendedDevices"):
        details["recommendedDevices"] = devices
    projector = next((file for file in files if file["path"] == spec.get("projectorFile")), None)
    if projector:
        details["projectorBytes"] = projector["size"]
    return details


def model_files(folder: Path, spec: dict) -> tuple[Path, Path | None]:
    if spec.get("format") == "gguf":
        projector = spec.get("projectorFile")
        return folder / spec["modelFile"], folder / projector if projector else None
    return folder, None


def _managed_install_marker(folder: Path, main: Path, model_id: str, spec: dict) -> dict | None:
    marker = folder / INSTALL_MARKER
    try:
        if (folder.resolve() != folder or main.resolve() != main
                or marker.resolve() != marker or not marker.is_file()):
            return None
        metadata = json.loads(marker.read_text(encoding="utf-8"))
    except (OSError, ValueError, RuntimeError):
        return None
    if (isinstance(metadata, dict) and metadata.get("modelId") == model_id
            and metadata.get("verifiedChecksums") is True
            and all(metadata.get(key) == spec[key] for key in ("repo", "format"))
            and isinstance(metadata.get("revision"), str) and re.fullmatch(r"[a-f0-9]{40}", metadata["revision"])):
        return metadata
    return None


def managed_download_id(root: Path, model: dict, specs: dict) -> str | None:
    for model_id, spec in specs.items():
        folder = root / spec["folder"]
        main, _ = model_files(folder, spec)
        if folder.parent != root or Path(model["path"]) != main:
            continue
        metadata = _managed_install_marker(folder, main, model_id, spec)
        if metadata is not None and metadata["revision"] == spec["revision"]:
            return model_id
    return None


def check_install_destination(root: Path, model_id: str, spec: dict) -> dict | None:
    folder = root / spec["folder"]
    if folder.parent != root:
        raise ValueError("Invalid text model installation path.")
    main, _ = model_files(folder, spec)
    metadata = _managed_install_marker(folder, main, model_id, spec)
    if metadata is not None:
        return metadata
    if folder.is_symlink() or (folder.exists() and (not folder.is_dir() or next(folder.iterdir(), None) is not None)):
        raise ValueError(f"The download folder “{folder.name}” already contains local files. Import the existing model or move its folder and retry.")
    return None


def model_package_files(spec: dict) -> set[str]:
    names = {file["path"] for file in spec["files"]}
    if spec["format"] not in ("gguf", qwen4_openvino.FORMAT):
        names.update(REQUIRED_FILES)
    return names


def check_package_paths(folder: Path, names: set[str]) -> None:
    for name in names:
        target = folder / name
        if (not target.is_relative_to(folder) or target.resolve() != target
                or target.is_symlink() or (target.exists() and not target.is_file())):
            raise ValueError("A download file was moved or replaced. Restore its location or unlink the model.")


def remove_download(root: Path, model: dict, models: list[dict], unregister: Callable[[str], None]) -> None:
    catalog_id = managed_download_id(root, model, catalog())
    if catalog_id is None:
        raise ValueError("Fern could not verify this download. You can unlink the model and keep its files.")
    spec = model_spec(catalog_id)
    folder = root / spec["folder"]
    with model_install_lock(root, spec):
        if not managed_download_id(root, model, {catalog_id: spec}):
            raise ValueError("The download changed on disk. Refresh Models and try again.")
        for entry in models:
            if entry["id"] == model["id"]:
                continue
            references = (entry.get("path"), entry.get("projectorPath"))
            if any(path and Path(path).resolve().is_relative_to(folder) for path in references):
                raise ValueError(f'“{entry["name"]}” uses files in this download. Unlink that model first.')
        filenames = model_package_files(spec)
        check_package_paths(folder, filenames)
        for name in sorted(filenames):
            try:
                (folder / name).unlink(missing_ok=True)
            except OSError as error:
                raise ValueError(f"Could not delete {Path(name).name}. Close any app using it and retry.") from error
        unregister(model["id"])
        try:
            (folder / INSTALL_MARKER).unlink(missing_ok=True)
            folder.rmdir()
        except OSError:
            # The download is gone. Preserve any other files in its folder.
            pass


def has_partial_download(root: Path, spec: dict) -> bool:
    stage = root / (spec["folder"] + ".download")
    try:
        if stage.is_dir():
            for file in spec["files"]:
                target = stage / file["path"]
                partial = target.with_name(target.name + ".part")
                if target.is_file() or partial.is_file() and partial.stat().st_size > 0:
                    return True
    except OSError:
        pass
    return False


def digest(path: Path, file: dict, pause: Event | None = None) -> str:
    algorithm = file["algorithm"]
    hasher = hashlib.sha256() if algorithm == "sha256" else hashlib.sha1()
    if algorithm == "git-sha1":
        hasher.update(f"blob {file['size']}\0".encode("ascii"))
    with path.open("rb") as stream:
        for block in iter(lambda: stream.read(4 * 1024 * 1024), b""):
            check_download_pause(pause)
            hasher.update(block)
    return hasher.hexdigest()


def verified(path: Path, file: dict, pause: Event | None = None, *,
             timings: ModelInstallTimings | None = None) -> bool:
    check_download_pause(pause)
    try:
        if not path.is_file() or path.stat().st_size != file["size"]:
            return False
        with _measure(timings, "checksumMs"):
            return digest(path, file, pause) == file["digest"]
    except OSError:
        return False


def _open_model_response(request: urllib.request.Request, pause: Event | None):
    if isinstance(pause, TextModelDownloadPause):
        opener = urllib.request.build_opener(_PausableHTTPHandler(pause), _PausableHTTPSHandler(pause))
        return opener.open(request, timeout=10)
    return urllib.request.urlopen(request, timeout=10 if pause is not None else 90)


@contextmanager
def _download_response(request: urllib.request.Request, name: str, pause: Event | None,
                       timings: ModelInstallTimings | None):
    try:
        with _measure(timings, "requestMs"):
            response = _open_model_response(request, pause)
    except (OSError, http.client.HTTPException) as error:
        check_download_pause(pause)
        raise RuntimeError(f"Could not download {name}: {error}. Retry to resume.") from error
    with response:
        yield response


def download_file(url: str, target: Path, file: dict, progress: Callable[[str], None], *,
                  pause: Event | None = None, timings: ModelInstallTimings | None = None) -> None:
    check_download_pause(pause)
    target.parent.mkdir(parents=True, exist_ok=True)
    partial = target.with_name(target.name + ".part")
    if verified(target, file, pause, timings=timings):
        return
    if target.exists():
        target.unlink()
    offset = partial.stat().st_size if partial.is_file() else 0
    if offset > file["size"]:
        partial.unlink()
        offset = 0
    if offset == file["size"]:
        if verified(partial, file, pause, timings=timings):
            os.replace(partial, target)
            return
        partial.unlink()
        offset = 0
    if timings is not None:
        timings.transfer_file_bytes[file["path"]] = offset
    headers = {"User-Agent": "Fern-Text-Model-Installer/1", "Accept-Encoding": "identity"}
    if offset:
        headers["Range"] = f"bytes={offset}-"
    request = urllib.request.Request(url, headers=headers)
    with _download_response(request, file["path"], pause, timings) as response:
        check_download_pause(pause)
        status = response.getcode()
        if status == 200:
            offset = 0
        elif status == 206:
            content_range = response.headers.get("Content-Range", "")
            match = re.fullmatch(r"bytes (\d+)-(\d+)/(\d+)", content_range)
            if not match or int(match.group(1)) != offset or int(match.group(3)) != file["size"]:
                raise RuntimeError("Hugging Face returned an invalid or incomplete download range. Retry the download.")
        else:
            raise RuntimeError(f"Unexpected download response for {file['path']}: HTTP {status}.")
        downloaded = offset
        if timings is not None:
            timings.transfer_file_bytes[file["path"]] = downloaded
        last_update = 0.0
        with partial.open("ab" if offset else "wb") as stream:
            read = response.read1 if pause is not None else response.read
            while True:
                check_download_pause(pause)
                try:
                    with _measure(timings, "readMs"):
                        block = read(1024 * 1024)
                except (OSError, http.client.HTTPException) as error:
                    if pause is None:
                        raise
                    check_download_pause(pause)
                    raise RuntimeError(f"Download of {file['path']} was interrupted. Retry to resume.") from error
                if not block:
                    break
                downloaded += len(block)
                if downloaded > file["size"]:
                    raise RuntimeError(f"Download exceeded the expected size for {file['path']}.")
                with _measure(timings, "writeMs"):
                    stream.write(block)
                if timings is not None:
                    timings.downloaded_bytes += len(block)
                    timings.transfer_file_bytes[file["path"]] = downloaded
                now = time.monotonic()
                if now - last_update >= 1.5:
                    progress(f"Downloading {file['path']}…")
                    last_update = now
    check_download_pause(pause)
    if partial.stat().st_size != file["size"]:
        raise RuntimeError(f"Download of {file['path']} was interrupted. Retry to resume.")
    progress(f"Verifying {file['path']}…")
    if not verified(partial, file, pause, timings=timings):
        partial.unlink(missing_ok=True)
        if timings is not None:
            timings.transfer_file_bytes[file["path"]] = 0
        raise RuntimeError(f"Checksum verification failed for {file['path']}. Retry the download.")
    os.replace(partial, target)


def convert_tokenizers(folder: Path, progress: Callable[[str], None]) -> None:
    progress("Converting the tokenizer and detokenizer for Fern…")
    try:
        import openvino as ov
        import openvino_tokenizers
        from transformers import AutoTokenizer
    except Exception as error:
        raise RuntimeError(f"Tokenizer conversion dependencies are unavailable: {error}") from error
    try:
        tokenizer = AutoTokenizer.from_pretrained(str(folder), local_files_only=True, trust_remote_code=False)
        if not getattr(tokenizer, "chat_template", None):
            raise ValueError("The export does not include a chat template.")
        tokenizer_model, detokenizer_model = openvino_tokenizers.convert_tokenizer(tokenizer, with_detokenizer=True)
        ov.serialize(tokenizer_model, str(folder / "openvino_tokenizer.xml"), str(folder / "openvino_tokenizer.bin"))
        ov.serialize(detokenizer_model, str(folder / "openvino_detokenizer.xml"), str(folder / "openvino_detokenizer.bin"))
        tokenizer_config_path = folder / "tokenizer_config.json"
        config = json.loads(tokenizer_config_path.read_text(encoding="utf-8-sig"))
        if not config.get("chat_template"):
            config["chat_template"] = tokenizer.chat_template
        tokenizer_config_path.write_text(json.dumps(config, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    except Exception as error:
        raise RuntimeError(f"Could not prepare this export's tokenizer for OpenVINO GenAI: {error}") from error


def _install_model(model_id: str, model_root: str | Path, progress: Callable[[str], None], *,
                   pause: Event | None = None, repair: bool = False,
                   timings: ModelInstallTimings | None = None,
                   before_publish: Callable[[Path], None] | None = None) -> Path:
    check_download_pause(pause)
    spec = model_spec(model_id)
    root = Path(model_root).resolve()
    root.mkdir(parents=True, exist_ok=True)
    folder = root / spec["folder"]
    stage = root / (spec["folder"] + ".download")
    if folder.parent != root or stage.parent != root:
        raise ValueError("Invalid text model installation path.")
    files = spec["files"]
    gguf = spec["format"] == "gguf"
    vlm = spec["format"] == qwen4_openvino.FORMAT
    preconverted = gguf or vlm
    runtime_root = qwen4_openvino.runtime_root(root) if vlm else None
    reused = set()
    names = model_package_files(spec)
    stage_names = names | {f"{item['path']}.part" for item in files} | {INSTALL_MARKER}
    if repair:
        model, _ = model_files(folder, spec)
        if not managed_download_id(root, {"path": str(model)}, {model_id: spec}):
            raise ValueError("Fern can repair only its own verified downloads. Import a replacement for linked files.")
        check_package_paths(folder, names)
        check_package_paths(stage, stage_names)
        progress("Checking downloaded files…")
        if preconverted:
            reused = {item["path"] for item in files if verified(folder / item["path"], item, pause, timings=timings)}
    else:
        current = check_install_destination(root, model_id, spec)
        if current is not None and current["revision"] == spec["revision"]:
            try:
                model, projector = model_files(folder, spec)
                with _measure(timings, "prepareMs"):
                    inspect_model(model, projector_path=projector)
                if preconverted and any((folder / item["path"]).stat().st_size != item["size"] for item in files):
                    raise ValueError("An installed model file has an unexpected length.")
                if runtime_root is not None:
                    qwen4_openvino.ensure_runtime(runtime_root, progress, lambda: check_download_pause(pause))
                progress(PREPARING_MODEL_FILES)
                progress("Recommended text model is already installed.")
                return folder
            except (OSError, ValueError):
                pass
        check_package_paths(stage, stage_names)
    stage.mkdir(exist_ok=True)
    needed = [
        item for item in files
        if item["path"] not in reused and not verified(stage / item["path"], item, pause, timings=timings)
    ]
    bytes_on_disk = {item["path"]: item["size"] for item in files}
    required_missing = 0
    for item in needed:
        target = stage / item["path"]
        partial = target.with_name(target.name + ".part")
        length = partial.stat().st_size if partial.is_file() else 0
        bytes_on_disk[item["path"]] = length if length <= item["size"] else 0
        required_missing += max(0, item["size"] - length)
    required_free = required_missing + (MINIMUM_FREE_BYTES if not repair or needed or not preconverted else 0)
    if runtime_root is not None and not qwen4_openvino.installed_runtime(runtime_root):
        required_free += qwen4_openvino.RUNTIME_RESERVE_BYTES
    if shutil.disk_usage(root).free < required_free:
        needed_gb = math.ceil(required_free / 10_000_000) / 100
        action = "repairing" if repair else "installing"
        raise RuntimeError(f"Free at least {needed_gb:.2f} GB before {action} this text model.")
    if runtime_root is not None:
        qwen4_openvino.ensure_runtime(runtime_root, progress, lambda: check_download_pause(pause))
    if timings is not None:
        timings.transfer_total_bytes = sum(item["size"] for item in files)
        timings.transfer_file_bytes = bytes_on_disk
    if repair:
        if needed:
            progress(f"Repairing {spec['name']}…")
    else:
        action = "Resuming" if has_partial_download(root, spec) else "Downloading"
        progress(f"{action} {spec['name']} from {spec['repo']} · {sum(file['size'] for file in files) / 1e9:.2f} GB.")
    for file in needed:
        target = stage / file["path"]
        partial = target.with_name(target.name + ".part")
        source = folder / file["path"]
        if repair and not preconverted and not partial.exists() and verified(source, file, pause, timings=timings):
            progress(f"Reusing {source.name}…")
            with source.open("rb") as reader, partial.open("wb") as writer:
                while block := reader.read(4 * 1024 * 1024):
                    check_download_pause(pause)
                    writer.write(block)
        url = f"https://huggingface.co/{spec['repo']}/resolve/{spec['revision']}/{file['path']}"
        download_file(url, target, file, progress, pause=pause, timings=timings)
        if timings is not None:
            timings.transfer_file_bytes[file["path"]] = file["size"]
    check_download_pause(pause)
    progress(PREPARING_MODEL_FILES)
    model, projector = model_files(stage, spec)
    if gguf:
        if spec["modelFile"] in reused:
            model = folder / spec["modelFile"]
        if projector is not None and projector.name in reused:
            projector = folder / projector.name
    try:
        with _measure(timings, "prepareMs"):
            if not preconverted:
                convert_tokenizers(stage, progress)
            if vlm:
                inspect_model(model, verified_files={name: folder / name for name in reused})
            else:
                inspect_model(model, projector_path=projector)
    except ValueError as error:
        raise RuntimeError(f"The downloaded export failed Fern's model validation: {error}") from error
    metadata = {
        "modelId": model_id,
        "name": spec["name"],
        "repo": spec["repo"],
        "revision": spec["revision"],
        "format": spec["format"],
        "tokenizersConvertedByFern": not preconverted,
        "verifiedChecksums": True,
    }
    with _measure(timings, "publishMs"):
        (stage / INSTALL_MARKER).write_text(json.dumps(metadata, indent=2) + "\n", encoding="utf-8")
    if repair:
        replacements = names - reused
        if before_publish is not None and replacements:
            before_publish(folder)
        try:
            with _measure(timings, "publishMs"):
                _publish_repaired_files(stage, folder, replacements, progress)
        except OSError as error:
            raise RuntimeError("Fern could not replace the files. Close any other app using the model and retry.") from error
        for name in reused | {f"{item['path']}.part" for item in files}:
            try:
                (stage / name).unlink(missing_ok=True)
            except OSError:
                pass
        progress("Model files repaired and verified.")
        return folder
    if before_publish is not None:
        check_install_destination(root, model_id, spec)
        before_publish(folder)
    with _measure(timings, "publishMs"):
        check_install_destination(root, model_id, spec)
        previous = None
        if folder.exists():
            previous = root / (spec["folder"] + f".previous-{time.time_ns()}")
            os.replace(folder, previous)
        try:
            os.replace(stage, folder)
        except BaseException:
            if previous is not None:
                os.replace(previous, folder)
            raise
    progress("Recommended text model installed and verified.")
    return folder


def install_model(model_id: str, model_root: str | Path, progress: Callable[[str], None] = print, *,
                  pause: Event | None = None, repair: bool = False,
                  timings: ModelInstallTimings | None = None,
                  before_publish: Callable[[Path], None] | None = None) -> Path:
    check_download_pause(pause)
    spec = model_spec(model_id)
    root = Path(model_root).resolve()
    root.mkdir(parents=True, exist_ok=True)
    with model_install_lock(root, spec):
        return _install_model(model_id, root, progress, pause=pause, repair=repair,
                              timings=timings, before_publish=before_publish)


@contextmanager
def model_install_lock(root: Path, spec: dict):
    lock_path = root / (spec["folder"] + ".install.lock")
    with lock_path.open("a+b") as lock_file:
        lock_file.seek(0, os.SEEK_END)
        if lock_file.tell() == 0:
            lock_file.write(b"0")
            lock_file.flush()
        try:
            if sys.platform == "win32":
                import msvcrt
                lock_file.seek(0)
                msvcrt.locking(lock_file.fileno(), msvcrt.LK_NBLCK, 1)
            else:
                import fcntl
                fcntl.flock(lock_file.fileno(), fcntl.LOCK_EX | fcntl.LOCK_NB)
        except (OSError, ImportError) as error:
            raise RuntimeError("Another Fern process is already changing this text model.") from error
        try:
            yield
        finally:
            if sys.platform == "win32":
                import msvcrt
                lock_file.seek(0)
                msvcrt.locking(lock_file.fileno(), msvcrt.LK_UNLCK, 1)
            else:
                import fcntl
                fcntl.flock(lock_file.fileno(), fcntl.LOCK_UN)


def installed_model(model_id: str, model_root: str | Path) -> bool:
    spec = model_spec(model_id)
    folder = Path(model_root).resolve() / spec["folder"]
    try:
        metadata = json.loads((folder / INSTALL_MARKER).read_text(encoding="utf-8"))
        if spec.get("format") in ("gguf", qwen4_openvino.FORMAT):
            return metadata.get("modelId") == model_id and metadata.get("revision") == spec["revision"] and all(
                (folder / file["path"]).stat().st_size == file["size"] for file in spec["files"]
            )
        return metadata.get("modelId") == model_id and metadata.get("revision") == spec["revision"] and all(
            (folder / name).is_file() and (folder / name).stat().st_size > 0
            for name in REQUIRED_MODEL_FILES + (
                "openvino_tokenizer.xml", "openvino_tokenizer.bin",
                "openvino_detokenizer.xml", "openvino_detokenizer.bin",
            )
        )
    except (OSError, ValueError, json.JSONDecodeError):
        return False
