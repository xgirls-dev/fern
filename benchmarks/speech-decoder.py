"""Compare shorter decoder inputs against Fern's current 325-frame padding."""
from __future__ import annotations

import argparse
import gc
import json
import os
import platform
import sys
import tempfile
import time
from collections import defaultdict
from pathlib import Path
from statistics import median

import numpy as np
import openvino as ov

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "scripts"))
from tts_model_download import catalog_spec, digest, download_file, install_model


TRACE_FRAMES = 325
SHORT_TRACE_FRAMES = 64
TRIM_SAMPLES = 555  # Matches the existing decoder's crop at each chunk boundary.
CASES = ((12, 64), (53, 64), (110, 128), (220, 256), (300, 325))
DECODER = "speech_tokenizer/openvino_speech_tokenizer_decoder_model"
SOURCE_MODEL = "Qwen/Qwen3-TTS-12Hz-0.6B-CustomVoice"
SOURCE_REVISION = "85e237c12c027371202489a0ec509ded67b5e4b5"
SOURCE_TOKENIZER_SHA256 = "836b7b357f5ea43e889936a3709af68dfe3751881acefe4ecf0dbd30ba571258"


def prepare_decoder(directory: Path, spec: dict) -> tuple[Path, dict]:
    names = {"speech_tokenizer/config.json", DECODER + ".xml", DECODER + ".bin"}
    for file in spec["files"]:
        if file["path"] in names:
            url = f"https://huggingface.co/{spec['repo']}/resolve/{spec['revision']}/{file['path']}"
            download_file(url, directory / file["path"], file, lambda _progress: None)
    config = json.loads((directory / "speech_tokenizer/config.json").read_text(encoding="utf-8"))
    return directory / (DECODER + ".xml"), config


def compile_decoder(
    core: ov.Core, model: Path, device: str, frames: int, quantizers: int,
    *, static: bool = False, config: dict | None = None, omit_trace_padding: bool = False,
):
    start = time.perf_counter()
    graph = core.read_model(model)
    if omit_trace_padding:
        remove_traced_right_padding(graph)
    if device == "GPU" or static:
        graph.reshape({graph.input("audio_codes"): [1, frames, quantizers]})
    return core.compile_model(graph, device, config or {}), (time.perf_counter() - start) * 1000


def remove_traced_right_padding(graph: ov.Model) -> None:
    """Benchmark-only rewrite for the pinned installed Speech decoder."""
    from openvino.opset13 import constant

    pads = [node for node in graph.get_ops() if node.get_type_name() == "Pad"]
    assert len(pads) == 29, "Unexpected number of Pad operators in the shipped decoder."
    right_pad_path = ((2, "Concat"), (1, "Squeeze"), (0, "Split"), (0, "Reshape"),
                      (0, "Concat"), (1, "Unsqueeze"), (0, "Subtract"))
    for pad in pads:
        name = pad.get_friendly_name()
        assert name.startswith("__module.decoder.") and pad.input_value(0).get_partial_shape().rank.get_length() == 3, name
        consumers = [port.get_node() for port in pad.output(0).get_target_inputs()]
        assert len(consumers) == 1, name
        conv = consumers[0]
        assert conv.get_type_name() in {"Convolution", "GroupConvolution"}, name
        assert list(conv.get_attributes()["strides"]) == [1], name
        expression = pad
        for index, kind in right_pad_path:
            expression = expression.input_value(index).get_node()
            assert expression.get_type_name() == kind, (name, kind, expression.get_type_name())
        assert expression.input_value(0).get_node().get_type_name() == "Constant", name
        length = expression.input_value(1).get_node()
        if length.get_type_name() == "Squeeze":
            length = length.input_value(0).get_node()
        assert length.get_type_name() == "Gather" and length.input_value(0).get_node().get_type_name() == "ShapeOf", name

    # For stride-one convolution, the existing causal left padding is sufficient.
    zeros = constant(np.zeros(3, dtype=np.int64))
    for pad in pads:
        pad.input(2).replace_source_output(zeros.output(0))
    graph.validate_nodes_and_infer_types()


def pad_codes(codes: np.ndarray, input_frames: int) -> np.ndarray:
    padded = np.zeros((1, input_frames, codes.shape[2]), dtype=np.int64)
    padded[:, :codes.shape[1], :] = codes
    return padded


def measure(decoder, codes: np.ndarray, input_frames: int, output_samples: int | None = None) -> tuple[np.ndarray, float]:
    padded = pad_codes(codes, input_frames)
    start = time.perf_counter()
    samples = decoder({"audio_codes": padded})[0].ravel()[:output_samples].copy()
    elapsed_ms = (time.perf_counter() - start) * 1000
    assert len(samples) > 0 and (output_samples is None or len(samples) == output_samples) and np.isfinite(samples).all()
    return samples, elapsed_ms


def waveform_difference(reference: np.ndarray, candidate: np.ndarray) -> dict:
    assert reference.shape == candidate.shape and reference.size
    error = reference.astype(np.float64) - candidate
    return {"identical": bool(np.array_equal(reference, candidate)), "maxAbsError": float(np.max(np.abs(error))),
            "rmsError": float(np.sqrt(np.mean(error**2))), "baselinePeak": float(np.max(np.abs(reference)))}


def describe_audio_difference(reference: np.ndarray, candidate: np.ndarray, sample_rate: int) -> dict:
    metrics = waveform_difference(reference, candidate)
    error = reference.astype(np.float64) - candidate
    window = min(sample_rate // 4, len(error) // 3)
    assert window > 0
    regions = {"leading": error[:window], "middle": error[window:-window], "trailing": error[-window:]}
    signal_rms = float(np.sqrt(np.mean(reference.astype(np.float64)**2)))
    metrics.update(signalRms=signal_rms, peakErrorMs=float(np.argmax(np.abs(error))) * 1000 / sample_rate,
                   regionRmsError={name: float(np.sqrt(np.mean(values**2))) for name, values in regions.items()})
    return metrics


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
            row.update(waveform_difference(baseline_audio, candidate_audio), candidateWarmMs=[])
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


def profile_cpu(model: Path, config: dict, report: dict, output: Path) -> None:
    core = ov.Core()
    report["deviceName"] = str(core.get_property("CPU", "FULL_DEVICE_NAME"))
    report["logicalCpus"] = os.cpu_count()
    decoder_config = config["decoder_config"]
    quantizers = decoder_config["num_quantizers"]
    valid_frames = 53
    codes = np.random.default_rng(42).integers(
        0, decoder_config["codebook_size"], size=(1, valid_frames, quantizers), dtype=np.int64,
    )
    samples = valid_frames * config["decode_upsample_rate"] - TRIM_SAMPLES
    profiles = [
        ("default", TRACE_FRAMES, False, {}),
        *[(f"{threads}-threads", TRACE_FRAMES, False, {"INFERENCE_NUM_THREADS": threads}) for threads in (1, 2, 4)],
        ("static-325", TRACE_FRAMES, True, {}),
        ("static-64", 64, True, {}),
    ]
    reference = None
    for name, frames, static, properties in profiles:
        print(f"Profiling {name}.", flush=True)
        decoder, compile_ms = compile_decoder(core, model, "CPU", frames, quantizers, static=static, config=properties)
        first, first_ms = measure(decoder, codes, frames, samples)
        if reference is None:
            reference = first
        row = {
            "name": name, "frames": frames, "compileMs": compile_ms, "firstMs": first_ms,
            "identical": bool(np.array_equal(reference, first)),
            "maxAbsError": float(np.max(np.abs(reference.astype(np.float64) - first))),
            "settings": {key: str(decoder.get_property(key)) for key in ("INFERENCE_NUM_THREADS", "NUM_STREAMS", "INFERENCE_PRECISION_HINT")},
            "warmMs": [measure(decoder, codes, frames, samples)[1] for _ in range(2)],
        }
        report["cases"].append(row)
        output.write_text(json.dumps(report, indent=2) + "\n", encoding="utf-8")

    decoder, _ = compile_decoder(core, model, "CPU", TRACE_FRAMES, quantizers, config={"PERF_COUNT": True})
    request = decoder.create_infer_request()
    padded_shapes = {}
    for frames in (64, TRACE_FRAMES):
        request.infer({"audio_codes": pad_codes(codes, frames)})
        padded_shapes[str(frames)] = list(request.get_output_tensor().shape)
    operator_times = defaultdict(float)
    for op in request.get_profiling_info():
        if op.status.name == "EXECUTED":
            operator_times[op.node_type] += op.real_time.total_seconds() * 1000
    report["rawOutputShapes"] = padded_shapes
    report["summedOperatorMs"] = dict(sorted(operator_times.items(), key=lambda entry: entry[1], reverse=True))
    output.write_text(json.dumps(report, indent=2) + "\n", encoding="utf-8")


def compare_retrace(
    directory: Path, device: str, report: dict, output: Path, widths: tuple[int, ...],
    *, shared_export: bool = False, installed_ir: bool = False,
) -> None:
    import soundfile
    import torch
    from huggingface_hub import snapshot_download

    sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "scripts" / "tts_runtime"))
    from qwen_3_tts_helper import OVQwen3TTSModel, export_speech_tokenizer_decoder
    from qwen_tts.core import Qwen3TTSTokenizerV2Model

    model = install_model("custom-0.6b", directory / "model")
    installed_decoder = model / (DECODER + ".xml")
    config = json.loads((model / "speech_tokenizer/config.json").read_text(encoding="utf-8"))
    quantizers = config["decoder_config"]["num_quantizers"]
    report.update(traceFrames=widths, exports=[])
    export_paths = {TRACE_FRAMES: installed_decoder}
    if installed_ir:
        report["installedDecoderSha256"] = digest(installed_decoder)
        report["prototype"] = "omit trace-baked right padding in memory"
    else:
        report.update(sourceTokenizerRepo=SOURCE_MODEL, sourceTokenizerRevision=SOURCE_REVISION)
        original = Path(snapshot_download(SOURCE_MODEL, revision=SOURCE_REVISION, allow_patterns=["speech_tokenizer/*"])) / "speech_tokenizer"
        report["sourceTokenizerSha256"] = digest(original / "model.safetensors")
        assert report["sourceTokenizerSha256"] == SOURCE_TOKENIZER_SHA256
        tokenizer = Qwen3TTSTokenizerV2Model.from_pretrained(
            original, torch_dtype=torch.float32, local_files_only=True,
        ).eval()
        assert tokenizer.config.decoder_config.num_quantizers == quantizers
        for frames in ((TRACE_FRAMES,) if shared_export else widths):
            model_path = directory / f"speech-decoder-{frames}.xml"
            started = time.perf_counter()
            # The full-width control uses the same reported dynamic input shape as the shipped graph.
            export_speech_tokenizer_decoder(tokenizer.decoder, model_path, quantizers, trace_frames=frames,
                                            fixed_shape=frames != TRACE_FRAMES)
            report["exports"].append({"frames": frames, "exportMs": (time.perf_counter() - started) * 1000,
                                      "bytes": model_path.stat().st_size + model_path.with_suffix(".bin").stat().st_size})
            export_paths[frames] = model_path
            output.write_text(json.dumps(report, indent=2) + "\n", encoding="utf-8")
        del tokenizer
        gc.collect()
    output.write_text(json.dumps(report, indent=2) + "\n", encoding="utf-8")

    pipeline = OVQwen3TTSModel.from_pretrained(str(model), device=device)
    decode = pipeline.speech_tokenizer.decode
    captured = []

    def capture(encoded):
        captured.extend(item["audio_codes"].detach().cpu().numpy()[None, ...].astype(np.int64) for item in encoded)
        return decode(encoded)

    pipeline.speech_tokenizer.decode = capture
    torch.manual_seed(42)
    real_audio, sample_rate = pipeline.generate_custom_voice(
        "Hello from Fern. Your voice is ready.", speaker="vivian", language="English",
        do_sample=False, subtalker_dosample=False, max_new_tokens=SHORT_TRACE_FRAMES,
    )
    pipeline.speech_tokenizer.decode = decode
    del pipeline, decode
    gc.collect()
    assert len(captured) == len(real_audio) == 1 and sample_rate == 24_000
    assert captured[0].shape[0] == 1 and 1 < captured[0].shape[1] <= SHORT_TRACE_FRAMES
    assert captured[0].shape[2] == quantizers

    core = ov.Core()
    report["deviceName"] = str(core.get_property(device, "FULL_DEVICE_NAME"))
    baseline, report["baselineCompileMs"] = compile_decoder(core, installed_decoder, device, TRACE_FRAMES, quantizers)
    rng = np.random.default_rng(42)
    cases = [
        ("real-preset-voice", captured[0], 0),
        ("seeded-left-context", rng.integers(0, config["decoder_config"]["codebook_size"], (1, 54, quantizers), dtype=np.int64), 25),
    ]
    references = {}
    for label, codes, overlap in cases:
        full, baseline_first = measure(baseline, codes, TRACE_FRAMES)
        start = overlap * config["decode_upsample_rate"]
        end = codes.shape[1] * config["decode_upsample_rate"] - TRIM_SAMPLES
        row = {"name": label, "validFrames": codes.shape[1], "leftContextFrames": overlap, "baselineRawSamples": len(full),
               "comparedSamples": end - start, "baselineFirstMs": baseline_first,
               "baselineWarmMs": [measure(baseline, codes, TRACE_FRAMES)[1] for _ in range(2)]}
        if overlap == 0:
            row["productionBaseline"] = waveform_difference(real_audio[0], full[:end])
            soundfile.write(output.with_name("production-voice.wav"), real_audio[0], sample_rate, subtype="PCM_16")
        references[label] = (row, full[start:end].copy(), slice(start, end))
    del baseline
    gc.collect()

    shared_graph = shared_export or installed_ir
    shared_decoder = None
    if shared_graph and device == "CPU":
        shared_decoder = compile_decoder(core, export_paths[TRACE_FRAMES], device, TRACE_FRAMES, quantizers,
                                         omit_trace_padding=installed_ir)
    for frames in widths:
        path = export_paths[TRACE_FRAMES if shared_graph else frames]
        candidate, compile_ms = shared_decoder or compile_decoder(
            core, path, device, frames, quantizers, static=not shared_graph and frames != TRACE_FRAMES,
            omit_trace_padding=installed_ir,
        )
        for label, codes, overlap in cases:
            print(f"Comparing {label} at {frames} traced frames.", flush=True)
            baseline_metrics, reference, crop = references[label]
            candidate_audio, candidate_first = measure(candidate, codes, frames)
            assert crop.stop <= len(candidate_audio) <= baseline_metrics["baselineRawSamples"], (
                frames, len(candidate_audio), crop.stop, baseline_metrics["baselineRawSamples"],
            )
            assert frames == TRACE_FRAMES or len(candidate_audio) < baseline_metrics["baselineRawSamples"], (
                f"{frames} input frames still produced the full {len(candidate_audio)}-sample output."
            )
            row = {**baseline_metrics, "traceFrames": TRACE_FRAMES if shared_graph else frames, "inputFrames": frames,
                   "prototypeRawSamples": len(candidate_audio), "candidateFirstMs": candidate_first,
                   "candidateCompileMs": compile_ms, "candidateWarmMs": [measure(candidate, codes, frames)[1] for _ in range(2)],
                   **describe_audio_difference(reference, candidate_audio[crop], sample_rate)}
            row["medianSpeedup"] = median(row["baselineWarmMs"]) / median(row["candidateWarmMs"])
            if overlap == 0:
                soundfile.write(output.with_name(f"traced-{frames}-voice.wav"), candidate_audio[crop], sample_rate, subtype="PCM_16")
            report["cases"].append(row)
            output.write_text(json.dumps(report, indent=2) + "\n", encoding="utf-8")
        del candidate
        gc.collect()


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("receipt", type=Path)
    parser.add_argument("--device", choices=("CPU", "GPU"), default="CPU")
    mode = parser.add_mutually_exclusive_group()
    mode.add_argument("--cpu-profile", action="store_true", help="Compare CPU thread counts and static graph compilation.")
    mode.add_argument("--retrace", action="store_true", help="Trace a shorter decoder from the pinned original tokenizer.")
    mode.add_argument("--retrace-controls", action="store_true", help="Compare short and full-width traces from the same weights.")
    mode.add_argument("--dynamic-retrace", action="store_true", help="Verify variable output lengths with one decoder export.")
    mode.add_argument("--installed-ir", action="store_true", help="Test dynamic padding with the already installed decoder weights.")
    args = parser.parse_args()
    if args.cpu_profile and args.device != "CPU":
        parser.error("--cpu-profile requires the CPU device.")
    args.receipt.parent.mkdir(parents=True, exist_ok=True)
    with tempfile.TemporaryDirectory(prefix="fern-speech-decoder-") as directory:
        directory = Path(directory)
        spec = catalog_spec("custom-0.6b")
        report = {
            "sourceRevision": os.environ.get("GITHUB_SHA"), "platform": sys.platform, "host": platform.platform(),
            "runtime": ov.get_version(), "device": args.device, "modelRepo": spec["repo"], "modelRevision": spec["revision"],
            "baselineFrames": TRACE_FRAMES, "input": "deterministic valid codebook indices", "cases": [],
        }
        if args.retrace or args.retrace_controls or args.dynamic_retrace or args.installed_ir:
            report["input"] = "captured real preset voice and deterministic overlap fixture"
            widths = (SHORT_TRACE_FRAMES,) if args.retrace else (SHORT_TRACE_FRAMES, 96, TRACE_FRAMES)
            compare_retrace(directory, args.device, report, args.receipt, widths, shared_export=args.dynamic_retrace,
                            installed_ir=args.installed_ir)
            return
        model, config = prepare_decoder(directory, spec)
        if args.cpu_profile:
            profile_cpu(model, config, report, args.receipt)
        else:
            compare(model, config, args.device, 3, report, args.receipt)
            assert all("baselineFirstMs" in case for case in report["cases"]), "The production padding failed."


if __name__ == "__main__":
    main()
