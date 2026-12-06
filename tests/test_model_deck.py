"""Unit tests for Fern's dual-slot GPU Memory & Model Deck coordinator."""
from __future__ import annotations

import sys
import tempfile
import threading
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

    def unload(self, model_id: str) -> None:
        if self._resident and self._resident["modelId"] == model_id:
            self.close()

    def generate(self, *, model_path: str, device: str, request: dict, on_phase, **_kwargs) -> dict:
        on_phase("Loading model weights…")
        self._resident = {
            "modelId": request["modelId"],
            "backend": "vulkan",
            "device": "GPU" if device != "CPU" else "CPU",
            "gguf": {"contextSize": request["contextSize"], "loadOptions": request.get("loadOptions", {})},
        }
        return {"backend": "vulkan", "device": self._resident["device"]}


class ModelDeckTests(unittest.TestCase):
    def test_chat_secondary_load_preserves_both_occupied_slots(self) -> None:
        with tempfile.TemporaryDirectory() as directory:
            deck, primary, secondary = self._make_deck(Path(directory))
            primary._resident = {"modelId": "qwen3-8b", "device": "GPU"}
            self.assertIs(deck.worker_for_secondary_load("gemma-4b"), secondary)
            with self.assertRaisesRegex(ValueError, "already loaded in Slot A"):
                deck.worker_for_secondary_load("qwen3-8b")
            secondary._resident = {"modelId": "gemma-4b", "device": "GPU"}
            self.assertIs(deck.worker_for_secondary_load("gemma-4b"), secondary)
            with self.assertRaisesRegex(ValueError, "Slot B already has a model loaded"):
                deck.worker_for_secondary_load("llama-70b")
            self.assertEqual([entry["modelId"] for entry in deck.resident_models()], ["qwen3-8b", "gemma-4b"])

    def test_chat_recovery_restores_only_an_empty_worker_with_its_previous_profile(self) -> None:
        with tempfile.TemporaryDirectory() as directory:
            deck, primary, secondary = self._make_deck(Path(directory))
            profile = {"contextSize": 6145, "loadOptions": {"gpuLayers": 9, "microBatch": 256}}
            previous = {"modelId": "qwen3-8b", "device": "GPU", "backend": "vulkan", "gguf": profile}
            standby = {"modelId": "gemma-4b", "device": "GPU", "backend": "vulkan"}
            secondary._resident = standby
            cancel = threading.Event()
            notify = mock.Mock()
            cancel.set()
            self.assertIsNone(deck.restore_resident_model(primary, previous, notify=notify, cancel_event=cancel))
            self.assertIsNone(primary.resident_model())
            cancel.clear()
            self.assertIsNone(deck.restore_resident_model(secondary, previous, notify=notify, cancel_event=cancel))
            self.assertEqual(secondary.resident_model(), standby)
            restored = deck.restore_resident_model(primary, previous, notify=notify, cancel_event=cancel)
            self.assertEqual(restored, previous["modelId"])
            self.assertEqual(primary.resident_model(), previous)
            notify.assert_called_once_with("Restoring Qwen3 8B…")
            self.assertEqual(secondary.resident_model(), standby)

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
            idle_ttl_path=tmp / "model-idle-timeout.txt",
        )
        return deck, w_a, w_b

    def test_idle_timeout_persists_across_deck_restarts(self) -> None:
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            deck, primary, secondary = self._make_deck(root)
            self.assertEqual(deck.idle_ttl_seconds(), 0)
            self.assertEqual(deck.set_idle_ttl(300), 300)
            self.assertEqual((primary.idle_ttl_seconds(), secondary.idle_ttl_seconds()), (300, 300))

            with self.assertRaisesRegex(ValueError, "finite"):
                deck.set_idle_ttl(float("inf"))
            with mock.patch.object(Path, "replace", side_effect=PermissionError("read-only")):
                with self.assertRaises(PermissionError):
                    deck.set_idle_ttl(60)
            self.assertEqual(deck.idle_ttl_seconds(), 300)

            reopened, primary, secondary = self._make_deck(root)
            self.assertEqual((primary.idle_ttl_seconds(), secondary.idle_ttl_seconds()), (300, 300))
            reopened.set_idle_ttl(0)
            reopened_again, primary, secondary = self._make_deck(root)
            self.assertEqual(reopened_again.idle_ttl_seconds(), 0)
            self.assertEqual((primary.idle_ttl_seconds(), secondary.idle_ttl_seconds()), (0, 0))

    def test_unload_leaves_another_slots_load_untouched(self) -> None:
        with tempfile.TemporaryDirectory() as td:
            deck, primary, secondary = self._make_deck(Path(td))
            primary._resident = {"modelId": "qwen3-8b"}
            secondary._resident = {"modelId": "gemma-4b"}
            deck._slots["slot-a"].update(status="loading", modelId="llama-70b")

            for model_id in ("qwen3-8b", "llama-70b"):
                with self.subTest(model_id=model_id), self.assertRaisesRegex(RuntimeError, "model load in this slot"):
                    deck.unload_model(model_id)
            deck.unload_model("gemma-4b")
            deck.unload_model("gemma-4b")

            self.assertEqual(deck.resident_models(), [{"slotId": "slot-a", "modelId": "qwen3-8b"}])
            self.assertEqual(deck._slots["slot-a"]["status"], "loading")
            self.assertEqual(deck._slots["slot-b"]["status"], "empty")
            self.assertEqual((primary.closed, secondary.closed), (0, 1))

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
                deck.load_slot("slot-b", "gemma-4b", device="GPU", context_size=4096, load_options={"gpuLayers": 12})
                for _ in range(50):
                    snap = deck.snapshot()
                    if snap["slots"][1]["status"] == "loaded":
                        break
                    time.sleep(0.01)
                self.assertEqual(snap["budget"]["loadedCount"], 2)
                self.assertEqual(snap["slots"][1]["contextSize"], 4096)
                self.assertEqual(snap["slots"][1]["loadOptions"], {"gpuLayers": 12})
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

    def test_snapshot_keeps_system_ram_separate_from_gpu_capacity(self) -> None:
        gib = 1024**3
        with tempfile.TemporaryDirectory() as directory:
            deck, _, _ = self._make_deck(Path(directory))
            with mock.patch.object(model_deck.hardware_inventory, "probe_hardware") as probe, \
                 mock.patch.object(model_deck, "measure_model_bytes", return_value=3 * gib):
                gpu = {"name": "Intel GPU", "vendor": "intel", "totalMemoryBytes": 8 * gib, "availableMemoryBytes": 0}
                probe.return_value = {"primaryGpu": None, "memory": {"totalBytes": 16 * gib, "availableBytes": 8 * gib}}
                snapshot = deck.snapshot()
                self.assertEqual(snapshot["budget"]["gpuAvailableBytes"], 0)
                self.assertEqual(snapshot["budget"]["remainingGpuBytes"], 0)
                self.assertEqual(snapshot["installedModels"][0]["remainingFit"],
                                 {"verdict": "cpu-only", "label": "Fits available RAM"})

                probe.return_value = {"primaryGpu": gpu, "memory": {"totalBytes": 16 * gib, "availableBytes": 0}}
                snapshot = deck.snapshot()
                self.assertEqual(snapshot["budget"]["gpuAvailableBytes"], 0)
                self.assertEqual(snapshot["budget"]["ramAvailableBytes"], 0)
                self.assertEqual(snapshot["installedModels"][0]["remainingFit"]["verdict"], "too-large")

                probe.return_value = {"primaryGpu": None, "memory": {}}
                self.assertEqual(deck.snapshot()["installedModels"][0]["remainingFit"]["verdict"], "unknown")

    def test_gpu_budget_uses_observed_automatic_placement(self) -> None:
        with tempfile.TemporaryDirectory() as td:
            deck, worker, cpu_worker = self._make_deck(Path(td))
            options = {"gpuLayers": "auto", "offloadKvCache": False}
            worker._resident = {
                "modelId": "qwen3-8b", "device": "GPU",
                "gguf": {"contextSize": 4096, "loadOptions": options},
                "modelPlacement": {"gpuLayers": 12, "totalLayers": 33},
            }
            cpu_worker._resident = {
                "modelId": "gemma-4b", "device": "CPU", "gguf": {"contextSize": 2048},
            }
            gib = 1024**3
            hardware = {"primaryGpu": {"availableMemoryBytes": 8 * gib}}
            with mock.patch.object(model_deck.hardware_inventory, "probe_hardware", return_value=hardware), \
                 mock.patch.object(model_deck, "estimate_load_allocation", side_effect=[
                     {"weightsBytes": 5 * gib, "kvCacheBytes": gib, "totalBytes": 6 * gib,
                      "gpuBytes": 2 * gib, "ramBytes": 4 * gib},
                     ValueError("Missing GGUF header"),
                 ]) as estimate:
                snap = deck.snapshot()

            self.assertEqual(estimate.call_args_list[0].args[1:], (4096, {**options, "gpuLayers": 12}, "GPU"))
            self.assertEqual(snap["slots"][0]["loadOptions"], options)
            self.assertEqual(snap["slots"][0]["estimatedRamBytes"], 4 * gib)
            self.assertEqual(snap["slots"][1]["estimatedGpuBytes"], 0)
            self.assertEqual(snap["budget"]["slotABytes"], 2 * gib)
            self.assertEqual(snap["budget"]["slotBBytes"], 0)
            self.assertEqual(snap["budget"]["remainingGpuBytes"], 6 * gib)

    def test_load_headroom_counts_only_models_that_stay_in_memory(self) -> None:
        with tempfile.TemporaryDirectory() as td:
            deck, primary, secondary = self._make_deck(Path(td))
            primary._resident = {"modelId": "qwen3-8b", "device": "GPU"}
            secondary._resident = {"modelId": "gemma-4b", "device": "GPU"}
            gib = 1024**3
            deck._get_resident_image_model = lambda: {"device": "GPU", "estimatedTotalBytes": 2 * gib}
            device = {"availableMemoryBytes": 16 * gib}

            def estimate_allocation(model, _context, _options, _device, **_memory):
                model_gib = {"qwen3-8b": 5, "gemma-4b": 4, "llama-70b": 13}[model["id"]]
                used = model_gib * gib
                return {"mode": "gpu", "gpuBytes": used, "ramBytes": 0,
                        "totalBytes": used, "kvCacheBytes": 0, "weightsBytes": used}

            with mock.patch.object(model_deck.hardware_inventory, "probe_hardware", return_value={"primaryGpu": device}), \
                 mock.patch.object(model_deck, "estimate_load_allocation", side_effect=estimate_allocation):
                def estimate(model_id, slot_id=None):
                    return deck.estimate_load(model_id, device="GPU", context_size=8192, load_options={}, slot_id=slot_id)

                primary_replaced = {"slotId": "slot-a", "replaces": "Qwen3 8B", "keeps": "Gemma 4B"}
                for model_id, slot_id, retained, impact in (
                    ("llama-70b", None, 4, primary_replaced),
                    ("gemma-4b", None, 5, {"slotId": "slot-b", "keeps": "Qwen3 8B"}),
                    ("llama-70b", "slot-a", 6, primary_replaced),
                    ("llama-70b", "slot-b", 7, {"slotId": "slot-b", "replaces": "Gemma 4B", "keeps": "Qwen3 8B"}),
                ):
                    with self.subTest(model_id=model_id, slot_id=slot_id):
                        result = estimate(model_id, slot_id)
                        self.assertEqual(result["gpuBudgetBytes"], 16 * gib)
                        self.assertEqual(result["retainedGpuBytes"], retained * gib)
                        self.assertEqual(result["gpuHeadroomBytes"], (16 - retained) * gib)
                        self.assertEqual(result["textSlotImpact"], impact)
                with self.assertRaisesRegex(ValueError, "Choose slot-a or slot-b"):
                    estimate("llama-70b", "image")

                device.update(totalMemoryBytes=16 * gib, availableMemoryBytes=2 * gib, freeMemoryBytes=2 * gib)
                self.assertEqual(estimate("llama-70b")["gpuHeadroomBytes"], 9 * gib)
                self.assertEqual(estimate("gemma-4b")["gpuHeadroomBytes"], 8 * gib)
                self.assertEqual(estimate("llama-70b", "slot-b")["gpuHeadroomBytes"], 6 * gib)
                device.update(availableMemoryBytes=0, freeMemoryBytes=0)
                self.assertEqual(estimate("llama-70b", "slot-b")["gpuHeadroomBytes"], 4 * gib)

            with mock.patch.object(model_deck.hardware_inventory, "probe_hardware", return_value={}), \
                 mock.patch.object(model_deck, "estimate_load_allocation", side_effect=estimate_allocation):
                cpu = deck.estimate_load("llama-70b", device="CPU", context_size=8192, load_options={})
                self.assertEqual(cpu["textSlotImpact"], primary_replaced)


if __name__ == "__main__":
    unittest.main()
