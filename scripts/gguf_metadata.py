"""Read GGUF header metadata and estimate KV-cache memory without loading weights."""
from __future__ import annotations

import mmap
import re
import struct
from functools import lru_cache
from pathlib import Path


_FIXED_SIZE = {0: 1, 1: 1, 2: 2, 3: 2, 4: 4, 5: 4, 6: 4, 7: 1, 10: 8, 11: 8, 12: 8}
_STRING_KEYS = {"general.architecture", "general.name", "general.type", "general.size_label", "tokenizer.chat_template"}
_UINT32_SUFFIXES = (
    ".context_length",
    ".block_count",
    ".embedding_length",
    ".attention.head_count",
    ".attention.head_count_kv",
    ".attention.key_length",
    ".attention.value_length",
)

# Standard llama.cpp GGML_FTYPE enum labels.
_FILE_TYPE_LABELS = {
    0: "F32", 1: "F16", 2: "Q4_0", 3: "Q4_1", 7: "Q8_0", 8: "Q5_0", 9: "Q5_1",
    10: "Q2_K", 11: "Q3_K_S", 12: "Q3_K_M", 13: "Q3_K_L", 14: "Q4_K_S", 15: "Q4_K_M",
    16: "Q5_K_S", 17: "Q5_K_M", 18: "Q6_K", 19: "IQ2_XXS", 20: "IQ2_XS", 21: "Q2_K_S",
    22: "IQ3_XS", 23: "IQ3_XXS", 24: "IQ1_S", 25: "IQ4_NL", 26: "IQ3_S", 27: "IQ3_M",
    28: "IQ2_S", 29: "IQ2_M", 30: "IQ4_XS", 31: "IQ1_M", 32: "BF16",
    36: "TQ1_0", 37: "TQ2_0",
}

_KV_TYPE_BYTES = {
    "f32": 4.0,
    "f16": 2.0,
    "bf16": 2.0,
    "q8_0": 1.0625,
    "q5_1": 0.75,
    "q5_0": 0.6875,
    "q4_1": 0.625,
    "q4_0": 0.5625,
}

_QUANT_FILENAME_PATTERN = re.compile(
    r"(?:^|[._-])((?:IQ[1-4]_[A-Z]{1,3}|Q[2-8]_(?:K(?:_[SML])?|0|1|NL)|TQ[12]_0|BF16|F16|F32))(?:[._-]|$)",
    re.IGNORECASE,
)


def read_metadata(path: Path, *, require_architecture: bool = True) -> dict[str, str | int]:
    info = path.stat()
    return _read_metadata(path, info.st_size, info.st_mtime_ns, require_architecture)


@lru_cache(maxsize=64)
def _read_metadata(path: Path, size: int, modified: int, require_architecture: bool) -> dict[str, str | int]:
    if not path.is_file() or path.suffix.lower() != ".gguf" or size < 24:
        raise ValueError("Choose a valid .gguf file.")
    with path.open("rb") as stream, mmap.mmap(stream.fileno(), 0, access=mmap.ACCESS_READ) as data:
        version, tensors, entries = struct.unpack_from("<IQQ", data, 4)
        if data[:4] != b"GGUF" or version not in (2, 3) or not tensors or entries > 100_000:
            raise ValueError("The file is not a supported GGUF v2 or v3 model.")
        offset = 24

        def take(length: int) -> int:
            nonlocal offset
            start = offset
            offset += length
            if offset > size:
                raise ValueError("The GGUF metadata is incomplete.")
            return start

        def integer(fmt: str) -> int:
            return struct.unpack_from(fmt, data, take(struct.calcsize(fmt)))[0]

        def string(read: bool) -> str:
            length = integer("<Q")
            start = take(length)
            if read and length > 1024 * 1024:
                raise ValueError("The GGUF text metadata is too large.")
            return data[start:offset].decode("utf-8") if read else ""

        def skip(kind: int) -> None:
            if kind in _FIXED_SIZE:
                take(_FIXED_SIZE[kind])
            elif kind == 8:
                string(False)
            elif kind == 9:
                element, count = integer("<I"), integer("<Q")
                if element in _FIXED_SIZE:
                    take(count * _FIXED_SIZE[element])
                elif element == 8 and count <= (size - offset) // 8:
                    for _ in range(count):
                        string(False)
                else:
                    raise ValueError("The GGUF array metadata is invalid.")
            else:
                raise ValueError("The GGUF metadata contains an unsupported value type.")

        values: dict[str, str | int] = {}
        for _ in range(entries):
            key = string(True)
            kind = integer("<I")
            if kind == 8 and key in _STRING_KEYS:
                values[key] = string(True)
            elif kind == 4 and (key == "general.file_type" or key.endswith(_UINT32_SUFFIXES)):
                values[key] = integer("<I")
            else:
                skip(kind)
        if require_architecture and not values.get("general.architecture"):
            raise ValueError("The GGUF file does not declare a model architecture.")
        return values


def is_projector(metadata: dict[str, str | int]) -> bool:
    return metadata["general.architecture"] == "clip" or metadata.get("general.type") == "mmproj"


def quantization_label(file_type: int | None = None, filename: str = "") -> str:
    if isinstance(file_type, int) and file_type in _FILE_TYPE_LABELS:
        return _FILE_TYPE_LABELS[file_type]
    match = _QUANT_FILENAME_PATTERN.search(filename)
    if match:
        return match.group(1).upper()
    return "GGUF"


def kv_bytes_per_token(
    metadata: dict[str, str | int],
    *,
    key_cache_type: str = "f16",
    value_cache_type: str = "f16",
) -> int | None:
    """Compute exact KV cache bytes per context token from GGUF architecture dimensions."""
    arch = str(metadata.get("general.architecture") or "").strip()
    if not arch:
        return None
    layers = metadata.get(f"{arch}.block_count")
    embd = metadata.get(f"{arch}.embedding_length")
    heads = metadata.get(f"{arch}.attention.head_count")
    kv_heads = metadata.get(f"{arch}.attention.head_count_kv") or heads
    if not all(isinstance(v, int) and v > 0 for v in (layers, kv_heads)):
        return None
    key_dim = metadata.get(f"{arch}.attention.key_length")
    val_dim = metadata.get(f"{arch}.attention.value_length")
    if not isinstance(key_dim, int) or key_dim <= 0:
        if isinstance(embd, int) and isinstance(heads, int) and heads > 0:
            key_dim = embd // heads
        else:
            return None
    if not isinstance(val_dim, int) or val_dim <= 0:
        val_dim = key_dim
    k_bytes = _KV_TYPE_BYTES.get(key_cache_type.lower(), 2.0)
    v_bytes = _KV_TYPE_BYTES.get(value_cache_type.lower(), 2.0)
    return int(round(int(layers) * int(kv_heads) * (int(key_dim) * k_bytes + int(val_dim) * v_bytes)))
