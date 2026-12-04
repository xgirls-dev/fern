"""Track local video jobs and publish clips only after a successful render."""

import json
import re
import shutil
import threading
import time
import uuid
from pathlib import Path

from model_catalog import INTEL_MEDIA_CATALOG


VIDEO_JOB_ID = re.compile(r"[0-9]{13}-[a-f0-9]{8}")
VIDEO_THREAD_ID = re.compile(r"video-(?:previous|[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12})")
MAX_ACTIVITY_LINES = 120
MAX_RUNTIME_LOG_BYTES = 128 * 1024
MISSING_VIDEO = "The saved video file is unavailable."


def align_video_dimension(value, step):
    return max(256, min(1280, (value + step - 1) // step * step))


class VideoJobs:
    def __init__(self, runtime, cache: Path, data: Path, outputs: Path):
        self.runtime = runtime
        self.cache = cache
        self.metadata = data / "videos"
        self.posters = data / "references"
        self.diagnostics = data / "video-diagnostics" / "last-failure.log"
        self.outputs = outputs
        self.lock = threading.Lock()
        self.job = {"id": None, "threadId": None, "startedAt": None, "status": "idle", "phase": None, "logs": [], "output": None, "error": None}
        self.cancel = None
        self.worker = None
        self._recover_publications()

    def snapshot(self):
        with self.lock:
            return dict(self.job)

    def running(self):
        return self.snapshot()["status"] in ("running", "stopping")

    def clear(self):
        with self.lock:
            self.job.update(id=None, threadId=None, startedAt=None, status="idle", phase=None, logs=[], output=None, error=None)

    def _record_activity(self, message):
        logs = self.job["logs"]
        if not logs or logs[-1] != message:
            # Replace the list so already returned snapshots don't change.
            self.job["logs"] = [*logs[-(MAX_ACTIVITY_LINES - 1):], message]

    def history(self):
        records = []
        for path in sorted(self.metadata.glob("*.json"), reverse=True):
            identifier = path.stem
            if not VIDEO_JOB_ID.fullmatch(identifier):
                continue
            record = self._read_record(identifier)
            if record and (self.outputs / record["name"]).is_file():
                records.append(record)
        return records

    def _read_record(self, identifier):
        try:
            record = json.loads((self.metadata / f"{identifier}.json").read_text(encoding="utf-8"))
        except (ValueError, OSError):
            return None
        if isinstance(record, dict) and record.get("name") in (f"wan-{identifier}.mp4", f"wan-{identifier}.webm"):
            return record
        return None

    @staticmethod
    def _validate_request_id(identifier):
        if identifier is not None and (not isinstance(identifier, str) or not VIDEO_JOB_ID.fullmatch(identifier)):
            raise ValueError("Choose a valid video request ID.")

    def replay(self, identifier, thread_id):
        self._validate_request_id(identifier)
        with self.lock:
            return self._replay_locked(identifier, thread_id)

    def _replay_locked(self, identifier, thread_id):
        if identifier is None:
            return None
        if self.job["id"] == identifier:
            if self.job["threadId"] != thread_id:
                raise ValueError("This video request belongs to another thread.")
            output = self.job["output"]
            if output and not (self.outputs / output["name"]).is_file():
                return {**self.job, "status": "failed", "output": None, "error": MISSING_VIDEO}
            return dict(self.job)
        if record := self._read_record(identifier):
            if record.get("threadId") != thread_id:
                raise ValueError("This video request belongs to another thread.")
            exists = (self.outputs / record["name"]).is_file()
            return {
                "id": identifier, "threadId": thread_id, "status": "complete" if exists else "failed",
                "startedAt": None, "phase": None, "logs": [], "output": record if exists else None,
                "error": None if exists else MISSING_VIDEO,
            }
        if (self.metadata / f"{identifier}.json").exists() or (self.cache / f"video-{identifier}").exists():
            raise ValueError("This video request was already used. Check Video history before trying again.")
        return None

    def start(self, request, release_models):
        from intel_media import VIDEO_ID, VIDEO_IDS

        model_id = request.get("model") or VIDEO_ID
        thread_id = request.get("threadId")
        if thread_id is not None and (not isinstance(thread_id, str) or not VIDEO_THREAD_ID.fullmatch(thread_id)):
            raise ValueError("Choose a valid video thread.")
        identifier = request.get("requestId")
        self._validate_request_id(identifier)
        if model_id not in VIDEO_IDS:
            raise ValueError("Choose a supported video model.")
        spec = INTEL_MEDIA_CATALOG[model_id]
        frames = request.get("frames", spec["frames"])
        valid_frames = (
            isinstance(frames, int)
            and not isinstance(frames, bool)
            and frames in spec["frameOptions"]
        )
        if not valid_frames:
            raise ValueError("Choose a valid video duration.")
        dimension_step = spec.get("dimensionStep", 16)
        width = align_video_dimension(int(request.get("width") or spec["defaultWidth"]), dimension_step)
        height = align_video_dimension(int(request.get("height") or spec["defaultHeight"]), dimension_step)
        steps = request.get("steps", spec["defaultSteps"])
        if type(steps) is not int or not (1 <= steps <= 20):
            raise ValueError("Choose between 1 and 20 video steps.")
        enable_audio = bool(request.get("enableAudio", spec.get("supportsAudio", False)))
        request = {
            **request,
            "model": model_id,
            "frames": frames,
            "width": width,
            "height": height,
            "steps": steps,
            "enableAudio": enable_audio,
        }
        with self.lock:
            if existing := self._replay_locked(identifier, thread_id):
                return existing
            if self.job["status"] in ("running", "stopping"):
                raise ValueError("A video job is already running.")
            started_at = time.time()
            deadline = request.get("admitBefore")
            if deadline is not None and (type(deadline) is not int or deadline <= started_at * 1000):
                raise ValueError("The request timed out before the video could start. Try again.")
            identifier = identifier or f"{int(started_at * 1000)}-{uuid.uuid4().hex[:8]}"
            event = threading.Event()
            self.cancel = event
            self.job.update(id=identifier, threadId=thread_id, startedAt=started_at, status="running",
                            phase="Preparing video…", logs=["Preparing video…"], output=None, error=None)
            self.worker = threading.Thread(
                target=self.run, args=(identifier, request, event, release_models), daemon=True,
            )
            self.worker.start()
            return dict(self.job)

    def stop(self, identifier: str | None = None):
        if identifier is not None and not VIDEO_JOB_ID.fullmatch(identifier):
            raise ValueError("Choose a valid video job to stop.")
        with self.lock:
            if identifier is not None and identifier != self.job["id"]:
                return dict(self.job)
            if self.job["status"] not in ("running", "stopping") or self.cancel is None:
                return dict(self.job)
            self.cancel.set()
            self.job.update(status="stopping", phase="Stopping…")
            self._record_activity("Stopping…")
            return dict(self.job)

    def close(self):
        with self.lock:
            if self.cancel:
                self.cancel.set()
            worker = self.worker
        if worker:
            worker.join(timeout=5)

    def remove(self, identifier):
        if not isinstance(identifier, str) or not VIDEO_JOB_ID.fullmatch(identifier):
            raise ValueError("Choose a saved Fern video.")
        with self.lock:
            if self.job["id"] == identifier and self.job["status"] in ("running", "stopping"):
                raise ValueError("Stop this video generation before deleting it.")
            stage = self.cache / f"video-{identifier}"
            pending = stage / "publish.json"
            if not stage.is_symlink() and pending.is_file():
                pending.unlink(missing_ok=True)
                shutil.rmtree(stage, ignore_errors=True)
            (self.outputs / f"wan-{identifier}.mp4").unlink(missing_ok=True)
            (self.outputs / f"wan-{identifier}.webm").unlink(missing_ok=True)
            (self.metadata / f"{identifier}.json").unlink(missing_ok=True)
            (self.posters / f"wan-{identifier}.jpg").unlink(missing_ok=True)
            if self.job["id"] == identifier:
                self.job.update(id=None, threadId=None, startedAt=None, status="idle", phase=None, logs=[], output=None, error=None)

    def _save_diagnostics(self, stage, request, error, *, cancelled):
        destination = self.diagnostics.with_name("last-stopped.log") if cancelled else self.diagnostics
        encoder_log = stage / "text-encoder-vulkan.log"
        limit = MAX_RUNTIME_LOG_BYTES // 2 if encoder_log.is_file() else MAX_RUNTIME_LOG_BYTES

        def tail(path):
            with path.open("rb") as stream:
                size = stream.seek(0, 2)
                stream.seek(max(0, size - limit))
                return stream.read()

        try:
            runtime_log = stage / "runtime.log"
            if not runtime_log.is_file() and not encoder_log.is_file():
                return
            output = tail(runtime_log) if runtime_log.is_file() else b""
            if encoder_log.is_file():
                output = b"Vulkan text encoder\n" + tail(encoder_log) + b"\n\nCPU text encoder retry\n" + output
            destination.parent.mkdir(parents=True, exist_ok=True)
            header = (
                f"{request['model']} · {request['width']} × {request['height']} · "
                f"{request['frames']} frames · {request['steps']} steps\n{error}\n\n"
            )
            destination.write_bytes(header.encode("utf-8") + output)
        except OSError:
            pass

    def _recover_publications(self):
        for stage in self.cache.glob("video-*"):
            identifier = stage.name.removeprefix("video-")
            if not VIDEO_JOB_ID.fullmatch(identifier) or stage.is_symlink():
                continue
            pending = stage / "publish.json"
            if pending.is_symlink() or not pending.is_file():
                continue
            try:
                record = json.loads(pending.read_text(encoding="utf-8"))
                if not isinstance(record, dict):
                    continue
                name = record.get("name")
                ext = ".mp4" if name == f"wan-{identifier}.mp4" else ".webm" if name == f"wan-{identifier}.webm" else None
                if ext is None or (
                    record.get("id"), record.get("name"), record.get("url"), record.get("posterUrl")
                ) != (
                    identifier, f"wan-{identifier}{ext}", f"/outputs/wan-{identifier}{ext}",
                    f"/references/wan-{identifier}.jpg",
                ):
                    continue
                self._publish(stage, identifier, ext)
            except (OSError, ValueError):
                # Preserve anything already rendered so a later restart can retry.
                continue
            shutil.rmtree(stage, ignore_errors=True)

    def _publish(self, stage, identifier, ext=".webm"):
        for source, destination in (
            (stage / f"video{ext}", self.outputs / f"wan-{identifier}{ext}"),
            (stage / "poster.jpg", self.posters / f"wan-{identifier}.jpg"),
        ):
            destination.parent.mkdir(parents=True, exist_ok=True)
            if source.is_file() and not source.is_symlink():
                source.replace(destination)
            elif not destination.is_file() or destination.is_symlink():
                raise FileNotFoundError(f"Missing staged video file: {source.name}")
        self.metadata.mkdir(parents=True, exist_ok=True)
        (stage / "publish.json").replace(self.metadata / f"{identifier}.json")

    def run(self, identifier, request, event, release_models):
        from intel_media import VIDEO_ID, check_cancel

        stage = self.cache / f"video-{identifier}"
        poster_name = f"wan-{identifier}.jpg"
        made_stage = False
        publishing = False

        def log(message):
            with self.lock:
                if not event.is_set():
                    self.job["phase"] = message
                    self._record_activity(message)

        try:
            release_models()
            check_cancel(event)
            stage.mkdir(parents=True, exist_ok=False)
            made_stage = True
            source, elapsed = self.runtime.generate_video(request, stage, event, log)
            ext = source.suffix.lower() if source.suffix.lower() in (".mp4", ".webm") else ".webm"
            filename = f"wan-{identifier}{ext}"
            model_id = request.get("model") or VIDEO_ID
            spec = INTEL_MEDIA_CATALOG[model_id]
            record = {
                "id": identifier, "name": filename, "url": "/outputs/" + filename,
                "posterUrl": "/references/" + poster_name,
                "prompt": request["prompt"], "seed": request["seed"],
                "threadId": request.get("threadId"),
                "width": request["width"], "height": request["height"],
                "fps": spec["fps"], "frames": request["frames"], "duration": request["frames"] / spec["fps"],
                "steps": request["steps"], "enableAudio": bool(request.get("enableAudio", False)),
                "format": ext.lstrip("."),
                "model": model_id, "modelLabel": spec["label"], "modelRevision": spec["revision"],
                "device": "INTEL_GPU", "generationTime": round(elapsed, 2), "createdAt": time.time(),
            }
            staged_clip = stage / f"video{ext}"
            if source != staged_clip:
                source.replace(staged_clip)
            if request.get("reference") is not None:
                request["reference"].save(stage / "poster.jpg", format="JPEG", quality=85)
            else:
                from PIL import Image
                Image.new("RGB", (max(64, request["width"] // 2), max(64, request["height"] // 2)), (18, 18, 20)).save(
                    stage / "poster.jpg", format="JPEG", quality=80
                )
            (stage / "video.json").write_text(json.dumps(record), encoding="utf-8")
            with self.lock:
                check_cancel(event)
                # Commit intent only after the job can no longer be cancelled.
                (stage / "video.json").replace(stage / "publish.json")
                publishing = True
                self._publish(stage, identifier, ext)
                publishing = False
                audio_tag = " · Audio" if record["enableAudio"] else ""
                self._record_activity(
                    f"Rendered {record['width']}×{record['height']} · {record['duration']:.2f}s "
                    f"({record['fps']} fps) · {record['steps']} steps{audio_tag} · "
                    f"{record['format'].upper()} · {record['modelLabel']} in {record['generationTime']:.1f}s "
                    f"(Seed {record['seed']})."
                )
                self._record_activity("Video saved.")
                self.job.update(status="complete", phase=None, error=None, output=record)
        except Exception as error:
            cancelled = event.is_set() and not publishing
            if made_stage:
                self._save_diagnostics(stage, request, error, cancelled=cancelled)
            with self.lock:
                self._record_activity("Generation stopped." if cancelled else "Video generation failed.")
                self.job.update(
                    status="cancelled" if cancelled else "failed", phase=None, output=None,
                    error=None if cancelled else str(error),
                )
        finally:
            if made_stage and not publishing:
                shutil.rmtree(stage, ignore_errors=True)
            with self.lock:
                if self.cancel is event:
                    self.cancel = None
                    self.worker = None
