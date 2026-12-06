"""Run Fern's real OpenVINO Qwen4 worker against a small exported test model."""
from __future__ import annotations

import base64
import io
import json
import os
import sys
import tempfile
import threading
import time
from http.server import ThreadingHTTPServer
from importlib.metadata import version
from pathlib import Path
from urllib.error import HTTPError
from urllib.request import Request, urlopen
from uuid import uuid4

from PIL import Image

SCRIPTS = Path(__file__).resolve().parents[3] / "scripts"
sys.path.insert(0, str(SCRIPTS))

import qwen4_openvino
from text_generation_process import TextGenerationProcess, build_text_worker_command
from text_model_registry import inspect_model


def check_desktop_chat(model_dir: Path, profile: Path, env: dict) -> dict:
    os.environ.update({key: env[key] for key in ("FERN_ROOT", "FERN_TEXT_MODEL_ROOT")})
    import api_server as api

    with ThreadingHTTPServer(("127.0.0.1", 0), api.Handler) as server:
        serving = threading.Thread(target=server.serve_forever, daemon=True)
        serving.start()

        def request(route, data=None):
            body = None if data is None else json.dumps(data).encode("utf-8")
            req = Request(f"http://127.0.0.1:{server.server_port}/api/text/{route}", data=body,
                          headers={"Content-Type": "application/json"})
            with urlopen(req, timeout=30) as response:
                return json.load(response)

        def attach(color):
            png = io.BytesIO()
            Image.new("RGB", (128, 128), color).save(png, format="PNG")
            uri = "data:image/png;base64," + base64.b64encode(png.getvalue()).decode("ascii")
            return request("images", {"image": uri})["image"]

        def generate(messages):
            job_id = str(uuid4())
            accepted = request("generate", {
                "jobOnly": True, "requestId": job_id, "threadId": "text-thread-qwen4-copy",
                "modelId": model["id"], "device": "CPU", "contextSize": 4096,
                "temperature": 0, "topP": 0.95, "maxNewTokens": 8, "messages": messages,
            })
            assert accepted["textJob"]["id"] == job_id, accepted
            started = time.monotonic()
            while time.monotonic() - started < 90:
                job = request("job")
                if job["id"] == job_id and job["status"] != "running":
                    return job
                time.sleep(0.15)
            raise TimeoutError("Timed out waiting for a native OpenVINO chat reply.")

        try:
            model = request("models/import", {"path": str(model_dir)})["model"]
            assert model["format"] == qwen4_openvino.FORMAT and model["supportsVision"], model
            good = [attach(color) for color in ("blue", "green", "yellow", "purple")]
            damaged = attach("orange")
            missing = attach("white")
            (profile / "data" / "references" / damaged).write_bytes(b"damaged chat image")
            (profile / "data" / "references" / missing).unlink()
            source_thread = "text-thread-qwen4-original"
            selected = "selected.png"
            api.OUTPUTS.mkdir(parents=True, exist_ok=True)
            Image.new("RGB", (128, 128), "red").save(api.OUTPUTS / selected)
            api.gallery_store.save_image_metadata(selected, {"source": "chat", "threadId": source_thread})
            messages = []
            for image in [*good, damaged, missing]:
                messages.extend([
                    {"role": "user", "content": "Look at this image.", "image": image},
                    {"role": "assistant", "content": "I reviewed it."},
                ])
            messages[-1].update(generatedImage=selected, imageThreadId=source_thread)
            messages.append({"role": "user", "content": "Describe my selected image.",
                             "includedImage": selected, "imageThreadId": source_thread})
            mixed = generate(messages)
            assert mixed["status"] == "complete" and mixed["result"]["outputTokens"] > 0, mixed
            target = mixed["residentModel"]["openvinoTarget"]
            assert mixed["residentModel"]["device"] == "CPU" and target.get("name"), mixed
            assert target["runtimeVersion"].startswith("2027.0.0"), target
            assert mixed["result"]["context"] == {
                "images": 4, "imageNames": [*good[1:], selected],
                "omittedImages": 1, "unavailableImages": 2, "reusedImageName": selected,
            }, mixed
            messages[-1] = {"role": "user", "content": "Describe the earlier images."}
            history_only = generate(messages)
            assert history_only["status"] == "complete" and history_only["result"]["outputTokens"] > 0, history_only
            assert history_only["result"]["context"] == {
                "images": 4, "imageNames": [*good[1:], selected],
                "omittedImages": 1, "unavailableImages": 2,
            }, history_only
            bad_current = generate([{"role": "user", "content": "Look at this image.", "image": damaged}])
            assert bad_current["status"] == "failed" and bad_current["errorCode"] == "invalid-chat-image", bad_current
            follow_up = generate([{"role": "user", "content": "Continue without attachments."}])
            assert follow_up["status"] == "complete" and follow_up["result"]["context"] == {"images": 0, "imageNames": []}, follow_up
            assert "modelReadyMs" not in follow_up["result"]["runtimeTiming"], follow_up
            graph = model_dir / "openvino_language_model.xml"
            original = graph.read_bytes()
            try:
                graph.write_bytes(original[:len(original) // 2])
                status = request("status")
                damaged_model = next(item for item in status["models"] if item["id"] == model["id"])
                assert not damaged_model["installed"] and damaged_model["ownership"] == "linked", damaged_model
                assert "openvino_language_model.xml is not a valid OpenVINO IR" in damaged_model["error"], damaged_model
                try:
                    generate([{"role": "user", "content": "Reply after the model file was damaged."}])
                except HTTPError as error:
                    with error:
                        assert error.code == 400 and json.load(error)["error"] == damaged_model["error"]
                else:
                    raise AssertionError("The API accepted a chat request with a damaged model graph.")
                assert request("job")["id"] == follow_up["id"]
            finally:
                graph.write_bytes(original)
            restored = generate([{"role": "user", "content": "Reply after restoring the linked export."}])
            assert restored["status"] == "complete" and restored["result"]["outputTokens"] > 0, restored
            assert not request("models/unload", {"modelId": model["id"]})["residentModels"]
            return {"reusedImage": mixed, "historyOnly": history_only,
                    "damagedCurrentImage": bad_current, "warmTextAfterError": follow_up,
                    "damagedLinkedModel": damaged_model, "restoredLinkedModel": restored}
        finally:
            server.shutdown()
            serving.join()
            api.MODEL_DECK.close_all()


def main(model_dir: Path, output: Path) -> None:
    model = inspect_model(model_dir)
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
            cold = run("load", {"op": "load"})["runtimeTiming"]
            startup_metrics = ("runtimeSetupMs", "deviceDiscoveryMs", "modelReadyMs")
            assert all(0 <= cold.get(metric, -1) < float("inf") for metric in startup_metrics), cold
            assert worker.resident_model()["backend"] == "openvino"
            first = run("text", {"op": "generate", "messages": [{"role": "user", "content": "Say hello."}]})
            assert first["outputTokens"] > 0 and not any(metric in first["runtimeTiming"] for metric in startup_metrics), first
            assert first["outputTokens"] > 1 and 0 < first["runtimeTiming"].get("decodeTokensPerSecond", -1) < float("inf"), first
            second = run("vision", {"op": "generate", "messages": [
                {"role": "user", "content": "What color is the image?", "imagePath": str(image)},
            ]})
            assert second["outputTokens"] > 0 and second["context"]["imageNames"] == [image.name]
            assert second["outputTokens"] > 1 and 0 < second["runtimeTiming"].get("decodeTokensPerSecond", -1) < float("inf"), second
            residency = worker.residency_revision()
            cancellation = threading.Event()
            stop_started = None
            partial = []

            def stop_after_text(chunk: str) -> None:
                nonlocal stop_started
                if chunk and not cancellation.is_set():
                    partial.append(chunk)
                    stop_started = time.perf_counter()
                    cancellation.set()
                    worker.request_stop(cancellation)

            try:
                worker.generate(
                    model_path=model["path"], device="CPU", command=build_text_worker_command(SCRIPTS, model, "CPU"),
                    request={**request, "op": "generate", "maxNewTokens": 128, "messages": [
                        {"role": "user", "content": "Continue writing a long story about a bridge."},
                    ]}, cwd=profile, env=env, on_token=stop_after_text, on_phase=lambda _phase: None,
                    cancel_event=cancellation,
                )
            except InterruptedError:
                assert stop_started is not None and partial, "Stop should interrupt after receiving real text."
                report["tests"]["stopStreaming"] = {
                    "partialStream": "".join(partial), "stopMs": (time.perf_counter() - stop_started) * 1000,
                    "resident": worker.resident_model(),
                }
                assert worker.resident_model() is not None, "Stop released the OpenVINO pipeline."
            else:
                raise AssertionError("The OpenVINO reply completed after it was stopped.")
            after_stop = run("warmTextAfterStop", {"op": "generate", "messages": [{"role": "user", "content": "Say hello again."}]})
            assert after_stop["outputTokens"] > 0 and "modelReadyMs" not in after_stop["runtimeTiming"], after_stop
            assert worker.residency_revision() == residency, "The follow-up loaded a different resident pipeline."
            worker.unload(model["id"])
            assert worker.resident_model() is None
            report["desktopChat"] = check_desktop_chat(model_dir, profile, env)
            assert version("openvino") == report["baseOpenVINO"] == "2026.5.0"
            report["complete"] = True
            output.write_text(json.dumps(report, indent=2), encoding="utf-8")
        finally:
            worker.close()


if __name__ == "__main__":
    sys.stdout.reconfigure(encoding="utf-8")
    main(*(Path(arg).resolve() for arg in sys.argv[1:]))
