#!/usr/bin/env bash
set -euo pipefail

if [[ $(uname -s) != Linux || $(uname -m) != x86_64 ]]; then
    echo "Build the Fern Linux AppImage on an x86-64 Linux host." >&2
    exit 1
fi

cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.."
root=$PWD
desktop=$root/apps/desktop
release=$desktop/release-linux
mkdir -p "$root/.runtime"
stage=$(mktemp -d "$root/.runtime/linux-appimage-build.XXXXXX")
trap 'rm -rf -- "$stage"' EXIT

uv python install 3.12.13 --install-dir "$stage/python" --no-bin
python=$(UV_PYTHON_INSTALL_DIR="$stage/python" uv python find --managed-python 3.12.13)
home=${python%/bin/*}
packages=$home/lib/python3.12/site-packages

# Use the pinned CPU Torch wheel. Text/vision inference uses llama.cpp Vulkan (NVIDIA/AMD/Intel) or OpenVINO/CPU.
torch_version=$(sed -n 's/^torch==//p' requirements-release.txt)
sed '/^torch==/d' requirements-release.txt > "$stage/requirements.txt"
uv pip install --python "$python" --target "$packages" --link-mode copy --no-deps \
    --index-url https://download.pytorch.org/whl/cpu "torch==${torch_version}+cpu"
uv pip install --python "$python" --target "$packages" --link-mode copy --no-deps \
    -r "$stage/requirements.txt"
uv pip check --python "$python"
PYTHONNOUSERSITE=1 "$python" scripts/check-release-runtime.py
"$python" scripts/audit-release-resources.py --stage

find "$home" -type d -name __pycache__ -prune -exec rm -rf -- {} +
find "$packages" -type d \( -name tests -o -name test -o -name testing -o -name include -o -name cmake \) -prune -exec rm -rf -- {} +
mkdir "$stage/runtime"
mv -- "$home" "$stage/runtime/python-home"
rm -rf -- "$desktop/resources/runtime-linux"
mv -- "$stage/runtime" "$desktop/resources/runtime-linux"

npm run package:linux --workspace @fern/desktop
appimage=("$release"/Fern-*-x86_64.AppImage)
test "${#appimage[@]}" -eq 1
test -s "${appimage[0]}"
printf 'Linux AppImage ready at %s\n' "${appimage[0]}"
