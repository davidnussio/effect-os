# EffectOS

EffectOS is an experimental ARM64 Linux userspace built with Bun, TypeScript and Effect v4. In the v0.2 development image, Linux starts the compiled Bun executable at `/init` as PID 1. A TypeScript service mounts proc, sysfs and devtmpfs before the serial shell starts. This milestone retains the full Alpine root filesystem.

## Build and verify

Use an Apple Silicon Mac running native Bun 1.4.5 (revision `a7733435c`), Homebrew GNU cpio 2.15, QEMU with HVF, and Expect. To install cpio and QEMU, run `brew install cpio qemu`.

From the repository root, reproduce and test the image with one command:

```sh
./scripts/verify-build.sh
```

This builds twice from empty directories and compares the kernel and initramfs byte for byte. It checks that the archived `/init` is an executable AArch64 ELF, then boots Linux and verifies the target of `/proc/1/exe`, the mounts and the shell. A second guest boot replaces the empty `/sys` mountpoint with a dangling symlink and checks the mount error. The serial transcripts are `build/smoke.log` and `build/mount-failure.log`.

The first build downloads the pinned native inputs, including the Zig cross-compiler for the mount library, and installs frozen Bun dependencies. Keep `build/cache/` to reuse them. Output hashes are in `build/SHA256SUMS`. For host checks, run `bun install --frozen-lockfile`, `bun run typecheck` and `bun test`.

For a single build and an interactive boot, run:

```sh
./build.sh
./boot.sh
```

At the guest prompt, try `pid`, `ls /proc` or `cat /proc/mounts`. Press **Ctrl+A**, then **X** to quit QEMU. The guest entry point is [src/init.ts](src/init.ts).

The architecture and baseline recovery procedure are in [AGENTS.md](AGENTS.md). The milestone plan and its boot checks are in [ROADMAP.md](ROADMAP.md).
