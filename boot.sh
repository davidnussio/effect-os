#!/usr/bin/env bash
# Boots the build in QEMU with the console on this terminal:
#   ./boot.sh                        the ARM64 build, with HVF
#   EFFECTOS_ARCH=x86_64 ./boot.sh   the x86_64 build, emulated
# To boot the x86_64 USB image the way a PC's firmware does, see
# scripts/boot-usb.sh.
set -euo pipefail

cd "$(dirname "$0")"

# QEMU's user network hides the guest from the host, so forward one port to
# it: after `serve 8080 0.0.0.0` in the guest, http://localhost:8080 answers
# here. EFFECTOS_FORWARD picks another port and an empty value forwards none.
# QEMU does not start when the port is taken, so boot without forwarding then.
forward=${EFFECTOS_FORWARD-8080}
netdev=user,id=net0
if [[ -n "$forward" ]]; then
  if (exec 3<>"/dev/tcp/127.0.0.1/$forward") 2>/dev/null; then
    echo "boot.sh: port $forward is in use on the host, so the guest's port $forward is not forwarded" >&2
  else
    netdev+=",hostfwd=tcp:127.0.0.1:$forward-:$forward"
  fi
fi

case ${EFFECTOS_ARCH:-aarch64} in
  aarch64)
    out=build
    machine=(qemu-system-aarch64 -machine virt -cpu host -accel hvf -kernel "$out/vmlinuz-virt")
    console=ttyAMA0
    ;;
  x86_64)
    out=build/x86_64
    # A Mac emulates x86_64 in software. Bun needs AVX2, which `max` has.
    machine=(qemu-system-x86_64 -machine q35 -cpu max -accel tcg -kernel "$out/vmlinuz-lts")
    console=ttyS0
    ;;
  *)
    echo "Unknown EFFECTOS_ARCH: $EFFECTOS_ARCH (use aarch64 or x86_64)." >&2
    exit 1
    ;;
esac

exec "${machine[@]}" \
  -smp 2 \
  -m 1024 \
  -initrd "${EFFECTOS_INITRD:-$out/initramfs.cpio.gz}" \
  -append "console=$console rdinit=/init hostname=effectos quiet ${EFFECTOS_CMDLINE:-}" \
  -netdev "$netdev" \
  -device virtio-net-pci,netdev=net0 \
  -nographic
