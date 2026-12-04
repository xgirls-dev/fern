"""Read GGUF header metadata and estimate KV-cache memory without loading weights."""
from __future__ import annotations

import math
import mmap
import re
import struct
from dataclasses import dataclass
from functools import lru_cache
from pathlib import Path


_FIXED_SIZE = {0: 1, 1: 1, 2: 2, 3: 2, 4: 4, 5: 4, 6: 4, 7: 1, 10: 8, 11: 8, 12: 8}
_STRING_KEYS = {"general.architecture", "general.name", "general.type", "general.size_label", "tokenizer.chat_template"}
_INTEGER_KEYS = {"general.file_type", "general.alignment", "split.count", "split.no"}
_SPLIT_NAME = re.compile(r"-(\d{5})-of-(\d{5})\.gguf$")
_BLOCK_NAME = re.compile(r"^blk\.(\d+)\.")
_SWA_PATTERN = ".attention.sliding_window_pattern"
_UINT32_SUFFIXES = (
    ".context_length",
    ".block_count",
    ".embedding_length",
    ".attention.head_count",
    ".attention.head_count_kv",
    ".attention.key_length",
    ".attention.value_length",
    ".attention.key_length_swa",
    ".attention.value_length_swa",
    ".attention.shared_kv_layers",
    ".attention.sliding_window",
    _SWA_PATTERN,
)
HeaderValue = str | int | tuple[bool, ...]

# llama.cpp llama_ftype labels for the pinned GGUF runtime.
_FILE_TYPE_LABELS = {
    0: "F32", 1: "F16", 2: "Q4_0", 3: "Q4_1", 7: "Q8_0", 8: "Q5_0", 9: "Q5_1",
    10: "Q2_K", 11: "Q3_K_S", 12: "Q3_K_M", 13: "Q3_K_L", 14: "Q4_K_S", 15: "Q4_K_M",
    16: "Q5_K_S", 17: "Q5_K_M", 18: "Q6_K", 19: "IQ2_XXS", 20: "IQ2_XS", 21: "Q2_K_S",
    22: "IQ3_XS", 23: "IQ3_XXS", 24: "IQ1_S", 25: "IQ4_NL", 26: "IQ3_S", 27: "IQ3_M",
    28: "IQ2_S", 29: "IQ2_M", 30: "IQ4_XS", 31: "IQ1_M", 32: "BF16",
    36: "TQ1_0", 37: "TQ2_0", 38: "MXFP4", 39: "NVFP4", 40: "Q1_0", 41: "Q2_0", 42: "F8_E4M3",
}

_KV_TYPE_BYTES = {
    "f32": 4.0,
    "f16": 2.0,
    "bf16": 2.0,
    "f8_e4m3": 1.0,
    "q8_0": 1.0625,
    "q5_1": 0.75,
    "q5_0": 0.6875,
    "q4_1": 0.625,
    "q4_0": 0.5625,
    "iq4_nl": 0.5625,
}

_QUANT_FILENAME_PATTERN = re.compile(
    r"(?:^|[._-])(IQ[1-4]_[A-Z]{1,3}|Q[1-8]_(?:K(?:_[SML])?|0|1|NL)|TQ[12]_0|MXFP4|NVFP4|F8_E4M3|BF16|F16|F32)(?:[._-]|$)",
    re.IGNORECASE,
)


# Tensor type IDs, elements per block, and bytes per block from llama.cpp b12498.
# Future types can still be inspected with offset checks alone.
_TENSOR_BLOCKS = {
    0: (1, 4),       # f32
    1: (1, 2),       # f16
    2: (32, 18),     # q4_0
    3: (32, 20),     # q4_1
    6: (32, 22),     # q5_0
    7: (32, 24),     # q5_1
    8: (32, 34),     # q8_0
    9: (32, 36),     # q8_1
    10: (256, 84),   # q2_K
    11: (256, 110),  # q3_K
    12: (256, 144),  # q4_K
    13: (256, 176),  # q5_K
    14: (256, 210),  # q6_K
    15: (256, 292),  # q8_K
    16: (256, 66),   # iq2_xxs
    17: (256, 74),   # iq2_xs
    18: (256, 98),   # iq3_xxs
    19: (256, 50),   # iq1_s
    20: (32, 18),    # iq4_nl
    21: (256, 110),  # iq3_s
    22: (256, 82),   # iq2_s
    23: (256, 136),  # iq4_xs
    24: (1, 1),      # i8
    25: (1, 2),      # i16
    26: (1, 4),      # i32
    27: (1, 8),      # i64
    28: (1, 8),      # f64
    29: (256, 56),   # iq1_m
    30: (1, 2),      # bf16
    34: (256, 54),   # tq1_0
    35: (256, 66),   # tq2_0
    39: (32, 17),    # mxfp4
    40: (64, 36),    # nvfp4
    41: (128, 18),   # q1_0
    42: (64, 18),    # q2_0
    43: (1, 1),      # f8_e4m3
}


def read_metadata(path: Path, *, require_architecture: bool = True) -> dict[str, HeaderValue]:
    info = path.stat()
    metadata, _ = _read_header(path, info.st_size, info.st_mtime_ns, info.st_ctime_ns, require_architecture)
    return metadata


@lru_cache(maxsize=64)
def _read_header(
    path: Path, size: int, modified: int, changed: int, require_architecture: bool, tensor_sizes: bool = False,
) -> tuple[dict[str, HeaderValue], tuple[tuple[str, int], ...]]:
    if not path.is_file() or path.suffix.lower() != ".gguf" or size < 24:
        raise ValueError("Choose a valid .gguf file.")
    with path.open("rb") as stream, mmap.mmap(stream.fileno(), 0, access=mmap.ACCESS_READ) as data:
        size = len(data)
        if size < 24:
            raise ValueError("The GGUF header is incomplete.")
        version, tensors, entries = struct.unpack_from("<IQQ", data, 4)
        if data[:4] != b"GGUF" or version not in (2, 3) or entries > 100_000:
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

        def skip_array(element: int, count: int) -> None:
            if element in _FIXED_SIZE:
                take(count * _FIXED_SIZE[element])
            elif element == 8 and count <= (size - offset) // 8:
                for _ in range(count):
                    string(False)
            else:
                raise ValueError("The GGUF array metadata is invalid.")

        def skip(kind: int) -> None:
            if kind in _FIXED_SIZE:
                take(_FIXED_SIZE[kind])
            elif kind == 8:
                string(False)
            elif kind == 9:
                skip_array(integer("<I"), integer("<Q"))
            else:
                raise ValueError("The GGUF metadata contains an unsupported value type.")

        values: dict[str, HeaderValue] = {}
        for _ in range(entries):
            key = string(True)
            kind = integer("<I")
            if kind == 8 and key in _STRING_KEYS:
                values[key] = string(True)
            elif kind in (2, 4) and key in _INTEGER_KEYS:
                values[key] = integer("<H" if kind == 2 else "<I")
            elif kind == 4 and key.endswith(_UINT32_SUFFIXES):
                values[key] = integer("<I")
            elif kind == 9 and key.endswith(_SWA_PATTERN):
                element, count = integer("<I"), integer("<Q")
                if element == 7 and count <= 999:
                    values[key] = struct.unpack_from(f"<{count}?", data, take(count))
                else:
                    skip_array(element, count)
            else:
                skip(kind)
        if require_architecture and not values.get("general.architecture"):
            raise ValueError("The GGUF file does not declare a model architecture.")
        if not tensors:
            split_count = values.get("split.count")
            if isinstance(split_count, int) and split_count > 1 and values.get("split.no", 0) == 0:
                return values, ()  # llama-gguf-split can leave the first shard metadata-only.
            raise ValueError("The GGUF file contains no model tensors.")
        if not tensor_sizes:
            return values, ()

        # Validate payload boundaries from the descriptors without reading weights.
        if tensors > (size - offset) // 24:
            raise ValueError("The GGUF tensor directory is incomplete.")
        offsets = []
        for _ in range(tensors):
            name = string(True)
            dimensions = integer("<I")
            if dimensions > 4:
                raise ValueError("The GGUF tensor dimensions are invalid.")
            shape = tuple(integer("<q") for _ in range(dimensions)) or (1,)
            if any(length < 0 for length in shape):
                raise ValueError("The GGUF tensor dimensions are invalid.")
            tensor_type = integer("<I")
            elements = math.prod(shape)
            minimum = int(elements > 0)
            if block := _TENSOR_BLOCKS.get(tensor_type):
                block_elements, block_bytes = block
                if shape[0] % block_elements:
                    raise ValueError("The GGUF tensor shape is invalid for its quantization.")
                minimum = elements // block_elements * block_bytes
            offsets.append((integer("<Q"), name, minimum))
        alignment = int(values.get("general.alignment", 32))
        if alignment < 1 or alignment & (alignment - 1):
            raise ValueError("The GGUF tensor alignment is invalid.")
        data_start = (offset + alignment - 1) & -alignment
        offsets.sort(key=lambda tensor: tensor[0])
        if offsets[0][0] != 0:
            raise ValueError("The GGUF tensor offsets are invalid.")
        offsets.append((size - data_start, "", 0))
        spans = []
        for (start, name, minimum), (end, _, _) in zip(offsets, offsets[1:]):
            if end - start < minimum:
                raise ValueError("The GGUF tensor data is incomplete.")
            spans.append((name, end - start))
        return values, tuple(spans)


def model_files(path: Path, metadata: dict[str, HeaderValue]) -> tuple[Path, ...]:
    """Resolve the exact sibling filenames llama.cpp will read for a split GGUF."""
    count = int(metadata.get("split.count", 1))
    if count <= 1:
        return (path,)
    match = _SPLIT_NAME.search(path.name)
    if not match or int(match[1]) != 1 or int(match[2]) != count or metadata.get("split.no", 0) != 0:
        raise ValueError("Choose the first shard of this split GGUF model.")
    prefix = path.name[:match.start()]
    files = []
    for index in range(1, count + 1):
        shard = path.with_name(f"{prefix}-{index:05d}-of-{count:05d}.gguf")
        if not shard.is_file():
            raise ValueError(f"GGUF shard {index:,} of {count:,} is missing. Keep all shards together.")
        files.append(shard)
    return tuple(files)


def _read_tensor_header(path: Path) -> tuple[dict[str, HeaderValue], tuple[tuple[str, int], ...]]:
    info = path.stat()
    return _read_header(path, info.st_size, info.st_mtime_ns, info.st_ctime_ns, False, True)


def validate_model_files(path: Path) -> None:
    """Check the tensor directory and payload extents of each GGUF shard."""
    try:
        metadata, _ = _read_tensor_header(path)
        if not metadata.get("general.architecture"):
            raise ValueError("The GGUF file does not declare a model architecture.")
        for shard in model_files(path, metadata)[1:]:
            _read_tensor_header(shard)
    except OSError as error:
        raise ValueError("The GGUF model files could not be read. Check their location and try again.") from error
    except (ValueError, struct.error) as error:
        raise ValueError("The GGUF model file is incomplete or invalid. Replace the damaged file and try again.") from error


@dataclass(frozen=True)
class WeightLayout:
    layer_bytes: tuple[int, ...]
    tied_output_bytes: int


def read_weight_layout(files: tuple[Path, ...], blocks: int) -> WeightLayout | None:
    if not 1 <= blocks <= 999:
        return None
    layer_bytes = [0] * (blocks + 1)
    embedding_bytes = 0
    separate_output = False
    for path in files:
        _, spans = _read_tensor_header(path)
        for name, size in spans:
            if block := _BLOCK_NAME.match(name):
                layer_bytes[min(int(block[1]), blocks)] += size
            elif name.startswith(("output.", "output_")):
                layer_bytes[-1] += size
                separate_output |= name == "output.weight"
            elif name == "token_embd.weight":
                embedding_bytes += size
    if not all(layer_bytes[:-1]):
        return None
    return WeightLayout(tuple(layer_bytes), 0 if separate_output else embedding_bytes)


def is_projector(metadata: dict[str, HeaderValue]) -> bool:
    return metadata["general.architecture"] == "clip" or metadata.get("general.type") == "mmproj"


def quantization_label(file_type: int | None = None, filename: str = "") -> str:
    if isinstance(file_type, int) and file_type in _FILE_TYPE_LABELS:
        return _FILE_TYPE_LABELS[file_type]
    match = _QUANT_FILENAME_PATTERN.search(filename)
    if match:
        return match.group(1).upper()
    return "GGUF"


def kv_bytes_per_token(
    metadata: dict[str, HeaderValue],
    *,
    key_cache_type: str = "f16",
    value_cache_type: str = "f16",
) -> int | None:
    """Estimate KV cache bytes per context token from GGUF architecture dimensions."""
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


def padded_cache_context(context_size: int) -> int:
    """llama.cpp aligns the allocated context to 256 tokens."""
    return (context_size + 255) // 256 * 256


def sliding_window_kv_bytes_by_layer(
    metadata: dict[str, HeaderValue], context_size: int, micro_batch_size: int,
    *, key_cache_type: str, value_cache_type: str,
) -> tuple[int, ...] | None:
    arch = metadata.get("general.architecture")
    if arch not in ("gemma4", "gpt-oss"):
        return None
    prefix = f"{arch}.attention."
    blocks = metadata.get(f"{arch}.block_count")
    if not isinstance(blocks, int) or not 1 <= blocks <= 999:
        return None
    pattern = metadata.get(f"{arch}{_SWA_PATTERN}")
    shared = metadata.get(prefix + "shared_kv_layers", 0) if arch == "gemma4" else 0
    dimensions = [metadata.get(prefix + name) for name in ("head_count_kv", "sliding_window", "key_length", "value_length")]
    if arch == "gemma4":
        dimensions += [metadata.get(prefix + name) for name in ("key_length_swa", "value_length_swa")]
    else:
        # GPT-OSS alternates sliding and full attention, starting with sliding
        # attention, unless its GGUF provides a different pattern.
        period = 2 if pattern is None else pattern
        if isinstance(period, int) and period >= 0:
            pattern = tuple(period == 0 or index % period < period - 1 for index in range(blocks))
        dimensions += dimensions[-2:]
    if not isinstance(pattern, tuple) or len(pattern) != blocks or not isinstance(shared, int) or not 0 <= shared < blocks:
        return None
    if not all(isinstance(value, int) and value > 0 for value in dimensions):
        return None
    heads, window, key, value, swa_key, swa_value = dimensions
    k_bytes = _KV_TYPE_BYTES.get(key_cache_type.lower(), 2.0)
    v_bytes = _KV_TYPE_BYTES.get(value_cache_type.lower(), 2.0)
    full_cells = padded_cache_context(context_size)
    swa_cells = padded_cache_context(min(full_cells, window + micro_batch_size))
    full_bytes = round(full_cells * heads * (key * k_bytes + value * v_bytes))
    swa_bytes = round(swa_cells * heads * (swa_key * k_bytes + swa_value * v_bytes))
    # The last blocks read existing caches, and the output projection has no cache.
    return tuple(swa_bytes if sliding else full_bytes for sliding in pattern[:len(pattern) - shared]) + (0,) * (shared + 1)
