/*
 * Differential test for a TCG backend that interprets a translation block
 * for its first runs and compiles it once it is hot (qemu-wasm: 1500 runs).
 *
 * Each case is one small AArch64 function. It is called N times while cold,
 * then enough times to become hot, then again with the same inputs: the hot
 * results must equal the cold ones. A checksum of the cold results is
 * printed so that a run on another QEMU can be compared too.
 *
 * Build: zig cc -target aarch64-linux-musl -static -O1 tbtest.c -o tbtest
 * Run as /init or as a normal program.
 */
#define _GNU_SOURCE
#include <pthread.h>
#include <stdint.h>
#include <stdio.h>
#include <string.h>
#include <sys/mman.h>
#include <unistd.h>

typedef uint64_t u64;
typedef u64 (*fn3)(u64, u64, u64);

#define N 1000
#define WARM 4000

static u64 in[N][3];
static int failures;
static u64 checksum;

static u64 rng_state = 0x9e3779b97f4a7c15ull;
static u64 rng(void)
{
    u64 x = rng_state;
    x ^= x >> 12; x ^= x << 25; x ^= x >> 27;
    rng_state = x;
    return x * 0x2545f4914f6cdd1dull;
}

static const u64 edges[] = {
    0, 1, 2, 0x7f, 0x80, 0xff, 0x7fff, 0x8000, 0xffff, 0x7fffffff, 0x80000000,
    0xffffffff, 0x100000000ull, 0x7fffffffffffffffull, 0x8000000000000000ull,
    0xffffffffffffffffull, 0xfffffffffffffffeull, 0xffffffff00000000ull,
    0x00000000fffffffeull, 0x8000000080000000ull, 0x3ff0000000000000ull,
    0x7ff0000000000000ull, 0x7ff8000000000000ull, 0xc000000000000000ull,
    0x3f8000003f800000ull, 0x4059000000000000ull, 0x41e0000000000000ull,
};
#define NEDGES (sizeof(edges) / sizeof(edges[0]))

static u64 pick(void)
{
    u64 r = rng();
    switch (r & 7) {
    case 0: case 1: return edges[(r >> 8) % NEDGES];
    case 2: return (u64)(uint32_t)rng();
    case 3: return (u64)(int64_t)(int32_t)rng();
    case 4: return rng() & 0xff;
    default: return rng();
    }
}

static void run(const char *name, fn3 f)
{
    static u64 cold[N];
    u64 sink = 0;
    int bad = 0;

    for (int i = 0; i < N; i++) {
        cold[i] = f(in[i][0], in[i][1], in[i][2]);
        checksum = (checksum ^ cold[i]) * 0x100000001b3ull;
    }
    for (int i = 0; i < WARM; i++) {
        sink ^= f(in[i % N][2], in[i % N][0], in[i % N][1]);
    }
    for (int i = 0; i < N; i++) {
        u64 hot = f(in[i][0], in[i][1], in[i][2]);
        if (hot != cold[i]) {
            if (bad++ < 3) {
                printf("MISMATCH %s a=%016llx b=%016llx c=%016llx cold=%016llx hot=%016llx\n",
                       name, (unsigned long long)in[i][0], (unsigned long long)in[i][1],
                       (unsigned long long)in[i][2], (unsigned long long)cold[i],
                       (unsigned long long)hot);
            }
        }
    }
    if (bad) {
        printf("FAIL %s (%d of %d)\n", name, bad, N);
        failures++;
    }
    (void)sink;
}

/* x0 = a, x1 = b, x2 = c; result in x0. x9..x15 and v0..v7 are scratch. */
#define T(name, body) \
    __attribute__((naked, noinline)) static u64 name(u64 a, u64 b, u64 c) \
    { __asm__(body "\n ret"); }
#define FLAGS "\n mrs x9, nzcv\n eor x0, x0, x9"
/* Carry in from bit 0 of c. */
#define CARRY "\n and x9, x2, #1\n cmp x9, #1"
#define FP2 "\n fmov d0, x0\n fmov d1, x1"
#define FP3 FP2 "\n fmov d2, x2"
#define SP2 "\n fmov s0, w0\n fmov s1, w1"
#define FPRET "\n fmov x0, d0"
#define VEC2 "\n mov v0.d[0], x0\n mov v0.d[1], x1\n mov v1.d[0], x1\n mov v1.d[1], x2\n mov v2.d[0], x2\n mov v2.d[1], x0"
#define VECRET "\n mov x0, v0.d[0]\n mov x9, v0.d[1]\n eor x0, x0, x9, ror #17"

/* Flags and carries. */
T(adds32, "adds w0, w0, w1" FLAGS)
T(adds64, "adds x0, x0, x1" FLAGS)
T(subs32, "subs w0, w0, w1" FLAGS)
T(subs64, "subs x0, x0, x1" FLAGS)
T(cmn32i, "cmn w0, #1\n mrs x0, nzcv")
T(cmn32, "cmn w0, w1\n mrs x0, nzcv")
T(cmn64, "cmn x0, x1\n mrs x0, nzcv")
T(cmp32, "cmp w0, w1\n mrs x0, nzcv")
T(cmp64, "cmp x0, x1\n mrs x0, nzcv")
T(negs32, "negs w0, w1" FLAGS)
T(adds32cs, "adds w9, w0, w1\n cset w0, cs")
T(adds32hi, "adds w9, w0, w1\n cset w0, hi\n cinc w0, w0, ls")
T(adc32, CARRY "\n adc w0, w0, w1")
T(adcs32, CARRY "\n adcs w0, w0, w1" FLAGS)
T(adcs64, CARRY "\n adcs x0, x0, x1" FLAGS)
T(sbc32, CARRY "\n sbc w0, w0, w1")
T(sbcs32, CARRY "\n sbcs w0, w0, w1" FLAGS)
T(sbcs64, CARRY "\n sbcs x0, x0, x1" FLAGS)
T(ngcs32, CARRY "\n ngcs w0, w1" FLAGS)
T(add128, "adds x9, x0, x1\n adc x0, x2, x1\n eor x0, x0, x9")
T(add64via32, "adds w9, w0, w1\n lsr x10, x0, #32\n lsr x11, x1, #32\n adcs w10, w10, w11\n orr x0, x9, x10, lsl #32" FLAGS)
T(ccmp32, "cmp x2, #5\n ccmp w0, w1, #2, hi\n mrs x0, nzcv")
T(ccmp64, "cmp x2, #5\n ccmp x0, x1, #9, lt\n mrs x0, nzcv")
T(ccmn32, "cmp x2, #5\n ccmn w0, w1, #4, ne\n mrs x0, nzcv")
T(ccmn64, "cmp x2, #5\n ccmn x0, x1, #1, ge\n mrs x0, nzcv")
T(ccmp32i, "cmp w2, w1\n ccmp w0, #17, #0, cs\n mrs x0, nzcv")
T(ands32, "ands w0, w0, w1" FLAGS)
T(bics64, "bics x0, x0, x1" FLAGS)
T(tst32, "tst w0, #0x80000000\n mrs x0, nzcv")
T(addsext, "adds x0, x0, w1, sxtw #2" FLAGS)
T(subsext, "subs w0, w0, w1, sxth" FLAGS)
T(addsuxtb, "adds w0, w0, w1, uxtb #1" FLAGS)
T(addsshift, "adds w0, w0, w1, lsr #7" FLAGS)
T(subsimm, "subs w0, w0, #4095" FLAGS)
T(msrnzcv, "and x9, x0, #0xf0000000\n msr nzcv, x9\n cset w0, hi\n cinc w0, w0, vs\n cinc w0, w0, mi\n adc w0, w0, w0")

/* Conditional selects. */
T(csel32, "cmp w0, w1\n csel w0, w0, w1, hi")
T(csel64, "cmp x0, x1\n csel x0, x0, x2, lt")
T(csinc, "cmp w0, w1\n csinc w0, w1, w2, ls")
T(csinv, "cmp x0, x1\n csinv x0, x1, x2, ge")
T(csneg, "cmn w0, w1\n csneg w0, w1, w2, cs")
T(cset, "cmn w0, w1\n cset w0, cc\n cmp w1, w2\n cinc w0, w0, gt")

/* Multiply and divide. */
T(mul32, "mul w0, w0, w1")
T(mul64, "mul x0, x0, x1")
T(madd32, "madd w0, w0, w1, w2")
T(msub64, "msub x0, x0, x1, x2")
T(smull, "smull x0, w0, w1")
T(umull, "umull x0, w0, w1")
T(smaddl, "smaddl x0, w0, w1, x2")
T(umsubl, "umsubl x0, w0, w1, x2")
T(smulh, "smulh x0, x0, x1")
T(umulh, "umulh x0, x0, x1")
T(udiv32, "udiv w0, w0, w1")
T(sdiv32, "sdiv w0, w0, w1")
T(udiv64, "udiv x0, x0, x1")
T(sdiv64, "sdiv x0, x0, x1")
T(mod32, "sdiv w9, w0, w1\n msub w0, w9, w1, w0")
T(mulovf, "smull x9, w0, w1\n cmp x9, w9, sxtw\n cset w0, ne\n eor x0, x0, x9")

/* Shifts and bit fields. */
T(lsl32, "lsl w0, w0, w1")
T(lsr32, "lsr w0, w0, w1")
T(asr32, "asr w0, w0, w1")
T(ror32, "ror w0, w0, w1")
T(lsl64, "lsl x0, x0, x1")
T(lsr64, "lsr x0, x0, x1")
T(asr64, "asr x0, x0, x1")
T(ror64, "ror x0, x0, x1")
T(rori32, "ror w0, w0, #13")
T(extr32, "extr w0, w0, w1, #7")
T(extr64, "extr x0, x0, x1, #13")
T(ubfx32, "ubfx w0, w0, #5, #9")
T(sbfx32, "sbfx w0, w0, #5, #9")
T(ubfx64, "ubfx x0, x0, #17, #30")
T(sbfx64, "sbfx x0, x0, #33, #7")
T(ubfiz32, "ubfiz w0, w0, #4, #10")
T(sbfiz64, "sbfiz x0, x0, #20, #30")
T(bfi32, "bfi w0, w1, #8, #12")
T(bfi64, "bfi x0, x1, #20, #30")
T(bfxil32, "bfxil w0, w1, #3, #10")
T(bfxil64, "bfxil x0, x1, #35, #20")
T(sxtb, "sxtb x0, w0")
T(sxth, "sxth w0, w0")
T(sxtw, "sxtw x0, w0")
T(uxtb, "uxtb w0, w0\n add x0, x0, w1, uxth")
T(clz32, "clz w0, w0")
T(clz64, "clz x0, x0")
T(cls32, "cls w0, w0")
T(cls64, "cls x0, x0")
T(rbit32, "rbit w0, w0")
T(rbit64, "rbit x0, x0")
T(rev32w, "rev w0, w0")
T(rev64, "rev x0, x0")
T(rev16w, "rev16 w0, w0")
T(rev16x, "rev16 x0, x0")
T(rev32x, "rev32 x0, x0")
T(orn, "orn w0, w0, w1, ror #3\n eon x0, x0, x2, asr #9\n bic x0, x0, x1, lsl #1")
T(movk, "movk x0, #0xbeef, lsl #16\n movk x0, #0x1234, lsl #48\n movn w9, #7\n eor x0, x0, x9")
T(crc32b_, "crc32b w0, w0, w1")
T(crc32h_, "crc32h w0, w0, w1")
T(crc32w_, "crc32w w0, w0, w1")
T(crc32x_, "crc32x w0, w0, x1")
T(crc32cw_, "crc32cw w0, w0, w1")
T(crc32cx_, "crc32cx w0, w0, x1")

/* Memory. */
T(mem_pair, "sub sp, sp, #64\n stp x0, x1, [sp]\n stp w2, w0, [sp, #16]\n ldp x9, x10, [sp]\n ldpsw x11, x12, [sp, #16]\n ldp w13, w14, [sp, #4]\n eor x0, x9, x10, ror #7\n eor x0, x0, x11, ror #13\n eor x0, x0, x12, ror #19\n add x0, x0, x13\n eor x0, x0, x14, lsl #5\n add sp, sp, #64")
T(mem_sizes, "sub sp, sp, #64\n str x0, [sp]\n str w1, [sp, #8]\n strh w2, [sp, #12]\n strb w2, [sp, #14]\n strb w1, [sp, #15]\n ldrb w9, [sp, #1]\n ldrsb x10, [sp, #2]\n ldrh w11, [sp, #4]\n ldrsh x12, [sp, #6]\n ldrsw x13, [sp, #8]\n ldr w14, [sp, #12]\n ldrsb w15, [sp, #15]\n eor x0, x9, x10, ror #3\n eor x0, x0, x11, ror #9\n eor x0, x0, x12, ror #21\n eor x0, x0, x13, ror #33\n eor x0, x0, x14, ror #41\n eor x0, x0, x15\n add sp, sp, #64")
T(mem_unaligned, "sub sp, sp, #64\n stp x0, x1, [sp]\n str x2, [sp, #16]\n ldur x9, [sp, #3]\n ldur w10, [sp, #9]\n ldurh w11, [sp, #5]\n stur x9, [sp, #24]\n ldr x12, [sp, #24]\n ldr x13, [sp, #16]\n eor x0, x9, x10, ror #11\n add x0, x0, x11\n eor x0, x0, x12, ror #5\n add x0, x0, x13\n add sp, sp, #64")
T(mem_index, "sub sp, sp, #96\n stp xzr, xzr, [sp]\n stp xzr, xzr, [sp, #16]\n stp xzr, xzr, [sp, #32]\n stp xzr, xzr, [sp, #48]\n mov x9, sp\n str x0, [x9], #8\n str x1, [x9], #8\n str x2, [x9, #8]!\n and x10, x1, #7\n ldr x11, [sp, x10, lsl #3]\n ldrb w12, [sp, w10, uxtw]\n ldr x13, [x9, #-8]!\n ldr x14, [x9], #-8\n eor x0, x11, x12, ror #3\n add x0, x0, x13\n eor x0, x0, x14, ror #23\n mov x15, sp\n sub x9, x9, x15\n add x0, x0, x9\n add sp, sp, #96")
T(mem_fp, "sub sp, sp, #64\n fmov d0, x0\n fmov d1, x1\n stp d0, d1, [sp]\n str s0, [sp, #16]\n ldp d2, d3, [sp]\n ldr s4, [sp, #16]\n ldr q5, [sp]\n str q5, [sp, #32]\n ldp x9, x10, [sp, #32]\n fmov x11, d2\n fmov x12, d3\n fmov w13, s4\n eor x0, x9, x10, ror #5\n add x0, x0, x11\n eor x0, x0, x12, ror #17\n add x0, x0, x13\n add sp, sp, #64")
T(mem_excl, "sub sp, sp, #32\n str x0, [sp]\n 1: ldxr x9, [sp]\n add x9, x9, x1\n stxr w10, x9, [sp]\n cbnz w10, 1b\n 2: ldxrb w11, [sp, #0]\n eor w11, w11, w2\n stxrb w10, w11, [sp, #0]\n cbnz w10, 2b\n ldr x0, [sp]\n add sp, sp, #32")
T(mem_exclp, "sub sp, sp, #32\n stp x0, x1, [sp]\n 1: ldaxp x9, x10, [sp]\n add x9, x9, x2\n eor x10, x10, x2\n stlxp w11, x9, x10, [sp]\n cbnz w11, 1b\n ldp x9, x10, [sp]\n eor x0, x9, x10, ror #9\n add sp, sp, #32")

/* Control flow inside one function. */
T(loop_self, "and x9, x1, #63\n add x9, x9, #1\n 1: eor x0, x0, x0, ror #7\n eor x0, x0, x2\n subs x9, x9, #1\n b.ne 1b")
T(loop_carry, "and x9, x1, #31\n add x9, x9, #1\n mov w10, #0\n 1: adds w0, w0, w2\n adc w10, w10, wzr\n subs x9, x9, #1\n b.ne 1b\n eor x0, x0, x10, lsl #32")
T(branchy, "tbz x0, #3, 1f\n add x0, x0, x1\n 1: cbz w1, 2f\n eor x0, x0, x2\n 2: tbnz x2, #63, 3f\n sub x0, x0, #77\n 3: cmp w0, w1\n b.hi 4f\n add x0, x0, #5\n 4: cmn w0, w2\n b.cc 5f\n add x0, x0, #1000\n 5: nop")
T(indirect, "and x9, x0, #3\n adr x10, 10f\n add x10, x10, x9, lsl #3\n br x10\n 10: add x0, x0, #11\n b 20f\n add x0, x0, x1\n b 20f\n eor x0, x0, x2\n b 20f\n sub x0, x0, #99\n b 20f\n 20: nop")
T(callret, "mov x15, x30\n bl 1f\n add x0, x0, #3\n mov x30, x15\n b 2f\n 1: eor x0, x0, x1, ror #5\n ret\n 2: nop")

/* Scalar floating point. */
T(fadd, FP2 "\n fadd d0, d0, d1" FPRET)
T(fsub, FP2 "\n fsub d0, d0, d1" FPRET)
T(fmul, FP2 "\n fmul d0, d0, d1" FPRET)
T(fdiv, FP2 "\n fdiv d0, d0, d1" FPRET)
T(fsqrt, FP2 "\n fsqrt d0, d0" FPRET)
T(fmadd, FP3 "\n fmadd d0, d0, d1, d2" FPRET)
T(fnmsub, FP3 "\n fnmsub d0, d0, d1, d2" FPRET)
T(fabsneg, FP2 "\n fabs d0, d0\n fneg d1, d1\n fadd d0, d0, d1" FPRET)
T(fminmax, FP3 "\n fmin d3, d0, d1\n fmax d4, d1, d2\n fminnm d5, d0, d2\n fmaxnm d0, d3, d4\n fadd d0, d0, d5" FPRET)
T(fcmp, FP2 "\n fcmp d0, d1\n mrs x0, nzcv")
T(fcmpz, FP2 "\n fcmp d0, #0.0\n mrs x0, nzcv")
T(fcmpe, SP2 "\n fcmpe s0, s1\n mrs x0, nzcv")
T(fccmp, FP3 "\n fcmp d2, #0.0\n fccmp d0, d1, #5, gt\n mrs x0, nzcv")
T(fcsel, FP3 "\n fcmp d0, d1\n fcsel d0, d1, d2, mi" FPRET)
T(fcvtzs64, FP2 "\n fcvtzs x0, d0")
T(fcvtzs32, FP2 "\n fcvtzs w0, d0")
T(fcvtzu64, FP2 "\n fcvtzu x0, d0")
T(fcvtzu32, FP2 "\n fcvtzu w0, d0")
T(fcvtzsfix, FP2 "\n fcvtzs w0, d0, #7")
T(fcvtas, FP2 "\n fcvtas x0, d0\n fcvtms w9, d1\n eor x0, x0, x9\n fcvtps x9, d0\n add x0, x0, x9\n fcvtns w9, d1\n eor x0, x0, x9, lsl #3")
T(scvtf64, "scvtf d0, x0" FPRET)
T(scvtf32, "scvtf d0, w0" FPRET)
T(ucvtf64, "ucvtf d0, x0" FPRET)
T(ucvtf32, "ucvtf d0, w0" FPRET)
T(scvtfs, "scvtf s0, w0\n ucvtf s1, x1\n fadd s0, s0, s1\n fmov w0, s0")
T(fcvtsd, SP2 "\n fcvt d0, s0\n fcvt s1, d0\n fmov x0, d0\n fmov w9, s1\n eor x0, x0, x9")
T(fcvtds, FP2 "\n fcvt s0, d0\n fmov w0, s0")
T(frint, FP2 "\n frintx d2, d0\n frintz d3, d1\n frinta d4, d0\n frintm d5, d1\n frintp d6, d0\n frintn d7, d1\n fadd d2, d2, d3\n fadd d4, d4, d5\n fadd d6, d6, d7\n fmov x0, d2\n fmov x9, d4\n fmov x10, d6\n eor x0, x0, x9, ror #7\n eor x0, x0, x10, ror #13")
T(fsingle, SP2 "\n fadd s2, s0, s1\n fmul s3, s0, s1\n fdiv s4, s0, s1\n fsqrt s5, s0\n fmov w0, s2\n fmov w9, s3\n fmov w10, s4\n fmov w11, s5\n eor x0, x0, x9, lsl #7\n add x0, x0, x10, lsl #13\n eor x0, x0, x11, lsl #32")
T(fmovimm, "fmov d0, #1.5\n fmov d1, x0\n fadd d0, d0, d1\n fmov s2, #-2.0\n fmov w9, s2\n fmov x0, d0\n eor x0, x0, x9")
T(dbl2int, FP2 "\n fcvtzs w9, d0\n scvtf d2, w9\n fcmp d0, d2\n cset w0, ne\n eor x0, x0, x9, lsl #1")

/* Vectors. */
T(vadd, VEC2 "\n add v0.16b, v0.16b, v1.16b\n add v0.8h, v0.8h, v2.8h\n sub v0.4s, v0.4s, v1.4s\n add v0.2d, v0.2d, v2.2d" VECRET)
T(vmul, VEC2 "\n mul v0.4s, v0.4s, v1.4s\n mla v0.8h, v1.8h, v2.8h\n mls v0.16b, v1.16b, v2.16b" VECRET)
T(vlogic, VEC2 "\n and v3.16b, v0.16b, v1.16b\n orr v4.16b, v1.16b, v2.16b\n eor v0.16b, v3.16b, v4.16b\n bsl v0.16b, v1.16b, v2.16b\n bic v0.16b, v0.16b, v3.16b\n orn v0.16b, v0.16b, v4.16b\n mvn v0.16b, v0.16b" VECRET)
T(vcmp, VEC2 "\n cmeq v3.16b, v0.16b, v1.16b\n cmgt v4.4s, v0.4s, v1.4s\n cmhi v5.8h, v1.8h, v2.8h\n cmge v6.2d, v0.2d, v2.2d\n cmtst v7.16b, v0.16b, v2.16b\n eor v0.16b, v3.16b, v4.16b\n eor v0.16b, v0.16b, v5.16b\n add v0.16b, v0.16b, v6.16b\n eor v0.16b, v0.16b, v7.16b" VECRET)
T(vshift, VEC2 "\n shl v3.4s, v0.4s, #5\n ushr v4.2d, v1.2d, #13\n sshr v5.8h, v2.8h, #3\n usra v3.4s, v1.4s, #9\n sli v4.2d, v0.2d, #7\n eor v0.16b, v3.16b, v4.16b\n add v0.16b, v0.16b, v5.16b" VECRET)
T(vshiftreg, VEC2 "\n ushl v3.4s, v0.4s, v1.4s\n sshl v4.2d, v1.2d, v2.2d\n eor v0.16b, v3.16b, v4.16b" VECRET)
T(vnarrow, VEC2 "\n xtn v3.8b, v0.8h\n shrn v4.4h, v1.4s, #7\n uxtl v5.8h, v3.8b\n sxtl v6.4s, v4.4h\n uqxtn v7.2s, v2.2d\n sqxtn v3.4h, v1.4s\n eor v0.16b, v5.16b, v6.16b\n add v0.16b, v0.16b, v7.16b\n eor v0.16b, v0.16b, v3.16b" VECRET)
T(vcnt, VEC2 "\n cnt v0.16b, v0.16b\n addv b3, v0.16b\n uaddlv h4, v1.16b\n addv s5, v2.4s\n umov w0, v3.b[0]\n umov w9, v4.h[0]\n fmov w10, s5\n eor x0, x0, x9, lsl #8\n add x0, x0, x10, lsl #20")
T(vpopcnt, "fmov d0, x0\n cnt v0.8b, v0.8b\n addv b0, v0.8b\n fmov w0, s0")
T(vsat, VEC2 "\n uqadd v3.16b, v0.16b, v1.16b\n sqadd v4.8h, v1.8h, v2.8h\n uqsub v5.4s, v0.4s, v2.4s\n sqsub v6.2d, v1.2d, v0.2d\n eor v0.16b, v3.16b, v4.16b\n add v0.16b, v0.16b, v5.16b\n eor v0.16b, v0.16b, v6.16b" VECRET)
T(vminmax, VEC2 "\n umax v3.16b, v0.16b, v1.16b\n smin v4.4s, v1.4s, v2.4s\n umin v5.8h, v0.8h, v2.8h\n smax v6.16b, v1.16b, v0.16b\n abs v7.4s, v0.4s\n neg v0.2d, v1.2d\n eor v0.16b, v0.16b, v3.16b\n add v0.16b, v0.16b, v4.16b\n eor v0.16b, v0.16b, v5.16b\n add v0.16b, v0.16b, v6.16b\n eor v0.16b, v0.16b, v7.16b" VECRET)
T(vperm, VEC2 "\n zip1 v3.16b, v0.16b, v1.16b\n uzp2 v4.8h, v1.8h, v2.8h\n trn1 v5.4s, v0.4s, v2.4s\n ext v6.16b, v0.16b, v1.16b, #5\n rev64 v7.16b, v2.16b\n eor v0.16b, v3.16b, v4.16b\n add v0.16b, v0.16b, v5.16b\n eor v0.16b, v0.16b, v6.16b\n add v0.16b, v0.16b, v7.16b" VECRET)
T(vtbl, VEC2 "\n movi v3.16b, #0x1f\n and v3.16b, v2.16b, v3.16b\n tbl v4.16b, {v0.16b}, v3.16b\n tbx v1.16b, {v0.16b}, v3.16b\n eor v0.16b, v4.16b, v1.16b" VECRET)
T(vmov, VEC2 "\n umov w9, v0.b[3]\n smov x10, v1.h[2]\n mov w11, v2.s[1]\n dup v3.4s, w9\n dup v4.2d, x10\n ins v3.h[5], w11\n ins v4.b[9], v0.b[2]\n movi v5.4s, #0x7f, lsl #8\n mvni v6.8h, #0x12\n eor v0.16b, v3.16b, v4.16b\n add v0.16b, v0.16b, v5.16b\n eor v0.16b, v0.16b, v6.16b" VECRET)
T(vwiden, VEC2 "\n umull v3.2d, v0.2s, v1.2s\n smull2 v4.4s, v1.8h, v2.8h\n uaddl v5.8h, v0.8b, v2.8b\n saddw v6.2d, v1.2d, v0.2s\n addp v7.4s, v0.4s, v1.4s\n pmull v0.8h, v1.8b, v2.8b\n eor v0.16b, v0.16b, v3.16b\n add v0.16b, v0.16b, v4.16b\n eor v0.16b, v0.16b, v5.16b\n add v0.16b, v0.16b, v6.16b\n eor v0.16b, v0.16b, v7.16b" VECRET)
T(vfp, VEC2 "\n fadd v3.2d, v0.2d, v1.2d\n fmul v4.2d, v1.2d, v2.2d\n fsub v5.4s, v0.4s, v2.4s\n fdiv v6.2d, v0.2d, v2.2d\n fabs v7.2d, v1.2d\n eor v0.16b, v3.16b, v4.16b\n eor v0.16b, v0.16b, v5.16b\n eor v0.16b, v0.16b, v6.16b\n eor v0.16b, v0.16b, v7.16b" VECRET)
T(vcvt, VEC2 "\n scvtf v3.2d, v0.2d\n ucvtf v4.4s, v1.4s\n fcvtzs v5.2d, v2.2d\n fcvtzu v6.4s, v0.4s\n eor v0.16b, v3.16b, v4.16b\n eor v0.16b, v0.16b, v5.16b\n eor v0.16b, v0.16b, v6.16b" VECRET)
T(vscalar, VEC2 "\n add d3, d0, d1\n sub d4, d1, d2\n cmeq d5, d0, d2\n ushr d6, d1, #11\n shl d7, d2, #3\n eor v0.16b, v3.16b, v4.16b\n eor v0.16b, v0.16b, v5.16b\n add d0, d0, d6\n eor v0.16b, v0.16b, v7.16b\n fmov x0, d0")
T(vld1, "sub sp, sp, #96\n stp x0, x1, [sp]\n stp x2, x0, [sp, #16]\n ld1 {v0.16b}, [sp]\n mov x9, sp\n ld1 {v1.2d, v2.2d}, [x9], #32\n st1 {v1.16b}, [x9]\n ld1r {v3.4s}, [sp]\n ld1 {v4.b}[5], [sp]\n eor v0.16b, v0.16b, v2.16b\n add v0.16b, v0.16b, v3.16b\n eor v0.16b, v0.16b, v4.16b\n ldr x10, [sp, #40]\n mov x0, v0.d[0]\n mov x9, v0.d[1]\n eor x0, x0, x9, ror #17\n add x0, x0, x10\n add sp, sp, #96")

struct test { const char *name; fn3 f; };
#define E(name) { #name, name }
static const struct test tests[] = {
    E(adds32), E(adds64), E(subs32), E(subs64), E(cmn32i), E(cmn32), E(cmn64),
    E(cmp32), E(cmp64), E(negs32), E(adds32cs), E(adds32hi), E(adc32),
    E(adcs32), E(adcs64), E(sbc32), E(sbcs32), E(sbcs64), E(ngcs32), E(add128),
    E(add64via32), E(ccmp32), E(ccmp64), E(ccmn32), E(ccmn64), E(ccmp32i),
    E(ands32), E(bics64), E(tst32), E(addsext), E(subsext), E(addsuxtb),
    E(addsshift), E(subsimm), E(msrnzcv),
    E(csel32), E(csel64), E(csinc), E(csinv), E(csneg), E(cset),
    E(mul32), E(mul64), E(madd32), E(msub64), E(smull), E(umull), E(smaddl),
    E(umsubl), E(smulh), E(umulh), E(udiv32), E(sdiv32), E(udiv64), E(sdiv64),
    E(mod32), E(mulovf),
    E(lsl32), E(lsr32), E(asr32), E(ror32), E(lsl64), E(lsr64), E(asr64),
    E(ror64), E(rori32), E(extr32), E(extr64), E(ubfx32), E(sbfx32), E(ubfx64),
    E(sbfx64), E(ubfiz32), E(sbfiz64), E(bfi32), E(bfi64), E(bfxil32),
    E(bfxil64), E(sxtb), E(sxth), E(sxtw), E(uxtb), E(clz32), E(clz64),
    E(cls32), E(cls64), E(rbit32), E(rbit64), E(rev32w), E(rev64), E(rev16w),
    E(rev16x), E(rev32x), E(orn), E(movk), E(crc32b_), E(crc32h_), E(crc32w_),
    E(crc32x_), E(crc32cw_), E(crc32cx_),
    E(mem_pair), E(mem_sizes), E(mem_unaligned), E(mem_index), E(mem_fp),
    E(mem_excl), E(mem_exclp),
    E(loop_self), E(loop_carry), E(branchy), E(indirect), E(callret),
    E(fadd), E(fsub), E(fmul), E(fdiv), E(fsqrt), E(fmadd), E(fnmsub),
    E(fabsneg), E(fminmax), E(fcmp), E(fcmpz), E(fcmpe), E(fccmp), E(fcsel),
    E(fcvtzs64), E(fcvtzs32), E(fcvtzu64), E(fcvtzu32), E(fcvtzsfix),
    E(fcvtas), E(scvtf64), E(scvtf32), E(ucvtf64), E(ucvtf32), E(scvtfs),
    E(fcvtsd), E(fcvtds), E(frint), E(fsingle), E(fmovimm), E(dbl2int),
    E(vadd), E(vmul), E(vlogic), E(vcmp), E(vshift), E(vshiftreg), E(vnarrow),
    E(vcnt), E(vpopcnt), E(vsat), E(vminmax), E(vperm), E(vtbl), E(vmov),
    E(vwiden), E(vfp), E(vcvt), E(vscalar), E(vld1),
};

/*
 * Run-time generated code: "movz w0, #imm; ret", run until hot, patched,
 * flushed and run again, as a JIT does when it repatches a call site.
 */
static uint32_t movz(unsigned imm) { return 0x52800000u | ((imm & 0xffff) << 5); }
#define RET 0xd65f03c0u

static void flush(void *p, size_t n)
{
    __builtin___clear_cache((char *)p, (char *)p + n);
}

static int smc_patch(void)
{
    uint32_t *code = mmap(NULL, 4096, PROT_READ | PROT_WRITE | PROT_EXEC,
                          MAP_PRIVATE | MAP_ANONYMOUS, -1, 0);
    int bad = 0;
    if (code == MAP_FAILED) { printf("smc_patch: mmap failed\n"); return 1; }
    for (unsigned round = 0; round < 40; round++) {
        code[0] = movz(round + 100);
        code[1] = RET;
        flush(code, 8);
        u64 (*f)(void) = (u64 (*)(void))code;
        for (int i = 0; i < 3000; i++) {
            if (f() != round + 100) { bad++; break; }
        }
    }
    munmap(code, 4096);
    return bad;
}

/* The same, with the page remapped between rounds and W^X toggled. */
static int smc_remap(void)
{
    int bad = 0;
    for (unsigned round = 0; round < 40; round++) {
        uint32_t *code = mmap(NULL, 4096, PROT_READ | PROT_WRITE,
                              MAP_PRIVATE | MAP_ANONYMOUS, -1, 0);
        if (code == MAP_FAILED) { printf("smc_remap: mmap failed\n"); return 1; }
        code[0] = movz(round + 7);
        code[1] = RET;
        mprotect(code, 4096, PROT_READ | PROT_EXEC);
        flush(code, 8);
        u64 (*f)(void) = (u64 (*)(void))code;
        for (int i = 0; i < 3000; i++) {
            if (f() != round + 7) { bad++; break; }
        }
        mprotect(code, 4096, PROT_READ | PROT_WRITE);
        code[0] = movz(round + 9);
        mprotect(code, 4096, PROT_READ | PROT_EXEC);
        flush(code, 8);
        for (int i = 0; i < 3000; i++) {
            if (f() != round + 9) { bad++; break; }
        }
        munmap(code, 4096);
    }
    return bad;
}

/* A hot loop calls through a patchable direct branch, as a JIT's call linking does. */
static int smc_branch(void)
{
    uint32_t *code = mmap(NULL, 4096, PROT_READ | PROT_WRITE | PROT_EXEC,
                          MAP_PRIVATE | MAP_ANONYMOUS, -1, 0);
    int bad = 0;
    if (code == MAP_FAILED) { printf("smc_branch: mmap failed\n"); return 1; }
    /* 0: b <target>; 4: movz w0,#1; ret; 12: movz w0,#2; ret; 20: movz w0,#3; ret */
    code[1] = movz(1); code[2] = RET;
    code[3] = movz(2); code[4] = RET;
    code[5] = movz(3); code[6] = RET;
    u64 (*f)(void) = (u64 (*)(void))code;
    for (unsigned round = 0; round < 60; round++) {
        unsigned want = round % 3 + 1;
        code[0] = 0x14000000u | (1 + (want - 1) * 2);
        flush(code, 4);
        for (int i = 0; i < 2500; i++) {
            if (f() != want) { bad++; break; }
        }
    }
    munmap(code, 4096);
    return bad;
}

/* Another thread patches code that the main thread keeps running. */
static uint32_t *shared_code;
static volatile int patch_value, patch_stop;

static void *patcher(void *arg)
{
    (void)arg;
    for (unsigned v = 1; !patch_stop; v++) {
        unsigned imm = v % 1000 + 1;
        patch_value = 0;
        shared_code[0] = movz(imm);
        flush(shared_code, 4);
        patch_value = imm;
        usleep(2000);
    }
    return NULL;
}

static int smc_thread(void)
{
    pthread_t t;
    int bad = 0;
    shared_code = mmap(NULL, 4096, PROT_READ | PROT_WRITE | PROT_EXEC,
                       MAP_PRIVATE | MAP_ANONYMOUS, -1, 0);
    if (shared_code == MAP_FAILED) { printf("smc_thread: mmap failed\n"); return 1; }
    shared_code[0] = movz(1);
    shared_code[1] = RET;
    flush(shared_code, 8);
    patch_value = 1;
    u64 (*f)(void) = (u64 (*)(void))shared_code;
    if (pthread_create(&t, NULL, patcher, NULL)) { printf("smc_thread: no thread\n"); return 1; }
    for (int i = 0; i < 400000; i++) {
        int before = patch_value;
        u64 got = f();
        int after = patch_value;
        /* Only judge calls that did not overlap a patch. */
        if (before && before == after && got != (u64)before) {
            if (bad++ < 3) {
                printf("smc_thread i=%d before=%d after=%d got=%llu\n", i, before, after, (unsigned long long)got);
            }
        }
    }
    patch_stop = 1;
    pthread_join(t, NULL);
    munmap(shared_code, 4096);
    return bad;
}

/* Threads with their own hot loops: registers must not leak between them. */
static void *spin(void *arg)
{
    u64 seed = (u64)(uintptr_t)arg, acc = 0;
    for (int i = 0; i < 300000; i++) {
        acc += adds32cs(seed + i, ~(u64)i, 0) + loop_carry(seed ^ i, i, seed);
        acc = (acc << 7) | (acc >> 57);
    }
    return (void *)(uintptr_t)acc;
}

static int threads(void)
{
    pthread_t t[4];
    void *first[4], *second[4];
    int bad = 0;
    for (int round = 0; round < 2; round++) {
        for (int i = 0; i < 4; i++) {
            pthread_create(&t[i], NULL, spin, (void *)(uintptr_t)(i * 0x1234567 + 1));
        }
        for (int i = 0; i < 4; i++) {
            pthread_join(t[i], round ? &second[i] : &first[i]);
        }
    }
    for (int i = 0; i < 4; i++) {
        bad += first[i] != second[i];
    }
    return bad;
}

static void extra(const char *name, int (*f)(void))
{
    int bad = f();
    if (bad) {
        printf("FAIL %s (%d)\n", name, bad);
        failures++;
    }
}

int main(void)
{
    setvbuf(stdout, NULL, _IONBF, 0);
    printf("TBTEST START %zu cases\n", sizeof(tests) / sizeof(tests[0]));
    for (int i = 0; i < N; i++) {
        for (int j = 0; j < 3; j++) {
            in[i][j] = pick();
        }
    }
    for (size_t i = 0; i < sizeof(tests) / sizeof(tests[0]); i++) {
        run(tests[i].name, tests[i].f);
    }
    printf("TBTEST cold checksum %016llx\n", (unsigned long long)checksum);
    extra("smc_patch", smc_patch);
    extra("smc_remap", smc_remap);
    extra("smc_branch", smc_branch);
    /*
     * With several CPUs the patching thread really runs in parallel, and
     * this check then also fails on real hardware.
     */
    if (sysconf(_SC_NPROCESSORS_ONLN) == 1) {
        extra("smc_thread", smc_thread);
    }
    extra("threads", threads);
    printf("TBTEST DONE failures=%d\n", failures);
    if (getpid() == 1) {
        for (;;) {
            pause();
        }
    }
    return failures != 0;
}
