// Emscripten module settings for qemu-system-aarch64: the same machine as
// boot.sh, emulated without hardware acceleration and without a network.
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
  "-no-reboot",
  "-kernel", "/pack/vmlinuz-virt",
  "-initrd", "/pack/initramfs.cpio.gz",
  "-append", "earlycon=pl011,0x9000000 console=ttyAMA0 rdinit=/init"
]
Module.locateFile = path => image + path
Module.mainScriptUrlOrBlob = image + "out.js"
