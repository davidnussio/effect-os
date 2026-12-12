#!/usr/bin/env bash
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

exec qemu-system-aarch64 \
  -machine virt \
  -cpu host \
  -accel hvf \
  -smp 2 \
  -m 1024 \
  -kernel build/vmlinuz-virt \
  -initrd "${EFFECTOS_INITRD:-build/initramfs.cpio.gz}" \
  -append "console=ttyAMA0 rdinit=/init hostname=effectos quiet ${EFFECTOS_CMDLINE:-}" \
  -netdev "$netdev" \
  -device virtio-net-pci,netdev=net0 \
  -nographic
