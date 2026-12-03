import base64
from io import BytesIO
import tempfile
import threading
import unittest
import urllib.error
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import Mock, patch

from PIL import Image

import sys

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "scripts"))
from intel_media import IntelMedia, IntelRuntimeExit, VIDEO_ID, VIDEO_IDS, Z_IMAGE_ID, verify_vulkan_residency
from model_catalog import INTEL_MEDIA_CATALOG
import storage_manager
from video_jobs import VideoJobs


class IntelMediaTests(unittest.TestCase):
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
            def render_with(count):
                def request(endpoint, settings, timeout):
                    self.assertEqual(endpoint, "/sdapi/v1/txt2img")
                    self.assertIsNone(timeout, "Production renders must not have a socket deadline")
                    self.assertEqual((settings["width"], settings["height"], settings["steps"]), (640, 768, 12))
                    self.assertEqual(settings["lora"], [adapter])
                    with worker.server_log.open("a", encoding="utf-8") as log:
                        log.write(f"({count} / 756) LoRA tensors have been applied\n")
                        log.write("[I] sampling started\r  |=======> | 1/12 - 3.48s/it\r  |=======> | 12/12 - 3.48s/it\n")
                    return response
                return request
            request = {"model": model, "prompt": "A fox.", "seed": 1,
                       "width": 640, "height": 768, "guidance": 1.0, "steps": 12}
            event = threading.Event()
            with patch("intel_media.threading.Timer"):
                worker.request = render_with(756)
                progress = Mock()
                worker.generate_image(request, root / "complete.png", event, progress)
                self.assertEqual([call.args[0] for call in progress.call_args_list if call.args[0].startswith("Step ")],
                                 ["Step 1/12", "Step 12/12"])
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
            restored.remove(record["id"])
            self.assertEqual(restored.history(), [])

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

    def test_video_publication_recovers_after_any_interrupted_move(self):
        replace = Path.replace
        for destination in ("outputs", "references", "videos"):
            with self.subTest(destination=destination), tempfile.TemporaryDirectory() as directory:
                root = Path(directory)
                runtime = Mock()

                def render(request, stage, event, progress):
                    source = stage / "render.webm"
                    source.write_bytes(b"rendered")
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
                    self.assertEqual(poster.size, (8, 8))
                self.assertFalse((root / "cache" / f"video-{job['id']}").exists())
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
                for step in range(125):
                    progress(f"Frame {step}")
                started.set()
                event.wait(timeout=5)
                progress("This update arrived after Stop")
                return source, 0.05

            runtime.generate_video.side_effect = render
            jobs = VideoJobs(runtime, root / "cache", root / "data", root / "outputs")
            jobs.start({"prompt": "A fox turns.", "seed": 42, "reference": Image.new("RGB", (8, 8))}, lambda: None)
            self.assertTrue(started.wait(timeout=3))
            self.assertEqual(jobs.stop()["status"], "stopping")
            jobs.close()
            self.assertEqual(jobs.snapshot()["status"], "cancelled")
            self.assertEqual(jobs.snapshot()["logs"], [*(f"Frame {step}" for step in range(7, 125)), "Stopping…", "Generation stopped."])
            self.assertEqual(jobs.history(), [])
            self.assertFalse(list((root / "outputs").glob("*.webm")))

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
                "dimensionStep": 16,
                "qualityPresets": [
                    {"id": "fast", "label": "Fast · 4 steps", "steps": 4},
                    {"id": "balanced", "label": "Balanced · 6 steps", "steps": 6},
                    {"id": "high", "label": "High · 8 steps", "steps": 8},
                ],
            })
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

            def render(command, event, log, *, cwd, timeout, update):
                self.assertEqual(command[command.index("--video-frames") + 1], "161")
                self.assertEqual(command[command.index("--fps") + 1], "16")
                self.assertEqual(command[command.index("--steps") + 1], "6")
                self.assertIsNone(timeout)
                content = "total params memory size = 6393.71MB (VRAM 6393.71MB, RAM 0.00MB)\n"
                for entry in ("  |==> | 1/6 - unrelated\n", "[V] sample 34x44x41\n  |==> | 1/6 - 17s/it\n",
                              "  |==> | 3/6 - 17s/it\n",
                              "[V] decode_video_outputs latent 34x44x41x48\n", "generate_video completed\n"):
                    content += entry
                    log.write_text(content, encoding="utf-8")
                    update(log)
                (stage / "video.webm").write_bytes(b"\x1a\x45\xdf\xa3")
                return content + "decoded 544x704x161x3"

            request = {"prompt": "A fox turns.", "seed": 42, "frames": 161,
                       "reference": Image.new("RGB", (8, 8))}
            log = Mock()
            with patch("intel_media.run_process", side_effect=render), patch("intel_media._ffmpeg_executable", return_value=None):
                output, _elapsed = runtime.generate_video(request, stage, threading.Event(), log)
            self.assertEqual(output, stage / "video.webm")
            self.assertEqual([call.args[0] for call in log.call_args_list], [
                "Loading Wan 2.2 Turbo on Intel GPU…", "Generating frames on Intel GPU…",
                "Generating frames on Intel GPU… Step 1 of 6 complete",
                "Generating frames on Intel GPU… Step 2 of 6 complete",
                "Generating frames on Intel GPU… Step 3 of 6 complete",
                "Decoding the clip…", "Writing WebM…",
            ])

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
