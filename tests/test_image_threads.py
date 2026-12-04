from __future__ import annotations

import errno
import sys
import tempfile
import threading
import unittest
from pathlib import Path
from unittest.mock import patch
from PIL import Image

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "scripts"))

import api_server
import gallery_store


class ImageThreadTests(unittest.TestCase):
    def test_thread_id_validation_and_legacy_requests(self) -> None:
        self.assertIsNone(api_server.validate_flux_payload({"prompt": "A forest"})["thread_id"])
        self.assertEqual(
            api_server.validate_flux_payload({"prompt": "A forest", "thread_id": "thread-abc_123"})["thread_id"],
            "thread-abc_123",
        )
        for value in ("", "../other", "line\nbreak", "x" * 129, {}, 7):
            with self.subTest(value=value), self.assertRaises(ValueError):
                api_server.validate_flux_payload({"prompt": "A forest", "thread_id": value})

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
