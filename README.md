# EffectOS

EffectOS is an experimental ARM64 Linux userspace built with Bun, TypeScript and Effect v4. Linux starts the compiled Bun executable at `/init` as PID 1. Init is a graph of Effect services (kernel, signals, power, mounts, config, network, procfs, processes and the shell), started in dependency order and released in reverse. The network service loads the virtio-net driver and configures the interface from the settings. Its commands run inside Bun. Init restarts the shell when it ends, reaps orphaned processes and shuts the guest down on SIGTERM or SIGINT. Each command declares Effect Schema contracts for its input, output and errors and returns typed data. The shell decodes its arguments, runs typed pipelines such as `ps | filter residentBytes > 10MB | sort pid desc | select pid name` and renders the result as a table, JSON, CSV or text. The [design note](docs/design/commands.md) explains how the same contracts feed typed pipelines and MCP.

**[Try the demo in your browser](https://davidnussio.github.io/effect-os/)**. It runs the real image in QEMU compiled to WebAssembly, so it is slow and has no network. To try everything without those limits, run it in QEMU in a terminal, on an Apple Silicon Mac with Bun 1.4.5 and QEMU (`brew install qemu`):

```sh
git clone https://github.com/davidnussio/effect-os.git
cd effect-os
./build.sh
./boot.sh
```

[docs/TOUR.md](docs/TOUR.md) (in Italian) is a guided sequence of commands to try at the prompt.

The build assembles the initramfs from an empty directory. The [rootfs manifest](scripts/initramfs.mtree) lists the executable, musl loader, shared libraries, mountpoints, OS identification and early console. macOS bsdtar writes the character device `/dev/console` (5, 1) directly into the archive, so an ordinary user can build the image.

## Build and verify

Use an Apple Silicon Mac running native Bun 1.4.5 (revision `a7733435c`), macOS bsdtar, QEMU with HVF, and Expect. To install QEMU with Homebrew, run `brew install qemu`.

From the repository root, reproduce and test the image with one command:

```sh
./scripts/verify-build.sh
```

This builds twice from empty directories and compares the kernel and initramfs byte for byte. It checks the archive against the manifest, including permissions, symlink targets and the console device number. It also checks the ELF architecture of `/init`, then boots Linux to verify the target of `/proc/1/exe`, the mounts, the serial shell, a shell restart after Ctrl+D and a guest-initiated poweroff. A second boot of the release image, with a shorter grace period, uses the static program `/bin/helper` to check child exit status, orphan reaping, the cleanup of jobs and schedules, and shutdown on SIGINT. A test image, a copy of the release archive with an overlay, then replaces the empty `/sys` mountpoint with a dangling symlink, checks that only `mount-sys` fails and the network service that needs it stays blocked while the shell runs, and shuts down on SIGTERM. The serial transcripts are `build/smoke.log`, `build/supervision.log` and `build/mount-failure.log`.

The first build downloads the pinned native inputs, including the Zig cross-compiler for the native library and test helper and Alpine's kernel package for the virtio-net modules, and installs frozen Bun dependencies. Keep `build/cache/` to reuse them. Output hashes are in `build/SHA256SUMS`. For host checks, run `bun install --frozen-lockfile`, `bun run typecheck` and `bun test`.

For a single build and an interactive boot, run:

```sh
./build.sh
./boot.sh
```

For a guided sequence of commands and pipelines to try, see [docs/TOUR.md](docs/TOUR.md) (in Italian). The image includes `/bin/helper`, a small program to start, stream and stop: `exec helper count` runs until Ctrl+C. A command that runs longer than a quarter of a second prints its rows as they arrive, unless its last stage is `json` or `csv`. To film a demo, run `./scripts/demo.exp` in a terminal at least 110 columns wide: it boots the guest, types each command at human speed with a caption per scene and powers off at the end. `DEMO_STEP=1` waits for Enter before each scene, `DEMO_PAUSE` and `DEMO_TYPING` set the pace, and `DEMO_END=shell` hands you the prompt instead of powering off. At the guest prompt, try `help`, `services`, `fibers`, `ip`, `logs`, `config`, `ps | filter pid < 3` or `ls /lib | json`. End a line with `&` to run it as a background job, then use `jobs`, `fg` and `kill %1`; Ctrl+C interrupts the command in the foreground. `schedule tick 30s "uptime | text"` runs a line every 30 seconds until `unschedule tick`, and `schedules` shows its runs and last output; a cron expression such as `"0 3 * * *"` works too. `traces` lists the spans of recent lines, commands and pipeline stages, and `metrics` counts each command's runs, failures and time. Settings live in `/etc/effectos.conf` and can be overridden on the kernel command line, for example `EFFECTOS_CMDLINE=effectos.processes.termGraceSeconds=5 ./boot.sh`. A line such as `schedule.heartbeat = 1m uptime | text` in that file declares a schedule at boot. Type `poweroff` to shut down the guest, or press **Ctrl+A**, then **X** to quit QEMU. The guest entry point is [src/init.ts](src/init.ts), and PID 1 supervision is in [src/pid1.ts](src/pid1.ts).

The architecture and baseline recovery procedure are in [AGENTS.md](AGENTS.md). The milestone plan and its boot checks are in [ROADMAP.md](ROADMAP.md).
