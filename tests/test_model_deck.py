"""Unit tests for Fern's dual-slot GPU Memory & Model Deck coordinator."""
from __future__ import annotations

import sys
import tempfile
import time
import unittest
from pathlib import Path
from unittest import mock

SCRIPTS_DIR = Path(__file__).resolve().parents[1] / "scripts"
if str(SCRIPTS_DIR) not in sys.path:
    sys.path.insert(0, str(SCRIPTS_DIR))

import model_deck  # noqa: E402


class _FakeWorker:
    def __init__(self) -> None:
        self._resident: dict | None = None
        self._ttl: float = 0.0
        self.closed = 0

    def resident_model(self) -> dict | None:
        return dict(self._resident) if self._resident else None

    def idle_ttl_seconds(self) -> float:
        return self._ttl

    def set_idle_ttl(self, seconds: float) -> float:
        self._ttl = max(0.0, float(seconds))
        return self._ttl

    def close(self) -> None:
        self.closed += 1
        self._resident = None

    def generate(self, *, model_path: str, device: str, request: dict, on_phase, **_kwargs) -> dict:
        on_phase("Loading model weights…")
        self._resident = {
            "modelId": request["modelId"],
            "backend": "vulkan",
            "device": "GPU" if device != "CPU" else "CPU",
        }
        return {"backend": "vulkan", "device": self._resident["device"]}


class ModelDeckTests(unittest.TestCase):
    def _make_deck(self, tmp: Path) -> tuple[model_deck.ModelDeck, _FakeWorker, _FakeWorker]:
        m1 = tmp / "qwen3-8b.gguf"
        m2 = tmp / "gemma-4b.gguf"
        m3 = tmp / "llama-70b.gguf"
        # Write tiny placeholder files and mock measure_model_bytes for exact GB math.
        for f in (m1, m2, m3):
            f.write_bytes(b"GGUF")
        models = [
            {"id": "qwen3-8b", "name": "Qwen3 8B", "path": str(m1), "format": "gguf", "installed": True, "supportsReasoning": True},
            {"id": "gemma-4b", "name": "Gemma 4B", "path": str(m2), "format": "gguf", "installed": True, "supportsVision": True},
            {"id": "llama-70b", "name": "Llama 70B", "path": str(m3), "format": "gguf", "installed": True},
        ]
        w_a = _FakeWorker()
        w_b = _FakeWorker()
        deck = model_deck.ModelDeck(
            primary_worker=w_a,  # type: ignore[arg-type]
            secondary_worker=w_b,  # type: ignore[arg-type]
            get_installed_models=lambda: models,
            build_load_command=lambda m, d: ["python", "worker.py", m["path"], d],
            worker_cwd=tmp,
            worker_env=lambda: {},
        )
        return deck, w_a, w_b

    def test_dual_slot_load_budget_swap_and_eject(self) -> None:
        fake_hw = {
            "primaryGpu": {
                "name": "Intel Arc B390",
                "vendor": "intel",
                "deviceType": "INTEL_GPU",
                "totalMemoryBytes": 16 * 1024**3,
                "availableMemoryBytes": 14 * 1024**3,
            },
            "memory": {
                "totalBytes": 32 * 1024**3,
                "availableBytes": 20 * 1024**3,
            },
        }
        size_map = {
            "qwen3-8b.gguf": 5 * 1024**3,
            "gemma-4b.gguf": 3 * 1024**3,
            "llama-70b.gguf": 40 * 1024**3,
        }

        def fake_measure(path_str: str | None, _proj: str | None = None) -> int:
            return size_map.get(Path(path_str).name, 0) if path_str else 0

        with tempfile.TemporaryDirectory() as td:
            deck, w_a, w_b = self._make_deck(Path(td))
            with mock.patch.object(model_deck.hardware_inventory, "probe_hardware", return_value=fake_hw), \
                 mock.patch.object(model_deck, "measure_model_bytes", side_effect=fake_measure):
                # Load Slot A
                deck.load_slot("slot-a", "qwen3-8b", device="GPU", context_size=8192)
                for _ in range(50):
                    snap = deck.snapshot()
                    if snap["slots"][0]["status"] == "loaded":
                        break
                    time.sleep(0.01)
                self.assertEqual(snap["slots"][0]["status"], "loaded")
                self.assertEqual(snap["slots"][0]["modelId"], "qwen3-8b")
                self.assertEqual(snap["budget"]["loadedCount"], 1)
                self.assertGreater(snap["budget"]["slotABytes"], 5 * 1024**3)
                self.assertLess(snap["budget"]["remainingGpuBytes"], 9 * 1024**3)

                # Gemma 4B should fit in remaining GPU; Llama 70B should exceed memory.
                by_id = {m["id"]: m for m in snap["installedModels"]}
                self.assertEqual(by_id["qwen3-8b"]["remainingFit"]["verdict"], "loaded")
                self.assertEqual(by_id["gemma-4b"]["remainingFit"]["verdict"], "fits-remaining")
                self.assertEqual(by_id["llama-70b"]["remainingFit"]["verdict"], "too-large")

                # Duplicate model load into Slot B should be rejected clearly.
                with self.assertRaisesRegex(ValueError, "already active"):
                    deck.load_slot("slot-b", "qwen3-8b")

                # Load Slot B simultaneously!
                deck.load_slot("slot-b", "gemma-4b", device="GPU", context_size=4096)
                for _ in range(50):
                    snap = deck.snapshot()
                    if snap["slots"][1]["status"] == "loaded":
                        break
                    time.sleep(0.01)
                self.assertEqual(snap["budget"]["loadedCount"], 2)
                self.assertIs(deck.worker_for_model("gemma-4b"), w_b)
                self.assertIs(deck.worker_for_model("qwen3-8b"), w_a)

                # Swap slots without reloading!
                swapped = deck.swap_slots()
                self.assertEqual(swapped["slots"][0]["modelId"], "gemma-4b")
                self.assertEqual(swapped["slots"][1]["modelId"], "qwen3-8b")
                self.assertIs(deck.worker_for_model("gemma-4b"), w_b)

                # Eject Slot B only -> Slot A stays warm.
                after_eject_b = deck.eject_slot("slot-b")
                self.assertEqual(after_eject_b["budget"]["loadedCount"], 1)
                self.assertEqual(after_eject_b["slots"][0]["modelId"], "gemma-4b")
                self.assertEqual(after_eject_b["slots"][1]["status"], "empty")

                # Eject all -> both empty.
                after_all = deck.eject_slot("all")
                self.assertEqual(after_all["budget"]["loadedCount"], 0)
                self.assertEqual(after_all["budget"]["usedByModelsBytes"], 0)

                # TTL propagates to both workers.
                deck.set_idle_ttl(300)
                self.assertEqual(w_a.idle_ttl_seconds(), 300.0)
                self.assertEqual(w_b.idle_ttl_seconds(), 300.0)


if __name__ == "__main__":
    unittest.main()
