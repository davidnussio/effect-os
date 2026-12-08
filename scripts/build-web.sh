#!/usr/bin/env bash
# Builds the browser demo in build/web: QEMU compiled to WebAssembly with
# emscripten (https://github.com/ktock/qemu-wasm), the EffectOS kernel and
# initramfs packed for it, and the page from web/. Needs Docker and a
# finished ./build.sh.
set -euo pipefail
cd "$(dirname "$0")/.."
repo=$PWD
cache=$repo/build/cache
# QEMU_WASM_DIR can point at another checkout of qemu-wasm, for working on it.
qemu=${QEMU_WASM_DIR:-$cache/qemu-wasm}
# The commit that scripts/qemu-wasm-fixes.patch was made against.
qemu_commit=${QEMU_WASM_COMMIT:-0ef7b4e2814b231705d8371dd7997f5b72e70baf}
patch=$repo/scripts/qemu-wasm-fixes.patch
out=$repo/build/web
container=effectos-qemu-wasm

[[ -f build/vmlinuz-virt && -f build/initramfs.cpio.gz ]] || { echo "Run ./build.sh first." >&2; exit 1; }

if [[ ! -d $qemu ]]; then
  git clone https://github.com/ktock/qemu-wasm.git "$qemu"
fi
if [[ -z ${QEMU_WASM_DIR:-} ]]; then
  git -C "$qemu" checkout --quiet "$qemu_commit"
fi
echo "qemu-wasm $(git -C "$qemu" rev-parse HEAD)"

# Fixes for the wasm32 TCG backend that Bun needs; see docs/qemu-wasm-issue.md.
if git -C "$qemu" apply --check "$patch" 2>/dev/null; then
  git -C "$qemu" apply "$patch"
elif ! git -C "$qemu" apply --reverse --check "$patch" 2>/dev/null; then
  echo "scripts/qemu-wasm-fixes.patch does not apply to $qemu." >&2
  exit 1
fi

# The virt machine needs libfdt from QEMU's dtc subproject. The build
# container could not resolve gitlab.com, so fetch it here at the wrap's revision.
dtc_revision=$(sed -n 's/^revision = //p' "$qemu/subprojects/dtc.wrap")
if [[ $(git -C "$qemu/subprojects/dtc" rev-parse HEAD 2>/dev/null) != "$dtc_revision" ]]; then
  rm -rf "$qemu/subprojects/dtc"
  git clone --quiet "$(sed -n 's/^url = //p' "$qemu/subprojects/dtc.wrap")" "$qemu/subprojects/dtc"
  git -C "$qemu/subprojects/dtc" checkout --quiet "$dtc_revision"
fi

# zlib.net no longer serves the Dockerfile's zlib 1.3.1; fetch the same
# release from zlib's GitHub releases instead.
sed 's|https://zlib.net/zlib-$ZLIB_VERSION.tar.xz|https://github.com/madler/zlib/releases/download/v$ZLIB_VERSION/zlib-$ZLIB_VERSION.tar.xz|' \
  "$qemu/Dockerfile" | docker build -t effectos-qemu-wasm-build -
docker rm -f "$container" >/dev/null 2>&1 || true
# Writable: meson downloads subprojects such as dtc, which the virt machine needs, into the sources.
docker run --rm -d --name "$container" -v "$qemu":/qemu/ effectos-qemu-wasm-build >/dev/null
trap 'docker kill "$container" >/dev/null 2>&1 || true' EXIT

if ! docker exec "$container" test -f /build/qemu-system-aarch64.wasm; then
  flags="-O3 -g -Wno-error=unused-command-line-argument -matomics -mbulk-memory -DNDEBUG -DG_DISABLE_ASSERT -D_GNU_SOURCE -sASYNCIFY=1 -pthread -sPROXY_TO_PTHREAD=1 -sFORCE_FILESYSTEM -sALLOW_TABLE_GROWTH -sTOTAL_MEMORY=2300MB -sWASM_BIGINT -sMALLOC=mimalloc --js-library=/build/node_modules/xterm-pty/emscripten-pty.js -sEXPORT_ES6=1 -sASYNCIFY_IMPORTS=ffi_call_js"
  docker exec "$container" emconfigure /qemu/configure --static --target-list=aarch64-softmmu --cpu=wasm32 --cross-prefix= \
    --without-default-features --enable-system --with-coroutine=fiber \
    --extra-cflags="$flags" --extra-cxxflags="$flags" \
    --extra-ldflags="-sEXPORTED_RUNTIME_METHODS=getTempRet0,setTempRet0,addFunction,removeFunction,TTY,FS"
  docker exec "$container" emmake make -j "$(nproc 2>/dev/null || sysctl -n hw.ncpu)" qemu-system-aarch64
fi

# The kernel and initramfs become an emscripten data package at /pack.
docker exec "$container" rm -rf /pack
docker exec "$container" mkdir /pack
docker cp build/vmlinuz-virt "$container":/pack/vmlinuz-virt
docker cp build/initramfs.cpio.gz "$container":/pack/initramfs.cpio.gz
docker exec "$container" /bin/sh -c "/emsdk/upstream/emscripten/tools/file_packager.py effectos.data --preload /pack > load.js"

rm -rf "$out"
mkdir -p "$out/image"
cp -R web/. "$out/"
docker cp "$container":/build/qemu-system-aarch64 "$out/image/out.js"
for file in qemu-system-aarch64.wasm qemu-system-aarch64.worker.js effectos.data load.js; do
  docker cp "$container":/build/$file "$out/image/"
done
cp LICENSE "$out/LICENSE.txt"
du -sh "$out"/image/*
echo "Serve build/web with: bun scripts/serve-web.ts"
