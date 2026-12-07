"""Persistent local chat worker with a line-oriented JSON protocol."""
from __future__ import annotations

import json
import os
import signal
import sys
import threading
import time
import traceback
from collections.abc import Callable
from pathlib import Path
from queue import SimpleQueue
from typing import Any, TypeVar

from chat_documents import add_document_context
from chat_context import MAX_CHAT_IMAGE_PIXELS, OPENVINO_CHAT_CHARACTER_LIMIT
from text_runtime_errors import (
    ChatImageReadError, OUT_OF_MEMORY, RUNTIME_MISSING, TextGpuUnavailable, has_memory_failure, text_runtime_error_code,
)


PREFIX = "FERN_TEXT_EVENT:"
Cancellation = TypeVar("Cancellation")


def resolve_text_device(requested: str) -> str:
    if requested not in ("AUTO", "GPU", "CPU"):
        raise ValueError("Choose Auto, Intel GPU, or CPU.")
    import openvino as ov
    devices = {str(item).split(".", 1)[0] for item in ov.Core().available_devices}
    if requested == "AUTO":
        if "GPU" not in devices:
            raise TextGpuUnavailable("Auto requires a supported GPU. Choose CPU explicitly if you want CPU inference.")
        return "GPU"
    if requested not in devices:
        message = f"The OpenVINO {requested} device is not available."
        if requested == "GPU":
            raise TextGpuUnavailable(message)
        raise ValueError(message)
    return requested


def emit(payload: dict[str, Any]) -> None:
    print(PREFIX + json.dumps(payload, ensure_ascii=False), flush=True)


def read_requests(
    new_cancellation: Callable[[], Cancellation],
    cancel: Callable[[Cancellation], None],
    *,
    cancel_on_close: bool = False,
) -> SimpleQueue[tuple[dict[str, Any], Cancellation] | None]:
    """Read Stop commands while the inference thread is inside a runtime call."""
    requests: SimpleQueue[tuple[dict[str, Any], Cancellation] | None] = SimpleQueue()
    stream = sys.stdin

    def read() -> None:
        cancellation = None
        try:
            for line in stream:
                try:
                    request = json.loads(line)
                except json.JSONDecodeError:
                    request = {}
                if not isinstance(request, dict):
                    request = {}
                if request.get("op") == "cancel":
                    if cancellation is not None:
                        cancel(cancellation)
                    continue
                cancellation = new_cancellation()
                requests.put((request, cancellation))
                if request.get("op") == "shutdown":
                    return
        finally:
            if cancel_on_close and cancellation is not None:
                cancel(cancellation)
            requests.put(None)

    threading.Thread(target=read, daemon=True).start()
    return requests


def _prefers_vulkan_for_non_intel_gpu() -> bool:
    """Prefer llama.cpp Vulkan directly when a discrete NVIDIA or AMD GPU is the primary accelerator."""
    if sys.platform == "darwin":
        return False
    try:
        import hardware_inventory
        hw = hardware_inventory.probe_hardware(include_openvino=False)
        primary = hw.get("primaryGpu")
        if isinstance(primary, dict) and primary.get("vendor") in ("nvidia", "amd"):
            return True
    except Exception:
        pass
    return False


def _effective_gguf_load_options(options: dict[str, Any]) -> dict[str, Any]:
    # Pinned llama-server defaults. Explicit GPU layer counts retain their
    # placement guarantees even when automatic fit would choose the same count.
    layers = options.get("gpuLayers")
    prompt_batch = options.get("promptBatch", 2048)
    effective = {
        "gpuLayers": "auto" if layers is None else layers,
        "flashAttention": options.get("flashAttention", "auto"),
        "promptBatch": prompt_batch,
        "microBatch": min(prompt_batch, options.get("microBatch", 512)),
        "keyCacheType": options.get("keyCacheType", "f16"),
        "valueCacheType": options.get("valueCacheType", "f16"),
        "offloadKvCache": options.get("offloadKvCache") is not False,
    }
    if path := options.get("draftModelPath"):
        effective.update(draftModelPath=path, draftMax=options.get("draftMax"))
    return effective


def run_gguf(file: Path, device: str, projector: Path | None) -> int:
    from chat_context import DEFAULT_CONTEXT_SIZE, RECENT_IMAGE_HISTORY_LENGTH
    from gguf_runtime import (
        CompletionCancellation, GGUFComputeError, GGUFServer, QWEN4_GGUF_ARCHITECTURE,
        ensure_runtime, find_installed_runtime, windows_arc_b390,
    )

    runtime_root = Path(os.environ["FERN_GGUF_RUNTIME_ROOT"])
    requests = read_requests(CompletionCancellation, CompletionCancellation.cancel, cancel_on_close=True)
    server = None
    loaded_request_profile = None
    loaded_projector = None
    arc_b390 = None

    def startup_phase(stage: str, text: str) -> None:
        emit({"type": "phase", "stage": stage, "text": text})

    try:
        while pending := requests.get():
            request, cancellation = pending
            log_offset = None
            try:
                if request.get("op") == "shutdown":
                    return 0
                load_only = request.get("op") == "load"
                if not load_only and request.get("op") != "generate":
                    raise ValueError("Unsupported text worker request.")
                # Never download runtimes after a chat message has been sent.
                allow_runtime_download = bool(load_only and request.get("allowRuntimeDownload"))
                raw_messages = request.get("messages")
                if not load_only:
                    if not isinstance(raw_messages, list) or not raw_messages:
                        raise ValueError("The conversation must contain at least one message.")
                    messages_seq = raw_messages
                else:
                    messages_seq = raw_messages if isinstance(raw_messages, list) else ()
                # Match recent_images so a saved but omitted image cannot trigger a different engine load.
                has_images = any(
                    isinstance(message, dict) and message.get("imagePath")
                    for message in messages_seq[-RECENT_IMAGE_HISTORY_LENGTH:]
                )
                vision = not load_only and has_images
                context_size = request.get("contextSize", DEFAULT_CONTEXT_SIZE)
                load_options = request.get("loadOptions") or {}
                if has_images and not projector:
                    raise ValueError("Add the model's vision projector before sending an image.")
                requested_device = request.get("device", device)
                if requested_device not in ("AUTO", "GPU", "CPU"):
                    raise ValueError("Choose Auto, Intel GPU, or CPU.")
                emit({"type": "phase", "stage": "selecting-device"})
                # The GGUF engine enumerates its own devices before loading the model.
                # Importing Python OpenVINO here duplicates that check and can stall
                # the worker during NumPy initialization on Windows.
                gpu_layers = load_options.get("gpuLayers")
                gpu_vision_required = vision and bool(request.get("requireGpuVision"))
                target = "CPU" if requested_device == "CPU" or gpu_layers == 0 else "GPU"
                if target == "CPU" and gpu_vision_required:
                    raise ValueError("This image conversation requires GPU vision. Choose GPU layers in the chat model loader.")
                allow_cpu_fallback = requested_device == "AUTO" and gpu_layers in (None, "auto") and not gpu_vision_required
                request_profile = _effective_gguf_load_options(load_options)
                same_configuration = (
                    server is not None and server.process is not None and server.process.poll() is None
                    and server.context_size == context_size
                    # A failed speculative draft can leave a healthy target running.
                    and (request_profile == loaded_request_profile or request_profile == _effective_gguf_load_options(server.load_options))
                )
                preferred_vulkan = False
                requires_vulkan = False
                architecture = request.get("ggufArchitecture")
                if target == "CPU":
                    backend = "cpu"
                elif same_configuration and server.backend == "cpu" and allow_cpu_fallback and not load_only:
                    # Keep a working CPU fallback warm for follow-up replies.
                    target = "CPU"
                    backend = "cpu"
                elif sys.platform == "darwin":
                    backend = "metal"
                elif sys.platform == "win32" and architecture == QWEN4_GGUF_ARCHITECTURE:
                    # Qwen4 requires the newer GGUF engine. The verified Windows GPU build uses Vulkan.
                    preferred_vulkan = requires_vulkan = True
                    backend = "vulkan"
                elif vision:
                    # The pinned OpenVINO build cannot prefill Gemma 4 vision.
                    preferred_vulkan = requires_vulkan = True
                    backend = "vulkan"
                elif same_configuration and server.backend in ("vulkan", "openvino"):
                    # Keep the active GPU backend warm across follow-up turns.
                    backend = server.backend
                    preferred_vulkan = backend == "vulkan"
                else:
                    # Prefer Vulkan by default on Windows and Linux for fast startup
                    # (5-12s vs 60+s OpenVINO graph warmup) and unified text + vision support.
                    # If a user only has an existing OpenVINO runtime installed from a prior
                    # Fern version, preserve it instead of breaking a working model.
                    if sys.platform == "win32" and architecture in ("gpt-oss", "qwen2"):
                        if arc_b390 is None:
                            arc_b390 = windows_arc_b390()
                        requires_vulkan = bool(arc_b390)
                    has_vulkan = find_installed_runtime(runtime_root, "vulkan", architecture=architecture) is not None
                    has_openvino = (
                        not requires_vulkan
                        and not has_vulkan
                        and not _prefers_vulkan_for_non_intel_gpu()
                        and find_installed_runtime(runtime_root, "openvino", architecture=architecture) is not None
                    )
                    if has_openvino:
                        backend = "openvino"
                    else:
                        preferred_vulkan = True
                        backend = "vulkan"
                requested_projector = projector if vision else None

                def complete(engine: str, reuse: bool) -> dict[str, Any]:
                    nonlocal server, loaded_request_profile, loaded_projector, log_offset
                    log_offset = None
                    emit({"type": "runtime", "backend": engine, "device": target})
                    gpu_projector = vision and (engine == "metal" or bool(request.get("requireGpuVision")))
                    if gpu_projector and engine not in ("vulkan", "metal"):
                        raise ValueError("This image conversation requires GPU vision. Select Available GPU in Preferences.")
                    load_timing = {}
                    if (
                        not reuse or server.backend != engine
                        or (vision and (loaded_projector != requested_projector or server.gpu_projector != gpu_projector))
                    ):
                        if server is not None:
                            emit({"type": "residency", "model": None})
                            server.close()
                            server = None

                        def setup_progress(text: str) -> None:
                            emit({"type": "phase", "text": text})

                        emit({"type": "phase", "stage": "setting-up-runtime"})
                        setup_started = time.perf_counter()
                        executable = ensure_runtime(
                            runtime_root, engine, setup_progress,
                            architecture=architecture, allow_download=allow_runtime_download,
                        )
                        load_timing["runtimeSetupMs"] = (time.perf_counter() - setup_started) * 1000
                        load_started = time.perf_counter()
                        server = GGUFServer(
                            executable, file, requested_projector, target, engine, context_size,
                            gpu_projector=gpu_projector, load_options=load_options, on_phase=startup_phase,
                        )
                        load_timing.update(server.startup_timing)
                        loaded_request_profile = request_profile
                        loaded_projector = requested_projector
                        runtime_context = server.runtime_context
                        emit({"type": "residency", "model": {
                            "backend": engine, "device": target, "enginePid": server.process.pid,
                            "gguf": {"contextSize": server.context_size, "loadOptions": server.load_options},
                            **({"modelPlacement": server.model_placement} if server.model_placement else {}),
                            **({"runtimeContext": runtime_context} if isinstance(runtime_context, dict) and runtime_context else {}),
                            **({"projectorDevice": "GPU" if gpu_projector else "CPU"} if loaded_projector else {}),
                        }})
                        load_timing["modelReadyMs"] = (time.perf_counter() - load_started) * 1000
                    if load_only:
                        cancellation.check()
                        return {"type": "result", "backend": engine, "device": target, "runtimeTiming": load_timing}
                    emit({"type": "cancellable"})
                    emit({"type": "phase", "stage": "preparing-conversation", "text": "Preparing conversation…"})
                    try:
                        log_offset = server.log_path.stat().st_size
                    except OSError:
                        pass
                    result = server.generate(request, emit, cancellation)
                    result["runtimeTiming"].update(load_timing)
                    return result

                try:
                    result = complete(backend, same_configuration)
                except InterruptedError:
                    raise
                except (OSError, RuntimeError) as error:
                    error_code = text_runtime_error_code(error)
                    if error_code == RUNTIME_MISSING:
                        raise
                    out_of_memory = error_code == OUT_OF_MEMORY
                    if out_of_memory and target == "GPU" and server is None and allow_cpu_fallback:
                        cancellation.check()
                        target = "CPU"
                        startup_phase("setting-up-runtime", "GPU memory could not be allocated. Loading on CPU…")
                        result = complete("cpu", False)
                    elif preferred_vulkan and server is None and not out_of_memory:
                        cancellation.check()
                        can_try_openvino = (
                            not requires_vulkan
                            and (allow_runtime_download or find_installed_runtime(runtime_root, "openvino", architecture=architecture) is not None)
                        )
                        if can_try_openvino:
                            arc_b390 = False
                            startup_phase("setting-up-runtime", "Vulkan setup failed. Trying OpenVINO…")
                            try:
                                result = complete("openvino", False)
                            except (OSError, RuntimeError):
                                if allow_cpu_fallback:
                                    target = "CPU"
                                    startup_phase("setting-up-runtime", "No compatible GPU found. Falling back to CPU…")
                                    result = complete("cpu", False)
                                else:
                                    raise
                        elif allow_cpu_fallback:
                            target = "CPU"
                            startup_phase("setting-up-runtime", "Vulkan GPU unavailable. Falling back to CPU…")
                            result = complete("cpu", False)
                        else:
                            raise
                    elif backend == "openvino" and target == "GPU" and server is None and not out_of_memory:
                        cancellation.check()
                        can_try_vulkan = allow_runtime_download or find_installed_runtime(runtime_root, "vulkan", architecture=architecture) is not None
                        if can_try_vulkan:
                            startup_phase("setting-up-runtime", "OpenVINO GPU unavailable. Trying Vulkan…")
                            try:
                                result = complete("vulkan", False)
                            except (OSError, RuntimeError):
                                if allow_cpu_fallback:
                                    target = "CPU"
                                    startup_phase("setting-up-runtime", "No compatible GPU found. Falling back to CPU…")
                                    result = complete("cpu", False)
                                else:
                                    raise
                        elif allow_cpu_fallback:
                            target = "CPU"
                            startup_phase("setting-up-runtime", "No compatible GPU found. Falling back to CPU…")
                            result = complete("cpu", False)
                        else:
                            raise
                    elif (isinstance(error, GGUFComputeError) and backend == "openvino" and target == "GPU"
                          and not cancellation.streaming
                          and "argument shapes are inconsistent" in server.runtime_log_tail(after=log_offset or 0).lower()):
                        cancellation.check()
                        startup_phase("setting-up-runtime", "Switching GPU runtimes…")
                        emit({"type": "residency", "model": None})
                        server.close(force=True)
                        server = None
                        result = complete("vulkan", False)
                    else:
                        raise
                emit(result)
            except InterruptedError:
                # A disconnected prefill can still hold the inference slot. Once decoding
                # begins, both a private summary and a reply can be interrupted over HTTP.
                if server is not None and cancellation.completion_in_flight and not (
                    cancellation.streaming or cancellation.summary_streaming
                ):
                    emit({"type": "residency", "model": None})
                    server.close(force=True)
                    server = None
                emit({"type": "cancelled"})
            except Exception as error:
                code = text_runtime_error_code(error)
                if (not code and log_offset is not None and server is not None and server.process is not None
                        and server.process.poll() is not None and has_memory_failure(server.runtime_log_tail(after=log_offset))):
                    code = OUT_OF_MEMORY
                emit({"type": "error", "error": str(error), "code": code,
                      "traceback": traceback.format_exc()})
        return 0
    finally:
        if server is not None:
            server.close()


def fit_openvino_document_context(
    messages: list[dict[str, Any]], passages: list[dict[str, Any]], context_size: int,
) -> tuple[list[dict[str, Any]], list[dict[str, Any]], int]:
    def characters(turns):
        return sum(len(turn["content"]) for turn in turns)

    # Attached documents belong to the current question. Fit them alongside
    # that question first, then retain the newest complete conversation turns.
    first_turn = int(messages[0]["role"] == "system")
    latest = [*messages[:first_turn], messages[-1]]
    budget = min(OPENVINO_CHAT_CHARACTER_LIMIT, characters(latest) + min(context_size * 2, 12_000))
    grounded, sources, used = add_document_context(latest, passages, budget, characters, chars_per_unit=1)
    oldest = len(messages) - 1
    for index in range(oldest - 2, first_turn - 1, -2):
        used += characters(messages[index:index + 2])
        if used > OPENVINO_CHAT_CHARACTER_LIMIT:
            break
        oldest = index
    return [*grounded[:first_turn], *messages[oldest:-1], grounded[-1]], sources, oldest - first_turn


def qwen4_chat_history(genai, messages: list[dict[str, Any]]) -> tuple[Any, list[Any], list[str], list[str]]:
    import numpy as np
    import openvino as ov
    from PIL import Image, ImageOps

    # Keep the newest distinct, readable images. A reselected image takes its
    # place in the current turn without also using a slot in the earlier history.
    recent_images = {}
    seen_paths: set[Path] = set()
    unavailable = []
    for index in reversed(range(len(messages))):
        if not (image_path := messages[index].get("imagePath")):
            continue
        path = Path(image_path)
        if path in seen_paths:
            continue
        seen_paths.add(path)
        try:
            with Image.open(path) as image:
                if image.width * image.height > MAX_CHAT_IMAGE_PIXELS:
                    raise ValueError("Chat image exceeds the decoder's pixel limit.")
                rgb = ImageOps.exif_transpose(image).convert("RGB")
                rgb.thumbnail((1024, 1024))
                pixels = np.array(rgb, dtype=np.uint8)
        except (OSError, ValueError, Image.DecompressionBombError) as error:
            if text_runtime_error_code(error) == OUT_OF_MEMORY:
                raise
            if index == len(messages) - 1:
                raise ChatImageReadError() from error
            unavailable.append(path.name)
            continue
        recent_images[index] = (path.name, pixels)
        if len(recent_images) == 4:
            break
    turns = []
    images = []
    names = []
    earlier_images = []
    current_image = ""
    for index, turn in enumerate(messages):
        content = turn["content"]
        if index in recent_images:
            name, pixels = recent_images[index]
            image_tag = f"<ov_genai_image_{len(images)}>"
            if index == len(messages) - 1:
                current_image = image_tag + "\n"
            else:
                label = f"Earlier image {len(images) + 1}"
                content += f"\n[{label}]"
                earlier_images.append(f"{label}: {image_tag}")
            images.append(ov.Tensor(pixels))
            names.append(name)
        turns.append({"role": turn["role"], "content": content})
    # OpenVINO assigns newly supplied tensors to the last user message only.
    # Label older images so that the model can still relate them to their turns.
    if earlier_images or current_image:
        turns[-1]["content"] = "\n".join([*earlier_images, current_image + turns[-1]["content"]])
    history = genai.ChatHistory(turns)
    history.set_extra_context({"enable_thinking": False, "reasoning_effort": "off"})
    return history, images, names, unavailable


def run(model_path: str, device: str, projector_path: str = "") -> int:
    folder = Path(model_path).resolve(strict=True)
    if folder.is_file() and folder.suffix.lower() == ".gguf":
        projector = Path(projector_path).resolve(strict=True) if projector_path else None
        return run_gguf(folder, device, projector)

    vlm = projector_path == "--qwen4-openvino"
    runtime_setup_ms = 0.0
    try:
        if vlm:
            setup_started = time.perf_counter()
            import qwen4_openvino

            def runtime_progress(text: str) -> None:
                emit({"type": "phase", "stage": "setting-up-runtime", "text": text})

            packages = qwen4_openvino.ensure_runtime(
                qwen4_openvino.runtime_root(), runtime_progress, allow_download=False,
            )
            sys.path.insert(0, str(packages))
            runtime_setup_ms = (time.perf_counter() - setup_started) * 1000
        emit({"type": "phase", "stage": "selecting-device"})
        discovery_started = time.perf_counter()
        device = resolve_text_device(device)
        device_discovery_ms = (time.perf_counter() - discovery_started) * 1000
    except Exception as error:
        emit({"type": "error", "error": str(error), "code": text_runtime_error_code(error)})
        return 1

    try:
        emit({"type": "runtime", "backend": "openvino", "device": device})
        emit({"type": "phase", "stage": "setting-up-runtime"})
        setup_started = time.perf_counter()
        import openvino_genai as genai
        runtime_setup_ms += (time.perf_counter() - setup_started) * 1000
    except Exception as error:
        emit({"type": "error", "error": f"OpenVINO GenAI is unavailable: {error}", "code": text_runtime_error_code(error)})
        return 1

    pipeline = None
    tokenizer = None
    requests = read_requests(threading.Event, threading.Event.set)
    while pending := requests.get():
        request, cancellation = pending
        try:
            if request.get("op") == "shutdown":
                return 0
            load_only = request.get("op") == "load"
            if not load_only and request.get("op") != "generate":
                raise ValueError("Unsupported text worker request.")
            emit({"type": "runtime", "backend": "openvino", "device": device})
            runtime_timing = {}
            if pipeline is None:
                runtime_timing.update(runtimeSetupMs=runtime_setup_ms, deviceDiscoveryMs=device_discovery_ms)
                emit({"type": "phase", "stage": "loading-model", "text": "Loading the OpenVINO model…"})
                load_started = time.perf_counter()
                if vlm:
                    scheduler = genai.SchedulerConfig()
                    scheduler.enable_prefix_caching = False
                    scheduler.max_num_batched_tokens = 4096
                    scheduler.max_num_seqs = 1
                    pipeline = genai.VLMPipeline(str(folder), device, scheduler_config=scheduler)
                else:
                    pipeline = genai.LLMPipeline(str(folder), device)
                    tokenizer = pipeline.get_tokenizer()
                runtime_timing["modelReadyMs"] = (time.perf_counter() - load_started) * 1000
                resident = {"backend": "openvino", "device": device}
                if vlm:
                    import openvino as ov

                    target = {"runtimeVersion": ov.get_version()}
                    try:
                        target["name"] = str(ov.Core().get_property(device, "FULL_DEVICE_NAME"))
                    except RuntimeError:
                        pass  # A plugin can load the model without exposing its device name.
                    resident["openvinoTarget"] = target
                emit({"type": "residency", "model": resident})

            if load_only:
                emit({"type": "result", "backend": "openvino", "device": device, "runtimeTiming": runtime_timing})
                continue
            emit({"type": "phase", "stage": "preparing-conversation", "text": "Preparing conversation…"})
            preparing = time.perf_counter()

            messages = request.get("messages")
            if not isinstance(messages, list) or not messages:
                raise ValueError("The conversation must contain at least one message.")
            system_prompt = (request.get("systemPrompt") or "").strip()
            if system_prompt:
                messages = [{"role": "system", "content": system_prompt}, *messages]
            sources = []
            omitted_messages = 0
            if passages := request.get("documentPassages"):
                messages, sources, omitted_messages = fit_openvino_document_context(messages, passages, request["contextSize"])
            if vlm:
                history, images, image_names, unavailable_images = qwen4_chat_history(genai, messages)
            else:
                prompt = tokenizer.apply_chat_template(messages, True)

            config = pipeline.get_generation_config()
            config.apply_chat_template = vlm
            raw_max = int(request.get("maxNewTokens") or 0)
            config.max_new_tokens = raw_max if raw_max > 0 else 8192
            config.temperature = max(float(request["temperature"]), 0.01)
            config.top_p = float(request["topP"])
            config.do_sample = float(request["temperature"]) > 0
            raw_seed = request.get("seed")
            config.rng_seed = int(raw_seed) if raw_seed is not None else 0
            sampling = request.get("sampling") or {}
            for option, attribute in (("topK", "top_k"), ("minP", "min_p"), ("repeatPenalty", "repetition_penalty")):
                if option in sampling:
                    setattr(config, attribute, sampling[option])
            if "stopSequences" in sampling:
                config.stop_strings = set(sampling["stopSequences"])

            parts: list[str] = []

            def stream(token: str):
                if cancellation.is_set():
                    return genai.StreamingStatus.CANCEL if vlm else True
                if token and "firstOutputChunkMs" not in runtime_timing:
                    runtime_timing["firstOutputChunkMs"] = (time.perf_counter() - started) * 1000
                    # Until the first callback, Stop may have to interrupt a blocked prefill.
                    emit({"type": "cancellable"})
                parts.append(token)
                emit({"type": "token", "text": token})
                return genai.StreamingStatus.RUNNING if vlm else False

            # A one-element batch returns DecodedResults (single strings return
            # only text in supported release runtimes), retaining true metrics.
            emit({"type": "phase", "stage": "waiting-for-first-token", "text": "Waiting for the first token…"})
            started = time.perf_counter()
            runtime_timing["contextPreparationMs"] = (started - preparing) * 1000
            if vlm:
                try:
                    result = pipeline.generate(history, images=images, generation_config=config, streamer=stream)
                finally:
                    # ChatHistory is rebuilt from each Fern request. Keep model
                    # weights warm while clearing the previous chat's KV and images.
                    pipeline.finish_chat()
            else:
                result = pipeline.generate([prompt], config, stream)
            if cancellation.is_set():
                emit({"type": "cancelled"})
                continue
            elapsed = max(time.perf_counter() - started, 0.001)
            output = result.texts[0] if result.texts else "".join(parts)
            metrics = result.perf_metrics
            input_tokens = metrics.get_num_input_tokens()
            output_tokens = metrics.get_num_generated_tokens()
            # A single-sequence request starts with prompt inference, followed by
            # one inference per decode step. OpenVINO reports these in microseconds.
            inference_times = getattr(getattr(metrics, "raw_metrics", None), "token_infer_durations", None)
            if isinstance(inference_times, (list, tuple)) and inference_times and all(
                type(value) in (int, float) and 0 <= value < float("inf") for value in inference_times
            ):
                runtime_timing["prefillMs"] = inference_times[0] / 1000
                runtime_timing["decodeMs"] = sum(inference_times[1:]) / 1000
            if output_tokens > 1:
                throughput = getattr(metrics, "get_throughput", lambda: None)()
                decode_rate = getattr(throughput, "mean", None)
                if type(decode_rate) in (float, int) and 0 < decode_rate < float("inf"):
                    runtime_timing["decodeTokensPerSecond"] = decode_rate
            cached_tokens = getattr(metrics, "get_num_prefix_cache_hit_tokens", lambda: None)()
            if type(cached_tokens) is int and 0 <= cached_tokens <= input_tokens:
                runtime_timing["cachedPromptTokens"] = cached_tokens
                runtime_timing["evaluatedPromptTokens"] = input_tokens - cached_tokens
            reasons = getattr(result, "finish_reasons", ())
            finish_reason = reasons[0].name.lower() if reasons else None
            context = {"omittedMessages": omitted_messages} if omitted_messages else {}
            if vlm:
                context.update(images=len(image_names), imageNames=image_names)
                if unavailable_images:
                    context["unavailableImageNames"] = unavailable_images
            emit({
                "type": "result",
                "backend": "OpenVINO",
                "device": device,
                "text": output,
                **({"documentSources": sources} if sources else {}),
                **({"context": context} if context else {}),
                "inputTokens": input_tokens,
                "outputTokens": output_tokens,
                "finishReason": finish_reason,
                "generationSeconds": elapsed,
                "tokensPerSecond": output_tokens / elapsed,
                "runtimeTiming": runtime_timing,
            })
        except Exception as error:
            emit({"type": "error", "error": str(error), "code": text_runtime_error_code(error),
                  "traceback": traceback.format_exc()})
    return 0


if __name__ == "__main__":
    if len(sys.argv) not in (3, 4):
        raise SystemExit("Usage: text_generation_worker.py MODEL_PATH DEVICE [PROJECTOR_PATH]")
    if os.name != "nt":
        def exit_on_terminate(_signal, _frame):
            raise SystemExit(0)

        signal.signal(signal.SIGTERM, exit_on_terminate)
    raise SystemExit(run(*sys.argv[1:]))
