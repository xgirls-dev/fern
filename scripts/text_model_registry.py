"""Registry for local OpenVINO and GGUF chat models."""
from __future__ import annotations

import hashlib
import json
import re
import os
import threading
import uuid
from collections.abc import Callable
from functools import lru_cache
from pathlib import Path
from typing import Any
from defusedxml import ElementTree
from defusedxml.common import DefusedXmlException
from gguf_metadata import is_projector, model_files, quantization_label, read_metadata, validate_model_files
import qwen4_openvino


REQUIRED_FILES = (
    "openvino_model.xml",
    "openvino_model.bin",
    "config.json",
    "tokenizer_config.json",
    "openvino_tokenizer.xml",
    "openvino_tokenizer.bin",
    "openvino_detokenizer.xml",
    "openvino_detokenizer.bin",
)


def inspect_gguf(file: Path, projector_path: str | Path | None) -> dict[str, Any]:
    try:
        metadata, files = validate_model_files(file)
    except ValueError:
        # Keep specific metadata and missing-shard errors from the lightweight inspection.
        model_files(file, read_metadata(file))
        raise
    if is_projector(metadata):
        raise ValueError("Select the language model GGUF along with the optional vision projector.")
    template = metadata.get("tokenizer.chat_template", "")
    if not template.strip():
        raise ValueError("Choose an instruction-tuned GGUF with a built-in chat template.")
    projector = None
    if projector_path:
        try:
            projector = Path(projector_path).expanduser().resolve(strict=True)
        except OSError as error:
            raise ValueError("The vision projector is missing or cannot be read. Add the model again with its matching projector.") from error
        try:
            projector_metadata, _ = validate_model_files(projector)
        except ValueError as error:
            raise ValueError("The vision projector GGUF is incomplete or invalid. Add the model again with its matching projector.") from error
        if not is_projector(projector_metadata):
            raise ValueError("The second GGUF file must be a vision projector for this model.")
    architecture = metadata["general.architecture"]
    context = metadata.get(f"{architecture}.context_length")
    block_count = metadata.get(f"{architecture}.block_count")
    file_type = metadata.get("general.file_type")
    quantization = quantization_label(file_type if isinstance(file_type, int) else None, file.name)
    name = re.sub(r"[\r\n\t]+", " ", metadata.get("general.name", file.stem)).strip()[:100]
    return {
        "id": hashlib.sha256(os.path.normcase(str(file)).encode("utf-8")).hexdigest()[:16],
        "name": name or file.stem,
        "path": str(file),
        "format": "gguf",
        "quantization": quantization if quantization != "GGUF" else None,
        "bytes": sum(path.stat().st_size for path in files),
        "architecture": architecture,
        "modelType": architecture,
        "projectorPath": str(projector) if projector else None,
        "supportsVision": projector is not None,
        "supportsReasoning": "enable_thinking" in template,
        "supportsTools": bool(re.search(r"\btools\b", template) and "tool_calls" in template),
        "maxContextSize": context if isinstance(context, int) and context > 0 else None,
        **({"blockCount": block_count} if type(block_count) is int and block_count > 0 else {}),
    }


@lru_cache(maxsize=128)
def _ir_weights_end(path: Path, fingerprint: tuple[int, ...]) -> int | str:
    # The status endpoint polls the registry. Reparse the graph only when its file changes.
    try:
        root = ElementTree.parse(path).getroot()
        if root.tag != "net":
            raise ValueError("Expected an OpenVINO IR network.")
        end = 0
        for layer in root.iter("layer"):
            if layer.get("type") != "Const":
                continue
            data = layer.find("data")
            if data is None or ("offset" not in data.attrib and "size" not in data.attrib):
                continue
            offset, length = int(data.get("offset", "-1")), int(data.get("size", "-1"))
            if offset < 0 or length < 0:
                raise ValueError("A constant has an invalid weight range.")
            end = max(end, offset + length)
        return end
    except (ElementTree.ParseError, DefusedXmlException, LookupError, ValueError) as error:
        return str(error)


def inspect_model(
    path: str | Path, *, projector_path: str | Path | None = None,
    verified_files: dict[str, Path] | None = None,
) -> dict[str, Any]:
    try:
        folder = Path(path).expanduser().resolve(strict=True)
    except OSError as error:
        raise ValueError("The model location is missing or cannot be read. Choose it again.") from error
    if folder.is_file() and folder.suffix.lower() == ".gguf":
        return inspect_gguf(folder, projector_path)
    if projector_path:
        raise ValueError("A vision projector requires a GGUF language model.")
    if not folder.is_dir():
        raise ValueError("Choose a folder containing an OpenVINO text model.")
    def source(name: str) -> Path:
        return (verified_files or {}).get(name, folder / name)

    vlm = not source("openvino_model.xml").is_file() and (
        source("openvino_language_model.xml").is_file() or source("openvino_ngram_embeddings_model.xml").is_file()
    )
    required = qwen4_openvino.REQUIRED_FILES if vlm else REQUIRED_FILES
    missing = [name for name in required if not source(name).is_file()]
    if missing:
        raise ValueError(
            "This folder is not a complete OpenVINO GenAI model export. Missing: "
            + ", ".join(missing) + ". Select the export directory itself, including its converted tokenizer and detokenizer."
        )
    files = {name: source(name) for name in required}
    stats = {name: file.stat() for name, file in files.items()}
    for name, info in stats.items():
        if info.st_size <= 0:
            raise ValueError(f"The model file {name} is empty.")
        if not name.endswith(".xml"):
            continue
        fingerprint = (info.st_dev, info.st_ino, info.st_size, info.st_mtime_ns, info.st_ctime_ns)
        end = _ir_weights_end(files[name], fingerprint)
        if isinstance(end, str):
            raise ValueError(f"{name} is not a valid OpenVINO IR XML file: {end}")
        weights = f"{name[:-4]}.bin"
        if 0 < stats[weights].st_size < end:
            raise ValueError(f"The model file {weights} is incomplete. Restore the full file.")

    try:
        config = json.loads(source("config.json").read_text(encoding="utf-8-sig"))
        tokenizer = json.loads(source("tokenizer_config.json").read_text(encoding="utf-8-sig"))
    except (OSError, json.JSONDecodeError) as error:
        raise ValueError("The model configuration files could not be read.") from error
    if not isinstance(config, dict) or not isinstance(tokenizer, dict):
        raise ValueError("The model configuration files have an invalid format.")
    if vlm and config.get("model_type") not in qwen4_openvino.MODEL_TYPES:
        raise ValueError("This OpenVINO vision export is not a supported Qwen4 model.")
    template = tokenizer.get("chat_template")
    template_file = source("chat_template.jinja")
    if not (isinstance(template, str) and template.strip()) and not (template_file.is_file() and template_file.stat().st_size):
        raise ValueError("This model export does not include a chat template.")

    identity = os.path.normcase(str(folder)).encode("utf-8")
    model_id = hashlib.sha256(identity).hexdigest()[:16]
    marker_name = None
    try:
        metadata = json.loads((folder / ".fern-text-model.json").read_text(encoding="utf-8-sig"))
        marker_name = metadata.get("name") if isinstance(metadata, dict) else None
    except (OSError, json.JSONDecodeError):
        pass
    display_name = str(marker_name or config.get("_name_or_path") or folder.name).strip()
    display_name = re.sub(r"[\r\n\t]+", " ", display_name)[:100] or folder.name
    return {
        "id": model_id,
        "name": display_name,
        "path": str(folder),
        "architecture": ", ".join(str(value) for value in config.get("architectures", [])[:2])
        if isinstance(config.get("architectures"), list)
        else None,
        "modelType": config.get("model_type"),
        **({"format": qwen4_openvino.FORMAT, "supportsVision": True} if vlm else {}),
    }


class TextModelRegistry:
    def __init__(self, path: str | Path):
        self.path = Path(path)
        self._lock = threading.RLock()

    def _read(self) -> list[dict[str, Any]]:
        try:
            data = json.loads(self.path.read_text(encoding="utf-8-sig"))
            if not isinstance(data, dict) or data.get("schemaVersion") != 1:
                raise ValueError("The text model registry has an unsupported format; it has been preserved.")
            models = data.get("models")
            if not isinstance(models, list):
                raise ValueError("The text model registry is invalid.")
            return [item for item in models if isinstance(item, dict) and isinstance(item.get("id"), str) and isinstance(item.get("path"), str)]
        except FileNotFoundError:
            return []
        except (OSError, json.JSONDecodeError) as error:
            raise ValueError("The text model registry could not be read; it has been preserved.") from error

    def snapshot(self) -> list[dict[str, Any]]:
        return [self._snapshot_model(item) for item in self._read()]

    @staticmethod
    def _snapshot_model(item: dict[str, Any]) -> dict[str, Any]:
        try:
            inspected = inspect_model(item["path"], projector_path=item.get("projectorPath"))
        except (KeyError, OSError, TypeError, ValueError) as error:
            return {**item, "installed": False, "error": str(error)}
        return {**item, **inspected, "id": item["id"], "path": item["path"], "installed": True, "error": None}

    def _write(self, models: list[dict[str, Any]]) -> None:
        self.path.parent.mkdir(parents=True, exist_ok=True)
        temp = self.path.with_suffix(self.path.suffix + ".tmp")
        temp.write_text(json.dumps({"schemaVersion": 1, "models": models}, indent=2), encoding="utf-8")
        temp.replace(self.path)

    def add(self, path: str, projector_path: str | None = None) -> dict[str, Any]:
        with self._lock:
            return self._add(path, projector_path)

    def _add(self, path: str, projector_path: str | None) -> dict[str, Any]:
        model = inspect_model(path, projector_path=projector_path)
        models = self._read()
        for index, item in enumerate(models):
            if os.path.normcase(item["path"]) != os.path.normcase(model["path"]):
                continue
            if not projector_path or item.get("projectorPath") == model.get("projectorPath"):
                return self._snapshot_model(item)
            model["id"] = item["id"]
            models[index] = model
            break
        else:
            if any(item["id"] == model["id"] for item in models):
                model["id"] = uuid.uuid4().hex
            models.append(model)
        self._write(models)
        return {**model, "installed": True}

    def relink_gguf(
        self,
        model_id: str,
        path: str | None,
        projector_path: str | None,
        before_write: Callable[[dict[str, Any], dict[str, Any]], None],
    ) -> dict[str, Any]:
        if not path and not projector_path:
            raise ValueError("Choose the original GGUF model or its vision projector.")
        with self._lock:
            models = self._read()
            for index, item in enumerate(models):
                if item["id"] == model_id:
                    break
            else:
                raise ValueError("That model is no longer in the library.")
            if item.get("format") != "gguf":
                raise ValueError("Locate files is available for linked GGUF models.")
            updated = inspect_model(path or item["path"], projector_path=projector_path or item.get("projectorPath"))
            fields = ("architecture", "bytes", "blockCount", "maxContextSize")
            if updated.get("format") != "gguf" or any(
                item.get(field) is not None and item[field] != updated.get(field) for field in fields
            ):
                raise ValueError("Choose the original GGUF model. To use a different model, add it separately.")
            if any(other["id"] != model_id and os.path.normcase(other["path"]) == os.path.normcase(updated["path"])
                   for other in models):
                raise ValueError("Those model weights are already linked to another library entry.")
            updated = {**updated, "id": model_id}
            before_write(item, updated)
            models[index] = updated
            self._write(models)
            return {**updated, "installed": True, "error": None}

    def remove(self, model_id: str) -> None:
        with self._lock:
            self._remove(model_id)

    def _remove(self, model_id: str) -> None:
        models = self._read()
        updated = [item for item in models if item.get("id") != model_id]
        if len(updated) == len(models):
            raise ValueError("That text model is no longer in the library.")
        self._write(updated)
