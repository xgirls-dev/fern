"""Compare compact GGUF vision models through Fern's actual llama.cpp engine."""
from __future__ import annotations

import argparse
import hashlib
import json
import platform
import subprocess
import sys
import tempfile
import time
from pathlib import Path
from statistics import median

import psutil
from PIL import Image, ImageDraw, ImageFont

REPO = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(REPO / "scripts"))
from gguf_runtime import GGUFServer, ensure_runtime
from text_model_download import download_file

MODELS = {
    "smolvlm": {
        "repo": "ggml-org/SmolVLM-256M-Instruct-GGUF",
        "revision": "b9e4379657e1450d04d02eec8e345667265b0a00",
        "files": (
            ("SmolVLM-256M-Instruct-Q8_0.gguf", 175_054_528,
             "2a31195d3769c0b0fd0a4906201666108834848db768af11de1d2cef7cd35e65"),
            ("mmproj-SmolVLM-256M-Instruct-Q8_0.gguf", 103_769_856,
             "7e943f7c53f0382a6fc41b6ee0c2def63ba4fded9ab8ed039cc9e2ab905e0edd"),
        ),
    },
    "qwen3-vl": {
        "repo": "Qwen/Qwen3-VL-2B-Instruct-GGUF",
        "revision": "52d6c8ffea26cc873ac5ad116f8631268d7eb503",
        "files": (
            ("Qwen3VL-2B-Instruct-Q4_K_M.gguf", 1_107_409_952,
             "089d75c52f4b7ffc56ba998ffc50aae89fcafc755f9e7208aacca281dca6c2ae"),
            ("mmproj-Qwen3VL-2B-Instruct-Q8_0.gguf", 445_053_216,
             "f9a68fabba69c3b81e153367b2c7521030b0fa8bb0de400c9599c8e6725f9c82"),
        ),
    },
}
CONTEXT_SIZE = 4096
SETTINGS = {"temperature": 0, "topP": 0.95, "seed": 42, "maxNewTokens": 12}
NUMERALS = {"two": "2", "three": "3", "four": "4"}
SIZE = (192, 192)


def cases():
    for color in ("red", "blue", "green", "yellow"):
        yield f"color-{color}", Image.new("RGB", SIZE, color), "What color fills the image? Answer with one color.", color
    for shape in ("circle", "square"):
        image = Image.new("RGB", SIZE, "white")
        painter = ImageDraw.Draw(image)
        if shape == "circle":
            painter.ellipse((33, 33, 159, 159), fill="navy")
        else:
            painter.rectangle((38, 38, 154, 154), fill="red")
        yield f"shape-{shape}", image, "Is the shape a circle or a square? Answer in one word.", shape
    for count in (2, 3, 4):
        image = Image.new("RGB", SIZE, "white")
        painter = ImageDraw.Draw(image)
        for index in range(count):
            x, y = 15 + index % 2 * 95, 15 + index // 2 * 95
            painter.ellipse((x, y, x + 48, y + 48), fill="blue")
        yield f"count-{count}", image, "How many blue dots are in the image? Answer with a number.", str(count)
    for side in ("left", "right"):
        image = Image.new("RGB", SIZE, "white")
        painter = ImageDraw.Draw(image)
        red, blue = (17, 111) if side == "left" else (111, 17)
        painter.rectangle((red, 67, red + 60, 127), fill="red")
        painter.ellipse((blue, 67, blue + 60, 127), fill="blue")
        yield f"position-{side}", image, "Is the red square on the left or right? Answer with one word.", side
    font = ImageFont.load_default(size=53)
    for text in ("STOP", "OPEN"):
        image = Image.new("RGB", SIZE, "white")
        ImageDraw.Draw(image).text((96, 96), text, font=font, fill="black", anchor="mm")
        yield f"ocr-{text.lower()}", image, "What word is written in the image? Copy only the word.", text.lower()


def prepare_files(spec, weights):
    paths = []
    for name, length, digest in spec["files"]:
        path = weights / name
        url = f"https://huggingface.co/{spec['repo']}/resolve/{spec['revision']}/{name}"
        download_file(url, path, {"path": name, "size": length, "algorithm": "sha256", "digest": digest}, print)
        paths.append(path)
    return paths


def compare(args):
    args.output.parent.mkdir(parents=True, exist_ok=True)
    report = {
        "sourceRevision": subprocess.check_output(["git", "rev-parse", "HEAD"], cwd=REPO, text=True).strip(),
        "platform": platform.platform(),
        "processor": platform.processor(),
        "logicalCpus": psutil.cpu_count(),
        "memoryBytes": psutil.virtual_memory().total,
        "configuration": {**SETTINGS, "contextSize": CONTEXT_SIZE, "backend": args.backend},
        "models": {},
    }

    def save():
        args.output.write_text(json.dumps(report, indent=2) + "\n", encoding="utf-8")

    with tempfile.TemporaryDirectory(prefix="fern-compact-vision-") as temporary:
        root = Path(temporary).resolve()
        executable = ensure_runtime(root / "runtime", args.backend, print)
        report["runtimeVersion"] = subprocess.check_output(
            [str(executable), "--version"], cwd=executable.parent, stderr=subprocess.STDOUT, text=True,
        ).strip()
        fixtures = []
        for name, image, prompt, expected in cases():
            path = root / f"{name}.png"
            image.save(path)
            fixtures.append((name, path, prompt, expected, hashlib.sha256(path.read_bytes()).hexdigest()))
        for model_id in args.model or MODELS:
            spec = MODELS[model_id]
            row = report["models"][model_id] = {
                **spec, "bytes": sum(file[1] for file in spec["files"]), "cases": [],
            }
            save()
            model, projector = prepare_files(spec, args.weights or root)
            started = time.monotonic()
            engine = GGUFServer(executable, model, projector, "CPU" if args.backend == "cpu" else "GPU",
                                args.backend, CONTEXT_SIZE, gpu_projector=args.backend == "metal")
            try:
                row["startupMs"] = 1000 * (time.monotonic() - started)
                row["startupTiming"] = engine.startup_timing
                row["modelPlacement"] = engine.model_placement
                row["projectorDevice"] = "GPU" if engine.gpu_projector else "CPU"
                process = psutil.Process(engine.process.pid)
                for name, path, prompt, expected, image_hash in fixtures:
                    started = time.monotonic()
                    result = engine.generate({
                        **SETTINGS, "messages": [{"role": "user", "content": prompt, "imagePath": str(path)}],
                    }, lambda event: None)
                    wall_ms = 1000 * (time.monotonic() - started)
                    if result["context"]["imageNames"] != [path.name] or not result["outputTokens"]:
                        raise RuntimeError(f"{model_id} did not complete {name} with the intended image.")
                    answer = result["text"].strip()
                    normalized = answer.casefold().strip(" .!?`\"'*:;,")
                    row["cases"].append({
                        "name": name, "imageSha256": image_hash, "prompt": prompt, "expected": expected, "answer": answer,
                        "correct": NUMERALS.get(normalized, normalized) == expected, "wallMs": wall_ms,
                        "inputTokens": result["inputTokens"], "outputTokens": result["outputTokens"],
                        "timing": result["runtimeTiming"], "rssBytesAfterReply": process.memory_info().rss,
                    })
                    save()
                    print(f"{model_id} {name} {answer!r} in {wall_ms:.0f} ms", flush=True)
                row["summary"] = {
                    "correct": sum(case["correct"] for case in row["cases"]), "total": len(fixtures),
                    "firstReplyMs": row["cases"][0]["wallMs"],
                    "medianWarmReplyMs": median(case["wallMs"] for case in row["cases"][1:]),
                    "maxRssBytesAfterReply": max(case["rssBytesAfterReply"] for case in row["cases"]),
                }
                save()
            finally:
                engine.close()


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--model", action="append", choices=MODELS, help="Model to test. Default runs both.")
    parser.add_argument("--backend", choices=["cpu", "vulkan", "metal"], default="cpu")
    parser.add_argument("--output", type=Path, default=REPO / "artifacts/compact-vision/benchmark.json")
    parser.add_argument("--weights", type=Path, help="Reuse verified files in this directory.")
    compare(parser.parse_args())
