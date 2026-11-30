"""Non-destructive memory headroom estimator so Image/TTS jobs don't evict resident LLMs unnecessarily."""
from __future__ import annotations

import ctypes
import os
import sys
from typing import Any


def available_system_ram_bytes() -> int:
    """Return currently available system RAM in bytes across Windows, macOS, and Linux."""
    if sys.platform == "win32":
        try:
            class MEMORYSTATUSEX(ctypes.Structure):
                _fields_ = [
                    ("dwLength", ctypes.c_ulong),
                    ("dwMemoryLoad", ctypes.c_ulong),
                    ("ullTotalPhys", ctypes.c_ulonglong),
                    ("ullAvailPhys", ctypes.c_ulonglong),
                    ("ullTotalPageFile", ctypes.c_ulonglong),
                    ("ullAvailPageFile", ctypes.c_ulonglong),
                    ("ullTotalVirtual", ctypes.c_ulonglong),
                    ("ullAvailVirtual", ctypes.c_ulonglong),
                    ("ullAvailExtendedVirtual", ctypes.c_ulonglong),
                ]

            stat = MEMORYSTATUSEX()
            stat.dwLength = ctypes.sizeof(MEMORYSTATUSEX)
            if ctypes.windll.kernel32.GlobalMemoryStatusEx(ctypes.byref(stat)):
                return int(stat.ullAvailPhys)
        except Exception:
            pass
    elif sys.platform == "linux":
        try:
            with open("/proc/meminfo", "r", encoding="utf-8") as fh:
                for line in fh:
                    if line.startswith("MemAvailable:"):
                        return int(line.split()[1]) * 1024
        except Exception:
            pass
    elif sys.platform == "darwin":
        try:
            import hardware_inventory

            mem = hardware_inventory.system_memory()
            avail = int(mem.get("availableBytes") or 0)
            if avail > 0:
                return avail
        except Exception:
            pass
    return 0


def available_gpu_vram_bytes() -> tuple[int, bool]:
    """Return (available_vram_bytes, is_discrete_gpu) from hardware_inventory if available."""
    try:
        import hardware_inventory

        hw = hardware_inventory.probe_hardware(include_openvino=False)
        gpu = hw.get("primaryGpu")
        if not isinstance(gpu, dict):
            return 0, False
        total = int(gpu.get("totalMemoryBytes") or 0)
        avail = int(gpu.get("availableMemoryBytes") or total)
        vendor = str(gpu.get("vendor") or "").lower()
        kind = str(gpu.get("kind") or "").lower()
        unified = (
            bool(gpu.get("integrated"))
            or bool(gpu.get("unifiedMemory"))
            or vendor == "apple"
            or kind in ("integrated", "apple")
        )
        return max(0, avail), (avail > 0 and not unified)
    except Exception:
        return 0, False


def _effective_headroom_bytes(
    available_bytes: int | None,
    available_vram_bytes: int | None,
) -> tuple[int, int, int]:
    """Return (ram_avail, vram_avail, effective_avail)."""
    ram_avail = available_system_ram_bytes() if available_bytes is None else int(available_bytes)
    if available_vram_bytes is not None:
        vram_avail = max(0, int(available_vram_bytes))
        effective = min(ram_avail, vram_avail) if vram_avail > 0 else ram_avail
        return ram_avail, vram_avail, effective
    if available_bytes is not None:
        # Caller supplied an explicit RAM budget (e.g. unit tests) without VRAM override.
        return ram_avail, 0, ram_avail
    vram_avail, is_discrete = available_gpu_vram_bytes()
    effective = min(ram_avail, vram_avail) if (is_discrete and vram_avail > 0) else ram_avail
    return ram_avail, vram_avail, effective


MODALITY_REQUIREMENTS_BYTES: dict[str, int] = {
    "tts": int(2.5 * 1024 ** 3),
    "text": int(4.0 * 1024 ** 3),
    "image": int(6.5 * 1024 ** 3),
    "video": int(8.0 * 1024 ** 3),
}

# Eviction order when memory headroom is insufficient (heaviest / least interactive first).
_EVICTION_PRIORITY = ("video", "image", "text", "tts")


def has_coexistence_headroom(
    required_bytes: int,
    *,
    safety_margin_bytes: int = 4 * 1024 * 1024 * 1024,
    available_bytes: int | None = None,
    available_vram_bytes: int | None = None,
) -> bool:
    """Return True when free RAM (and discrete GPU VRAM, if present) fits the incoming modality."""
    _, _, effective = _effective_headroom_bytes(available_bytes, available_vram_bytes)
    if effective <= 0:
        return False
    return effective >= max(0, int(required_bytes)) + max(0, int(safety_margin_bytes))


def plan_coexistence(
    incoming_modality: str,
    active_modalities: list[str] | tuple[str, ...] | set[str],
    *,
    available_bytes: int | None = None,
    available_vram_bytes: int | None = None,
    safety_margin_bytes: int = 4 * 1024 * 1024 * 1024,
) -> dict[str, Any]:
    """Bidirectional LLM/Image/TTS/Video coexistence planner.

    Preserves all active modalities when free RAM and discrete GPU VRAM comfortably fit
    the incoming modality. When headroom is tight, evicts only the minimum set of
    actively resident conflicting modalities needed.
    """
    incoming = str(incoming_modality or "").strip().lower()
    active = [m for m in _EVICTION_PRIORITY if m in set(active_modalities) and m != incoming]
    ram_avail, vram_avail, effective_avail = _effective_headroom_bytes(available_bytes, available_vram_bytes)
    required = MODALITY_REQUIREMENTS_BYTES.get(incoming, int(4.0 * 1024 ** 3))
    target = required + max(0, int(safety_margin_bytes))

    evict: list[str] = []
    keep: list[str] = []
    projected_avail = effective_avail
    for mod in active:
        if projected_avail >= target:
            keep.append(mod)
        else:
            evict.append(mod)
            projected_avail += MODALITY_REQUIREMENTS_BYTES.get(mod, int(3.0 * 1024 ** 3))

    return {
        "incoming": incoming,
        "availableRamBytes": ram_avail,
        "availableRamGb": round(ram_avail / (1024 ** 3), 2) if ram_avail > 0 else 0.0,
        "availableVramBytes": vram_avail,
        "availableVramGb": round(vram_avail / (1024 ** 3), 2) if vram_avail > 0 else 0.0,
        "effectiveBudgetBytes": effective_avail,
        "requiredBytes": required,
        "evict": evict,
        "keep": keep,
        "coexistence": len(evict) == 0,
    }


def memory_budget_snapshot() -> dict[str, Any]:
    ram_avail, vram_avail, effective = _effective_headroom_bytes(None, None)
    return {
        "availableRamBytes": ram_avail,
        "availableRamGb": round(ram_avail / (1024 ** 3), 2) if ram_avail else 0.0,
        "availableVramBytes": vram_avail,
        "availableVramGb": round(vram_avail / (1024 ** 3), 2) if vram_avail else 0.0,
        "coexistenceReadyForTts": has_coexistence_headroom(MODALITY_REQUIREMENTS_BYTES["tts"], available_bytes=effective),
        "coexistenceReadyForText": has_coexistence_headroom(MODALITY_REQUIREMENTS_BYTES["text"], available_bytes=effective),
        "coexistenceReadyForImage": has_coexistence_headroom(MODALITY_REQUIREMENTS_BYTES["image"], available_bytes=effective),
        "coexistenceReadyForVideo": has_coexistence_headroom(MODALITY_REQUIREMENTS_BYTES["video"], available_bytes=effective),
    }
