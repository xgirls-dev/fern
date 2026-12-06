"""Identify which reference waveform shapes the pinned Speech encoder accepts."""

import argparse
import hashlib
import json
from pathlib import Path
import time

import numpy as np
import openvino as ov
import soundfile as sf


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("tokenizer", type=Path)
    parser.add_argument("reference", type=Path)
    parser.add_argument("receipt", type=Path)
    args = parser.parse_args()

    encoder = args.tokenizer / "openvino_speech_tokenizer_encoder_model.xml"
    config = json.loads((args.tokenizer / "config.json").read_text(encoding="utf-8"))
    waveform, sample_rate = sf.read(args.reference, dtype="float32")
    assert waveform.ndim == 1 and sample_rate == config["input_sample_rate"]
    hop = config["encode_downsample_rate"]
    aligned = np.pad(waveform, (0, -len(waveform) % hop))
    core = ov.Core()
    report = {"device": str(core.get_property("CPU", "FULL_DEVICE_NAME")), "runtime": ov.get_version(),
              "encoderSha256": hashlib.sha256(encoder.read_bytes()).hexdigest(), "sampleRate": sample_rate,
              "referenceSamples": len(waveform), "hop": hop, "cases": []}

    def record():
        args.receipt.write_text(json.dumps(report, indent=2) + "\n", encoding="utf-8")

    inputs = {"reference": waveform, "aligned": aligned, "trace": waveform[:24_000]}
    samples_by_mode = {}
    for shape in ("dynamic", "static"):
        for name, samples in inputs.items():
            row = {"shape": shape, "input": name, "samples": len(samples)}
            report["cases"].append(row)
            record()
            try:
                graph = core.read_model(encoder)
                if shape == "static":
                    graph.reshape({graph.input("input_values"): [1, 1, len(samples)]})
                start = time.perf_counter()
                model = core.compile_model(graph, "CPU")
                row["compileMs"] = (time.perf_counter() - start) * 1_000
                start = time.perf_counter()
                codes = model({"input_values": samples.reshape(1, 1, -1)})[0]
                row.update(inferenceMs=(time.perf_counter() - start) * 1_000, outputShape=list(codes.shape),
                           codesSha256=hashlib.sha256(codes.tobytes()).hexdigest())
                samples_by_mode[(shape, name)] = codes.copy()
            except RuntimeError as error:
                row["error"] = str(error)
            record()

    for shape in ("dynamic", "static"):
        raw = samples_by_mode.get((shape, "reference"))
        padded = samples_by_mode.get((shape, "aligned"))
        if raw is not None and padded is not None:
            report[f"{shape}AlignedMatchesReference"] = bool(np.array_equal(raw, padded[..., :raw.shape[-1]]))
    record()


if __name__ == "__main__":
    main()
