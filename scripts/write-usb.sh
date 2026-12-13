#!/usr/bin/env bash
# Writes the x86_64 USB image to a stick. Everything on the stick is erased.
#   scripts/write-usb.sh          lists the USB disks that can be written
#   scripts/write-usb.sh disk4    writes the image to /dev/disk4
# The script refuses a disk that is internal, not on USB, a partition or
# larger than 300 GB, and asks to type the disk's name before it writes.
set -euo pipefail

cd "$(dirname "$0")/.."
image=${EFFECTOS_IMAGE:-build/x86_64/effectos-usb.img}
[[ -f "$image" ]] || { echo "Run EFFECTOS_ARCH=x86_64 ./build.sh first." >&2; exit 1; }

if [[ $# -eq 0 ]]; then
  echo "External disks (pass one as the argument, for example: scripts/write-usb.sh disk4):"
  diskutil list external physical
  exit 0
fi

disk=${1#/dev/}
[[ $disk =~ ^disk[0-9]+$ ]] || { echo "Name the whole disk, such as disk4, not a partition: $1" >&2; exit 1; }

info=$(diskutil info -plist "/dev/$disk")
field() { plutil -extract "$1" raw -o - - <<< "$info" 2>/dev/null || true; }
refuse() { echo "Refusing to write to /dev/$disk: $1" >&2; exit 1; }
[[ $(field WholeDisk) == true ]] || refuse "it is not a whole disk."
[[ $(field Internal) == false ]] || refuse "it is an internal disk."
[[ $(field BusProtocol) == USB ]] || refuse "it is not on USB (bus: $(field BusProtocol))."
[[ $(field VirtualOrPhysical) != Virtual ]] || refuse "it is a disk image."
size=$(field TotalSize)
needed=$(stat -f %z "$image")
[[ -n "$size" && "$size" -ge "$needed" ]] || refuse "it holds $size bytes and the image needs $needed."
# A USB hard disk passes the checks above. Sticks are rarely this large.
[[ "$size" -le 300000000000 || -n "${EFFECTOS_ANY_SIZE:-}" ]] ||
  refuse "it holds $((size / 1000000000)) GB, which looks like a hard disk. Set EFFECTOS_ANY_SIZE=1 if it is the right one."

echo "This erases every partition and file on:"
echo "  /dev/$disk  $(field MediaName)  $((size / 1000000000)) GB"
diskutil list "/dev/$disk"
read -r -p "To write $image to it, type the disk's name ($disk) and press Enter: " answer
[[ "$answer" == "$disk" ]] || { echo "Nothing written: the answer was \"$answer\", not \"$disk\"."; exit 1; }

diskutil unmountDisk "/dev/$disk"
# The raw device (rdisk) writes without the buffer cache, which is much faster.
sudo dd if="$image" of="/dev/r$disk" bs=4m
sync
diskutil eject "/dev/$disk"
echo "Done. Remove the stick and boot the PC from it."
