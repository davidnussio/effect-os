# EffectOS roadmap

The v0.2 image boots the compiled Bun ELF directly at `/init` from a minimal initramfs. PID 1 mounts its three early filesystems from TypeScript, supervises the serial shell, reaps adopted children and powers the guest off on request. In v0.3 all ten milestone commands run through a typed registry and describe themselves as MCP tools. In v0.4 their results flow through typed pipelines and render as a table, JSON, CSV or text. In v0.5 init became a graph of services with their own status, restarts and reverse shutdown order, configured with Effect Config, logging in structure and bringing up the network. v0.6 is in progress: external programs are scoped resources, and fibers have their own listing; job control, schedules and tracing remain.

## Design principles

EffectOS keeps the Linux kernel and native libraries. It replaces the Unix userspace conventions above them with their Effect equivalents.

| Traditional Unix | EffectOS |
| --- | --- |
| A command is an executable | A command is an Effect |
| Text arguments | Input decoded with Effect Schema |
| Text output | Typed data, rendered by the shell |
| Exit code | Typed errors |
| Byte pipes | Effect Streams |
| Environment variables | Effect Config |
| Daemons | Effect services |
| Implicit dependencies | Context and Layers |
| Concurrent processes | Linux processes and fibers, kept distinct |
| Resource cleanup | Scope |
| Text logs | Structured logging |
| Debugging | Tracing and metrics |
| cron | Effect Schedule |

- **Every command has a contract.** A command declares its name, description, input, output and error schemas, and an `execute` function returning `Effect.Effect<Output, Error, Requirements>`. It can be documented, validated, composed and tested without the shell. `ls` returns entries with a name, path, type, size and modification time instead of printing them.
- **One implementation, three interfaces.** The shell serves people, the TypeScript API serves developers and MCP serves AI agents. All three call the same command registry, which owns schemas, permissions, execution and tracing. A new command is available in all three without adapter-specific code.
- **Booting builds the dependency graph.** System services are Layers. Starting the system means building their graph, and shutting it down means releasing it in reverse order.
- **Processes and fibers stay separate.** Fibers share the init process and its privileges. Linux processes provide address-space isolation and kernel-enforced permissions. Untrusted or third-party code runs in a Linux process, never only in a fiber.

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

- [x] **Define the command contract.** [A command](src/command.ts) has a literal name, a description, Effect Schema input, output and error contracts, an argument mapping for text adapters and an `execute` handler returning `Effect.Effect<A, E, R>`. `invoke` decodes untyped input with the input schema before executing. `Command.registry` rejects duplicate names, and `registry.run(name, input)` derives the input, result, error and service types from the literal name. Host type checks reject a missing input field, a wrong result type and an unknown name. The shell splits words with single and double quotes, maps them to input fields and decodes them at that boundary. A decoding error names the field and prints the command's synopsis.
- [x] **Migrate the existing commands.** `ls`, `cd`, `cat`, `pwd`, `pid`, `run`, `help` and `poweroff` are [registry commands](src/commands/). `ls` returns entries with a name, path, type, size and modification time. The type is `file`, `directory`, `symlink`, `character-device`, `block-device`, `fifo` or `socket`. Failures are typed `FileSystemError`, `SpawnError` and `PowerError` values. A [session service](src/session.ts) holds the working directory, so commands no longer change the process cwd, and `run` starts programs in the session directory. The [text renderer](src/render.ts) prints records as `key: value` lines and arrays of records as tables. Host tests verify that two sessions change directories independently and that the shell's `ls` output is the rendering of the entries returned to TypeScript. The guest passed the release, supervision and failed-mount checks with the new output, including `help`, the `ls /` table, a schema error for `cat` without a path and `ENOTDIR` for `cd /init`.
- [x] **Add the system commands.** `ps`, `free` and `uptime` read procfs through a [`Procfs` service](src/procfs.ts) whose root tests replace with fixtures. Field names carry their units: `residentBytes`, `totalBytes`, `uptimeSeconds`. `ps` handles command names that contain spaces and parentheses, shows kernel threads as `[name]` and skips processes that exit during the scan. `uname` calls `uname(2)` through the native library. `mount` lists `/proc/mounts`, or mounts a filesystem type through the Linux service, and its input schema requires both a type and a target or neither. `poweroff` asks init through a `Power` service that only PID 1 provides, instead of signaling itself. The release guest ran `pwd`, `cd`, `ls`, `cat`, `ps`, `free`, `uptime`, `uname`, `mount` and `poweroff`, mounted a tmpfs on `/root`, and powered off with `poweroff` last; QEMU exited with status 0. The failed-mount guest checked that an external SIGTERM still shuts down the system.
- [x] **Design for typed pipelines, JSON and MCP.** The [design note](docs/design/commands.md) describes the contract, the pipeline model and the adapters. `Command.stream` defines a command by its element schema and a `Stream.Stream<A, E, R>`. `ls` and `ps` stream, and `registry.stream(name, input)` keeps their element, error and service types; the compiler rejects a non-streaming name. Command schemas must not need services, so any adapter can decode and encode them. `| json` encodes a result through the output schema, with dates as ISO strings. Other stages are rejected before the command runs. Each command declares capabilities, and the [MCP adapter](src/adapters/mcp.ts) builds `effect/ai` tools from the registry. By default it exposes only read-only commands, marks `run` and `poweroff` as destructive and derives parameters, results and errors from the command schemas. Commands without arguments use an input whose JSON Schema is an object, as MCP requires. The adapter is not in the guest image. Host tests cover the stream types, JSON and tool definitions. The release guest checked `uname | json`, `ls / | json` and the rejected stage.

## v0.4 — Structured output and typed pipelines

- [x] **Parse pipelines into typed stages.** The [planner](src/pipeline.ts) reads the element's fields from the schema AST before the source command runs. It rejects an unknown field, a comparison that does not fit the field, a bad literal, an unknown stage or a renderer that is not last, and names the stage and the field. `ls /etc | filter size > 1MB | sort size desc | select name size` works as written. `Bytes` and `Seconds` schemas carry a unit annotation, so `1MB`, `4KiB`, `90s`, `5m` and `"2 hours"` decode through Effect's `ByteSize` and `Duration`. Host tests check that no planning error reads procfs.
- [x] **Add the generic stages.** [`filter`, `sort`, `select` and `take`](src/stages.ts) map a `Stream.Stream<A, E, R>` and keep its error and service types. From TypeScript they are typed by field name, and `select` narrows the element type with `Pick`. Text appears only in the final renderer.
- [x] **Render at the end of the pipeline.** `table` is the default and right-aligns numbers; `json`, `csv` and `text` are the other renderers. JSON and CSV encode rows with the final element schema. A host test compares the shell's JSON with the same pipeline written in TypeScript. In the guest, `ls /lib | select name type size | json` produced the same bytes as that pipeline run from TypeScript on the host against `/lib` extracted from the same archive. The guest also ran filters on `ps`, `ls /` and `mount`, CSV output and a planning error.
- [x] **Stop pipelines cleanly.** Host tests use a procfs fake that counts open reads. `ps | filter pid > 0 | take 1` over 10,000 processes read the files of at most three processes and left no read open. Interrupting `ps | filter pid > 0 | sort pid desc` mid-scan closed every open read, and no further read happened afterwards.

## v0.5 — Layer-based service manager

- [x] **Compose the system from Layers.** Init is a [graph of services](src/pid1.ts): `kernel`, `signals`, `power`, `mount-proc`, `mount-sys`, `mount-dev`, `procfs`, `processes` and `shell`. Each [service](src/services.ts) is a Layer with a name, the services it needs and an optional long-running `run`. `ServiceGraph.add` accepts a service only if the services before it provide everything its Layer and `run` require, so a wrong order does not compile. Each service starts in its own scope. Shutdown closes the scopes in reverse start order: the shell stops, `processes` stops every process, the mounts are released, and releasing `power` powers off. This replaces the fixed sequence of v0.2. A host test checks the full release order, and the release guest logged it during `poweroff`.
- [x] **Track service state.** The manager records each service's status, dependencies, start time, restarts, fiber and last error. The `services` command returns them as data, so `services | filter status != running` works. A failed `run` restarts on an Effect Schedule with exponential backoff and stops after a limit; host tests cover a run that recovers after two restarts and one that gives up. A service that fails to start blocks only its dependents. In the failed-mount guest, `mount-sys` failed while `mount-dev` and the shell ran, and `/dev` was mounted, which the fixed sequence of v0.2 skipped.
- [x] **Read configuration and log in structure.** A `config` service reads [settings](src/settings.ts) with Effect Config from `/etc/effectos.conf` and from `effectos.*` words on the kernel command line, which win. Units are part of the names (`processes.termGraceSeconds`), because the command line cannot hold "5 seconds". An invalid value is logged and every setting falls back to its default, so a typo cannot keep the shell from starting. The `processes` and `shell` services read their timings from it, and the `config` command shows each value with its source. The service graph now also types what a service's `run` needs, which caught the shell reading settings it had not declared. [Logs](src/logs.ts) go through Effect's Logger with a `service` annotation, to the console and to a bounded buffer that the `logs` command streams with time, level, service and message. The image ships a commented `/etc/effectos.conf`, and `boot.sh` passes `EFFECTOS_CMDLINE` to the kernel. The release guest showed the setting from the file and the shell's log entries; the supervision guest took a 1 s SIGTERM grace from the command line.
- [x] **Bring up the network.** Alpine's virt kernel builds virtio-net as a module, so the build pins `linux-virt-7.3.7-r1.apk` and stages `failover`, `net_failover` and `virtio_net` uncompressed, because this kernel cannot decompress modules. The [network service](src/network.ts) loads them with `finit_module`, brings up `lo` and the configured interface, and sets the IPv4 address and default route with `ioctl` from `network.*` settings; releasing it takes the interface down. `boot.sh` attaches a virtio-net device on QEMU's user network, and the shipped `/etc/effectos.conf` sets its addresses. The `ip` command returns each interface's name, state, MAC address, MTU and IPv4 address as typed data. In the release guest, `eth0` had `10.0.2.15/24` and `lo` had `127.0.0.1/8`.
- [x] **Verify failure isolation.** `network` needs `mount-sys`. In the failed-mount guest, `mount-sys` failed and `network` stayed blocked with `needs mount-sys`, while devtmpfs, the other services and the shell ran. `services` reported both, and `ip` answered that the network service is not running. An external SIGTERM released the started services in reverse order, and `verify-build.sh` checks that the transcript has no release of the network service, which never started.

## v0.6 — Fibers and processes

- [x] **Manage external processes in a Scope.** The [`ProcessManager`](src/processes.ts) spawns a program as a scoped resource, through the Linux service in PID 1 so the reaper never takes a status that Bun waits for. Its output is a byte stream, and `lines` decodes UTF-8 into lines. When the scope closes while the program runs, the manager sends SIGTERM, then SIGKILL after a grace period. `run` keeps the console output and stops its program when interrupted. The new `exec` command streams a program's output as `{ source, line }` elements and fails with the exit status of a failing program. In the supervision guest, `exec /test/helper count | take 2` printed two lines and left no `helper` process; host tests cover SIGKILL for a program that ignores SIGTERM.
- [x] **List processes and fibers.** Each command has one element schema so that pipelines stay typed, so `ps` keeps listing Linux processes and a new `fibers` command lists the named fibers of PID 1 with their own fields: id, name, owner and start time. The service manager registers every service's `run` fiber. `kill 123 INT` signals a process; `kill #12` interrupts a fiber and refuses a signal. Service fibers belong to the service manager, so `kill` refuses to interrupt them, and PID 1 itself stops only with `poweroff`. In the supervision guest, `kill` stopped an orphan that init then reaped.
- [ ] **Add job control.** Run a pipeline in the background with `&`, list it with `jobs`, bring it back with `fg` and stop it with `kill`. Give the shell a controlling terminal so Ctrl+C interrupts the foreground job and not init.
- [ ] **Schedule recurring work.** Replace cron with jobs declared as Effect Schedules, listed and cancelled from the shell.
- [ ] **Trace commands.** Record a span for each command and pipeline stage, with metrics for duration and failures. A command returns recent traces as typed data.
- [ ] **Verify cleanup.** In a test guest, interrupt a background pipeline that spawned processes. No fiber remains in `ps`, and no child remains in `/proc`.

## v0.7 — Automatic MCP exposure

- [ ] **Generate tools from the registry.** A generic adapter derives each MCP tool's JSON Schema from the command's input and output schemas and maps typed errors to tool errors. No command contains MCP-specific code.
- [ ] **Choose a transport.** Serve MCP over a second virtio serial port or over the network. Connect from an MCP client on the host.
- [ ] **Enforce permissions.** Each command declares its capabilities, such as reading files, writing files, controlling processes or powering off. The adapter exposes only an allowlist from Config, and every call is logged and traced.
- [ ] **Verify the adapter.** From the host, list the tools, call `ls` and compare the result with the TypeScript API. Calling a command outside the allowlist, such as `poweroff`, returns a typed permission error and leaves the guest running.

## v0.8 — Programmable TypeScript shell

- [ ] **Evaluate TypeScript in the shell.** Commands are available as typed functions, so a session can bind and reuse their results. Completion and help are generated from the schemas.
- [ ] **Run scripts.** Execute `.ts` files as Effect programs with access to the registry, in a separate Linux process with only the capabilities they declare.
- [ ] **Verify equivalence.** A script and the equivalent shell pipeline return equal data on the guest.

## v0.9 — Package manager for Effect commands

- [ ] **Define the package format.** A manifest lists the commands, their schemas, required services and capabilities, a version and a content hash. Packages contain bundled JavaScript.
- [ ] **Install, update and remove packages.** Verify hashes and signatures against a repository, record installed versions in a lockfile and keep installs reproducible. Installed commands join the registry at runtime and appear in the shell, TypeScript and MCP.
- [ ] **Isolate package code.** Run commands from packages in their own Linux process unless the package is configured as trusted.
- [ ] **Verify the lifecycle.** Install a sample package and call its command from all three interfaces. Remove it and check that the command is gone. A package with a modified file is rejected.

## x86 — USB boot on a 2018 Huawei MateBook X Pro

This milestone is separate from the version numbers. It can start once v0.5 is done and does not block the others. Hardware details come from the 2018 model's common configuration and must be confirmed with `lspci` and `lsusb` from a live USB.

- [ ] **Build for x86_64.** Parameterise `build.sh` and `scripts/inputs.lock` by architecture: Bun `bun-linux-x64-musl`, x86_64 Alpine packages for musl and the C++ runtime, Zig for `x86_64-linux-musl`, and Alpine's `lts` kernel instead of `virt`. Keep the ARM64 build unchanged. Two clean x86_64 builds must produce identical bytes.
- [ ] **Make a bootable USB image.** Build a disk image with one FAT32 EFI partition. It contains `EFI/BOOT/BOOTX64.EFI`, the kernel as an EFI stub with the initramfs and the command line `console=tty0 rdinit=/init` built in, so no bootloader is needed. Write the image to a stick with one documented command.
- [ ] **Boot the image under emulation.** Boot the same image file in QEMU x86_64 with OVMF and a USB storage device. Run the release checks over serial, then power off; QEMU must exit with status 0.
- [ ] **Boot the laptop.** With Secure Boot disabled (F2) and the stick in the USB-A port (F12 to choose it), the EFI framebuffer shows the `effect:/ #` prompt, the internal keyboard works through `i8042`, and `services`, `ps` and `free` run. `poweroff` turns the laptop off. Record the result with a photo or a transcript, since this check is manual.
- [ ] **Load drivers from the service graph.** Add a `modules` service that loads kernel modules with `finit_module(2)` before the services that need them. Ship `i915` with the `i915/kbl_dmc` firmware for a native console on the 3000×2000 display, with a larger console font, and the USB modules (`xhci_pci`, `usb_storage`, `sd_mod`, `vfat`) so the running system can read the stick. `services` reports a module that fails to load, and the shell still starts.
- [ ] **Prepare the network.** Ship `iwlwifi` with the Intel Wireless-AC 8265 firmware, so the network service of v0.5 can bring up the laptop's interface. The NVIDIA MX150 and the touchpad are out of scope.

## v1.0 — Effect-native Linux distribution

- [ ] **Boot from persistent storage.** Mount a root filesystem from a virtio block device and switch to it from the initramfs. An installer prepares the disk.
- [ ] **Update atomically.** Apply system updates as complete images with rollback to the previous one.
- [ ] **Stabilize the command contract.** Version the command and service APIs and generate the command reference from the registry schemas.
- [ ] **Release.** Run every milestone test in CI, keep builds reproducible and boot on at least one ARM64 target besides QEMU.

## After v1.0 — Graphical console

The screen becomes a third adapter beside the shell and MCP. It draws on the Linux framebuffer from TypeScript, without X11, Wayland or a browser.

- [ ] **Open the framebuffer.** Boot QEMU with `virtio-gpu-pci` or `ramfb` and load the driver if the kernel builds it as a module. A `Framebuffer` service reads the mode with `FBIOGET_VSCREENINFO`, maps `/dev/fb0` through the native library and exposes the pixels as a `Uint8Array` in a scope that unmaps on release.
- [ ] **Read input as streams.** Decode `/dev/input/event*` from the virtio keyboard and tablet into typed key and pointer events in a `Stream`.
- [ ] **Run the shell on screen.** Draw text with a PSF bitmap font and run the existing shell session on the framebuffer, with colors and scrollback. The serial console keeps working.
- [ ] **Add a screen renderer.** Render pipeline results as on-screen tables and charts that refresh on a Schedule, for example `ps | sort residentBytes desc | take 10 | screen`.
- [ ] **Verify on screen.** Capture the display with QEMU's `screendump` in the guest tests and compare it with a reference image. Check that typed input reaches the shell.
