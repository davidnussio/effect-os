// Builds a unified kernel image: one EFI executable that holds the kernel,
// the initramfs and the kernel command line, so the firmware can start
// Linux without a boot loader.
//
//   bun scripts/uki.ts <stub> <output> .name=<file> | .name=text:<text> ...
//
// The stub is systemd's linuxx64.efi.stub. Each argument appends one PE
// section to it, in the order given, the way systemd's ukify does. The stub
// finds the sections by name when it runs: .cmdline, .initrd and .linux are
// the ones it needs. Pass .linux last, since the stub may run the kernel
// where it is and the kernel then grows past the end of its file.
const [stubPath, outputPath, ...specs] = process.argv.slice(2)
if (!stubPath || !outputPath || specs.length === 0) {
  console.error("usage: bun scripts/uki.ts <stub> <output> .name=<file> | .name=text:<text> ...")
  process.exit(2)
}

const fail: (message: string) => never = message => {
  console.error(`uki: ${message}`)
  process.exit(1)
}

const sectionHeaderSize = 40
const readable = 0x40000000
const code = 0x00000020
const initializedData = 0x00000040

/** Offsets of the PE headers of an image, after checking that it is PE32+. */
const peLayout = (image: Uint8Array, name: string) => {
  const view = new DataView(image.buffer, image.byteOffset, image.byteLength)
  if (image.length < 0x40 || view.getUint16(0, true) !== 0x5a4d) fail(`${name} is not a PE file`)
  const pe = view.getUint32(0x3c, true)
  if (pe + 24 > image.length || view.getUint32(pe, true) !== 0x00004550) fail(`${name} has no PE signature`)
  const optional = pe + 24
  if (view.getUint16(optional, true) !== 0x20b) fail(`${name} is not a PE32+ image`)
  return {
    view,
    sectionCount: pe + 6,
    sectionTable: optional + view.getUint16(pe + 20, true),
    sizeOfInitializedData: optional + 8,
    sectionAlignment: optional + 32,
    fileAlignment: optional + 36,
    sizeOfImage: optional + 56,
    sizeOfHeaders: optional + 60,
    checksum: optional + 64
  }
}

const roundUp = (value: number, alignment: number) => Math.ceil(value / alignment) * alignment

const stub = new Uint8Array(await Bun.file(stubPath).arrayBuffer())
const layout = peLayout(stub, stubPath)
const { view } = layout
const sectionAlignment = view.getUint32(layout.sectionAlignment, true)
const fileAlignment = view.getUint32(layout.fileAlignment, true)
const existing = view.getUint16(layout.sectionCount, true)

// New section headers go after the existing ones, in the padding that the
// stub leaves before its first section.
if (layout.sectionTable + (existing + specs.length) * sectionHeaderSize > view.getUint32(layout.sizeOfHeaders, true)) {
  fail(`${stubPath} has no room for ${specs.length} more section headers`)
}
const names = new Set<string>()
let memoryEnd = 0
for (let i = 0; i < existing; i++) {
  const header = layout.sectionTable + i * sectionHeaderSize
  names.add(new TextDecoder().decode(stub.subarray(header, header + 8)).replace(/\0+$/, ""))
  memoryEnd = Math.max(memoryEnd, view.getUint32(header + 12, true) + view.getUint32(header + 8, true))
}

const chunks: Array<Uint8Array> = [stub]
let fileEnd = stub.length
const pad = (to: number) => {
  if (to > fileEnd) chunks.push(new Uint8Array(to - fileEnd))
  fileEnd = to
}

let added = 0
for (const spec of specs) {
  const equals = spec.indexOf("=")
  const name = spec.slice(0, equals)
  const source = spec.slice(equals + 1)
  if (equals < 2 || !name.startsWith(".") || name.length > 8 || source === "") fail(`bad section argument: ${spec}`)
  if (names.has(name)) fail(`section ${name} is already in the image`)
  names.add(name)
  const data = source.startsWith("text:")
    ? new TextEncoder().encode(source.slice(5))
    : new Uint8Array(await Bun.file(source).arrayBuffer())
  if (data.length === 0) fail(`section ${name} is empty`)

  // The kernel is itself a PE image. In memory it needs the size that its
  // own header states, which includes the space it decompresses into.
  let memorySize = data.length
  if (name === ".linux") {
    const kernel = peLayout(data, source)
    memorySize = Math.max(memorySize, kernel.view.getUint32(kernel.sizeOfImage, true))
  }

  const fileOffset = roundUp(fileEnd, fileAlignment)
  const fileSize = roundUp(data.length, fileAlignment)
  const address = roundUp(memoryEnd, sectionAlignment)
  pad(fileOffset)
  chunks.push(data)
  fileEnd += data.length
  pad(fileOffset + fileSize)
  memoryEnd = address + memorySize

  const header = layout.sectionTable + (existing + added) * sectionHeaderSize
  stub.fill(0, header, header + sectionHeaderSize)
  stub.set(new TextEncoder().encode(name), header)
  view.setUint32(header + 8, memorySize, true)
  view.setUint32(header + 12, address, true)
  view.setUint32(header + 16, fileSize, true)
  view.setUint32(header + 20, fileOffset, true)
  view.setUint32(header + 36, readable | (name === ".linux" ? code : initializedData), true)
  view.setUint32(layout.sizeOfInitializedData, view.getUint32(layout.sizeOfInitializedData, true) + memorySize, true)
  added++
}

view.setUint16(layout.sectionCount, existing + added, true)
view.setUint32(layout.sizeOfImage, roundUp(memoryEnd, sectionAlignment), true)
view.setUint32(layout.checksum, 0, true)

for (const required of [".cmdline", ".initrd", ".linux"]) {
  if (!names.has(required)) fail(`section ${required} is missing`)
}
await Bun.write(outputPath, new Blob(chunks))
