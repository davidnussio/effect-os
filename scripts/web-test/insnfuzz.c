/*
 * Random AArch64 instruction test, for comparing two emulators.
 *
 * For each instruction family it builds random encodings, runs each one
 * from a known register, flag, vector and memory state, and folds the state
 * afterwards into a checksum. The same binary prints the same lines on any
 * correct implementation of the same CPU model.
 *
 * Usage (as /init or a program): insnfuzz [family [first [count]]]
 * With a family, every instruction is printed with its own checksum.
 *
 * Build: zig cc -target aarch64-linux-musl -static -O1 insnfuzz.c -o insnfuzz
 */
#define _GNU_SOURCE
#include <setjmp.h>
#include <signal.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/mman.h>
#include <unistd.h>

typedef uint64_t u64;
typedef uint32_t u32;

struct state {
    u64 x[8];        /* 0 */
    u64 nzcv;        /* 64 */
    u64 fpsr;        /* 72 */
    u64 v[8][2];     /* 80 */
};

/* Large enough for the widest scaled offset on either side of the base. */
#define MEM_SIZE 4096
static uint8_t mem[MEM_SIZE + 64] __attribute__((aligned(64)));
static u32 *code;
static sigjmp_buf trap;

static u64 rng_state;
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
    0x3ff0000000000000ull, 0x7ff0000000000000ull, 0x7ff8000000000000ull,
    0xfff0000000000000ull, 0x0010000000000000ull, 0x000fffffffffffffull,
    0x3f8000003f800000ull, 0x7f8000007f800000ull, 0x4059000000000000ull,
    0x41e0000000000000ull, 0xc1e0000000000000ull, 0x43e0000000000000ull,
    0x3fe0000000000000ull, 0x4000000040000000ull, 0x3c003c003c003c00ull,
};
#define NEDGES (sizeof(edges) / sizeof(edges[0]))

static u64 pick(void)
{
    u64 r = rng();
    switch (r & 7) {
    case 0: case 1: return edges[(r >> 8) % NEDGES];
    case 2: return (u64)(u32)rng();
    case 3: return (u64)(int64_t)(int32_t)rng();
    case 4: return rng() & 0xff;
    /* A double of ordinary magnitude, so that arithmetic has to round. */
    case 5: return (rng() & 0x800fffffffffffffull) | ((0x3f0 + (rng() % 0x20)) << 52);
    default: return rng();
    }
}

static void on_signal(int sig)
{
    siglongjmp(trap, sig);
}

/*
 * The stub: load the state that x9 points at, run one instruction, store
 * the state back. x0..x7 and v0..v7 belong to the instruction.
 */
static void build_stub(u32 insn)
{
    u32 *p = code;
    *p++ = 0xaa0003e9;                      /* mov x9, x0 */
    *p++ = 0xf940212a;                      /* ldr x10, [x9, #64] */
    *p++ = 0xd51b420a;                      /* msr nzcv, x10 */
    *p++ = 0xd51b443f;                      /* msr fpsr, xzr */
    for (int i = 0; i < 8; i++) {
        /* ldr q<i>, [x9, #80 + 16 * i] */
        *p++ = 0x3dc00120 | ((5 + i) << 10) | i;
    }
    for (int i = 0; i < 8; i++) {
        /* ldr x<i>, [x9, #8 * i] */
        *p++ = 0xf9400120 | (i << 10) | i;
    }
    *p++ = insn;
    for (int i = 0; i < 8; i++) {
        *p++ = 0xf9000120 | (i << 10) | i;  /* str x<i>, [x9, #8 * i] */
    }
    for (int i = 0; i < 8; i++) {
        *p++ = 0x3d800120 | ((5 + i) << 10) | i;
    }
    *p++ = 0xd53b420a;                      /* mrs x10, nzcv */
    *p++ = 0xf900212a;                      /* str x10, [x9, #64] */
    *p++ = 0xd53b442a;                      /* mrs x10, fpsr */
    *p++ = 0xf900252a;                      /* str x10, [x9, #72] */
    *p++ = 0xd65f03c0;                      /* ret */
    __builtin___clear_cache((char *)code, (char *)p);
}

static u64 fold(u64 h, u64 v)
{
    h ^= v;
    h *= 0x100000001b3ull;
    return h ^ (h >> 29);
}

enum { F_MEM = 1 };

struct family {
    const char *name;
    u32 mask, value;     /* fixed bits */
    u32 regs;            /* bit i set: a 5-bit register field starts at bit i */
    u32 base;            /* bit i set: that field is the base register, x7 */
    u32 index;           /* bit i set: that field is the index register, x6 */
    u32 clear;           /* bits forced to zero, to keep offsets in range */
    int flags;
};

#define RD (1u << 0)
#define RN (1u << 5)
#define RA (1u << 10)
#define RM (1u << 16)

static const struct family families[] = {
    /* Integer data processing. */
    { "addsub_imm",    0x1f800000, 0x11000000, RD | RN },
    { "logic_imm",     0x1f800000, 0x12000000, RD | RN },
    { "movewide",      0x1f800000, 0x12800000, RD },
    { "bitfield",      0x1f800000, 0x13000000, RD | RN },
    { "extract",       0x1f800000, 0x13800000, RD | RN | RM },
    { "logic_shift",   0x1f000000, 0x0a000000, RD | RN | RM },
    { "addsub_shift",  0x1f200000, 0x0b000000, RD | RN | RM },
    { "addsub_ext",    0x1f200000, 0x0b200000, RD | RN | RM },
    { "addsub_carry",  0x1fe0fc00, 0x1a000000, RD | RN | RM },
    { "condcmp_reg",   0x1fe00c10, 0x1a400000, RN | RM },
    { "condcmp_imm",   0x1fe00c10, 0x1a400800, RN },
    { "condsel",       0x1fe00800, 0x1a800000, RD | RN | RM },
    { "dp3",           0x1f000000, 0x1b000000, RD | RN | RA | RM },
    { "dp2",           0x5fe00000, 0x1ac00000, RD | RN | RM },
    { "dp1",           0x5fe00000, 0x5ac00000, RD | RN },
    /* Scalar floating point. */
    { "fp_dp1",        0xff207c00, 0x1e204000, RD | RN },
    { "fp_dp2",        0xff200c00, 0x1e200800, RD | RN | RM },
    { "fp_dp3",        0xff000000, 0x1f000000, RD | RN | RA | RM },
    { "fp_cmp",        0xff203c07, 0x1e202000, RN | RM },
    { "fp_ccmp",       0xff200c00, 0x1e200400, RN | RM },
    { "fp_csel",       0xff200c00, 0x1e200c00, RD | RN | RM },
    { "fp_imm",        0xff201fe0, 0x1e201000, RD },
    { "fp_int",        0x7f20fc00, 0x1e200000, RD | RN },
    { "fp_fixed",      0x7f200000, 0x1e000000, RD | RN },
    /* Vectors. */
    { "simd_3same",    0x9f200400, 0x0e200400, RD | RN | RM },
    { "simd_3diff",    0x9f200c00, 0x0e200000, RD | RN | RM },
    { "simd_2misc",    0x9f3e0c00, 0x0e200800, RD | RN },
    { "simd_across",   0x9f3e0c00, 0x0e300800, RD | RN },
    { "simd_copy",     0x9fe08400, 0x0e000400, RD | RN },
    { "simd_modimm",   0x9ff80c00, 0x0f000400, RD },
    { "simd_shiftimm", 0x9f800400, 0x0f000400, RD | RN },
    { "simd_permute",  0xbf208c00, 0x0e000800, RD | RN | RM },
    { "simd_ext",      0xbfe08400, 0x2e000000, RD | RN | RM },
    { "simd_tbl",      0xbfe08c00, 0x0e000000, RD | RN | RM },
    { "simd_vecidx",   0x9f000400, 0x0f000000, RD | RN | RM },
    { "scalar_3same",  0xdf200400, 0x5e200400, RD | RN | RM },
    { "scalar_3diff",  0xdf200c00, 0x5e200000, RD | RN | RM },
    { "scalar_2misc",  0xdf3e0c00, 0x5e200800, RD | RN },
    { "scalar_pair",   0xdf3e0c00, 0x5e300800, RD | RN },
    { "scalar_copy",   0xdfe08400, 0x5e000400, RD | RN },
    { "scalar_shimm",  0xdf800400, 0x5f000400, RD | RN },
    { "scalar_vecidx", 0xdf000400, 0x5f000000, RD | RN | RM },
    { "crypto_aes",    0xff3e0c00, 0x4e280800, RD | RN },
    /* Memory: the base is x7, in the middle of a buffer; the index is x6. */
    { "ldst_uimm",     0x3b000000, 0x39000000, RD | RN, RN, 0, 0x003f0000, F_MEM },
    { "ldst_unscaled", 0x3b200c00, 0x38000000, RD | RN, RN, 0, 0, F_MEM },
    { "ldst_post",     0x3b200c00, 0x38000400, RD | RN, RN, 0, 0, F_MEM },
    { "ldst_pre",      0x3b200c00, 0x38000c00, RD | RN, RN, 0, 0, F_MEM },
    { "ldst_regoff",   0x3b200c00, 0x38200800, RD | RN | RM, RN, RM, 0, F_MEM },
    { "ldst_pair",     0x3a000000, 0x28000000, RD | RN | RA, RN, 0, 0x00100000, F_MEM },
    { "ldst_excl",     0x3f000000, 0x08000000, RD | RN | RA | RM, RN, 0, 0, F_MEM },
    { "simd_ldst",     0xbfbf0000, 0x0c000000, RD | RN, RN, 0, 0, F_MEM },
    { "simd_ldst_one", 0xbf9f0000, 0x0d000000, RD | RN, RN, 0, 0, F_MEM },
};
#define NFAMILIES (sizeof(families) / sizeof(families[0]))

static u32 make_insn(const struct family *f)
{
    u32 insn = (u32)rng();
    insn = (insn & ~f->mask) | f->value;
    insn &= ~f->clear;
    for (int bit = 0; bit < 32; bit++) {
        if (f->regs & (1u << bit)) {
            u32 reg = (insn >> bit) & 7;
            if (f->base & (1u << bit)) {
                reg = 7;
            } else if (f->index & (1u << bit)) {
                reg = 6;
            } else if (f->flags & F_MEM) {
                reg %= 6;   /* never overwrite the base or the index */
            }
            insn = (insn & ~(0x1fu << bit)) | (reg << bit);
        }
    }
    return insn;
}

static void fill_state(struct state *s, int flags)
{
    for (int i = 0; i < 8; i++) {
        s->x[i] = pick();
        s->v[i][0] = pick();
        s->v[i][1] = pick();
    }
    s->nzcv = (rng() & 0xf) << 28;
    s->fpsr = 0;
    if (flags & F_MEM) {
        s->x[6] = rng() & 0x1f;
        s->x[7] = (u64)(uintptr_t)(mem + MEM_SIZE / 2);
        for (int i = 0; i < MEM_SIZE; i += 8) {
            u64 v = rng();
            memcpy(mem + i, &v, 8);
        }
    }
}

static u64 run_one(u32 insn, int flags, int *trapped)
{
    struct state s;
    u64 h = 0xcbf29ce484222325ull;
    int sig;

    fill_state(&s, flags);
    build_stub(insn);
    sig = sigsetjmp(trap, 1);
    if (sig == 0) {
        ((void (*)(struct state *))code)(&s);
        for (int i = 0; i < 8; i++) {
            u64 x = s.x[i];
            if ((flags & F_MEM) && x - (u64)(uintptr_t)mem < MEM_SIZE + 64) {
                x -= (u64)(uintptr_t)mem;   /* an address: keep the offset */
            }
            h = fold(h, x);
            h = fold(h, s.v[i][0]);
            h = fold(h, s.v[i][1]);
        }
        h = fold(h, s.nzcv);
        h = fold(h, s.fpsr);
        if (flags & F_MEM) {
            for (int i = 0; i < MEM_SIZE; i += 8) {
                u64 v;
                memcpy(&v, mem + i, 8);
                h = fold(h, v);
            }
        }
    } else {
        *trapped = sig;
        h = fold(h, 0x1000 + sig);
    }
    return h;
}

int main(int argc, char **argv)
{
    const char *only = argc > 1 ? argv[1] : NULL;
    long first = argc > 2 ? atol(argv[2]) : 0;
    long count = argc > 3 ? atol(argv[3]) : 3000;
    struct sigaction sa;

    setvbuf(stdout, NULL, _IONBF, 0);
    memset(&sa, 0, sizeof(sa));
    sa.sa_handler = on_signal;
    sa.sa_flags = SA_NODEFER;
    sigaction(SIGILL, &sa, NULL);
    sigaction(SIGSEGV, &sa, NULL);
    sigaction(SIGBUS, &sa, NULL);
    sigaction(SIGFPE, &sa, NULL);
    sigaction(SIGTRAP, &sa, NULL);

    code = mmap(NULL, 4096, PROT_READ | PROT_WRITE | PROT_EXEC,
                MAP_PRIVATE | MAP_ANONYMOUS, -1, 0);
    if (code == MAP_FAILED) {
        printf("FUZZ mmap failed\n");
        return 1;
    }
    printf("FUZZ START\n");
    for (size_t f = 0; f < NFAMILIES; f++) {
        const struct family *fam = &families[f];
        u64 sum = 0;
        int traps = 0;

        if (only && strcmp(only, fam->name)) {
            continue;
        }
        /* Every family starts from its own seed, whatever ran before. */
        rng_state = 0x9e3779b97f4a7c15ull * (f + 1);
        for (long i = 0; i < first + count; i++) {
            u32 insn = make_insn(fam);
            for (int rep = 0; rep < 2; rep++) {
                int trapped = 0;
                u64 h = run_one(insn, fam->flags, &trapped);
                if (i < first) {
                    continue;
                }
                traps += trapped != 0;
                sum = fold(sum, h);
                if (only && !trapped) {
                    printf("I %s %ld.%d %08x %016llx\n", fam->name, i, rep, insn,
                           (unsigned long long)h);
                }
            }
        }
        printf("FUZZ %s %016llx traps=%d\n", fam->name, (unsigned long long)sum, traps);
    }
    printf("FUZZ DONE\n");
    if (getpid() == 1) {
        for (;;) {
            pause();
        }
    }
    return 0;
}
