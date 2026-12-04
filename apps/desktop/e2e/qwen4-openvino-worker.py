"""Run Fern's real OpenVINO Qwen4 worker against a small exported test model."""
from __future__ import annotations

import json
import os
import sys
import tempfile
from importlib.metadata import version
from pathlib import Path

from PIL import Image

SCRIPTS = Path(__file__).resolve().parents[3] / "scripts"
sys.path.insert(0, str(SCRIPTS))

import qwen4_openvino
from text_generation_process import TextGenerationProcess, build_text_worker_command
from text_model_registry import inspect_model


def main(model_dir: Path, output: Path) -> None:
    model = inspect_model(model_dir, validate_ir=True)
    assert model["format"] == qwen4_openvino.FORMAT and model["supportsVision"]
    report = {
        "platform": sys.platform,
        "sourceRevision": os.environ.get("GITHUB_SHA"),
        "baseOpenVINO": version("openvino"),
        "previewRevision": qwen4_openvino.RUNTIME_REVISION,
        "tests": {},
    }
    worker = TextGenerationProcess()
    with tempfile.TemporaryDirectory(prefix="fern-qwen4-openvino-smoke-") as directory:
        profile = Path(directory).resolve()
        image = profile / "red.png"
        Image.new("RGB", (128, 128), "red").save(image)
        request = {
            "modelId": model["id"], "contextSize": 4096,
            "temperature": 0, "topP": 0.95, "maxNewTokens": 8,
        }
        env = {
            **os.environ, "FERN_ROOT": str(profile), "FERN_TEXT_MODEL_ROOT": str(profile / "models"),
            "PYTHONUTF8": "1", "PYTHONIOENCODING": "utf-8",
        }

        def run(section: str, payload: dict) -> dict:
            tokens = []
            phases = []

            def record_phase(value: str) -> None:
                phases.append(value)
                print(value, flush=True)

            try:
                result = worker.generate(
                    model_path=model["path"], device="CPU",
                    command=build_text_worker_command(SCRIPTS, model, "CPU"),
                    request={**request, **payload}, cwd=profile, env=env,
                    on_token=tokens.append, on_phase=record_phase,
                )
                report["tests"][section] = {"result": result, "stream": "".join(tokens), "phases": phases}
                return result
            finally:
                output.write_text(json.dumps(report, indent=2), encoding="utf-8")

        try:
            run("load", {"op": "load"})
            assert worker.resident_model()["backend"] == "openvino"
            first = run("text", {"op": "generate", "messages": [{"role": "user", "content": "Say hello."}]})
            assert first["outputTokens"] > 0 and first["runtimeTiming"].get("modelReadyMs") is None
            second = run("vision", {"op": "generate", "messages": [
                {"role": "user", "content": "What color is the image?", "imagePath": str(image)},
            ]})
            assert second["outputTokens"] > 0 and second["context"]["imageNames"] == [image.name]
            worker.unload(model["id"])
            assert worker.resident_model() is None
            assert version("openvino") == report["baseOpenVINO"] == "2026.5.0"
            report["complete"] = True
            output.write_text(json.dumps(report, indent=2), encoding="utf-8")
        finally:
            worker.close()


if __name__ == "__main__":
    sys.stdout.reconfigure(encoding="utf-8")
    main(*(Path(arg).resolve() for arg in sys.argv[1:]))
