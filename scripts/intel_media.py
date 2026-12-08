"""Pinned Fern image and video runtimes for Windows Intel GPUs."""

from __future__ import annotations

import base64
import io
import json
import os
import platform
import re
import shutil
import socket
import subprocess
import sys
import tempfile
import threading
import time
import urllib.error
import urllib.request
import zipfile
from contextlib import ExitStack
from pathlib import Path

from PIL import Image

from custom_image_registry import FAMILIES, MODEL_REGISTRY, is_gguf_id
from memory_budget import available_system_ram_bytes
from model_catalog import INTEL_MEDIA_CATALOG, installed
from sana_sprint_worker import EVENT as SANA_EVENT, PROGRESS as SANA_PROGRESS
from storage_manager import active_cache_workspace
from text_model_download import download_file
from text_runtime_errors import has_memory_failure
from tts_generation_worker import TtsGenerationWorker


RUNTIME = json.loads(Path(__file__).with_name("intel_media_runtime.json").read_text())
BUNDLED_LTX_RUNTIME = Path(__file__).resolve().parent.parent / "ltx-runtime"
WINDOW_FLAG = getattr(subprocess, "CREATE_NO_WINDOW", 0)
PLATFORM_NOTE = "This model requires Fern on Windows x64 and an Intel GPU."
VULKAN_NOTE = "No Intel Vulkan GPU was found. Update the Intel graphics driver, restart Fern, and retry."
VULKAN_CHECKING_NOTE = "Checking the Intel Vulkan driver…"
VULKAN_CHECK_FAILED_NOTE = "Fern could not check the Intel Vulkan driver. Restart Fern and try again."
VULKAN_CHECK_TIMEOUT_SECONDS = 6
GPU_RESIDENCY = re.compile(r"total params memory size = .*?\(VRAM ([\d.]+)MB, RAM ([\d.]+)MB\)")
MODEL_MANAGER_RESIDENCY = re.compile(
    r"model manager prepared params backend buffers \(\s*([\d.]+)\s*MB,.*?,\s*(VRAM|RAM)\)\s+on\s+(\S+)",
    re.IGNORECASE,
)
FLAGS = {
    "diffusion": "--diffusion-model", "llm": "--llm", "t5": "--t5xxl",
    "vae": "--vae", "tae": "--tae", "tokenizer": "--tokenizer",
    "checkpoint": "--model", "clip_l": "--clip_l", "clip_g": "--clip_g",
    "audio_vae": "--audio-vae", "embeddings_connectors": "--embeddings-connectors",
}
VIDEO_ID = "wan22-turbo"
LTX_VIDEO_ID = "ltx23-distilled"
VIDEO_IDS = (VIDEO_ID, LTX_VIDEO_ID)
Z_IMAGE_ID = "z-image-turbo"
# Catalog models whose runtime accepts user LoRAs stacked on top of any bundled adapter.
USER_LORA_MODELS = (Z_IMAGE_ID, "moss-hades", "kromoss-opd-dmd2")
EDIT_ADDON_NOTE = "Download the image-edit add-on for {label} in Models to edit with reference images."
SANA_RUNTIME_RESERVE_BYTES = 4 * 1024**3
# The verified B390 LTX runs reached 22.4 GiB of private process memory at HD.
LTX_VULKAN_ENCODER_FREE_RAM = 32 * 1024**3
# The B390's Vulkan audio decoder passed 121 frames at 24 fps and failed at 145.
LTX_B390_CPU_AUDIO_FRAMES = 145
LTX_CPU_AUDIO_ENV = "FERN_LTX_AUDIO_VAE_CPU"
INTEL_ARC_B390 = re.compile(r"\bArc\b.*\bB390\b", re.IGNORECASE)
LTX_VULKAN_ENCODER_FAILURE = re.compile(r"\b(?:VK_ERROR_DEVICE_LOST|ErrorDeviceLost|failed to allocate)\b", re.IGNORECASE)
SAMPLING_STEP = re.compile(r"(?:\|\s*|\bstep\s+)(\d+)\s*/\s*(\d+)(?=\s)", re.IGNORECASE)
DECODE_TILE_COUNT = re.compile(r"\bprocessing (\d+) tiles?\b")
DECODE_TILE_STEP = re.compile(r"\|[ =>]+\|\s*(\d+)\s*/\s*(\d+)(?=\s)")
BACKEND_DEADLOCK = re.compile(r"^\[E\].*backend cleanup failed:.*resource deadlock would occur", re.IGNORECASE)


def uses_intel_media(model):
    return model in INTEL_MEDIA_CATALOG or is_gguf_id(model)


def supported():
    return sys.platform == "win32" and platform.machine().lower() in {"amd64", "x86_64"}


def check_cancel(event):
    if event.is_set():
        raise InterruptedError("Generation or setup stopped.")


def stop_process(process):
    if process and process.poll() is None:
        process.terminate()
        try:
            process.wait(timeout=3)
        except subprocess.TimeoutExpired:
            process.kill()
            process.wait(timeout=3)


class IntelRuntimeExit(RuntimeError):
    def __init__(self, code, output, *, cleanup_timed_out=False):
        self.output = output
        self.cleanup_timed_out = cleanup_timed_out
        lines = output.strip().splitlines()
        errors = [line for line in lines if line.startswith(("[E]", SANA_EVENT, "ERROR:"))]
        self.cleanup_only = bool(errors) and all(BACKEND_DEADLOCK.match(line) for line in errors)
        self.actionable = [line for line in errors if not BACKEND_DEADLOCK.match(line)]
        detail = (self.actionable or errors or lines or [""])[-1][-480:]
        super().__init__(f"Intel GPU runtime exited with code {code}. {detail}".strip())


def run_process(command, event, log_path, *, cwd, env=None, timeout=600, update=None, cleanup_grace=None):
    check_cancel(event)
    cleanup_timed_out = False
    cleanup_deadline = None
    with log_path.open("wb") as output:
        process = subprocess.Popen(
            command, cwd=cwd, env=env, stdout=output, stderr=subprocess.STDOUT,
            creationflags=WINDOW_FLAG,
        )
        try:
            deadline = None if timeout is None else time.monotonic() + timeout
            while process.poll() is None:
                if event.wait(0.2):
                    check_cancel(event)
                now = time.monotonic()
                if deadline is not None and now > deadline:
                    raise RuntimeError("The Intel GPU runtime timed out. Retry the operation.")
                finalized = update(log_path) if update else False
                if cleanup_deadline is not None and now >= cleanup_deadline:
                    cleanup_timed_out = process.poll() is None
                    break
                if finalized and cleanup_grace is not None and cleanup_deadline is None:
                    cleanup_deadline = now + cleanup_grace
        finally:
            stop_process(process)
    check_cancel(event)
    if update:
        update(log_path)
    result = log_path.read_text(encoding="utf-8", errors="replace")
    if process.returncode or cleanup_timed_out:
        raise IntelRuntimeExit(process.returncode, result, cleanup_timed_out=cleanup_timed_out)
    return result


_VULKAN_DEVICE_CACHE_LOCK = threading.Lock()
_VULKAN_DEVICE_CACHE: dict[tuple[str, int, int], tuple[str, str]] = {}


def intel_vulkan_device(executable):
    exe_path = Path(executable)
    cache_key: tuple[str, int, int] | None = None
    try:
        st = exe_path.stat()
        cache_key = (str(exe_path.resolve()), st.st_mtime_ns, st.st_size)
        with _VULKAN_DEVICE_CACHE_LOCK:
            cached = _VULKAN_DEVICE_CACHE.get(cache_key)
            if cached is not None:
                return cached
    except OSError:
        pass
    try:
        result = subprocess.run(
            [str(executable), "--list-devices"], cwd=executable.parent, capture_output=True,
            text=True, encoding="utf-8", errors="replace", timeout=25, creationflags=WINDOW_FLAG,
        )
    except (OSError, subprocess.TimeoutExpired) as error:
        raise RuntimeError(VULKAN_NOTE) from error
    match = re.search(r"^\s*(Vulkan\d+)[\s:]+(Intel\b[^\r\n]*)", result.stdout, re.I | re.M)
    if not match and result.stderr:
        match = re.search(r"^\s*(Vulkan\d+)[\s:]+(Intel\b[^\r\n]*)", result.stderr, re.I | re.M)
    if not match or result.returncode:
        raise RuntimeError(VULKAN_NOTE)
    found = (match.group(1).lower(), match.group(2))
    if cache_key is not None:
        with _VULKAN_DEVICE_CACHE_LOCK:
            _VULKAN_DEVICE_CACHE[cache_key] = found
    return found


def _ffmpeg_executable() -> str | None:
    try:
        import imageio_ffmpeg  # type: ignore[import-not-found]
        exe = imageio_ffmpeg.get_ffmpeg_exe()
        if exe and Path(exe).is_file():
            return str(exe)
    except Exception:
        pass
    return shutil.which("ffmpeg")


def _run_optional_video_encode(cmd, target: Path, event, *, timeout: int) -> bool:
    log_file = target.with_suffix(".ffmpeg.log")
    try:
        run_process(cmd, event, log_file, cwd=target.parent, timeout=timeout)
    except InterruptedError:
        target.unlink(missing_ok=True)
        raise
    except Exception:
        target.unlink(missing_ok=True)
        return False
    finally:
        log_file.unlink(missing_ok=True)
    return target.is_file()


def _transcode_webm_to_mp4(ffmpeg: str, source: Path, target: Path, event) -> bool:
    cmd = [
        ffmpeg, "-y", "-hide_banner", "-loglevel", "error",
        "-i", str(source),
        "-c:v", "libx264", "-preset", "fast", "-crf", "18", "-pix_fmt", "yuv420p",
        "-c:a", "aac", "-b:a", "192k",
        "-movflags", "+faststart",
        str(target),
    ]
    if not _run_optional_video_encode(cmd, target, event, timeout=300):
        return False
    if not target.is_file() or target.stat().st_size < 16:
        target.unlink(missing_ok=True)
        return False
    with target.open("rb") as stream:
        header = stream.read(12)
    if len(header) < 8 or header[4:8] != b"ftyp":
        target.unlink(missing_ok=True)
        return False
    return True


def _extract_video_poster(ffmpeg: str, source: Path, target: Path, event) -> bool:
    draft = target.with_name("poster-draft.jpg")
    cmd = [
        ffmpeg, "-y", "-hide_banner", "-loglevel", "error", "-threads", "1", "-i", str(source),
        "-map", "0:v:0", "-frames:v", "1", "-filter_threads", "1",
        "-vf", r"scale=min(480\,iw):min(480\,ih):force_original_aspect_ratio=decrease",
        "-q:v", "3", "-threads", "1", "-update", "1", str(draft),
    ]
    if not _run_optional_video_encode(cmd, draft, event, timeout=15):
        return False
    try:
        with Image.open(draft) as poster:
            if poster.format != "JPEG":
                return False
            poster.verify()
        draft.replace(target)
        return True
    except (OSError, ValueError):
        return False
    finally:
        draft.unlink(missing_ok=True)


def _record_video_timing(log_path: Path, stage: str, started: float) -> None:
    elapsed_ms = (time.perf_counter() - started) * 1_000
    try:
        with log_path.open("a", encoding="utf-8") as stream:
            stream.write(f"\n[I] {stage} completed, taking {elapsed_ms:.3f}ms\n")
    except OSError:
        pass


def verify_vulkan_residency(log):
    match = GPU_RESIDENCY.search(log)
    if match:
        if float(match.group(1)) <= 0 or float(match.group(2)) != 0:
            raise RuntimeError("Vulkan could not keep all model weights on the Intel GPU. Free GPU memory and retry.")
        return
    entries = MODEL_MANAGER_RESIDENCY.findall(log)
    if entries:
        vram_mb = 0.0
        ram_mb = 0.0
        for mb_text, location, backend in entries:
            mb = float(mb_text)
            if location.upper() == "VRAM" and "vulkan" in backend.lower():
                vram_mb += mb
            else:
                ram_mb += mb
        if vram_mb > 0 and ram_mb == 0:
            return
    raise RuntimeError("Vulkan could not keep all model weights on the Intel GPU. Free GPU memory and retry.")


def sana_env(overlay):
    env = os.environ.copy()
    env.pop("PYTHONHOME", None)
    env["PYTHONPATH"] = os.pathsep.join(filter(None, (str(overlay), env.get("PYTHONPATH"))))
    env.update(PYTHONUNBUFFERED="1", PYTHONUTF8="1", PYTHONNOUSERSITE="1", HF_HUB_OFFLINE="1")
    return env


class IntelMedia:
    def __init__(self, root):
        self.root = root
        self.models = root / "models"
        self.runtime = root / ".runtime" / f"sd-vulkan-{RUNTIME['sha256'][:12]}"
        self.sana = TtsGenerationWorker()
        self.server = None
        self.server_model = None
        self.server_origin = None
        self.server_adapter: dict[str, str | float] | None = None
        self.server_edit_adapter: dict[str, str | float] | None = None
        self.server_lora_files = ()
        self.server_model_files = ()
        self.server_workspace = ExitStack()
        self.server_log = None
        self.server_timer = None
        self._residency_verified = True
        self.lock = threading.RLock()
        self._proc_lock = threading.Lock()
        self._device_lock = threading.Lock()
        self._device_checked = threading.Event()
        self._device_state = "checking"
        self._device_probe_started = False

    def _check_device(self):
        try:
            process = subprocess.run(
                [sys.executable, str(Path(__file__).with_name("hardware_inventory.py")), "--check-intel-vulkan"],
                capture_output=True, text=True, encoding="utf-8", errors="replace",
                timeout=VULKAN_CHECK_TIMEOUT_SECONDS, creationflags=WINDOW_FLAG,
            )
            result = process.stdout.strip()
            if process.returncode == 0 and result in ("available", "unavailable"):
                self._device_state = result
            else:
                self._device_state = "failed"
        except (OSError, subprocess.SubprocessError):
            self._device_state = "failed"
        finally:
            self._device_checked.set()

    def device_status(self, model, *, wait=False):
        if model == "sana-sprint" and supported():
            # This model uses the OpenVINO plugin checked by its setup and worker.
            return "available", None
        return self.vulkan_device_status(wait=wait)

    def vulkan_device_status(self, *, wait=False):
        if not supported():
            return "unsupported", PLATFORM_NOTE
        with self._device_lock:
            if not self._device_probe_started:
                self._device_probe_started = True
                threading.Thread(target=self._check_device, name="fern-intel-vulkan-check", daemon=True).start()
        if wait:
            self._device_checked.wait(VULKAN_CHECK_TIMEOUT_SECONDS + 1)
        state = self._device_state if self._device_checked.is_set() else "checking"
        return state, {
            "available": None, "checking": VULKAN_CHECKING_NOTE,
            "unavailable": VULKAN_NOTE, "failed": VULKAN_CHECK_FAILED_NOTE,
        }[state]

    def require_device(self, model):
        _state, reason = self.device_status(model, wait=True)
        if reason is not None:
            raise ValueError(reason)

    def folder(self, model):
        return self.models / INTEL_MEDIA_CATALOG[model]["folder"]

    def model_loras(self, model):
        """Catalog-owned LoRA files available to the image server, bundled adapter first."""
        if is_gguf_id(model) or model not in INTEL_MEDIA_CATALOG:
            return ()
        spec = INTEL_MEDIA_CATALOG[model]
        folder = self.folder(model)
        paths = []
        if adapter := spec["preset"].get("lora"):
            paths.append(folder / adapter["path"])
        if edit := spec.get("editLora"):
            path = folder / edit["path"]
            if path.is_file():
                paths.append(path)
        return tuple(paths)

    def edit_addon_installed(self, model):
        edit = INTEL_MEDIA_CATALOG.get(model, {}).get("editLora")
        return bool(edit) and (self.folder(model) / edit["path"]).is_file()

    def image_spec(self, model):
        if not is_gguf_id(model):
            return INTEL_MEDIA_CATALOG[model]
        item = MODEL_REGISTRY.get(model)
        if not item or not item["installed"]:
            raise ValueError(item.get("error") if item else "Link the local GGUF model folder in Models.")
        return {**item, "preset": {"scheduler": "discrete"}}

    def custom_status(self, model, device):
        spec = self.image_spec(model)
        family = FAMILIES[spec["family"]]
        state, device_note = self.device_status(model)
        available = state == "available"
        ready = available and device in ("AUTO", "INTEL_GPU")
        note = (
            device_note if not available else
            "Choose Intel GPU or Auto to generate with a custom GGUF model." if not ready else
            "Vulkan · Intel GPU"
        )
        return {
            "selectedModel": model, "modelId": spec["label"], "modelDir": spec["path"],
            "requestedDevice": device, "selectedDevice": "INTEL_GPU" if ready else None,
            "modelRevision": "local-custom", "family": spec["family"], "familyLabel": family["label"],
            "runtimeBackend": "Vulkan", "runtimeReady": ready, "runtimeNote": note,
            "supportsReferenceImage": True, "supportsCustomModel": True, "platformSupported": state != "unsupported",
            "checking": state == "checking",
            "minimumDimension": family["minimum"], "maximumDimension": family["maximum"],
            "dimensionMultiple": family["multiple"], "defaultSteps": family["steps"],
            "defaultGuidance": family["guidance"], "defaultWidth": family["width"], "defaultHeight": family["height"],
            "adapters": [{"id": "INTEL_GPU", "label": "Intel GPU", "available": available,
                          "runtimeReady": ready, "note": note, "supportsReferenceImage": True}],
        }

    def runtime_for(self, model):
        if model == VIDEO_ID:
            return self.runtime.with_name(f"sd-vulkan-{RUNTIME['wan']['sha256'][:12]}")
        if (model == LTX_VIDEO_ID and (BUNDLED_LTX_RUNTIME / "stable-diffusion.dll").is_file()
                and self.runtime_ready(BUNDLED_LTX_RUNTIME)):
            return BUNDLED_LTX_RUNTIME
        return self.runtime

    def runtime_ready(self, runtime):
        try:
            records = json.loads((runtime / "files.json").read_text())
            return {"sd-cli.exe", "sd-server.exe", "ggml-vulkan.dll", "webm.dll"} <= records.keys() and all(
                (runtime / name).stat().st_size == size for name, size in records.items()
            )
        except (OSError, ValueError, AttributeError):
            return False

    def ensure_runtime(self, event, log, model=None):
        runtime = self.runtime_for(model)
        package_spec = RUNTIME["wan"] if model == VIDEO_ID else RUNTIME
        with self.lock:
            if self.runtime_ready(runtime):
                return
            log("Downloading Wan’s Intel Vulkan runtime…" if model == VIDEO_ID else "Downloading the Intel Vulkan media runtime…")
            runtime.parent.mkdir(parents=True, exist_ok=True)
            with tempfile.TemporaryDirectory(dir=runtime.parent, prefix="sd-vulkan-") as scratch:
                stage = Path(scratch)
                archive = stage / package_spec["file"]

                def progress(message):
                    check_cancel(event)
                    log(message)

                download_file(package_spec["url"], archive, {
                    "path": package_spec["file"], "size": package_spec["size"],
                    "algorithm": "sha256", "digest": package_spec["sha256"],
                }, progress)
                check_cancel(event)
                extract_root = (stage / "package").resolve()
                extract_root.mkdir(parents=True, exist_ok=True)
                with zipfile.ZipFile(archive) as package:
                    for member in package.infolist():
                        target_member = (extract_root / member.filename).resolve()
                        if target_member != extract_root and not target_member.is_relative_to(extract_root):
                            raise RuntimeError("The runtime archive contains an unsafe path.")
                    package.extractall(extract_root)
                cli = list((stage / "package").rglob("sd-cli.exe"))
                if len(cli) != 1:
                    raise RuntimeError("The verified Vulkan package is missing its executable.")
                extracted = cli[0].parent
                records = {file.name: file.stat().st_size for file in extracted.iterdir() if file.is_file()}
                if not {"sd-cli.exe", "sd-server.exe", "ggml-vulkan.dll", "webm.dll"} <= records.keys():
                    raise RuntimeError("The verified Vulkan package is incomplete.")
                (extracted / "files.json").write_text(json.dumps(records), encoding="utf-8")
                if runtime.exists():
                    shutil.rmtree(runtime)
                extracted.rename(runtime)

    def preflight_install(self, model, stage, event, log):
        if model not in INTEL_MEDIA_CATALOG:
            return
        self.require_device(model)
        if model != "sana-sprint":
            self.ensure_runtime(event, log, model)
            log("Checking for an Intel Vulkan GPU…")
            intel_vulkan_device(self.runtime_for(model) / "sd-cli.exe")

    def prepare_install(self, model, stage, event, log):
        if model != "sana-sprint":
            return
        overlay = stage / ".runtime"
        if not (overlay / "ready").is_file():
            log("Installing SANA-Sprint’s isolated OpenVINO and Python dependencies…")
            if shutil.disk_usage(stage).free < SANA_RUNTIME_RESERVE_BYTES:
                raise RuntimeError("SANA-Sprint needs at least 4 GB free while installing its runtime.")
            if overlay.exists():
                shutil.rmtree(overlay)
            overlay.mkdir()
            args = [
                sys.executable, "-m", "pip", "install", "--disable-pip-version-check",
                "--no-cache-dir", "--target", str(overlay), "--retries", "2", "--timeout", "30",
            ]
            log_path = stage / "setup.log"
            req = Path(__file__).with_name("sana_sprint_requirements.txt")
            run_process(args + ["-r", str(req)], event, log_path, cwd=stage, timeout=1800)
            wheels = sorted(str(wheel) for wheel in (stage / "wheels").glob("*.whl"))
            run_process(args + ["--no-deps", *wheels], event, log_path, cwd=stage, timeout=180)
            run_process([
                sys.executable, "-c",
                "from optimum.intel.openvino import OVSanaSprintPipeline; "
                "import openvino as ov; from sana_sprint_worker import intel_device; intel_device(ov.Core())",
            ], event, log_path, cwd=Path(__file__).parent, env=sana_env(overlay), timeout=180)
            (overlay / "ready").write_text("1", encoding="utf-8")
        if not (stage / "prepared").is_dir():
            log("Preparing SANA-Sprint’s INT4 encoder…")
            run_process([
                sys.executable, "-u", str(Path(__file__).with_name("sana_sprint_worker.py")), "prepare", str(stage),
            ], event, stage / "setup.log", cwd=stage, env=sana_env(overlay), timeout=1800)
        (stage / "setup.log").unlink(missing_ok=True)

    def status(self, model, device, *, wait_for_device=False):
        spec = INTEL_MEDIA_CATALOG[model]
        state, device_note = self.device_status(model, wait=wait_for_device)
        available = state == "available"
        present = installed(self.models, model)
        ready = available and present and device in ("AUTO", "INTEL_GPU")
        note = (
            device_note if not available else
            "This model runs on Intel GPU. Choose Intel GPU or Auto." if device not in ("AUTO", "INTEL_GPU") else
            f"Install {spec['label']} in Models before generating." if not present else
            f"{spec['runtimeBackend']} · Intel GPU"
        )
        is_video = spec.get("category") == "video"
        edit_ready = not spec.get("editLora") or self.edit_addon_installed(model)
        supports_ref = bool(spec.get("supportsReferenceImage", is_video)) and edit_ready
        status = {
            "selectedModel": model, "modelId": spec["repo"], "label": spec["label"], "installed": present,
            "modelDir": str(self.folder(model)),
            "runtimeReady": ready, "runtimeNote": note, "platformSupported": state != "unsupported",
            "checking": state == "checking", "requestedDevice": device,
            "setupUnavailableReason": device_note,
            "selectedDevice": "INTEL_GPU" if ready else None, "modelRevision": spec["revision"],
            "runtimeBackend": spec["runtimeBackend"], "supportsReferenceImage": supports_ref,
            "editAddonMissing": bool(present and not edit_ready),
            "adapters": [{"id": "INTEL_GPU", "label": "Intel GPU", "available": available,
                          "runtimeReady": ready, "note": note, "supportsReferenceImage": supports_ref}],
        }

        if is_video:
            status["videoFormat"] = {
                "width": spec["defaultWidth"], "height": spec["defaultHeight"], "fps": spec["fps"],
                "defaultFrames": spec["frames"], "frameOptions": spec["frameOptions"],
                "defaultSteps": spec["defaultSteps"],
                "requiresReferenceImage": spec.get("requiresReferenceImage", True),
                "supportsAudio": bool(spec.get("supportsAudio", False)),
                "dimensionStep": int(spec.get("dimensionStep", 16)),
                "qualityPresets": spec.get("qualityPresets", []),
            }
        return status

    def arguments(self, model, event, log, *, enable_audio=True, allow_gpu_text_encoder=False):
        self.ensure_runtime(event, log, model)
        spec = self.image_spec(model)
        preset = spec["preset"]
        device, gpu = intel_vulkan_device(self.runtime_for(model) / "sd-cli.exe")
        b390 = bool(INTEL_ARC_B390.search(gpu))
        log(f"Vulkan device · {gpu}")
        te_dev = preset.get("te_backend", device)
        if (model == LTX_VIDEO_ID and allow_gpu_text_encoder and b390
                and available_system_ram_bytes() >= LTX_VULKAN_ENCODER_FREE_RAM):
            te_dev = device
        backend = f"te={te_dev},vae={device},diffusion={device}"
        if preset.get("offload_to_cpu"):
            args = ["--backend", backend, "--offload-to-cpu", "-v"]
        else:
            args = [
                "--backend", backend, "--params-backend", backend, "--auto-fit", "off", "-v",
            ]
        if "flow_shift" in preset:
            args.extend(("--flash-attn", "off,diffusion=on", "--flow-shift", str(preset["flow_shift"]),
                         "--max-vram", f"{device}={preset['gpu_budget_gib']}"))
        if model == "flux3-klein" and b390:
            # The pinned runtime can return uniformly white images without scaling on this GPU.
            args.extend(("--linear-scale", "0.0078125", "--attn-scale", "0.0078125"))
        folder = Path(spec["path"]) if is_gguf_id(model) else self.folder(model)
        for role, asset in spec["assets"].items():
            if role == "audio_vae" and not enable_audio:
                continue
            args.extend((FLAGS[role], str(folder / asset)))
        if tile := preset.get("vae_tile_size"):
            args.extend(("--vae-tiling", "--vae-tile-size", str(tile)))
        return args

    def interrupt(self):
        self.sana.interrupt()
        with self._proc_lock:
            proc = self.server
        stop_process(proc)

    def close(self):
        self.sana.close()
        with self.lock:
            self.close_server()

    def close_server(self):
        if self.server_timer:
            self.server_timer.cancel()
            self.server_timer = None
        with self._proc_lock:
            proc = self.server
            self.server = None
        stop_process(proc)
        self.server_model = self.server_origin = self.server_adapter = None
        self.server_edit_adapter = None
        self.server_lora_files = ()
        self.server_model_files = ()
        self.server_log = None
        self.server_workspace.close()

    def expire_server(self, server):
        with self.lock:
            if self.server is server and self.server_timer is threading.current_thread():
                self.close_server()

    def request(self, path, payload=None, timeout=3):
        request = urllib.request.Request(
            f"{self.server_origin}{path}",
            data=None if payload is None else json.dumps(payload).encode(),
            headers={"Content-Type": "application/json"},
        )
        # The runtime is local even on a system configured with an HTTP proxy.
        with urllib.request.build_opener(urllib.request.ProxyHandler({})).open(request, timeout=timeout) as response:
            return json.load(response)

    def start_server(self, model, event, log, lora_files, model_loras=()):
        self.close_server()
        args = list(self.arguments(model, event, log))
        with socket.socket() as port:
            port.bind(("127.0.0.1", 0))
            number = port.getsockname()[1]
        self.server_origin = f"http://127.0.0.1:{number}"
        executable = self.runtime / "sd-server.exe"
        workspace = self.server_workspace.enter_context(
            active_cache_workspace(self.root / ".cache", prefix="sd-server-")
        )
        if lora_files:
            log("Preparing LoRAs for Intel Vulkan…")
            directory = workspace / "loras"
            directory.mkdir()
            # sd-server reads one LoRA folder, so catalog adapters join the user's.
            staged = [(source, directory / source.name) for source in model_loras]
            staged += [
                (source, directory / f"adapter-{index}.safetensors")
                for index, (source, _size, _modified, *_rest) in enumerate(lora_files, start=1)
            ]
            for source, target in staged:
                check_cancel(event)
                try:
                    os.link(source, target)
                except OSError:
                    shutil.copyfile(source, target)
            args.extend(("--lora-model-dir", str(directory), "--lora-apply-mode", "at_runtime"))
        elif model_loras:
            # Catalog adapters share the model's own loras folder; no staging copy needed.
            directory = model_loras[0].parent
            args.extend(("--lora-model-dir", str(directory), "--lora-apply-mode", "at_runtime"))
        self.server_log = workspace / "server.log"
        with self.server_log.open("wb") as output:
            proc = subprocess.Popen(
                [str(executable), *args, "--listen-ip", "127.0.0.1", "--listen-port", str(number)],
                cwd=self.runtime, stdout=output, stderr=subprocess.STDOUT, creationflags=WINDOW_FLAG,
            )
            with self._proc_lock:
                self.server = proc
        spec = self.image_spec(model)
        log(f"Loading {spec['label']} on Intel GPU…")
        startup_deadline = time.monotonic() + 180.0
        while self.server.poll() is None:
            check_cancel(event)
            if time.monotonic() >= startup_deadline:
                self.close_server()
                raise RuntimeError("Intel Vulkan server timed out while loading the image model.")
            try:
                self.request("/sdcpp/v1/capabilities", timeout=1)
            except (OSError, urllib.error.URLError):
                event.wait(0.2)
                continue
            startup_log = self.server_log.read_text(encoding="utf-8", errors="replace")
            if GPU_RESIDENCY.search(startup_log) or MODEL_MANAGER_RESIDENCY.search(startup_log):
                verify_vulkan_residency(startup_log)
                self._residency_verified = True
            else:
                # Newer sd-server builds (model_manager.cpp) bind HTTP first and load
                # component weights lazily on the first render request; verify after load.
                self._residency_verified = False
            if lora_files:
                found = {item["path"] for item in self.request("/sdapi/v1/loras")}
                expected = {f"adapter-{index}.safetensors" for index in range(1, len(lora_files) + 1)}
                if not expected <= found:
                    raise RuntimeError("The Vulkan runtime could not open every selected LoRA.")
            if adapter := spec["preset"].get("lora"):
                expected_name = Path(adapter["path"]).name
                for item in self.request("/sdapi/v1/loras"):
                    if item["path"] == expected_name:
                        self.server_adapter = {"path": item["path"], "multiplier": adapter["strength"]}
                        break
                if self.server_adapter is None:
                    raise RuntimeError("The required LoRA adapter was not discovered by the Vulkan runtime.")
            edit = spec.get("editLora")
            if edit and any(path.name == Path(edit["path"]).name for path in model_loras):
                expected_name = Path(edit["path"]).name
                for item in self.request("/sdapi/v1/loras"):
                    if item["path"] == expected_name:
                        self.server_edit_adapter = {"path": item["path"], "multiplier": edit["strength"]}
                        break
                if self.server_edit_adapter is None:
                    raise RuntimeError("The image-edit LoRA was not discovered by the Vulkan runtime.")
            self.server_model = model
            self.server_lora_files = lora_files
            return
        detail = self.server_log.read_text(encoding="utf-8", errors="replace").strip().splitlines()
        raise RuntimeError(f"Intel Vulkan could not load the image model. {detail[-1] if detail else ''}".strip())

    def generate_image(self, request, output, event, log):
        model = request["model"]
        check_cancel(event)
        started = time.perf_counter()
        if model == "sana-sprint":
            with self.lock:
                self.close_server()
            folder = self.folder(model)
            result = self.sana.generate(
                key=(model, str(folder)),
                command=[sys.executable, "-u", str(Path(__file__).with_name("sana_sprint_worker.py")),
                         "serve", str(folder / "prepared")],
                request={**{key: request[key] for key in ("prompt", "width", "height", "guidance", "steps", "seed")},
                         "output": str(output)},
                cwd=self.root, env=sana_env(folder / ".runtime"),
                log=lambda message: log(message.removeprefix(SANA_PROGRESS)),
                runtime_label="SANA-Sprint", progress_prefix=SANA_PROGRESS, event_prefix=SANA_EVENT,
            )
            started = time.perf_counter() - float(result["generationTime"])
        else:
            self.sana.close()
            spec = self.image_spec(model)
            custom = is_gguf_id(model)
            active_loras = [
                item for item in request.get("loras", []) if item["enabled"] and item["strength"]
            ] if model in USER_LORA_MODELS or custom else []
            refs = request.get("reference_images") or (
                [request["reference_image"]] if request.get("reference_image") is not None else []
            )
            edit_spec = None if custom else spec.get("editLora")
            if refs and edit_spec and not self.edit_addon_installed(model):
                raise RuntimeError(EDIT_ADDON_NOTE.format(label=spec["label"]))
            model_loras = self.model_loras(model)
            model_files = []
            if custom:
                for role, filename in spec["assets"].items():
                    info = (Path(spec["path"]) / filename).stat()
                    model_files.append((role, filename, info.st_size, info.st_mtime_ns))
            model_files = tuple(model_files)
            local_adapters = []
            local_files = []
            for index, item in enumerate(active_loras, start=1):
                path = Path(item["path"])
                stat = path.stat()
                local_files.append((path, stat.st_size, stat.st_mtime_ns, float(item["strength"])))
                local_adapters.append({"path": f"adapter-{index}.safetensors", "multiplier": item["strength"]})
            lora_files = tuple(local_files)
            with self.lock:
                if self.server_timer:
                    self.server_timer.cancel()
                    self.server_timer = None
                try:
                    if (not self.server or self.server.poll() is not None or self.server_model != model
                            or self.server_lora_files != lora_files or self.server_model_files != model_files
                            or (refs and edit_spec and self.server_edit_adapter is None)):
                        self.start_server(model, event, log, lora_files, model_loras)
                        self.server_model_files = model_files
                    check_cancel(event)
                    log("Preparing image on Intel GPU…")
                    started = time.perf_counter()
                    settings = {
                        "prompt": request["prompt"], "width": request["width"], "height": request["height"],
                        "seed": request["seed"], "steps": request["steps"], "cfg_scale": request["guidance"],
                        "batch_size": 1, "sampler_name": "Euler",
                        "scheduler": spec["preset"]["scheduler"],
                    }
                    adapter = self.server_adapter
                    edit_adapter = self.server_edit_adapter if refs and edit_spec else None
                    if refs and edit_spec and edit_adapter is None:
                        raise RuntimeError(EDIT_ADDON_NOTE.format(label=spec["label"]))
                    adapters = [item for item in (adapter, edit_adapter) if item] + local_adapters
                    log_offset = self.server_log.stat().st_size if self.server_log.exists() else 0
                    if adapters:
                        settings["lora"] = adapters
                    # Stop terminates the local server and releases the socket read.
                    route = "/sdapi/v1/txt2img"
                    if custom and (reference := request.get("reference_image")) is not None:
                        buffer = io.BytesIO()
                        reference.save(buffer, format="PNG")
                        settings.update(init_images=[base64.b64encode(buffer.getvalue()).decode("ascii")],
                                        denoising_strength=0.7)
                        route = "/sdapi/v1/img2img"
                    elif spec.get("supportsReferenceImage"):
                        if refs:
                            encoded_refs = []
                            for ref in refs:
                                buffer = io.BytesIO()
                                ref.save(buffer, format="PNG")
                                encoded_refs.append(base64.b64encode(buffer.getvalue()).decode("ascii"))
                            settings["extra_images"] = encoded_refs
                    stop_tail = threading.Event()
                    expected_steps = int(request.get("steps") or 0)
                    log_file = self.server_log
                    pos = log_offset
                    last_step = 0
                    carry = ""
                    phase = 0

                    def read_server_steps() -> None:
                        nonlocal pos, last_step, carry, phase
                        if log_file is None:
                            return
                        try:
                            with log_file.open("rb") as stream:
                                stream.seek(pos)
                                chunk = stream.read().decode("utf-8", errors="replace")
                                pos = stream.tell()
                        except OSError:
                            return
                        lines = (carry + chunk).splitlines(keepends=True)
                        carry = lines.pop() if lines and not lines[-1].endswith(("\r", "\n")) else ""
                        if carry:
                            # The sampler writes the carriage return before its next update.
                            lines.append(carry)
                        for raw in lines:
                            line = raw.lstrip()
                            if line.startswith("[I] sampling started") and phase == 0:
                                phase = 1
                                log("Generating on Intel GPU…")
                            if line.startswith("[I] sampling completed") and phase < 2:
                                phase = 2
                                log("Decoding image…")
                            if phase == 2 or not line.startswith(("|", "[I] Step ", "Step ")):
                                continue
                            match = SAMPLING_STEP.search(line)
                            if match is None:
                                continue
                            cur, tot = map(int, match.groups())
                            if (expected_steps <= 0 or tot == expected_steps) and last_step < cur <= tot:
                                if phase == 0:
                                    phase = 1
                                    log("Generating on Intel GPU…")
                                last_step = cur
                                log(f"Step {cur}/{tot}")

                    def tail_server_steps() -> None:
                        while not stop_tail.is_set() and not event.is_set():
                            read_server_steps()
                            stop_tail.wait(0.15)

                    tail_thread = threading.Thread(target=tail_server_steps, daemon=True)
                    tail_thread.start()
                    try:
                        # Local Intel GPU renders can legitimately run for many minutes;
                        # user cancellation terminates sd-server via interrupt().
                        result = self.request(route, settings, timeout=None)
                    finally:
                        stop_tail.set()
                        tail_thread.join(timeout=1.0)
                    if not event.is_set() and not tail_thread.is_alive():
                        read_server_steps()
                    if not self._residency_verified and self.server_log and self.server_log.exists():
                        verify_vulkan_residency(self.server_log.read_text(encoding="utf-8", errors="replace"))
                        self._residency_verified = True
                    if adapters:
                        with self.server_log.open("rb") as stream:
                            stream.seek(log_offset)
                            adapter_log = stream.read().decode("utf-8", errors="replace")
                        counts = re.findall(r"\((\d+) / (\d+)\) LoRA tensors have been applied", adapter_log)
                        if adapter:
                            count = str(spec["preset"]["lora"]["tensor_count"])
                            if (count, count) not in counts:
                                raise RuntimeError("The required LoRA adapter did not apply completely.")
                            log(f"Applied {count}/{count} LoRA tensors on Intel Vulkan.")
                        extra = len(adapters) - bool(adapter)
                        if extra and (len(counts) < len(adapters) or any(
                            applied == "0" or applied != total for applied, total in counts
                        )):
                            if edit_adapter and not local_adapters:
                                raise RuntimeError("The image-edit LoRA did not apply completely.")
                            raise RuntimeError(f"A selected LoRA did not apply completely. Choose adapters trained for {spec.get('familyLabel', spec['label'])}.")
                        if edit_adapter:
                            log("Applied the image-edit LoRA on Intel Vulkan.")
                        if local_adapters:
                            log("Applied the selected LoRAs on Intel Vulkan.")
                    check_cancel(event)
                    log("Saving image…")
                    image = base64.b64decode(result["images"][0].split(",")[-1], validate=True)
                    output.write_bytes(image)
                    timer = threading.Timer(120, self.expire_server, args=(self.server,))
                    timer.daemon = True
                    self.server_timer = timer
                    timer.start()
                except BaseException:
                    self.close_server()
                    raise
        check_cancel(event)
        with Image.open(output) as image:
            if image.format != "PNG" or image.size != (request["width"], request["height"]):
                raise RuntimeError("The Intel runtime returned an invalid image.")
            image.verify()
        return output, time.perf_counter() - started

    def generate_video(self, request, stage, event, log):
        self.close()
        model_id = request.get("model") or VIDEO_ID
        spec = INTEL_MEDIA_CATALOG[model_id]
        enable_audio = bool(request.get("enableAudio", spec.get("supportsAudio", False)))
        label = spec.get("label") or model_id
        frames = request["frames"]
        width = int(request.get("width") or spec["defaultWidth"])
        height = int(request.get("height") or spec["defaultHeight"])
        # Stay within the measured render sizes while rolling out the encoder.
        allow_gpu_encoder = frames <= 49 and max(width, height) <= 768 and min(width, height) <= 512
        args = self.arguments(model_id, event, log, enable_audio=enable_audio, allow_gpu_text_encoder=allow_gpu_encoder)
        runtime = self.runtime_for(model_id)
        env = os.environ.copy()
        env.pop(LTX_CPU_AUDIO_ENV, None)
        cpu_audio = False
        if model_id == LTX_VIDEO_ID and enable_audio and frames >= LTX_B390_CPU_AUDIO_FRAMES:
            device, gpu = intel_vulkan_device(runtime / "sd-cli.exe")
            if INTEL_ARC_B390.search(gpu):
                cpu_audio = True
                if runtime == BUNDLED_LTX_RUNTIME:
                    env[LTX_CPU_AUDIO_ENV] = "1"
                else:
                    # The stock runtime only exposes a shared video and audio decoder backend.
                    for option in ("--backend", "--params-backend"):
                        if option in args:
                            index = args.index(option) + 1
                            args[index] = args[index].replace(f"vae={device},", "vae=cpu,")
        backend_arg = args.index("--backend") + 1 if "--backend" in args else None
        gpu_encoder = model_id == LTX_VIDEO_ID and backend_arg is not None and args[backend_arg].startswith("te=vulkan")
        reference = None
        if request.get("reference") is not None:
            reference = stage / "reference.png"
            request["reference"].save(reference, format="PNG")
        output = stage / "video.webm"
        completed_message = f"[I] save result video to '{output}'"

        def reported_saved(runtime_log):
            return any(line.rsplit(" --- ", 1)[0] == completed_message for line in runtime_log.splitlines())

        def has_webm():
            try:
                with output.open("rb") as stream:
                    return stream.read(4) == b"\x1a\x45\xdf\xa3"
            except OSError:
                return False

        log(f"Loading {label} on Intel GPU…")
        if gpu_encoder:
            log("Encoding prompt on Intel GPU…")
        started = time.perf_counter()
        phases = (
            f"Loading {label} on Intel GPU…", "Generating frames on Intel GPU…",
            "Decoding the clip…", "Decoding audio on CPU…" if cpu_audio else "Decoding audio…",
            "Writing WebM…", "WebM written. Finishing GPU cleanup…",
        )
        steps = int(request.get("steps") or spec["defaultSteps"])
        guidance = str(spec.get("defaultGuidance", 1))

        def make_progress():
            phase = 0
            step = 0

            last_offset = 0
            tail_carry = ""
            seen_sampling_start = False
            seen_sampling_done = False
            decode_tiles_started = False
            decode_tile_count = 0
            decoded_tiles = 0
            saved = False
            finalized = False

            def progress(path):
                nonlocal phase, step, last_offset, tail_carry, seen_sampling_start, seen_sampling_done
                nonlocal decode_tiles_started, decode_tile_count, decoded_tiles, saved, finalized
                if saved:
                    finalized = finalized or has_webm()
                    return finalized
                try:
                    size = path.stat().st_size
                except OSError:
                    return
                if size <= last_offset:
                    return
                try:
                    with path.open("rb") as stream:
                        stream.seek(last_offset)
                        chunk = stream.read(size - last_offset).decode("utf-8", errors="replace")
                except OSError:
                    return
                last_offset = size
                window = tail_carry + chunk
                tail_carry = window[-(len(completed_message) + 256):]

                next_phase = phase
                if reported_saved(window):
                    saved = True
                    next_phase = max(next_phase, 5)
                elif "generate_video completed" in window or "decode_video_outputs decoded" in window:
                    next_phase = max(next_phase, 4)
                elif model_id == LTX_VIDEO_ID and "ltx_audio_vae build cached graph cut plan" in window:
                    next_phase = max(next_phase, 3)
                if any(marker in window for marker in (
                    "decode_video_outputs latent", "VAE decode tile size:", "vae decode graph", "sampling completed",
                )):
                    next_phase = max(next_phase, 2)
                    if "sampling completed" in window:
                        seen_sampling_done = True
                if "] sample " in window or "sampling started" in window:
                    next_phase = max(next_phase, 1)
                    seen_sampling_start = True

                if phase == 0 and next_phase >= 1:
                    phase = 1
                    log(phases[1])
                if phase >= 1 and step < steps and seen_sampling_start:
                    sample = window
                    if "] sample " in window:
                        sample = window.rpartition("] sample ")[2]
                    elif "sampling started" in window:
                        sample = window.rpartition("sampling started")[2]
                    completed = max(
                        (int(value) for value, total in SAMPLING_STEP.findall(sample) if int(total) == steps),
                        default=0,
                    )
                    if next_phase >= 2 and completed < steps and seen_sampling_done:
                        completed = steps
                    if step < completed <= steps:
                        for next_step in range(step + 1, completed + 1):
                            log(f"Generating frames on Intel GPU… Step {next_step} of {steps} complete")
                        step = completed
                if phase < 3 and next_phase >= 2:
                    if phase < 2:
                        phase = 2
                        log(phases[phase])
                _, decode_marker, decode_log = window.rpartition("VAE decode tile size:")
                decode_tiles_started = decode_tiles_started or bool(decode_marker)
                if phase == 2 and decode_tiles_started:
                    counts = DECODE_TILE_COUNT.findall(decode_log)
                    if counts and int(counts[-1]) != decode_tile_count:
                        decode_tile_count = int(counts[-1])
                        decoded_tiles = 0
                        log(f"Decoding the clip… Tile 1 of {decode_tile_count}")
                    completed = max(
                        (int(value) for value, total in DECODE_TILE_STEP.findall(decode_log)
                         if int(total) == decode_tile_count),
                        default=0,
                    )
                    if decoded_tiles < completed <= decode_tile_count:
                        decoded_tiles = completed
                        log(f"Decoding the clip… {decoded_tiles} of {decode_tile_count} tiles complete")
                if next_phase > phase:
                    phase = next_phase
                    log(phases[phase])
                finalized = saved and has_webm()
                return finalized

            return progress

        cache_mode = spec.get("preset", {}).get("cache_mode")
        cmd = [
            str(runtime / "sd-cli.exe"), "-M", "vid_gen", *args,
            *(["--init-img", str(reference)] if reference is not None else []),
            *(["--cache-mode", str(cache_mode)] if cache_mode and steps >= 6 else []),
            "--seed", str(request["seed"]), "--steps", str(steps), "--cfg-scale", guidance,
            "--sampling-method", "euler", "--scheduler", spec["preset"]["scheduler"],
            "-W", str(width), "-H", str(height), "--video-frames", str(frames),
            "--fps", str(spec["fps"]), "-p", request["prompt"], "-o", str(output),
        ]
        runtime_log = stage / "runtime.log"

        def render(command):
            try:
                return run_process(
                    command, event, runtime_log, cwd=runtime, env=env, timeout=None,
                    update=make_progress(), cleanup_grace=20,
                )
            except IntelRuntimeExit as error:
                # The CLI emits this only after its WebM writer reports success.
                cleanup_failed = error.cleanup_only or (error.cleanup_timed_out and not error.actionable)
                if not cleanup_failed or not reported_saved(error.output) or not has_webm():
                    audio_decode = error.output.rfind("ltx_audio_vae build cached graph cut plan")
                    if (model_id == LTX_VIDEO_ID and enable_audio and audio_decode >= 0
                            and "maxComputeWorkGroupCount" in error.output[audio_decode:]):
                        raise RuntimeError(
                            "The Intel Vulkan runtime could not decode the audio for this LTX clip. "
                            "Try a shorter clip or turn off audio and render again."
                        ) from error
                    raise
                log("Recovered the saved video after Intel GPU cleanup stalled." if error.cleanup_timed_out
                    else "Video saved before Intel GPU cleanup failed.")
                return error.output

        try:
            details = render(cmd)
        except IntelRuntimeExit as error:
            error_detail = "\n".join(error.actionable) or str(error)
            encoded = "[V] computing LTXAV condition graph completed" in error.output or "[I] sampling started:" in error.output
            if (not gpu_encoder or encoded or output.exists()
                    or not (has_memory_failure(error_detail) or LTX_VULKAN_ENCODER_FAILURE.search(error_detail))):
                raise
            check_cancel(event)
            if runtime_log.is_file():
                runtime_log.replace(stage / "text-encoder-vulkan.log")
            _, _, other_backends = args[backend_arg].partition(",")
            cmd[cmd.index("--backend") + 1] = f"te=cpu,{other_backends}"
            log("Intel GPU prompt encoding failed. Retrying with the CPU encoder…")
            details = render(cmd)
        if not spec.get("preset", {}).get("offload_to_cpu"):
            verify_vulkan_residency(details)
        if not output.is_file():
            raise RuntimeError(f"{label} did not create a video.")
        if not has_webm():
            raise RuntimeError(f"{label} did not return a playable WebM file.")
        if ffmpeg := _ffmpeg_executable():
            mp4_output = stage / "video.mp4"
            log("Encoding MP4…")
            encode_started = time.perf_counter()
            if _transcode_webm_to_mp4(ffmpeg, output, mp4_output, event):
                _record_video_timing(runtime_log, "Fern MP4 encoding", encode_started)
                output.unlink(missing_ok=True)
                output = mp4_output
            log("Preparing preview…")
            poster_started = time.perf_counter()
            if _extract_video_poster(ffmpeg, output, stage / "frame.jpg", event):
                _record_video_timing(runtime_log, "Fern preview extraction", poster_started)
        return output, time.perf_counter() - started
