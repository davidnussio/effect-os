// Emscripten module settings for qemu-system-aarch64: the same machine as
// boot.sh, emulated without hardware acceleration and with only loopback networking.
const image = new URL("./image/", document.baseURI).href

globalThis.Module = globalThis.Module ?? {}
Module.arguments = [
  "-M", "virt",
  "-cpu", "cortex-a53",
  "-accel", "tcg,tb-size=500",
  "-smp", "1",
  "-m", "512M",
  "-nic", "none",
  "-nographic",
  "-kernel", "/pack/vmlinuz-virt",
  "-initrd", "/pack/initramfs.cpio.gz",
  "-append", "earlycon=pl011,0x9000000 console=ttyAMA0 rdinit=/init hostname=effectos effectos.network.interface=lo"
]
Module.locateFile = path => image + path
Module.mainScriptUrlOrBlob = image + "out.js"

// load.js starts downloading the system image as soon as it loads, and
// reports a failure by throwing in an event handler. Keep it for the page.
addEventListener("error", event => {
  if (!String(event.message).includes("NetworkError for:")) return
  Module.downloadError = event.error ?? new Error(event.message)
  Module.onDownloadError?.(Module.downloadError)
})
