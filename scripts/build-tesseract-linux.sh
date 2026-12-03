#!/usr/bin/env bash
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
UPSTREAM_DIR="${ROOT_DIR}/upstream"
BUILD_DIR="${ROOT_DIR}/.build-tesseract-linux"
OUT_DIR="${ROOT_DIR}/vendor/linux-x86_64"
STAGE_DIR="${ROOT_DIR}/.stage-tesseract-linux"

if [[ ! -d "${UPSTREAM_DIR}/CMakeLists.txt" && ! -f "${UPSTREAM_DIR}/CMakeLists.txt" ]]; then
  echo "error: upstream/ submodule not initialized. Run: git submodule update --init --recursive" >&2
  exit 1
fi

rm -rf "${BUILD_DIR}" "${STAGE_DIR}"
mkdir -p "${BUILD_DIR}" "${STAGE_DIR}" "${OUT_DIR}/bin" "${OUT_DIR}/lib"

cmake -S "${UPSTREAM_DIR}" -B "${BUILD_DIR}" \
  -DCMAKE_BUILD_TYPE=Release \
  -DCMAKE_INSTALL_PREFIX="/opt/tesseract" \
  -DBUILD_SHARED_LIBS=OFF \
  -DBUILD_TRAINING_TOOLS=OFF \
  -DGRAPHICS_DISABLED=ON \
  -DUSE_OPENCL=OFF \
  -DENABLE_LTO=OFF \
  -DSW_BUILD=OFF

cmake --build "${BUILD_DIR}" --parallel "$(nproc)"
DESTDIR="${STAGE_DIR}" cmake --install "${BUILD_DIR}"

BIN_SRC="${STAGE_DIR}/opt/tesseract/bin/tesseract"
if [[ ! -x "${BIN_SRC}" ]]; then
  echo "error: built tesseract binary not found at ${BIN_SRC}" >&2
  exit 1
fi

cp "${BIN_SRC}" "${OUT_DIR}/bin/tesseract"
chmod 0755 "${OUT_DIR}/bin/tesseract"

# Copy non-glibc runtime shared libraries alongside the binary so clean Dopame OS
# needs zero system tesseract/leptonica/image-codec packages.
copy_needed_libs() {
  local target="$1"
  ldd "${target}" | awk '/=> \// { print $3 }' | while read -r lib; do
    local base
    base="$(basename "${lib}")"
    case "${base}" in
      libc.so.*|libm.so.*|libpthread.so.*|libdl.so.*|librt.so.*|libstdc++.so.*|libgcc_s.so.*|ld-linux-*.so.*)
        continue
        ;;
    esac
    if [[ ! -f "${OUT_DIR}/lib/${base}" ]]; then
      cp -L "${lib}" "${OUT_DIR}/lib/${base}"
      chmod 0755 "${OUT_DIR}/lib/${base}"
    fi
  done
}

copy_needed_libs "${OUT_DIR}/bin/tesseract"
# Second pass to collect transitive non-glibc dependencies of copied shared libraries
for _pass in 1 2; do
  for so in "${OUT_DIR}/lib/"*.so*; do
    [[ -e "${so}" ]] || continue
    copy_needed_libs "${so}"
  done
done

if command -v patchelf >/dev/null 2>&1; then
  patchelf --set-rpath '$ORIGIN/../lib' "${OUT_DIR}/bin/tesseract"
  for so in "${OUT_DIR}/lib/"*.so*; do
    [[ -e "${so}" ]] || continue
    patchelf --set-rpath '$ORIGIN' "${so}" || true
  done
fi

strip --strip-unneeded "${OUT_DIR}/bin/tesseract" || true
for so in "${OUT_DIR}/lib/"*.so*; do
  [[ -e "${so}" ]] || continue
  strip --strip-unneeded "${so}" || true
done

rm -rf "${BUILD_DIR}" "${STAGE_DIR}"

echo "=== Verifying vendored Linux x86_64 binary ==="
LD_LIBRARY_PATH="${OUT_DIR}/lib" "${OUT_DIR}/bin/tesseract" --version
TESSDATA_PREFIX="${ROOT_DIR}/tessdata" LD_LIBRARY_PATH="${OUT_DIR}/lib" "${OUT_DIR}/bin/tesseract" --list-langs
du -sh "${OUT_DIR}"
