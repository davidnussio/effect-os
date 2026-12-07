# EffectOS roadmap

The v0.2 development image boots the compiled Bun ELF directly at `/init` from a minimal initramfs and mounts its three early filesystems from TypeScript. The next increment adds process supervision and shutdown to PID 1.

## v0.1 — Verified boot and reproducible build

- [x] Preserve the working kernel, initramfs and launcher alongside the source checkpoint. Recovery instructions and baseline checksums are documented in [AGENTS.md](AGENTS.md).
- [x] Pin the ARM64 kernel, Bun compiler and target runtime, Alpine minirootfs and native libraries. Build twice from empty staging directories and compare the kernel and initramfs byte for byte.
- [x] Boot the rebuilt image under QEMU/HVF. Confirm Bun 1.4.5 runs as PID 1 on Linux `7.3.7-1-virt`, exercise `ls`, `cd`, `cat`, `pwd`, `pid` and `help`, and verify proc, sysfs and devtmpfs in `/proc/mounts`.

Run `./scripts/verify-build.sh` to repeat the build comparison and serial checks for the current candidate. For each increment below, boot the candidate on native ARM64 QEMU/HVF, keep its serial transcript, and preserve the v0.1 baseline separately.

## v0.2 — Boot Bun directly as Linux init

- [x] **Move early mounts into an Effect service.** The first increment used a bootstrap that ran `exec /effect-init`. The init entry point supplies the Linux service through a Layer. Its ARM64 musl helper returns errno directly to the FFI call. The guest serial check verified proc, sysfs and devtmpfs in `/proc/mounts`. A second boot with a dangling `/sys` mountpoint reported `mount sysfs on /sys failed (errno 2)`.
- [x] **Boot the compiled Bun ELF at `/init`.** This increment retained the full Alpine rootfs. Archive inspection confirmed an executable AArch64 ELF at `/init`. The serial smoke test resolved `/proc/1/exe` to `/init` and exercised the shell and mounts.
- [x] **Remove the Alpine minirootfs and BusyBox.** The build packages the entries in [the rootfs manifest](scripts/initramfs.mtree) from an empty staging tree. Two unprivileged builds produced identical images. Archive inspection verified file types, modes, owners, both symlink targets and the early console device. The guest exercised the built-in shell over serial, reported console device `5:1` and mounted proc, sysfs and devtmpfs.
- [ ] **Supervise PID 1 and test shutdown.** Give init ownership of signal subscriptions, shell lifetime and shutdown ordering. Define TERM and INT behavior and keep PID 1 alive through shell EOF and recoverable failures. Coordinate with Bun’s child-status handling before adding a nonblocking reaper for adopted children. Handle coalesced SIGCHLD notifications, interrupted waits and the no-children case.
- [ ] **Verify the release image.** In a test guest, check that a Bun-managed child reports its expected exit status and an adopted child disappears from procfs after exit. Then boot the release image without test helpers, run the shell and mount checks, request graceful shutdown and confirm QEMU exits within the test deadline.

## v0.3 — Typed command registry

- [ ] **Define the command contract.** Give each entry a literal name, description, Effect Schema input, output and error contracts, and a handler returning `Effect.Effect<A, E, R>`. Preserve the relationship between command name, arguments and result in TypeScript. Decode shell input at the adapter boundary and let the shell render the returned data.
- [ ] **Migrate the existing commands.** Implement `pwd`, `cd`, `ls` and `cat` through the registry and keep `pid` and `help` usable. Store cwd in a session service. Verify two sessions can change directories independently and compare a direct TypeScript result with its rendering on the guest console.
- [ ] **Add the system commands.** Implement `ps`, `free` and `uptime` from procfs, with explicit units for memory and uptime. Route `uname`, `mount` and `poweroff` through native services. Exercise all ten milestone commands in a Linux boot, running `poweroff` last and checking for guest-initiated shutdown.
- [ ] **Design for typed pipelines, JSON and MCP.** Give streaming commands an element schema and preserve the item, error and service types in `Stream.Stream<A, E, R>`. Use the registry schemas as the source for JSON rendering and future MCP tool descriptions. Keep transport, formatting and privileged tool exposure in the adapters.
