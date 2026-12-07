#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/.."
mkdir -p build
second=$(mktemp -d "$PWD/build/.verify.XXXXXXXX")
trap 'rm -rf "$second"' EXIT

./build.sh
./build.sh "$second"
for artifact in vmlinuz-virt initramfs.cpio.gz; do
  cmp "build/$artifact" "$second/$artifact"
done
echo 'Both clean builds produced identical kernel and initramfs bytes.'
expect scripts/smoke.exp
echo 'Guest smoke checks passed. Serial transcript saved in build/smoke.log.'
