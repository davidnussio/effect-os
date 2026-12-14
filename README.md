# EffectOS

EffectOS is an experimental ARM64 Linux userspace built with Bun, TypeScript and Effect v4. Linux starts the compiled Bun executable at `/init` as PID 1. Init is a graph of Effect services (kernel, signals, power, mounts, config, network, procfs, processes and the shell), started in dependency order and released in reverse. The network service loads the virtio-net driver and configures the interface from the settings. Its commands run inside Bun. Init restarts the shell when it ends, reaps orphaned processes and shuts the guest down on SIGTERM or SIGINT. Each command declares Effect Schema contracts for its input, output and errors and returns typed data. The shell decodes its arguments, runs typed pipelines such as `ps | filter residentBytes > 10MB | sort pid desc | select pid name` and renders the result as a table, JSON, CSV or text. The [design note](docs/design/commands.md) explains how the same contracts feed typed pipelines and MCP.

**[Try the demo in your browser](https://davidnussio.github.io/effect-os/)**. It runs the real image in QEMU compiled to WebAssembly, so it is slow and its network ends at `localhost`. To try everything without those limits, run it in QEMU in a terminal, on an Apple Silicon Mac with Bun 1.4.5 and QEMU (`brew install qemu`):

```sh
git clone https://github.com/davidnussio/effect-os.git
cd effect-os
./build.sh
./boot.sh
```

[docs/TOUR.md](docs/TOUR.md) (in Italian) is a guided sequence of commands to try at the prompt.

The same userspace also builds for x86_64, as a disk image that [boots a PC from a USB stick](#boot-a-pc-from-a-usb-stick).

## Interactive playground

The shell starts in `/home/user`, a home with documents, small projects, JSON and CSV datasets, logs and a website. `tour` offers eight missions that check the output of the commands you run, and Tab completes commands, paths and the fields of the pipeline you are typing.

```text
tree ~
find . | filter type = file | sort size desc | take 3
open data/users.json | filter age > 30 | group-by city
open data/products.json | filter price > 100 | save playground/expensive.csv
echo "Hello EffectOS!" > playground/hello.txt
edit playground/hello.txt
cd website
serve 8080 &
curl http://localhost:8080/users.json | from-json | filter active = true
```

- **Files:** `echo`, `>`, `>>`, `touch`, `mkdir`, `rm`, `cp`, `mv`, `ln`, `find`, `tree`, `du`, `df`, `stat`, `grep`, `head`, `tail -f`, `wc`, `less`, `diff`, `base64` and `sha256sum`.
- **Data:** `open` reads JSON and CSV as rows and `from-json` decodes the text of another command. Their fields come from the data, and the pipeline is still checked before it runs. The stages `count`, `sum`, `avg`, `group-by`, `unique`, `reverse`, `skip` and `describe` work on every command, and `save` or `>` writes the result.
- **Full screen** — `edit` fills the terminal and adapts when you resize it. Use Ctrl+F to search, Ctrl+S to save and Ctrl+X to exit. It highlights TypeScript and JSON, and saves through a temporary file that replaces the original, so a failed save leaves it intact. `top`, `watch`, `snake` and `matrix` use the same terminal service.
- **Fibers:** `fiber-tree` starts a tree of real fibers, each forked into its parent's scope. Interrupt one with `k` or make it fail with `f`: its children close first, then the fiber itself, while its siblings keep running.
- **Network:** `ping`, `nslookup`, `curl`, `ss`, `hostname` and `serve`, a static web server for the current directory that stops with its job.
- **System:** `fastfetch`, `history`, `date`, `whoami`, `id`, `env`, `sleep`, `man`, `which`, `cal`, `fortune`, `cowsay`, `colors`, `benchmark`, `reboot` and `reset-demo`.

`help <command>` shows an example for each one. The limits:

- The home lives in RAM. `reset-demo` restores the sample files without touching yours, and a reboot discards every change.
- The guest has one user, root. `whoami` and `id` report it.
- In the browser the guest has only the loopback interface, so `serve`, `curl` and `ping` work on `localhost` and nothing reaches the Internet. In QEMU on a Mac the guest reaches the Internet through QEMU's user network, so `nslookup example.com`, `curl https://example.com` and `ping 1.1.1.1` work too.
- QEMU's user network hides the guest from the Mac: its address `10.0.2.15` does not answer there. `boot.sh` forwards port 8080 instead. Run `serve 8080 0.0.0.0 &` in the guest, then open `http://localhost:8080` on the Mac. `EFFECTOS_FORWARD=3000 ./boot.sh` forwards another port, and an empty value forwards none. If the port is in use on the Mac, `boot.sh` says so and boots without forwarding.
- `curl` sends GET requests and returns up to 4 MiB of text. `serve` listens on `127.0.0.1` unless you name another address, and skips hidden files and symbolic links.
- `edit` and `less` open text files up to 1 MiB. Over QEMU's serial console, `edit` uses cursor position reports to detect the window size. Terminals that ignore the request keep the initial size, usually 80 × 24.
- `grep` looks for a fixed text, and `find` accepts `-name` with a glob or `-type`.
- A line has one `>` or `>>` at its end. There is no input redirection, no `;` and no variable expansion.

The build assembles the initramfs from an empty directory. The [rootfs manifest](scripts/initramfs.mtree) lists the executable, shared libraries, mountpoints, OS identification and early console. The build adds the musl loader and the kernel modules of the architecture it builds for, and writes the complete manifest next to the image as `initramfs.mtree`. macOS bsdtar writes the character device `/dev/console` (5, 1) directly into the archive, so an ordinary user can build the image.

## Build and verify

Use an Apple Silicon Mac running native Bun 1.4.5 (revision `a7733435c`), macOS bsdtar, QEMU with HVF, and Expect. To install QEMU with Homebrew, run `brew install qemu`.

From the repository root, reproduce and test the image with one command:

```sh
./scripts/verify-build.sh
```

This builds twice from empty directories and compares the kernel and initramfs byte for byte. It checks the archive against the manifest, including permissions, symlink targets and the console device number. It also checks the ELF architecture of `/init`, then boots Linux to verify the target of `/proc/1/exe`, the mounts, the serial shell, a shell restart after Ctrl+D and a guest-initiated poweroff. A boot for the playground completes the eight missions of `tour`, pings and serves on loopback, fetches a page from the host through the forwarded port, saves a file from the editor, opens each full-screen command, restores the samples and reboots. Another boot of the release image, with a shorter grace period, uses the static program `/bin/helper` to check child exit status, orphan reaping, the cleanup of jobs and schedules, and shutdown on SIGINT. A test image, a copy of the release archive with an overlay, then replaces the empty `/sys` mountpoint with a dangling symlink, checks that only `mount-sys` fails and the network service that needs it stays blocked while the shell runs, and shuts down on SIGTERM. The serial transcripts are `build/smoke.log`, `build/playground.log`, `build/supervision.log` and `build/mount-failure.log`.

The first build downloads the pinned native inputs, including the Zig cross-compiler for the native library and test helper and Alpine's kernel package for the virtio-net modules, and installs frozen Bun dependencies. Keep `build/cache/` to reuse them. Output hashes are in `build/SHA256SUMS`. For host checks, run `bun install --frozen-lockfile`, `bun run typecheck` and `bun test`.

For a single build and an interactive boot, run:

```sh
./build.sh
./boot.sh
```

For a guided sequence of commands and pipelines to try, see [docs/TOUR.md](docs/TOUR.md) (in Italian). The image includes `/bin/helper`, a small program to start, stream and stop: `exec helper count` runs until Ctrl+C. A command that runs longer than a quarter of a second prints its rows as they arrive, unless its last stage is `json` or `csv`. To film a demo, run `./scripts/demo.exp` in a terminal at least 110 columns wide: it boots the guest, types each command at human speed with a caption per scene and powers off at the end. `DEMO_STEP=1` waits for Enter before each scene, `DEMO_PAUSE` and `DEMO_TYPING` set the pace, and `DEMO_END=shell` hands you the prompt instead of powering off. At the guest prompt, try `tour`, `help`, `services`, `fibers`, `ip`, `logs`, `config`, `ps | filter pid < 3` or `ls /lib | json`. End a line with `&` to run it as a background job, then use `jobs`, `fg` and `kill %1`; Ctrl+C interrupts the command in the foreground. `schedule tick 30s "uptime | text"` runs a line every 30 seconds until `unschedule tick`, and `schedules` shows its runs and last output; a cron expression such as `"0 3 * * *"` works too. `traces` lists the spans of recent lines, commands and pipeline stages, and `metrics` counts each command's runs, failures and time. Settings live in `/etc/effectos.conf` and can be overridden on the kernel command line, for example `EFFECTOS_CMDLINE=effectos.processes.termGraceSeconds=5 ./boot.sh`. A line such as `schedule.heartbeat = 1m uptime | text` in that file declares a schedule at boot. Type `poweroff` to shut down the guest, or press **Ctrl+A**, then **X** to quit QEMU. The guest entry point is [src/init.ts](src/init.ts), and PID 1 supervision is in [src/pid1.ts](src/pid1.ts).

## Boot a PC from a USB stick

`EFFECTOS_ARCH=x86_64` builds the same userspace for x86_64 and packs it as a disk image for a USB stick. The target is a 2018 Huawei MateBook X Pro. On that laptop the kernel and initramfs have booted [from the GRUB of an installed Linux](#boot-from-grub-on-a-linux-pc). The USB image has booted only under emulation so far, in QEMU with UEFI firmware and the image attached as a USB disk; its boot on the laptop is the next step of the [roadmap](ROADMAP.md).

```sh
EFFECTOS_ARCH=x86_64 ./build.sh
scripts/write-usb.sh          # lists the external disks
scripts/write-usb.sh disk4    # erases disk4 and writes the image to it
```

`write-usb.sh` erases the whole stick. It refuses a disk that is internal, not on USB or larger than 300 GB, shows the disk and asks you to type its name, then runs `dd` with `sudo`. On the PC, turn off Secure Boot in the firmware setup, since the image is not signed, and choose the stick in the boot menu. On the MateBook, F2 opens the setup and F12 the boot menu.

The build writes these files to `build/x86_64/`:

- `vmlinuz-lts` and `initramfs.cpio.gz`: Alpine's `linux-lts` kernel and the same initramfs as on ARM64, with Bun for x86_64. Bun needs a CPU with AVX2, which Intel has had since Haswell (2013).
- `effectos.efi`: one EFI executable with the kernel, the initramfs and the kernel command line inside. [scripts/uki.ts](scripts/uki.ts) appends them as sections to systemd's EFI stub, which starts the kernel, so the stick needs no boot loader.
- `effectos-usb.img`: a disk of about 100 MB with a GPT and one FAT32 EFI system partition, which holds the executable as `EFI/BOOT/BOOTX64.EFI`, the path that firmware starts on a removable disk. [scripts/usb-image.ts](scripts/usb-image.ts) writes the partition table and the filesystem itself, so the build needs no disk tools and no root, and two builds give the same bytes.

The image's command line is `console=tty0 rdinit=/init hostname=effectos quiet effectos.network.interface=lo`. What to expect on a PC:

- The console is the screen, on the framebuffer that the firmware set up. On a high-resolution display the kernel picks its 16 × 32 font: 187 × 62 characters at 3000 × 2000.
- The keyboard is the laptop's built-in PS/2 keyboard, with the US layout. On another layout, `|`, `>` and `-` are where the US layout has them. USB keyboards do not work, because the image has no USB drivers.
- The network is loopback only. The image has no driver for the laptop's Wi-Fi.
- The system runs from RAM and ships no storage driver, so it cannot read or change the PC's disk, and the stick can be removed once the prompt is up. `poweroff` turns the PC off.
- `edit` fills the screen. `top`, `less`, `watch`, `fiber-tree`, `snake` and `matrix` use 80 × 24 characters in its top left corner.

To try the x86_64 build on a Mac, where QEMU emulates the processor in software:

```sh
EFFECTOS_ARCH=x86_64 ./boot.sh    # the kernel and initramfs, with QEMU's network
scripts/boot-usb.sh               # the USB image, started by UEFI firmware from a USB disk
scripts/boot-usb.sh screen        # the same, with the console in a window as on the PC
EFFECTOS_ARCH=x86_64 ./scripts/verify-build.sh
```

`verify-build.sh` compares two clean builds of the four files byte for byte, runs every guest check of the ARM64 build on the x86_64 kernel and initramfs, then boots the USB image: the firmware starts `BOOTX64.EFI` from the emulated stick, the guest reports the image's command line and its services, and powers off. The transcripts are in `build/x86_64/`, the last one in `usb.log`.

### Boot from GRUB on a Linux PC

A PC that already runs Linux with GRUB can start EffectOS without a stick. This is how it first booted on the MateBook, from the GRUB of Kali Linux. Copy `vmlinuz-lts` and `initramfs.cpio.gz` from `build/x86_64/` to `/boot/effectos/` on the PC, add this entry at the end of `/etc/grub.d/40_custom` and run `sudo update-grub`:

```
menuentry "EffectOS" {
    load_video
    set gfxpayload=keep
    insmod gzio
    search --no-floppy --file --set=root /boot/effectos/vmlinuz-lts
    linux /boot/effectos/vmlinuz-lts console=tty0 rdinit=/init hostname=effectos effectos.network.interface=lo
    initrd /boot/effectos/initramfs.cpio.gz
}
```

`load_video` and `gfxpayload=keep` make GRUB hand its framebuffer to the kernel, which has no video driver of its own to set one up. If `/boot` is a partition of its own (`findmnt /boot` prints a line), leave `/boot` out of the three paths. GRUB reports a file it cannot find, so check the two names and sizes in `/boot/effectos/` first when the entry does not start. The installed system is not touched: EffectOS runs from RAM, and `reboot` or `poweroff` brings the GRUB menu back.

The architecture and baseline recovery procedure are in [AGENTS.md](AGENTS.md). The milestone plan and its boot checks are in [ROADMAP.md](ROADMAP.md).
