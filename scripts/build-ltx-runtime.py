"""Build the Windows LTX audio fix against its matching Intel Vulkan release."""

from __future__ import annotations

import argparse
import hashlib
import json
import shutil
import subprocess
import tempfile
import urllib.request
import zipfile
from pathlib import Path


SCRIPTS = Path(__file__).resolve().parent
UPSTREAM = "https://github.com/leejet/stable-diffusion.cpp.git"
REQUIRED_FILES = {
    "sd-cli.exe", "sd-server.exe", "stable-diffusion.dll", "ggml-vulkan.dll", "webm.dll",
    "ggml.txt", "stable-diffusion.cpp.txt",
}


def sha256(path: Path) -> str:
    with path.open("rb") as stream:
        return hashlib.file_digest(stream, "sha256").hexdigest()


def verify_packaged_runtime(built: Path, packaged: Path) -> None:
    files = json.loads((built / "files.json").read_text(encoding="utf-8"))
    if not isinstance(files, dict) or not REQUIRED_FILES <= files.keys():
        raise ValueError("The built LTX runtime manifest is incomplete.")
    for name in sorted({*files, "files.json"}):
        if Path(name).name != name or name in ("", ".", ".."):
            raise ValueError("The built LTX runtime manifest contains an invalid file name.")
        source, target = built / name, packaged / name
        if not source.is_file() or not target.is_file():
            raise ValueError(f"Packaged LTX runtime file is missing: {name}")
        if sha256(source) != sha256(target):
            raise ValueError(f"Packaged LTX runtime file differs from the build: {name}")
    print(f"Verified {len(files) + 1} packaged LTX runtime files.", flush=True)


def build_runtime(destination: Path) -> None:
    spec = json.loads((SCRIPTS / "intel_media_runtime.json").read_text(encoding="utf-8"))
    revision = spec["ltxSourceRevision"]
    if not spec["file"].startswith(f"sd-master-{revision[:7]}-"):
        raise ValueError("The LTX patch source and the Vulkan archive pin need to match.")

    with tempfile.TemporaryDirectory(prefix="fern-ltx-") as directory:
        scratch = Path(directory)
        archive = scratch / spec["file"]
        print(f"Downloading {archive.name}", flush=True)
        with urllib.request.urlopen(spec["url"], timeout=60) as response, archive.open("wb") as output:
            shutil.copyfileobj(response, output)
        if archive.stat().st_size != spec["size"] or sha256(archive) != spec["sha256"]:
            raise ValueError("The LTX Vulkan archive failed its checksum or size check.")

        extracted = (scratch / "package").resolve()
        with zipfile.ZipFile(archive) as package:
            if any(not (extracted / member.filename).resolve().is_relative_to(extracted)
                   for member in package.infolist()):
                raise ValueError("The LTX Vulkan archive contains an unsafe path.")
            package.extractall(extracted)
        (cli,) = extracted.rglob("sd-cli.exe")
        payload = cli.parent
        if not all((payload / name).is_file() for name in REQUIRED_FILES):
            raise ValueError("The LTX Vulkan archive is missing runtime files or licenses.")

        source = scratch / "src"
        source.mkdir()
        subprocess.run(["git", "init", "-q"], cwd=source, check=True)
        subprocess.run(["git", "fetch", "--depth", "1", UPSTREAM, revision], cwd=source, check=True)
        subprocess.run(["git", "checkout", "-q", "--detach", "FETCH_HEAD"], cwd=source, check=True)
        if subprocess.check_output(["git", "rev-parse", "HEAD"], cwd=source, text=True).strip() != revision:
            raise ValueError("The LTX source revision failed verification.")
        subprocess.run(
            ["git", "submodule", "update", "--init", "--recursive", "--depth", "1"],
            cwd=source, check=True,
        )
        subprocess.run(
            ["git", "apply", str(SCRIPTS / "patches" / "ltx-audio-vae-cpu.patch")],
            cwd=source, check=True,
        )
        build = scratch / "build"
        subprocess.run([
            "cmake", "-S", str(source), "-B", str(build), "-A", "x64",
            "-DCMAKE_CXX_FLAGS=/bigobj", "-DSD_VULKAN=ON", "-DSD_BUILD_SHARED_LIBS=ON",
            "-DGGML_NATIVE=OFF", "-DSD_BUILD_SHARED_GGML_LIB=ON", "-DGGML_BACKEND_DL=ON",
            "-DGGML_CPU_ALL_VARIANTS=ON",
        ], check=True)
        subprocess.run([
            "cmake", "--build", str(build), "--config", "Release", "--target", "stable-diffusion", "--parallel", "4",
        ], check=True)

        library = build / "bin" / "Release" / "stable-diffusion.dll"
        shutil.copy2(library, payload / library.name)
        subprocess.run([str(cli), "--help"], cwd=payload, check=True, stdout=subprocess.DEVNULL, timeout=30)
        files = {item.name: item.stat().st_size for item in sorted(payload.iterdir()) if item.is_file()}
        (payload / "files.json").write_text(json.dumps(files), encoding="utf-8")
        shutil.copytree(payload, destination)


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("destination", type=Path)
    parser.add_argument("--verify-packaged", type=Path, metavar="PACKAGE_RUNTIME")
    args = parser.parse_args()
    if args.verify_packaged is None:
        build_runtime(args.destination.resolve())
    else:
        verify_packaged_runtime(args.destination.resolve(), args.verify_packaged.resolve())
