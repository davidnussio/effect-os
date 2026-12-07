# EffectOS roadmap

The v0.2 image boots the compiled Bun ELF directly at `/init` from a minimal initramfs. PID 1 mounts its three early filesystems from TypeScript, supervises the serial shell, reaps adopted children and powers the guest off on request. The next milestone is the typed command registry.

## v0.1 — Verified boot and reproducible build

- [x] Preserve the working kernel, initramfs and launcher alongside the source checkpoint. Recovery instructions and baseline checksums are documented in [AGENTS.md](AGENTS.md).
- [x] Pin the ARM64 kernel, Bun compiler and target runtime, Alpine minirootfs and native libraries. Build twice from empty staging directories and compare the kernel and initramfs byte for byte.
- [x] Boot the rebuilt image under QEMU/HVF. Confirm Bun 1.4.5 runs as PID 1 on Linux `7.3.7-1-virt`, exercise `ls`, `cd`, `cat`, `pwd`, `pid` and `help`, and verify proc, sysfs and devtmpfs in `/proc/mounts`.

Run `./scripts/verify-build.sh` to repeat the build comparison and serial checks for the current candidate. For each increment below, boot the candidate on native ARM64 QEMU/HVF, keep its serial transcript, and preserve the v0.1 baseline separately.

## v0.2 — Boot Bun directly as Linux init

- [x] **Move early mounts into an Effect service.** The first increment used a bootstrap that ran `exec /effect-init`. The init entry point supplies the Linux service through a Layer. Its ARM64 musl helper returns errno directly to the FFI call. The guest serial check verified proc, sysfs and devtmpfs in `/proc/mounts`. A second boot with a dangling `/sys` mountpoint reported `mount sysfs on /sys failed (errno 2)`.
- [x] **Boot the compiled Bun ELF at `/init`.** This increment retained the full Alpine rootfs. Archive inspection confirmed an executable AArch64 ELF at `/init`. The serial smoke test resolved `/proc/1/exe` to `/init` and exercised the shell and mounts.
- [x] **Remove the Alpine minirootfs and BusyBox.** The build packages the entries in [the rootfs manifest](scripts/initramfs.mtree) from an empty staging tree. Two unprivileged builds produced identical images. Archive inspection verified file types, modes, owners, both symlink targets and the early console device. The guest exercised the built-in shell over serial, reported console device `5:1` and mounted proc, sysfs and devtmpfs.
- [x] **Supervise PID 1 and test shutdown.** The [init supervisor](src/pid1.ts) subscribes to TERM, INT and CHLD. TERM and INT both request a graceful shutdown: init closes the shell, sends SIGTERM to every process, waits 3 s, sends SIGKILL to the rest, reaps them and powers off. A shell that ends with EOF or fails is restarted on a fresh `/dev/console`, at most once per second. A failed early mount is reported and the shell still starts. Children spawned through the Linux service belong to Bun. The reaper calls `waitpid` with `WNOHANG` only for other PIDs listed in `/proc`, retries on `EINTR` and treats `ECHILD` as success. Each SIGCHLD triggers one full sweep, so coalesced notifications lose nothing, and a 10 s timer sweeps without one. Host tests cover the shutdown order, the SIGKILL escalation, restarts and the reaper.
- [x] **Verify the release image.** A test image appends a static helper at `/test/helper` to a copy of the release archive. Its guest reported status 7 from a Bun-managed child. An orphan showed PPID 1 in `/proc/<pid>/stat` and disappeared after it exited. A SIGINT from the helper shut the guest down, escalating to SIGKILL for an orphan that ignores SIGTERM. The release image has no `/test`. Its guest passed the shell and mount checks, restarted the shell after Ctrl+D, and powered off on `poweroff`. QEMU exited with status 0 within the 60 s test deadline.

## v0.3 — Typed command registry

- [ ] **Define the command contract.** Give each entry a literal name, description, Effect Schema input, output and error contracts, and a handler returning `Effect.Effect<A, E, R>`. Preserve the relationship between command name, arguments and result in TypeScript. Decode shell input at the adapter boundary and let the shell render the returned data.
- [ ] **Migrate the existing commands.** Implement `pwd`, `cd`, `ls` and `cat` through the registry and keep `pid` and `help` usable. Store cwd in a session service. Verify two sessions can change directories independently and compare a direct TypeScript result with its rendering on the guest console.
- [ ] **Add the system commands.** Implement `ps`, `free` and `uptime` from procfs, with explicit units for memory and uptime. Route `uname`, `mount` and `poweroff` through native services. Exercise all ten milestone commands in a Linux boot, running `poweroff` last and checking for guest-initiated shutdown.
- [ ] **Design for typed pipelines, JSON and MCP.** Give streaming commands an element schema and preserve the item, error and service types in `Stream.Stream<A, E, R>`. Use the registry schemas as the source for JSON rendering and future MCP tool descriptions. Keep transport, formatting and privileged tool exposure in the adapters.
