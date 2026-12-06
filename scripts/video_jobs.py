"""Track local video jobs and publish clips only after a successful render."""

import errno
import io
import json
import logging
import re
import shutil
import threading
import time
import uuid
from contextlib import contextmanager
from pathlib import Path

from model_catalog import INTEL_MEDIA_CATALOG
from storage_manager import RequestAdmissionError, reserve_request


VIDEO_JOB_ID = re.compile(r"[0-9]{13}-[a-f0-9]{8}")
VIDEO_THREAD_ID = re.compile(r"video-(?:previous|[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12})")
MAX_ACTIVITY_LINES = 120
MAX_RUNTIME_LOG_BYTES = 128 * 1024
MAX_VIDEO_POSTER_BYTES = 256 * 1024
MISSING_VIDEO = "The saved video file is unavailable."
VIDEO_REQUEST_USED = "This video request was already used. Check Video history before trying again."
READY_CLIP = re.compile(r"ready-([0-9]+)\.(mp4|webm)")
VIDEO_SAVE_PENDING = "The video finished rendering and is waiting to be saved. Check local storage and Fern will retry."
VIDEO_SAVE_DISK_FULL = "The video finished rendering. Free disk space and Fern will finish saving it."
VIDEO_TIMER = re.compile(r"^\[[IV]\] ([^\r\n]+?) completed, taking (\d{1,12}(?:\.\d{1,9})?) *(ms|s)(?=\s|$)", re.MULTILINE)


def video_runtime_timings(log: str) -> dict[str, float]:
    elapsed: dict[str, float] = {}
    for stage, amount, unit in VIDEO_TIMER.findall(log.replace("\r", "\n")):
        elapsed[stage] = elapsed.get(stage, 0) + float(amount) * (1_000 if unit == "s" else 1)
    labels = {
        "weightLoadMs": ("loading tensors",),
        "promptEncodingMs": ("get_learned_condition", "computing LTXAV condition graph"),
        "samplingMs": ("sampling",),
        "videoDecodeMs": ("decode_first_stage", "computing vae decode graph"),
        "audioDecodeMs": ("ltx audio vae decode",),
        "mp4EncodeMs": ("Fern MP4 encoding",),
        "posterExtractionMs": ("Fern preview extraction",),
    }
    # Some runtimes time both the enclosing stage and its nested graph.
    timings = {}
    for field, markers in labels.items():
        for stage in markers:
            if stage in elapsed:
                timings[field] = round(elapsed[stage], 3)
                break
    return timings


def align_video_dimension(value, step):
    return max(256, min(1280, (value + step - 1) // step * step))


class VideoJobs:
    def __init__(self, runtime, cache: Path, data: Path, outputs: Path):
        self.runtime = runtime
        self.cache = cache
        self.staging = data / "video-staging"
        self.metadata = data / "videos"
        self.requests = data / "video-requests"
        self.posters = data / "references"
        self.diagnostics = data / "video-diagnostics" / "last-failure.log"
        self.outputs = outputs
        self.lock = threading.Lock()
        self.job = {"id": None, "threadId": None, "startedAt": None, "status": "idle", "phase": None, "logs": [], "output": None, "error": None}
        self.cancel = None
        self.worker = None
        self._recover_publications(discard_incomplete=True)

    def snapshot(self):
        with self.lock:
            return dict(self.job)

    def running(self):
        return self.snapshot()["status"] in ("running", "stopping")

    @contextmanager
    def reset(self):
        with self.lock:
            if self.job["status"] in ("running", "stopping"):
                raise ValueError("Finish or stop the current video generation first.")
            yield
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
            if record:
                records.append(record if self._output_exists(record["name"]) else {**record, "unavailable": True})
        return records

    def _output_exists(self, name):
        try:
            return (self.outputs / name).is_file()
        except OSError:
            return False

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
            if output and not self._output_exists(output["name"]):
                return {**self.job, "status": "failed", "output": None, "error": MISSING_VIDEO}
            return dict(self.job)
        if record := self._read_record(identifier):
            if record.get("threadId") != thread_id:
                raise ValueError("This video request belongs to another thread.")
            exists = self._output_exists(record["name"])
            return {
                "id": identifier, "threadId": thread_id, "status": "complete" if exists else "failed",
                "startedAt": None, "phase": None, "logs": [], "output": record if exists else None,
                "error": None if exists else MISSING_VIDEO,
            }
        if ((self.requests / identifier).exists()
                or (self.metadata / f"{identifier}.json").exists()
                or any((root / f"video-{identifier}").exists() for root in (self.cache, self.staging))):
            raise RequestAdmissionError(409, "video-request-replayed", VIDEO_REQUEST_USED)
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
            try:
                admitted = reserve_request(self.requests / identifier)
            except OSError as error:
                logging.getLogger(__name__).warning("Could not record video request.", exc_info=True)
                action = "Free up disk space" if error.errno == errno.ENOSPC else "Check local storage"
                raise RequestAdmissionError(503, "video-request-storage",
                                            f"Fern couldn’t save this video request. {action} and try again.") from error
            if not admitted:
                raise RequestAdmissionError(409, "video-request-replayed", VIDEO_REQUEST_USED)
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
            for root in (self.cache, self.staging):
                stage = root / f"video-{identifier}"
                if not stage.is_symlink() and stage.is_dir() and (root == self.staging or (stage / "publish.json").is_file()):
                    shutil.rmtree(stage)
            (self.outputs / f"wan-{identifier}.mp4").unlink(missing_ok=True)
            (self.outputs / f"wan-{identifier}.webm").unlink(missing_ok=True)
            (self.metadata / f"{identifier}.json").unlink(missing_ok=True)
            (self.posters / f"wan-{identifier}.jpg").unlink(missing_ok=True)
            if self.job["id"] == identifier:
                self.job.update(id=None, threadId=None, startedAt=None, status="idle", phase=None, logs=[], output=None, error=None)

    def cache_poster(self, identifier, jpeg: bytes) -> None:
        from PIL import Image

        if not isinstance(identifier, str) or not VIDEO_JOB_ID.fullmatch(identifier):
            raise ValueError("Choose a saved Fern video.")
        if not 0 < len(jpeg) <= MAX_VIDEO_POSTER_BYTES:
            raise ValueError("Invalid video preview size.")
        try:
            with Image.open(io.BytesIO(jpeg)) as image:
                if image.format != "JPEG" or max(image.size) > 480:
                    raise ValueError("Invalid video preview image.")
                image.load()
        except (OSError, Image.DecompressionBombError) as error:
            raise ValueError("Invalid video preview image.") from error

        with self.lock:
            record = self._read_record(identifier)
            if record is None or not self._output_exists(record["name"]):
                raise ValueError(MISSING_VIDEO)
            if record.get("posterFromClip") is True:
                return
            poster = self.posters / f"wan-{identifier}.jpg"
            metadata = self.metadata / f"{identifier}.json"
            suffix = f".{uuid.uuid4().hex}.tmp"
            poster_draft = poster.with_suffix(suffix)
            metadata_draft = metadata.with_suffix(suffix)
            record["posterFromClip"] = True
            try:
                self.posters.mkdir(parents=True, exist_ok=True)
                with poster_draft.open("xb") as stream:
                    stream.write(jpeg)
                with metadata_draft.open("x", encoding="utf-8") as stream:
                    json.dump(record, stream)
                poster_draft.replace(poster)
                metadata_draft.replace(metadata)
            finally:
                poster_draft.unlink(missing_ok=True)
                metadata_draft.unlink(missing_ok=True)
            if self.job["id"] == identifier and self.job["status"] == "complete":
                self.job["output"] = record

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

    def recover_completed(self):
        with self.lock:
            if self.job["status"] not in ("running", "stopping"):
                self._recover_publications()

    def _recover_publications(self, *, discard_incomplete=False):
        stages = (*self.cache.glob("video-*"), *self.staging.glob("video-*"))
        for stage in sorted(stages, key=lambda path: path.name, reverse=True):
            identifier = stage.name.removeprefix("video-")
            if not VIDEO_JOB_ID.fullmatch(identifier) or stage.is_symlink():
                continue
            pending = stage / "publish.json"
            if pending.is_symlink():
                continue
            durable = stage.parent == self.staging
            ready = None
            if durable:
                encoded = [
                    file for file in stage.glob("ready-*")
                    if READY_CLIP.fullmatch(file.name) and file.is_file() and not file.is_symlink()
                ]
                if len(encoded) > 1:
                    continue
                if encoded:
                    ready = encoded[0]
            if not pending.is_file() and ready is None:
                if durable and discard_incomplete:
                    if self._read_record(identifier):
                        shutil.rmtree(stage, ignore_errors=True)
                        continue
                    # After a crash only the receipt is needed to reject an old request.
                    shutil.rmtree(stage / "render", ignore_errors=True)
                    try:
                        (stage / "poster.jpg").unlink(missing_ok=True)
                    except OSError:
                        pass
                continue
            record = None
            try:
                if ready is not None and not pending.exists():
                    record = self._publication_record(stage, ready)
                    self._write_publication(stage, record)
                else:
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
                if ready is not None and ready.suffix != ext:
                    continue
                self._publish(stage, identifier, ext, ready if durable else stage / f"video{ext}",
                              poster_from_clip=record.get("posterFromClip") is True)
            except (OSError, ValueError) as error:
                if isinstance(record, dict) and record.get("id") == identifier and self.job["id"] in (None, identifier):
                    self.job.update(id=identifier, threadId=record.get("threadId"), status="failed",
                                    output=None, error=self._save_error(error))
                continue
            shutil.rmtree(stage, ignore_errors=True)
            if self.job["id"] == identifier:
                self.job.update(status="complete", phase=None, error=None, output=record)
                self._record_activity("Video saved.")

    @staticmethod
    def _save_error(error):
        return VIDEO_SAVE_DISK_FULL if isinstance(error, OSError) and error.errno == errno.ENOSPC else VIDEO_SAVE_PENDING

    @staticmethod
    def _publication_record(stage, ready):
        receipt = stage / "request.json"
        if receipt.is_symlink():
            raise ValueError("Invalid staged video request.")
        record = json.loads(receipt.read_text(encoding="utf-8"))
        if not isinstance(record, dict) or record.get("id") != stage.name.removeprefix("video-"):
            raise ValueError("Invalid staged video request.")
        try:
            with (stage / "render" / "runtime.log").open("rb") as stream:
                raw = stream.read(MAX_RUNTIME_LOG_BYTES + 1)
            if len(raw) <= MAX_RUNTIME_LOG_BYTES:
                timings = video_runtime_timings(raw.decode("utf-8", errors="replace"))
                if timings:
                    record["runtimeTiming"] = timings
        except OSError:
            pass
        rendered_poster = stage / "render" / "frame.jpg"
        if rendered_poster.is_file() and not rendered_poster.is_symlink():
            record["posterFromClip"] = True
        elapsed, format_name = READY_CLIP.fullmatch(ready.name).groups()
        name = f"wan-{record['id']}.{format_name}"
        return {**record, "name": name, "url": f"/outputs/{name}", "format": format_name,
                "generationTime": int(elapsed) / 100, "createdAt": ready.stat().st_mtime}

    @staticmethod
    def _write_publication(stage, record):
        draft = stage / "video.json"
        draft.write_text(json.dumps(record), encoding="utf-8")
        draft.replace(stage / "publish.json")

    def _publish(self, stage, identifier, ext, clip, *, poster_from_clip):
        poster = stage / ("render/frame.jpg" if poster_from_clip else "poster.jpg")
        for source, destination in (
            (clip, self.outputs / f"wan-{identifier}{ext}"),
            (poster, self.posters / f"wan-{identifier}.jpg"),
        ):
            destination.parent.mkdir(parents=True, exist_ok=True)
            if source is not None and source.is_file() and not source.is_symlink():
                source.replace(destination)
            elif not destination.is_file() or destination.is_symlink():
                raise FileNotFoundError(f"Missing staged video file: {destination.name}")
        self.metadata.mkdir(parents=True, exist_ok=True)
        (stage / "publish.json").replace(self.metadata / f"{identifier}.json")

    def run(self, identifier, request, event, release_models):
        from intel_media import VIDEO_ID, check_cancel

        stage = self.staging / f"video-{identifier}"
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
            model_id = request.get("model") or VIDEO_ID
            spec = INTEL_MEDIA_CATALOG[model_id]
            record = {
                "id": identifier,
                "posterUrl": "/references/" + poster_name,
                "prompt": request["prompt"], "seed": request["seed"],
                "threadId": request.get("threadId"),
                "width": request["width"], "height": request["height"],
                "fps": spec["fps"], "frames": request["frames"], "duration": request["frames"] / spec["fps"],
                "steps": request["steps"], "enableAudio": bool(request.get("enableAudio", False)),
                "model": model_id, "modelLabel": spec["label"], "modelRevision": spec["revision"],
                "device": "INTEL_GPU",
            }
            (stage / "request.json").write_text(json.dumps(record), encoding="utf-8")
            if request.get("reference") is not None:
                request["reference"].save(stage / "poster.jpg", format="JPEG", quality=85)
            else:
                from PIL import Image
                Image.new("RGB", (max(64, request["width"] // 2), max(64, request["height"] // 2)), (18, 18, 20)).save(
                    stage / "poster.jpg", format="JPEG", quality=80
                )
            work = stage / "render"
            work.mkdir()
            check_cancel(event)
            source, elapsed = self.runtime.generate_video(request, work, event, log)
            ext = source.suffix.lower() if source.suffix.lower() in (".mp4", ".webm") else ".webm"
            # Keep the measured centiseconds with the encoded file even if the manifest write fails.
            ready = stage / f"ready-{round(elapsed * 100)}{ext}"
            with self.lock:
                check_cancel(event)
                # Only a successful return from the encoder can seal a clip for recovery.
                source.replace(ready)
                publishing = True
                record = self._publication_record(stage, ready)
                self._write_publication(stage, record)
                self._publish(stage, identifier, ext, ready, poster_from_clip=record.get("posterFromClip") is True)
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
                self._save_diagnostics(stage / "render", request, error, cancelled=cancelled)
            message = self._save_error(error) if publishing else (
                "Free disk space and try generating the video again." if isinstance(error, OSError) and error.errno == errno.ENOSPC else str(error)
            )
            with self.lock:
                self._record_activity("Generation stopped." if cancelled else "Video generation failed.")
                self.job.update(
                    status="cancelled" if cancelled else "failed", phase=None, output=None,
                    error=None if cancelled else message,
                )
        finally:
            if made_stage and not publishing:
                shutil.rmtree(stage, ignore_errors=True)
            with self.lock:
                if self.cancel is event:
                    self.cancel = None
                    self.worker = None
