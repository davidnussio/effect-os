# EffectOS

EffectOS runs a TypeScript userspace on an ARM64 Linux kernel. Each command should be callable as an Effect from TypeScript. The shell supplies input and renders results. System services own native operations, Layers supply their implementations, and typed Streams will carry pipeline elements.

## Verified v0.1 baseline

The source checkpoint is `973f731485efc1180a9ab71b7215c631d74f04f2`. The corresponding kernel, initramfs and launcher have a separate local copy in `baselines/v0.1/`. From this checkout, boot that copy with:

```sh
(cd baselines/v0.1 && shasum -a 256 -c SHA256SUMS && ./boot.sh)
```

Only the checksum manifest is versioned in that directory. A fresh clone needs the matching image pair to replay this baseline. The launcher can be recovered from `boot.sh` at the source checkpoint. Keep the baseline outside staging and cleanup paths when changing the build.

| Stage | Current implementation |
| --- | --- |
| Host build | `build.sh` verifies pinned ARM64 inputs, stages Alpine and its native libraries in an empty directory, compiles `src/init.ts` with Bun for `bun-linux-arm64-musl`, and packages the staged tree with GNU cpio and Bun’s gzip implementation. `index.ts` is a host-side starter file. |
| Kernel entry | `boot.sh` starts QEMU's ARM64 virt machine with HVF, two CPUs, 1 GiB RAM and a serial console. The kernel unpacks the initramfs and runs `/init`. |
| Bootstrap | `/init` is a BusyBox shell script. It mounts proc, sysfs and devtmpfs, then uses `exec /effect-init` so the compiled Bun program inherits PID 1. |
| Shell | `src/init.ts` runs one Effect program. Readline supplies lines, a command table dispatches them, and handlers write results to stdout. Filesystem calls use Bun's Node-compatible APIs. `cd` changes the process-wide working directory. |
| PID 1 | The shell refuses `exit` and stays alive after EOF. The application has no explicit shutdown or child-reaping policy. |

The preserved image booted on Apple Silicon with QEMU 11.1.4/HVF. The serial check observed Linux `7.3.7-1-virt`, Bun `1.4.5` and PID 1. It exercised `ls`, `cd`, `cat`, `pwd`, `pid` and `help`, read all three filesystem types and mountpoints from `/proc/mounts`, and received a new prompt after `exit`. The host then terminated QEMU. Guest-initiated poweroff is a later acceptance test.

### Reproducible v0.1 build

The native input manifest is `scripts/inputs.lock`. Each entry pins the release URL and SHA-256 of the file used in the image. The Alpine 3.25.0 minirootfs supplies musl 1.2.6-r7, its loader and the BusyBox bootstrap. Bun needs `libstdc++.so.6`, which also needs `libgcc_s.so.1`. The build explicitly extracts these libraries and the C++ SONAME link from their ARM64 15.2.0-r9 APKs.

The build checks the native macOS Bun compiler revision and passes the verified Linux musl executable to the compiler. Each invocation installs the frozen JS dependencies into an empty project and stages the guest separately. The cache in `build/cache/` can be archived to retain the inputs if a release server retires an APK. Future inputs should follow the same version-and-hash convention.

The archive builder uses UTC, a fixed umask, archive permissions, sorted paths, epoch timestamps (including symlinks), root ownership and synthetic inode/device numbers. Bun compresses the stream at a fixed level. `scripts/verify-build.sh` compares both artifacts byte for byte across two clean builds, boots the result and records the serial transcript. For this source, the rebuilt initramfs SHA-256 is `edaf265d31c773cca8923267f0c6eb22287323e3bbf343997bc0d38ede567e27`. The kernel matches the original baseline.

### x86_64 build and USB image

`EFFECTOS_ARCH=x86_64` selects the second architecture in `build.sh`, `boot.sh`, `scripts/smoke.exp` and `scripts/verify-build.sh`; without it they work on ARM64 as before. The x86_64 outputs and transcripts are in `build/x86_64/`. Besides the kernel and initramfs the build writes `effectos.efi`, systemd's EFI stub with the kernel, initramfs and command line appended by `scripts/uki.ts`, and `effectos-usb.img`, the GPT and FAT32 disk that `scripts/usb-image.ts` writes around it. `scripts/boot-usb.sh` boots that disk in QEMU with UEFI firmware. `scripts/initramfs.mtree` holds the entries common to both architectures. The build adds the musl loader, the network modules and `network.load`, and writes the complete manifest to the output directory.

## Implementation milestones

Follow the [roadmap](ROADMAP.md) for the implementation order and guest acceptance checks. Use the Effect API shipped in the lockfile. Host-side type checks and service tests complement the guest boot at every milestone.
