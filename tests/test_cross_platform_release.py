"""Cross-platform release readiness tests for macOS arm64, Ubuntu/Mint Linux, Omarchy, and Windows."""
from __future__ import annotations

import ast
import json
import pathlib
import subprocess
import sys
import tempfile
import unittest
from unittest.mock import patch

REPO_ROOT = pathlib.Path(__file__).resolve().parents[1]
SCRIPTS_DIR = REPO_ROOT / "scripts"
if str(SCRIPTS_DIR) not in sys.path:
    sys.path.insert(0, str(SCRIPTS_DIR))

import hardware_inventory  # noqa: E402
import intel_media  # noqa: E402
import text_generation_worker  # noqa: E402


class CrossPlatformReleaseAuditTests(unittest.TestCase):
    @unittest.skipUnless(intel_media.supported(), "Requires native Windows x64 device discovery")
    def test_windows_without_an_intel_adapter_explains_unavailable_vulkan(self) -> None:
        import api_server

        adapters = hardware_inventory.probe_hardware()["gpus"]
        if any(adapter["vendor"] == "intel" for adapter in adapters):
            self.skipTest("An Intel adapter is present on this machine")
        with tempfile.TemporaryDirectory() as directory:
            worker = intel_media.IntelMedia(pathlib.Path(directory))
            status = worker.status(intel_media.VIDEO_ID, "AUTO", wait_for_device=True)
            self.assertTrue(status["platformSupported"])
            self.assertFalse(status["runtimeReady"])
            self.assertFalse(status["adapters"][0]["available"])
            self.assertEqual(status["setupUnavailableReason"], intel_media.VULKAN_NOTE)
            installed_model = {"id": intel_media.Z_IMAGE_ID, "label": "Z-Image Turbo", "installed": True}
            with (
                patch.object(api_server, "INTEL_MEDIA", worker),
                patch.object(api_server.MODEL_MANAGER, "snapshot", return_value=[installed_model]),
                patch.object(api_server.custom_image_registry.MODEL_REGISTRY, "snapshot", return_value=[]),
                patch.object(api_server, "qwen_turbo_model_ready", return_value=False),
            ):
                models, unavailable = api_server.chat_image_catalog()
            self.assertEqual(models, [])
            self.assertEqual(unavailable, {intel_media.Z_IMAGE_ID: intel_media.VULKAN_NOTE})

    def test_packaged_ltx_verifier_rejects_truncated_and_changed_binaries(self) -> None:
        with tempfile.TemporaryDirectory() as directory:
            root = pathlib.Path(directory)
            built, packaged = root / "compiled payload", root / "packaged payload"
            for folder in (built, packaged):
                folder.mkdir()
                names = (
                    "sd-cli.exe", "sd-server.exe", "stable-diffusion.dll",
                    "ggml-vulkan.dll", "webm.dll", "ggml.txt", "stable-diffusion.cpp.txt",
                )
                for name in names:
                    (folder / name).write_bytes(b"LTX runtime")
                (folder / "files.json").write_text(json.dumps(dict.fromkeys(names, 11)), encoding="utf-8")
            command = [
                sys.executable, str(SCRIPTS_DIR / "build-ltx-runtime.py"), str(built),
                "--verify-packaged", str(packaged),
            ]
            subprocess.run(command, capture_output=True, check=True)
            library = packaged / "stable-diffusion.dll"
            for altered in (b"LTX changed", b"LTX"):
                with self.subTest(altered=altered):
                    library.write_bytes(altered)
                    failure = subprocess.run(command, capture_output=True, text=True)
                    self.assertNotEqual(failure.returncode, 0)
                    self.assertIn("differs from the build: stable-diffusion.dll", failure.stderr)
            library.unlink()
            failure = subprocess.run(command, capture_output=True, text=True)
            self.assertNotEqual(failure.returncode, 0)
            self.assertIn("file is missing: stable-diffusion.dll", failure.stderr)

    def test_new_backend_scripts_have_macos_safe_top_level_imports(self) -> None:
        stdlib = set(sys.stdlib_module_names)
        local_mods = {p.stem for p in SCRIPTS_DIR.glob("*.py")}
        mac_packages = {"PIL"}
        for line in (SCRIPTS_DIR / "requirements-macos.txt").read_text(encoding="utf-8").splitlines():
            line = line.strip()
            if line and not line.startswith("#"):
                mac_packages.add(line.split("==")[0].lower().replace("-", "_"))

        new_scripts = [
            "api_routes_dev.py", "api_routes_ext.py", "api_routes_media.py",
            "arena_runner.py", "fern_cli.py", "fern_mcp_server.py",
            "hardware_inventory.py", "hf_model_hub.py", "local_ai_server.py",
            "local_embeddings.py", "mcp_agent_loop.py", "mcp_hub.py",
            "memory_budget.py", "mlx_runtime.py", "model_deck.py",
            "project_workspace.py", "stt_runtime.py", "web_grounding.py",
        ]
        for filename in new_scripts:
            tree = ast.parse((SCRIPTS_DIR / filename).read_text(encoding="utf-8"))
            for node in tree.body:
                names: list[str] = []
                if isinstance(node, ast.Import):
                    names = [alias.name.split(".")[0] for alias in node.names]
                elif isinstance(node, ast.ImportFrom) and node.module:
                    names = [node.module.split(".")[0]]
                for mod in names:
                    if mod in stdlib or mod in local_mods:
                        continue
                    self.assertIn(
                        mod.lower(),
                        {pkg.lower() for pkg in mac_packages},
                        f"{filename} has top-level import {mod!r} missing from requirements-macos.txt",
                    )

    def test_apple_silicon_mac_studio_256gb_budget(self) -> None:
        gb = 1024 ** 3
        with (
            patch.object(hardware_inventory.sys, "platform", "darwin"),
            patch.object(hardware_inventory.platform, "machine", return_value="arm64"),
            patch.object(hardware_inventory.subprocess, "run") as mock_run,
        ):
            mock_run.return_value.returncode = 0
            mock_run.return_value.stdout = "Apple M3 Ultra\n"
            gpus = hardware_inventory._probe_apple_gpu(256 * gb, 220 * gb)
            self.assertEqual(len(gpus), 1)
            gpu = gpus[0]
            self.assertEqual(gpu["vendor"], "apple")
            self.assertEqual(gpu["deviceType"], "APPLE_GPU")
            self.assertEqual(gpu["name"], "Apple M3 Ultra")
            self.assertEqual(gpu["totalMemoryBytes"], int(256 * gb * 0.75))
            self.assertEqual(gpu["backends"], ["metal", "mlx"])

    def test_linux_vulkan_probe_detects_amd_vega_and_skips_llvmpipe(self) -> None:
        gb = 1024 ** 3
        fake_heaps = {
            "amd radeon rx vega 64 (radv vega10)": 8 * gb,
            "llvmpipe (llvm 18.1.3, 256 bits)": 16 * gb,
        }
        with (
            patch.object(hardware_inventory.sys, "platform", "linux"),
            patch.object(hardware_inventory, "_probe_vulkan_heaps", return_value=fake_heaps),
        ):
            gpus = hardware_inventory._probe_linux_vulkan_gpus()
            self.assertEqual(len(gpus), 1)
            self.assertEqual(gpus[0]["vendor"], "amd")
            self.assertEqual(gpus[0]["deviceType"], "AMD_GPU")
            self.assertEqual(gpus[0]["backends"], ["vulkan"])
            self.assertEqual(gpus[0]["dedicatedBytes"], 8 * gb)

    def test_prefers_vulkan_for_nvidia_and_amd_but_not_apple_or_intel(self) -> None:
        with patch.object(text_generation_worker.sys, "platform", "linux"):
            with patch.object(
                hardware_inventory,
                "probe_hardware",
                return_value={"primaryGpu": {"vendor": "nvidia", "name": "NVIDIA GeForce RTX 3090"}},
            ):
                self.assertTrue(text_generation_worker._prefers_vulkan_for_non_intel_gpu())
            with patch.object(
                hardware_inventory,
                "probe_hardware",
                return_value={"primaryGpu": {"vendor": "amd", "name": "AMD Radeon RX Vega 64"}},
            ):
                self.assertTrue(text_generation_worker._prefers_vulkan_for_non_intel_gpu())
            with patch.object(
                hardware_inventory,
                "probe_hardware",
                return_value={"primaryGpu": {"vendor": "intel", "name": "Intel Arc B390"}},
            ):
                self.assertFalse(text_generation_worker._prefers_vulkan_for_non_intel_gpu())
        with patch.object(text_generation_worker.sys, "platform", "darwin"):
            self.assertFalse(text_generation_worker._prefers_vulkan_for_non_intel_gpu())

    def test_release_workflow_declares_all_four_platform_targets(self) -> None:
        import yaml  # PyYAML is bundled in release requirements

        workflow = yaml.safe_load((REPO_ROOT / ".github" / "workflows" / "release.yml").read_text(encoding="utf-8"))
        jobs = workflow.get("jobs", {})
        packages = {
            "windows-installer": "fern-windows",
            "omarchy-package": "fern-omarchy",
            "linux-appimage-package": "fern-linux-appimage",
            "macos-arm64-package": "fern-macos-arm64",
        }
        for job_name, artifact_name in packages.items():
            with self.subTest(job=job_name):
                self.assertIn(job_name, jobs)
                job = jobs[job_name]
                checkout = next(step for step in job["steps"] if step.get("uses", "").startswith("actions/checkout@"))
                self.assertEqual(checkout["with"]["ref"], "${{ needs.prepare.outputs.source }}")
                uploads = [step for step in job["steps"] if step.get("uses", "").startswith("actions/upload-artifact@")]
                self.assertIn(artifact_name, {step["with"]["name"] for step in uploads})
                proof = next(step for step in uploads if step["with"]["name"].startswith("model-recovery-"))
                self.assertIn("needs.prepare.outputs.mode == 'verify'", proof["if"])
                recovery = next(step for step in job["steps"] if "apps/desktop/e2e/model-recovery.mjs" in step.get("run", ""))
                self.assertIn("FERN_E2E_PACKAGE_FILE", recovery["run"])
                self.assertEqual(recovery["env"]["FERN_E2E_SOURCE_REVISION"], checkout["with"]["ref"])
                if job_name == "omarchy-package":
                    self.assertIn('-e FERN_E2E_SOURCE_REVISION', recovery["run"])
                    self.assertIn('FERN_E2E_SOURCE_REVISION="$FERN_E2E_SOURCE_REVISION"', recovery["run"])
                if job_name == "macos-arm64-package":
                    self.assertIn('ditto -x -k "${preview[0]}" "$extract_dir"', recovery["run"])
                    self.assertIn('FERN_E2E_EXECUTABLE="$extract_dir/Fern.app/Contents/MacOS/Fern"', recovery["run"])
        publisher = jobs["publish-packages"]
        self.assertEqual(set(publisher["needs"]), {"prepare", *packages})
        self.assertIn("needs.prepare.outputs.mode != 'verify'", publisher["if"])
        self.assertEqual(jobs["publish-tested-release"]["concurrency"]["group"], publisher["concurrency"]["group"])
        mac_build = next(step for step in jobs["macos-arm64-package"]["steps"] if step.get("run") == "npm run package:macos")
        mac_env = mac_build.get("env", {})
        self.assertEqual(mac_env.get("FERN_MAC_PRECOMPILE_GGUF"), True)

    def test_release_workflow_main_verification_marker_keeps_the_publication_guard(self) -> None:
        import yaml

        workflow = yaml.safe_load((REPO_ROOT / ".github" / "workflows" / "release.yml").read_text(encoding="utf-8"))
        jobs = workflow["jobs"]
        prepare = jobs["prepare"]
        marker = "(github.ref == 'refs/heads/main' && contains(github.event.head_commit.message, '[verify-packages]'))"
        self.assertIn(marker, prepare["if"])
        plan = next(step for step in prepare["steps"] if step.get("id") == "plan")
        self.assertEqual(plan["env"]["VERIFY_ONLY"], "${{ inputs.verify_only || " + marker + " }}")
        self.assertEqual(plan["env"]["GH_TOKEN"], "${{ !(inputs.verify_only || " + marker + ") && github.token || '' }}")
        self.assertIn("needs.prepare.outputs.mode != 'verify'", jobs["publish-packages"]["if"])
        self.assertIn("needs.prepare.outputs.mode == 'tested'", jobs["publish-tested-release"]["if"])


if __name__ == "__main__":
    unittest.main()
