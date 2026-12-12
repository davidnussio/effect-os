#!/usr/bin/env bash
set -euo pipefail
export LC_ALL=C TZ=UTC COPYFILE_DISABLE=1
umask 022
cd "$(dirname "$0")"
repo=$PWD
out=${1:-build}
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

while read -r sha name url; do
  [[ -n "$sha" && "$sha" != \#* ]] || continue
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

runtime="$work/bun-linux-aarch64-musl"
unzip -p "$cache/bun-linux-aarch64-musl-1.4.5.zip" bun-linux-aarch64-musl/bun > "$runtime"
chmod 755 "$runtime"

root="$work/rootfs"
mkdir -p "$root/bin" "$root/etc" "$root/lib" "$root/usr/lib" "$work/project"
tar -xpf "$cache/musl-1.2.6-r7.apk" -C "$root" lib/ld-musl-aarch64.so.1
tar -xpf "$cache/libgcc-15.2.0-r9.apk" -C "$root" usr/lib/libgcc_s.so.1
tar -xpf "$cache/libstdc++-15.2.0-r9.apk" -C "$root" usr/lib/libstdc++.so.6.0.34

# virtio-net is a module in Alpine's virt kernel. This kernel cannot
# decompress modules, so stage the three it needs uncompressed; their
# signatures are part of the uncompressed files.
modules=lib/modules/7.3.7-1-virt/kernel
for module in net/core/failover drivers/net/net_failover drivers/net/virtio_net; do
  mkdir -p "$root/$modules/$(dirname "$module")"
  tar -xOf "$cache/linux-virt-7.3.7-r1.apk" "$modules/$module.ko.gz" | gzip -dc > "$root/$modules/$module.ko"
done

tar -xf "$cache/zig-aarch64-macos-0.15.2.tar.xz" -C "$work"
ZIG_GLOBAL_CACHE_DIR="$cache/zig" "$work/zig-aarch64-macos-0.15.2/zig" cc \
  -target aarch64-linux-musl -shared -fPIC -Os -s native/linux.c \
  -o "$root/lib/libeffectos.so"
# A static program for trying process management from the shell.
ZIG_GLOBAL_CACHE_DIR="$cache/zig" "$work/zig-aarch64-macos-0.15.2/zig" cc \
  -target aarch64-linux-musl -static -Os -s native/helper.c \
  -o "$root/bin/helper"

ZIG_GLOBAL_CACHE_DIR="$cache/zig" "$work/zig-aarch64-macos-0.15.2/zig" cc \
  -target aarch64-linux-musl -static -Os -s native/ping.c \
  -o "$root/bin/ping4"
printf 'nameserver 10.0.2.3\n' > "$root/etc/resolv.conf"
printf '127.0.0.1 localhost\n' > "$root/etc/hosts"
bun scripts/seed.ts "$root"

cp -R src package.json bun.lock tsconfig.json "$work/project/"
(
  cd "$work/project"
  bun install --frozen-lockfile --ignore-scripts
  bun build src/init.ts --compile --target=bun-linux-arm64-musl \
    --compile-executable-path="$runtime" --outfile="$root/init"
)

printf '%s\n' 'NAME="EffectOS"' 'VERSION="0.6.1-dev"' > "$root/etc/os-release"
cp scripts/effectos.conf "$root/etc/effectos.conf"

# mtree supplies the guest modes, symlinks and console device. Passing through
# ustar drops host inode and filesystem numbers before bsdtar writes newc.
(
  cd "$root"
  /usr/bin/tar --format=ustar -cf - "@$repo/scripts/initramfs.mtree" |
    /usr/bin/tar --format=newc -cf - @-
) | bun -e '
  import { pipeline } from "node:stream/promises"
  import { createGzip } from "node:zlib"
  await pipeline(process.stdin, createGzip({ level: 9 }), process.stdout)
' > "$work/initramfs.cpio.gz"

cp "$cache/vmlinuz-virt-7.3.7-1" "$work/vmlinuz-virt"
(cd "$work" && shasum -a 256 vmlinuz-virt initramfs.cpio.gz > SHA256SUMS)
for artifact in vmlinuz-virt initramfs.cpio.gz SHA256SUMS; do
  mv "$work/$artifact" "$out/$artifact"
done
cat "$out/SHA256SUMS"
