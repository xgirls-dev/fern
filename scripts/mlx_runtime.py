"""Tier-1 Apple Silicon MLX (mlx-lm / mlx-vlm) text runtime adapter for Fern."""
from __future__ import annotations

import importlib.util
import platform
import sys
import threading
import time
from typing import Any, Callable


def is_apple_silicon() -> bool:
    return sys.platform == "darwin" and platform.machine().lower() in ("arm64", "aarch64")


def mlx_capabilities() -> dict[str, Any]:
    """Check Apple Silicon MLX availability without importing heavy native libraries."""
    if not is_apple_silicon():
        return {"supported": False, "available": False, "mlxLm": False, "mlxVlm": False, "reason": "Requires Apple Silicon (macOS arm64)."}
    has_lm = importlib.util.find_spec("mlx_lm") is not None
    has_vlm = importlib.util.find_spec("mlx_vlm") is not None
    return {
        "supported": True,
        "available": has_lm,
        "mlxLm": has_lm,
        "mlxVlm": has_vlm,
        "reason": None if has_lm else "Install mlx-lm (`pip install mlx-lm`) to run native MLX models.",
    }


def generate_mlx_stream(
    model_id_or_path: str,
    messages: list[dict[str, str]],
    *,
    system_prompt: str | None = None,
    max_tokens: int = 1024,
    temperature: float = 0.7,
    top_p: float = 0.9,
    on_token: Callable[[str], None] | None = None,
    cancel_event: threading.Event | None = None,
) -> dict[str, Any]:
    """Stream tokens from an mlx-lm model on Apple Silicon unified memory."""
    caps = mlx_capabilities()
    if not caps["available"]:
        raise RuntimeError(caps["reason"] or "MLX runtime is unavailable on this machine.")

    import mlx_lm  # type: ignore[import-not-found]
    from mlx_lm.sample_utils import make_sampler  # type: ignore[import-not-found]

    model, tokenizer = mlx_lm.load(model_id_or_path)
    chat_messages = []
    if system_prompt:
        chat_messages.append({"role": "system", "content": system_prompt})
    chat_messages.extend(messages)
    prompt = tokenizer.apply_chat_template(chat_messages, tokenize=False, add_generation_prompt=True)
    sampler = make_sampler(temp=float(temperature), top_p=float(top_p))

    t0 = time.perf_counter()
    first_tok: float | None = None
    chunks: list[str] = []
    token_count = 0

    for response in mlx_lm.stream_generate(
        model,
        tokenizer,
        prompt=prompt,
        max_tokens=max(1, int(max_tokens)),
        sampler=sampler,
    ):
        if cancel_event is not None and cancel_event.is_set():
            break
        piece = getattr(response, "text", str(response))
        if piece:
            if first_tok is None:
                first_tok = time.perf_counter()
            chunks.append(piece)
            token_count += 1
            if on_token is not None:
                on_token(piece)

    total_s = max(0.001, time.perf_counter() - t0)
    decode_s = max(0.001, time.perf_counter() - (first_tok or t0))
    return {
        "text": "".join(chunks),
        "device": "APPLE_GPU",
        "backend": "mlx",
        "inputTokens": len(tokenizer.encode(prompt)) if hasattr(tokenizer, "encode") else 0,
        "outputTokens": token_count,
        "tokensPerSecond": round(token_count / decode_s, 2),
        "ttftMs": round(((first_tok - t0) * 1000.0) if first_tok else 0.0, 1),
        "totalMs": round(total_s * 1000.0, 1),
        "finishReason": "stop",
    }
