"""Dual-slot GPU Memory & Multi-Model Deck coordinator for Fern."""
from __future__ import annotations

import os
import sys
import threading
import time
from itertools import accumulate
from pathlib import Path
from typing import Any, Callable

import gguf_metadata
import hardware_inventory
from chat_context import validate_context_size, validate_gguf_load_options
from text_generation_process import TextGenerationProcess

SLOT_IDS = ("slot-a", "slot-b")
SLOT_LABELS = {
    "slot-a": "Slot A · Primary",
    "slot-b": "Slot B · Secondary",
}
CONTEXT_PRESETS = (4096, 8192, 16384, 32768)
_RUNTIME_OVERHEAD_BYTES = 512 * 1024 * 1024  # ~512 MiB compute graph & scratch buffers
_WEIGHT_EXTENSIONS = {".gguf", ".bin", ".xml", ".safetensors", ".onnx", ".npz"}

_SIZE_CACHE_LOCK = threading.Lock()
_SIZE_CACHE: dict[str, tuple[float, int]] = {}


def measure_model_bytes(path_str: str | None, projector_path: str | None = None) -> int:
    """Measure on-disk weight bytes for a local GGUF file or OpenVINO/MLX model folder."""
    if not path_str:
        return 0
    total = 0
    for candidate in (path_str, projector_path):
        if not candidate:
            continue
        p = Path(candidate)
        try:
            stat = p.stat()
        except OSError:
            continue
        cache_key = str(p)
        mtime = float(stat.st_mtime)
        with _SIZE_CACHE_LOCK:
            cached = _SIZE_CACHE.get(cache_key)
            if cached and cached[0] == mtime:
                total += cached[1]
                continue
        size = 0
        if p.is_file():
            size = int(stat.st_size)
        elif p.is_dir():
            try:
                for entry in p.rglob("*"):
                    if entry.is_file() and (entry.suffix.lower() in _WEIGHT_EXTENSIONS or entry.stat().st_size > 1024 * 1024):
                        size += int(entry.stat().st_size)
            except OSError:
                pass
        with _SIZE_CACHE_LOCK:
            _SIZE_CACHE[cache_key] = (mtime, size)
        total += size
    return total


def estimate_context_kv_bytes(
    model_bytes: int,
    context_size: int,
    *,
    model_path: str | None = None,
    key_cache_type: str = "f16",
    value_cache_type: str = "f16",
) -> int:
    per_token: int | None = None
    context_tokens = max(512, int(context_size))
    if model_path and str(model_path).lower().endswith(".gguf"):
        context_tokens = gguf_metadata.padded_cache_context(context_tokens)
        try:
            meta = gguf_metadata.read_metadata(Path(model_path))
        except (OSError, ValueError):
            pass
        else:
            cache_by_layer = gguf_metadata.context_cache_bytes_by_layer(
                meta, context_size, min(context_size, 512),
                key_cache_type=key_cache_type, value_cache_type=value_cache_type,
            )
            if cache_by_layer is not None:
                return sum(cache_by_layer)
            per_token = gguf_metadata.kv_bytes_per_token(
                meta, key_cache_type=key_cache_type, value_cache_type=value_cache_type,
            )
    if not per_token or per_token <= 0:
        per_token = max(32_768, int((max(model_bytes, 1) / 1e9) * 28_000))
    return per_token * context_tokens


def estimate_total_bytes(
    model_bytes: int,
    context_size: int,
    *,
    projector_bytes: int = 0,
    model_path: str | None = None,
) -> tuple[int, int, int]:
    """Return (weights_bytes, kv_cache_bytes, total_bytes).

    KV cache is estimated from the language model's GGUF header (or language-model weight
    bytes), never inflated by an optional vision projector's weight size.
    """
    lm_bytes = max(0, int(model_bytes))
    proj_bytes = max(0, int(projector_bytes))
    weights = lm_bytes + proj_bytes
    kv = estimate_context_kv_bytes(lm_bytes, context_size, model_path=model_path) if lm_bytes > 0 else 0
    overhead = _RUNTIME_OVERHEAD_BYTES if weights > 0 else 0
    return weights, kv, weights + kv + overhead


def estimate_load_allocation(
    model: dict[str, Any], context_size: int, options: dict[str, Any], device: str,
    *, gpu_headroom_bytes: int | None = None, ram_available_bytes: int | None = None, shared_memory: bool = False,
) -> dict[str, Any]:
    """Estimate the selected text profile from file headers and the deck's buffer reserve."""
    path = Path(model["path"])
    gguf = model.get("format") == "gguf"
    requested = options.get("gpuLayers")
    cpu_only = device == "CPU" or requested == 0
    layout = None
    cache_by_layer = None
    key_cache_type = options.get("keyCacheType", "f16")
    value_cache_type = options.get("valueCacheType", "f16")
    if gguf:
        meta = gguf_metadata.read_metadata(path)
        files = gguf_metadata.model_files(path, meta)
        weights = sum(file.stat().st_size for file in files)
        micro_batch = min(context_size, options.get("promptBatch", 2048), options.get("microBatch", 512))
        cache_by_layer = gguf_metadata.context_cache_bytes_by_layer(
            meta, context_size, micro_batch, key_cache_type=key_cache_type, value_cache_type=value_cache_type,
        )
        if not cpu_only:
            blocks = int(meta.get(f"{meta['general.architecture']}.block_count", 0))
            try:
                layout = gguf_metadata.read_weight_layout(files, blocks)
            except (OSError, ValueError):
                pass
    else:
        weights = measure_model_bytes(str(path))
    kv_cache = sum(cache_by_layer) if cache_by_layer is not None else estimate_context_kv_bytes(
        weights, context_size, model_path=str(path),
        key_cache_type=key_cache_type, value_cache_type=value_cache_type,
    )
    total = weights + kv_cache + _RUNTIME_OVERHEAD_BYTES
    automatic = gguf and not cpu_only and requested in (None, "auto")
    offload = requested if type(requested) is int else 999
    gpu, ram = None, None
    fit = {}
    if cpu_only:
        gpu, ram = 0, total
    elif layout is not None:
        # llama.cpp offloads the output layer and the last N-1 repeating layers.
        # The output has no KV cache. The remaining KV is split by repeating layers.
        total_layers = len(layout.layer_bytes)
        if options.get("offloadKvCache") is False:
            gpu_cache = (0,) * total_layers
        elif cache_by_layer is not None:
            gpu_cache = tuple(accumulate(reversed(cache_by_layer)))
        else:
            gpu_cache = tuple(kv_cache * index // (total_layers - 1) for index in range(total_layers))
        total += layout.tied_output_bytes
        gpu_reserve = layout.tied_output_bytes + _RUNTIME_OVERHEAD_BYTES
        gpu_allocations = tuple(
            weights_on_gpu + cache_on_gpu + gpu_reserve
            for weights_on_gpu, cache_on_gpu in zip(accumulate(reversed(layout.layer_bytes)), gpu_cache)
        )
        gpu = gpu_allocations[min(offload, total_layers) - 1]
        ram = total - gpu
        if gpu_headroom_bytes is not None:
            fit_layers = next((
                count for count in range(min(total_layers, 999), 0, -1)
                if gpu_allocations[count - 1] <= gpu_headroom_bytes
            ), 0)
            # Less GPU offload cannot reduce the system RAM needed by the model.
            if fit_layers and ram_available_bytes is not None:
                required_ram = total if shared_memory else total - gpu_allocations[fit_layers - 1]
                if required_ram > ram_available_bytes:
                    fit_layers = 0
            fit = {"gpuFit": {"layers": fit_layers, "totalLayers": total_layers}}

    return {
        "totalBytes": total, "gpuBytes": gpu, "ramBytes": ram, "kvCacheBytes": kv_cache, "weightsBytes": weights,
        "mode": "cpu" if cpu_only else "automatic" if automatic else "gpu",
        **({"kvContextTokens": gguf_metadata.padded_cache_context(context_size)} if gguf else {}),
        **fit,
    }


def _slot_memory_estimate(
    model: dict[str, Any], context: int, options: dict[str, Any], device: str, previous_weights: int = 0,
    *, projector_device: str | None = None,
) -> dict[str, int | None]:
    projector_bytes = measure_model_bytes(model.get("projectorPath")) if projector_device else 0
    cpu_only = device == "CPU" or options.get("gpuLayers") == 0
    if model.get("format") == "gguf" and model.get("path"):
        try:
            estimate = estimate_load_allocation(model, context, options, device)
        except (OSError, ValueError):
            pass  # A model may outlive its files on disk.
        else:
            gpu, ram = estimate["gpuBytes"], estimate["ramBytes"]
            return {
                "weightsBytes": estimate["weightsBytes"] + projector_bytes,
                "kvCacheBytes": estimate["kvCacheBytes"],
                "estimatedTotalBytes": estimate["totalBytes"] + projector_bytes,
                "estimatedGpuBytes": gpu + (projector_bytes if projector_device == "GPU" else 0) if gpu is not None else None,
                "estimatedRamBytes": ram + (projector_bytes if projector_device == "CPU" else 0) if ram is not None else None,
            }
    model_bytes = model.get("bytes") or measure_model_bytes(model.get("path")) or previous_weights
    weights, kv, total = estimate_total_bytes(model_bytes, context, projector_bytes=projector_bytes, model_path=model.get("path"))
    return {
        "weightsBytes": weights,
        "kvCacheBytes": kv,
        "estimatedTotalBytes": total,
        "estimatedGpuBytes": 0 if cpu_only else None,
        "estimatedRamBytes": total if cpu_only else None,
    }


def _slot_gpu_bytes(slot: dict[str, Any]) -> int:
    if slot["status"] not in ("loaded", "loading") or slot.get("device") == "CPU":
        return 0
    gpu = slot.get("estimatedGpuBytes")
    return int(slot["estimatedTotalBytes"] if gpu is None else gpu)


def _image_gpu_bytes(resident: dict[str, Any] | None) -> int:
    if not resident or str(resident.get("device") or "GPU").upper() == "CPU":
        return 0
    return int(resident.get("estimatedTotalBytes") or 0)


def _idle_ttl_value(seconds: float) -> float:
    if not -threading.TIMEOUT_MAX <= seconds <= threading.TIMEOUT_MAX:
        raise ValueError("Choose a finite idle auto-unload timeout.")
    return max(0.0, seconds)


class ModelDeck:
    """Manages two independent warm model slots (Slot A + Slot B) and live GPU budget telemetry."""

    def __init__(
        self,
        *,
        primary_worker: TextGenerationProcess,
        secondary_worker: TextGenerationProcess,
        get_installed_models: Callable[[], list[dict[str, Any]]],
        build_load_command: Callable[[dict[str, Any], str], list[str]],
        worker_cwd: Path,
        worker_env: Callable[[], dict[str, str]],
        admission_lock: Any | None = None,
        check_busy: Callable[[], str | None] | None = None,
        get_primary_override: Callable[[], TextGenerationProcess] | None = None,
        on_swap: Callable[[TextGenerationProcess, TextGenerationProcess], None] | None = None,
        get_resident_image_model: Callable[[], dict[str, Any] | None] | None = None,
        eject_image_model: Callable[[], None] | None = None,
        idle_ttl_path: Path | None = None,
    ) -> None:
        self._lock = threading.RLock()
        self._workers: dict[str, TextGenerationProcess] = {
            "slot-a": primary_worker,
            "slot-b": secondary_worker,
        }
        self._last_synced_primary = primary_worker
        self._get_primary_override = get_primary_override
        self._on_swap = on_swap
        self._get_resident_image_model = get_resident_image_model
        self._eject_image_model = eject_image_model
        self._get_installed_models = get_installed_models
        self._build_load_command = build_load_command
        self._worker_cwd = worker_cwd
        self._worker_env = worker_env
        self._admission_lock = admission_lock
        self._check_busy = check_busy
        self._slots: dict[str, dict[str, Any]] = {
            slot_id: self._empty_slot(slot_id) for slot_id in SLOT_IDS
        }
        self._cancels: dict[str, threading.Event | None] = {"slot-a": None, "slot-b": None}
        self._speculative: dict[str, Any] = {"enabled": False, "draftModelId": None, "draftMax": 8}
        self._idle_ttl_path = idle_ttl_path
        if idle_ttl_path is not None:
            try:
                ttl = _idle_ttl_value(float(idle_ttl_path.read_text(encoding="utf-8")))
            except (OSError, ValueError):
                ttl = 0.0
            primary_worker.set_idle_ttl(ttl)
            secondary_worker.set_idle_ttl(ttl)

    def set_speculative(
        self,
        *,
        enabled: bool,
        draft_model_id: str | None = None,
        draft_max: int = 8,
    ) -> dict[str, Any]:
        clean_draft = str(draft_model_id or "").strip() or None
        clean_max = max(2, min(int(draft_max or 8), 16))
        if enabled:
            if not clean_draft:
                raise ValueError("Choose a smaller installed GGUF draft model to enable speculative decoding.")
            model = self._find_model(clean_draft)
            if model is None:
                raise ValueError("Selected draft model is not installed locally.")
            if str(model.get("format") or "gguf").lower() != "gguf":
                raise ValueError("Speculative decoding requires a GGUF draft model.")
        with self._lock:
            self._speculative = {
                "enabled": bool(enabled and clean_draft),
                "draftModelId": clean_draft,
                "draftMax": clean_max,
            }
        return self.snapshot()

    def speculative_config(self, target_model_id: str | None = None) -> dict[str, Any] | None:
        with self._lock:
            cfg = dict(self._speculative)
        if not cfg.get("enabled") or not cfg.get("draftModelId"):
            return None
        if target_model_id and cfg["draftModelId"] == target_model_id:
            return None
        draft = self._find_model(str(cfg["draftModelId"]))
        if not draft or str(draft.get("format") or "gguf").lower() != "gguf":
            return None
        return {
            "draftModelId": str(draft["id"]),
            "draftModelName": str(draft.get("name") or draft["id"]),
            "draftModelPath": str(draft["path"]),
            "draftMax": int(cfg.get("draftMax") or 8),
        }

    @staticmethod
    def _empty_slot(slot_id: str) -> dict[str, Any]:
        return {
            "slotId": slot_id,
            "label": SLOT_LABELS[slot_id],
            "status": "empty",
            "modelId": None,
            "modelName": None,
            "format": None,
            "device": None,
            "backend": None,
            "contextSize": 8192,
            "weightsBytes": 0,
            "kvCacheBytes": 0,
            "estimatedTotalBytes": 0,
            "estimatedGpuBytes": 0,
            "estimatedRamBytes": 0,
            "phase": None,
            "error": None,
            "loadedAt": None,
        }

    def _slot_worker_locked(self, slot_id: str) -> TextGenerationProcess:
        if slot_id == "slot-a" and self._get_primary_override is not None:
            current = self._get_primary_override()
            if current is not self._last_synced_primary:
                return current
        return self._workers[slot_id]

    def worker(self, slot_id: str) -> TextGenerationProcess:
        with self._lock:
            return self._slot_worker_locked(slot_id)

    def worker_for_model(self, model_id: str | None) -> TextGenerationProcess:
        """Route inference to whichever slot already holds `model_id` warm, defaulting to Slot A."""
        with self._lock:
            return self._slot_worker_locked(self._slot_for_model_locked(model_id))

    def worker_for_secondary_load(self, model_id: str) -> TextGenerationProcess:
        """Load into Slot B only if it can preserve the existing text models."""
        with self._lock:
            primary = self._slot_worker_locked("slot-a").resident_model()
            if primary and primary.get("modelId") == model_id:
                raise ValueError("This model is already loaded in Slot A.")
            worker = self._slot_worker_locked("slot-b")
            secondary = worker.resident_model()
            if secondary and secondary.get("modelId") != model_id:
                raise ValueError("Slot B already has a model loaded. Free it in Model Deck or turn off Keep loaded model.")
            return worker

    def restore_resident_model(
        self, worker: TextGenerationProcess, resident: dict[str, Any], *,
        notify: Callable[[str], None], cancel_event: threading.Event,
    ) -> str | None:
        """Restore a displaced model in its original worker after a failed load."""
        if cancel_event.is_set() or worker.resident_model() is not None:
            return None
        model_id = resident["modelId"]
        model = self._find_model(model_id)
        if model is None:
            return None
        gguf = resident.get("gguf") or {}
        notify(f"Restoring {model.get('name') or model_id}…")
        self._load_worker(
            worker, model, resident.get("device") or "AUTO",
            validate_context_size(gguf.get("contextSize"), model.get("maxContextSize")),
            gguf.get("loadOptions") or {}, on_phase=lambda _phase: None, cancel_event=cancel_event,
        )
        restored = worker.resident_model()
        return model_id if restored and restored.get("modelId") == model_id else None

    def _slot_for_model_locked(self, model_id: str | None) -> str:
        if model_id:
            resident = self._slot_worker_locked("slot-b").resident_model()
            if resident and resident.get("modelId") == model_id:
                return "slot-b"
        return "slot-a"

    def primary_resident_model(self) -> dict[str, Any] | None:
        """Return the currently active Slot A resident model (stable across swap_slots)."""
        with self._lock:
            return self._slot_worker_locked("slot-a").resident_model()

    def request_stop_all(self, cancel_event: threading.Event) -> None:
        """Request cooperative cancellation on both deck workers regardless of swaps."""
        with self._lock:
            workers = (self._slot_worker_locked("slot-a"), self._slot_worker_locked("slot-b"))
        for worker in workers:
            worker.request_stop(cancel_event)

    def unload_model(self, model_id: str) -> None:
        """Release a resident model without disturbing another slot's load."""
        with self._lock:
            targets: list[tuple[str, TextGenerationProcess]] = []
            for slot_id in SLOT_IDS:
                worker = self._slot_worker_locked(slot_id)
                res = worker.resident_model()
                slot = self._slots[slot_id]
                resident_matches = bool(res and res.get("modelId") == model_id)
                if slot["status"] == "loading" and (resident_matches or slot["modelId"] == model_id):
                    raise RuntimeError("Wait for the model load in this slot to finish before unloading it.")
                if resident_matches:
                    targets.append((slot_id, worker))
        for slot_id, worker in targets:
            worker.unload(model_id)
            with self._lock:
                self._slots[slot_id] = self._empty_slot(slot_id)

    def _assert_not_busy(self) -> None:
        if self._check_busy is not None:
            reason = self._check_busy()
            if reason:
                raise RuntimeError(reason)

    def resident_models(self) -> list[dict[str, Any]]:
        """Return all currently resident models across both slots."""
        out: list[dict[str, Any]] = []
        with self._lock:
            for slot_id in SLOT_IDS:
                res = self._slot_worker_locked(slot_id).resident_model()
                if res:
                    out.append({"slotId": slot_id, **res})
        return out

    def is_loading(self) -> bool:
        """Return True if either deck slot is currently loading a model."""
        with self._lock:
            return any(slot.get("status") == "loading" for slot in self._slots.values())

    def set_idle_ttl(self, seconds: float) -> float:
        ttl = _idle_ttl_value(seconds)
        with self._lock:
            if path := self._idle_ttl_path:
                path.parent.mkdir(parents=True, exist_ok=True)
                temporary = path.with_suffix(".tmp")
                temporary.write_text(f"{ttl}\n", encoding="utf-8")
                temporary.replace(path)
            for slot_id in SLOT_IDS:
                self._slot_worker_locked(slot_id).set_idle_ttl(ttl)
            return ttl

    def idle_ttl_seconds(self) -> float:
        with self._lock:
            return self._slot_worker_locked("slot-a").idle_ttl_seconds()

    def close_all(self) -> None:
        workers_to_close: list[TextGenerationProcess] = []
        with self._lock:
            for slot_id in SLOT_IDS:
                cancel = self._cancels.get(slot_id)
                if cancel is not None:
                    cancel.set()
                    self._cancels[slot_id] = None
                workers_to_close.append(self._slot_worker_locked(slot_id))
                self._slots[slot_id] = self._empty_slot(slot_id)
        for worker in workers_to_close:
            worker.close()

    def _find_model(self, model_id: str) -> dict[str, Any] | None:
        for model in self._get_installed_models():
            if model.get("id") == model_id and model.get("installed"):
                return model
        return None

    def estimate_load(
        self, model_id: str, *, device: str, context_size: object, load_options: object, slot_id: str | None = None,
    ) -> dict[str, Any]:
        if slot_id is not None and slot_id not in SLOT_IDS:
            raise ValueError("Choose slot-a or slot-b.")
        installed = {str(model["id"]): model for model in self._get_installed_models() if model.get("installed")}
        model = installed.get(model_id)
        if model is None:
            raise ValueError("Selected model is not installed locally.")
        if device not in ("AUTO", "GPU", "CPU"):
            raise ValueError("Choose Auto, GPU, or CPU.")
        ctx = validate_context_size(context_size, model.get("maxContextSize"))
        options = validate_gguf_load_options(load_options, ctx, allowed_draft_paths=set())
        if options and model.get("format") != "gguf":
            raise ValueError("These load settings require a GGUF model.")
        cpu_only = device == "CPU" or options.get("gpuLayers") == 0
        projector_bytes = measure_model_bytes(model.get("projectorPath"))
        hw = hardware_inventory.probe_hardware()
        gpu = hw.get("primaryGpu") or {}
        ram = hw.get("memory") or {}
        intel_metal_budget = hardware_inventory.experimental_intel_metal_budget() if not gpu and not cpu_only else None
        free_gpu_bytes = gpu.get("freeMemoryBytes")
        gpu_budget = gpu.get("availableMemoryBytes") or gpu.get("totalMemoryBytes") or intel_metal_budget
        if free_gpu_bytes is not None or gpu.get("vendor") == "apple":
            gpu_budget = gpu.get("totalMemoryBytes") or gpu_budget
        with self._lock:
            destination = slot_id or self._slot_for_model_locked(model_id)
            other = "slot-a" if destination == "slot-b" else "slot-b"
            destination_state = self._sync_slot_locked(destination, installed)
            other_state = self._sync_slot_locked(other, installed)
        impact = {"slotId": destination}
        if destination_state["status"] == "loaded" and destination_state["modelId"] != model_id:
            impact["replaces"] = destination_state["modelName"]
        if other_state["status"] == "loaded" and other_state["modelId"] != model_id:
            impact["keeps"] = other_state["modelName"]
        headroom = gpu_budget
        retained_bytes = 0
        if gpu_budget is not None and not cpu_only:
            retained_bytes = _slot_gpu_bytes(other_state)
            reclaimable_bytes = _slot_gpu_bytes(destination_state) if free_gpu_bytes is not None else 0
            image_bytes = 0
            if self._get_resident_image_model and (slot_id is not None or free_gpu_bytes is not None):
                image_bytes = _image_gpu_bytes(self._get_resident_image_model())
            if slot_id is None:
                reclaimable_bytes += image_bytes  # Normal chat releases the image runtime before loading.
            else:
                retained_bytes += image_bytes
            headroom = max(0, gpu_budget - retained_bytes)
            # Free VRAM already reflects currently loaded models.
            if free_gpu_bytes is not None:
                headroom = min(headroom, free_gpu_bytes + reclaimable_bytes)
        shared_memory = bool(gpu.get("integrated") or intel_metal_budget)
        estimate = estimate_load_allocation(
            model, ctx, options, device, gpu_headroom_bytes=headroom,
            ram_available_bytes=ram.get("availableBytes"), shared_memory=shared_memory,
        )
        return {
            **estimate,
            "textSlotImpact": impact,
            "gpuBudgetBytes": gpu_budget,
            "gpuHeadroomBytes": headroom,
            "retainedGpuBytes": retained_bytes,
            "ramAvailableBytes": ram.get("availableBytes"),
            "sharedMemory": shared_memory,
            **({"visionProjector": {
                "bytes": projector_bytes,
                "device": "GPU" if sys.platform == "darwin" and estimate["mode"] != "cpu" else "CPU",
            }} if projector_bytes else {}),
        }

    def _sync_slot_locked(self, slot_id: str, installed_by_id: dict[str, dict[str, Any]]) -> dict[str, Any]:
        slot = dict(self._slots[slot_id])
        resident = self._slot_worker_locked(slot_id).resident_model()
        if slot["status"] == "loading":
            return slot
        if resident and resident.get("modelId"):
            model_id = str(resident["modelId"])
            meta = installed_by_id.get(model_id)
            gguf = resident.get("gguf") or {}
            ctx = int(gguf.get("contextSize") or slot.get("contextSize") or 8192)
            device = str(resident.get("device") or slot.get("device") or "GPU")
            options = gguf.get("loadOptions") or {}
            placement = resident.get("modelPlacement") or {}
            actual_layers = placement.get("gpuLayers")
            actual_options = {**options, "gpuLayers": actual_layers} if type(actual_layers) is int else options
            memory = _slot_memory_estimate(
                meta or {}, ctx, actual_options, device, int(slot.get("weightsBytes") or 0),
                projector_device=resident.get("projectorDevice"),
            )
            slot.update(
                status="loaded",
                modelId=model_id,
                modelName=(meta.get("name") if meta else slot.get("modelName") or model_id),
                format=(meta.get("format") if meta else slot.get("format") or "gguf"),
                device=device,
                backend=str(resident.get("backend") or slot.get("backend") or "gguf"),
                contextSize=ctx,
                loadOptions=options,
                **memory,
                phase=None,
                error=None,
                loadedAt=slot.get("loadedAt") or time.time(),
            )
            self._slots[slot_id] = slot
            return slot

        # Worker is not resident (idle TTL unloaded it, or never loaded).
        if slot["status"] == "loaded":
            empty = self._empty_slot(slot_id)
            self._slots[slot_id] = empty
            return empty
        return slot

    def _load_worker(
        self, worker: TextGenerationProcess, model: dict[str, Any], device: str,
        context_size: int, options: dict[str, Any], *, on_phase: Callable[[str], None], cancel_event: threading.Event,
    ) -> dict[str, Any]:
        return worker.generate(
            model_path=str(model["path"]),
            device=device,
            command=self._build_load_command(model, device),
            request={
                "op": "load", "modelId": model["id"], "contextSize": context_size,
                "ggufArchitecture": model.get("architecture"),
                **({"loadOptions": options} if options else {}),
            },
            cwd=self._worker_cwd,
            env=self._worker_env(),
            on_token=lambda _token: None,
            on_phase=on_phase,
            cancel_event=cancel_event,
        )

    def load_slot(
        self,
        slot_id: str,
        model_id: str,
        *,
        device: str = "AUTO",
        context_size: int | None = None,
        load_options: dict[str, Any] | None = None,
    ) -> dict[str, Any]:
        if slot_id not in SLOT_IDS:
            raise ValueError("Choose slot-a or slot-b.")
        model = self._find_model(model_id)
        if model is None:
            raise ValueError("Selected model is not installed locally.")
        clean_device = device if device in ("AUTO", "GPU", "CPU") else "AUTO"
        ctx = validate_context_size(context_size, model.get("maxContextSize"))
        gguf = model.get("format") == "gguf"
        options = validate_gguf_load_options(load_options, ctx, allowed_draft_paths=set())
        if options and not gguf:
            raise ValueError("These load settings require a GGUF model.")
        other_slot = "slot-b" if slot_id == "slot-a" else "slot-a"

        def _prepare() -> tuple[threading.Event, threading.Event | None, TextGenerationProcess]:
            with self._lock:
                self._assert_not_busy()
                installed_by_id = {str(m["id"]): m for m in self._get_installed_models() if m.get("installed")}
                other_state = self._sync_slot_locked(other_slot, installed_by_id)
                if other_state.get("status") in ("loaded", "loading") and other_state.get("modelId") == model_id:
                    raise ValueError(f"{model.get('name') or model_id} is already active in {SLOT_LABELS[other_slot]}.")

                prev_cancel = self._cancels.get(slot_id)
                if prev_cancel is not None:
                    prev_cancel.set()
                cancel_event = threading.Event()
                self._cancels[slot_id] = cancel_event

                self._slots[slot_id] = {
                    "slotId": slot_id,
                    "label": SLOT_LABELS[slot_id],
                    "status": "loading",
                    "modelId": model_id,
                    "modelName": str(model.get("name") or model_id),
                    "format": str(model.get("format") or "gguf"),
                    "device": clean_device,
                    "backend": None,
                    "contextSize": ctx,
                    "loadOptions": options,
                    **_slot_memory_estimate(model, ctx, options, clean_device),
                    "phase": "Starting model worker…",
                    "error": None,
                    "loadedAt": None,
                }
                return cancel_event, prev_cancel, self._slot_worker_locked(slot_id)

        if self._admission_lock is not None:
            with self._admission_lock:
                cancel_event, prev_cancel, worker = _prepare()
        else:
            cancel_event, prev_cancel, worker = _prepare()
        if prev_cancel is not None:
            worker.request_stop(prev_cancel)

        def _run_load() -> None:
            try:
                load_opts = dict(options)
                if gguf:
                    spec_cfg = self.speculative_config(model_id)
                    if spec_cfg:
                        load_opts["draftModelPath"] = spec_cfg["draftModelPath"]
                        load_opts["draftMax"] = spec_cfg["draftMax"]
                result = self._load_worker(
                    worker, model, clean_device, ctx, load_opts,
                    on_phase=lambda text: self._update_loading_phase(slot_id, cancel_event, text),
                    cancel_event=cancel_event,
                )
                with self._lock:
                    if self._cancels.get(slot_id) is not cancel_event or cancel_event.is_set():
                        return
                    resident = worker.resident_model() or {}
                    self._slots[slot_id].update(
                        status="loaded",
                        device=str(resident.get("device") or result.get("device") or clean_device),
                        backend=str(resident.get("backend") or result.get("backend") or model.get("format") or "gguf"),
                        phase=None,
                        error=None,
                        loadedAt=time.time(),
                    )
            except Exception as error:
                with self._lock:
                    if self._cancels.get(slot_id) is not cancel_event:
                        return
                    if cancel_event.is_set():
                        self._slots[slot_id] = self._empty_slot(slot_id)
                        return
                    self._slots[slot_id].update(
                        status="error",
                        phase=None,
                        error=str(error),
                    )
            finally:
                with self._lock:
                    if self._cancels.get(slot_id) is cancel_event:
                        self._cancels[slot_id] = None

        threading.Thread(target=_run_load, daemon=True, name=f"fern-deck-load-{slot_id}").start()
        return self.snapshot()

    def _update_loading_phase(self, slot_id: str, cancel_event: threading.Event, phase: str) -> None:
        with self._lock:
            if self._cancels.get(slot_id) is cancel_event and self._slots[slot_id].get("status") == "loading":
                self._slots[slot_id]["phase"] = phase

    def eject_slot(self, slot_id: str) -> dict[str, Any]:
        if slot_id == "image":
            def _eject_image() -> None:
                self._assert_not_busy()
                if self._eject_image_model is not None:
                    self._eject_image_model()
            if self._admission_lock is not None:
                with self._admission_lock:
                    _eject_image()
            else:
                _eject_image()
            return self.snapshot()
        if slot_id == "all":
            if self._admission_lock is not None:
                with self._admission_lock:
                    self._assert_not_busy()
                    self.close_all()
                    if self._eject_image_model is not None:
                        self._eject_image_model()
            else:
                self._assert_not_busy()
                self.close_all()
                if self._eject_image_model is not None:
                    self._eject_image_model()
            return self.snapshot()
        if slot_id not in SLOT_IDS:
            raise ValueError("Choose slot-a, slot-b, image, or all.")

        def _eject() -> TextGenerationProcess:
            with self._lock:
                self._assert_not_busy()
                cancel = self._cancels.get(slot_id)
                if cancel is not None:
                    cancel.set()
                    self._cancels[slot_id] = None
                worker = self._slot_worker_locked(slot_id)
                self._slots[slot_id] = self._empty_slot(slot_id)
                return worker

        if self._admission_lock is not None:
            with self._admission_lock:
                worker = _eject()
        else:
            worker = _eject()
        worker.close()
        return self.snapshot()

    def swap_slots(self) -> dict[str, Any]:
        def _swap() -> None:
            with self._lock:
                self._assert_not_busy()
                installed_by_id = {str(m["id"]): m for m in self._get_installed_models() if m.get("installed")}
                a_state = self._sync_slot_locked("slot-a", installed_by_id)
                b_state = self._sync_slot_locked("slot-b", installed_by_id)
                if a_state.get("status") == "loading" or b_state.get("status") == "loading":
                    raise RuntimeError("Wait for model loading to finish before swapping slots.")
                slot_a_worker = self._slot_worker_locked("slot-a")
                slot_b_worker = self._slot_worker_locked("slot-b")
                self._workers["slot-a"], self._workers["slot-b"] = slot_b_worker, slot_a_worker
                self._last_synced_primary = self._workers["slot-a"]
                if self._on_swap is not None:
                    self._on_swap(self._workers["slot-a"], self._workers["slot-b"])
                self._slots["slot-a"] = {**b_state, "slotId": "slot-a", "label": SLOT_LABELS["slot-a"]}
                self._slots["slot-b"] = {**a_state, "slotId": "slot-b", "label": SLOT_LABELS["slot-b"]}

        if self._admission_lock is not None:
            with self._admission_lock:
                _swap()
        else:
            _swap()
        return self.snapshot()

    def snapshot(self, *, force_hardware_refresh: bool = False) -> dict[str, Any]:
        hw = hardware_inventory.probe_hardware(force_refresh=force_hardware_refresh, include_openvino=False)
        raw_models = self._get_installed_models()
        installed_models = [m for m in raw_models if m.get("installed")]
        installed_by_id = {str(m["id"]): m for m in installed_models}
        all_by_id = {str(m["id"]): m for m in raw_models if m.get("id")}

        with self._lock:
            slots = [self._sync_slot_locked(slot_id, installed_by_id) for slot_id in SLOT_IDS]
            ttl = self._slot_worker_locked("slot-a").idle_ttl_seconds()

        # Ensure any actively loaded/resident model is always represented in installed_models
        # even if a transient stat/inspection hiccuped during generation.
        for s in slots:
            mid = s.get("modelId")
            if s.get("status") in ("loaded", "loading") and mid and str(mid) not in installed_by_id:
                fallback = all_by_id.get(str(mid)) or {
                    "id": str(mid),
                    "name": s.get("modelName") or str(mid),
                    "format": s.get("format") or "gguf",
                    "installed": True,
                }
                installed_models.append({**fallback, "installed": True})
                installed_by_id[str(mid)] = installed_models[-1]

        image_resident = self._get_resident_image_model() if self._get_resident_image_model is not None else None
        image_gpu_bytes = _image_gpu_bytes(image_resident)

        primary_gpu = hw.get("primaryGpu")
        mem = hw.get("memory") or {}
        ram_total = int(mem.get("totalBytes") or 0)
        reported_ram_available = mem.get("availableBytes")
        ram_avail = int(reported_ram_available if reported_ram_available is not None else ram_total)
        gpu_total = int((primary_gpu or {}).get("totalMemoryBytes") or 0)
        reported_gpu_available = (primary_gpu or {}).get("availableMemoryBytes")
        gpu_budget = int(reported_gpu_available if reported_gpu_available is not None else gpu_total)
        ram_headroom = min(ram_avail, int(ram_total * 0.80))

        slot_a_bytes, slot_b_bytes = map(_slot_gpu_bytes, slots)
        used_gpu_bytes = slot_a_bytes + slot_b_bytes + image_gpu_bytes
        remaining_gpu_bytes = max(0, gpu_budget - used_gpu_bytes)
        utilization_pct = min(999, int(round((used_gpu_bytes / gpu_budget) * 100))) if gpu_budget > 0 else 0
        loaded_count = sum(1 for s in slots if s["status"] == "loaded") + (1 if image_resident else 0)

        loaded_slot_by_model = {
            str(s["modelId"]): s["slotId"]
            for s in slots
            if s["status"] in ("loaded", "loading") and s.get("modelId")
        }

        catalog: list[dict[str, Any]] = []
        for model in installed_models:
            mid = str(model["id"])
            m_bytes = model.get("bytes") or measure_model_bytes(model.get("path"))
            m_path = model.get("path")
            weights, kv_8k, total_8k = estimate_total_bytes(m_bytes, 8192, model_path=m_path)
            ctx_estimates = {
                str(c): estimate_total_bytes(m_bytes, c, model_path=m_path)[2]
                for c in CONTEXT_PRESETS
            }
            loaded_in = loaded_slot_by_model.get(mid)

            if loaded_in:
                rem_verdict = "loaded"
                rem_label = "In Slot A" if loaded_in == "slot-a" else "In Slot B"
            elif gpu_budget > 0 and total_8k <= int(remaining_gpu_bytes * 0.94):
                rem_verdict = "fits-remaining"
                rem_label = "Fits remaining GPU"
            elif remaining_gpu_bytes > 0 and total_8k <= int(remaining_gpu_bytes * 1.35) and total_8k <= ram_headroom:
                rem_verdict = "partial-offload"
                rem_label = "Partial GPU offload"
            elif gpu_budget > 0 and total_8k <= int(gpu_budget * 0.94):
                rem_verdict = "needs-eject"
                rem_label = "Fits after eject"
            elif ram_headroom > 0 and total_8k <= ram_headroom:
                rem_verdict = "cpu-only"
                rem_label = "Fits available RAM"
            elif not gpu_budget and not ram_total:
                rem_verdict = "unknown"
                rem_label = "Memory estimate unavailable"
            else:
                rem_verdict = "too-large"
                rem_label = "Exceeds memory" if gpu_budget else "Exceeds available RAM"

            catalog.append({
                "id": mid,
                "name": str(model.get("name") or mid),
                "format": str(model.get("format") or "gguf"),
                "architecture": model.get("architecture"),
                "supportsVision": bool(model.get("supportsVision")),
                "supportsReasoning": bool(model.get("supportsReasoning")),
                "weightsBytes": weights,
                "kvCacheBytes": kv_8k,
                "estimatedTotalBytes": total_8k,
                "contextEstimates": ctx_estimates,
                "loadedSlot": loaded_in,
                "remainingFit": {
                    "verdict": rem_verdict,
                    "label": rem_label,
                },
            })

        with self._lock:
            spec_cfg = dict(self._speculative)
        draft_meta = installed_by_id.get(str(spec_cfg.get("draftModelId") or ""))
        speculative = {
            "enabled": bool(spec_cfg.get("enabled") and draft_meta),
            "draftModelId": str(draft_meta["id"]) if draft_meta else None,
            "draftModelName": str(draft_meta.get("name") or draft_meta["id"]) if draft_meta else None,
            "draftMax": int(spec_cfg.get("draftMax") or 8),
        }

        return {
            "budget": {
                "gpuName": (primary_gpu or {}).get("name") or "System Memory (CPU)",
                "gpuVendor": (primary_gpu or {}).get("vendor") or "cpu",
                "gpuDeviceType": (primary_gpu or {}).get("deviceType") or "CPU",
                "gpuIntegrated": bool((primary_gpu or {}).get("integrated")),
                "gpuTotalBytes": gpu_total,
                "gpuAvailableBytes": gpu_budget,
                "ramTotalBytes": ram_total,
                "ramAvailableBytes": ram_avail,
                "slotABytes": slot_a_bytes,
                "slotBBytes": slot_b_bytes,
                "usedByModelsBytes": used_gpu_bytes,
                "remainingGpuBytes": remaining_gpu_bytes,
                "utilizationPct": utilization_pct,
                "overBudget": gpu_budget > 0 and used_gpu_bytes > gpu_budget,
                "loadedCount": loaded_count,
            },
            "slots": slots,
            "residentImageModel": image_resident,
            "installedModels": catalog,
            "idleTtlSeconds": ttl,
            "speculative": speculative,
            "timestamp": time.time(),
        }
