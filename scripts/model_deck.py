"""Dual-slot GPU Memory & Multi-Model Deck coordinator for Fern."""
from __future__ import annotations

import os
import threading
import time
from pathlib import Path
from typing import Any, Callable

import gguf_metadata
import hardware_inventory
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
) -> int:
    per_token: int | None = None
    if model_path and str(model_path).lower().endswith(".gguf"):
        try:
            meta = gguf_metadata.read_metadata(Path(model_path))
            per_token = gguf_metadata.kv_bytes_per_token(meta)
        except (OSError, ValueError):
            per_token = None
    if not per_token or per_token <= 0:
        per_token = max(32_768, int((max(model_bytes, 1) / 1e9) * 28_000))
    return int(per_token * max(512, int(context_size)))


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
            if model_id:
                for slot_id in ("slot-b", "slot-a"):
                    w = self._slot_worker_locked(slot_id)
                    resident = w.resident_model()
                    if resident and resident.get("modelId") == model_id:
                        return w
            return self._slot_worker_locked("slot-a")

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
        """Unload `model_id` from whichever deck slot holds it and clear that slot's state."""
        with self._lock:
            targets: list[tuple[str, TextGenerationProcess]] = []
            for slot_id in SLOT_IDS:
                worker = self._slot_worker_locked(slot_id)
                res = worker.resident_model()
                if res and res.get("modelId") == model_id:
                    targets.append((slot_id, worker))
                    self._slots[slot_id] = self._empty_slot(slot_id)
            if not targets:
                targets.append(("slot-a", self._slot_worker_locked("slot-a")))
        for _slot_id, worker in targets:
            worker.unload(model_id)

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
        with self._lock:
            ttl = self._slot_worker_locked("slot-a").set_idle_ttl(seconds)
            self._slot_worker_locked("slot-b").set_idle_ttl(seconds)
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

    def _sync_slot_locked(self, slot_id: str, installed_by_id: dict[str, dict[str, Any]]) -> dict[str, Any]:
        slot = dict(self._slots[slot_id])
        resident = self._slot_worker_locked(slot_id).resident_model()
        if slot["status"] == "loading":
            return slot
        if resident and resident.get("modelId"):
            model_id = str(resident["modelId"])
            meta = installed_by_id.get(model_id)
            ctx = int(slot.get("contextSize") or 8192)
            model_bytes = measure_model_bytes(meta.get("path")) if meta else int(slot.get("weightsBytes") or 0)
            proj_bytes = measure_model_bytes(meta.get("projectorPath")) if meta else 0
            weights, kv, total = estimate_total_bytes(
                model_bytes,
                ctx,
                projector_bytes=proj_bytes,
                model_path=meta.get("path") if meta else None,
            )
            slot.update(
                status="loaded",
                modelId=model_id,
                modelName=(meta.get("name") if meta else slot.get("modelName") or model_id),
                format=(meta.get("format") if meta else slot.get("format") or "gguf"),
                device=str(resident.get("device") or slot.get("device") or "GPU"),
                backend=str(resident.get("backend") or slot.get("backend") or "gguf"),
                contextSize=ctx,
                weightsBytes=weights,
                kvCacheBytes=kv,
                estimatedTotalBytes=total,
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

    def load_slot(
        self,
        slot_id: str,
        model_id: str,
        *,
        device: str = "AUTO",
        context_size: int = 8192,
    ) -> dict[str, Any]:
        if slot_id not in SLOT_IDS:
            raise ValueError("Choose slot-a or slot-b.")
        model = self._find_model(model_id)
        if model is None:
            raise ValueError("Selected model is not installed locally.")
        clean_device = device if device in ("AUTO", "GPU", "CPU") else "AUTO"
        ctx = max(1024, min(int(context_size or 8192), 131072))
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

                model_bytes = measure_model_bytes(model.get("path"))
                proj_bytes = measure_model_bytes(model.get("projectorPath"))
                weights, kv, total = estimate_total_bytes(
                    model_bytes,
                    ctx,
                    projector_bytes=proj_bytes,
                    model_path=model.get("path"),
                )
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
                    "weightsBytes": weights,
                    "kvCacheBytes": kv,
                    "estimatedTotalBytes": total,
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
                cmd = self._build_load_command(model, clean_device)
                load_opts: dict[str, Any] = {}
                if str(model.get("format") or "gguf").lower() == "gguf":
                    spec_cfg = self.speculative_config(model_id)
                    if spec_cfg:
                        load_opts["draftModelPath"] = spec_cfg["draftModelPath"]
                        load_opts["draftMax"] = spec_cfg["draftMax"]
                result = worker.generate(
                    model_path=str(model["path"]),
                    device=clean_device,
                    command=cmd,
                    request={
                        "op": "load",
                        "modelId": model_id,
                        "contextSize": ctx,
                        "ggufArchitecture": model.get("architecture"),
                        **({"loadOptions": load_opts} if load_opts else {}),
                    },
                    cwd=self._worker_cwd,
                    env=self._worker_env(),
                    on_token=lambda _t: None,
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
        image_gpu_bytes = (
            int(image_resident.get("estimatedTotalBytes") or 0)
            if image_resident and str(image_resident.get("device") or "GPU").upper() != "CPU"
            else 0
        )

        primary_gpu = hw.get("primaryGpu")
        mem = hw.get("memory") or {}
        ram_total = int(mem.get("totalBytes") or 0)
        ram_avail = int(mem.get("availableBytes") or ram_total)
        gpu_total = int((primary_gpu or {}).get("totalMemoryBytes") or 0)
        gpu_avail = int((primary_gpu or {}).get("availableMemoryBytes") or gpu_total)
        # Fallback to 70% of system RAM budget on CPU-only machines so the gauge stays informative.
        effective_budget = gpu_avail if gpu_avail > 0 else int(ram_total * 0.70)

        slot_a_bytes = int(slots[0]["estimatedTotalBytes"]) if slots[0]["status"] in ("loaded", "loading") and slots[0].get("device") != "CPU" else 0
        slot_b_bytes = int(slots[1]["estimatedTotalBytes"]) if slots[1]["status"] in ("loaded", "loading") and slots[1].get("device") != "CPU" else 0
        used_gpu_bytes = slot_a_bytes + slot_b_bytes + image_gpu_bytes
        remaining_gpu_bytes = max(0, effective_budget - used_gpu_bytes)
        utilization_pct = min(999, int(round((used_gpu_bytes / effective_budget) * 100))) if effective_budget > 0 else 0
        loaded_count = sum(1 for s in slots if s["status"] == "loaded") + (1 if image_resident else 0)

        loaded_slot_by_model = {
            str(s["modelId"]): s["slotId"]
            for s in slots
            if s["status"] in ("loaded", "loading") and s.get("modelId")
        }

        catalog: list[dict[str, Any]] = []
        for model in installed_models:
            mid = str(model["id"])
            m_bytes = measure_model_bytes(model.get("path"))
            p_bytes = measure_model_bytes(model.get("projectorPath"))
            m_path = model.get("path")
            weights, kv_8k, total_8k = estimate_total_bytes(m_bytes, 8192, projector_bytes=p_bytes, model_path=m_path)
            ctx_estimates = {
                str(c): estimate_total_bytes(m_bytes, c, projector_bytes=p_bytes, model_path=m_path)[2]
                for c in CONTEXT_PRESETS
            }
            loaded_in = loaded_slot_by_model.get(mid)

            if loaded_in:
                rem_verdict = "loaded"
                rem_label = "In Slot A" if loaded_in == "slot-a" else "In Slot B"
            elif effective_budget > 0 and total_8k <= int(remaining_gpu_bytes * 0.94):
                rem_verdict = "fits-remaining"
                rem_label = "Fits remaining GPU"
            elif effective_budget > 0 and remaining_gpu_bytes > 0 and total_8k <= int(remaining_gpu_bytes * 1.35) and total_8k <= int(max(ram_avail, ram_total * 0.80)):
                rem_verdict = "partial-offload"
                rem_label = "Partial GPU offload"
            elif effective_budget > 0 and total_8k <= int(effective_budget * 0.94):
                rem_verdict = "needs-eject"
                rem_label = "Fits after eject"
            elif ram_total > 0 and total_8k <= int(ram_total * 0.80):
                rem_verdict = "cpu-only"
                rem_label = "CPU RAM only"
            else:
                rem_verdict = "too-large"
                rem_label = "Exceeds memory"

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
                "gpuAvailableBytes": effective_budget,
                "ramTotalBytes": ram_total,
                "ramAvailableBytes": ram_avail,
                "slotABytes": slot_a_bytes,
                "slotBBytes": slot_b_bytes,
                "usedByModelsBytes": used_gpu_bytes,
                "remainingGpuBytes": remaining_gpu_bytes,
                "utilizationPct": utilization_pct,
                "overBudget": used_gpu_bytes > effective_budget if effective_budget > 0 else False,
                "loadedCount": loaded_count,
            },
            "slots": slots,
            "residentImageModel": image_resident,
            "installedModels": catalog,
            "idleTtlSeconds": ttl,
            "speculative": speculative,
            "timestamp": time.time(),
        }
