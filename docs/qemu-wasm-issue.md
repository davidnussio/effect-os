# Bun (JavaScriptCore) crashes in qemu-wasm when its optimizing JIT runs

## Summary

A Bun 1.4.5 program crashed in `qemu-system-aarch64` built with qemu-wasm (`0ef7b4e`, QEMU 8.2.0) as soon as JavaScriptCore's FTL tier compiled hot code. The same kernel, initramfs and command line work in native QEMU. EffectOS itself did not reach its prompt: `init` died with SIGSEGV in a `JITWorker` thread.

There are two causes, both wrong results for ordinary AArch64 instructions. Neither is about code that the guest writes at run time, which was the first guess.

1. **QEMU 8.2.0: 32-bit vector compare with an immediate handles half the lanes.** `tcg_gen_gvec_cmpi` steps 8 bytes per 4-byte element when the host backend has no vector support, so `cmeq v0.4s, v0.4s, #0` and the other compare-with-zero forms leave lanes 1 and 3 untouched. Backends with host vectors do not take this path, which is why native QEMU 8.2.0 is not affected. Fixed upstream by `tcg: Fix iteration step in 32-bit gvec operation` (in `stable-8.2`). Bun's B3 compiler tests whether a hash key is empty with exactly this instruction, then fails an assertion in `JSC::B3::Value::replaceWithIdentity`.
2. **qemu-wasm: the 32-bit carry flag is always 0 in compiled blocks.** The WebAssembly code for `add2_i32` computed the carry with 64-bit arithmetic. A block runs in the bytecode interpreter for its first 1500 runs and is then compiled, so `adds w`, `cmn w`, `adcs w`, `sbcs w` and `ccmn w` gave the right carry while cold and carry = 0 once hot.

With both fixed, the reproduction below prints `8999994` with every JIT tier on, and EffectOS boots and runs its commands in the browser.

## Reproduction

Machine: `-M virt -cpu cortex-a53 -accel tcg,tb-size=500 -smp 1 -m 512M -nic none -nographic -no-reboot`, Alpine `linux-virt` 7.3.7, an initramfs whose `/init` is the Bun 1.4.5 `bun-linux-aarch64-musl` executable. Kernel command line:

```
console=ttyAMA0 rdinit=/init BUN_BE_BUN=1 -- -p [...Array(3e6).keys()].reduce((a,b)=>a+b%7,0)
```

Expected `8999994`; before the fixes, `panic(main thread): abort() called` after about 2.5 s. `BUN_JSC_useFTLJIT=0` avoided the crash, and so did `BUN_JSC_useDFGJIT=0` and `BUN_JSC_useJIT=0`.

The two instructions on their own, as static AArch64 programs:

```c
/* 1. Prints 0 on QEMU 8.2.0 without host vectors; 1 is correct. */
uint32_t in[4] = { 0, 1, 2, 0 }, out[4];
__asm__("ldr q0, [%0]\n cmeq v0.4s, v0.4s, #0\n str q0, [%1]" : : "r"(in), "r"(out) : "v0", "memory");
printf("%d\n", out[3] == 0xffffffff);

/* 2. Prints 1501 on qemu-wasm; 100000 is correct. */
unsigned carries = 0;
for (int i = 0; i < 100000; i++) {
    unsigned c;
    __asm__ volatile("adds w9, %w1, %w1\n cset %w0, cs" : "=r"(c) : "r"(0x80000000u) : "x9", "cc");
    carries += c;
}
printf("%u\n", carries);
```

## How they were found

- `scripts/web-test/tbtest.c` runs 163 instruction cases cold, then hot, with the same inputs. On the unpatched build 15 cases differed, all of them the 32-bit carry.
- The Bun crash stayed with every block pinned to the interpreter, so the second cause was outside the WebAssembly code. `scripts/web-test/insnfuzz.c` runs random encodings of 52 instruction families and prints a checksum per family; against native QEMU 11.1 the `simd_2misc` family differed on `cmeq`, `cmle` and `cmlt` with zero at 32-bit lanes, and `scalar_shimm` on scalar `SQSHRN`, a second known 8.2.0 bug. With the patch every family matches except `dp3`, where QEMU 8.2.0 runs a few unallocated encodings that 11.1 rejects.

`scripts/web-test/webtest.ts` boots `build/web` in headless Chrome and prints the serial output; `scripts/web-test/build.sh` packs the two programs as initramfs images for it.

## The fix

`scripts/qemu-wasm-fixes.patch`, applied by `scripts/build-web.sh` to qemu-wasm `0ef7b4e`:

- wasm32 backend (`tcg/wasm32/tcg-target.c.inc`, `tcg/wasm32.c`, `tcg/tcg.c`):
  - `add2_i32` and `sub2_i32` get their own 32-bit code; `sub2` no longer leaves an `i32` on the WebAssembly stack, which made the module invalid.
  - `extract_i32` and `sextract_i32` use 64-bit shift counts, `mulu2_i32` and `muls2_i32` extend their operands, `clz_i32` and `ctz_i32` test only the low 32 bits for zero.
  - `ctpop` reads its real operands, and `ctpop_i32` extends its result to the 64-bit register.
  - `mb` emits `atomic.fence` instead of `nop`.
  - The interpreter passes an `Int128` argument that is split between the last argument register and the stack, and reads a jump slot once.
  - The fixed-size buffers for helper types, labels and the function body restart the block with fewer instructions instead of overflowing.
  - Pointers above 2 GiB are read as unsigned in the JavaScript glue.
- Fixes from QEMU `stable-8.2`:
  - `tcg: Fix iteration step in 32-bit gvec operation`
  - `tcg/optimize: Fix sign_mask for logical right-shift`
  - `tcg/optimize: Do not attempt to constant fold neg_vec`
  - `tcg: Allow top bit of SIMD_DATA_BITS to be set in simd_desc()`
  - `tcg: Reset data_gen_ptr correctly`
  - `accel/tcg: Fix typo causing tb->page_addr[1] to not be recorded`
  - `target/arm: Fix A64 scalar SQSHRN and SQRSHRN`
  - `target/arm: Clear high SVE elements in handle_vec_simd_wshli`
  - `target/arm: Fix handling of LDAPR/STLR with negative offset`
  - `target/arm: LDAPR should honour SCTLR_ELx.nAA`

Only the gvec fix and the carry fix were shown to matter for Bun; the others are wrong results or memory-safety problems found while reading the backend and the `stable-8.2` log.

## Not fixed

Found by review, not reached by the demo's configuration (one vCPU, AArch64 guest):

- A guest with 32-bit addresses: compiled blocks pass the whole 64-bit register as the address, the interpreter the low 32 bits.
- More vCPU threads than host logical cores index past the per-core slots in a block's header.
- `-accel tcg,thread=single` never calls `init_wasm32()`.
- With `-cpu max -smp 2` the kernel stopped after `iommu: DMA domain TLB invalidation policy: lazy mode`. `-cpu cortex-a53 -smp 2` boots and passes `tbtest`. Not looked into.
