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
  /usr/bin/tar -xf ../initramfs.cpio.gz ./init ./lib
  [[ -f init && -x init && ! -L init ]]
  description=$(file -b init)
  echo "Archived /init: $description"
  [[ $description == "ELF 64-bit LSB "*"executable, ARM aarch64,"* ]]
)
bun scripts/pipeline.ts "$second/inspect" "ls lib | filter type != directory | select name type size | json" > build/expected-lib.json
expect scripts/smoke.exp
echo 'Release image checks passed, including guest poweroff. Serial transcript saved in build/smoke.log.'
diff -u build/expected-lib.json build/guest-lib.json
echo 'The guest pipeline produced the same JSON as the TypeScript pipeline on the host.'

# Linux unpacks concatenated initramfs archives in order. Each test image is a
# copy of the release archive followed by an overlay.
test_image() {
  local name=$1 overlay=$2
  cp "$second/initramfs.cpio.gz" "$second/$name.cpio.gz"
  (
    cd "$overlay"
    /usr/bin/tar --format=newc --uid 0 --gid 0 -cf - *
  ) | gzip -n >> "$second/$name.cpio.gz"
}

mkdir -p "$second/supervision/test"
install -m 0755 build/test-helper "$second/supervision/test/helper"
test_image supervision "$second/supervision"
# The kernel command line shortens the SIGTERM grace period of this guest.
EFFECTOS_CMDLINE="effectos.processes.termGraceSeconds=1" \
  EFFECTOS_INITRD="$second/supervision.cpio.gz" expect scripts/smoke.exp supervision
echo 'Supervision checks passed. Serial transcript saved in build/supervision.log.'

# Replace the empty /sys directory with a dangling symlink to exercise ENOENT
# in the same ELF.
mkdir -p "$second/broken-sys/test"
install -m 0755 build/test-helper "$second/broken-sys/test/helper"
ln -s /absent-sys-mountpoint "$second/broken-sys/sys"
test_image mount-failure "$second/broken-sys"
EFFECTOS_INITRD="$second/mount-failure.cpio.gz" expect scripts/smoke.exp failed-mount
if grep -aq "EffectOS network: stopping" build/mount-failure.log; then
  echo 'The blocked network service was released although it never started.' >&2
  exit 1
fi
echo 'Failure isolation verified: mount-sys failed, network stayed blocked, the shell ran and shutdown released the started services in reverse order. Serial transcript saved in build/mount-failure.log.'
