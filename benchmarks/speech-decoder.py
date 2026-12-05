"""Compare shorter decoder inputs against Fern's current 325-frame padding."""
from __future__ import annotations

import argparse
import json
import os
import platform
import sys
import tempfile
import time
from pathlib import Path
from statistics import median

import numpy as np
import openvino as ov

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "scripts"))
from tts_model_download import catalog_spec, download_file


TRACE_FRAMES = 325
TRIM_SAMPLES = 555  # Matches the existing decoder's crop at each chunk boundary.
CASES = ((12, 64), (53, 64), (110, 128), (220, 256), (300, 325))
DECODER = "speech_tokenizer/openvino_speech_tokenizer_decoder_model"


def prepare_decoder(directory: Path) -> tuple[Path, dict, dict]:
    spec = catalog_spec("custom-0.6b")
    names = {"speech_tokenizer/config.json", DECODER + ".xml", DECODER + ".bin"}
    for file in spec["files"]:
        if file["path"] in names:
            url = f"https://huggingface.co/{spec['repo']}/resolve/{spec['revision']}/{file['path']}"
            download_file(url, directory / file["path"], file, lambda _progress: None)
    config = json.loads((directory / "speech_tokenizer/config.json").read_text(encoding="utf-8"))
    return directory / (DECODER + ".xml"), spec, config


def compile_decoder(core: ov.Core, model: Path, device: str, frames: int, quantizers: int):
    start = time.perf_counter()
    graph = core.read_model(model)
    if device == "GPU":
        graph.reshape({graph.input("audio_codes"): [1, frames, quantizers]})
    return core.compile_model(graph, device), (time.perf_counter() - start) * 1000


def measure(decoder, codes: np.ndarray, input_frames: int, output_samples: int) -> tuple[np.ndarray, float]:
    padded = np.zeros((1, input_frames, codes.shape[2]), dtype=np.int64)
    padded[:, :codes.shape[1], :] = codes
    start = time.perf_counter()
    samples = decoder({"audio_codes": padded})[0].ravel()[:output_samples].copy()
    elapsed_ms = (time.perf_counter() - start) * 1000
    assert len(samples) == output_samples and np.isfinite(samples).all()
    return samples, elapsed_ms


def compare(model: Path, config: dict, device: str, rounds: int, report: dict, output: Path) -> None:
    core = ov.Core()
    report["deviceName"] = str(core.get_property(device, "FULL_DEVICE_NAME"))
    decoder_config = config["decoder_config"]
    quantizers = decoder_config["num_quantizers"]
    codebook_size = decoder_config["codebook_size"]
    baseline, compile_ms = compile_decoder(core, model, device, TRACE_FRAMES, quantizers)
    report["baselineCompileMs"] = compile_ms
    rng = np.random.default_rng(42)

    for frames, shorter_frames in CASES:
        print(f"Testing {frames} valid frames padded to {TRACE_FRAMES} or {shorter_frames} on {device}.", flush=True)
        codes = rng.integers(0, codebook_size, size=(1, frames, quantizers), dtype=np.int64)
        samples = frames * config["decode_upsample_rate"] - TRIM_SAMPLES
        row = {"validFrames": frames, "candidateFrames": shorter_frames, "samples": samples}
        report["cases"].append(row)
        try:
            baseline_audio, row["baselineFirstMs"] = measure(baseline, codes, TRACE_FRAMES, samples)
            row["baselineWarmMs"] = []
            if shorter_frames == TRACE_FRAMES:
                # Measure a full chunk as a control. The proposed padding leaves it intact.
                for _ in range(rounds):
                    _, elapsed_ms = measure(baseline, codes, TRACE_FRAMES, samples)
                    row["baselineWarmMs"].append(elapsed_ms)
                continue
            decoder = baseline
            if device == "GPU":
                decoder, row["candidateCompileMs"] = compile_decoder(core, model, device, shorter_frames, quantizers)
            candidate_audio, row["candidateFirstMs"] = measure(decoder, codes, shorter_frames, samples)
            error = baseline_audio.astype(np.float64) - candidate_audio
            row.update(
                identical=bool(np.array_equal(baseline_audio, candidate_audio)),
                maxAbsError=float(np.max(np.abs(error))),
                rmsError=float(np.sqrt(np.mean(error**2))),
                baselinePeak=float(np.max(np.abs(baseline_audio))),
                candidateWarmMs=[],
            )
            for index in range(rounds):
                pairs = [
                    ("baselineWarmMs", baseline, TRACE_FRAMES),
                    ("candidateWarmMs", decoder, shorter_frames),
                ]
                for label, compiled, width in (reversed(pairs) if index % 2 else pairs):
                    _, elapsed_ms = measure(compiled, codes, width, samples)
                    row[label].append(elapsed_ms)
            row["medianSpeedup"] = median(row["baselineWarmMs"]) / median(row["candidateWarmMs"])
        except (RuntimeError, AssertionError) as error:
            row["error"] = str(error)
        finally:
            output.write_text(json.dumps(report, indent=2) + "\n", encoding="utf-8")


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("receipt", type=Path)
    parser.add_argument("--device", choices=("CPU", "GPU"), default="CPU")
    args = parser.parse_args()
    args.receipt.parent.mkdir(parents=True, exist_ok=True)
    with tempfile.TemporaryDirectory(prefix="fern-speech-decoder-") as directory:
        model, spec, config = prepare_decoder(Path(directory))
        report = {
            "sourceRevision": os.environ.get("GITHUB_SHA"), "platform": sys.platform, "host": platform.platform(),
            "runtime": ov.get_version(), "device": args.device, "modelRepo": spec["repo"], "modelRevision": spec["revision"],
            "baselineFrames": TRACE_FRAMES, "input": "deterministic valid codebook indices", "cases": [],
        }
        compare(model, config, args.device, 3, report, args.receipt)
        assert all("baselineFirstMs" in case for case in report["cases"]), "The production padding failed."


if __name__ == "__main__":
    main()
