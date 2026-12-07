import { Effect, Schema, Stream } from "effect"
import * as Command from "../command"
import { FileSystemError, readEach } from "../errors"
import { field, parseCmdline, parseKeyValues, parseLoadavg, parseStat, parseUptime, Procfs, ProcfsFormatError } from "../procfs"

const ProcfsFailure = Schema.Union([FileSystemError, ProcfsFormatError])

export const ProcessEntry = Schema.Struct({
  pid: Schema.Int,
  ppid: Schema.Int,
  state: Schema.String,
  threads: Schema.Int,
  residentBytes: Schema.Int,
  name: Schema.String,
  command: Schema.String
})
export type ProcessEntry = typeof ProcessEntry.Type

const processEntry = Effect.fnUntraced(function* (pid: number) {
  const procfs = yield* Procfs
  const stat = yield* Effect.flatMap(procfs.read(`${pid}/stat`), text => parseStat(`${pid}/stat`, text))
  const status = parseKeyValues(yield* procfs.read(`${pid}/status`))
  const argv = parseCmdline(yield* procfs.read(`${pid}/cmdline`))
  return {
    pid: stat.pid,
    ppid: stat.ppid,
    state: stat.state,
    threads: stat.threads,
    // Kernel threads have no VmRSS line and no user memory.
    residentBytes: status.get("VmRSS") ?? 0,
    name: stat.name,
    command: argv.length > 0 ? argv.join(" ") : `[${stat.name}]`
  } satisfies ProcessEntry
})

export const ps = Command.stream({
  name: "ps",
  description: "List processes",
  input: Command.NoInput,
  element: ProcessEntry,
  error: ProcfsFailure,
  capabilities: ["read-system"],
  stream: () => Stream.unwrap(Effect.gen(function* () {
    const procfs = yield* Procfs
    // A process can exit between the directory scan and reading its files.
    return readEach(yield* procfs.pids, processEntry)
  }))
})

export const MemoryUsage = Schema.Struct({
  totalBytes: Schema.Int,
  usedBytes: Schema.Int,
  freeBytes: Schema.Int,
  availableBytes: Schema.Int,
  buffersBytes: Schema.Int,
  cachedBytes: Schema.Int,
  swapTotalBytes: Schema.Int,
  swapFreeBytes: Schema.Int
})

export const free = Command.make({
  name: "free",
  description: "Show memory usage in bytes",
  input: Command.NoInput,
  output: MemoryUsage,
  error: ProcfsFailure,
  capabilities: ["read-system"],
  execute: Effect.fn("free")(function* () {
    const procfs = yield* Procfs
    const meminfo = parseKeyValues(yield* procfs.read("meminfo"))
    const get = (key: string) => field("meminfo", meminfo, key)
    const total = yield* get("MemTotal")
    const available = yield* get("MemAvailable")
    return {
      totalBytes: total,
      // As in procps: memory that cannot be reclaimed without swapping.
      usedBytes: total - available,
      freeBytes: yield* get("MemFree"),
      availableBytes: available,
      buffersBytes: yield* get("Buffers"),
      cachedBytes: yield* get("Cached"),
      swapTotalBytes: yield* get("SwapTotal"),
      swapFreeBytes: yield* get("SwapFree")
    }
  })
})

export const Uptime = Schema.Struct({
  uptimeSeconds: Schema.Number,
  load1: Schema.Number,
  load5: Schema.Number,
  load15: Schema.Number
})

export const uptime = Command.make({
  name: "uptime",
  description: "Show time since boot in seconds and load averages",
  input: Command.NoInput,
  output: Uptime,
  error: ProcfsFailure,
  capabilities: ["read-system"],
  execute: Effect.fn("uptime")(function* () {
    const procfs = yield* Procfs
    const uptimeSeconds = yield* Effect.flatMap(procfs.read("uptime"), text => parseUptime("uptime", text))
    const load = yield* Effect.flatMap(procfs.read("loadavg"), text => parseLoadavg("loadavg", text))
    return { uptimeSeconds, ...load }
  })
})
