from __future__ import annotations

import json
import struct
import sys
import tempfile
import unittest
from pathlib import Path
from unittest.mock import Mock, patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "scripts"))
import gguf_metadata
from chat_context import QUANTIZED_KV_CACHE_TYPES, validate_gguf_load_options
from model_deck import ModelDeck, _RUNTIME_OVERHEAD_BYTES, estimate_load_allocation, estimate_total_bytes
from text_model_download import model_files, model_spec
from text_model_registry import TextModelRegistry, inspect_model
from text_generation_process import TextGenerationProcess


def write_gguf(path: Path, *, tensors: tuple[tuple[str, int], ...] = (("test.weight", 32),), **metadata: gguf_metadata.HeaderValue) -> None:
    def string(value: str) -> bytes:
        encoded = value.encode()
        return struct.pack("<Q", len(encoded)) + encoded

    def entry(key: str, value: gguf_metadata.HeaderValue) -> bytes:
        if isinstance(value, int):
            return struct.pack("<II", 4, value)
        if isinstance(value, tuple) and all(type(item) is bool for item in value):
            return struct.pack("<IIQ", 9, 7, len(value)) + bytes(value)
        if isinstance(value, tuple):
            if key.endswith(".ple.layers"):
                return struct.pack(f"<IIQ{len(value)}i", 9, 5, len(value), *value)
            return struct.pack(f"<IIQ{len(value)}I", 9, 4, len(value), *value)
        return struct.pack("<I", 8) + string(value)

    entries = b"".join(string(key) + entry(key, value) for key, value in metadata.items())
    header = b"GGUF" + struct.pack("<IQQ", 3, len(tensors) or 1, len(metadata)) + entries
    data_bytes = 0
    for name, size in tensors:
        header += string(name) + struct.pack("<IQIQ", 1, size // 4, 0, data_bytes)
        data_bytes += size
    padding = bytes((-len(header)) % 32) if tensors else b""
    path.write_bytes(header + padding + bytes(data_bytes))


class GGUFRegistryTests(unittest.TestCase):
    def setUp(self) -> None:
        temporary = tempfile.TemporaryDirectory()
        self.addCleanup(temporary.cleanup)
        self.root = Path(temporary.name)
        self.model, self.projector = model_files(self.root, model_spec("gemma-4-e4b-gguf"))
        write_gguf(self.model, **{
            "general.architecture": "gemma4",
            "general.name": "Gemma 4",
            "gemma4.context_length": 131072,
            "llama.context_length": 4096,
            "tokenizer.chat_template": "{% if enable_thinking %}<|think|>{% endif %}",
        })
        write_gguf(self.projector, **{"general.architecture": "clip"})
        self.registry = TextModelRegistry(self.root / "registry.json")
        self.empty_worker = Mock(resident_model=Mock(return_value=None))

    def test_preflight_rejects_truncated_tensor_data_in_a_split_model_before_replacing_worker(self) -> None:
        first = self.root / "split-00001-of-00002.gguf"
        last = self.root / "split-00002-of-00002.gguf"
        write_gguf(first, tensors=(("blk.0.attn_q.weight", 64),), **{
            "general.architecture": "llama", "tokenizer.chat_template": "{{ messages }}",
            "split.count": 2, "split.no": 0,
        })
        write_gguf(last, tensors=(("blk.1.attn_q.weight", 32),), **{"split.count": 2, "split.no": 1})
        gguf_metadata.validate_model_files(first)
        last.write_bytes(last.read_bytes()[:-1])
        with self.assertRaisesRegex(ValueError, "GGUF model file is incomplete or invalid"):
            inspect_model(first)

        worker = TextGenerationProcess()
        with (patch.object(worker, "_stop_unlocked") as stop,
              patch("text_generation_process.subprocess.Popen") as spawn,
              self.assertRaisesRegex(ValueError, "GGUF model file is incomplete or invalid") as error):
            worker.generate(model_path=str(first), device="AUTO", command=["llama-server"],
                            request={"op": "load"}, cwd=self.root, env={},
                            on_token=lambda _: None, on_phase=lambda _: None)
        self.assertIn("tensor data is incomplete", str(error.exception.__cause__))
        stop.assert_not_called()
        spawn.assert_not_called()

    def test_preflight_accepts_a_metadata_only_first_shard(self) -> None:
        first = self.root / "metadata-00001-of-00002.gguf"
        last = self.root / "metadata-00002-of-00002.gguf"
        write_gguf(first, **{"general.architecture": "llama", "tokenizer.chat_template": "{{ messages }}",
                            "split.count": 2, "split.no": 0})
        header = bytearray(first.read_bytes())
        struct.pack_into("<Q", header, 8, 0)
        first.write_bytes(header)
        write_gguf(last, tensors=(("blk.0.attn_q.weight", 32),), **{"split.count": 2, "split.no": 1})
        gguf_metadata.validate_model_files(first)
        self.assertEqual(inspect_model(first)["bytes"], first.stat().st_size + last.stat().st_size)
        last.unlink()
        with self.assertRaisesRegex(ValueError, "GGUF model file is incomplete or invalid"):
            gguf_metadata.validate_model_files(first)

    def test_preflight_checks_quantized_tensor_extent_and_allows_zero_length_tensors(self) -> None:
        path = self.root / "quantized.gguf"

        def string(value: bytes) -> bytes:
            return struct.pack("<Q", len(value)) + value

        metadata = string(b"general.architecture") + struct.pack("<I", 8) + string(b"gpt-oss")
        empty = string(b"empty.tensor") + struct.pack("<IQIQ", 1, 0, 0, 0)
        quantized = string(b"blk.0.weight") + struct.pack("<IQIQ", 1, 32, 39, 0)
        header = b"GGUF" + struct.pack("<IQQ", 3, 2, 1) + metadata + empty + quantized
        padded = header + bytes((-len(header)) % 32)
        path.write_bytes(padded + bytes(17))
        gguf_metadata.validate_model_files(path)
        path.write_bytes(padded + bytes(16))
        with self.assertRaisesRegex(ValueError, "GGUF model file is incomplete or invalid"):
            gguf_metadata.validate_model_files(path)

    def test_add_projector_preserves_model_identity_and_persists_capabilities(self) -> None:
        text_model = self.registry.add(str(self.model))
        self.assertTrue(text_model["supportsReasoning"])
        self.assertEqual(text_model["maxContextSize"], 131072)
        self.assertFalse(text_model["supportsVision"])
        vision_model = self.registry.add(str(self.model), str(self.projector))
        self.assertEqual(vision_model["id"], text_model["id"])
        self.assertTrue(vision_model["supportsVision"])
        self.assertEqual(self.registry.snapshot()[0]["projectorPath"], str(self.projector.resolve()))
        self.projector.unlink()
        unavailable = self.registry.snapshot()[0]
        self.assertFalse(unavailable["installed"])
        self.assertIn("vision projector is missing", unavailable["error"])
        self.assertNotIn(str(self.root), unavailable["error"])

        replacement = self.root / "replacement-mmproj.gguf"
        write_gguf(replacement, **{"general.architecture": "clip"})
        restored = self.registry.add(str(self.model), str(replacement))
        self.assertEqual(restored["id"], text_model["id"])
        self.assertEqual(self.registry.snapshot()[0]["projectorPath"], str(replacement.resolve()))
        self.assertTrue(self.registry.snapshot()[0]["installed"])

    def test_import_and_existing_registry_reject_truncated_weights(self) -> None:
        original = self.model.read_bytes()
        self.model.write_bytes(original[:-1])
        with self.assertRaisesRegex(ValueError, "GGUF model file is incomplete or invalid"):
            self.registry.add(str(self.model))
        self.assertEqual(self.registry.snapshot(), [])

        self.model.write_bytes(original)
        registered = self.registry.add(str(self.model))
        self.assertTrue(self.registry.snapshot()[0]["installed"])
        self.model.write_bytes(original[:-1])
        unavailable = self.registry.snapshot()[0]
        self.assertFalse(unavailable["installed"])
        self.assertIn("GGUF model file is incomplete or invalid", unavailable["error"])
        with patch("gguf_metadata._parse_header", wraps=gguf_metadata._parse_header) as parse:
            self.assertEqual(self.registry.snapshot()[0], unavailable)
            parse.assert_not_called()
        self.model.write_bytes(original)
        recovered = self.registry.snapshot()[0]
        self.assertTrue(recovered["installed"])
        self.assertEqual(recovered["id"], registered["id"])

    def test_failed_projector_replacement_preserves_the_installed_model(self) -> None:
        original = self.registry.add(str(self.model), str(self.projector))
        damaged = self.root / "damaged-mmproj.gguf"
        damaged.write_bytes(self.projector.read_bytes()[:-1])
        with self.assertRaisesRegex(ValueError, "vision projector GGUF is incomplete or invalid"):
            self.registry.add(str(self.model), str(damaged))
        self.assertEqual(self.registry.snapshot()[0]["projectorPath"], original["projectorPath"])
        self.assertTrue(self.registry.snapshot()[0]["installed"])

        self.projector.write_bytes(damaged.read_bytes())
        unavailable = self.registry.snapshot()[0]
        self.assertFalse(unavailable["installed"])
        self.assertIn("vision projector GGUF is incomplete or invalid", unavailable["error"])

    def test_relink_moved_weights_keeps_identity_across_future_imports(self) -> None:
        entry = self.registry.add(str(self.model), str(self.projector))
        model_id = entry["id"]
        moved = self.model.with_name("moved.gguf")
        self.model.rename(moved)
        self.assertFalse(self.registry.snapshot()[0]["installed"])
        before_write = Mock()

        relinked = self.registry.relink_gguf(model_id, str(moved), None, before_write)
        self.assertEqual(relinked["id"], model_id)
        self.assertEqual(relinked["path"], str(moved.resolve()))
        self.assertEqual(relinked["projectorPath"], str(self.projector.resolve()))
        before_write.assert_called_once()
        self.assertEqual(before_write.call_args.args[0]["path"], entry["path"])
        self.assertEqual(self.registry.add(str(moved))["id"], model_id)

        self.model.write_bytes(moved.read_bytes())
        fresh = self.registry.add(str(self.model))
        self.assertNotEqual(fresh["id"], model_id)
        entries = {model["id"]: model for model in TextModelRegistry(self.registry.path).snapshot()}
        self.assertEqual(entries[model_id]["path"], str(moved.resolve()))
        self.assertEqual(entries[fresh["id"]]["path"], str(self.model.resolve()))

    def test_relink_projector_alone_leaves_weights_in_place(self) -> None:
        entry = self.registry.add(str(self.model), str(self.projector))
        moved = self.projector.with_name("moved-mmproj.gguf")
        self.projector.rename(moved)
        relinked = self.registry.relink_gguf(entry["id"], None, str(moved), Mock())
        self.assertEqual(relinked["id"], entry["id"])
        self.assertEqual(relinked["path"], entry["path"])
        self.assertEqual(relinked["projectorPath"], str(moved.resolve()))
        self.assertTrue(self.registry.snapshot()[0]["installed"])

    def test_relink_leaves_registry_intact_on_rejected_candidate(self) -> None:
        entry = self.registry.add(str(self.model))
        model_id = entry["id"]
        original = self.registry.path.read_bytes()
        different = self.model.with_name("different.gguf")
        write_gguf(different, **{"general.architecture": "llama", "tokenizer.chat_template": "{{ messages }}"})
        before_write = Mock()
        with self.assertRaisesRegex(ValueError, "Choose the original GGUF model"):
            self.registry.relink_gguf(model_id, str(different), None, before_write)
        before_write.assert_not_called()
        self.assertEqual(self.registry.path.read_bytes(), original)

        copy = self.model.with_name("already-linked.gguf")
        copy.write_bytes(self.model.read_bytes())
        self.registry.add(str(copy))
        original = self.registry.path.read_bytes()
        with self.assertRaisesRegex(ValueError, "already linked to another library entry"):
            self.registry.relink_gguf(model_id, str(copy), None, before_write)
        before_write.assert_not_called()
        self.assertEqual(self.registry.path.read_bytes(), original)

        self.registry.remove(self.registry.add(str(copy))["id"])
        original = self.registry.path.read_bytes()
        with self.assertRaisesRegex(RuntimeError, "Could not release the resident model"):
            self.registry.relink_gguf(model_id, str(copy), None,
                                      Mock(side_effect=RuntimeError("Could not release the resident model")))
        self.assertEqual(self.registry.path.read_bytes(), original)

    def test_same_named_variants_keep_distinct_ids_and_report_quantization(self) -> None:
        renamed = self.root / "gemma-custom.gguf"
        fallback = self.root / "gemma-Q4_K_M.gguf"
        metadata = {"general.name": "Gemma 4", "general.architecture": "gemma4",
                    "tokenizer.chat_template": "{{ messages }}"}
        write_gguf(renamed, **metadata, **{"general.file_type": 38})
        write_gguf(fallback, **metadata)
        a = self.registry.add(str(renamed))
        b = self.registry.add(str(fallback))
        self.assertEqual(a["name"], b["name"])
        self.assertNotEqual(a["id"], b["id"])
        self.assertEqual(a["quantization"], "MXFP4")
        self.assertEqual(b["quantization"], "Q4_K_M")

        stored = json.loads(self.registry.path.read_text(encoding="utf-8"))
        for model in stored["models"]:
            del model["quantization"]
        self.registry.path.write_text(json.dumps(stored), encoding="utf-8")
        snapshot = {model["id"]: model["quantization"] for model in self.registry.snapshot()}
        self.assertEqual(snapshot, {a["id"]: "MXFP4", b["id"]: "Q4_K_M"})

    def test_gemma_estimate_counts_each_shared_and_sliding_window_cache_once(self) -> None:
        write_gguf(self.model, tensors=tuple((f"blk.{index}.attn_q.weight", 32) for index in range(42)), **{
            "general.architecture": "gemma4", "tokenizer.chat_template": "{{ messages }}", "gemma4.block_count": 42,
            "gemma4.attention.head_count_kv": 2, "gemma4.attention.shared_kv_layers": 18,
            "gemma4.attention.sliding_window": 512,
            "gemma4.attention.sliding_window_pattern": tuple((index + 1) % 6 != 0 for index in range(42)),
            "gemma4.attention.key_length": 512, "gemma4.attention.value_length": 512,
            "gemma4.attention.key_length_swa": 256, "gemma4.attention.value_length_swa": 256,
        })
        deck = ModelDeck(primary_worker=self.empty_worker, secondary_worker=self.empty_worker, get_installed_models=self.registry.snapshot,
                         build_load_command=None, worker_cwd=self.root, worker_env=None)
        model_id = self.registry.add(str(self.model))["id"]
        with patch("model_deck.hardware_inventory.probe_hardware", return_value={}):
            for layers, gpu_cache_mib in ((12, 0), (32, 116), (999, 168)):
                with self.subTest(layers=layers):
                    gpu = deck.estimate_load(model_id, device="AUTO", context_size=8192, load_options={"gpuLayers": layers})
                    cpu = deck.estimate_load(model_id, device="AUTO", context_size=8192,
                                             load_options={"gpuLayers": layers, "offloadKvCache": False})
                    self.assertEqual(gpu["kvCacheBytes"], 168 * 2**20)
                    self.assertEqual(gpu["gpuBytes"] - cpu["gpuBytes"], gpu_cache_mib * 2**20)
                    self.assertEqual(cpu["ramBytes"] - gpu["ramBytes"], gpu_cache_mib * 2**20)

    def test_projector_bytes_are_previewed_and_only_charged_once_resident(self) -> None:
        write_gguf(self.model, tensors=(("blk.0.attn_q.weight", 256), ("output.weight", 128)), **{
            "general.architecture": "llama", "tokenizer.chat_template": "{{ messages }}", "llama.block_count": 1,
        })
        model = self.registry.add(str(self.model), str(self.projector))
        resident = {"modelId": model["id"], "device": "GPU", "gguf": {"contextSize": 4096, "loadOptions": {}}}
        primary = Mock(resident_model=Mock(return_value=resident), idle_ttl_seconds=Mock(return_value=0))
        secondary = Mock(resident_model=Mock(return_value=None))
        deck = ModelDeck(primary_worker=primary, secondary_worker=secondary, get_installed_models=self.registry.snapshot,
                         build_load_command=None, worker_cwd=self.root, worker_env=None)
        bytes_on_disk = self.projector.stat().st_size
        hardware = {"primaryGpu": {"availableMemoryBytes": 2**30}}
        with patch("model_deck.hardware_inventory.probe_hardware", return_value=hardware):
            for platform, device, projector_device in (("darwin", "GPU", "GPU"), ("win32", "GPU", "CPU"), ("darwin", "CPU", "CPU")):
                with self.subTest(platform=platform, device=device), patch("model_deck.sys.platform", platform):
                    estimate = deck.estimate_load(model["id"], device=device, context_size=4096, load_options={})
                    self.assertEqual(estimate["visionProjector"], {"bytes": bytes_on_disk, "device": projector_device})

            text_only = deck.snapshot()
            reference = text_only["slots"][0]
            for projector_device in ("CPU", "GPU"):
                with self.subTest(residency=projector_device):
                    resident["projectorDevice"] = projector_device
                    after_load = deck.snapshot()
                    slot = after_load["slots"][0]
                    gpu_change = bytes_on_disk if projector_device == "GPU" else 0
                    ram_change = bytes_on_disk if projector_device == "CPU" else 0
                    self.assertEqual(slot["estimatedGpuBytes"], reference["estimatedGpuBytes"] + gpu_change)
                    self.assertEqual(slot["estimatedRamBytes"], reference["estimatedRamBytes"] + ram_change)
                    self.assertEqual(slot["estimatedTotalBytes"], reference["estimatedTotalBytes"] + bytes_on_disk)
                    self.assertEqual(after_load["budget"]["slotABytes"], text_only["budget"]["slotABytes"] + gpu_change)

    def test_reject_projector_as_model_and_incomplete_metadata(self) -> None:
        with self.assertRaisesRegex(ValueError, "language model GGUF"):
            inspect_model(self.projector)
        invalid = self.root / "truncated.gguf"
        invalid.write_bytes(b"GGUF" + struct.pack("<IQQQ", 3, 1, 1, 99))
        with self.assertRaisesRegex(ValueError, "metadata is incomplete"):
            inspect_model(invalid)

    def test_split_model_estimate_uses_the_selected_layers_context_and_cache_precision(self) -> None:
        first = self.root / "split-00001-of-00002.gguf"
        second = self.root / "split-00002-of-00002.gguf"
        write_gguf(first, tensors=(("token_embd.weight", 128), ("blk.0.attn_q.weight", 256)), **{
            "general.architecture": "llama",
            "tokenizer.chat_template": "{{ messages }}",
            "llama.context_length": 8192,
            "llama.block_count": 2,
            "llama.embedding_length": 4,
            "llama.attention.head_count": 1,
            "split.count": 2,
            "split.no": 0,
        })
        write_gguf(second, tensors=(("blk.1.attn_q.weight", 512), ("output_norm.weight", 32)), **{
            "split.count": 2, "split.no": 1,
        })
        model = self.registry.add(str(first))
        self.assertEqual(model["bytes"], first.stat().st_size + second.stat().st_size)
        layout = gguf_metadata.read_weight_layout((first, second), 2)
        self.assertEqual(layout, gguf_metadata.WeightLayout((256, 512, 32), 128))

        deck = ModelDeck(primary_worker=self.empty_worker, secondary_worker=self.empty_worker, get_installed_models=self.registry.snapshot,
                         build_load_command=None, worker_cwd=self.root, worker_env=None)
        hardware = {"primaryGpu": {"availableMemoryBytes": 2**30, "integrated": True}, "memory": {"availableBytes": 2**31}}
        with patch("model_deck.hardware_inventory.probe_hardware", return_value=hardware):
            gpu = deck.estimate_load(model["id"], device="AUTO", context_size=1024, load_options={"gpuLayers": 2})
            padded = deck.estimate_load(model["id"], device="AUTO", context_size=1025, load_options={"gpuLayers": 2})
            expanded = deck.estimate_load(model["id"], device="AUTO", context_size=2048, load_options={"gpuLayers": 2})
            quantized = deck.estimate_load(model["id"], device="AUTO", context_size=1024,
                                           load_options={"gpuLayers": 2, "keyCacheType": "q4_0", "valueCacheType": "q4_0"})
            host_cache = deck.estimate_load(model["id"], device="AUTO", context_size=1024,
                                            load_options={"gpuLayers": 2, "offloadKvCache": False})
            auto = deck.estimate_load(model["id"], device="AUTO", context_size=1024, load_options={"gpuLayers": "auto"})
            default = deck.estimate_load(model["id"], device="AUTO", context_size=1024, load_options={})
            cpu = deck.estimate_load(model["id"], device="AUTO", context_size=1024, load_options={"gpuLayers": 0})
        self.assertEqual(gpu["kvCacheBytes"], 32768)
        self.assertEqual(gpu["gpuBytes"], 512 + 32 + 128 + gpu["kvCacheBytes"] // 2 + _RUNTIME_OVERHEAD_BYTES)
        self.assertEqual(gpu["ramBytes"] + gpu["gpuBytes"], gpu["totalBytes"])
        self.assertEqual(padded["kvContextTokens"], 1280)
        self.assertEqual(padded["kvCacheBytes"], 40960)
        self.assertEqual(padded["gpuBytes"] - gpu["gpuBytes"], 4096)
        self.assertEqual(padded["ramBytes"] - gpu["ramBytes"], 4096)
        self.assertEqual(expanded["kvCacheBytes"], gpu["kvCacheBytes"] * 2)
        self.assertGreater(expanded["gpuBytes"], gpu["gpuBytes"])
        self.assertLess(quantized["gpuBytes"], gpu["gpuBytes"])
        self.assertEqual(host_cache["gpuBytes"], gpu["gpuBytes"] - gpu["kvCacheBytes"] // 2)
        self.assertEqual(host_cache["ramBytes"], gpu["ramBytes"] + gpu["kvCacheBytes"] // 2)
        self.assertEqual(host_cache["totalBytes"], gpu["totalBytes"])
        self.assertEqual(validate_gguf_load_options({"offloadKvCache": True}, 1024), {})
        with self.assertRaisesRegex(ValueError, "KV cache"):
            validate_gguf_load_options({"offloadKvCache": "false"}, 1024)
        self.assertEqual(auto["mode"], "automatic")
        self.assertEqual(default, auto)
        self.assertGreater(auto["gpuBytes"], gpu["gpuBytes"])
        self.assertEqual(auto["gpuFit"], {"layers": 3, "totalLayers": 3})
        self.assertNotIn("gpuFit", cpu)

        hardware["primaryGpu"]["availableMemoryBytes"] = gpu["gpuBytes"]
        hardware["primaryGpu"]["integrated"] = False
        hardware["memory"]["availableBytes"] = gpu["ramBytes"]
        with patch("model_deck.hardware_inventory.probe_hardware", return_value=hardware):
            constrained = deck.estimate_load(model["id"], device="AUTO", context_size=1024, load_options={})
            self.assertEqual(constrained["gpuFit"], {"layers": 2, "totalLayers": 3})
            hardware["memory"]["availableBytes"] -= 1
            low_ram = deck.estimate_load(model["id"], device="AUTO", context_size=1024, load_options={})
            self.assertEqual(low_ram["gpuFit"]["layers"], 0)
            hardware["memory"]["availableBytes"] = gpu["totalBytes"] - 1
            hardware["primaryGpu"]["integrated"] = True
            shared_ram = deck.estimate_load(model["id"], device="AUTO", context_size=1024, load_options={})
            self.assertEqual(shared_ram["gpuFit"]["layers"], 0)
            hardware["primaryGpu"]["integrated"] = False
            hardware["primaryGpu"]["availableMemoryBytes"] -= 1
            lower_budget = deck.estimate_load(model["id"], device="AUTO", context_size=1024, load_options={})
            self.assertEqual(lower_budget["gpuFit"]["layers"], 1)
            host_kv_fit = deck.estimate_load(model["id"], device="AUTO", context_size=1024,
                                            load_options={"offloadKvCache": False})
            self.assertEqual(host_kv_fit["gpuFit"]["layers"], 3)
            del hardware["primaryGpu"]["availableMemoryBytes"]
            unknown_budget = deck.estimate_load(model["id"], device="AUTO", context_size=1024, load_options={})
            self.assertNotIn("gpuFit", unknown_budget)
        self.assertEqual(cpu["gpuBytes"], 0)
        self.assertEqual(cpu["ramBytes"], model["bytes"] + cpu["kvCacheBytes"] + _RUNTIME_OVERHEAD_BYTES)
        self.assertTrue(gpu["sharedMemory"])
        self.assertEqual(gpu["gpuBudgetBytes"], 2**30)
        self.assertEqual(gpu["ramAvailableBytes"], 2**31)
        second.unlink()
        self.assertFalse(self.registry.snapshot()[0]["installed"])
        with self.assertRaisesRegex(ValueError, "shard 2 of 2 is missing"):
            inspect_model(first)

    def test_gpt_oss_estimate_allocates_sliding_and_full_attention_caches_by_layer(self) -> None:
        tensors = tuple((f"blk.{layer}.attn_q.weight", 32) for layer in range(4)) + (("output.weight", 32),)
        metadata = {
            "general.architecture": "gpt-oss",
            "gpt-oss.block_count": 4,
            "gpt-oss.attention.head_count_kv": 8,
            "gpt-oss.attention.key_length": 64,
            "gpt-oss.attention.value_length": 64,
            "gpt-oss.attention.sliding_window": 128,
        }
        options = {"gpuLayers": 2, "microBatch": 256}
        full, sliding = (4352 * 2048, 512 * 2048)
        # Distinct checkpoints avoid relying on different file timestamps within one Windows clock tick.
        for index, (pattern, expected) in enumerate((
            (None, (sliding, full, sliding, full)),
            (3, (sliding, sliding, full, sliding)),
            ((False, True, True, False), (full, sliding, sliding, full)),
        )):
            with self.subTest(pattern=pattern):
                path = self.root / f"gpt-oss-{index}.gguf"
                model = {"path": str(path), "format": "gguf"}
                override = {} if pattern is None else {"gpt-oss.attention.sliding_window_pattern": pattern}
                write_gguf(path, tensors=tensors, **metadata, **override)
                estimate = estimate_load_allocation(model, 4097, options, "GPU")
                host_cache = estimate_load_allocation(model, 4097, {**options, "offloadKvCache": False}, "GPU")
                self.assertEqual(estimate["kvContextTokens"], 4352)
                self.assertEqual(estimate["kvCacheBytes"], sum(expected))
                self.assertEqual(host_cache["gpuBytes"] + expected[-1], estimate["gpuBytes"])
                self.assertEqual(estimate["ramBytes"] + expected[-1], host_cache["ramBytes"])
                _, default_cache, _ = estimate_total_bytes(path.stat().st_size, 4097, model_path=str(path))
                self.assertEqual(default_cache, sum(expected) + expected.count(sliding) * 256 * 2048)

    def test_qwen4_estimates_dense_indexer_and_recurrent_context_memory(self) -> None:
        path = self.root / "qwen4.gguf"
        model = {"path": str(path), "format": "gguf"}
        metadata = {
            "general.architecture": "qwen4exp",
            "qwen4exp.block_count": 40,
            "qwen4exp.embedding_length": 2048,
            "qwen4exp.attention.head_count_kv": 2,
            "qwen4exp.attention.key_length": 256,
            "qwen4exp.attention.value_length": 256,
            "qwen4exp.attention.indexer.key_length": 128,
            "qwen4exp.attention.recurrent_layers": (True, True, True, False) * 10,
            "qwen4exp.attention.compress_ratios": (0, 0, 0, 4) * 10,
            "qwen4exp.ssm.conv_kernel": 4,
            "qwen4exp.ssm.inner_size": 4096,
            "qwen4exp.ssm.state_size": 128,
            "qwen4exp.ssm.group_count": 16,
            "qwen4exp.ple.layers": (0,),
            "qwen4exp.ple.conv_kernel": 4,
            "qwen4exp.ple.ngram_size": 3,
            "qwen4exp.hyper_connection.count": 4,
        }
        tensors = tuple((f"blk.{layer}.ffn_down.weight", 32) for layer in range(40)) + (("output.weight", 32),)
        write_gguf(path, tensors=tensors, **metadata)

        options = {"gpuLayers": 2}
        estimate = estimate_load_allocation(model, 65_536, options, "GPU")
        host_cache = estimate_load_allocation(model, 65_536, {**options, "offloadKvCache": False}, "GPU")
        self.assertEqual(estimate["kvCacheBytes"], 1_743_880_192)
        self.assertEqual(estimate["gpuBytes"] - host_cache["gpuBytes"], 167_772_160)
        self.assertEqual(host_cache["ramBytes"] - estimate["ramBytes"], 167_772_160)

        quantized = estimate_load_allocation(model, 4097, {**options, "keyCacheType": "q8_0"}, "GPU")
        self.assertEqual(quantized["kvContextTokens"], 4352)
        self.assertEqual(quantized["kvCacheBytes"], 146_235_392)
        _, default_cache, _ = estimate_total_bytes(path.stat().st_size, 65_536, model_path=str(path))
        self.assertEqual(default_cache, estimate["kvCacheBytes"])

    def test_quantized_value_cache_rejects_explicitly_disabled_flash_attention(self) -> None:
        for precision in QUANTIZED_KV_CACHE_TYPES:
            with self.subTest(precision=precision):
                choices = {"valueCacheType": precision}
                with self.assertRaisesRegex(ValueError, "Quantized KV values require Flash Attention"):
                    validate_gguf_load_options({**choices, "flashAttention": "off"}, 4096)
                for flash in ("auto", "on"):
                    options = {**choices, "flashAttention": flash}
                    self.assertEqual(validate_gguf_load_options(options, 4096), options)
                self.assertEqual(validate_gguf_load_options(choices, 4096), choices)

        for precision in ("f32", "f16", "bf16", "f8_e4m3"):
            options = {"flashAttention": "off", "keyCacheType": "q4_0", "valueCacheType": precision}
            self.assertEqual(validate_gguf_load_options(options, 4096), options)


if __name__ == "__main__":
    unittest.main()
