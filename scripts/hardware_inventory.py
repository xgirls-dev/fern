"""Unified cross-platform hardware inventory, telemetry, and model-fit estimator for Fern."""
from __future__ import annotations

import ctypes
import json
import os
import platform
import re
import shutil
import subprocess
import sys
import threading
import time
from functools import lru_cache
from typing import Any

_CACHE_LOCK = threading.Lock()
_CACHED_SNAPSHOT: dict[bool, tuple[float, dict[str, Any]]] = {}
_CACHE_TTL_SECONDS = 12.0
_DISCRETE_INTEL_ARC_RE = re.compile(r"\barc\b.*\b(?:a\d{3}|b(?:[12456789]\d{2})|pro\s+[ab]\d{2})\b", re.IGNORECASE)
_INTEGRATED_INTEL_GPU_RE = re.compile(r"\b(?:iris|uhd|140v|130v|b3\d0)\b", re.IGNORECASE)


def _is_integrated_intel_gpu(name: str) -> bool:
    """Classify Intel GPUs accurately: discrete Arc cards include 'Graphics' in their name."""
    if _INTEGRATED_INTEL_GPU_RE.search(name):
        return True
    if _DISCRETE_INTEL_ARC_RE.search(name):
        return False
    return True


def system_memory() -> dict[str, int | None]:
    """Return total and available physical RAM in bytes across Windows, Linux, and macOS."""
    if sys.platform == "win32":
        class _MemoryStatusEx(ctypes.Structure):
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

        status = _MemoryStatusEx(dwLength=ctypes.sizeof(_MemoryStatusEx))
        if ctypes.windll.kernel32.GlobalMemoryStatusEx(ctypes.byref(status)):
            return {
                "totalBytes": int(status.ullTotalPhys),
                "availableBytes": int(status.ullAvailPhys),
            }
        return {"totalBytes": None, "availableBytes": None}

    if sys.platform == "darwin":
        total = _macos_sysctl_int("hw.memsize")
        available = _macos_available_memory()
        return {"totalBytes": total, "availableBytes": available}

    # Linux / POSIX: /proc/meminfo gives MemAvailable directly (much more accurate than free pages).
    try:
        meminfo: dict[str, int] = {}
        with open("/proc/meminfo", encoding="utf-8") as handle:
            for line in handle:
                parts = line.split(":")
                if len(parts) != 2:
                    continue
                key = parts[0].strip()
                fields = parts[1].strip().split()
                if fields and fields[0].isdigit():
                    meminfo[key] = int(fields[0]) * 1024
        if "MemTotal" in meminfo:
            return {
                "totalBytes": meminfo["MemTotal"],
                "availableBytes": meminfo.get("MemAvailable", meminfo.get("MemFree")),
            }
    except OSError:
        pass

    try:
        page_size = os.sysconf("SC_PAGE_SIZE")
        total = os.sysconf("SC_PHYS_PAGES") * page_size
        available = os.sysconf("SC_AVPHYS_PAGES") * page_size
        return {"totalBytes": int(total), "availableBytes": int(available)}
    except (AttributeError, OSError, ValueError):
        return {"totalBytes": None, "availableBytes": None}


def _macos_sysctl_int(name: str) -> int | None:
    try:
        result = subprocess.run(
            ["sysctl", "-n", name],
            capture_output=True,
            text=True,
            timeout=2,
            check=False,
        )
        if result.returncode == 0 and result.stdout.strip().isdigit():
            return int(result.stdout.strip())
    except (OSError, subprocess.SubprocessError):
        pass
    return None


def _macos_available_memory() -> int | None:
    try:
        result = subprocess.run(
            ["vm_stat"],
            capture_output=True,
            text=True,
            timeout=2,
            check=False,
        )
        if result.returncode != 0:
            return None
        match = re.search(r"page size of (\d+) bytes", result.stdout)
        page_size = int(match.group(1)) if match else 16384
        pages = 0
        for label in ("Pages free", "Pages inactive", "Pages speculative", "Pages purgeable"):
            found = re.search(rf"{re.escape(label)}:\s+(\d+)", result.stdout)
            if found:
                pages += int(found.group(1))
        return pages * page_size if pages > 0 else None
    except (OSError, subprocess.SubprocessError):
        return None


def _probe_nvidia_gpus() -> list[dict[str, Any]]:
    executable = shutil.which("nvidia-smi")
    if not executable:
        return []
    creationflags = getattr(subprocess, "CREATE_NO_WINDOW", 0)
    try:
        result = subprocess.run(
            [
                executable,
                "--query-gpu=name,memory.total,memory.free,memory.used,utilization.gpu,temperature.gpu",
                "--format=csv,noheader,nounits",
            ],
            capture_output=True,
            text=True,
            timeout=2,
            check=False,
            creationflags=creationflags,
        )
    except (OSError, subprocess.SubprocessError):
        return []
    if result.returncode != 0:
        return []
    gpus: list[dict[str, Any]] = []
    for index, line in enumerate(result.stdout.splitlines()):
        parts = [part.strip() for part in line.split(",")]
        if len(parts) < 4 or not parts[0]:
            continue
        def _mib_to_bytes(val: str) -> int | None:
            try:
                return int(float(val) * 1024 * 1024)
            except ValueError:
                return None

        def _maybe_int(val: str) -> int | None:
            try:
                return int(float(val))
            except ValueError:
                return None

        total_bytes = _mib_to_bytes(parts[1])
        free_bytes = _mib_to_bytes(parts[2])
        used_bytes = _mib_to_bytes(parts[3])
        gpus.append({
            "id": f"NVIDIA_GPU:{index}",
            "vendor": "nvidia",
            "deviceType": "NVIDIA_GPU",
            "name": parts[0],
            "dedicatedBytes": total_bytes,
            "sharedBytes": None,
            "totalMemoryBytes": total_bytes,
            "availableMemoryBytes": free_bytes,
            "freeMemoryBytes": free_bytes,
            "usedMemoryBytes": used_bytes,
            "utilizationPct": _maybe_int(parts[4]) if len(parts) > 4 else None,
            "temperatureC": _maybe_int(parts[5]) if len(parts) > 5 else None,
            "backends": ["cuda", "vulkan"],
            "integrated": False,
        })
    return gpus


def _probe_vulkan_heaps(*, vendor_id: int | None = None) -> dict[str, int]:
    """Query Vulkan DEVICE_LOCAL heap sizes (bytes) keyed by lowercase device name."""
    heaps_by_name: dict[str, int] = {}
    lib_name = "vulkan-1.dll" if sys.platform == "win32" else ("libvulkan.so.1" if sys.platform.startswith("linux") else None)
    if not lib_name:
        return heaps_by_name
    try:
        vk = ctypes.WinDLL(lib_name) if sys.platform == "win32" else ctypes.CDLL(lib_name)

        class _VkInstanceCreateInfo(ctypes.Structure):
            _fields_ = [
                ("sType", ctypes.c_int),
                ("pNext", ctypes.c_void_p),
                ("flags", ctypes.c_uint32),
                ("pApplicationInfo", ctypes.c_void_p),
                ("enabledLayerCount", ctypes.c_uint32),
                ("ppEnabledLayerNames", ctypes.c_void_p),
                ("enabledExtensionCount", ctypes.c_uint32),
                ("ppEnabledExtensionNames", ctypes.c_void_p),
            ]

        class _VkMemoryType(ctypes.Structure):
            _fields_ = [("propertyFlags", ctypes.c_uint32), ("heapIndex", ctypes.c_uint32)]

        class _VkMemoryHeap(ctypes.Structure):
            _fields_ = [("size", ctypes.c_uint64), ("flags", ctypes.c_uint32)]

        class _VkPhysicalDeviceMemoryProperties(ctypes.Structure):
            _fields_ = [
                ("memoryTypeCount", ctypes.c_uint32),
                ("memoryTypes", _VkMemoryType * 32),
                ("memoryHeapCount", ctypes.c_uint32),
                ("memoryHeaps", _VkMemoryHeap * 16),
            ]

        class _VkPhysicalDeviceProperties(ctypes.Structure):
            _fields_ = [
                ("apiVersion", ctypes.c_uint32),
                ("driverVersion", ctypes.c_uint32),
                ("vendorID", ctypes.c_uint32),
                ("deviceID", ctypes.c_uint32),
                ("deviceType", ctypes.c_uint32),
                ("deviceName", ctypes.c_char * 256),
                ("pipelineCacheUUID", ctypes.c_uint8 * 16),
                ("rest", ctypes.c_uint8 * 1024),
            ]

        vk.vkCreateInstance.argtypes = [ctypes.c_void_p, ctypes.c_void_p, ctypes.POINTER(ctypes.c_void_p)]
        vk.vkEnumeratePhysicalDevices.argtypes = [ctypes.c_void_p, ctypes.POINTER(ctypes.c_uint32), ctypes.c_void_p]
        vk.vkGetPhysicalDeviceProperties.argtypes = [ctypes.c_void_p, ctypes.c_void_p]
        vk.vkGetPhysicalDeviceMemoryProperties.argtypes = [ctypes.c_void_p, ctypes.c_void_p]
        vk.vkDestroyInstance.argtypes = [ctypes.c_void_p, ctypes.c_void_p]

        inst = ctypes.c_void_p()
        ci = _VkInstanceCreateInfo(sType=1)
        if vk.vkCreateInstance(ctypes.byref(ci), None, ctypes.byref(inst)) != 0 or not inst.value:
            return heaps_by_name
        try:
            cnt = ctypes.c_uint32(0)
            if vk.vkEnumeratePhysicalDevices(inst, ctypes.byref(cnt), None) == 0 and cnt.value > 0:
                devs = (ctypes.c_void_p * cnt.value)()
                if vk.vkEnumeratePhysicalDevices(inst, ctypes.byref(cnt), devs) == 0:
                    for idx in range(cnt.value):
                        dev_ptr = ctypes.c_void_p(devs[idx])
                        props = _VkPhysicalDeviceProperties()
                        vk.vkGetPhysicalDeviceProperties(dev_ptr, ctypes.byref(props))
                        if vendor_id is not None and props.vendorID != vendor_id:
                            continue
                        mem = _VkPhysicalDeviceMemoryProperties()
                        vk.vkGetPhysicalDeviceMemoryProperties(dev_ptr, ctypes.byref(mem))
                        dev_name = props.deviceName.decode("utf-8", errors="ignore").strip().lower()
                        device_local_bytes = 0
                        for h in range(min(mem.memoryHeapCount, 16)):
                            heap = mem.memoryHeaps[h]
                            if heap.flags & 1:  # VK_MEMORY_HEAP_DEVICE_LOCAL_BIT
                                device_local_bytes = max(device_local_bytes, int(heap.size))
                        if dev_name and device_local_bytes > 0:
                            heaps_by_name[dev_name] = max(heaps_by_name.get(dev_name, 0), device_local_bytes)
        finally:
            vk.vkDestroyInstance(inst, None)
    except Exception:
        pass
    return heaps_by_name


def _probe_windows_dxgi_gpus() -> list[dict[str, Any]]:
    """Query live Windows DXGI adapter descriptors and WDDM IDXGIAdapter3 memory budgets."""
    if sys.platform != "win32":
        return []
    import uuid
    from ctypes import wintypes

    class _GUID(ctypes.Structure):
        _fields_ = [
            ("Data1", wintypes.DWORD),
            ("Data2", wintypes.WORD),
            ("Data3", wintypes.WORD),
            ("Data4", ctypes.c_ubyte * 8),
        ]

    def _guid(text: str) -> _GUID:
        g = _GUID()
        ctypes.memmove(ctypes.byref(g), uuid.UUID(text).bytes_le, 16)
        return g

    class _LUID(ctypes.Structure):
        _fields_ = [("LowPart", wintypes.DWORD), ("HighPart", wintypes.LONG)]

    class _DXGI_ADAPTER_DESC1(ctypes.Structure):
        _fields_ = [
            ("Description", ctypes.c_wchar * 128),
            ("VendorId", wintypes.UINT),
            ("DeviceId", wintypes.UINT),
            ("SubSysId", wintypes.UINT),
            ("Revision", wintypes.UINT),
            ("DedicatedVideoMemory", ctypes.c_size_t),
            ("DedicatedSystemMemory", ctypes.c_size_t),
            ("SharedSystemMemory", ctypes.c_size_t),
            ("AdapterLuid", _LUID),
            ("Flags", wintypes.UINT),
        ]

    class _DXGI_QUERY_VIDEO_MEMORY_INFO(ctypes.Structure):
        _fields_ = [
            ("Budget", ctypes.c_uint64),
            ("CurrentUsage", ctypes.c_uint64),
            ("AvailableForReservation", ctypes.c_uint64),
            ("CurrentReservation", ctypes.c_uint64),
        ]

    def _vt(ptr: ctypes.c_void_p):
        return ctypes.cast(ctypes.cast(ptr, ctypes.POINTER(ctypes.c_void_p)).contents, ctypes.POINTER(ctypes.c_void_p))

    vulkan_heaps = _probe_vulkan_heaps()
    gpus: list[dict[str, Any]] = []
    try:
        dxgi = ctypes.WinDLL("dxgi.dll")
        iid_fac1 = _guid("770aae78-f26f-4dba-a829-253c83d1b387")
        iid_ad3 = _guid("645967A4-1392-4310-A798-8053CE3E93FD")
        factory_ptr = ctypes.c_void_p()
        if dxgi.CreateDXGIFactory1(ctypes.byref(iid_fac1), ctypes.byref(factory_ptr)) != 0 or not factory_ptr.value:
            return []
        fac_vt = _vt(factory_ptr)
        enum_adapters1 = ctypes.WINFUNCTYPE(ctypes.c_long, ctypes.c_void_p, wintypes.UINT, ctypes.POINTER(ctypes.c_void_p))(fac_vt[12])
        fac_release = ctypes.WINFUNCTYPE(wintypes.ULONG, ctypes.c_void_p)(fac_vt[2])
        try:
            idx = 0
            while True:
                ad_ptr = ctypes.c_void_p()
                if enum_adapters1(factory_ptr, idx, ctypes.byref(ad_ptr)) != 0 or not ad_ptr.value:
                    break
                idx += 1
                ad_vt = _vt(ad_ptr)
                ad_release = ctypes.WINFUNCTYPE(wintypes.ULONG, ctypes.c_void_p)(ad_vt[2])
                try:
                    get_desc1 = ctypes.WINFUNCTYPE(ctypes.c_long, ctypes.c_void_p, ctypes.POINTER(_DXGI_ADAPTER_DESC1))(ad_vt[10])
                    desc = _DXGI_ADAPTER_DESC1()
                    if get_desc1(ad_ptr, ctypes.byref(desc)) != 0:
                        continue
                    # Skip Microsoft Basic Render Driver / software adapters (DXGI_ADAPTER_FLAG_SOFTWARE = 2).
                    if desc.Flags & 2:
                        continue
                    name = str(desc.Description).strip()
                    if not name:
                        continue
                    dedicated = int(desc.DedicatedVideoMemory)
                    shared = int(desc.SharedSystemMemory)
                    budget_bytes = 0
                    usage_bytes: int | None = None

                    qi = ctypes.WINFUNCTYPE(ctypes.c_long, ctypes.c_void_p, ctypes.POINTER(_GUID), ctypes.POINTER(ctypes.c_void_p))(ad_vt[0])
                    ad3_ptr = ctypes.c_void_p()
                    if qi(ad_ptr, ctypes.byref(iid_ad3), ctypes.byref(ad3_ptr)) == 0 and ad3_ptr.value:
                        ad3_vt = _vt(ad3_ptr)
                        try:
                            q_mem = ctypes.WINFUNCTYPE(ctypes.c_long, ctypes.c_void_p, wintypes.UINT, wintypes.UINT, ctypes.POINTER(_DXGI_QUERY_VIDEO_MEMORY_INFO))(ad3_vt[14])
                            local_info = _DXGI_QUERY_VIDEO_MEMORY_INFO()
                            if q_mem(ad3_ptr, 0, 0, ctypes.byref(local_info)) == 0:
                                budget_bytes = int(local_info.Budget)
                                usage_bytes = int(local_info.CurrentUsage) if local_info.CurrentUsage > 0 else None
                        finally:
                            ctypes.WINFUNCTYPE(wintypes.ULONG, ctypes.c_void_p)(ad3_vt[2])(ad3_ptr)

                    vendor_id = int(desc.VendorId)
                    if vendor_id == 0x10DE:
                        vendor, dev_type, backends = "nvidia", "NVIDIA_GPU", ["cuda", "vulkan"]
                    elif vendor_id == 0x8086:
                        vendor, dev_type, backends = "intel", "INTEL_GPU", ["openvino", "vulkan"]
                    elif vendor_id == 0x1002:
                        vendor, dev_type, backends = "amd", "AMD_GPU", ["vulkan"]
                    else:
                        vendor, dev_type, backends = "other", "GPU", ["vulkan"]

                    # Integrated GPUs typically report <= 512 MiB dedicated VRAM and a large SharedSystemMemory pool.
                    integrated = dedicated <= 512 * 1024 * 1024 and shared > dedicated
                    vk_heap = vulkan_heaps.get(name.lower(), 0)
                    if integrated:
                        total_mem = max(shared, vk_heap, dedicated)
                    else:
                        total_mem = max(dedicated, vk_heap)
                    avail_mem = budget_bytes if budget_bytes > 0 else total_mem

                    gpus.append({
                        "id": f"{dev_type}:{len(gpus)}",
                        "vendor": vendor,
                        "deviceType": dev_type,
                        "name": name,
                        "dedicatedBytes": dedicated or None,
                        "sharedBytes": shared or None,
                        "totalMemoryBytes": total_mem or None,
                        "availableMemoryBytes": avail_mem or None,
                        "usedMemoryBytes": usage_bytes,
                        "backends": backends,
                        "integrated": integrated,
                    })
                finally:
                    ad_release(ad_ptr)
        finally:
            fac_release(factory_ptr)
    except Exception:
        return []
    return gpus


def _probe_windows_intel_gpus(total_ram: int | None) -> list[dict[str, Any]]:
    """Fallback Windows GPU probe if DXGI is unavailable."""
    if sys.platform != "win32":
        return []
    creationflags = getattr(subprocess, "CREATE_NO_WINDOW", 0)
    script = (
        "Get-CimInstance Win32_VideoController | "
        "Where-Object { $_.Name -match 'Intel' } | "
        "Select-Object Name,AdapterRAM,DriverVersion,PNPDeviceID | "
        "ConvertTo-Json -Compress"
    )
    try:
        result = subprocess.run(
            ["powershell", "-NoProfile", "-Command", script],
            capture_output=True,
            text=True,
            timeout=3,
            check=False,
            creationflags=creationflags,
        )
    except (OSError, subprocess.SubprocessError):
        return []
    if result.returncode != 0 or not result.stdout.strip():
        return []
    import json

    try:
        raw = json.loads(result.stdout.strip())
    except ValueError:
        return []
    items = raw if isinstance(raw, list) else [raw]
    gpus: list[dict[str, Any]] = []
    for index, item in enumerate(items):
        if not isinstance(item, dict) or not item.get("Name"):
            continue
        name = str(item["Name"]).strip()
        adapter_ram = item.get("AdapterRAM")
        dedicated = int(adapter_ram) if isinstance(adapter_ram, (int, float)) and adapter_ram > 0 else None
        shared = int(total_ram * 0.5) if total_ram else None
        integrated = _is_integrated_intel_gpu(name)
        usable = shared if (integrated and shared) else max(dedicated or 0, shared or 0) or None
        gpus.append({
            "id": f"INTEL_GPU:{index}",
            "vendor": "intel",
            "deviceType": "INTEL_GPU",
            "name": name,
            "driverVersion": str(item.get("DriverVersion") or "").strip() or None,
            "dedicatedBytes": dedicated,
            "sharedBytes": shared,
            "totalMemoryBytes": usable,
            "availableMemoryBytes": usable,
            "usedMemoryBytes": None,
            "backends": ["openvino", "vulkan"],
            "integrated": integrated,
        })
    return gpus


def _probe_openvino_devices(total_ram: int | None) -> tuple[list[dict[str, Any]], dict[str, Any] | None]:
    """Probe OpenVINO devices safely without failing when OpenVINO isn't installed."""
    gpus: list[dict[str, Any]] = []
    npu: dict[str, Any] | None = None
    try:
        import openvino as ov

        core = ov.Core()
        devices = list(core.available_devices)
        for device in devices:
            if device.startswith("GPU"):
                try:
                    full_name = str(core.get_property(device, "FULL_DEVICE_NAME"))
                except Exception:
                    full_name = f"OpenVINO {device}"
                try:
                    mem = int(core.get_property(device, "GPU_DEVICE_TOTAL_MEM_SIZE"))
                except Exception:
                    mem = int(total_ram * 0.5) if total_ram else None
                vendor = "nvidia" if "nvidia" in full_name.lower() else "intel"
                integrated = False if vendor == "nvidia" else _is_integrated_intel_gpu(full_name)
                gpus.append({
                    "id": f"OPENVINO:{device}",
                    "vendor": vendor,
                    "deviceType": "NVIDIA_GPU" if vendor == "nvidia" else "INTEL_GPU",
                    "name": full_name,
                    "dedicatedBytes": mem,
                    "sharedBytes": int(total_ram * 0.5) if (vendor == "intel" and integrated and total_ram) else None,
                    "totalMemoryBytes": mem,
                    "availableMemoryBytes": int(mem * 0.85) if mem else None,
                    "usedMemoryBytes": None,
                    "backends": ["openvino", "vulkan"],
                    "integrated": integrated,
                })
            elif device == "NPU":
                try:
                    full_name = str(core.get_property("NPU", "FULL_DEVICE_NAME"))
                except Exception:
                    full_name = "Intel AI Boost NPU"
                npu = {
                    "available": True,
                    "device": "NPU",
                    "name": full_name,
                    "backend": "openvino",
                }
    except Exception:
        pass
    return gpus, npu


def _probe_apple_gpu(total_ram: int | None, avail_ram: int | None) -> list[dict[str, Any]]:
    if sys.platform != "darwin" or platform.machine().lower() not in ("arm64", "aarch64"):
        return []
    chip = "Apple Silicon GPU"
    try:
        result = subprocess.run(
            ["sysctl", "-n", "machdep.cpu.brand_string"],
            capture_output=True,
            text=True,
            timeout=2,
            check=False,
        )
        if result.returncode == 0 and result.stdout.strip():
            chip = result.stdout.strip()
    except (OSError, subprocess.SubprocessError):
        pass
    # macOS unified memory allows ~75% of physical RAM for Metal working set.
    gpu_budget = int(total_ram * 0.75) if total_ram else None
    avail_budget = int(avail_ram * 0.85) if avail_ram else gpu_budget
    return [{
        "id": "APPLE_GPU:0",
        "vendor": "apple",
        "deviceType": "APPLE_GPU",
        "name": chip,
        "dedicatedBytes": gpu_budget,
        "sharedBytes": total_ram,
        "totalMemoryBytes": gpu_budget,
        "availableMemoryBytes": avail_budget,
        "usedMemoryBytes": None,
        "backends": ["metal", "mlx"],
        "integrated": True,
    }]


def experimental_intel_metal_budget() -> int | None:
    if (sys.platform != "darwin" or platform.machine().lower() != "x86_64"
            or not os.environ.get("FERN_EXPERIMENTAL_INTEL_MAC_GGUF_SERVER")):
        return None
    return _intel_metal_shared_memory()


@lru_cache(maxsize=1)
def _intel_metal_shared_memory() -> int | None:
    """Read the legacy Intel driver's reported shared graphics capacity."""
    try:
        report = subprocess.run(
            ["system_profiler", "-json", "SPDisplaysDataType"],
            capture_output=True, text=True, timeout=3, check=True,
        )
        displays = json.loads(report.stdout).get("SPDisplaysDataType", [])
    except (OSError, ValueError, subprocess.SubprocessError):
        return None
    for display in displays:
        if "intel" not in str(display.get("spdisplays_vendor", "")).lower():
            continue
        memory = re.fullmatch(r"(\d+(?:\.\d+)?)\s+(MB|GB)", str(display.get("spdisplays_vram_shared", "")))
        if memory:
            return int(float(memory[1]) * (1024**3 if memory[2] == "GB" else 1024**2))
    return None


def _probe_linux_vulkan_gpus() -> list[dict[str, Any]]:
    """Detect non-software Vulkan GPUs on Linux (e.g. AMD Vega/RDNA, Intel Arc, NVIDIA without nvidia-smi)."""
    if not sys.platform.startswith("linux"):
        return []
    gpus: list[dict[str, Any]] = []
    for dev_name, heap_bytes in _probe_vulkan_heaps().items():
        if not dev_name or "llvmpipe" in dev_name or "lavapipe" in dev_name or "swiftshader" in dev_name:
            continue
        if "nvidia" in dev_name or "geforce" in dev_name or "rtx" in dev_name or "gtx" in dev_name:
            vendor, dev_type, backends, integrated = "nvidia", "NVIDIA_GPU", ["cuda", "vulkan"], False
        elif "amd" in dev_name or "radeon" in dev_name or "vega" in dev_name or "radv" in dev_name:
            vendor, dev_type, backends = "amd", "AMD_GPU", ["vulkan"]
            integrated = "apu" in dev_name or "integrated" in dev_name or heap_bytes <= 1024 * 1024 * 1024
        elif "intel" in dev_name:
            vendor, dev_type, backends = "intel", "INTEL_GPU", ["openvino", "vulkan"]
            integrated = _is_integrated_intel_gpu(dev_name)
        else:
            vendor, dev_type, backends, integrated = "other", "GPU", ["vulkan"], False
        gpus.append({
            "id": f"{dev_type}:{len(gpus)}",
            "vendor": vendor,
            "deviceType": dev_type,
            "name": dev_name,
            "dedicatedBytes": heap_bytes,
            "sharedBytes": None,
            "totalMemoryBytes": heap_bytes,
            "availableMemoryBytes": int(heap_bytes * 0.9),
            "usedMemoryBytes": None,
            "backends": backends,
            "integrated": integrated,
        })
    return gpus


def probe_hardware(*, force_refresh: bool = False, include_openvino: bool = False) -> dict[str, Any]:
    """Collect a cached hardware inventory snapshot suitable for UI telemetry and fit calculations."""
    now = time.monotonic()
    key = bool(include_openvino)
    with _CACHE_LOCK:
        cached = _CACHED_SNAPSHOT.get(key)
        if not force_refresh and cached is not None and (now - cached[0]) < _CACHE_TTL_SECONDS:
            # Refresh fast RAM stats without re-running subprocess probes.
            snapshot = dict(cached[1])
            snapshot["memory"] = system_memory()
            snapshot["timestamp"] = time.time()
            return snapshot

    mem = system_memory()
    total_ram = mem.get("totalBytes")
    avail_ram = mem.get("availableBytes")

    gpus: list[dict[str, Any]] = []
    gpus.extend(_probe_nvidia_gpus())
    gpus.extend(_probe_apple_gpu(total_ram, avail_ram))
    if sys.platform == "win32":
        seen_names = {g["name"].lower() for g in gpus}
        for gpu in _probe_windows_dxgi_gpus():
            if gpu["name"].lower() not in seen_names:
                gpus.append(gpu)
                seen_names.add(gpu["name"].lower())
    elif sys.platform.startswith("linux"):
        seen_names = {g["name"].lower() for g in gpus}
        for gpu in _probe_linux_vulkan_gpus():
            if gpu["name"].lower() not in seen_names:
                gpus.append(gpu)
                seen_names.add(gpu["name"].lower())

    npu: dict[str, Any] | None = None
    if include_openvino:
        ov_gpus, npu = _probe_openvino_devices(total_ram)
        seen_names = {g["name"].lower() for g in gpus}
        for gpu in ov_gpus:
            if gpu["name"].lower() not in seen_names:
                gpus.append(gpu)
                seen_names.add(gpu["name"].lower())

    if sys.platform == "win32" and not gpus:
        for gpu in _probe_windows_intel_gpus(total_ram):
            gpus.append(gpu)

    primary_gpu = (
        next((g for g in gpus if g["vendor"] == "nvidia"), None)
        or next((g for g in gpus if g["vendor"] == "apple"), None)
        or next((g for g in gpus if g["vendor"] == "amd" and not g.get("integrated")), None)
        or next((g for g in gpus if g["vendor"] == "intel" and not g.get("integrated")), None)
        or next((g for g in gpus if g["vendor"] == "intel"), None)
        or (gpus[0] if gpus else None)
    )

    has_intel = any(g["vendor"] == "intel" for g in gpus)
    has_nvidia = any(g["vendor"] == "nvidia" for g in gpus)
    has_apple = any(g["vendor"] == "apple" for g in gpus)
    npu_obj = npu or {"available": False, "device": None, "name": None, "backend": None}
    snapshot = {
        "platform": sys.platform,
        "arch": platform.machine(),
        "cpu": {
            "name": platform.processor() or platform.machine(),
            "logicalCores": os.cpu_count() or 1,
        },
        "memory": mem,
        "gpus": gpus,
        "primaryGpu": primary_gpu,
        "npu": npu_obj,
        "capabilities": {
            "intelGpu": has_intel,
            "intelNpu": bool(npu_obj.get("available")),
            "nvidiaGpu": has_nvidia,
            "appleSilicon": has_apple,
            "recommendedFormat": "mlx" if has_apple else "gguf",
        },
        "timestamp": time.time(),
    }
    with _CACHE_LOCK:
        _CACHED_SNAPSHOT[key] = (now, snapshot)
    return dict(snapshot)


def estimate_model_fit(
    model_bytes: int,
    *,
    context_size: int = 8192,
    kv_bytes_per_token: int | None = None,
    hardware: dict[str, Any] | None = None,
) -> dict[str, Any]:
    """Estimate memory requirement and hardware fit verdict for a model + context window."""
    hw = hardware or probe_hardware()
    gpus = hw.get("gpus")
    primary = hw.get("primaryGpu") or (gpus[0] if isinstance(gpus, list) and gpus else None)
    mem = hw.get("memory") or {}
    total_ram = mem.get("totalBytes") or 0
    avail_ram = mem.get("availableBytes") or total_ram

    # Default heuristic if GGUF KV dimensions are unknown: ~0.12 MB/token for ~4-8B models.
    per_token = kv_bytes_per_token if kv_bytes_per_token and kv_bytes_per_token > 0 else max(32_768, int((model_bytes / 1e9) * 28_000))
    kv_cache_bytes = int(per_token * max(512, context_size))
    runtime_overhead = 512 * 1024 * 1024  # ~512 MiB runtime buffers / compute graph
    estimated_total = int(model_bytes + kv_cache_bytes + runtime_overhead)

    gpu_budget = 0
    gpu_device = "CPU"
    if isinstance(primary, dict):
        gpu_budget = int(primary.get("availableMemoryBytes") or primary.get("totalMemoryBytes") or 0)
        gpu_device = str(primary.get("deviceType") or "INTEL_GPU")

    if gpu_budget > 0 and estimated_total <= int(gpu_budget * 0.90):
        verdict = "full-gpu"
        label = "Fits in GPU"
        recommended = gpu_device
        utilization = min(100, int(round((estimated_total / gpu_budget) * 100)))
    elif gpu_budget > 0 and estimated_total <= int(gpu_budget * 1.35) and estimated_total <= int(max(avail_ram, total_ram * 0.80)):
        verdict = "partial-offload"
        label = "Partial GPU offload"
        recommended = gpu_device
        utilization = min(100, int(round((estimated_total / max(gpu_budget, 1)) * 100)))
    elif total_ram > 0 and estimated_total <= int(total_ram * 0.80):
        verdict = "cpu-only"
        label = "Fits in RAM (CPU)"
        recommended = "CPU"
        utilization = min(100, int(round((estimated_total / total_ram) * 100)))
    else:
        verdict = "too-large"
        label = "Exceeds memory"
        recommended = "CPU"
        denom = max(gpu_budget, total_ram, 1)
        utilization = min(999, int(round((estimated_total / denom) * 100)))

    return {
        "verdict": verdict,
        "label": label,
        "estimatedTotalBytes": estimated_total,
        "modelBytes": int(model_bytes),
        "kvCacheBytes": kv_cache_bytes,
        "availableGpuBytes": gpu_budget or None,
        "availableRamBytes": int(avail_ram) if avail_ram else None,
        "recommendedDevice": recommended,
        "utilizationPct": utilization,
    }


if __name__ == "__main__" and sys.argv[1:] == ["--check-intel-vulkan"]:
    # Run driver initialization outside the service so a faulty driver cannot
    # hold status requests or take down the desktop backend.
    print("available" if _probe_vulkan_heaps(vendor_id=0x8086) else "unavailable")
