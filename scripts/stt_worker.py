"""Run Whisper's native decoder and CPU model outside the Fern backend."""
from __future__ import annotations

import json
import math
import struct
import sys
import tempfile
import wave
from pathlib import Path
from typing import Any


EVENT_PREFIX = "FERN_STT_EVENT:"
MODEL_REPO = "Systran/faster-whisper-base"
MODEL_REVISION = "ebe41f70d5b6dfa9166e2c581c45c9c0cfc57b66"
MODEL_FILES = ("config.json", "model.bin", "tokenizer.json", "vocabulary.txt")


def verify_runtime(cache_dir: Path) -> tuple[Path, Any]:
    import faster_whisper
    from huggingface_hub import snapshot_download

    # Reuse an existing Hub download before creating a workspace-owned copy.
    options = dict(repo_id=MODEL_REPO, revision=MODEL_REVISION, allow_patterns=MODEL_FILES, token=False)
    try:
        model_dir = Path(snapshot_download(**options, local_files_only=True))
        if not all((model_dir / name).is_file() for name in MODEL_FILES):
            raise FileNotFoundError("Whisper cache is incomplete.")
    except (FileNotFoundError, ValueError):
        model_dir = Path(snapshot_download(**options, cache_dir=cache_dir))
    model = faster_whisper.WhisperModel(str(model_dir), device="cpu", compute_type="int8")

    # A deterministic WAV exercises PyAV and a real model decode without
    # shipping recorded speech or requiring a microphone during setup.
    with tempfile.TemporaryDirectory(prefix="fern-whisper-check-") as directory:
        fixture = Path(directory) / "decoder-check.wav"
        with wave.open(str(fixture), "wb") as wav:
            wav.setparams((1, 2, 16000, 0, "NONE", "not compressed"))
            samples = (int(8000 * math.sin(2 * math.pi * 440 * sample / 16000)) for sample in range(8000))
            wav.writeframes(struct.pack("<8000h", *samples))
        segments, info = model.transcribe(
            str(fixture), language="en", vad_filter=False, beam_size=1, max_new_tokens=4,
        )
        list(segments)
        if info.duration != 0.5:
            raise RuntimeError("Whisper could not verify the local audio decoder.")
    return model_dir.resolve(), model


def serve(package_dir: Path) -> None:
    import av
    import ctranslate2
    import faster_whisper
    from av.error import EOFError as AudioEOFError, InvalidDataError

    package_dir = package_dir.resolve()
    for module in (av, ctranslate2, faster_whisper):
        if not Path(module.__file__).resolve().is_relative_to(package_dir):
            raise RuntimeError(f"Whisper loaded {module.__name__} from outside its managed runtime.")

    model = None
    for line in sys.stdin:
        try:
            request = json.loads(line)
            if "verifyCache" in request:
                model_dir, model = verify_runtime(Path(request["verifyCache"]))
                result = {"modelDir": str(model_dir)}
            else:
                if model is None:
                    model = faster_whisper.WhisperModel(request["modelDir"], device="cpu", compute_type="int8")
                segments, _ = model.transcribe(request["audioPath"], vad_filter=True)
                result = {"text": " ".join(segment.text.strip() for segment in segments if segment.text.strip())}
        except (InvalidDataError, AudioEOFError):
            result = {"text": "", "invalidAudio": True}
        except Exception as error:
            result = {"error": str(error)}
        print(EVENT_PREFIX + json.dumps(result), flush=True)


if __name__ == "__main__":
    try:
        serve(Path(sys.argv[1]))
    except Exception as error:
        print(EVENT_PREFIX + json.dumps({"error": str(error)}), flush=True)
