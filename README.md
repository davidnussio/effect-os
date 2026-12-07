# EffectOS

EffectOS is an experimental ARM64 Linux userspace built with Bun, TypeScript and Effect v4. Its v0.1 initramfs boots to a serial shell with Bun running as PID 1.

## Build and verify

Use an Apple Silicon Mac running native Bun 1.4.5 (revision `a7733435c`), Homebrew GNU cpio 2.15, QEMU with HVF, and Expect. To install cpio and QEMU, run `brew install cpio qemu`.

From the repository root, reproduce and test the image with one command:

```sh
./scripts/verify-build.sh
```

This builds twice from empty directories, compares the kernel and initramfs byte for byte, then boots Linux and exercises the shell over the serial console. The first run downloads the pinned native inputs and frozen Bun dependencies. Keep `build/cache/` to reuse them. See `build/SHA256SUMS` for the output hashes and `build/smoke.log` for the guest transcript.

For a single build and an interactive boot, run:

```sh
./build.sh
./boot.sh
```

At the guest prompt, try `pid`, `ls /proc` or `cat /proc/mounts`. Press **Ctrl+A**, then **X** to quit QEMU. The guest entry point is [src/init.ts](src/init.ts).

The architecture and baseline recovery procedure are in [AGENTS.md](AGENTS.md). The milestone plan and its boot checks are in [ROADMAP.md](ROADMAP.md).
