#!/usr/bin/env bash
set -euo pipefail

cd "$(dirname "$0")"

exec qemu-system-aarch64 \
  -machine virt \
  -cpu host \
  -accel hvf \
  -smp 2 \
  -m 1024 \
  -kernel build/vmlinuz-virt \
  -initrd "${EFFECTOS_INITRD:-build/initramfs.cpio.gz}" \
  -append "console=ttyAMA0 rdinit=/init quiet ${EFFECTOS_CMDLINE:-}" \
  -nographic \
  -no-reboot
