#!/usr/bin/env bash
set -euo pipefail
# Builds twice and runs every guest check, for the ARM64 build or, with
# EFFECTOS_ARCH=x86_64, for the x86_64 build and its USB image.
cd "$(dirname "$0")/.."
repo=$PWD
export EFFECTOS_ARCH=${EFFECTOS_ARCH:-aarch64}
case $EFFECTOS_ARCH in
  aarch64) out=build; elf='executable, ARM aarch64,' ;;
  x86_64) out=build/x86_64; elf='executable, x86-64,' ;;
  *) echo "Unknown EFFECTOS_ARCH: $EFFECTOS_ARCH (use aarch64 or x86_64)." >&2; exit 1 ;;
esac
mkdir -p build
second=$(mktemp -d "$PWD/build/.verify.XXXXXXXX")
trap 'rm -rf "$second"' EXIT

./build.sh
./build.sh "$second"
# SHA256SUMS lists what the build made: the kernel and the initramfs, and
# for x86_64 the EFI executable and the USB image too.
while read -r _ artifact; do
  cmp "$out/$artifact" "$second/$artifact"
  echo "Both clean builds produced identical bytes for $artifact."
done < "$out/SHA256SUMS"

mkdir "$second/inspect"
(
  cd "$second/inspect"
  # Compare guest metadata without creating device nodes on the host.
  manifest() {
    /usr/bin/tar --format=mtree --options='!all,type,mode,uid,gid,link,device,time' -cf - "@$1"
  }
  manifest "$repo/$out/initramfs.mtree" > expected.mtree
  manifest ../initramfs.cpio.gz > actual.mtree
  diff -u expected.mtree actual.mtree
  echo 'Archive matches the minimal rootfs manifest, including links and /dev/console.'
  /usr/bin/tar -xf ../initramfs.cpio.gz ./init ./lib
  [[ -f init && -x init && ! -L init ]]
  description=$(file -b init)
  echo "Archived /init: $description"
  [[ $description == "ELF 64-bit LSB "*"$elf"* ]]
)
bun scripts/pipeline.ts "$second/inspect" "ls lib | filter type != directory | select name type size | json" > "$out/expected-lib.json"
expect scripts/smoke.exp
expect scripts/smoke.exp playground
echo "Playground, local networking, editor and reboot passed. See $out/playground.log."
echo "Release image checks passed, including guest poweroff. Serial transcript saved in $out/smoke.log."
diff -u "$out/expected-lib.json" "$out/guest-lib.json"
echo 'The guest pipeline produced the same JSON as the TypeScript pipeline on the host.'

# Linux unpacks concatenated initramfs archives in order. A test image is a
# copy of the release archive followed by an overlay.
test_image() {
  local name=$1 overlay=$2
  cp "$second/initramfs.cpio.gz" "$second/$name.cpio.gz"
  (
    cd "$overlay"
    /usr/bin/tar --format=newc --uid 0 --gid 0 -cf - *
  ) | gzip -n >> "$second/$name.cpio.gz"
}

# The release image ships /bin/helper. smoke.exp shortens the SIGTERM grace
# period of this guest on the kernel command line.
EFFECTOS_INITRD="$second/initramfs.cpio.gz" expect scripts/smoke.exp supervision
echo "Supervision checks passed. Serial transcript saved in $out/supervision.log."

# Replace the empty /sys directory with a dangling symlink to exercise ENOENT
# in the same ELF.
mkdir -p "$second/broken-sys"
ln -s /absent-sys-mountpoint "$second/broken-sys/sys"
test_image mount-failure "$second/broken-sys"
EFFECTOS_INITRD="$second/mount-failure.cpio.gz" expect scripts/smoke.exp failed-mount
if grep -aq "EffectOS network: stopping" "$out/mount-failure.log"; then
  echo 'The blocked network service was released although it never started.' >&2
  exit 1
fi
echo "Failure isolation verified: mount-sys failed, network stayed blocked, the shell ran and shutdown released the started services in reverse order. Serial transcript saved in $out/mount-failure.log."

if [[ $EFFECTOS_ARCH == x86_64 ]]; then
  # UEFI firmware starts the image from a USB disk, as a PC does.
  expect scripts/smoke.exp usb
  echo "USB image checks passed: the firmware started EFI/BOOT/BOOTX64.EFI from the stick and the guest powered off. Serial transcript saved in $out/usb.log."
fi
