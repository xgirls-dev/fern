from __future__ import annotations

import errno
import json
import sys
import tempfile
import threading
import time
import unittest
from http.server import ThreadingHTTPServer
from pathlib import Path
from urllib.error import HTTPError
from urllib.request import Request, urlopen
from unittest.mock import patch
from PIL import Image

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "scripts"))

import api_server
import gallery_store


class ImageThreadTests(unittest.TestCase):
    def test_image_request_replay_survives_backend_restart(self) -> None:
        with tempfile.TemporaryDirectory() as directory, ThreadingHTTPServer(("127.0.0.1", 0), api_server.Handler) as server:
            root = Path(directory)
            outputs = root / "outputs"
            now = int(time.time() * 1000)
            request_id = f"{now}-aabbccdd"
            thread_id = "thread-original"
            body = {"requestId": request_id, "admitBefore": now + 30_000, "thread_id": thread_id, "model": "9b",
                    "device": "CPU", "prompt": "Keep this request", "batch_size": 2}
            ready = {"runtimeReady": True, "selectedDevice": "CPU", "selectedModel": "9b", "modelRevision": "fixture"}
            base = f"http://127.0.0.1:{server.server_port}/api/flux2"

            def post(route, payload):
                req = Request(base + route, json.dumps(payload).encode(), {"Content-Type": "application/json"})
                try:
                    response = urlopen(req, timeout=5)
                except HTTPError as error:
                    response = error
                with response:
                    return response.status, json.load(response)

            serving = threading.Thread(target=server.serve_forever, daemon=True)
            serving.start()
            try:
                with (
                    patch.object(api_server, "DATA_DIR", root / "data"),
                    patch.object(api_server, "OUTPUTS", outputs),
                    patch.object(api_server, "FLUX_CANCEL_EVENT", None),
                    patch.object(api_server.flux2, "model_status", return_value=ready) as preflight,
                    patch.object(api_server, "run_flux_generation") as render,
                    patch.object(gallery_store, "DATA_DIR", root / "data"),
                    patch.object(gallery_store, "GALLERY_PATH", root / "data" / "gallery.json"),
                    patch.dict(api_server.FLUX_JOB, id=None, status="idle", threadId=None, logs=[], output=None),
                ):
                    status, admitted = post("/generate", body)
                    self.assertEqual((status, admitted["job"]["id"], admitted["job"]["status"]), (202, request_id, "running"))
                    self.assertEqual(post("/generate", {**body, "admitBefore": 1}), (202, admitted))
                    self.assertEqual(post("/generate", {**body, "thread_id": "thread-other"})[0], 400)
                    self.assertEqual(post("/stop", {"jobId": f"{now}-deadbeef"})[0], 409)
                    self.assertFalse(api_server.FLUX_CANCEL_EVENT.is_set())

                    outputs.mkdir()
                    Image.new("RGB", (64, 64), "blue").save(outputs / "partial.png")
                    gallery_store.save_image_metadata("partial.png", {"imageJobId": request_id, "batchIndex": 0,
                                                                      "threadId": thread_id, "prompt": body["prompt"]})
                    api_server.mark_flux_job(id=None, status="idle", threadId=None, output=None)
                    status, replay = post("/generate", {**body, "admitBefore": 1})
                    self.assertEqual((status, replay["job"]["status"], replay["job"]["savedCount"]), (202, "interrupted", 1))
                    self.assertEqual(replay["job"]["output"]["prompt"], body["prompt"])
                    Image.new("RGB", (64, 64), "green").save(outputs / "second.png")
                    gallery_store.save_image_metadata("second.png", {"imageJobId": request_id, "batchIndex": 1,
                                                                     "threadId": thread_id, "prompt": body["prompt"]})
                    status, replay = post("/generate", {**body, "admitBefore": 1})
                    self.assertEqual((status, replay["job"]["status"], replay["job"]["savedCount"]), (202, "complete", 2))
                    self.assertEqual(replay["job"]["output"]["name"], "second.png")
                    second = outputs / "second.png"
                    moved = second.rename(root / second.name)
                    [missing] = [image for image in api_server.latest_images(include_unavailable=True, recheck=True)
                                 if image.get("unavailable")]
                    self.assertEqual((missing["name"], missing["prompt"], missing["threadId"], missing["imageJobId"]),
                                     (second.name, body["prompt"], thread_id, request_id))
                    self.assertEqual(post("/generate", {**body, "admitBefore": 1})[1]["job"]["savedCount"], 1)

                    self.assertEqual(post("/gallery/dismiss", {"name": second.name, "recordOnly": False})[0], 200)
                    self.assertEqual([image["name"] for image in api_server.latest_images(include_unavailable=True)], ["partial.png"])
                    moved.rename(second)
                    [restored] = [image for image in api_server.latest_images(include_unavailable=True) if image["name"] == second.name]
                    self.assertEqual(restored["threadId"], thread_id)
                    self.assertNotIn("unavailable", restored)
                    second.rename(moved)
                    [unavailable_again] = [image for image in api_server.latest_images(include_unavailable=True)
                                           if image.get("unavailable")]
                    self.assertEqual(unavailable_again["name"], second.name)

                    moved.rename(second)
                    original = second.read_bytes()
                    api_server.mark_flux_job(output=restored)
                    self.assertEqual(post("/gallery/dismiss", {"name": second.name, "recordOnly": True})[0], 200)
                    self.assertEqual(second.read_bytes(), original)
                    self.assertIsNone(gallery_store.get_image_metadata(second.name))
                    self.assertIsNone(api_server.flux_job_snapshot()["output"])
                    self.assertEqual(post("/gallery/dismiss", {"name": "../outside.png", "recordOnly": True})[0], 400)
                    self.assertEqual(post("/generate", {**body, "requestId": f"{now}-deadbeef", "admitBefore": 1})[0], 400)
                    preflight.assert_called_once()
                    render.assert_called_once()
            finally:
                server.shutdown()
                serving.join()

    def test_thread_id_validation_and_legacy_requests(self) -> None:
        self.assertIsNone(api_server.validate_flux_payload({"prompt": "A forest"})["thread_id"])
        self.assertEqual(
            api_server.validate_flux_payload({"prompt": "A forest", "thread_id": "thread-abc_123"})["thread_id"],
            "thread-abc_123",
        )
        for value in ("", "../other", "line\nbreak", "x" * 129, {}, 7):
            with self.subTest(value=value), self.assertRaises(ValueError):
                api_server.validate_flux_payload({"prompt": "A forest", "thread_id": value})

    def test_unpublished_stage_and_unobserved_legacy_metadata_stay_out_of_history(self) -> None:
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            stage, outputs, data = (root / name for name in ("stage", "outputs", "data"))
            stage.mkdir()
            outputs.mkdir()
            source = stage / "unfinished.png"
            destination = outputs / source.name
            Image.new("RGB", (16, 16), "red").save(source)
            replace = Path.replace

            def fail_final_rename(path, target):
                if target == destination:
                    raise OSError(errno.ENOSPC, "Disk full")
                return replace(path, target)

            with (
                patch.object(api_server, "OUTPUTS", outputs),
                patch.object(gallery_store, "DATA_DIR", data),
                patch.object(gallery_store, "GALLERY_PATH", data / "gallery.json"),
            ):
                gallery_store.save_image_metadata("old-trash.png", {"threadId": "legacy"})
                with patch.object(Path, "replace", fail_final_rename), self.assertRaisesRegex(RuntimeError, "Free up disk space"):
                    gallery_store.publish_image(source, stage, outputs, {"threadId": "current"})
                self.assertIsNotNone(gallery_store.get_image_metadata(destination.name))
                self.assertEqual(api_server.latest_images(include_unavailable=True, recheck=True), [])

                gallery_store.recover_image_publications(outputs)
                [published] = api_server.latest_images(include_unavailable=True)
                self.assertEqual(published["name"], destination.name)
                self.assertNotIn("unavailable", published)

    def test_batch_outputs_keep_the_originating_thread_after_later_jobs(self) -> None:
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            outputs = root / "outputs"
            outputs.mkdir()
            sequence = 0

            def generate_stub(**kwargs):
                nonlocal sequence
                sequence += 1
                path = kwargs["output_dir"] / f"render-{sequence}.png"
                Image.new("RGB", (64, 64), "green").save(path)
                return path, 1.0

            with (
                patch.object(api_server, "OUTPUTS", outputs),
                patch.object(api_server, "CACHE_DIR", root / "cache"),
                patch.object(gallery_store, "DATA_DIR", root / "data"),
                patch.object(gallery_store, "GALLERY_PATH", root / "data" / "gallery.json"),
                patch.object(api_server.GENERATION_WORKER, "generate", side_effect=generate_stub),
                patch.object(api_server.flux2, "model_dir_for", return_value=root / "model"),
                patch.object(api_server.storage_manager, "cleanup_cache"),
                patch.dict(api_server.FLUX_JOB, {"id": None, "threadId": None, "status": "idle", "logs": [], "startedAt": None, "finishedAt": None, "output": None, "error": None}, clear=True),
            ):
                for thread_id, batch_size in (("thread-a", 2), ("thread-b", 1)):
                    payload = api_server.validate_flux_payload({"prompt": thread_id, "thread_id": thread_id, "batch_size": batch_size})
                    api_server.mark_flux_job(id=thread_id, threadId=thread_id, status="running")
                    api_server.run_flux_generation(thread_id, payload, threading.Event())
                    self.assertEqual(api_server.flux_job_snapshot()["status"], "complete")
                    self.assertEqual(api_server.flux_job_snapshot()["output"]["threadId"], thread_id)

                # Read persisted gallery metadata again, independently of the last job.
                records = {record["name"]: record for record in api_server.latest_images()}
                self.assertEqual(records["render-1.png"]["threadId"], "thread-a")
                self.assertEqual(records["render-2.png"]["threadId"], "thread-a")
                self.assertEqual(records["render-3.png"]["threadId"], "thread-b")
                self.assertEqual(api_server.flux_job_snapshot()["threadId"], "thread-b")

    def test_disk_failure_preserves_batch_images_with_provenance(self) -> None:
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            outputs = root / "outputs"
            outputs.mkdir()
            gallery = root / "data" / "gallery.json"
            write_gallery = gallery_store._write_unlocked

            def generate(**request):
                path = request["output_dir"] / f"render-{request['seed']}.png"
                Image.new("RGB", (64, 64), "green").save(path)
                return path, 1.0

            def fill_disk_on_second_image(data):
                if "render-8.png" in data["images"]:
                    raise OSError(errno.ENOSPC, "Disk full")
                write_gallery(data)

            with (
                patch.object(api_server, "ROOT", root),
                patch.object(api_server, "OUTPUTS", outputs),
                patch.object(api_server, "CACHE_DIR", root / "cache"),
                patch.object(gallery_store, "DATA_DIR", gallery.parent),
                patch.object(gallery_store, "GALLERY_PATH", gallery),
                patch.object(api_server.GENERATION_WORKER, "generate", side_effect=generate),
                patch.dict(api_server.FLUX_JOB, status="running", threadId="thread-batch", logs=[]),
            ):
                payload = api_server.validate_flux_payload({"prompt": "The original prompt", "thread_id": "thread-batch",
                                                           "model": "9b", "device": "CPU", "seed": 7, "batch_size": 2})
                with patch.object(gallery_store, "_write_unlocked", side_effect=fill_disk_on_second_image):
                    api_server.run_flux_generation("batch-test", payload, threading.Event())
                    self.assertEqual(api_server.flux_job_snapshot()["status"], "failed")
                    self.assertIn("Free up disk space", api_server.flux_job_snapshot()["error"])
                    self.assertEqual([image["name"] for image in api_server.latest_images()], ["render-7.png"])
                    api_server.storage_manager.cleanup_cache(root, root / "cache", force=True)
                    with self.assertLogs("gallery_store", level="WARNING"):
                        gallery_store.recover_image_publications(outputs)
                    self.assertFalse((outputs / "render-8.png").exists())

                gallery_store.recover_image_publications(outputs)
                gallery_store.recover_image_publications(outputs)
                images = {image["name"]: image for image in api_server.latest_images()}
                self.assertEqual(set(images), {"render-7.png", "render-8.png"})
                for seed in (7, 8):
                    image = images[f"render-{seed}.png"]
                    self.assertEqual((image["threadId"], image["prompt"], image["seed"], image["model"]),
                                     ("thread-batch", "The original prompt", seed, "9b"))

    def test_deleting_a_thread_discards_its_pending_image_without_overwriting_another_thread(self) -> None:
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            outputs, stage, data = (root / name for name in ("outputs", "stage", "data"))
            outputs.mkdir()
            stage.mkdir()
            source = stage / "render.png"
            with (
                patch.object(gallery_store, "DATA_DIR", data),
                patch.object(gallery_store, "GALLERY_PATH", data / "gallery.json"),
                patch.object(api_server, "OUTPUTS", outputs),
                patch.object(api_server, "DATA_DIR", data),
            ):
                Image.new("RGB", (64, 64), "green").save(source)
                published = gallery_store.publish_image(source, stage, outputs, {"threadId": "earlier"})
                earlier_bytes = published.read_bytes()
                Image.new("RGB", (64, 64), "blue").save(source)
                with patch.object(gallery_store, "_write_unlocked", side_effect=OSError(errno.ENOSPC, "Disk full")):
                    with self.assertRaisesRegex(RuntimeError, "Free up disk space"):
                        gallery_store.publish_image(source, stage, outputs, {"threadId": "delete-me"})
                api_server.delete_thread_assets("delete-me", [])
                gallery_store.recover_image_publications(outputs)
                self.assertEqual(list(outputs.glob("*.png")), [published])
                self.assertEqual(published.read_bytes(), earlier_bytes)
                self.assertEqual(gallery_store.get_image_metadata(published.name)["threadId"], "earlier")


if __name__ == "__main__":
    unittest.main()
