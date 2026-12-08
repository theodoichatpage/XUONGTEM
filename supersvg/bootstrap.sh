#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")"
trap 'printf "failed\n" > setup-state' ERR
printf 'installing\n' > setup-state
if ! command -v g++ >/dev/null || ! command -v make >/dev/null; then
  if command -v apt-get >/dev/null; then
    sudo apt-get update
    sudo apt-get -y install g++ make
  elif command -v dnf >/dev/null; then
    sudo dnf -y install gcc-c++ make
  else
    printf 'No C++ compiler or supported package manager was found.\n' >&2
    exit 1
  fi
fi
if ! command -v uv >/dev/null; then
  curl -fsSL https://astral.sh/uv/install.sh -o uv-installer.sh
  UV_INSTALL_DIR="$PWD/bin" sh uv-installer.sh
  export PATH="$PWD/bin:$PATH"
fi
uv venv --clear --managed-python --python 3.12 .venv
uv pip install --python .venv/bin/python --no-cache torch==2.6.0 torchvision==0.21.0 --index-url https://download.pytorch.org/whl/cpu
uv pip install --python .venv/bin/python --no-cache 'cmake<4' pybind11==2.13.6 timm==0.9.16 lpips cssutils matplotlib svgpathtools opencv-python-headless scikit-image
printf 'building\n' > setup-state
mkdir -p engine
curl -fsSL --retry 2 https://codeload.github.com/sjtuplayer/SuperSVG/tar.gz/6c3d45b435e0cc7ca0de3976d4d1aef6b50111a1 -o engine.tgz
tar --strip-components=1 -xzf engine.tgz -C engine
rm engine.tgz
sed -i '/^pydiffvg.set_use_gpu(True)$/d' engine/models/attn_painter_superpixel.py engine/models/refine_diff_module_multi_self_mlp.py engine/models/refine_model_muti_self_dtw0.py
sed -i -e 's/add_subdirectory(pybind11)/find_package(pybind11 CONFIG REQUIRED)/' \
  -e 's@include_directories(pybind11/include)@include_directories(${pybind11_INCLUDE_DIRS})@' \
  -e '/^find_package(PythonLibs REQUIRED)$/d' -e 's/${PYTHON_INCLUDE_DIRS}/${Python_INCLUDE_DIRS}/' engine/diffvg/CMakeLists.txt
pybind_dir="$(.venv/bin/python -m pybind11 --cmakedir)"
python_root="$(.venv/bin/python -c 'import sys; print(sys.base_prefix)')"
python_headers="$(.venv/bin/python -c 'import sysconfig; print(sysconfig.get_path("include"))')"
python_library="$(.venv/bin/python -c 'import sysconfig; from pathlib import Path; print(Path(sysconfig.get_config_var("LIBDIR")) / sysconfig.get_config_var("LDLIBRARY"))')"
test -f "$python_headers/Python.h"
test -f "$python_library"
.venv/bin/cmake -S engine/diffvg -B renderer -DDIFFVG_CUDA=OFF -DCMAKE_BUILD_TYPE=Release \
  -Dpybind11_DIR="$pybind_dir" -DPython_EXECUTABLE="$PWD/.venv/bin/python" \
  -DPython_ROOT_DIR="$python_root" -DPython_INCLUDE_DIR="$python_headers" -DPython_LIBRARY="$python_library"
.venv/bin/cmake --build renderer --parallel 2
printf 'weights\n' > setup-state
mkdir -p engine/weights
for file in coarse.pt refine.pt dino_deitsmall16_pretrain.pth; do
  curl -fsSL --retry 2 "https://huggingface.co/JTUplayer/SuperSVG/resolve/main/weights/$file" -o "engine/weights/$file"
done
(
cd engine/weights
sha256sum --check <<'CHECKSUMS'
8b6582c046d5ec3c839678c07bba09279ca0f90a8a0c7ddb74e16d54d2ca9163  coarse.pt
1566d50496f27f52f07fea6094fa29b2fdd6fae89da65bdd3ebc3b24ef6b7eb7  dino_deitsmall16_pretrain.pth
e33e8b42f7f9d9e72284929cdb57de2880984593024c8989baf704412cbaef33  refine.pt
CHECKSUMS
)
PYTHONPATH="$PWD/renderer:$PWD/engine/diffvg" .venv/bin/python -c 'import pydiffvg, torch; assert not torch.cuda.is_available()'
printf 'ready\n' > setup-state
