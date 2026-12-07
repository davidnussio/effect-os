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
cpio="$(brew --prefix cpio)/bin/cpio"
if [[ $("$cpio" --version | head -1) != 'cpio (GNU cpio) 2.15' ]]; then
  echo 'Install GNU cpio 2.15 with Homebrew.' >&2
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
mkdir "$root" "$work/project"
tar -xpf "$cache/alpine-minirootfs-3.25.0-aarch64.tar.gz" -C "$root"
tar -xpf "$cache/libgcc-15.2.0-r9.apk" -C "$root" usr/lib/libgcc_s.so.1
tar -xpf "$cache/libstdc++-15.2.0-r9.apk" -C "$root" usr/lib/libstdc++.so.6 usr/lib/libstdc++.so.6.0.34

tar -xf "$cache/zig-aarch64-macos-0.15.2.tar.xz" -C "$work"
ZIG_GLOBAL_CACHE_DIR="$cache/zig" "$work/zig-aarch64-macos-0.15.2/zig" cc \
  -target aarch64-linux-musl -shared -fPIC -Os -s native/linux.c \
  -o "$root/lib/libeffectos.so"

cp -R src package.json bun.lock tsconfig.json "$work/project/"
(
  cd "$work/project"
  bun install --frozen-lockfile --ignore-scripts
  bun build src/init.ts --compile --target=bun-linux-arm64-musl \
    --compile-executable-path="$runtime" --outfile="$root/effect-init"
)

cat > "$root/init" <<'INIT'
#!/bin/sh
exec /effect-init
INIT
chmod 755 "$root/init" "$root/effect-init"
printf '%s\n' 'NAME="EffectOS"' 'VERSION="0.2-dev"' > "$root/etc/os-release"

# Normalize symlink times too. GNU cpio assigns synthetic inode and device numbers.
(
  cd "$root"
  find . -exec touch -h -t 197001010000.00 {} +
  find . -print0 | sort -z | "$cpio" --null -o -H newc --reproducible --ignore-dirnlink --owner=0:0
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
