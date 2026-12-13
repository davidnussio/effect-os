// Writes a disk image that UEFI firmware boots from a USB stick:
//
//   bun scripts/usb-image.ts <efi executable> <output image>
//
// The disk has a GPT with one EFI system partition, formatted as FAT32,
// which holds the executable as EFI/BOOT/BOOTX64.EFI: the path that x86_64
// firmware starts on a removable disk. The script writes the partition
// table and the filesystem itself, so the same input always gives the same
// bytes and the build needs no disk tools and no root.
import { createHash } from "node:crypto"

const [efiPath, outputPath] = process.argv.slice(2)
if (!efiPath || !outputPath) {
  console.error("usage: bun scripts/usb-image.ts <efi executable> <output image>")
  process.exit(2)
}

const sector = 512
const mib = 1024 * 1024
const efi = new Uint8Array(await Bun.file(efiPath).arrayBuffer())

// The partition starts at 1 MiB, the usual alignment. It is a multiple of
// 32 MiB that leaves some room after the executable; FAT32 needs at least
// 65525 clusters, which 64 MiB of one-sector clusters gives.
const partitionStart = mib / sector
const partitionBytes = Math.max(64 * mib, Math.ceil((efi.length + 4 * mib) / (32 * mib)) * 32 * mib)
const partitionSectors = partitionBytes / sector
// The last MiB holds the backup partition table.
const diskSectors = partitionStart + partitionSectors + mib / sector
const image = new Uint8Array(diskSectors * sector)
const view = new DataView(image.buffer)

// Identifiers come from the content, so they change with it and a rebuild
// of the same source repeats them.
const digest = createHash("sha256").update(efi).digest()
const guid = (index: number) => {
  const bytes = Uint8Array.from(createHash("sha256").update(digest).update(String(index)).digest().subarray(0, 16))
  // A random (version 4) GUID as GPT stores it: the first three fields
  // are little-endian, so the version is in byte 7.
  bytes[7] = (bytes[7]! & 0x0f) | 0x40
  bytes[8] = (bytes[8]! & 0x3f) | 0x80
  return bytes
}
// C12A7328-F81F-11D2-BA4B-00A0C93EC93B, the EFI system partition type.
const efiSystemPartition = Uint8Array.from([
  0x28, 0x73, 0x2a, 0xc1, 0x1f, 0xf8, 0xd2, 0x11, 0xba, 0x4b, 0x00, 0xa0, 0xc9, 0x3e, 0xc9, 0x3b
])

const ascii = (text: string) => new TextEncoder().encode(text)

// --- GPT ---

// The protective MBR marks the whole disk as in use for tools that only
// know MBR.
image.set([0x00, 0x00, 0x02, 0x00, 0xee, 0xff, 0xff, 0xff], 446)
view.setUint32(446 + 8, 1, true)
view.setUint32(446 + 12, Math.min(diskSectors - 1, 0xffffffff), true)
view.setUint16(510, 0xaa55, true)

const entryCount = 128
const entrySize = 128
const tableSectors = (entryCount * entrySize) / sector
const entries = new Uint8Array(entryCount * entrySize)
const entry = new DataView(entries.buffer)
entries.set(efiSystemPartition, 0)
entries.set(guid(1), 16)
entry.setBigUint64(32, BigInt(partitionStart), true)
entry.setBigUint64(40, BigInt(partitionStart + partitionSectors - 1), true)
Array.from("EFI system partition").forEach((char, i) => entry.setUint16(56 + i * 2, char.charCodeAt(0), true))

const gptHeader = (own: number, other: number, table: number) => {
  const header = new Uint8Array(sector)
  const fields = new DataView(header.buffer)
  header.set(ascii("EFI PART"), 0)
  fields.setUint32(8, 0x00010000, true)
  fields.setUint32(12, 92, true)
  fields.setBigUint64(24, BigInt(own), true)
  fields.setBigUint64(32, BigInt(other), true)
  fields.setBigUint64(40, BigInt(2 + tableSectors), true)
  fields.setBigUint64(48, BigInt(diskSectors - 2 - tableSectors), true)
  header.set(guid(0), 56)
  fields.setBigUint64(72, BigInt(table), true)
  fields.setUint32(80, entryCount, true)
  fields.setUint32(84, entrySize, true)
  fields.setUint32(88, Bun.hash.crc32(entries), true)
  // The header's checksum covers its 92 bytes with this field still zero.
  fields.setUint32(16, Bun.hash.crc32(header.subarray(0, 92)), true)
  return header
}
const lastSector = diskSectors - 1
image.set(gptHeader(1, lastSector, 2), sector)
image.set(entries, 2 * sector)
image.set(entries, (lastSector - tableSectors) * sector)
image.set(gptHeader(lastSector, 1, lastSector - tableSectors), lastSector * sector)

// --- FAT32 ---

const reservedSectors = 32
const fatCount = 2
const sectorsPerCluster = 1
const fatEntriesPerSector = sector / 4
// Each FAT needs one entry per cluster and two more at its start.
const fatSectors = Math.ceil(
  (partitionSectors - reservedSectors + 2 * sectorsPerCluster) / (fatEntriesPerSector * sectorsPerCluster + fatCount)
)
const dataStart = reservedSectors + fatCount * fatSectors
const clusterCount = Math.floor((partitionSectors - dataStart) / sectorsPerCluster)
if (clusterCount < 65525 || clusterCount + 2 > fatSectors * fatEntriesPerSector) {
  throw new Error(`cannot lay out FAT32 with ${clusterCount} clusters`)
}

const volume = image.subarray(partitionStart * sector, (partitionStart + partitionSectors) * sector)
const fs = new DataView(volume.buffer, volume.byteOffset, volume.byteLength)
const clusterBytes = sectorsPerCluster * sector
const clusterOffset = (cluster: number) => (dataStart + (cluster - 2) * sectorsPerCluster) * sector
const endOfChain = 0x0fffffff
let nextCluster = 2

/** Reserves consecutive clusters, links them in both FATs and returns the first. */
const allocate = (bytes: number) => {
  const count = Math.max(1, Math.ceil(bytes / clusterBytes))
  const first = nextCluster
  if (first + count > clusterCount + 2) throw new Error("the EFI executable does not fit the partition")
  for (let i = 0; i < count; i++) {
    const value = i === count - 1 ? endOfChain : first + i + 1
    for (let fat = 0; fat < fatCount; fat++) {
      fs.setUint32((reservedSectors + fat * fatSectors) * sector + (first + i) * 4, value, true)
    }
  }
  nextCluster += count
  return first
}

const directoryAttribute = 0x10
const archiveAttribute = 0x20
const volumeLabelAttribute = 0x08
// 1980-01-01 00:00, the earliest date FAT can store.
const date = 0x0021

/** A 32-byte directory entry. `name` is the 11 bytes of an 8.3 name. */
const directoryEntry = (name: string, attributes: number, cluster: number, size: number) => {
  if (name.length !== 11) throw new Error(`not an 8.3 name: "${name}"`)
  const bytes = new Uint8Array(32)
  const fields = new DataView(bytes.buffer)
  bytes.set(ascii(name), 0)
  bytes[11] = attributes
  fields.setUint16(16, date, true)
  fields.setUint16(18, date, true)
  fields.setUint16(20, cluster >>> 16, true)
  fields.setUint16(24, date, true)
  fields.setUint16(26, cluster & 0xffff, true)
  fields.setUint32(28, size, true)
  return bytes
}

const writeDirectory = (cluster: number, list: ReadonlyArray<Uint8Array>) => {
  if (list.length * 32 > clusterBytes) throw new Error("a directory does not fit one cluster")
  list.forEach((bytes, i) => volume.set(bytes, clusterOffset(cluster) + i * 32))
}

// Media descriptor and end-of-chain mark in the two reserved FAT entries.
for (let fat = 0; fat < fatCount; fat++) {
  const start = (reservedSectors + fat * fatSectors) * sector
  fs.setUint32(start, 0x0ffffff8, true)
  fs.setUint32(start + 4, endOfChain, true)
}

const rootCluster = allocate(clusterBytes)
const efiCluster = allocate(clusterBytes)
const bootCluster = allocate(clusterBytes)
const fileCluster = allocate(efi.length)
const label = "EFFECTOS   "
writeDirectory(rootCluster, [
  directoryEntry(label, volumeLabelAttribute, 0, 0),
  directoryEntry("EFI        ", directoryAttribute, efiCluster, 0)
])
// A directory's ".." entry holds cluster 0 when its parent is the root.
writeDirectory(efiCluster, [
  directoryEntry(".          ", directoryAttribute, efiCluster, 0),
  directoryEntry("..         ", directoryAttribute, 0, 0),
  directoryEntry("BOOT       ", directoryAttribute, bootCluster, 0)
])
writeDirectory(bootCluster, [
  directoryEntry(".          ", directoryAttribute, bootCluster, 0),
  directoryEntry("..         ", directoryAttribute, efiCluster, 0),
  directoryEntry("BOOTX64 EFI", archiveAttribute, fileCluster, efi.length)
])
volume.set(efi, clusterOffset(fileCluster))

const bootSector = new Uint8Array(sector)
const bpb = new DataView(bootSector.buffer)
bootSector.set([0xeb, 0x58, 0x90], 0)
bootSector.set(ascii("EFFECTOS"), 3)
bpb.setUint16(11, sector, true)
bootSector[13] = sectorsPerCluster
bpb.setUint16(14, reservedSectors, true)
bootSector[16] = fatCount
bootSector[21] = 0xf8
bpb.setUint16(24, 63, true)
bpb.setUint16(26, 255, true)
bpb.setUint32(28, partitionStart, true)
bpb.setUint32(32, partitionSectors, true)
bpb.setUint32(36, fatSectors, true)
bpb.setUint32(44, rootCluster, true)
bpb.setUint16(48, 1, true)
bpb.setUint16(50, 6, true)
bootSector[64] = 0x80
bootSector[66] = 0x29
bootSector.set(digest.subarray(0, 4), 67)
bootSector.set(ascii(label), 71)
bootSector.set(ascii("FAT32   "), 82)
bpb.setUint16(510, 0xaa55, true)

const fsInfo = new Uint8Array(sector)
const info = new DataView(fsInfo.buffer)
info.setUint32(0, 0x41615252, true)
info.setUint32(484, 0x61417272, true)
info.setUint32(488, clusterCount + 2 - nextCluster, true)
info.setUint32(492, nextCluster, true)
info.setUint32(508, 0xaa550000, true)

// Sector 6 holds the backup of the boot sector, and sector 7 that of FSInfo.
for (const start of [0, 6]) {
  volume.set(bootSector, start * sector)
  volume.set(fsInfo, (start + 1) * sector)
}

await Bun.write(outputPath, image)
