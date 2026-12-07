import { Array as Arr, Context, Effect, Layer, Option, Schema } from "effect"
import { readdir, readFile } from "node:fs/promises"
import { join } from "node:path"
import { attempt, FileSystemError } from "./errors"

/** Reads procfs. Tests point the layer at a directory of fixtures. */
export class Procfs extends Context.Service<Procfs, {
  readonly read: (path: string) => Effect.Effect<string, FileSystemError>
  readonly pids: Effect.Effect<ReadonlyArray<number>, FileSystemError>
}>()("effect-os/Procfs") {
  static readonly layer = (root = "/proc") => Layer.succeed(Procfs, Procfs.of({
    read: path => {
      const file = join(root, path)
      return attempt(file, () => readFile(file, "latin1"))
    },
    pids: Effect.map(
      attempt(root, () => readdir(root)),
      entries => entries.filter(entry => /^\d+$/.test(entry)).map(Number).sort((a, b) => a - b)
    )
  }))
}

export class ProcfsFormatError extends Schema.TaggedError<ProcfsFormatError>()("ProcfsFormatError", {
  path: Schema.String,
  message: Schema.String
}) {}

const malformed = (path: string, message: string) => new ProcfsFormatError({ path, message })

const number = (path: string, field: string, text: string | undefined) => {
  const value = Number(text)
  return text === undefined || text === "" || !Number.isFinite(value)
    ? Effect.fail(malformed(path, `${field} is not a number: ${text}`))
    : Effect.succeed(value)
}

/** The fields of /proc/<pid>/stat that ps uses. The command name may contain spaces and parentheses. */
export const parseStat = Effect.fnUntraced(function* (path: string, text: string) {
  const open = text.indexOf("(")
  const close = text.lastIndexOf(")")
  if (open < 0 || close < open) return yield* malformed(path, "missing command name")
  const fields = text.slice(close + 2).trim().split(" ")
  return {
    pid: yield* number(path, "pid", text.slice(0, open).trim()),
    name: text.slice(open + 1, close),
    state: fields[0] ?? "?",
    ppid: yield* number(path, "ppid", fields[1]),
    threads: yield* number(path, "num_threads", fields[17])
  }
})

/** Parses `Key: value [kB]` lines into numbers, in bytes when the line says kB. */
export const parseKeyValues = (text: string) => {
  const values = new Map<string, number>()
  for (const line of text.split("\n")) {
    const match = /^([\w()]+):\s+(\d+)(\s+kB)?\s*$/.exec(line)
    if (match) values.set(match[1]!, Number(match[2]) * (match[3] ? 1024 : 1))
  }
  return values
}

export const field = (path: string, values: ReadonlyMap<string, number>, key: string) =>
  Option.match(Option.fromNullishOr(values.get(key)), {
    onNone: () => Effect.fail(malformed(path, `missing ${key}`)),
    onSome: Effect.succeed
  })

/** NUL-separated arguments. Kernel threads have none. */
export const parseCmdline = (text: string) => Arr.filter(text.split("\0"), argument => argument !== "")

export const parseUptime = Effect.fnUntraced(function* (path: string, text: string) {
  const [uptime] = text.trim().split(/\s+/)
  return yield* number(path, "uptime", uptime)
})

export const parseLoadavg = Effect.fnUntraced(function* (path: string, text: string) {
  const [one, five, fifteen] = text.trim().split(/\s+/)
  return {
    load1: yield* number(path, "load1", one),
    load5: yield* number(path, "load5", five),
    load15: yield* number(path, "load15", fifteen)
  }
})

// /proc/mounts escapes space, tab, newline and backslash as octal.
const unescape = (text: string) => text.replace(/\\([0-7]{3})/g, (_, octal: string) => String.fromCharCode(parseInt(octal, 8)))

export const parseMounts = (text: string) =>
  text.split("\n").filter(line => line.trim() !== "").map(line => {
    const [source = "", target = "", type = "", options = ""] = line.split(" ")
    return { source: unescape(source), target: unescape(target), type, options: options.split(",") }
  })
