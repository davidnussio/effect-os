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

# Linux unpacks concatenated initramfs archives in order. Replace the empty
# /sys directory with a dangling symlink to exercise ENOENT in the same ELF.
mkdir "$second/overlay"
ln -s /absent-sys-mountpoint "$second/overlay/sys"
(
  cd "$second/overlay"
  echo sys | "$(brew --prefix cpio)/bin/cpio" -o -H newc --owner=0:0
) | gzip -n >> "$second/initramfs.cpio.gz"
EFFECTOS_INITRD="$second/initramfs.cpio.gz" expect scripts/smoke.exp failed-mount
echo 'Failed mount diagnostic verified. Serial transcript saved in build/mount-failure.log.'
