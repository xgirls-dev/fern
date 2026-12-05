from __future__ import annotations

import errno
import hashlib
import io
import json
import logging
import os
import re
import shutil
import tempfile
import threading
from pathlib import Path
from typing import Any
from PIL import Image, ImageOps

CONFIGURED_ROOT = (
    os.environ.get("FERN_ROOT", "").strip()
    or os.environ.get("INTEL_IRIS_ROOT", "").strip()
)
ROOT = Path(CONFIGURED_ROOT).resolve() if CONFIGURED_ROOT else Path(__file__).resolve().parents[1]
DATA_DIR = ROOT / "data"
GALLERY_PATH = DATA_DIR / "flux2_gallery.json"
GALLERY_LOCK = threading.Lock()
SEED_PATTERN = re.compile(r"-seed(\d+)", re.IGNORECASE)
THUMBNAIL_DECODERS = threading.BoundedSemaphore(2)
IMAGE_FILENAME = re.compile(r"[a-zA-Z0-9_-]+\.png")
logger = logging.getLogger(__name__)


def thumbnail_version(stat: os.stat_result) -> str:
    return f"1-{stat.st_mtime_ns:x}-{stat.st_ctime_ns:x}-{stat.st_size:x}-{stat.st_ino:x}"


def thumbnail_matches(path: Path, file_stat: os.stat_result, version: str) -> bool:
    if os.name != "nt":
        return thumbnail_version(file_stat) == version
    # On Windows, fstat can omit the inode. Use the path identity, along
    # with the size and modification time of the file that was actually opened.
    path_stat = path.stat()
    return (thumbnail_version(path_stat) == version
            and (file_stat.st_mtime_ns, file_stat.st_size) == (path_stat.st_mtime_ns, path_stat.st_size))


def image_thumbnail(path: Path, version: str, cache_dir: Path) -> bytes:
    key = hashlib.sha256(os.fsencode(path) + version.encode("ascii")).hexdigest()
    target = cache_dir / f"{key}.webp"
    try:
        return target.read_bytes()
    except OSError:
        pass

    with THUMBNAIL_DECODERS:
        # A previous request may have generated this thumbnail while we were waiting.
        try:
            return target.read_bytes()
        except OSError:
            pass
        with path.open("rb") as original, Image.open(original, formats=("PNG",)) as source:
            if not thumbnail_matches(path, os.fstat(original.fileno()), version):
                raise FileNotFoundError("The output changed while opening its thumbnail.")
            if source.width * source.height > 32 * 1024**2:
                raise ValueError("The source exceeds the thumbnail decoder's pixel limit.")
            ImageOps.exif_transpose(source, in_place=True)
            source.thumbnail((512, 512), Image.Resampling.LANCZOS, reducing_gap=2.0)
            with io.BytesIO() as encoded:
                source.save(encoded, "WEBP", quality=82, method=0, icc_profile=source.info.get("icc_profile", b""))
                data = encoded.getvalue()
            if not thumbnail_matches(path, os.fstat(original.fileno()), version):
                raise FileNotFoundError("The output changed while generating its thumbnail.")

        temp_path = None
        try:
            cache_dir.mkdir(parents=True, exist_ok=True)
            with tempfile.NamedTemporaryFile(dir=cache_dir, suffix=".tmp", delete=False) as temp:
                temp_path = Path(temp.name)
                temp.write(data)
            temp_path.replace(target)
        except OSError:
            pass  # The cache can be cleared during a request or be unavailable.
        finally:
            if temp_path is not None:
                try:
                    temp_path.unlink(missing_ok=True)
                except OSError:
                    pass
        return data


def _empty_gallery() -> dict[str, Any]:
    return {"images": {}}


def _read_unlocked() -> dict[str, Any]:
    if not GALLERY_PATH.exists():
        return _empty_gallery()
    try:
        raw = json.loads(GALLERY_PATH.read_text(encoding="utf-8"))
        if isinstance(raw, dict) and isinstance(raw.get("images"), dict):
            return raw
    except Exception:
        pass
    return _empty_gallery()


def _write_unlocked(data: dict[str, Any]) -> None:
    DATA_DIR.mkdir(parents=True, exist_ok=True)
    temp = GALLERY_PATH.with_suffix(".tmp")
    temp.write_text(json.dumps(data, indent=2) + "\n", encoding="utf-8")
    temp.replace(GALLERY_PATH)


def _save_image_metadata_unlocked(filename: str, metadata: dict[str, Any]) -> None:
    data = _read_unlocked()
    images = data.setdefault("images", {})
    images[filename] = {**images.get(filename, {}), **metadata, "name": filename}
    _write_unlocked(data)


def save_image_metadata(name: str, metadata: dict[str, Any]) -> None:
    with GALLERY_LOCK:
        _save_image_metadata_unlocked(Path(name).name, metadata)


def _publication_root() -> Path:
    return DATA_DIR / "pending-images"


def _read_publication(bundle: Path) -> tuple[str, dict[str, Any]]:
    manifest = bundle / "publish.json"
    if manifest.is_symlink():
        raise ValueError("Invalid image publication manifest.")
    record = json.loads(manifest.read_text(encoding="utf-8"))
    if isinstance(record, dict):
        name, metadata = record.get("name"), record.get("metadata")
        if isinstance(name, str) and IMAGE_FILENAME.fullmatch(name) and isinstance(metadata, dict):
            return name, metadata
    raise ValueError("Invalid image publication manifest.")


def _finish_image_publication(bundle: Path, destination: Path, metadata: dict[str, Any]) -> None:
    staged = bundle / "image.png"
    if staged.is_symlink() or not staged.is_file():
        raise ValueError("Missing staged image.")
    if destination.exists() or destination.is_symlink():
        raise FileExistsError(f"Could not publish {destination.name} because that name is already in use.")
    _save_image_metadata_unlocked(destination.name, {**metadata, "savedMtime": staged.stat().st_mtime})
    staged.replace(destination)


def publish_image(source: Path, stage: Path, outputs: Path, metadata: dict[str, Any]) -> Path:
    if source.is_symlink() or source.resolve().parent != stage.resolve() or not IMAGE_FILENAME.fullmatch(source.name):
        raise ValueError("The worker returned an invalid image path.")
    with Image.open(source, formats=("PNG",)) as image:
        image.verify()

    with GALLERY_LOCK:
        pending = _publication_root()
        pending.mkdir(parents=True, exist_ok=True)
        bundle = Path(tempfile.mkdtemp(prefix="image-", dir=pending))
        destination = outputs / source.name
        if destination.exists() or destination.is_symlink() or destination.name in _read_unlocked()["images"]:
            destination = outputs / f"{source.stem}-{bundle.name}{source.suffix}"
        try:
            manifest = {"name": destination.name, "metadata": metadata}
            (bundle / "publish.json").write_text(json.dumps(manifest), encoding="utf-8")
            # Keep the complete bytes outside the evictable worker cache. A bundle
            # is ready to replay as soon as the PNG arrives by atomic rename.
            source.replace(bundle / "image.png")
        except OSError:
            shutil.rmtree(bundle, ignore_errors=True)
            raise
        try:
            _finish_image_publication(bundle, destination, metadata)
        except OSError as error:
            if error.errno == errno.ENOSPC:
                raise RuntimeError("The render is saved. Free up disk space and restart Fern to recover it in the gallery.") from error
            raise
        shutil.rmtree(bundle, ignore_errors=True)
        return destination


def recover_image_publications(outputs: Path) -> None:
    with GALLERY_LOCK:
        for bundle in _publication_root().glob("image-*"):
            if bundle.is_symlink() or not bundle.is_dir():
                continue
            staged = bundle / "image.png"
            if staged.exists() or staged.is_symlink():
                try:
                    name, metadata = _read_publication(bundle)
                    _finish_image_publication(bundle, outputs / name, metadata)
                except (OSError, ValueError) as error:
                    logger.warning("Could not recover a saved image: %s", error)
                    continue
            # The image either moved to Gallery already or never reached this bundle.
            shutil.rmtree(bundle, ignore_errors=True)


def discard_image_publications(thread_id: str) -> None:
    with GALLERY_LOCK:
        for bundle in _publication_root().glob("image-*"):
            if bundle.is_symlink() or not bundle.is_dir():
                continue
            try:
                _, metadata = _read_publication(bundle)
            except (OSError, ValueError):
                continue
            if metadata.get("threadId") == thread_id:
                shutil.rmtree(bundle)


def get_image_metadata(name: str) -> dict[str, Any] | None:
    filename = Path(name).name
    with GALLERY_LOCK:
        entry = _read_unlocked().get("images", {}).get(filename)
        return dict(entry) if isinstance(entry, dict) else None


def clear_gallery() -> None:
    with GALLERY_LOCK:
        if GALLERY_PATH.exists():
            GALLERY_PATH.unlink()


def parse_seed_from_name(name: str) -> int | None:
    match = SEED_PATTERN.search(name)
    if not match:
        return None
    try:
        return int(match.group(1))
    except ValueError:
        return None


def enrich_image_record(record: dict[str, Any], metadata: dict[str, Any] | None = None) -> dict[str, Any]:
    name = str(record.get("name", ""))
    meta = (metadata.get(name) or {}) if metadata is not None else (get_image_metadata(name) or {})
    enriched = {**record}

    for key in (
        "referenceUsed",
        "referenceUrl",
        "referenceUrls",
        "threadId",
        "imageJobId",
        "batchIndex",
        "prompt",
        "negativePrompt",
        "seed",
        "width",
        "height",
        "steps",
        "guidance",
        "device",
        "modelPath",
        "model",
        "modelLabel",
        "modelFamily",
        "modelRevision",
        "generationTime",
        "textEncoder",
        "loras",
    ):
        if key in meta and meta[key] is not None:
            enriched[key] = meta[key]

    if enriched.get("seed") is None:
        parsed = parse_seed_from_name(name)
        if parsed is not None:
            enriched["seed"] = parsed

    return enriched


def metadata_snapshot() -> dict[str, Any]:
    with GALLERY_LOCK:
        return _read_unlocked().get("images", {})


def gallery_snapshot(outputs: Path, present: dict[str, float]) -> tuple[dict[str, Any], set[str]]:
    with GALLERY_LOCK:
        data = _read_unlocked()
        images = data["images"]
        changed = False
        for name, mtime in present.items():
            meta = images.get(name)
            if not isinstance(meta, dict):
                continue
            if meta.get("hiddenWhileMissing") and not (outputs / name).is_file():
                continue
            was_hidden = meta.pop("hiddenWhileMissing", False)
            if "savedMtime" not in meta or was_hidden:
                meta["savedMtime"] = mtime
                changed = True
        if changed:
            try:
                _write_unlocked(data)
            except OSError:
                logger.warning("Could not update image availability history.", exc_info=True)

        missing = {
            name for name, meta in images.items()
            if name not in present and IMAGE_FILENAME.fullmatch(name) and isinstance(meta, dict)
            and type(meta.get("savedMtime")) in (int, float) and not meta.get("hiddenWhileMissing")
        }
        if missing:
            for bundle in _publication_root().glob("image-*"):
                if bundle.is_symlink() or not (bundle / "image.png").is_file():
                    continue
                try:
                    name, _ = _read_publication(bundle)
                    missing.discard(name)
                except (OSError, ValueError):
                    continue
        return images, missing


def dismiss_image_record(name: str, record_only: bool) -> None:
    with GALLERY_LOCK:
        data = _read_unlocked()
        entry = data["images"].get(name)
        if not isinstance(entry, dict):
            return
        if record_only:
            data["images"].pop(name)
        elif not entry.get("hiddenWhileMissing"):
            entry["hiddenWhileMissing"] = True
        else:
            return
        _write_unlocked(data)


def remove_image_metadata(names) -> None:
    with GALLERY_LOCK:
        data = _read_unlocked()
        for name in names:
            data["images"].pop(name, None)
        _write_unlocked(data)
