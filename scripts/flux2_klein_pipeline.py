from __future__ import annotations

import gc
import importlib.util
import json
import os
import sys
import time
from datetime import datetime
from pathlib import Path
from typing import Any, Callable

import storage_manager
from model_catalog import CATALOG, model_spec, installed, revision
from model_capabilities import device_memory, system_memory, choose_model
from device_adapters import (
    AUTO,
    CPU,
    INTEL_GPU,
    NVIDIA_GPU,
    detect_nvidia_gpus,
    device_label,
    normalize_device,
    select_auto_device,
)


MODEL_ID = "xgirls/FLUX.2-klein-9B-ov-int4"
MODEL_FOLDER = "flux2-klein-9b-circulus-int4"
PIPELINE_CLASS = "Flux2KleinPipeline"
DEFAULT_DEVICE = AUTO
DEFAULT_WIDTH = 1024
DEFAULT_HEIGHT = 1024
DEFAULT_STEPS = 4
DEFAULT_GUIDANCE = 1.0
LORA_MODEL_KEYS = ("4b-lora", "9b-lora")
KLEIN_MODEL_KEYS = ("9b", "4b", *LORA_MODEL_KEYS)


def _resolve_root() -> Path:
    configured = (
        os.environ.get("FERN_ROOT", "").strip()
        or os.environ.get("INTEL_IRIS_ROOT", "").strip()
    )
    return Path(configured).resolve() if configured else Path(__file__).resolve().parents[1]


ROOT = _resolve_root()
MODELS_ROOT = Path(
    os.environ.get("FERN_MODELS_ROOT")
    or os.environ.get("INTEL_IRIS_MODELS_ROOT")
    or ROOT / "models"
).resolve()
MODEL_DIR = MODELS_ROOT / MODEL_FOLDER
OPENVINO_CACHE_DIR = ROOT / ".cache" / "openvino" / "flux2-klein-9b"

_PIPELINE_CACHE: dict[str, Any] = {"key": None, "pipeline": None}
_OPENVINO_DEPENDENCY_STATUS: dict[str, Any] | None = None
_NVIDIA_DEPENDENCY_STATUS: dict[str, Any] | None = None


class Flux2KleinNotReady(RuntimeError):
    pass


def _log(log: Callable[[str], None] | None, message: str) -> None:
    if log:
        log(message)


def _display_path(path: Path) -> str:
    try:
        return str(path.relative_to(ROOT)).replace("\\", "/")
    except ValueError:
        return str(path).replace("\\", "/")


def save_image_atomic(image: Any, output_path: Path) -> None:
    """Write a completed PNG into the output directory in one visible step.

    The API polls the output directory while a render is running. Saving directly
    to the final filename lets the browser read a partially-written PNG, which
    can leave the preview looking cropped until the user opens it separately.
    A same-directory temporary file keeps the final filename invisible until the
    image is complete, and os.replace is atomic on Windows when the volume is
    unchanged.
    """
    temporary_path = output_path.with_name(
        f".{output_path.name}.{os.getpid()}.{time.time_ns()}.tmp"
    )
    try:
        image.save(temporary_path, format="PNG")
        os.replace(temporary_path, output_path)
    finally:
        try:
            temporary_path.unlink()
        except FileNotFoundError:
            pass


def _has_flux2_klein_pipeline() -> bool:
    """Verify optimum.intel + diffusers expose OVFlux2KleinPipeline without loading torch/transformers."""
    if "optimum.intel" in sys.modules:
        return hasattr(sys.modules["optimum.intel"], "OVFlux2KleinPipeline")
    if importlib.util.find_spec("diffusers") is None:
        return False
    spec = importlib.util.find_spec("optimum.intel")
    if spec is None:
        return False
    origin = spec.origin or ""
    if origin.endswith(".py") and Path(origin).is_file():
        try:
            return "OVFlux2KleinPipeline" in Path(origin).read_text(encoding="utf-8", errors="ignore")
        except OSError:
            pass
    from optimum.intel import OVFlux2KleinPipeline  # noqa: F401
    return True


def _openvino_dependency_status() -> dict[str, Any]:
    global _OPENVINO_DEPENDENCY_STATUS
    if _OPENVINO_DEPENDENCY_STATUS is not None:
        return dict(_OPENVINO_DEPENDENCY_STATUS)
    try:
        import openvino as ov
        if not _has_flux2_klein_pipeline():
            raise ImportError("OVFlux2KleinPipeline is unavailable in optimum.intel.")

        core = ov.Core()
        devices = [str(device) for device in core.available_devices]
        _OPENVINO_DEPENDENCY_STATUS = {
            "installed": True,
            "memory": {"CPU": device_memory(core, "CPU"), "INTEL_GPU": device_memory(core, "GPU")},
            "devices": devices,
            "hasGpu": any(device == "GPU" or device.startswith("GPU.") for device in devices),
            "message": "OpenVINO Flux.2 Klein runtime is available.",
        }
    except Exception as exc:
        _OPENVINO_DEPENDENCY_STATUS = {
            "installed": False,
            "devices": [],
            "hasGpu": False,
            "message": (
                "The OpenVINO Flux.2 Klein runtime is not installed. "
                "Run .\\scripts\\install-flux2-klein-deps.ps1."
            ),
            "error": str(exc),
        }
    return dict(_OPENVINO_DEPENDENCY_STATUS)


def _nvidia_dependency_status() -> dict[str, Any]:
    global _NVIDIA_DEPENDENCY_STATUS
    if _NVIDIA_DEPENDENCY_STATUS is not None:
        return dict(_NVIDIA_DEPENDENCY_STATUS)
    hardware_names = detect_nvidia_gpus()
    try:
        # The contrib package registers the OpenVINO device named NVIDIA.
        # Import it before creating Core(), as required by the plugin README.
        import openvino_nvidia  # noqa: F401
        import openvino as ov

        core = ov.Core()
        devices = [str(device) for device in core.available_devices]
        nvidia_devices = [
            device for device in devices if device == "NVIDIA" or device.startswith("NVIDIA.")
        ]
        _NVIDIA_DEPENDENCY_STATUS = {
            "installed": True,
            "memory": {"NVIDIA_GPU": device_memory(core, "NVIDIA")},
            "devices": devices,
            "cudaAvailable": bool(nvidia_devices),
            "deviceName": nvidia_devices[0] if nvidia_devices else "",
            "hardwareDetected": bool(hardware_names),
            "hardwareNames": list(hardware_names),
            "message": (
                f"OpenVINO NVIDIA plugin is available on {nvidia_devices[0]}."
                if nvidia_devices
                else "OpenVINO NVIDIA plugin is installed, but no NVIDIA device is available."
            ),
        }
    except Exception as exc:
        _NVIDIA_DEPENDENCY_STATUS = {
            "installed": False,
            "devices": [],
            "cudaAvailable": False,
            "deviceName": "",
            "hardwareDetected": bool(hardware_names),
            "hardwareNames": list(hardware_names),
            "message": (
                f"NVIDIA GPU detected ({hardware_names[0]}), but the OpenVINO NVIDIA plugin "
                "is not available. Build/install openvino_contrib/modules/nvidia_plugin "
                "and its CUDA dependencies."
                if hardware_names
                else "The OpenVINO NVIDIA plugin is not available. "
                "Build/install openvino_contrib/modules/nvidia_plugin and its CUDA dependencies."
            ),
            "error": str(exc),
        }
    return dict(_NVIDIA_DEPENDENCY_STATUS)


def _openvino_model_ready() -> bool:
    expected = [
        MODEL_DIR / "model_index.json",
        MODEL_DIR / "transformer" / "openvino_model.xml",
        MODEL_DIR / "transformer" / "openvino_model.bin",
        MODEL_DIR / "text_encoder" / "openvino_model.xml",
        MODEL_DIR / "text_encoder" / "openvino_model.bin",
        MODEL_DIR / "vae_decoder" / "openvino_model.xml",
        MODEL_DIR / "vae_decoder" / "openvino_model.bin",
    ]
    return all(path.exists() for path in expected)


def pipeline_class_name(device: str = DEFAULT_DEVICE, model="9b") -> str:
    index_path = model_dir_for(device, model) / "model_index.json"
    if not index_path.exists():
        return ""
    try:
        return str(json.loads(index_path.read_text(encoding="utf-8")).get("_class_name", "")).strip()
    except (OSError, ValueError, TypeError):
        return ""


def model_dir_for(device: str = DEFAULT_DEVICE, model="9b") -> Path:
    return MODEL_DIR if model == "9b" else MODELS_ROOT / model_spec(model)["folder"]


def _adapter_statuses(model="9b") -> list[dict[str, Any]]:
    nvidia = _nvidia_dependency_status()
    openvino = _openvino_dependency_status()
    openvino_model_ready = _openvino_model_ready() if model == "9b" else installed(MODELS_ROOT, model)
    shared_model_ready = openvino_model_ready

    statuses = [
        {
            "id": INTEL_GPU,
            "label": device_label(INTEL_GPU),
            "available": bool(openvino["installed"] and openvino["hasGpu"]),
            "runtimeReady": bool(openvino["installed"] and openvino["hasGpu"] and openvino_model_ready),
            "modelId": MODEL_ID,
            "modelDir": _display_path(MODEL_DIR),
            "runtimeBackend": "OpenVINO | Intel GPU",
            "note": (
                "Intel GPU is ready."
                if openvino["installed"] and openvino["hasGpu"] and openvino_model_ready
                else "Intel GPU model files are missing."
                if openvino["installed"] and openvino["hasGpu"]
                else "An Intel GPU was not detected by OpenVINO."
                if openvino["installed"]
                else openvino["message"]
            ),
            "supportsReferenceImage": True,
        },
        {
            "id": NVIDIA_GPU,
            "label": device_label(NVIDIA_GPU),
            "available": bool(nvidia["hardwareDetected"] or (nvidia["installed"] and nvidia["cudaAvailable"])),
            "runtimeReady": bool(nvidia["installed"] and nvidia["cudaAvailable"] and shared_model_ready),
            "modelId": MODEL_ID,
            "modelDir": _display_path(MODEL_DIR),
            "runtimeBackend": "OpenVINO | NVIDIA plugin",
            "note": (
                "OpenVINO NVIDIA plugin is ready."
                if nvidia["installed"] and nvidia["cudaAvailable"] and shared_model_ready
                else "The shared OpenVINO model files are missing."
                if nvidia["installed"] and nvidia["cudaAvailable"]
                else nvidia["message"]
            ),
            "hardwareNote": "Uses the same OpenVINO IR model as Intel GPU. Requires the OpenVINO NVIDIA plugin plus compatible CUDA libraries.",
            "supportsReferenceImage": True,
        },
        {
            "id": CPU,
            "label": device_label(CPU),
            "available": bool(openvino["installed"]),
            "runtimeReady": bool(openvino["installed"] and openvino_model_ready),
            "modelId": MODEL_ID,
            "modelDir": _display_path(MODEL_DIR),
            "runtimeBackend": "OpenVINO | CPU",
            "note": (
                "CPU fallback is ready."
                if openvino["installed"] and openvino_model_ready
                else "CPU model files are missing."
                if openvino["installed"]
                else openvino["message"]
            ),
            "supportsReferenceImage": True,
        },
    ]
    if model in LORA_MODEL_KEYS:
        for item in statuses:
            if item["id"] != INTEL_GPU:
                item["runtimeReady"] = False
                item["available"] = False
                item["note"] = "The LoRA-ready Klein model currently requires an Intel GPU."
    return statuses


def _select_device(requested: str, statuses: list[dict[str, Any]]) -> str:
    normalized = normalize_device(requested)
    if normalized != AUTO:
        return normalized
    by_id = {item["id"]: item for item in statuses}
    return select_auto_device(
        nvidia_available=bool(by_id[NVIDIA_GPU]["runtimeReady"]),
        intel_available=bool(by_id[INTEL_GPU]["runtimeReady"]),
        cpu_available=bool(by_id[CPU]["runtimeReady"]),
    )


def resolve_model(model="auto", device="AUTO"):
    if model != "auto":
        model_spec(model)
        return model
    available = [key for key in CATALOG if (_openvino_model_ready() if key == "9b" else installed(MODELS_ROOT,key))]
    return choose_model(model, available)


def model_status(device: str = DEFAULT_DEVICE, model="9b") -> dict[str, Any]:
    memory = {}
    for state in (_OPENVINO_DEPENDENCY_STATUS, _NVIDIA_DEPENDENCY_STATUS):
        if state: memory.update(state.get("memory", {}))
    devices = [normalize_device(device)] if normalize_device(device) != AUTO else [NVIDIA_GPU, INTEL_GPU]
    choices = [model] if model != "auto" else ["9b", "4b"]
    chosen = None
    pairs = [(choice, candidate) for choice in choices for candidate in devices]
    if model == "auto" and normalize_device(device) == AUTO:
        pairs = [(choice, candidate) for choice in choices for candidate in devices if candidate != CPU]
    for choice, candidate in pairs:
        candidates = {item["id"]: item for item in _adapter_statuses(choice)}
        if candidates[candidate]["runtimeReady"]:
            chosen = (choice, candidate)
            break
    resolved_model = resolve_model(model, device)
    model, selected = chosen or (
        resolved_model,
        _select_device(device, _adapter_statuses(resolved_model)),
    )
    statuses = _adapter_statuses(model)
    selected_status = next(item for item in statuses if item["id"] == selected)
    reported_memory = memory.get(selected)
    runtime_ready = bool(selected_status["runtimeReady"])
    for adapter in statuses:
        adapter["modelId"] = model_spec(model)["repo"]
        adapter["modelDir"] = str(model_dir_for(adapter["id"], model))
    return {
        "runtimeReady": runtime_ready,
        "selectedModel": model,
        "modelRevision": revision(MODELS_ROOT, model),
        "runtimeNote": selected_status["note"],
        "compatibility": "unmeasured",
        "systemMemory": system_memory(),
        "memoryBytes": reported_memory,
        "modelId": model_spec(model)["repo"],
        "modelDir": str(model_dir_for(device, model)),
        "pipelineClass": pipeline_class_name(selected, model),
        "runtimeBackend": selected_status["runtimeBackend"],
        "supportsReferenceImage": selected_status["supportsReferenceImage"],
        "requestedDevice": normalize_device(device),
        "selectedDevice": selected,
        "adapters": statuses,
        "defaultDevice": DEFAULT_DEVICE,
        "defaultWidth": DEFAULT_WIDTH,
        "defaultHeight": DEFAULT_HEIGHT,
        "defaultSteps": DEFAULT_STEPS,
        "defaultGuidance": DEFAULT_GUIDANCE,
    }


def release_pipeline() -> None:
    if _PIPELINE_CACHE["pipeline"] is None:
        return
    _PIPELINE_CACHE["key"] = None
    _PIPELINE_CACHE["pipeline"] = None
    gc.collect()
    try:
        import torch

        if torch.cuda.is_available():
            torch.cuda.empty_cache()
    except Exception:
        pass


def _concat_hidden_states(parts: list[Any]) -> Any:
    if hasattr(parts[0], "detach"):
        import torch
        return torch.cat(parts, dim=-1)
    import numpy as np
    return np.concatenate(parts, axis=-1)


def _normalize_text_encoder_output(output: Any, expected_width: int | None = None) -> Any:
    """Ensure dict outputs from OpenVINO Klein text encoders expose full `prompt_embeds`."""
    if not isinstance(output, dict):
        return output
    existing = output.get("prompt_embeds")
    if existing is not None:
        shape = getattr(existing, "shape", None)
        if expected_width is None or not shape or shape[-1] == expected_width:
            return output
    layer_keys = ("hidden_states.9", "hidden_states.18", "hidden_states.27")
    if all(key in output for key in layer_keys):
        return {**output, "prompt_embeds": _concat_hidden_states([output[key] for key in layer_keys])}
    hidden_states = output.get("hidden_states")
    if isinstance(hidden_states, (list, tuple)) and len(hidden_states) > 27:
        return {**output, "prompt_embeds": _concat_hidden_states([hidden_states[9], hidden_states[18], hidden_states[27]])}
    if existing is not None:
        return output
    if "last_hidden_state" in output:
        candidate = output["last_hidden_state"]
        shape = getattr(candidate, "shape", None)
        if expected_width is not None and shape and shape[-1] != expected_width:
            raise ValueError(
                f"This FLUX.2 Klein text encoder output width ({shape[-1]}) does not match the transformer ({expected_width}). "
                "Remove and reinstall the model in Models, or use a complete OpenVINO Klein export."
            )
        return {**output, "prompt_embeds": candidate}
    if len(output) == 1:
        return {**output, "prompt_embeds": next(iter(output.values()))}
    return output


def _expected_encoder_width(pipeline: Any) -> int | None:
    transformer = getattr(pipeline, "transformer", None)
    request = getattr(transformer, "model", None) or getattr(transformer, "request", None)
    inputs = getattr(request, "inputs", None) or ()
    for port in inputs:
        names = getattr(port, "names", None) or ()
        if "encoder_hidden_states" in names:
            pshape = getattr(port, "partial_shape", None)
            if pshape is not None and len(pshape) >= 3 and pshape[-1].is_static:
                return int(pshape[-1].get_length())
    config = getattr(transformer, "config", None)
    joint_dim = getattr(config, "joint_attention_dim", None)
    return int(joint_dim) if isinstance(joint_dim, int) and joint_dim > 0 else None


def _wrap_text_encoder_for_prompt_embeds(pipeline: Any) -> None:
    text_encoder = getattr(pipeline, "text_encoder", None)
    if text_encoder is None or getattr(text_encoder, "_fern_prompt_embeds_wrapped", False):
        return
    original_forward = getattr(text_encoder, "forward", None)
    if not callable(original_forward):
        return
    expected_width = _expected_encoder_width(pipeline)

    def wrapped_forward(*args: Any, **kwargs: Any) -> Any:
        return _normalize_text_encoder_output(original_forward(*args, **kwargs), expected_width=expected_width)

    text_encoder.forward = wrapped_forward
    text_encoder._fern_prompt_embeds_wrapped = True


def load_pipeline(*, device: str = DEFAULT_DEVICE, model="9b", use_uncensored_text_encoder: bool = False, log: Callable[[str], None] | None = None):
    import flux2_klein_lora
    flux2_klein_lora.release()
    selected = _select_device(device, _adapter_statuses(model))
    status = model_status(selected, model)
    if not status["runtimeReady"]:
        raise Flux2KleinNotReady(status["runtimeNote"])

    model_dir = model_dir_for(selected, model)
    if use_uncensored_text_encoder and model != "4b":
        raise ValueError("The optional uncensored text encoder is available for Klein 4B only.")
    optional_encoder_dir = MODELS_ROOT / "flux2-klein-4b-optional" / "text_encoder_uncensored"
    if not optional_encoder_dir.is_dir():
        optional_encoder_dir = model_dir / "text_encoder_uncensored"
    if use_uncensored_text_encoder and not all(
        (optional_encoder_dir / name).is_file()
        for name in ("config.json", "openvino_model.xml", "openvino_model.bin")
    ):
        raise Flux2KleinNotReady("The optional uncensored Klein 4B text encoder is not installed.")
    cache_key = (selected, str(model_dir), bool(use_uncensored_text_encoder))
    if _PIPELINE_CACHE["key"] == cache_key and _PIPELINE_CACHE["pipeline"] is not None:
        _log(log, f"Using cached Flux.2 Klein {model.upper()} pipeline on {device_label(selected)}.")
        return _PIPELINE_CACHE["pipeline"]

    cache_dir = OPENVINO_CACHE_DIR if model == "9b" else OPENVINO_CACHE_DIR.parent / "flux2-klein-4b"
    release_pipeline()
    cleanup = storage_manager.cleanup_cache(ROOT, cache_dir)
    if cleanup["removedFiles"]:
        _log(
            log,
            f"Cleaned {cleanup['removedFiles']} expired or oversized cache file(s).",
        )
    _log(log, f"Loading Flux.2 Klein {model.upper()}: {model_dir}")
    _log(log, f"Adapter: {device_label(selected)}")
    if use_uncensored_text_encoder:
        _log(log, "Using the optional uncensored Klein 4B text encoder.")

    if selected == NVIDIA_GPU:
        import openvino_nvidia  # noqa: F401
        import openvino as ov
        openvino_device = "NVIDIA"
    else:
        import openvino as ov
        openvino_device = "GPU" if selected == INTEL_GPU else "CPU"
    from optimum.intel import OVFlux2KleinPipeline

    policy = cleanup["policy"]
    cache_enabled = cleanup["freeBytes"] >= policy["reserveBytes"] + policy["maxBytes"]
    ov_config: dict[str, str] = {}
    if cache_enabled:
        cache_dir.mkdir(parents=True, exist_ok=True)
        ov.Core().set_property({"CACHE_DIR": str(cache_dir)})
        ov_config["CACHE_DIR"] = str(cache_dir)
    else:
        _log(log, "Generation cache disabled to protect free disk space.")

    _log(log, f"OpenVINO device: {openvino_device}")
    pipeline_options: dict[str, Any] = {"device": openvino_device, "ov_config": ov_config}
    if use_uncensored_text_encoder:
        pipeline_options["text_encoder"] = ov.Core().read_model(
            str(optional_encoder_dir / "openvino_model.xml")
        )
    pipeline = OVFlux2KleinPipeline.from_pretrained(str(model_dir), **pipeline_options)
    _wrap_text_encoder_for_prompt_embeds(pipeline)
    if cache_enabled:
        storage_manager.touch_cache(cache_dir)

    _PIPELINE_CACHE["key"] = cache_key
    _PIPELINE_CACHE["pipeline"] = pipeline
    return pipeline


def generate_image(
    *,
    prompt: str,
    output_dir: Path,
    width: int = DEFAULT_WIDTH,
    height: int = DEFAULT_HEIGHT,
    steps: int = DEFAULT_STEPS,
    guidance: float = DEFAULT_GUIDANCE,
    seed: int = 42,
    device: str = DEFAULT_DEVICE,
    model: str = "9b",
    use_uncensored_text_encoder: bool = False,
    loras: list[dict[str, Any]] | None = None,
    reference_image: Any | None = None,
    reference_images: list[Any] | None = None,
    compile_cache: Path | None = None,
    log: Callable[[str], None] | None = None,
) -> tuple[Path, float]:
    for label, value in (("Width", width), ("Height", height)):
        if value < 256 or value > 1920 or value % 16 != 0:
            raise ValueError(f"{label} must be 256 to 1920 and divisible by 16.")
    if steps < 1 or steps > 50:
        raise ValueError("Steps must be 1 to 50.")
    if guidance < 0 or guidance > 10:
        raise ValueError("Guidance must be 0 to 10.")
    selected = _select_device(device, _adapter_statuses(model))
    if selected not in {INTEL_GPU, NVIDIA_GPU, CPU}:
        raise ValueError("Device must be Auto-select, Intel GPU, NVIDIA GPU, or CPU.")

    output_dir.mkdir(parents=True, exist_ok=True)

    if model in LORA_MODEL_KEYS:
        if selected != INTEL_GPU:
            raise ValueError("The LoRA-ready Klein model currently requires an Intel GPU.")
        if guidance != 1.0:
            raise ValueError("The LoRA-ready Klein model uses guidance 1.0.")
        if use_uncensored_text_encoder and model != "4b-lora":
            raise ValueError("The optional uncensored text encoder is available for Klein 4B only.")
        if _PIPELINE_CACHE["pipeline"] is not None:
            release_pipeline()
        import flux2_klein_lora
        return flux2_klein_lora.generate(model_dir=model_dir_for(selected, model), selections=loras or [],
                                         prompt=prompt, output_dir=output_dir, width=width,
                                         height=height, steps=steps, seed=seed,
                                         optional_encoder_dir=(MODELS_ROOT / "flux2-klein-4b-optional" / "text_encoder_uncensored") if use_uncensored_text_encoder else None,
                                         reference_image=reference_image, reference_images=reference_images,
                                         model_size=model.removesuffix("-lora"), compile_cache=compile_cache, log=log)
    if loras:
        raise ValueError("Choose Klein 4B LoRA or Klein 9B LoRA to use adapters.")

    import torch

    pipeline = load_pipeline(
        device=selected,
        model=model,
        use_uncensored_text_encoder=use_uncensored_text_encoder,
        log=log,
    )
    # OpenVINO executes the model on the selected plugin device; the pipeline
    # uses a CPU torch generator for deterministic scheduler inputs on all
    # adapters, including the NVIDIA plugin.
    generator = torch.Generator("cpu").manual_seed(int(seed))
    _log(log, f"Seed: {seed}")
    _log(log, f"Resolution: {width}x{height} | {steps} steps | guidance {guidance:.1f}")
    images = reference_images if reference_images is not None else [reference_image] if reference_image is not None else []
    if len(images) > 4:
        raise ValueError("FLUX.2 Klein supports up to 4 reference images in Fern.")
    for index, image in enumerate(images):
        _log(log, f"Reference {index + 1}: {image.width}x{image.height}")

    def on_step_end(
        _pipeline: Any,
        step_index: int,
        _timestep: int,
        callback_kwargs: dict[str, Any],
    ) -> dict[str, Any]:
        _log(log, f"Step {step_index + 1}/{steps}")
        return callback_kwargs

    pipeline.set_progress_bar_config(disable=True)
    started = time.perf_counter()
    result = pipeline(
        prompt=prompt,
        image=images if len(images) > 1 else images[0] if images else None,
        height=height,
        width=width,
        num_inference_steps=steps,
        guidance_scale=guidance,
        generator=generator,
        callback_on_step_end=on_step_end,
    )

    stamp = datetime.now().strftime("%Y%m%d-%H%M%S")
    output_path = output_dir / f"flux2-klein-{model}-{stamp}-seed{seed}.png"
    save_image_atomic(result.images[0], output_path)
    elapsed = time.perf_counter() - started
    _log(log, f"Saved: {output_path}")
    _log(log, f"Elapsed: {elapsed:.1f}s")
    return output_path, elapsed

