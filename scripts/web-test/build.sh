#!/usr/bin/env bash
# Builds the two guest test programs as initramfs images in build/web-test,
# for webtest.ts --initrdUrl. Needs a finished ./build.sh (for zig).
#   tbtest.cpio.gz  cold against hot results of 163 instruction cases
#   fuzz.cpio.gz    checksums of random instructions, to compare with another QEMU
set -euo pipefail
cd "$(dirname "$0")/../.."
repo=$PWD
out=$repo/build/web-test
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
mkdir -p "$out"
tar -xf build/cache/zig-aarch64-macos-0.15.2.tar.xz -C "$work"
for name in tbtest insnfuzz; do
  mkdir -p "$work/$name/dev"
  ZIG_GLOBAL_CACHE_DIR=$repo/build/cache/zig "$work/zig-aarch64-macos-0.15.2/zig" cc \
    -target aarch64-linux-musl -mcpu=cortex_a53+aes -static -O1 "scripts/web-test/$name.c" -o "$work/$name/init"
  printf '%s\n' '#mtree' '/set uid=0 gid=0 time=0' './dev type=dir mode=0755' \
    './dev/console type=char mode=0600 device=native,5,1' './init type=file mode=0755' > "$work/$name.mtree"
  (cd "$work/$name" && /usr/bin/tar --format=ustar -cf - "@$work/$name.mtree" | /usr/bin/tar --format=newc -cf - @-) | gzip -9 > "$work/$name.cpio.gz"
done
mv "$work/tbtest.cpio.gz" "$out/tbtest.cpio.gz"
mv "$work/insnfuzz.cpio.gz" "$out/fuzz.cpio.gz"
ls -l "$out"
