import { afterAll, beforeAll, expect, test } from "bun:test"
import { Effect, Exit, Layer, Stream } from "effect"
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { commands } from "./commands"
import type { ProcessEntry } from "./commands/proc"
import type { FileSystemError } from "./errors"
import { decodeUtsname, Linux, utsnameBytes } from "./linux"
import { fakeLinux } from "./linux.fake"
import { Power } from "./pid1"
import { parseStat, Procfs, type ProcfsFormatError } from "./procfs"
import { Session } from "./session"
import { execute } from "./shell"

let proc = ""

// Fields after the command name: state, ppid, 15 others, then num_threads.
const stat = (pid: number, name: string, state: string, ppid: number, threads: number) =>
  `${pid} (${name}) ${state} ${ppid} ${"0 ".repeat(15)}${threads} 0 4242 0 0\n`

const fixture = async (path: string, text: string) => {
  await mkdir(join(proc, path, ".."), { recursive: true })
  await writeFile(join(proc, path), text)
}

beforeAll(async () => {
  proc = await mkdtemp(join(tmpdir(), "effectos-proc-"))
  await fixture("1/stat", stat(1, "init", "S", 0, 9))
  await fixture("1/status", "Name:\tinit\nThreads:\t9\nVmRSS:\t   51200 kB\n")
  await fixture("1/cmdline", "/init\0")
  await fixture("2/stat", stat(2, "kthreadd", "S", 0, 1))
  await fixture("2/status", "Name:\tkthreadd\nThreads:\t1\n")
  await fixture("2/cmdline", "")
  await fixture("300/stat", stat(300, "a) (b c", "R", 1, 1))
  await fixture("300/status", "VmRSS:\t4 kB\n")
  await fixture("300/cmdline", "/bin/tool\0--flag\0two words\0")
  // Exited between the directory scan and reading its status.
  await fixture("400/stat", stat(400, "gone", "Z", 1, 1))
  await fixture("self/stat", "not a pid directory")
  await fixture("meminfo", [
    "MemTotal:        1000 kB", "MemFree:          600 kB", "MemAvailable:     800 kB",
    "Buffers:            10 kB", "Cached:             90 kB", "SwapTotal:          0 kB",
    "SwapFree:           0 kB", "HugePages_Total:       0", ""
  ].join("\n"))
  await fixture("uptime", "123.45 456.78\n")
  await fixture("loadavg", "0.10 0.20 0.30 1/50 99\n")
  await fixture("mounts", "proc /proc proc rw,relatime 0 0\nnone /mnt/a\\040b tmpfs rw 0 0\n")
})
afterAll(() => rm(proc, { recursive: true, force: true }))

const run = <A, E>(effect: Effect.Effect<A, E, Session | Procfs>, extra: Layer.Layer<never> = Layer.empty) =>
  Effect.runPromise(Effect.provide(effect, Layer.mergeAll(Session.layer("/work"), Procfs.layer(proc), extra)))

test("ps reads processes from procfs and skips one that exited", async () => {
  expect(await run(commands.run("ps", {}))).toEqual([
    { pid: 1, ppid: 0, state: "S", threads: 9, residentBytes: 51200 * 1024, name: "init", command: "/init" },
    { pid: 2, ppid: 0, state: "S", threads: 1, residentBytes: 0, name: "kthreadd", command: "[kthreadd]" },
    { pid: 300, ppid: 1, state: "R", threads: 1, residentBytes: 4096, name: "a) (b c", command: "/bin/tool --flag two words" }
  ])
})

test("a malformed stat line is a typed error", async () => {
  const error = await Effect.runPromise(Effect.flip(parseStat("9/stat", "9 (x) S notanumber")))
  expect(error._tag).toBe("ProcfsFormatError")
  expect(error.message).toBe("ppid is not a number: notanumber")
})

test("free reports memory in bytes", async () => {
  expect(await run(commands.run("free", {}))).toEqual({
    totalBytes: 1024000,
    usedBytes: 204800,
    freeBytes: 614400,
    availableBytes: 819200,
    buffersBytes: 10240,
    cachedBytes: 92160,
    swapTotalBytes: 0,
    swapFreeBytes: 0
  })
})

test("uptime reports seconds and load averages", async () => {
  expect(await run(commands.run("uptime", {}))).toEqual({ uptimeSeconds: 123.45, load1: 0.1, load5: 0.2, load15: 0.3 })
})

test("mount lists the mount table and unescapes paths", async () => {
  expect(await run(commands.run("mount", {}))).toEqual([
    { source: "proc", target: "/proc", type: "proc", options: ["rw", "relatime"] },
    { source: "none", target: "/mnt/a b", type: "tmpfs", options: ["rw"] }
  ])
})

test("mount mounts through the Linux service with a session-relative target", async () => {
  const calls: Array<[string, string]> = []
  const linux = Layer.succeed(Linux, fakeLinux({ mount: (type, target) => Effect.sync(() => { calls.push([type, target]) }) }))
  const table = await run(execute(commands, "mount tmpfs scratch"), linux)
  expect(calls).toEqual([["tmpfs", "/work/scratch"]])
  expect(table).toContain("/mnt/a b")
})

test("mount needs both a type and a target", async () => {
  const error = await run(Effect.flip(execute(commands, "mount tmpfs")))
  expect(error._tag).toBe("InputError")
  expect(error.message).toBe("give both a filesystem type and a target, or neither\nUsage: mount <type> <target>")
})

test("native commands report a missing Linux service", async () => {
  const error = await run(Effect.flip(commands.run("uname", {})))
  expect(error._tag).toBe("ServiceUnavailableError")
  const mountError = await run(Effect.flip(commands.run("mount", { type: "tmpfs", target: "/x" })))
  expect(mountError._tag).toBe("ServiceUnavailableError")
})

test("uname returns the Linux service's identification", async () => {
  const linux = Layer.succeed(Linux, fakeLinux())
  expect(await run(execute(commands, "uname"), linux)).toBe(
    "sysname: Linux\nnodename: (none)\nrelease: 7.3.7-1-virt\nversion: #1 SMP\nmachine: aarch64\ndomainname: (none)\n"
  )
})

test("utsname slots decode up to their NUL terminator", () => {
  const buffer = new Uint8Array(utsnameBytes)
  const fields = ["Linux", "effectos", "7.3.7-1-virt", "#1 SMP PREEMPT", "aarch64", "(none)"]
  fields.forEach((field, index) => buffer.set(new TextEncoder().encode(field), index * 65))
  expect(Object.values(decodeUtsname(buffer))).toEqual(fields)
})

test("poweroff asks init through the Power service", async () => {
  const outside = await run(Effect.flip(commands.run("poweroff", {})))
  expect(outside.message).toBe("poweroff is only available in PID 1")

  let requested = false
  const power = Layer.succeed(Power, Power.of({ poweroff: Effect.sync(() => { requested = true }).pipe(Effect.andThen(Effect.interrupt)) }))
  const exit = await Effect.runPromise(Effect.exit(commands.run("poweroff", {}).pipe(Effect.provide(power))))
  expect(requested).toBe(true)
  expect(Exit.isFailure(exit)).toBe(true)
})

test("streaming commands keep the element, error and service types", async () => {
  const processes: Stream.Stream<ProcessEntry, FileSystemError | ProcfsFormatError, Procfs> = commands.stream("ps", {})
  // @ts-expect-error free returns one record and has no stream
  commands.stream("free", {})
  const first = await run(Stream.runCollect(Stream.take(processes, 1)))
  expect(first.map(entry => entry.pid)).toEqual([1])
})

test("json renders through the output schema", async () => {
  const json = JSON.parse(await run(execute(commands, "ps | json")))
  expect(json[0]).toEqual({ pid: 1, ppid: 0, state: "S", threads: 9, residentBytes: 52428800, name: "init", command: "/init" })
  expect(JSON.parse(await run(execute(commands, "uptime|json")))).toEqual({ uptimeSeconds: 123.45, load1: 0.1, load5: 0.2, load15: 0.3 })
})

test("only the json stage is available before v0.4", async () => {
  const error = await run(Effect.flip(execute(commands, "ps | filter pid > 1")))
  expect(error.message).toBe(`Unsupported pipeline stage: filter pid > 1. Only "| json" is available.`)
  const empty = await run(Effect.flip(execute(commands, "| json")))
  expect(empty.message).toBe("A pipeline must start with a command")
})
