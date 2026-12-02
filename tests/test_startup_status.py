import json
import os
import subprocess
import sys
import threading
import time
import unittest
import urllib.request
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import patch

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / 'scripts'))
import api_server as api


class StartupStatusTests(unittest.TestCase):
    def test_slow_check_does_not_block_gallery_status_and_recovers(self):
        entered = threading.Event()
        release = threading.Event()
        def slow(device, model="9b"):
            entered.set()
            release.wait(5)
            return {'runtimeReady': True, 'requestedDevice': device}
        api.MODEL_CHECK_STARTED = False
        api.MODEL_CHECK_RESULTS.clear()
        with patch.object(api.flux2, 'model_status', side_effect=slow):
            start = time.monotonic()
            self.assertTrue(api.model_snapshot('AUTO')['checking'])
            self.assertLess(time.monotonic()-start, .5)
            self.assertTrue(entered.wait(1))
            self.assertTrue(api.model_snapshot('CPU')['checking'])
            release.set()
            deadline = time.monotonic()+3
            while not api.MODEL_CHECK_RESULTS and time.monotonic()<deadline:
                time.sleep(.01)
            self.assertTrue(api.model_snapshot('AUTO')['runtimeReady'])
            self.assertTrue(api.model_snapshot('CPU')['runtimeReady'])

    def test_watch_stdin_does_not_deadlock_numpy_import_and_shuts_down_on_eof(self):
        """Regression: Windows synchronous stdin pipe ReadFile must not deadlock DLL imports."""
        env = {**os.environ, "PYTHONUNBUFFERED": "1", "FERN_API_TOKEN": "test-watchdog-token"}
        proc = subprocess.Popen(
            [sys.executable, str(ROOT / "scripts" / "api_server.py"), "--port", "0", "--watch-stdin", "--cors"],
            cwd=str(ROOT),
            env=env,
            stdin=subprocess.PIPE,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            text=True,
        )
        try:
            assert proc.stdout is not None and proc.stdin is not None
            port = None
            deadline = time.monotonic() + 15.0
            while time.monotonic() < deadline:
                line = proc.stdout.readline()
                if not line:
                    break
                if line.startswith("FERN_READY "):
                    port = int(json.loads(line[len("FERN_READY "):])["port"])
                    break
            self.assertIsNotNone(port, "api_server.py did not emit FERN_READY")

            headers = {"Authorization": "Bearer test-watchdog-token"}
            req_status = urllib.request.Request(
                f"http://127.0.0.1:{port}/api/flux2/status?device=AUTO&model=4b-lora&images=1",
                headers=headers,
            )
            with urllib.request.urlopen(req_status, timeout=5) as resp:
                self.assertEqual(resp.status, 200)

            # Give the background OpenVINO/NumPy probe thread time to import native extensions.
            for _ in range(5):
                time.sleep(0.35)
                with urllib.request.urlopen(f"http://127.0.0.1:{port}/api/health", timeout=3) as resp:
                    self.assertEqual(resp.status, 200)

            # Closing stdin must trigger a clean server shutdown via the watchdog.
            proc.stdin.close()
            try:
                exit_code = proc.wait(timeout=15)
            except subprocess.TimeoutExpired as exc:
                proc.kill()
                out, err = proc.communicate(timeout=5)
                self.fail(
                    f"api_server.py did not shut down after stdin EOF ({exc}).\n"
                    f"stdout:\n{out}\nstderr:\n{err}"
                )
            self.assertEqual(exit_code, 0)
        finally:
            if proc.poll() is None:
                proc.kill()
                proc.wait(timeout=5)
            for stream in (proc.stdin, proc.stdout, proc.stderr):
                if stream is not None:
                    try:
                        stream.close()
                    except OSError:
                        pass

    def test_has_flux2_klein_pipeline_respects_loaded_module(self):
        fake_ok = SimpleNamespace(OVFlux2KleinPipeline=object)
        fake_missing = SimpleNamespace()
        with patch.dict(sys.modules, {"optimum.intel": fake_ok}):
            self.assertTrue(api.flux2._has_flux2_klein_pipeline())
        with patch.dict(sys.modules, {"optimum.intel": fake_missing}):
            self.assertFalse(api.flux2._has_flux2_klein_pipeline())


if __name__ == '__main__':
    unittest.main()
