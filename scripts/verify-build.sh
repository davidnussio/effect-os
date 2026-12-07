#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/.."
repo=$PWD
mkdir -p build
second=$(mktemp -d "$PWD/build/.verify.XXXXXXXX")
trap 'rm -rf "$second"' EXIT

./build.sh
./build.sh "$second"
for artifact in vmlinuz-virt initramfs.cpio.gz; do
  cmp "build/$artifact" "$second/$artifact"
done
echo 'Both clean builds produced identical kernel and initramfs bytes.'

mkdir "$second/inspect"
(
  cd "$second/inspect"
  # Compare guest metadata without creating device nodes on the host.
  manifest() {
    /usr/bin/tar --format=mtree --options='!all,type,mode,uid,gid,link,device,time' -cf - "@$1"
  }
  manifest "$repo/scripts/initramfs.mtree" > expected.mtree
  manifest ../initramfs.cpio.gz > actual.mtree
  diff -u expected.mtree actual.mtree
  echo 'Archive matches the minimal rootfs manifest, including links and /dev/console.'
  /usr/bin/tar -xf ../initramfs.cpio.gz ./init
  [[ -f init && -x init && ! -L init ]]
  description=$(file -b init)
  echo "Archived /init: $description"
  [[ $description == "ELF 64-bit LSB "*"executable, ARM aarch64,"* ]]
)
expect scripts/smoke.exp
echo 'Guest smoke checks passed. Serial transcript saved in build/smoke.log.'

# Linux unpacks concatenated initramfs archives in order. Replace the empty
# /sys directory with a dangling symlink to exercise ENOENT in the same ELF.
mkdir "$second/overlay"
ln -s /absent-sys-mountpoint "$second/overlay/sys"
(
  cd "$second/overlay"
  /usr/bin/tar --format=newc --uid 0 --gid 0 -cf - sys
) | gzip -n >> "$second/initramfs.cpio.gz"
EFFECTOS_INITRD="$second/initramfs.cpio.gz" expect scripts/smoke.exp failed-mount
echo 'Failed mount diagnostic verified. Serial transcript saved in build/mount-failure.log.'
