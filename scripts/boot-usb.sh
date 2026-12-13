#!/usr/bin/env bash
# Boots the x86_64 USB image in QEMU the way a PC does: UEFI firmware finds
# the stick on a USB port and starts EFI/BOOT/BOOTX64.EFI from it.
#   scripts/boot-usb.sh          console on this terminal, for the checks
#   scripts/boot-usb.sh screen   console in a window, as on the PC's screen
# The image is attached read-only, so these are the bytes that go on a stick.
set -euo pipefail

cd "$(dirname "$0")/.."
image=${EFFECTOS_IMAGE:-build/x86_64/effectos-usb.img}
[[ -f "$image" ]] || { echo "Run EFFECTOS_ARCH=x86_64 ./build.sh first." >&2; exit 1; }

# QEMU ships the UEFI firmware (OVMF from EDK II) next to its other data.
firmware=${EFFECTOS_FIRMWARE:-$(dirname "$(command -v qemu-system-x86_64)")/../share/qemu/edk2-x86_64-code.fd}
[[ -f "$firmware" ]] || { echo "UEFI firmware not found at $firmware; set EFFECTOS_FIRMWARE." >&2; exit 1; }

case ${1:-serial} in
  serial)
    # The image's console is the screen. The EFI stub appends a command
    # line that the machine's firmware tables carry, so the same image
    # can put its console on the serial port here.
    console=(-smbios type=11,value=io.systemd.stub.kernel-cmdline-extra=console=ttyS0 -nographic)
    ;;
  screen)
    console=(-serial none -monitor none)
    ;;
  *)
    echo "usage: scripts/boot-usb.sh [serial|screen]" >&2
    exit 2
    ;;
esac

# A Mac emulates x86_64 in software. Bun needs AVX2, which `max` has.
exec qemu-system-x86_64 \
  -machine q35 \
  -cpu max \
  -accel tcg \
  -smp 2 \
  -m 1024 \
  -drive "if=pflash,format=raw,unit=0,readonly=on,file=$firmware" \
  -drive "if=none,id=stick,format=raw,readonly=on,file=$image" \
  -device qemu-xhci \
  -device usb-storage,drive=stick,removable=on \
  -nic none \
  "${console[@]}"
