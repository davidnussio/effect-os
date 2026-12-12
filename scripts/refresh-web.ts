// Reuse the local QEMU/Wasm binary and Emscripten loader when only the
// guest or page has changed. build-web.sh makes the initial web build.
import { cp, readFile, writeFile } from "node:fs/promises"
import { resolve } from "node:path"

const root = resolve(import.meta.dir, "..")
const image = resolve(root, "build/web/image")
const loader = await readFile(resolve(image, "load.js"), "utf8")
const pattern = /loadPackage\((\{"files":\s*.*?\})\);/
if (!pattern.test(loader)) throw new Error("Expected the loader produced by scripts/build-web.sh")
const archive = await readFile(resolve(root, "build/initramfs.cpio.gz"))
const kernel = await readFile(resolve(root, "build/vmlinuz-virt"))
const size = archive.length + kernel.length
const metadata = {
  files: [
    { filename: "/pack/initramfs.cpio.gz", start: 0, end: archive.length },
    { filename: "/pack/vmlinuz-virt", start: archive.length, end: size }
  ],
  remote_package_size: size
}
await writeFile(resolve(image, "effectos.data"), Buffer.concat([archive, kernel]))
await writeFile(resolve(image, "load.js"), loader.replace(pattern, `loadPackage(${JSON.stringify(metadata)});`))
await cp(resolve(root, "web"), resolve(root, "build/web"), { recursive: true })
