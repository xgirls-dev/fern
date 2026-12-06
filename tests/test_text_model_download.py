import hashlib
import http.client
import io
import json
import os
import sys
import tempfile
import time
import unittest
import zipfile
from concurrent.futures import ThreadPoolExecutor
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from types import SimpleNamespace
from threading import Event, Thread
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "scripts"))
import text_model_download as download


class FakeResponse:
    def __init__(self, body: bytes, status: int, headers: dict[str, str] | None = None):
        self.body = body
        self.status = status
        self.headers = headers or {}

    def __enter__(self):
        return self

    def __exit__(self, *_args):
        return None

    def getcode(self):
        return self.status

    def read(self, _size: int = -1):
        body, self.body = self.body, b""
        return body

    read1 = read


class TextModelDownloadTests(unittest.TestCase):
    def test_qwen4_runtime_extracts_only_a_verified_wheel(self):
        buffer = io.BytesIO()
        with zipfile.ZipFile(buffer, "w") as archive:
            archive.writestr("openvino/__init__.py", "fixture")
        payload = buffer.getvalue()
        with (
            tempfile.TemporaryDirectory() as directory,
            patch.object(download.qwen4_openvino.urllib.request, "urlopen", side_effect=lambda *_args, **_kw: io.BytesIO(payload)),
        ):
            target = Path(directory)
            with self.assertRaisesRegex(RuntimeError, "checksum verification"):
                download.qwen4_openvino._install_wheel("openvino/fixture.whl", "0" * 64, target, lambda: None)
            self.assertEqual(list(target.iterdir()), [])
            download.qwen4_openvino._install_wheel("openvino/fixture.whl", hashlib.sha256(payload).hexdigest(), target, lambda: None)
            self.assertEqual((target / "openvino" / "__init__.py").read_text(), "fixture")
            self.assertFalse((target / "package.whl").exists())

    def test_official_qwen4_openvino_manifest_is_pinned(self):
        spec = download.model_spec("qwen4-35b-a3b-openvino")
        self.assertEqual(spec["repo"], "OpenVINO/Qwen4-35B-A3B-int4-ov")
        self.assertEqual(spec["revision"], "78cfc0cd7567ba7bb1d5b8823bb7de06d1ecde15")
        self.assertEqual(download.model_download_details(spec)["bytes"], 40_438_401_755)
        self.assertTrue(spec["supportsVision"] and spec["experimental"])
        self.assertIn("openvino_ngram_embeddings_model.bin", {file["path"] for file in spec["files"]})
        self.assertNotIn("openvino_model.xml", download.model_package_files(spec))

    def test_openvino_vlm_installs_without_conversion_and_repairs_only_damaged_files(self):
        model_id = "qwen4-35b-a3b-openvino"
        original = download.model_spec(model_id)
        files = {
            name: (b"<net/>" if name.endswith(".xml") else b"fixture")
            for name in download.qwen4_openvino.REQUIRED_FILES
        }
        files["config.json"] = b'{"model_type":"qwen4_exp"}'
        files["tokenizer_config.json"] = b"{}"
        spec = {**original, "files": [
            {"path": name, "size": len(data), "algorithm": "sha256", "digest": hashlib.sha256(data).hexdigest()}
            for name, data in files.items()
        ]}
        with (
            tempfile.TemporaryDirectory() as directory,
            patch.object(download, "model_spec", return_value=spec),
            patch.object(download.qwen4_openvino, "ensure_runtime") as runtime,
            patch.object(download.qwen4_openvino, "installed_runtime", return_value=Path(directory)),
            patch.object(download, "convert_tokenizers") as convert,
            patch.object(download.urllib.request, "urlopen",
                         side_effect=lambda req, **_: FakeResponse(files[req.full_url.rsplit("/", 1)[-1]], 200)) as fetch,
        ):
            root = Path(directory).resolve()
            folder = download.install_model(model_id, root, lambda _: None)
            self.assertEqual(fetch.call_count, len(files))
            self.assertTrue(download.installed_model(model_id, root))
            model = download.inspect_model(folder)
            self.assertEqual(model["format"], download.qwen4_openvino.FORMAT)
            self.assertTrue(model["supportsVision"])
            self.assertFalse(json.loads((folder / download.INSTALL_MARKER).read_text())["tokenizersConvertedByFern"])
            damaged = "openvino_ngram_embeddings_model.bin"
            (folder / damaged).write_bytes(b"changed")
            fetch.reset_mock()
            self.assertEqual(download.install_model(model_id, root, lambda _: None, repair=True), folder)
            fetch.assert_called_once()
            self.assertTrue(fetch.call_args.args[0].full_url.endswith("/" + damaged))
            self.assertEqual((folder / damaged).read_bytes(), files[damaged])
            self.assertEqual(runtime.call_count, 2)
            convert.assert_not_called()

    def test_qwen4_download_is_pinned_and_available_on_windows(self):
        spec = download.model_spec("qwen4-35b-a3b-gguf")
        self.assertEqual(spec["repo"], "ggml-org/Qwen4-35B-A3B-GGUF")
        self.assertEqual(download.model_download_details(spec)["bytes"], 36_910_737_504)
        self.assertEqual(download.model_download_details(spec)["projectorBytes"], 902_822_368)
        for platform in ("win32", "darwin", "linux"):
            with self.subTest(platform=platform), patch.object(download.sys, "platform", platform):
                self.assertEqual(download.available_on_platform(spec), platform == "win32")
                self.assertTrue(download.available_on_platform(download.model_spec("gemma-4-e4b-gguf")))

    def test_text_only_gguf_installs_and_repairs_without_tokenizer_conversion(self):
        model_id = "qwen2.5-0.5b-instruct-gguf"
        catalog = download.catalog()
        spec = download.model_spec(model_id)
        self.assertEqual(download.model_download_details(spec), {
            "bytes": 491400032, "minimumFreeBytes": 491400032 + download.MINIMUM_FREE_BYTES,
            "recommendedDevices": ["CPU"],
        })
        content = b"text-only model"
        spec["files"] = [{**spec["files"][0], "size": len(content), "digest": hashlib.sha256(content).hexdigest()}]
        catalog[model_id] = spec
        with (
            tempfile.TemporaryDirectory() as directory,
            patch.object(download, "catalog", return_value=catalog),
            patch.object(download.shutil, "disk_usage", return_value=SimpleNamespace(free=download.MINIMUM_FREE_BYTES + len(content))),
            patch.object(download.urllib.request, "urlopen", side_effect=lambda *args, **kwargs: FakeResponse(content, 200)) as fetch,
            patch.object(download, "inspect_model") as inspect_model,
            patch.object(download, "convert_tokenizers") as convert,
        ):
            root = Path(directory).resolve()
            folder = download.install_model(model_id, root, lambda _: None)
            model, projector = download.model_files(folder, spec)
            self.assertIsNone(projector)
            self.assertEqual(model.read_bytes(), content)
            self.assertTrue(download.installed_model(model_id, root))
            metadata = json.loads((folder / download.INSTALL_MARKER).read_text(encoding="utf-8"))
            self.assertFalse(metadata["tokenizersConvertedByFern"])
            self.assertTrue(metadata["verifiedChecksums"])
            fetch.assert_called_once()
            self.assertIn(f"/resolve/{spec['revision']}/{model.name}", fetch.call_args.args[0].full_url)

            fetch.reset_mock()
            self.assertEqual(download.install_model(model_id, root, lambda _: None), folder)
            fetch.assert_not_called()
            published = []

            def release_replaced_model(destination):
                published.append(destination)
                self.assertEqual(model.read_bytes(), b"incomplete")
                self.assertEqual((root / (spec["folder"] + ".download") / model.name).read_bytes(), content)

            self.assertEqual(download.install_model(model_id, root, lambda _: None, repair=True,
                                                    before_publish=release_replaced_model), folder)
            self.assertEqual(published, [])
            inspect_model.assert_called_with(model, projector_path=None)
            fetch.assert_not_called()

            model.write_bytes(b"incomplete")
            self.assertFalse(download.installed_model(model_id, root))
            download.install_model(model_id, root, lambda _: None, repair=True, before_publish=release_replaced_model)
            self.assertEqual(published, [folder])
            fetch.assert_called_once()
            self.assertEqual(model.read_bytes(), content)
            self.assertTrue(download.installed_model(model_id, root))
            convert.assert_not_called()

            previous_revision = spec["revision"]
            spec["revision"] = "f" * 40
            fetch.reset_mock()
            self.assertEqual(download.install_model(model_id, root, lambda _: None), folder)
            fetch.assert_called_once()
            self.assertIn(f"/resolve/{spec['revision']}/", fetch.call_args.args[0].full_url)
            previous, = root.glob(spec["folder"] + ".previous-*")
            self.assertEqual(json.loads((previous / download.INSTALL_MARKER).read_text())["revision"], previous_revision)
            self.assertTrue(download.installed_model(model_id, root))

    def test_fresh_install_preserves_a_folder_containing_user_models(self):
        model_id = "qwen2.5-0.5b-instruct-gguf"
        spec = download.model_spec(model_id)
        with tempfile.TemporaryDirectory() as directory, patch.object(download, "download_file") as fetch:
            root = Path(directory).resolve()
            folder = root / spec["folder"]
            folder.mkdir()
            linked_model = folder / "my-quantization.gguf"
            linked_model.write_bytes(b"Existing model")
            with self.assertRaisesRegex(ValueError, "already contains local files"):
                download.install_model(model_id, root, lambda _: None)
            fetch.assert_not_called()
            self.assertEqual(linked_model.read_bytes(), b"Existing model")
            self.assertFalse((root / (spec["folder"] + ".download")).exists())

    def test_fresh_install_rechecks_the_destination_and_resumes_after_a_conflict(self):
        model_id = "qwen2.5-0.5b-instruct-gguf"
        spec = download.model_spec(model_id)
        content = b"Verified download"
        spec["files"] = [{**spec["files"][0], "size": len(content), "digest": hashlib.sha256(content).hexdigest()}]
        with (
            tempfile.TemporaryDirectory() as directory,
            patch.object(download, "model_spec", return_value=spec),
            patch.object(download.shutil, "disk_usage", return_value=SimpleNamespace(free=download.MINIMUM_FREE_BYTES + len(content))),
            patch.object(download.urllib.request, "urlopen") as fetch,
            patch.object(download, "inspect_model"),
        ):
            root = Path(directory).resolve()
            folder = root / spec["folder"]
            local_notes = folder / "notes.txt"

            def respond(*_args, **_kwargs):
                folder.mkdir()
                local_notes.write_text("Keep this", encoding="utf-8")
                return FakeResponse(content, 200)

            fetch.side_effect = respond
            with self.assertRaisesRegex(ValueError, "already contains local files"):
                download.install_model(model_id, root, lambda _: None)
            self.assertEqual(local_notes.read_text(encoding="utf-8"), "Keep this")
            staged = root / (spec["folder"] + ".download") / spec["modelFile"]
            self.assertEqual(staged.read_bytes(), content)

            folder.rename(root / "my-model-files")
            fetch.reset_mock()
            self.assertEqual(download.install_model(model_id, root, lambda _: None), folder)
            fetch.assert_not_called()
            self.assertEqual((folder / spec["modelFile"]).read_bytes(), content)

    @unittest.skipUnless(sys.platform == "win32", "Requires Windows file sharing semantics")
    def test_repair_retries_a_real_windows_file_lock_without_redownloading(self):
        import ctypes
        from ctypes import wintypes

        kernel32 = ctypes.WinDLL("kernel32", use_last_error=True)
        open_file = kernel32.CreateFileW
        open_file.argtypes = (
            wintypes.LPCWSTR, wintypes.DWORD, wintypes.DWORD, wintypes.LPVOID,
            wintypes.DWORD, wintypes.DWORD, wintypes.HANDLE,
        )
        open_file.restype = wintypes.HANDLE
        close_handle = kernel32.CloseHandle
        close_handle.argtypes = (wintypes.HANDLE,)
        close_handle.restype = wintypes.BOOL
        model_id = "qwen2.5-0.5b-instruct-gguf"
        spec = download.model_spec(model_id)
        content = b"verified content"
        spec["files"] = [{**spec["files"][0], "size": len(content), "digest": hashlib.sha256(content).hexdigest()}]
        with (
            tempfile.TemporaryDirectory() as directory,
            patch.object(download, "model_spec", return_value=spec),
            patch.object(download.urllib.request, "urlopen", return_value=FakeResponse(content, 200)) as fetch,
            patch.object(download, "inspect_model"),
        ):
            root = Path(directory).resolve()
            folder = download.install_model(model_id, root, lambda _: None)
            model = folder / spec["modelFile"]
            marker = folder / download.INSTALL_MARKER
            metadata = marker.read_bytes()
            model.write_bytes(b"damaged")
            staged = root / (spec["folder"] + ".download") / model.name
            staged.parent.mkdir()
            staged.write_bytes(content)
            fetch.reset_mock()

            # GENERIC_READ, FILE_SHARE_READ | FILE_SHARE_WRITE, OPEN_EXISTING.
            # Omitting FILE_SHARE_DELETE prevents replacing the destination.
            handle = open_file(str(model), 0x80000000, 0x3, None, 3, 0x80, None)
            if handle == ctypes.c_void_p(-1).value:
                raise ctypes.WinError(ctypes.get_last_error())

            def release_file() -> None:
                nonlocal handle
                if handle is not None:
                    self.assertTrue(close_handle(handle))
                    handle = None

            phases = []

            def release_on_retry(phase: str) -> None:
                phases.append(phase)
                if phase == download.WAITING_FOR_MODEL_FILES:
                    release_file()

            try:
                with self.assertRaises(OSError) as blocked:
                    os.replace(staged, model)
                self.assertIn(blocked.exception.winerror, {5, 32, 33, 1224})
                with patch.object(download.time, "sleep") as delay:
                    with self.assertRaisesRegex(RuntimeError, "Close any other app using the model"):
                        download.install_model(model_id, root, lambda _: None, repair=True)
                    self.assertEqual(delay.call_count, 6)
                self.assertEqual(model.read_bytes(), b"damaged")
                self.assertEqual(staged.read_bytes(), content)
                self.assertEqual(marker.read_bytes(), metadata)

                self.assertEqual(download.install_model(model_id, root, release_on_retry, repair=True), folder)
                self.assertEqual(phases.count(download.WAITING_FOR_MODEL_FILES), 1)
                self.assertEqual(model.read_bytes(), content)
                self.assertFalse(staged.exists())
                self.assertEqual(marker.read_bytes(), metadata)
                fetch.assert_not_called()
            finally:
                release_file()

    def test_repair_reuses_verified_gguf_and_replaces_same_length_corruption(self):
        model_id = "gemma-4-e4b-gguf"
        spec = download.model_spec(model_id)
        good = {spec["modelFile"]: b"verified model", spec["projectorFile"]: b"verified projector"}
        spec = {**spec, "files": [
            {"path": name, "size": len(data), "algorithm": "sha256", "digest": hashlib.sha256(data).hexdigest()}
            for name, data in good.items()
        ]}
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory).resolve()
            folder = root / spec["folder"]
            folder.mkdir()
            main, projector = download.model_files(folder, spec)
            main.write_bytes(good[main.name])
            damaged = b"!" * len(good[projector.name])
            projector.write_bytes(damaged)
            marker = folder / download.INSTALL_MARKER
            marker.write_text(json.dumps({"modelId": model_id, "verifiedChecksums": True,
                                          **{key: spec[key] for key in ("repo", "revision", "format")}}), encoding="utf-8")
            notes = folder / "notes.txt"
            notes.write_text("Keep this", encoding="utf-8")
            disk = SimpleNamespace(free=download.MINIMUM_FREE_BYTES + len(damaged))
            with (
                patch.object(download, "model_spec", return_value=spec),
                patch.object(download.shutil, "disk_usage", return_value=disk),
                patch.object(download.urllib.request, "urlopen") as fetch,
                patch.object(download, "inspect_model") as inspect_model,
            ):
                fetch.return_value = FakeResponse(damaged, 200)
                with self.assertRaisesRegex(RuntimeError, "Checksum verification failed"):
                    download.install_model(model_id, root, lambda _: None, repair=True)
                self.assertEqual(projector.read_bytes(), damaged)
                inspect_model.assert_not_called()
                fetch.reset_mock()
                fetch.return_value = FakeResponse(good[projector.name], 200)
                self.assertEqual(download.install_model(model_id, root, lambda _: None, repair=True), folder)
                fetch.assert_called_once()
                self.assertTrue(fetch.call_args.args[0].full_url.endswith("/" + projector.name))
                staged = root / (spec["folder"] + ".download")
                inspect_model.assert_called_once_with(main, projector_path=staged / projector.name)
                self.assertEqual(main.read_bytes(), good[main.name])
                self.assertEqual(projector.read_bytes(), good[projector.name])
                self.assertEqual(notes.read_text(encoding="utf-8"), "Keep this")
                self.assertEqual(list(staged.iterdir()), [])

    def test_gguf_removal_checks_shared_projector_and_can_retry_after_io_failure(self):
        catalog_id = "gemma-4-e4b-gguf"
        spec = download.model_spec(catalog_id)
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory).resolve()
            folder = root / spec["folder"]
            folder.mkdir()
            main, projector = download.model_files(folder, spec)
            main.write_bytes(b"model")
            projector.write_bytes(b"projector")
            marker = folder / download.INSTALL_MARKER
            marker.write_text(json.dumps({"modelId": catalog_id, "verifiedChecksums": True,
                                          **{key: spec[key] for key in ("repo", "revision", "format")}}), encoding="utf-8")
            model = {"id": "gemma", "path": str(main)}
            other = {"id": "other", "name": "Another model", "path": str(root / "another.gguf"),
                     "projectorPath": str(projector)}
            removed = []
            with self.assertRaisesRegex(ValueError, "Another model"):
                download.remove_download(root, model, [model, other], removed.append)
            self.assertTrue(main.is_file() and projector.is_file())
            unlink = Path.unlink

            def fail_on_projector(path, *args, **kwargs):
                if path == projector:
                    raise PermissionError("in use")
                return unlink(path, *args, **kwargs)

            with patch.object(Path, "unlink", fail_on_projector):
                with self.assertRaisesRegex(ValueError, "Close any app using it and retry"):
                    download.remove_download(root, model, [model], removed.append)
            self.assertFalse(main.exists())
            self.assertTrue(projector.is_file() and marker.is_file())
            self.assertEqual(removed, [])
            download.remove_download(root, model, [model], removed.append)
            self.assertEqual(removed, ["gemma"])
            self.assertFalse(folder.exists())

    def test_removal_refuses_a_replaced_download_file_before_deleting_any_bytes(self):
        catalog_id = "gemma-4-e4b-gguf"
        spec = download.model_spec(catalog_id)
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory).resolve()
            folder = root / spec["folder"]
            folder.mkdir()
            main, projector = download.model_files(folder, spec)
            main.write_bytes(b"model")
            projector.mkdir()
            marker = folder / download.INSTALL_MARKER
            marker.write_text(json.dumps({"modelId": catalog_id, "verifiedChecksums": True,
                                          **{key: spec[key] for key in ("repo", "revision", "format")}}), encoding="utf-8")
            model = {"id": "gemma", "path": str(main)}
            with self.assertRaisesRegex(ValueError, "file was moved or replaced"):
                download.remove_download(root, model, [model], lambda _: self.fail("Model still has files"))
            self.assertEqual(main.read_bytes(), b"model")
            self.assertTrue(marker.is_file())

    def test_fresh_install_requirements_match_the_disk_check_and_projector_payload(self):
        model_id = "gemma-4-e4b-gguf"
        spec = download.model_spec(model_id)
        requirements = download.model_download_details(spec)
        projector = next(file for file in spec["files"] if file["path"] == spec["projectorFile"])
        self.assertEqual(requirements["bytes"], sum(file["size"] for file in spec["files"]))
        self.assertEqual(requirements["projectorBytes"], projector["size"])
        self.assertNotIn("projectorBytes", download.model_download_details(download.model_spec(download.DEFAULT_MODEL_ID)))
        with tempfile.TemporaryDirectory() as directory, patch.object(download, "download_file") as fetch:
            root = Path(directory) / "new" / "models"
            with patch.object(download.shutil, "disk_usage", side_effect=[FileNotFoundError, FileNotFoundError, SimpleNamespace(free=123)]) as disk:
                self.assertEqual(download.model_download_free_bytes(root), 123)
                disk.assert_called_with(Path(directory))
            self.assertFalse(root.exists())
            minimum = requirements["minimumFreeBytes"]
            self.assertEqual(download.model_download_details(spec, root=root, free_bytes=minimum - 1)["spaceShortfallBytes"], 1)
            self.assertNotIn("spaceShortfallBytes", download.model_download_details(spec, root=root, free_bytes=minimum))
            stage = root / (spec["folder"] + ".download")
            stage.mkdir(parents=True)
            (stage / (spec["modelFile"] + ".part")).write_bytes(b"partial")
            self.assertNotIn("spaceShortfallBytes", download.model_download_details(spec, root=root, free_bytes=minimum - 1))
            with patch.object(download.shutil, "disk_usage", return_value=SimpleNamespace(free=requirements["minimumFreeBytes"] - 1)):
                with self.assertRaisesRegex(RuntimeError, r"Free at least 5\.69 GB"):
                    download._install_model(model_id, directory, lambda _: None)
            fetch.assert_not_called()
            fetch.side_effect = RuntimeError("First download started")
            with patch.object(download.shutil, "disk_usage", return_value=SimpleNamespace(free=requirements["minimumFreeBytes"])):
                with self.assertRaisesRegex(RuntimeError, "First download started"):
                    download._install_model(model_id, directory, lambda _: None)
            fetch.assert_called_once()

    def test_paused_download_keeps_partial_bytes_and_resumes_at_the_saved_range(self):
        content = b"abcdef"
        filename = "small.bin"
        file = {"path": filename, "size": len(content), "algorithm": "sha256", "digest": hashlib.sha256(content).hexdigest()}
        spec = {"folder": "fixture", "files": [file]}
        pause = download.TextModelDownloadPause()
        ranges = []
        waiting_for_body = Event()
        release_peer = Event()

        class DownloadHandler(BaseHTTPRequestHandler):
            def do_GET(self):
                requested = self.headers.get("Range")
                ranges.append(requested)
                self.send_response(206 if requested else 200)
                self.send_header("Content-Length", "3" if requested else "6")
                if requested:
                    self.send_header("Content-Range", "bytes 3-5/6")
                self.end_headers()
                if requested:
                    self.wfile.write(content[3:4])
                    self.wfile.flush()
                    time.sleep(0.15)  # A healthy transfer can take longer than one pause check.
                    self.wfile.write(content[4:])
                else:
                    self.wfile.write(content[:3])
                    release_peer.wait(12)

            def log_message(self, *_args):
                pass

        with tempfile.TemporaryDirectory() as tmp, ThreadingHTTPServer(("127.0.0.1", 0), DownloadHandler) as server:
            serving = Thread(target=server.serve_forever, daemon=True)
            serving.start()
            url = f"http://127.0.0.1:{server.server_port}/file"
            try:
                root = Path(tmp)
                target = root / "fixture.download" / filename
                partial = target.with_name(filename + ".part")
                partial.parent.mkdir()
                partial.touch()
                self.assertFalse(download.has_partial_download(root, spec))
                first_attempt = download.ModelInstallTimings()
                original_read = http.client.HTTPResponse.read1

                def read_after_prefix(response, size):
                    if first_attempt.downloaded_bytes == 3:
                        waiting_for_body.set()
                    return original_read(response, size)

                with patch.object(http.client.HTTPResponse, "read1", read_after_prefix), ThreadPoolExecutor() as pool:
                    future = pool.submit(download.download_file, url, target, file, lambda _: None,
                                         pause=pause, timings=first_attempt)
                    try:
                        self.assertTrue(waiting_for_body.wait(5))
                        pause.set()
                        with self.assertRaises(download.TextModelDownloadPaused):
                            future.result(timeout=3)
                    finally:
                        release_peer.set()
                self.assertEqual(partial.read_bytes(), b"abc")
                self.assertEqual(first_attempt.snapshot()["downloadedBytes"], partial.stat().st_size)
                self.assertTrue(download.has_partial_download(root, spec))
                self.assertFalse(target.exists())
                resumed = download.ModelInstallTimings()
                download.download_file(url, target, file, lambda _: None, pause=download.TextModelDownloadPause(), timings=resumed)
                self.assertEqual(ranges, [None, "bytes=3-"])
                self.assertEqual(target.read_bytes(), content)
                self.assertEqual(resumed.snapshot()["downloadedBytes"], len(content) - 3)
                self.assertIn("checksumMs", resumed.snapshot())
                self.assertTrue(download.verified(target, file))
                self.assertFalse(partial.exists())
            finally:
                server.shutdown()
                serving.join(5)

    def test_timeout_after_pause_is_not_a_failed_download(self):
        content = b"abcdef"
        file = {"path": "small.bin", "size": len(content), "algorithm": "sha256", "digest": hashlib.sha256(content).hexdigest()}
        pause = Event()
        with tempfile.TemporaryDirectory() as tmp:
            target = Path(tmp) / file["path"]
            partial = target.with_name(target.name + ".part")
            partial.write_bytes(content[:3])
            response = FakeResponse(b"", 206, {"Content-Range": "bytes 3-5/6"})

            def timeout(_size):
                pause.set()
                raise TimeoutError("peer stopped sending")

            response.read1 = timeout
            with patch.object(download.urllib.request, "urlopen", return_value=response):
                with self.assertRaises(download.TextModelDownloadPaused):
                    download.download_file("https://example.invalid/file", target, file, lambda _: None, pause=pause)
            self.assertEqual(partial.read_bytes(), content[:3])

    def test_pause_interrupts_the_wait_for_response_headers(self):
        requested = Event()
        release_peer = Event()

        class WaitingHandler(BaseHTTPRequestHandler):
            def do_GET(self):
                requested.set()
                release_peer.wait(12)

        pause = download.TextModelDownloadPause()
        item = {"path": "small.bin", "size": 1, "algorithm": "sha256", "digest": hashlib.sha256(b"a").hexdigest()}
        with tempfile.TemporaryDirectory() as tmp, ThreadingHTTPServer(("127.0.0.1", 0), WaitingHandler) as server:
            serving = Thread(target=server.serve_forever, daemon=True)
            serving.start()
            target = Path(tmp) / item["path"]
            url = f"http://127.0.0.1:{server.server_port}/waiting"
            with ThreadPoolExecutor() as pool:
                future = pool.submit(download.download_file, url, target, item, lambda _: None, pause=pause)
                try:
                    self.assertTrue(requested.wait(5))
                    pause.set()
                    with self.assertRaises(download.TextModelDownloadPaused):
                        future.result(timeout=3)
                    self.assertEqual(list(Path(tmp).iterdir()), [])
                finally:
                    release_peer.set()
                    server.shutdown()
                    serving.join(5)

    def test_transfer_progress_resets_when_the_server_restarts_a_partial_file(self):
        content = b"abcdef"
        item = {"path": "small.bin", "size": len(content), "algorithm": "sha256", "digest": hashlib.sha256(content).hexdigest()}
        timings = download.ModelInstallTimings()
        timings.transfer_total_bytes = len(content)
        timings.transfer_file_bytes[item["path"]] = 4
        pause = Event()
        with tempfile.TemporaryDirectory() as directory:
            target = Path(directory) / item["path"]
            partial = target.with_name(target.name + ".part")
            partial.write_bytes(content[:4])
            with patch.object(download.urllib.request, "urlopen", return_value=FakeResponse(content[:2], 200)) as fetch:
                with self.assertRaises(download.TextModelDownloadPaused):
                    download.download_file("https://example.invalid/file", target, item, lambda _: pause.set(),
                                           pause=pause, timings=timings)
            self.assertEqual(fetch.call_args.args[0].get_header("Range"), "bytes=4-")
            self.assertEqual(partial.read_bytes(), content[:2])
            self.assertEqual(timings.transfer_progress(), {"receivedBytes": 2, "totalBytes": 6})

    def test_package_progress_includes_verified_files_and_saved_partial_bytes(self):
        model_id = "gemma-4-e4b-gguf"
        spec = download.model_spec(model_id)
        model_bytes, projector_bytes = b"weights", b"abcde"
        spec["files"] = [
            {"path": name, "size": len(data), "algorithm": "sha256", "digest": hashlib.sha256(data).hexdigest()}
            for name, data in ((spec["modelFile"], model_bytes), (spec["projectorFile"], projector_bytes))
        ]
        timings = download.ModelInstallTimings()
        progress = []
        response = FakeResponse(projector_bytes[2:], 206, {"Content-Range": "bytes 2-4/5"})
        with (
            tempfile.TemporaryDirectory() as directory,
            patch.object(download, "model_spec", return_value=spec),
            patch.object(download.shutil, "disk_usage", return_value=SimpleNamespace(free=download.MINIMUM_FREE_BYTES + 3)),
            patch.object(download.urllib.request, "urlopen", return_value=response) as fetch,
            patch.object(download, "inspect_model"),
        ):
            root = Path(directory)
            stage = root / (spec["folder"] + ".download")
            stage.mkdir()
            (stage / spec["modelFile"]).write_bytes(model_bytes)
            (stage / (spec["projectorFile"] + ".part")).write_bytes(projector_bytes[:2])
            download.install_model(model_id, root, lambda phase: progress.append((phase, timings.transfer_progress())), timings=timings)
            fetch.assert_called_once()
            self.assertEqual(fetch.call_args.args[0].get_header("Range"), "bytes=2-")
            self.assertEqual(progress[0][1], {"receivedBytes": 9, "totalBytes": 12})
            self.assertEqual(progress[-1][1], {"receivedBytes": 12, "totalBytes": 12})
            self.assertEqual(timings.snapshot()["downloadedBytes"], 3)

    def test_recommended_manifest_is_pinned_and_complete(self):
        spec = download.model_spec(download.DEFAULT_MODEL_ID)
        self.assertEqual(spec["repo"], "xgirls/Qwen3-4B-Instruct-2507-openvino")
        self.assertEqual(spec["revision"], "e347e3317a5e964cd15583e4ef8fb56900ad01c5")
        self.assertGreater(sum(item["size"] for item in spec["files"]), 4_000_000_000)

    def test_git_blob_and_sha256_checksums(self):
        content = b"small reproducible model file"
        with tempfile.TemporaryDirectory() as tmp:
            path = Path(tmp) / "file"
            path.write_bytes(content)
            git_spec = {
                "size": len(content), "algorithm": "git-sha1",
                "digest": hashlib.sha1(f"blob {len(content)}\0".encode() + content).hexdigest(),
            }
            lfs_spec = {"size": len(content), "algorithm": "sha256", "digest": hashlib.sha256(content).hexdigest()}
            self.assertTrue(download.verified(path, git_spec))
            self.assertTrue(download.verified(path, lfs_spec))
            self.assertFalse(download.verified(path, {**lfs_spec, "digest": "0" * 64}))

    def test_download_resumes_only_at_manifest_range_and_verifies_checksum(self):
        content = b"abcdef"
        file = {"path": "small.bin", "size": len(content), "algorithm": "sha256", "digest": hashlib.sha256(content).hexdigest()}
        with tempfile.TemporaryDirectory() as tmp:
            target = Path(tmp) / file["path"]
            target.with_name(target.name + ".part").write_bytes(content[:3])
            response = FakeResponse(content[3:], 206, {"Content-Range": "bytes 3-5/6"})
            with patch.object(download.urllib.request, "urlopen", return_value=response):
                download.download_file("https://example.invalid/file", target, file, lambda _text: None)
            self.assertEqual(target.read_bytes(), content)
            self.assertTrue(download.verified(target, file))

    def test_rejects_incorrect_resume_range(self):
        content = b"abcdef"
        file = {"path": "small.bin", "size": len(content), "algorithm": "sha256", "digest": hashlib.sha256(content).hexdigest()}
        with tempfile.TemporaryDirectory() as tmp:
            target = Path(tmp) / file["path"]
            target.with_name(target.name + ".part").write_bytes(content[:3])
            response = FakeResponse(content[3:], 206, {"Content-Range": "bytes 2-5/6"})
            with patch.object(download.urllib.request, "urlopen", return_value=response):
                with self.assertRaisesRegex(RuntimeError, "invalid or incomplete download range"):
                    download.download_file("https://example.invalid/file", target, file, lambda _text: None)


if __name__ == "__main__":
    unittest.main()
