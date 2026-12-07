"""Identify failures reported by the local text runtimes."""
import errno
import re

OUT_OF_MEMORY = "out-of-memory"
INVALID_CHAT_IMAGE = "invalid-chat-image"
GPU_UNAVAILABLE = "gpu-unavailable"
RUNTIME_MISSING = "runtime-missing"
_MEMORY_FAILURE = re.compile(
    r"\bout of (?:(?:gpu|host|device) )?memory\b"
    r"|\b(?:ggml_aligned_malloc:\s*insufficient memory|cannot allocate memory)\b"
    r"|\b(?:VK_ERROR_OUT_OF_(?:DEVICE|HOST)_MEMORY|ErrorOutOf(?:Device|Host)Memory"
    r"|CL_MEM_OBJECT_ALLOCATION_FAILURE|CL_OUT_OF_HOST_MEMORY|std::bad_alloc)\b"
    r"|\bexceeded max size of memory object allocation\b",
    re.IGNORECASE,
)


class TextRuntimeMemoryError(RuntimeError):
    code = OUT_OF_MEMORY


class TextGpuUnavailable(RuntimeError):
    code = GPU_UNAVAILABLE


class TextRuntimeMissingError(RuntimeError):
    code = RUNTIME_MISSING


class ChatImageReadError(ValueError):
    code = INVALID_CHAT_IMAGE

    def __init__(self) -> None:
        super().__init__("The image for this message could not be opened. Attach it again or remove it.")


def has_memory_failure(detail: str) -> bool:
    return bool(_MEMORY_FAILURE.search(detail))


def text_runtime_error_code(error: Exception) -> str | None:
    code = getattr(error, "code", None)
    if code:
        return code
    if (isinstance(error, MemoryError) or isinstance(error, OSError) and error.errno == errno.ENOMEM
            or has_memory_failure(str(error))):
        return OUT_OF_MEMORY
    return None
