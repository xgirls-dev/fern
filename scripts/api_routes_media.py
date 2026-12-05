"""Modular static media streaming, thumbnail caching, health, storage, video & TTS result GET router."""
from __future__ import annotations

import mimetypes
import urllib.parse
from pathlib import Path
from typing import Any

from PIL import Image

import gallery_store
import storage_manager
from media_http import byte_range
from tts_outputs import read_take as read_tts_take, take_name as tts_take_name, valid_job_id as valid_tts_job_id


def handle_media_get(
    handler: Any,
    parsed: urllib.parse.ParseResult,
    *,
    root_dir: Path,
    cache_dir: Path,
    outputs_dir: Path,
    data_dir: Path,
    models_dir: Path,
    video_jobs: Any,
    intel_media: Any,
    model_manager: Any,
) -> bool:
    path = parsed.path

    if path == "/api/health":
        handler.send_json(200, {"ok": True, "service": "fern"})
        return True

    if path == "/api/video/status":
        from intel_media import VIDEO_IDS
        include_history = "job=1" not in parsed.query.split("&")
        if include_history:
            video_jobs.recover_completed()
        models = []
        for model_id in VIDEO_IDS:
            status = intel_media.status(model_id, "AUTO")
            models.append({**status, "id": model_id,
                           "download": model_manager.download_status(model_id, is_installed=status["installed"])})
        primary = next((m for m in models if m.get("runtimeReady")), models[0])
        handler.send_json(200, {
            "job": video_jobs.snapshot(),
            "model": primary,
            "models": models,
            "clips": video_jobs.history() if include_history else None,
        })
        return True

    if path == "/api/tts/result":
        job_id = urllib.parse.parse_qs(parsed.query).get("jobId", [""])[0]
        if not valid_tts_job_id(job_id):
            handler.send_json(400, {"error": "Choose a valid speech job."})
            return True
        try:
            output = read_tts_take(outputs_dir / tts_take_name(job_id))
        except OSError:
            handler.send_json(
                503,
                {"error": "Could not read the saved speech take. Check the output folder and retry."},
                no_store=True,
            )
            return True
        handler.send_json(200, {"output": output}, no_store=True)
        return True

    if path == "/api/storage/status":
        handler.send_json(
            200,
            storage_manager.storage_status(
                root_dir,
                cache_dir=cache_dir,
                outputs_dir=outputs_dir,
                data_dir=data_dir,
                models_dir=models_dir,
            ),
        )
        return True

    if path.startswith(("/outputs/", "/references/")):
        base = data_dir / "references" if path.startswith("/references/") else outputs_dir
        filename = urllib.parse.unquote(path.split("/", 2)[-1])
        if filename != Path(filename).name or "\\" in filename:
            handler.send_error(404)
            return True
        target = (base / filename).resolve()
        try:
            target.relative_to(base.resolve())
        except ValueError:
            handler.send_error(404)
            return True

        if not target.exists() or not target.is_file():
            handler.send_error(404)
            return True

        try:
            info = target.stat()
        except OSError:
            handler.send_error(404)
            return True

        if path.startswith("/outputs/") and target.suffix.lower() == ".png" and parsed.query:
            query = urllib.parse.parse_qs(parsed.query)
            if query.get("thumbnail") == ["1"]:
                version = gallery_store.thumbnail_version(info)
                try:
                    data = gallery_store.image_thumbnail(target, version, cache_dir / "image-thumbnails")
                except (OSError, ValueError, Image.DecompressionBombError):
                    handler.send_error(404)
                    return True
                handler.send_response(200)
                handler.send_header("Content-Type", "image/webp")
                handler.send_header("Content-Length", str(len(data)))
                handler.send_header(
                    "Cache-Control",
                    "private, max-age=86400, immutable" if query.get("v") == [version] else "no-store",
                )
                handler.send_cors_headers()
                handler.end_headers()
                try:
                    handler.wfile.write(data)
                except (BrokenPipeError, ConnectionResetError):
                    pass
                return True

        content_type = mimetypes.guess_type(target.name)[0] or "application/octet-stream"
        size = info.st_size
        try:
            requested = byte_range(handler.headers.get("Range"), size)
        except ValueError:
            handler.send_response(416)
            handler.send_header("Content-Range", f"bytes */{size}")
            handler.send_header("Content-Length", "0")
            handler.send_cors_headers()
            handler.end_headers()
            return True
        start, end = requested if requested else (0, size - 1)
        handler.send_response(206 if requested else 200)
        handler.send_header("Content-Type", content_type)
        handler.send_header("Accept-Ranges", "bytes")
        handler.send_header("Content-Length", str(end - start + 1))
        if requested:
            handler.send_header("Content-Range", f"bytes {start}-{end}/{size}")
        handler.send_cors_headers()
        handler.end_headers()
        try:
            with target.open("rb") as media:
                media.seek(start)
                remaining = end - start + 1
                while remaining > 0:
                    chunk = media.read(min(remaining, 256 * 1024))
                    if not chunk:
                        break
                    handler.wfile.write(chunk)
                    remaining -= len(chunk)
        except (BrokenPipeError, ConnectionResetError):
            pass
        return True

    return False
