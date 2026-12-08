import base64
import errno
from io import BytesIO
import json
import os
import tempfile
import threading
import time
import unittest
import urllib.error
import zipfile
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import Mock, patch

from PIL import Image

import sys

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "scripts"))
from intel_media import IntelMedia, IntelRuntimeExit, LTX_VIDEO_ID, VIDEO_ID, VIDEO_IDS, VULKAN_NOTE, Z_IMAGE_ID, verify_vulkan_residency
from model_catalog import INTEL_MEDIA_CATALOG
import storage_manager
from video_jobs import VideoJobs, align_video_dimension


class IntelMediaTests(unittest.TestCase):
    def test_reports_vulkan_driver_state_before_install_or_generation(self):
        with tempfile.TemporaryDirectory() as directory, patch("intel_media.supported", return_value=True), \
                patch("intel_media.installed", return_value=True):
            worker = IntelMedia(Path(directory))
            started, release = threading.Event(), threading.Event()

            def probe(*args, **kwargs):
                started.set()
                release.wait(5)
                return SimpleNamespace(returncode=0, stdout="unavailable")

            with patch("intel_media.subprocess.run", side_effect=probe) as command:
                try:
                    pending = worker.status(VIDEO_ID, "AUTO")
                    self.assertTrue(started.wait(1))
                    self.assertTrue(pending["checking"])
                    self.assertFalse(pending["runtimeReady"])
                    self.assertFalse(worker.status(Z_IMAGE_ID, "AUTO")["runtimeReady"])
                finally:
                    release.set()
                status = worker.status(Z_IMAGE_ID, "AUTO", wait_for_device=True)
                self.assertFalse(status["checking"])
                self.assertTrue(status["platformSupported"])
                self.assertFalse(status["adapters"][0]["available"])
                self.assertEqual(status["runtimeNote"], VULKAN_NOTE)
                self.assertEqual(status["setupUnavailableReason"], VULKAN_NOTE)
                with self.assertRaisesRegex(ValueError, "No Intel Vulkan GPU"):
                    worker.require_device(VIDEO_ID)
                command.assert_called_once()

    def test_installed_model_requires_a_matching_device_and_driver(self):
        with tempfile.TemporaryDirectory() as directory, patch("intel_media.supported", return_value=True), \
                patch("intel_media.subprocess.run", return_value=SimpleNamespace(returncode=0, stdout="available")), \
                patch("intel_media.installed", return_value=True):
            worker = IntelMedia(Path(directory))
            status = worker.status(VIDEO_ID, "AUTO", wait_for_device=True)
            self.assertTrue(status["runtimeReady"])
            self.assertEqual(status["selectedDevice"], "INTEL_GPU")
            wrong_device = worker.status(VIDEO_ID, "CPU")
            self.assertFalse(wrong_device["runtimeReady"])
            self.assertTrue(wrong_device["adapters"][0]["available"])
            self.assertIn("Choose Intel GPU or Auto", wrong_device["runtimeNote"])

    def test_vulkan_requires_gpu_weights(self):
        verify_vulkan_residency("total params memory size = 6393.71MB (VRAM 6393.71MB, RAM 0.00MB)")
        verify_vulkan_residency(
            "[V] model manager prepared params backend buffers (2132.19 MB, 353 tensors, 3 blocks, VRAM) on Vulkan0\n"
            "[V] model manager prepared params backend buffers (3434.15 MB, 316 tensors, 4 blocks, VRAM) on Vulkan0\n"
            "[V] model manager prepared params backend buffers ( 96.72 MB, 140 tensors, 1 blocks, VRAM) on Vulkan0\n"
        )
        for placement in (
            "total params memory size = 15MB (VRAM 5MB, RAM 10MB)",
            "total params memory size = 0MB (VRAM 0MB, RAM 0MB)",
            "[V] model manager prepared params backend buffers (2132.19 MB, 353 tensors, 3 blocks, RAM) on CPU\n",
            "[V] model manager prepared params backend buffers (2132.19 MB, 353 tensors, 3 blocks, VRAM) on Vulkan0\n"
            "[V] model manager prepared params backend buffers (512.00 MB, 12 tensors, 1 blocks, RAM) on CPU\n",
            "backend could not load",
        ):
            with self.assertRaisesRegex(RuntimeError, "keep all model weights"):
                verify_vulkan_residency(placement)

    def test_kromoss_requires_the_complete_pinned_adapter_for_each_render(self):
        model = "kromoss-opd-dmd2"
        preset = INTEL_MEDIA_CATALOG[model]["preset"]["lora"]
        adapter = {"path": Path(preset["path"]).name, "multiplier": preset["strength"]}
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            worker = IntelMedia(root)
            worker.server = Mock()
            worker.server.poll.return_value = None
            worker.server_model = model
            worker.server_adapter = adapter
            worker.server_log = root / "server.log"
            worker.server_log.write_text("", encoding="utf-8")
            image = BytesIO()
            Image.new("RGB", (640, 768)).save(image, format="PNG")
            response = {"images": [base64.b64encode(image.getvalue()).decode("ascii")]}
            step_seen = threading.Event()
            def render_with(count):
                def request(endpoint, settings, timeout):
                    self.assertEqual(endpoint, "/sdapi/v1/txt2img")
                    self.assertIsNone(timeout, "Production renders must not have a socket deadline")
                    self.assertEqual((settings["width"], settings["height"], settings["steps"]), (640, 768, 12))
                    self.assertEqual(settings["lora"], [adapter])
                    with worker.server_log.open("a", encoding="utf-8") as log:
                        log.write(f"({count} / 756) LoRA tensors have been applied\n")
                        log.write("[V] prompt contains Step 4/12 and is not progress\n")
                        log.write("[I] sampling started\r  |=======> | 1/12 - 3.48s/it")
                    if count == 756:
                        self.assertTrue(step_seen.wait(3), "Steps must appear before the next carriage return.")
                    with worker.server_log.open("a", encoding="utf-8") as log:
                        log.write("\r  |=======> | 12/12 - 3.48s/it\n")
                        log.write("[I] sampling completed, taking 3.48s --- sampling.cpp:99\n")
                        log.write("  |=======> | 12/12 - 3.48s/it\r")
                    return response
                return request
            request = {"model": model, "prompt": "A fox.", "seed": 1,
                       "width": 640, "height": 768, "guidance": 1.0, "steps": 12}
            event = threading.Event()
            with patch("intel_media.threading.Timer"):
                worker.request = render_with(756)
                def observe(message):
                    if message == "Step 1/12":
                        step_seen.set()
                progress = Mock(side_effect=observe)
                worker.generate_image(request, root / "complete.png", event, progress)
                messages = [call.args[0] for call in progress.call_args_list]
                self.assertEqual(messages, [
                    "Preparing image on Intel GPU…", "Generating on Intel GPU…",
                    "Step 1/12", "Step 12/12", "Decoding image…",
                    "Applied 756/756 LoRA tensors on Intel Vulkan.", "Saving image…",
                ])
                self.assertTrue((root / "complete.png").is_file())
                worker.request = render_with(755)
                with self.assertRaisesRegex(RuntimeError, "did not apply completely"):
                    worker.generate_image(request, root / "incomplete.png", event, Mock())
                self.assertFalse((root / "incomplete.png").exists())

    def test_z_image_reuses_the_server_for_strength_changes_and_rejects_partial_loras(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            worker = IntelMedia(root)
            worker.arguments = Mock(return_value=[])
            first = root / "first.safetensors"
            first.write_bytes(b"adapter weights")
            disabled = root / "disabled.safetensors"
            image = BytesIO()
            Image.new("RGB", (512, 512)).save(image, format="PNG")
            response = {"images": [base64.b64encode(image.getvalue()).decode("ascii")]}
            spawned = []
            submitted = []
            counts = "(24 / 24)"
            adapter_paths = []

            def spawn(arguments, *, stdout, **kwargs):
                if "--lora-model-dir" in arguments:
                    prepared = Path(arguments[arguments.index("--lora-model-dir") + 1])
                    self.assertEqual((prepared / "adapter-1.safetensors").read_bytes(), first.read_bytes())
                    self.assertEqual(len(list(prepared.iterdir())), 1)
                    adapter_paths.append(prepared / "adapter-1.safetensors")
                stdout.write(b"total params memory size = 100MB (VRAM 100MB, RAM 0.00MB)\n")
                stdout.flush()
                process = Mock()
                process.poll.return_value = None
                spawned.append(process)
                return process

            def request(endpoint, settings=None, timeout=3):
                if endpoint == "/sdcpp/v1/capabilities":
                    return {}
                if endpoint == "/sdapi/v1/loras":
                    return [{"path": "adapter-1.safetensors"}]
                self.assertEqual(endpoint, "/sdapi/v1/txt2img")
                if not adapter_paths[-1].is_file():
                    raise urllib.error.HTTPError(endpoint, 400, "invalid lora path", {}, None)
                submitted.append(settings.get("lora"))
                with worker.server_log.open("a", encoding="utf-8") as log:
                    log.write(f"{counts} LoRA tensors have been applied\n")
                return response

            worker.request = request
            local = {"path": str(first), "enabled": True, "strength": 0.4}
            payload = {"model": Z_IMAGE_ID, "prompt": "A fox.", "seed": 42, "steps": 8, "guidance": 1,
                       "width": 512, "height": 512, "loras": [local, {"path": str(disabled), "enabled": False, "strength": 1}]}
            event = threading.Event()
            with patch("intel_media.subprocess.Popen", side_effect=spawn), patch("intel_media.threading.Timer"):
                worker.generate_image(payload, root / "first.png", event, Mock())
                cache = root / ".cache"
                disposable = cache / "old-thumbnail.blob"
                disposable.write_bytes(b"disposable")
                unlink = Path.unlink

                def windows_unlink(path, *args, **kwargs):
                    if path == worker.server_log:
                        raise PermissionError("The running server has the log open.")
                    return unlink(path, *args, **kwargs)

                with (
                    patch.object(storage_manager.shutil, "disk_usage", return_value=SimpleNamespace(
                        total=100 * storage_manager.GIB, free=storage_manager.GIB,
                    )),
                    patch.object(Path, "unlink", windows_unlink),
                ):
                    storage_manager.cleanup_cache(root, cache)
                self.assertFalse(disposable.exists())
                local["strength"] = 0.8
                worker.generate_image(payload, root / "warm.png", event, Mock())
                worker.generate_image(payload, root / "repeat.png", event, Mock())
                self.assertEqual(len(spawned), 2)
                self.assertEqual(submitted, [
                    [{"path": "adapter-1.safetensors", "multiplier": strength}]
                    for strength in (0.4, 0.8, 0.8)
                ])
                counts = "(23 / 24)"
                with self.assertRaisesRegex(RuntimeError, "did not apply completely"):
                    worker.generate_image(payload, root / "partial.png", event, Mock())
                self.assertFalse((root / "partial.png").exists())
                self.assertFalse(list(cache.glob("sd-server-*")))

    def test_video_completion_is_persistent_and_removable(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            runtime = Mock()

            def render(request, stage, event, progress):
                self.assertEqual(request["frames"], 161)
                progress("Loading Wan…")
                progress("Loading Wan…")
                progress("Writing WebM…")
                source = stage / "video.webm"
                source.write_bytes(b"rendered")
                return source, 25.41

            runtime.generate_video.side_effect = render
            jobs = VideoJobs(runtime, root / "cache", root / "data", root / "outputs")
            thread_id = "video-12345678-1234-1234-1234-123456789abc"
            job = jobs.start({"prompt": "A fox turns.", "seed": 42, "frames": 161,
                              "threadId": thread_id, "reference": Image.new("RGB", (8, 8))}, lambda: None)
            # Join the thread captured at admission, if it has not already finished.
            with jobs.lock:
                worker = jobs.worker
            if worker:
                worker.join(timeout=5)
            self.assertEqual(jobs.snapshot()["status"], "complete")
            self.assertEqual(job["logs"], ["Preparing video…"])
            self.assertEqual(job["threadId"], thread_id)
            self.assertEqual(int(job["startedAt"] * 1000), int(job["id"].split("-")[0]))
            self.assertEqual(jobs.snapshot()["logs"], [
                "Preparing video…",
                "Loading Wan…",
                "Writing WebM…",
                "Rendered 544×704 · 10.06s (16 fps) · 6 steps · WEBM · Wan 2.2 Turbo in 25.4s (Seed 42).",
                "Video saved.",
            ])
            restored = VideoJobs(runtime, root / "cache", root / "data", root / "outputs")
            record, = restored.history()
            self.assertEqual(record["id"], job["id"])
            self.assertEqual(record["threadId"], thread_id)
            self.assertEqual((record["frames"], record["duration"]), (161, 161 / 16))
            self.assertEqual(record["device"], "INTEL_GPU")
            poster = BytesIO()
            Image.new("RGB", (16, 12), "red").save(poster, format="JPEG")
            jpeg = poster.getvalue()
            with self.assertRaisesRegex(ValueError, "Invalid video preview image"):
                jobs.cache_poster(record["id"], b"not an image")
            jobs.cache_poster(record["id"], jpeg)
            self.assertEqual(jobs.snapshot()["output"], {**record, "posterFromClip": True})
            self.assertEqual(restored.history(), [{**record, "posterFromClip": True}])
            self.assertEqual((root / "data" / record["posterUrl"].lstrip("/")).read_bytes(), jpeg)
            restored.remove(record["id"])
            self.assertEqual(restored.history(), [])
            with self.assertRaisesRegex(ValueError, "video file is unavailable"):
                jobs.cache_poster(record["id"], jpeg)

    def test_video_request_replay_returns_the_original_clip_across_restarts(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            paths = (root / "cache", root / "data", root / "outputs")
            started = threading.Event()
            release = threading.Event()
            runtime = Mock()

            def render(_request, stage, _event, _progress):
                started.set()
                if not release.wait(5):
                    raise TimeoutError("The replay test did not release the render.")
                source = stage / "video.webm"
                source.write_bytes(b"rendered once")
                return source, 1

            runtime.generate_video.side_effect = render
            jobs = VideoJobs(runtime, *paths)
            request = {
                "requestId": "1760000000000-1234abcd",
                "admitBefore": int(time.time() * 1000) + 30_000,
                "threadId": "video-12345678-1234-1234-1234-123456789abc",
                "prompt": "A fox turns.", "seed": 42, "reference": Image.new("RGB", (8, 8)),
            }
            admitted = jobs.start(request, Mock())
            self.assertEqual(admitted["id"], request["requestId"])
            worker = jobs.worker
            try:
                self.assertTrue(started.wait(5))
                self.assertEqual(jobs.start({**request, "admitBefore": 1}, Mock())["id"], admitted["id"])
                with self.assertRaisesRegex(ValueError, "belongs to another thread"):
                    jobs.replay(admitted["id"], "video-previous")
            finally:
                release.set()
                worker.join(timeout=5)
            restored = VideoJobs(runtime, *paths)
            replayed = restored.start({**request, "admitBefore": 1}, Mock())
            self.assertEqual(replayed["status"], "complete")
            self.assertEqual(replayed["output"]["id"], admitted["id"])
            self.assertEqual(len(restored.history()), 1)
            output = root / "outputs" / replayed["output"]["name"]
            moved = output.with_suffix(".moved")
            output.rename(moved)
            self.assertEqual(VideoJobs(runtime, *paths).history(), [{**replayed["output"], "unavailable": True}])
            missing = restored.start(request, Mock())
            self.assertEqual(missing["status"], "failed")
            self.assertEqual(jobs.replay(admitted["id"], request["threadId"]), {
                **jobs.snapshot(), "status": "failed", "output": None, "error": "The saved video file is unavailable.",
            })
            self.assertIsNone(missing["output"])
            self.assertIn("unavailable", missing["error"])
            moved.rename(output)
            self.assertEqual(restored.history(), [replayed["output"]])
            self.assertEqual(output.read_bytes(), b"rendered once")
            with self.assertRaisesRegex(ValueError, "timed out"):
                restored.start({**request, "requestId": "1760000000001-1234abcd", "admitBefore": 1}, Mock())
            runtime.generate_video.assert_called_once()

    def test_video_cleanup_failure_keeps_the_actual_error_and_runtime_log(self):
        cleanup = "[E] backend cleanup failed: resource deadlock would occur --- ggml_extend_backend.cpp:925"
        message = "[E] generate failed: could not allocate a Vulkan buffer"
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            runtime = Mock()

            def render(request, stage, event, progress):
                details = f"{message}\n{cleanup}\n"
                (stage / "runtime.log").write_text(details, encoding="utf-8")
                raise IntelRuntimeExit(1, details)

            runtime.generate_video.side_effect = render
            jobs = VideoJobs(runtime, root / "cache", root / "data", root / "outputs")
            jobs.start({"prompt": "Pines in the wind.", "seed": 42, "width": 720, "height": 480}, lambda: None)
            with jobs.lock:
                worker = jobs.worker
            if worker:
                worker.join(timeout=5)
            self.assertEqual(jobs.snapshot()["status"], "failed")
            self.assertIn(message, jobs.snapshot()["error"])
            self.assertIn(cleanup, jobs.diagnostics.read_text(encoding="utf-8"))
            self.assertEqual(jobs.history(), [])

    def test_video_diagnostics_preserve_both_encoder_attempts(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            stage = root / "video-stage"
            stage.mkdir()
            jobs = VideoJobs(Mock(), root / "cache", root / "data", root / "outputs")
            request = {"model": LTX_VIDEO_ID, "width": 512, "height": 320, "frames": 25, "steps": 4}
            (stage / "text-encoder-vulkan.log").write_text("VK_ERROR_OUT_OF_DEVICE_MEMORY\n", encoding="utf-8")
            (stage / "runtime.log").write_text("CPU allocator failed\n", encoding="utf-8")
            jobs._save_diagnostics(stage, request, RuntimeError("The CPU retry failed."), cancelled=False)
            saved = jobs.diagnostics.read_text(encoding="utf-8")
            self.assertIn("The CPU retry failed.", saved)
            self.assertIn("Vulkan text encoder\nVK_ERROR_OUT_OF_DEVICE_MEMORY", saved)
            self.assertIn("CPU text encoder retry\nCPU allocator failed", saved)

    def test_ltx_explains_the_vulkan_audio_decode_limit_and_keeps_the_runtime_log(self):
        assertion = "GGML_ASSERT(wg0 <= props.limits.maxComputeWorkGroupCount[0]) failed"
        details = (
            "[V] computing vae decode graph completed\n"
            "[V] ltx_audio_vae build cached graph cut plan done (taking 7 ms)\n"
            f"{assertion}\n"
        )
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            runtime = IntelMedia(root)
            runtime.arguments = Mock(return_value=[])
            runtime.runtime_dir = Mock(return_value=root)
            jobs = VideoJobs(runtime, root / "cache", root / "data", root / "outputs")

            def fail_audio(command, event, runtime_log, **kwargs):
                runtime_log.write_text(details, encoding="utf-8")
                raise IntelRuntimeExit(3221226505, details)

            with patch("intel_media.run_process", side_effect=fail_audio) as render, \
                 patch("intel_media.intel_vulkan_device", return_value=("vulkan0", "Intel Arc A770")):
                jobs.start({"model": LTX_VIDEO_ID, "prompt": "Pines in the wind.", "seed": 42,
                            "width": 512, "height": 320, "frames": 193, "enableAudio": True}, lambda: None)
                with jobs.lock:
                    worker = jobs.worker
                if worker:
                    worker.join(timeout=5)

            render.assert_called_once()
            job = jobs.snapshot()
            self.assertEqual(job["status"], "failed")
            self.assertIn("Try a shorter clip or turn off audio", job["error"])
            self.assertIn(assertion, jobs.diagnostics.read_text(encoding="utf-8"))
            self.assertEqual(jobs.history(), [])

    def test_ltx_uses_split_cpu_audio_only_for_long_b390_clips_with_audio(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            runtime = IntelMedia(root)
            bundled = root / "ltx-runtime"
            bundled.mkdir()
            records = dict.fromkeys(("sd-cli.exe", "sd-server.exe", "ggml-vulkan.dll", "webm.dll", "stable-diffusion.dll"), 1)
            for name in records:
                (bundled / name).write_bytes(b"x")
            (bundled / "files.json").write_text(json.dumps(records), encoding="utf-8")
            stage = root / "stage"
            stage.mkdir()
            for complete_bundle, gpu, frames, audio, split, shared_cpu in (
                (True, "B390", 121, True, False, False),
                (True, "B390", 145, True, True, False),
                (True, "B390", 193, False, False, False),
                (True, "A770", 193, True, False, False),
                (False, "B390", 193, True, False, True),
            ):
                if not complete_bundle:
                    (bundled / "stable-diffusion.dll").unlink()
                with self.subTest(bundle=complete_bundle, gpu=gpu, frames=frames, audio=audio), \
                     patch("intel_media.BUNDLED_LTX_RUNTIME", bundled), \
                     patch.object(runtime, "ensure_runtime"), \
                     patch("intel_media.intel_vulkan_device", return_value=("vulkan0", f"Intel Arc {gpu}")), \
                     patch("intel_media._ffmpeg_executable", return_value=None), \
                     patch.dict(os.environ, {"FERN_LTX_AUDIO_VAE_CPU": "unrelated"}):
                    output = stage / "video.webm"
                    output.write_bytes(b"\x1a\x45\xdf\xa3")
                    log = Mock()
                    with patch("intel_media.run_process", return_value="") as render:
                        runtime.generate_video({
                            "model": LTX_VIDEO_ID, "prompt": "An owl hoots.", "seed": 42,
                            "frames": frames, "enableAudio": audio,
                        }, stage, threading.Event(), log)

                    command = render.call_args.args[0]
                    options = render.call_args.kwargs
                    expected_runtime = bundled if complete_bundle else runtime.runtime
                    self.assertEqual(Path(command[0]), expected_runtime / "sd-cli.exe")
                    self.assertEqual(options["cwd"], expected_runtime)
                    self.assertIsNotNone(options["update"])
                    self.assertEqual(options["env"].get("FERN_LTX_AUDIO_VAE_CPU"), "1" if split else None)
                    self.assertEqual("--audio-vae" in command, audio)
                    backend = command[command.index("--backend") + 1]
                    vae = "cpu" if shared_cpu else "vulkan0"
                    self.assertEqual(backend, f"te=cpu,vae={vae},diffusion=vulkan0")

    def test_video_only_recovers_a_clip_the_runtime_finished_writing(self):
        cleanup = "[E] backend cleanup failed: resource deadlock would occur --- ggml_extend_backend.cpp:925"
        with tempfile.TemporaryDirectory() as directory:
            stage = Path(directory)
            runtime = IntelMedia(stage)
            runtime.arguments = Mock(return_value=[])
            output = stage / "video.webm"
            output.write_bytes(b"\x1a\x45\xdf\xa3")
            saved = f"[I] save result video to '{output}' --- main.cpp:505"
            residency = "total params memory size = 100MB (VRAM 100MB, RAM 0.00MB)"
            for model in VIDEO_IDS:
                for finish, recovery in ((saved, True), ("[I] decoded frames", False), (f"{saved}\n[E] encode error", False)):
                    with self.subTest(model=model, finish=finish):
                        request = {"model": model, "prompt": "Pines in the wind.", "seed": 42, "frames": 33, "width": 720, "height": 480}
                        error = IntelRuntimeExit(1, f"{residency}\n{finish}\n{cleanup}\n")
                        with patch("intel_media.run_process", side_effect=error), patch("intel_media._ffmpeg_executable", return_value=None):
                            if recovery:
                                clip, _elapsed = runtime.generate_video(request, stage, threading.Event(), Mock())
                                self.assertEqual(clip, output)
                            else:
                                with self.assertRaises(IntelRuntimeExit):
                                    runtime.generate_video(request, stage, threading.Event(), Mock())

    def test_video_cleanup_deadline_starts_only_after_a_saved_webm(self):
        for valid_webm in (True, False):
            with self.subTest(valid_webm=valid_webm), tempfile.TemporaryDirectory() as directory:
                stage = Path(directory)
                runtime = IntelMedia(stage)
                runtime.arguments = Mock(return_value=[])
                output = stage / "video.webm"
                event = Mock()
                event.is_set.return_value = False
                clock = 0
                stopped_at = []
                process = Mock(returncode=None)
                process.poll.side_effect = lambda: process.returncode

                def terminate():
                    stopped_at.append(clock)
                    process.returncode = 1

                process.terminate.side_effect = terminate

                def start(command, *, stdout, **_):
                    self.assertEqual(command[command.index("--steps") + 1], "4")
                    self.assertEqual(command[command.index("-W") + 1], "720")
                    self.assertEqual(command[command.index("-H") + 1], "480")
                    stdout.write(b"total params memory size = 100MB (VRAM 100MB, RAM 0.00MB)\n")
                    stdout.flush()

                    def wait(_seconds):
                        nonlocal clock
                        clock += 10
                        if clock == 60:
                            output.write_bytes(b"\x1a\x45\xdf\xa3webm" if valid_webm else b"invalid")
                            stdout.write(f"[I] save result video to '{output}' --- main.cpp:553\n".encode())
                            stdout.flush()
                        elif clock == 100:
                            process.returncode = 1
                        return False

                    event.wait.side_effect = wait
                    return process

                request = {"model": VIDEO_ID, "prompt": "Pines in the wind.", "seed": 42,
                           "width": 720, "height": 480, "frames": 33, "steps": 4}
                status = Mock()
                with (
                    patch("intel_media.subprocess.Popen", side_effect=start),
                    patch("intel_media.time.monotonic", side_effect=lambda: clock),
                    patch("intel_media._ffmpeg_executable", return_value=None),
                ):
                    if valid_webm:
                        clip, _elapsed = runtime.generate_video(request, stage, event, status)
                        self.assertEqual(clip, output)
                        self.assertIn("WebM written. Finishing GPU cleanup…", [call.args[0] for call in status.call_args_list])
                        self.assertEqual(stopped_at, [80])
                    else:
                        with self.assertRaises(IntelRuntimeExit):
                            runtime.generate_video(request, stage, event, status)
                        self.assertEqual(stopped_at, [])

    def test_video_publication_recovers_after_any_interrupted_move(self):
        replace = Path.replace
        cases = (("outputs", False), ("references", False), ("videos", False), ("references", True), ("videos", True))
        for destination, rendered_poster in cases:
            with self.subTest(destination=destination, rendered_poster=rendered_poster), tempfile.TemporaryDirectory() as directory:
                root = Path(directory)
                runtime = Mock()

                def render(request, stage, event, progress):
                    source = stage / "render.webm"
                    source.write_bytes(b"rendered")
                    if rendered_poster:
                        Image.new("RGB", (12, 8), "red").save(stage / "frame.jpg")
                        (stage / "runtime.log").write_text(
                            "[I] Fern MP4 encoding completed, taking 2000ms\n"
                            "[I] Fern preview extraction completed, taking 150ms\n", encoding="utf-8",
                        )
                    return source, 25.41

                def interrupt(source, target):
                    if target.parent.name == destination:
                        raise OSError("Publication interrupted")
                    return replace(source, target)

                runtime.generate_video.side_effect = render
                paths = (root / "cache", root / "data", root / "outputs")
                jobs = VideoJobs(runtime, *paths)
                request = {"prompt": "A fox turns.", "seed": 42, "frames": 65, "reference": Image.new("RGB", (8, 8))}
                with patch.object(Path, "replace", interrupt):
                    job = jobs.start(request, lambda: None)
                    with jobs.lock:
                        worker = jobs.worker
                    if worker:
                        worker.join(timeout=5)
                self.assertEqual(jobs.snapshot()["status"], "failed")
                self.assertEqual(jobs.snapshot()["logs"][-1], "Video generation failed.")
                self.assertEqual(jobs.history(), [])

                restored = VideoJobs(runtime, *paths)
                record, = restored.history()
                self.assertEqual(record["id"], job["id"])
                self.assertEqual(record["prompt"], request["prompt"])
                self.assertEqual((record["frames"], record["duration"]), (65, 65 / 16))
                self.assertEqual((root / "outputs" / record["name"]).read_bytes(), b"rendered")
                with Image.open(root / "data" / record["posterUrl"].lstrip("/")) as poster:
                    self.assertEqual(poster.size, (12, 8) if rendered_poster else (8, 8))
                self.assertEqual(record.get("posterFromClip") is True, rendered_poster)
                if rendered_poster:
                    self.assertEqual(record["runtimeTiming"], {"mp4EncodeMs": 2000, "posterExtractionMs": 150})
                self.assertFalse((root / "cache" / f"video-{job['id']}").exists())
                self.assertEqual(VideoJobs(runtime, *paths).history(), [record])

    def test_video_prepares_the_poster_and_request_before_using_the_encoder(self):
        paths = ("poster.jpg", "request.json")
        for blocked_file in paths:
            with self.subTest(blocked_file=blocked_file), tempfile.TemporaryDirectory() as directory:
                root = Path(directory)
                runtime = Mock()
                jobs = VideoJobs(runtime, root / "cache", root / "data", root / "outputs")
                request = {"prompt": "A fox turns.", "seed": 42, "reference": Image.new("RGB", (8, 8))}
                save = Image.Image.save
                write = Path.write_text

                def save_poster(image, destination, *args, **kwargs):
                    if Path(destination).name == blocked_file:
                        raise OSError(errno.ENOSPC, "Disk full")
                    return save(image, destination, *args, **kwargs)

                def write_record(path, *args, **kwargs):
                    if path.name == blocked_file:
                        raise OSError(errno.ENOSPC, "Disk full")
                    return write(path, *args, **kwargs)

                with patch.object(Image.Image, "save", save_poster), patch.object(Path, "write_text", write_record):
                    jobs.start(request, lambda: None)
                    with jobs.lock:
                        worker = jobs.worker
                    if worker:
                        worker.join(timeout=5)
                self.assertEqual(jobs.snapshot()["status"], "failed")
                self.assertIn("Free disk space", jobs.snapshot()["error"])
                runtime.generate_video.assert_not_called()
                self.assertEqual(jobs.history(), [])
                self.assertFalse(list(jobs.staging.glob("video-*")))

    def test_video_retries_a_completed_clip_after_a_full_disk_and_cache_cleanup(self):
        for format_name in ("webm", "mp4"):
            with self.subTest(format_name=format_name), tempfile.TemporaryDirectory() as directory:
                root = Path(directory)
                runtime = Mock()
                paths = (root / "cache", root / "data", root / "outputs")
                jobs = VideoJobs(runtime, *paths)
                request = {"prompt": "A fox turns.", "seed": 42, "frames": 65, "reference": Image.new("RGB", (8, 8)),
                           "threadId": "video-12345678-1234-1234-1234-123456789abc"}
                content = b"complete video data"
                write = Path.write_text

                def render(request, stage, event, progress):
                    source = stage / f"video.{format_name}"
                    source.write_bytes(content)
                    return source, 25.41

                def disk_full(path, *args, **kwargs):
                    if path.name == "video.json":
                        raise OSError(errno.ENOSPC, "Disk full")
                    return write(path, *args, **kwargs)

                runtime.generate_video.side_effect = render
                with patch.object(Path, "write_text", disk_full):
                    job = jobs.start(request, lambda: None)
                    with jobs.lock:
                        worker = jobs.worker
                    if worker:
                        worker.join(timeout=5)
                    failed = jobs.snapshot()
                    self.assertEqual(failed["status"], "failed")
                    self.assertIn("finished rendering", failed["error"])
                    self.assertEqual(jobs.history(), [])
                    storage_manager.cleanup_cache(root, paths[0], force=True)
                    retained = jobs.staging / f"video-{job['id']}" / f"ready-2541.{format_name}"
                    self.assertEqual(retained.read_bytes(), content)
                    restarted = VideoJobs(runtime, *paths)
                    self.assertEqual(restarted.snapshot()["id"], job["id"])
                    self.assertIn("Free disk space", restarted.snapshot()["error"])
                    self.assertEqual(restarted.history(), [])

                # A full status refresh can finish saving without another service restart.
                restarted.recover_completed()
                record, = restarted.history()
                self.assertEqual(record["id"], job["id"])
                self.assertEqual(record["threadId"], request["threadId"])
                self.assertEqual(record["prompt"], request["prompt"])
                self.assertEqual(record["format"], format_name)
                self.assertEqual(record["generationTime"], 25.41)
                self.assertEqual((paths[2] / record["name"]).read_bytes(), content)
                with Image.open(paths[1] / record["posterUrl"].lstrip("/")) as poster:
                    self.assertEqual(poster.size, (8, 8))
                self.assertEqual(restarted.snapshot()["status"], "complete")
                self.assertEqual(restarted.replay(job["id"], request["threadId"])["output"], record)
                runtime.generate_video.assert_called_once()
                self.assertEqual(VideoJobs(runtime, *paths).history(), [record])

    def test_video_cancellation_does_not_publish_staging_files(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            runtime = Mock()
            started = threading.Event()

            def render(request, stage, event, progress):
                self.assertEqual(request["frames"], 33)
                source = stage / "video.webm"
                source.write_bytes(b"partial")
                (stage / "runtime.log").write_text("[V] computing vae decode graph\n", encoding="utf-8")
                for step in range(125):
                    progress(f"Frame {step}")
                started.set()
                event.wait(timeout=5)
                progress("This update arrived after Stop")
                return source, 0.05

            runtime.generate_video.side_effect = render
            paths = (root / "cache", root / "data", root / "outputs")
            jobs = VideoJobs(runtime, *paths)
            request = {"requestId": "1760000000000-1234abcd", "prompt": "A fox turns.", "seed": 42,
                       "reference": Image.new("RGB", (8, 8))}
            jobs.start(request, lambda: None)
            self.assertTrue(started.wait(timeout=3))
            self.assertEqual(jobs.stop()["status"], "stopping")
            jobs.close()
            self.assertEqual(jobs.snapshot()["status"], "cancelled")
            self.assertEqual(jobs.snapshot()["logs"], [*(f"Frame {step}" for step in range(7, 125)), "Stopping…", "Generation stopped."])
            self.assertEqual(jobs.history(), [])
            self.assertFalse(list((root / "outputs").glob("*.webm")))
            stopped_log = jobs.diagnostics.with_name("last-stopped.log")
            self.assertIn("computing vae decode graph", stopped_log.read_text(encoding="utf-8"))
            self.assertFalse(jobs.diagnostics.exists())
            self.assertFalse((jobs.staging / f"video-{request['requestId']}").exists())
            restarted = VideoJobs(runtime, *paths)
            with self.assertRaisesRegex(ValueError, "already used"):
                restarted.start(request, lambda: None)
            runtime.generate_video.assert_called_once()

    def test_wan_uses_fast_taehv_decode_and_ltx_keeps_its_audio_option(self):
        with tempfile.TemporaryDirectory() as directory:
            runtime = IntelMedia(Path(directory))
            event = threading.Event()
            folder = runtime.folder(VIDEO_ID)
            with (
                patch.object(runtime, "ensure_runtime") as ensure,
                patch("intel_media.intel_vulkan_device", return_value=("vulkan0", "Intel Arc")) as device,
                patch("intel_media.download_file") as download,
            ):
                args = runtime.arguments(VIDEO_ID, event, Mock())
                self.assertEqual(args[args.index("--tae") + 1], str(folder / "taew2_2.safetensors"))
                self.assertEqual(args[args.index("--vae-tile-size") + 1], "128")
                self.assertEqual(args[args.index("--max-vram") + 1], "vulkan0=8")
                self.assertNotIn("--vae", args)
                self.assertEqual(ensure.call_args.args[-1], VIDEO_ID)
                device.assert_called_once_with(runtime.runtime_for(VIDEO_ID) / "sd-cli.exe")

                ltx_args = runtime.arguments("ltx23-distilled", event, Mock())
                self.assertIn("--audio-vae", ltx_args)
                self.assertNotIn("--audio-vae", runtime.arguments("ltx23-distilled", event, Mock(), enable_audio=False))
                download.assert_not_called()

    def test_model_manager_upgrades_existing_wan_to_taehv_without_redownloading_weights(self):
        import hashlib
        from model_manager import ModelManager

        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            models = root / "models"
            spec = {
                "folder": "wan-turbo-intel-vulkan",
                "repo": "example/wan",
                "revision": "rev-taehv",
                "files": [
                    {"path": "diffusion.gguf", "size": 5, "sha256": hashlib.sha256(b"diff1").hexdigest(), "url": "https://example.invalid/diff"},
                    {"path": "taew2_2.safetensors", "size": 4, "sha256": hashlib.sha256(b"tae2").hexdigest(), "url": "https://example.invalid/tae"},
                ],
            }
            existing = models / spec["folder"]
            existing.mkdir(parents=True)
            (existing / "diffusion.gguf").write_bytes(b"diff1")
            (existing / "wan2.2_vae.safetensors").write_bytes(b"old-slow-vae")
            (existing / ".fern-model.json").write_text(json.dumps({"model": VIDEO_ID, "revision": "rev-taehv"}))

            requested_urls = []

            class FakeResponse:
                status = 200
                def __init__(self, data): self._data = data; self._sent = False
                def read(self, _n=-1):
                    if self._sent: return b""
                    self._sent = True
                    return self._data
                def __enter__(self): return self
                def __exit__(self, *args): return False

            def fake_urlopen(req, timeout=20):
                requested_urls.append(req.full_url)
                self.assertEqual(req.full_url, "https://example.invalid/tae")
                return FakeResponse(b"tae2")

            manager = ModelManager(models)
            manager.jobs[VIDEO_ID] = {"state": "downloading", "downloaded": 0, "error": None}
            with (
                patch("model_manager.model_spec", return_value=spec),
                patch("model_manager.urllib.request.urlopen", side_effect=fake_urlopen),
            ):
                manager._download(VIDEO_ID, threading.Event())

            self.assertEqual(requested_urls, ["https://example.invalid/tae"])
            self.assertEqual((existing / "diffusion.gguf").read_bytes(), b"diff1")
            self.assertEqual((existing / "taew2_2.safetensors").read_bytes(), b"tae2")
            self.assertFalse((existing / "wan2.2_vae.safetensors").exists())

    def test_flux3_uses_validated_numerical_scales_on_arc_b390_only(self):
        with tempfile.TemporaryDirectory() as directory:
            runtime = IntelMedia(Path(directory))
            with patch.object(runtime, "ensure_runtime"), patch("intel_media.intel_vulkan_device") as device:
                device.return_value = ("vulkan0", "Intel(R) Arc(TM) B390 GPU")
                args = runtime.arguments("flux3-klein", threading.Event(), Mock())
                self.assertEqual(args[args.index("--linear-scale") + 1], "0.0078125")
                self.assertEqual(args[args.index("--attn-scale") + 1], "0.0078125")
                self.assertNotIn("--linear-scale", runtime.arguments(Z_IMAGE_ID, threading.Event(), Mock()))
                device.return_value = ("vulkan0", "Intel(R) Arc(TM) 140V GPU")
                self.assertNotIn("--linear-scale", runtime.arguments("flux3-klein", threading.Event(), Mock()))

    def test_ltx_encoder_uses_vulkan_only_with_validated_hardware_and_render_size(self):
        event = threading.Event()
        gib = 1024**3
        adapter_b390 = "Intel(R) Arc(TM) B390 GPU"
        request = {"model": LTX_VIDEO_ID, "prompt": "Pines in the wind.", "seed": 42,
                   "frames": 49, "width": 768, "height": 512}

        def render(command, event, log_path, **_):
            (log_path.parent / "video.webm").write_bytes(b"\x1a\x45\xdf\xa3")
            return ""

        for memory, gpu, settings, expected in (
            (32 * gib, adapter_b390, {}, "vulkan0"),
            (32 * gib - 1, adapter_b390, {}, "cpu"),
            (0, adapter_b390, {}, "cpu"),
            (48 * gib, "Intel(R) Arc(TM) 140V GPU", {}, "cpu"),
            (48 * gib, adapter_b390, {"frames": 73}, "cpu"),
            (48 * gib, adapter_b390, {"width": 1024}, "cpu"),
        ):
            with self.subTest(memory=memory, gpu=gpu, settings=settings), tempfile.TemporaryDirectory() as directory:
                stage = Path(directory)
                runtime = IntelMedia(stage)
                with (
                    patch.object(runtime, "ensure_runtime"),
                    patch("intel_media.available_system_ram_bytes", return_value=memory),
                    patch("intel_media.intel_vulkan_device", return_value=("vulkan0", gpu)),
                    patch("intel_media.run_process", side_effect=render) as run,
                    patch("intel_media._ffmpeg_executable", return_value=None),
                ):
                    runtime.generate_video({**request, **settings}, stage, event, Mock())
                command = run.call_args.args[0]
                self.assertEqual(command[command.index("--backend") + 1], f"te={expected},vae=vulkan0,diffusion=vulkan0")
                self.assertIn("--offload-to-cpu", command)

    def test_ltx_retries_vulkan_encoder_failure_only_before_sampling(self):
        oom = "[E] Vulkan: VK_ERROR_OUT_OF_DEVICE_MEMORY"
        request = {"model": LTX_VIDEO_ID, "prompt": "Pines in the wind.", "seed": 42,
                   "frames": 25, "width": 512, "height": 320, "steps": 6}
        for output, cancel, retry in (
            (oom, False, True),
            ("[E] Vulkan: ErrorDeviceLost", False, True),
            (oom, True, False),
            ("[I] sampling started: method=euler, steps=6\n" + oom, False, False),
            ("[V] computing LTXAV condition graph completed, taking 9000 ms\n" + oom, False, False),
            ("[E] Invalid model file", False, False),
        ):
            with self.subTest(output=output, cancel=cancel), tempfile.TemporaryDirectory() as directory:
                stage = Path(directory)
                runtime = IntelMedia(stage)
                event = threading.Event()
                commands = []
                clip = stage / "video.webm"

                def run(command, _event, log_path, *, update, **_):
                    commands.append(command.copy())
                    if len(commands) == 1:
                        log_path.write_text(output, encoding="utf-8")
                        update(log_path)
                        if cancel:
                            event.set()
                        raise IntelRuntimeExit(1, output)
                    text = "[I] sampling started: method=euler, steps=6\n  |==> | 1/6 - 17s/it\n"
                    log_path.write_text(text, encoding="utf-8")
                    update(log_path)
                    clip.write_bytes(b"\x1a\x45\xdf\xa3")
                    return text

                log = Mock()
                with (
                    patch.object(runtime, "ensure_runtime"),
                    patch("intel_media.available_system_ram_bytes", return_value=48 * 1024**3),
                    patch("intel_media.intel_vulkan_device", return_value=("vulkan0", "Intel(R) Arc(TM) B390 GPU")),
                    patch("intel_media.run_process", side_effect=run),
                    patch("intel_media._ffmpeg_executable", return_value=None),
                ):
                    if retry:
                        self.assertEqual(runtime.generate_video(request, stage, event, log)[0], clip)
                    else:
                        with self.assertRaises(InterruptedError if cancel else IntelRuntimeExit):
                            runtime.generate_video(request, stage, event, log)
                self.assertEqual(len(commands), 2 if retry else 1)
                first = commands[0]
                backend = first.index("--backend") + 1
                self.assertEqual(first[backend], "te=vulkan0,vae=vulkan0,diffusion=vulkan0")
                if retry:
                    expected = first.copy()
                    expected[backend] = "te=cpu,vae=vulkan0,diffusion=vulkan0"
                    self.assertEqual(commands[1], expected)
                    self.assertEqual((stage / "text-encoder-vulkan.log").read_text(encoding="utf-8"), output)
                    log.assert_any_call("Intel GPU prompt encoding failed. Retrying with the CPU encoder…")
                    log.assert_any_call("Generating frames on Intel GPU… Step 1 of 6 complete")

    def test_wan_uses_the_previous_runtime_in_a_separate_install(self):
        with tempfile.TemporaryDirectory() as directory:
            runtime = IntelMedia(Path(directory))
            event = threading.Event()

            def download(url, archive, file, progress):
                with zipfile.ZipFile(archive, "w") as package:
                    for name in ("sd-cli.exe", "sd-server.exe", "ggml-vulkan.dll", "webm.dll"):
                        package.writestr(name, archive.name)

            with patch("intel_media.download_file", side_effect=download) as fetch:
                runtime.ensure_runtime(event, Mock(), VIDEO_ID)
                runtime.ensure_runtime(event, Mock(), VIDEO_ID)
                runtime.ensure_runtime(event, Mock(), "ltx23-distilled")
                self.assertEqual([call.args[1].name for call in fetch.call_args_list], [
                    "sd-master-532d2c1-bin-win-vulkan-x64.zip",
                    "sd-master-0915ceb-bin-win-vulkan-x64.zip",
                ])
            self.assertNotEqual(runtime.runtime_for(VIDEO_ID), runtime.runtime_for("ltx23-distilled"))
            self.assertEqual(runtime.runtime_for("flux3-klein"), runtime.runtime_for("ltx23-distilled"))

    def test_video_advertises_and_validates_its_duration_choices(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            runtime = IntelMedia(root)
            spec = runtime.status(VIDEO_ID, "AUTO")["videoFormat"]
            self.assertEqual(spec, {
                "width": 544, "height": 704, "fps": 16, "defaultFrames": 33,
                "frameOptions": [17, 33, 49, 65, 81, 97, 113, 129, 145, 161],
                "defaultSteps": 6,
                "requiresReferenceImage": False,
                "supportsAudio": False,
                "dimensionStep": 32,
                "qualityPresets": [
                    {"id": "fast", "label": "Fast · 4 steps", "steps": 4},
                    {"id": "balanced", "label": "Balanced · 6 steps", "steps": 6},
                    {"id": "high", "label": "High · 8 steps", "steps": 8},
                ],
            })
            self.assertEqual(align_video_dimension(720, spec["dimensionStep"]), 736)
            self.assertEqual(align_video_dimension(480, spec["dimensionStep"]), 480)
            jobs = VideoJobs(runtime, root / "cache", root / "data", root / "outputs")
            for frames in (True, None, "65", 64, 165):
                with self.subTest(frames=frames), self.assertRaisesRegex(ValueError, "video duration"):
                    jobs.start({"frames": frames}, Mock())
            self.assertFalse(jobs.running())

    def test_video_runtime_receives_long_frame_count_without_a_fixed_deadline(self):
        with tempfile.TemporaryDirectory() as directory:
            stage = Path(directory)
            runtime = IntelMedia(stage)
            runtime.arguments = Mock(return_value=[])

            def render(command, event, log, *, cwd, env, timeout, update, cleanup_grace):
                self.assertEqual(Path(command[0]), runtime.runtime_for(VIDEO_ID) / "sd-cli.exe")
                self.assertEqual(cwd, runtime.runtime_for(VIDEO_ID))
                self.assertEqual(command[command.index("--video-frames") + 1], "161")
                self.assertEqual(command[command.index("--fps") + 1], "16")
                self.assertEqual(command[command.index("--steps") + 1], "6")
                self.assertIsNone(timeout)
                self.assertEqual(cleanup_grace, 20)
                content = "total params memory size = 6393.71MB (VRAM 6393.71MB, RAM 0.00MB)\n"
                content += "  |==> | 1/6 - unrelated\n"
                log.write_text(content, encoding="utf-8")
                update(log)
                self.assertNotIn("Generating frames on Intel GPU…", [call.args[0] for call in status.call_args_list])
                for entry in ("[V] sample 34x44x41\n  |==> | 1/6 - 17s/it\n",
                              "  |==> | 3/6 - 17s/it\n",
                              "[V] decode_video_outputs latent 34x44x41x48\n",
                              "[V] VAE decode tile size: 256x256 pixels\n[V] processing 12 ",
                              "tiles --- tiling.cpp:179\r  |====> | 1/12 - 6.14s/it\r",
                              "\r  |====> | 3/12 - 4.91s/it\r",
                              "generate_video completed\n"):
                    content += entry
                    log.write_text(content, encoding="utf-8")
                    update(log)
                (stage / "video.webm").write_bytes(b"\x1a\x45\xdf\xa3")
                return content + "decoded 544x704x161x3"

            request = {"prompt": "A fox turns.", "seed": 42, "frames": 161,
                       "reference": Image.new("RGB", (8, 8))}
            status = Mock()
            with patch("intel_media.run_process", side_effect=render), patch("intel_media._ffmpeg_executable", return_value=None):
                output, _elapsed = runtime.generate_video(request, stage, threading.Event(), status)
            self.assertEqual(output, stage / "video.webm")
            self.assertEqual([call.args[0] for call in status.call_args_list], [
                "Loading Wan 2.2 Turbo on Intel GPU…", "Generating frames on Intel GPU…",
                "Generating frames on Intel GPU… Step 1 of 6 complete",
                "Generating frames on Intel GPU… Step 2 of 6 complete",
                "Generating frames on Intel GPU… Step 3 of 6 complete",
                "Decoding the clip…", "Decoding the clip… Tile 1 of 12",
                "Decoding the clip… 1 of 12 tiles complete",
                "Decoding the clip… 3 of 12 tiles complete", "Writing WebM…",
            ])

    def test_ltx_custom_step_count_reaches_the_sampler_progress_and_clip(self):
        model = "ltx23-distilled"
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            runtime = IntelMedia(root)
            runtime.arguments = Mock(return_value=[])
            jobs = VideoJobs(runtime, root / "cache", root / "data", root / "outputs")

            for invalid in (True, None, "6", 0, 5.5, 21):
                with self.subTest(invalid=invalid), self.assertRaisesRegex(ValueError, "video steps"):
                    jobs.start({"model": model, "steps": invalid}, Mock())

            for steps in (5, 6, 7):
                with self.subTest(steps=steps):
                    def render(command, event, log, *, update, **kwargs):
                        self.assertEqual(command[command.index("--steps") + 1], str(steps))
                        self.assertEqual(command[command.index("--scheduler") + 1], "ltx2")
                        content = (
                            "[I] loading tensors completed, taking 0.25s (read: 0.20s)\n"
                            "[I] loading tensors completed, taking 1.75s (read: 1.70s)\n"
                            "[V] computing LTXAV condition graph completed, taking 500 ms --- conditioner.hpp:2440\n"
                            f"[I] sampling started: method=euler, steps={steps}\n"
                            f"  |==> | 1/{steps} - 17s/it\r"
                        )
                        log.write_text(content, encoding="utf-8")
                        update(log)
                        content += "[I] sampling completed, taking 30.00s\n"
                        content += "[I] computing vae decode graph completed, taking 8.50s --- vae.hpp:372\n"
                        content += "[V] ltx_audio_vae build cached graph cut plan done (taking 7 ms)\n"
                        content += "[I] ltx audio vae decode completed, taking 17.125s --- ltx_audio_vae.hpp:1031\n"
                        log.write_text(content, encoding="utf-8")
                        update(log)
                        (log.parent / "video.webm").write_bytes(b"\x1a\x45\xdf\xa3")
                        return content

                    with (
                        patch("intel_media.run_process", side_effect=render),
                        patch("intel_media._ffmpeg_executable", return_value=None),
                    ):
                        job = jobs.start({"model": model, "prompt": "A fox turns.", "seed": 42, "steps": steps}, Mock())
                        with jobs.lock:
                            worker = jobs.worker
                        if worker:
                            worker.join(timeout=5)
                    snapshot = jobs.snapshot()
                    self.assertEqual(snapshot["status"], "complete", snapshot["error"])
                    self.assertIn(f"Generating frames on Intel GPU… Step {steps} of {steps} complete", snapshot["logs"])
                    self.assertIn("Decoding audio…", snapshot["logs"])
                    clip = next(clip for clip in jobs.history() if clip["id"] == job["id"])
                    self.assertEqual(clip["steps"], steps)
                    self.assertEqual(clip["runtimeTiming"], {
                        "weightLoadMs": 2000, "promptEncodingMs": 500, "samplingMs": 30000,
                        "videoDecodeMs": 8500, "audioDecodeMs": 17125,
                    })

    def test_video_recovery_ignores_uncommitted_and_invalid_staging(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            cache = root / "cache"
            for name, metadata in (
                ("video-1234567890123-abcdef00", "video.json"),
                ("video-1234567890123-abcdef01", "publish.json"),
            ):
                stage = cache / name
                stage.mkdir(parents=True)
                (stage / "video.webm").write_bytes(b"private")
                (stage / metadata).write_text("{}", encoding="utf-8")
            jobs = VideoJobs(Mock(), cache, root / "data", root / "outputs")
            self.assertEqual(jobs.history(), [])
            self.assertEqual(len(list(cache.glob("video-*/video.webm"))), 2)
            self.assertFalse((root / "outputs").exists())

    def test_video_recovery_preserves_legacy_publications_and_discards_unsealed_work(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            legacy_id = "1234567890123-abcdef01"
            legacy = root / "cache" / f"video-{legacy_id}"
            legacy.mkdir(parents=True)
            (legacy / "video.webm").write_bytes(b"legacy clip")
            Image.new("RGB", (8, 8)).save(legacy / "poster.jpg")
            record = {
                "id": legacy_id, "name": f"wan-{legacy_id}.webm", "url": f"/outputs/wan-{legacy_id}.webm",
                "posterUrl": f"/references/wan-{legacy_id}.jpg",
            }
            (legacy / "publish.json").write_text(json.dumps(record), encoding="utf-8")
            incomplete_id = "1234567890124-abcdef02"
            incomplete = root / "data" / "video-staging" / f"video-{incomplete_id}"
            work = incomplete / "render"
            work.mkdir(parents=True)
            (work / "video.webm").write_bytes(b"incomplete encode")
            (incomplete / "request.json").write_text(json.dumps({"id": incomplete_id}), encoding="utf-8")
            Image.new("RGB", (8, 8)).save(incomplete / "poster.jpg")

            jobs = VideoJobs(Mock(), root / "cache", root / "data", root / "outputs")
            self.assertEqual(jobs.history(), [record])
            self.assertEqual((root / "outputs" / record["name"]).read_bytes(), b"legacy clip")
            self.assertEqual(list(incomplete.iterdir()), [incomplete / "request.json"])
            with self.assertRaisesRegex(ValueError, "already used"):
                jobs.replay(incomplete_id, None)

    def test_flux3_klein_vulkan_catalog_arguments_and_reference_images(self):
        spec = INTEL_MEDIA_CATALOG["flux3-klein"]
        self.assertEqual(spec["runtimeBackend"], "Vulkan")
        self.assertEqual(spec["defaultSteps"], 16)
        self.assertEqual(spec["defaultGuidance"], 1)
        self.assertTrue(spec["supportsReferenceImage"])
        self.assertEqual(spec["maxReferenceImages"], 4)
        self.assertEqual(spec["preset"]["scheduler"], "discrete")
        self.assertEqual(spec["preset"]["flow_shift"], 6.93)
        self.assertEqual(set(spec["assets"].keys()), {"diffusion", "llm", "vae"})

        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            runtime = IntelMedia(root)
            status = runtime.status("flux3-klein", "AUTO")
            self.assertTrue(status["supportsReferenceImage"])
            self.assertTrue(status["adapters"][0]["supportsReferenceImage"])

            with (
                patch.object(runtime, "ensure_runtime"),
                patch("intel_media.intel_vulkan_device", return_value=("vulkan0", "Intel Arc")),
            ):
                args = runtime.arguments("flux3-klein", threading.Event(), Mock())
            self.assertIn("--diffusion-model", args)
            self.assertIn("--llm", args)
            self.assertIn("--vae", args)
            self.assertEqual(args[args.index("--flow-shift") + 1], "6.93")

            png_buf = BytesIO()
            Image.new("RGB", (64, 64), (10, 20, 30)).save(png_buf, format="PNG")
            encoded_out = base64.b64encode(png_buf.getvalue()).decode("ascii")
            captured: dict = {}

            def fake_request(route, payload=None, timeout=3):
                captured["route"] = route
                captured["payload"] = payload
                return {"images": [encoded_out]}

            runtime.server = Mock()
            runtime.server.poll.return_value = None
            runtime.server_model = "flux3-klein"
            runtime.server_lora_files = ()
            runtime.server_model_files = ()
            runtime.server_log = root / "server.log"
            runtime.server_log.write_text("", encoding="utf-8")
            ref1 = Image.new("RGB", (32, 32), (255, 0, 0))
            ref2 = Image.new("RGB", (32, 32), (0, 255, 0))
            out_path = root / "flux3.png"
            try:
                with patch.object(runtime, "request", side_effect=fake_request):
                    result_path, _elapsed = runtime.generate_image(
                        {
                            "model": "flux3-klein",
                            "prompt": "combine both subjects",
                            "width": 64,
                            "height": 64,
                            "steps": 16,
                            "guidance": 1,
                            "seed": 42,
                            "reference_images": [ref1, ref2],
                            "reference_image": ref1,
                        },
                        out_path,
                        threading.Event(),
                        Mock(),
                    )
                self.assertEqual(result_path, out_path)
                self.assertEqual(captured["route"], "/sdapi/v1/txt2img")
                self.assertEqual(len(captured["payload"]["extra_images"]), 2)
                self.assertEqual(captured["payload"]["scheduler"], "discrete")
            finally:
                if runtime.server_timer:
                    runtime.server_timer.cancel()

    def test_moss_and_kromoss_auto_attach_edit_lora_and_stack_user_loras(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            worker = IntelMedia(root)
            worker.arguments = Mock(return_value=[])
            spec = INTEL_MEDIA_CATALOG["kromoss-opd-dmd2"]
            model_dir = root / "models" / spec["folder"]
            bundled = model_dir / spec["preset"]["lora"]["path"]
            edit = model_dir / spec["editLora"]["path"]
            bundled.parent.mkdir(parents=True, exist_ok=True)
            bundled.write_bytes(b"dmd2-weights")
            # Existing installation without the optional edit add-on stays installed,
            # reports editAddonMissing, and blocks reference editing cleanly.
            for item in spec["files"]:
                if item.get("optional"):
                    continue
                target = model_dir / item["path"]
                target.parent.mkdir(parents=True, exist_ok=True)
                target.write_bytes(b"x" * 16)
            with patch("model_catalog.revision", return_value=spec["revision"]):
                # Size check requires exact bytes; verify missing_optional_files directly.
                from model_catalog import missing_optional_files
                self.assertEqual([item["path"] for item in missing_optional_files(root / "models", "kromoss-opd-dmd2")], [spec["editLora"]["path"]])
            self.assertFalse(worker.edit_addon_installed("kromoss-opd-dmd2"))
            ref = Image.new("RGB", (64, 64), (255, 0, 0))
            with self.assertRaisesRegex(RuntimeError, "image-edit add-on"):
                worker.generate_image(
                    {"model": "kromoss-opd-dmd2", "prompt": "make it green", "width": 64, "height": 64,
                     "steps": 8, "guidance": 1.0, "seed": 42, "reference_images": [ref], "reference_image": ref},
                    root / "blocked.png", threading.Event(), Mock(),
                )

            # Now install the edit add-on and a user LoRA.
            edit.write_bytes(b"edit-weights")
            self.assertTrue(worker.edit_addon_installed("kromoss-opd-dmd2"))
            user_lora = root / "style.safetensors"
            user_lora.write_bytes(b"user-style-weights")

            out_buf = BytesIO()
            Image.new("RGB", (64, 64), (0, 128, 0)).save(out_buf, format="PNG")
            response = {"images": [base64.b64encode(out_buf.getvalue()).decode("ascii")]}
            spawned = []
            submitted = []

            def spawn(arguments, *, stdout, **kwargs):
                lora_dir = Path(arguments[arguments.index("--lora-model-dir") + 1])
                staged_names = sorted(p.name for p in lora_dir.iterdir())
                spawned.append(staged_names)
                stdout.write(b"total params memory size = 100MB (VRAM 100MB, RAM 0.00MB)\n")
                stdout.flush()
                proc = Mock()
                proc.poll.return_value = None
                return proc

            def fake_request(endpoint, settings=None, timeout=3):
                if endpoint == "/sdcpp/v1/capabilities":
                    return {}
                if endpoint == "/sdapi/v1/loras":
                    return [{"path": name} for name in spawned[-1]]
                submitted.append({"lora": settings.get("lora"), "refs": len(settings.get("extra_images", []))})
                with worker.server_log.open("a", encoding="utf-8") as log:
                    for _ in settings.get("lora", []):
                        log.write("(756 / 756) LoRA tensors have been applied\n")
                return response

            worker.request = fake_request
            event = threading.Event()
            with patch("intel_media.subprocess.Popen", side_effect=spawn), patch("intel_media.threading.Timer"):
                # 1. txt2img: bundled DMD2 only (no edit LoRA attached).
                worker.generate_image(
                    {"model": "kromoss-opd-dmd2", "prompt": "a boat", "width": 64, "height": 64,
                     "steps": 8, "guidance": 1.0, "seed": 42},
                    root / "t2i.png", event, Mock(),
                )
                # 2. edit with reference: reuses same server (no restart!) and auto-attaches armV5.
                worker.generate_image(
                    {"model": "kromoss-opd-dmd2", "prompt": "make it green", "width": 64, "height": 64,
                     "steps": 8, "guidance": 1.0, "seed": 42, "reference_images": [ref], "reference_image": ref},
                    root / "edit.png", event, Mock(),
                )
                # 3. edit + user LoRA: stages all 3 into one dir and sends all 3 stacked.
                worker.generate_image(
                    {"model": "kromoss-opd-dmd2", "prompt": "make it green", "width": 64, "height": 64,
                     "steps": 8, "guidance": 1.0, "seed": 42, "reference_images": [ref], "reference_image": ref,
                     "loras": [{"path": str(user_lora), "enabled": True, "strength": 0.6}]},
                    root / "edit_user.png", event, Mock(),
                )
            self.assertEqual(len(spawned), 2)
            self.assertEqual(submitted[0], {"lora": [{"path": bundled.name, "multiplier": 1.0}], "refs": 0})
            self.assertEqual(submitted[1], {
                "lora": [{"path": bundled.name, "multiplier": 1.0}, {"path": edit.name, "multiplier": 1.0}],
                "refs": 1,
            })
            self.assertEqual(submitted[2], {
                "lora": [
                    {"path": bundled.name, "multiplier": 1.0},
                    {"path": edit.name, "multiplier": 1.0},
                    {"path": "adapter-1.safetensors", "multiplier": 0.6},
                ],
                "refs": 1,
            })
            self.assertEqual(spawned[1], sorted([bundled.name, edit.name, "adapter-1.safetensors"]))

