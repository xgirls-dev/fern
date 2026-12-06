"""Fit complete chat turns and recent visuals into a local model's context."""
from __future__ import annotations

import hashlib
import json
from dataclasses import dataclass
from typing import Any, Callable


DEFAULT_CONTEXT_SIZE = 8192
OPENVINO_CHAT_CHARACTER_LIMIT = 80_000
MIN_CONTEXT_SIZE = 1024
# llama-server parses --ctx-size as a signed integer.
MAX_CONTEXT_SIZE = 2_147_483_647
QUANTIZED_KV_CACHE_TYPES = ("q8_0", "q4_0", "q4_1", "iq4_nl", "q5_0", "q5_1")
KV_CACHE_TYPES = ("f32", "f16", "bf16", "f8_e4m3", *QUANTIZED_KV_CACHE_TYPES)
MAX_IMAGE_TOKENS = 280
MAX_CHAT_IMAGE_PIXELS = 32 * 1024**2
RECENT_IMAGE_LIMIT = 2
RECENT_IMAGE_HISTORY_LENGTH = 8
SUMMARY_RESERVE = 384

Message = dict[str, Any]


class ContextBudgetError(ValueError):
    """The conversation could not fit in the requested token budget."""


def validate_context_size(requested: object, maximum: int | None = None) -> int:
    upper = min(maximum or MAX_CONTEXT_SIZE, MAX_CONTEXT_SIZE)
    lower = min(MIN_CONTEXT_SIZE, upper)
    if requested is None:
        return min(DEFAULT_CONTEXT_SIZE, upper)
    if type(requested) is not int or not lower <= requested <= upper:
        raise ValueError(f"Context length must be a whole number between {lower:,} and {upper:,} tokens.")
    return requested


def validate_gguf_load_options(
    options: object,
    context_size: int,
    *,
    allowed_draft_paths: set[str] | None = None,
) -> dict[str, Any]:
    if options is None:
        return {}
    allowed_keys = {
        "flashAttention",
        "promptBatch",
        "microBatch",
        "keyCacheType",
        "valueCacheType",
        "offloadKvCache",
        "gpuLayers",
        "draftModelPath",
        "draftMax",
    }
    if not isinstance(options, dict) or set(options) - allowed_keys:
        raise ValueError("Choose valid GGUF load settings.")
    if options.get("flashAttention", "auto") not in ("auto", "on", "off"):
        raise ValueError("Choose Auto, On, or Off for Flash Attention.")
    for key, label, maximum in (
        ("promptBatch", "Prompt batch size", context_size),
        ("microBatch", "Microbatch size", options.get("promptBatch", min(context_size, 2048))),
    ):
        if key not in options:
            continue
        value = options[key]
        if type(value) is not int or not 1 <= value <= maximum:
            raise ValueError(f"{label} must be a whole number between 1 and {maximum:,}.")
    for key in ("keyCacheType", "valueCacheType"):
        if key in options and options[key] not in KV_CACHE_TYPES:
            raise ValueError("Choose a supported KV cache type.")
    if options.get("flashAttention") == "off" and options.get("valueCacheType") in QUANTIZED_KV_CACHE_TYPES:
        raise ValueError("Quantized KV values require Flash Attention. Choose Auto or On, or change KV value precision.")
    if "offloadKvCache" in options and type(options["offloadKvCache"]) is not bool:
        raise ValueError("Choose GPU or system RAM for the KV cache.")
    if "gpuLayers" in options and options["gpuLayers"] is not None:
        gpu_layers = options["gpuLayers"]
        if gpu_layers != "auto" and (type(gpu_layers) is not int or not 0 <= gpu_layers <= 999):
            raise ValueError("GPU offload layers must be Auto or a whole number between 0 and 999.")
    if "draftModelPath" in options and options["draftModelPath"] is not None:
        draft_path = options["draftModelPath"]
        if not isinstance(draft_path, str) or not draft_path.strip() or not draft_path.lower().endswith(".gguf"):
            raise ValueError("Draft model path must point to a local .gguf file.")
        if allowed_draft_paths is not None and draft_path not in allowed_draft_paths:
            raise ValueError("Draft model must be an installed local GGUF model in Fern's library.")
    if "draftMax" in options and options["draftMax"] is not None:
        draft_max = options["draftMax"]
        if type(draft_max) is not int or not 1 <= draft_max <= 32:
            raise ValueError("Speculative draft tokens must be a whole number between 1 and 32.")
    return {key: value for key, value in options.items() if key != "offloadKvCache" or value is False}


@dataclass(frozen=True)
class CompactedHistory:
    dropped: int
    prefix_hash: str
    summary: str


def _prefix_hash(messages: list[Message]) -> str:
    return hashlib.sha256(json.dumps(messages, sort_keys=True).encode()).hexdigest()


def recent_images(
    messages: list[Message], *, readable: Callable[[int, str], bool] | None = None,
) -> list[Message]:
    """Retain the newest distinct, readable recent images and keep all turn text."""
    seen = set()
    keep = set()
    first_recent = max(0, len(messages) - RECENT_IMAGE_HISTORY_LENGTH)
    for index in range(len(messages) - 1, first_recent - 1, -1):
        path = messages[index].get("imagePath")
        if not path or path in seen:
            continue
        seen.add(path)
        if readable is None or readable(index, path):
            keep.add(index)
            if len(keep) == RECENT_IMAGE_LIMIT:
                break
    return [
        turn if index in keep or "imagePath" not in turn
        else {key: value for key, value in turn.items() if key != "imagePath"}
        for index, turn in enumerate(messages)
    ]


def fit_context(
    messages: list[Message],
    measure: Callable[[list[Message]], int],
    summarize: Callable[[str], str],
    budget: int,
    *,
    previous: CompactedHistory | None = None,
    protected_tail: int = 1,
) -> tuple[list[Message], CompactedHistory | None]:
    if messages and messages[0]["role"] == "system":
        system, turns = messages[0]["content"], messages[1:]
    else:
        system, turns = "", messages

    def build(start: int, summary: str = "") -> list[Message]:
        text = "\n\n".join(filter(None, (system, f"Earlier conversation summary:\n{summary}" if summary else "")))
        return ([{"role": "system", "content": text}] if text else []) + turns[start:]

    # Apply the same protection to a cached summary and newly compacted turns.
    # Removing later turns can bring an earlier image back into the protected tail.
    latest_boundary = len(turns) - protected_tail
    tail = range(len(turns) - 1, max(-1, len(turns) - 3), -1)
    latest_image = next((index for index in tail if turns[index].get("imagePath")), None)
    if latest_image is not None:
        latest_boundary = min(latest_boundary, latest_image)

    start, summary = 0, ""
    if previous and previous.dropped <= latest_boundary and (
        previous.prefix_hash == _prefix_hash(turns[:previous.dropped])
    ):
        start, summary = previous.dropped, previous.summary

    candidate = build(start, summary)
    if measure(candidate) <= budget:
        return candidate, previous if start else None

    boundaries = [index for index in range(start + 1, latest_boundary + 1) if turns[index]["role"] == "user"]
    low, high = 0, len(boundaries)
    while low < high:
        mid = (low + high) // 2
        if measure(build(boundaries[mid])) <= budget - SUMMARY_RESERVE:
            high = mid
        else:
            low = mid + 1
    if low == len(boundaries):
        raise ContextBudgetError("The latest message and its image context exceed this context size. Shorten the message or choose a larger context in Chat settings.")

    end = boundaries[low]
    transcript = "\n".join(f"{turn['role']}: {turn['content']}" for turn in turns[start:end])
    summary = summarize("\n\n".join(filter(None, (summary, transcript))))
    candidate = build(end, summary)
    if measure(candidate) > budget:
        raise ContextBudgetError("The compacted conversation exceeds this context size. Choose a larger context in Chat settings.")
    return candidate, CompactedHistory(end, _prefix_hash(turns[:end]), summary)
