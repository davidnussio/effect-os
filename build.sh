#!/usr/bin/env bash
# Builds the kernel and initramfs for one architecture:
#   ./build.sh                        ARM64, for QEMU on a Mac, into build/
#   EFFECTOS_ARCH=x86_64 ./build.sh   x86_64, into build/x86_64/, with the
#                                     EFI executable and the USB disk image
# An argument names another output directory.
set -euo pipefail
export LC_ALL=C TZ=UTC COPYFILE_DISABLE=1
umask 022
cd "$(dirname "$0")"
repo=$PWD
arch=${EFFECTOS_ARCH:-aarch64}

# What differs between the two architectures. `modules` are the kernel
# modules of the network service, in load order.
case $arch in
  aarch64)
    default_out=build
    bun_name=bun-linux-aarch64-musl
    bun_target=bun-linux-arm64-musl
    apk_suffix=
    kernel=vmlinuz-virt
    kernel_apk=linux-virt-7.3.9-r0.apk
    release=7.3.9-0-virt
    modules=(net/core/failover drivers/net/net_failover drivers/net/virtio_net)
    ;;
  x86_64)
    default_out=build/x86_64
    bun_name=bun-linux-x64-musl
    bun_target=bun-linux-x64-musl
    apk_suffix=-x86_64
    kernel=vmlinuz-lts
    kernel_apk=linux-lts-7.3.9-r0-x86_64.apk
    release=7.3.9-0-lts
    # Alpine's lts kernel has the whole virtio stack as modules.
    modules=(
      drivers/virtio/virtio_ring drivers/virtio/virtio
      drivers/virtio/virtio_pci_legacy_dev drivers/virtio/virtio_pci_modern_dev drivers/virtio/virtio_pci
      net/core/failover drivers/net/net_failover drivers/net/virtio_net
    )
    ;;
  *)
    echo "Unknown EFFECTOS_ARCH: $arch (use aarch64 or x86_64)." >&2
    exit 1
    ;;
esac

out=${1:-$default_out}
cache=$repo/build/cache
export BUN_INSTALL_CACHE_DIR="$cache/bun-install"
mkdir -p "$out" "$cache"
out=$(cd "$out" && pwd)
work=$(mktemp -d "$out/.build.XXXXXXXX")
trap 'rm -rf "$work"' EXIT

bun_revision=1.4.5+a7733435c
if [[ $(uname -sm) != 'Darwin arm64' || $(bun --revision) != "$bun_revision" ]]; then
  echo "Use native Apple Silicon macOS with Bun $bun_revision." >&2
  exit 1
fi

digest() { shasum -a 256 "$1" | cut -d ' ' -f 1; }

while read -r sha target name url; do
  [[ -n "$sha" && "$sha" != \#* ]] || continue
  [[ "$target" == any || "$target" == "$arch" ]] || continue
  if [[ ! -f "$cache/$name" || $(digest "$cache/$name") != "$sha" ]]; then
    echo "Fetching $name"
    curl --fail --silent --show-error --location --retry 2 "$url" -o "$work/$name"
    if [[ $(digest "$work/$name") != "$sha" ]]; then
      echo "Checksum mismatch for $name" >&2
      exit 1
    fi
    mv "$work/$name" "$cache/$name"
  fi
done < scripts/inputs.lock

runtime="$work/$bun_name"
unzip -p "$cache/$bun_name-1.4.5.zip" "$bun_name/bun" > "$runtime"
chmod 755 "$runtime"

root="$work/rootfs"
mkdir -p "$root/bin" "$root/etc" "$root/lib" "$root/usr/lib" "$work/project"
tar -xpf "$cache/musl-1.2.6-r7$apk_suffix.apk" -C "$root" "lib/ld-musl-$arch.so.1"
tar -xpf "$cache/libgcc-15.2.0-r9$apk_suffix.apk" -C "$root" usr/lib/libgcc_s.so.1
tar -xpf "$cache/libstdc++-15.2.0-r9$apk_suffix.apk" -C "$root" usr/lib/libstdc++.so.6.0.34

# The network driver is a module in Alpine's kernels. The kernel cannot
# decompress modules, so stage the ones it needs uncompressed; their
# signatures are part of the uncompressed files. network.load tells the
# network service what to load, in this order.
module_root=lib/modules/$release
for module in "${modules[@]}"; do
  mkdir -p "$root/$module_root/kernel/$(dirname "$module")"
  tar -xOf "$cache/$kernel_apk" "$module_root/kernel/$module.ko.gz" | gzip -dc > "$root/$module_root/kernel/$module.ko"
done
printf '%s\n' "${modules[@]}" > "$root/$module_root/network.load"

zig() { ZIG_GLOBAL_CACHE_DIR="$cache/zig" "$work/zig-aarch64-macos-0.15.2/zig" "$@"; }
tar -xf "$cache/zig-aarch64-macos-0.15.2.tar.xz" -C "$work"
zig cc -target "$arch-linux-musl" -shared -fPIC -Os -s native/linux.c -o "$root/lib/libeffectos.so"
# A static program for trying process management from the shell.
zig cc -target "$arch-linux-musl" -static -Os -s native/helper.c -o "$root/bin/helper"
zig cc -target "$arch-linux-musl" -static -Os -s native/ping.c -o "$root/bin/ping4"
printf 'nameserver 10.0.2.3\n' > "$root/etc/resolv.conf"
printf '127.0.0.1 localhost\n' > "$root/etc/hosts"
bun scripts/seed.ts "$root"

cp -R src package.json bun.lock tsconfig.json "$work/project/"
(
  cd "$work/project"
  bun install --frozen-lockfile --ignore-scripts
  if [[ -n ${EFFECTOS_AOT_BUN:-} ]]; then
    # Experimental: compile init to machine code with `bun compile`. It only
    # builds for the platform it runs on, so it runs in an Alpine arm64
    # container, with EFFECTOS_AOT_BUN the bun-linux-aarch64-musl executable
    # of a Bun that has it. The executable carries that Bun's runtime.
    if [[ $arch != aarch64 ]]; then
      echo "EFFECTOS_AOT_BUN only builds aarch64." >&2
      exit 1
    fi
    docker run --rm --platform linux/arm64 \
      -v "$work/project:/project" -v "$EFFECTOS_AOT_BUN:/usr/local/bin/bun:ro" -v "$root:/rootfs" \
      -w /project alpine:3.25 \
      sh -c 'apk add -q libstdc++ libgcc && bun compile src/init.ts --outfile /rootfs/init'
  else
    bun build src/init.ts --compile --target="$bun_target" \
      --compile-executable-path="$runtime" --outfile="$root/init"
  fi
)

printf '%s\n' 'NAME="EffectOS"' 'VERSION="0.6.1-dev"' > "$root/etc/os-release"
cp scripts/effectos.conf "$root/etc/effectos.conf"

# The manifest is the entries every image has plus those of this
# architecture: the musl loader, the modules and their directories.
{
  sed -n '1,2p' scripts/initramfs.mtree
  {
    sed '1,2d' scripts/initramfs.mtree
    echo "./lib/ld-musl-$arch.so.1 type=file mode=0755"
    echo "./lib/libc.musl-$arch.so.1 type=link mode=0777 link=ld-musl-$arch.so.1"
    echo "./$module_root/network.load type=file mode=0644"
    for module in "${modules[@]}"; do
      echo "./$module_root/kernel/$module.ko type=file mode=0644"
      directory=$module_root/kernel/$module
      while directory=$(dirname "$directory"); [[ "$directory" != lib ]]; do
        echo "./$directory type=dir mode=0755"
      done
    done
  } | sort -u
} > "$work/initramfs.mtree"

# mtree supplies the guest modes, symlinks and console device. Passing through
# ustar drops host inode and filesystem numbers before bsdtar writes newc.
(
  cd "$root"
  /usr/bin/tar --format=ustar -cf - "@$work/initramfs.mtree" |
    /usr/bin/tar --format=newc -cf - @-
) | bun -e '
  import { pipeline } from "node:stream/promises"
  import { createGzip } from "node:zlib"
  await pipeline(process.stdin, createGzip({ level: 9 }), process.stdout)
' > "$work/initramfs.cpio.gz"

artifacts=("$kernel" initramfs.cpio.gz)
# The package holds the kernel that its modules were built for.
tar -xOf "$cache/$kernel_apk" "boot/$kernel" > "$work/$kernel"
if [[ $arch == x86_64 ]]; then
  # A real machine has no launcher to pass the kernel, the initramfs and a
  # command line. systemd's EFI stub carries all three in one executable,
  # which the firmware starts from a USB stick. The console is the screen,
  # and the network stays on loopback until the image ships a driver for
  # the machine's interface.
  cmdline='console=tty0 rdinit=/init hostname=effectos quiet effectos.network.interface=lo'
  tar -xOf "$cache/systemd-efistub-262.2-r0-x86_64.apk" usr/lib/systemd/boot/efi/linuxx64.efi.stub > "$work/linuxx64.efi.stub"
  bun scripts/uki.ts "$work/linuxx64.efi.stub" "$work/effectos.efi" \
    .osrel="$root/etc/os-release" .cmdline=text:"$cmdline" .uname=text:"$release" \
    .initrd="$work/initramfs.cpio.gz" .linux="$work/$kernel"
  bun scripts/usb-image.ts "$work/effectos.efi" "$work/effectos-usb.img"
  artifacts+=(effectos.efi effectos-usb.img)
fi

(cd "$work" && shasum -a 256 "${artifacts[@]}" > SHA256SUMS)
for artifact in "${artifacts[@]}" initramfs.mtree SHA256SUMS; do
  mv "$work/$artifact" "$out/$artifact"
done
cat "$out/SHA256SUMS"
