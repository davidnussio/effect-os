import { Effect, Schema, Stream } from "effect"
import * as fs from "node:fs/promises"
import * as Command from "../command"
import { attempt, FileSystemError, InputError } from "../errors"
import { resolvePath } from "../session"
import { Bytes } from "../units"

const read = ["read-files"] as const
const pathInput = Schema.Struct({ path: Schema.NonEmptyString })
const pathArgs = { positional: ["path"] }
const options = Schema.Struct({ args: Schema.NonEmptyArray(Schema.NonEmptyString) })
const rest = { rest: "args" }
const fileError = Schema.Union([InputError, FileSystemError])

const echo = Command.make({
  name: "echo", description: "Print words separated by spaces",
  input: Schema.Struct({ args: Schema.Array(Schema.String) }), arguments: rest,
  output: Schema.String, error: Schema.Never,
  execute: ({ args }) => Effect.succeed(args.join(" ") + "\n")
})

// The stream owns the descriptor. Early termination, such as "take 1", closes
// it too. Follow an open file by byte offset and rewind after truncation.
const openFile = (path: string) => Effect.gen(function* () {
  const file = yield* resolvePath(path)
  const handle = yield* Effect.acquireRelease(
    attempt(file, () => fs.open(file, "r")),
    fd => attempt(file, () => fd.close()).pipe(Effect.ignore)
  )
  let offset = 0
  const read = (follow: boolean) => Stream.unfold(undefined, () => Effect.gen(function* () {
    const bytes = new Uint8Array(16384)
    while (true) {
      const { bytesRead } = yield* attempt(file, () => handle.read(bytes, 0, bytes.length, offset))
      if (bytesRead > 0) {
        offset += bytesRead
        return [bytes.subarray(0, bytesRead), undefined] as const
      }
      if (!follow) return undefined
      yield* Effect.sleep(250)
      if ((yield* attempt(file, () => handle.stat())).size < offset) offset = 0
    }
  }))
  return {
    read,
    seekEnd: Effect.map(attempt(file, () => handle.stat()), stats => { offset = stats.size })
  }
})

const fileBytes = (path: string) => Stream.unwrap(Effect.map(openFile(path), file => file.read(false)))

const fileLines = (path: string, tail?: { count: number, follow: boolean }) => Stream.unwrap(Effect.gen(function* () {
  const file = yield* openFile(path)
  const read = (follow: boolean) => file.read(follow).pipe(Stream.decodeText(), Stream.splitLines)
  if (!tail) return read(false)
  // takeRight(0) skips its source, so seek explicitly when following from EOF.
  if (tail.count === 0 && tail.follow) yield* file.seekEnd
  const end = Stream.takeRight(read(false), tail.count)
  return tail.follow ? Stream.concat(end, read(true)) : end
}))

const sliceLines = <const N extends "head" | "tail">(name: N) => Command.stream({
  name, description: name === "head" ? "First lines (-n N, default 10)" : "Last lines (-n N, default 10), -f follows appends",
  input: options, arguments: rest, element: Schema.Struct({ line: Schema.String }), error: fileError, capabilities: read,
  stream: ({ args }) => {
    let count = 10
    let follow = false
    const argv = [...args]
    while (argv.length > 1) {
      const flag = argv.shift()!
      if (flag === "-f" && name === "tail") follow = true
      else if (flag === "-n" && /^\d+$/.test(argv[0] ?? "")) count = Number(argv.shift())
      else if (/^-\d+$/.test(flag)) count = Number(flag.slice(1))
      else return Stream.fail(new InputError({ command: name, message: `invalid option ${flag}` }))
    }
    const path = argv[0]
    if (!path || path.startsWith("-") || count > 100_000) {
      return Stream.fail(new InputError({ command: name, message: `usage: ${name} [-n 0..100000]${name === "tail" ? " [-f]" : ""} <file>` }))
    }
    const lines = name === "head" ? Stream.take(fileLines(path), count) : fileLines(path, { count, follow })
    return Stream.map(lines, line => ({ line }))
  }
})

const grep = Command.stream({
  name: "grep", description: "Find lines containing text (grep [-i] <text> <file>)",
  input: options, arguments: rest, error: fileError, capabilities: read,
  element: Schema.Struct({ lineNumber: Schema.Int, line: Schema.String }),
  stream: ({ args }) => {
    const insensitive = args[0] === "-i"
    const [text, path, extra] = insensitive ? args.slice(1) : args
    if (!text || !path || extra) return Stream.fail(new InputError({ command: "grep", message: "usage: grep [-i] <text> <file>" }))
    const fold = (value: string) => insensitive ? value.toLowerCase() : value
    const pattern = fold(text)
    return fileLines(path).pipe(
      Stream.map((line, index) => ({ lineNumber: index + 1, line })),
      Stream.filter(row => fold(row.line).includes(pattern))
    )
  }
})

const wc = Command.make({
  name: "wc", description: "Count newlines, words, Unicode characters and bytes",
  input: pathInput, arguments: pathArgs, capabilities: read, error: FileSystemError,
  output: Schema.Struct({ lines: Schema.Int, words: Schema.Int, characters: Schema.Int, bytes: Bytes }),
  execute: Effect.fnUntraced(function* ({ path }) {
    let characters = 0, lines = 0, words = 0, bytes = 0, inWord = false
    yield* fileBytes(path).pipe(
      Stream.map(chunk => { bytes += chunk.length; return chunk }),
      Stream.decodeText(),
      Stream.runForEach(chunk => Effect.sync(() => {
        for (const char of chunk) {
          characters++
          if (char === "\n") lines++
          const space = /\s/u.test(char)
          if (!space && !inWord) words++
          inWord = !space
        }
      }))
    )
    return { lines, words, characters, bytes }
  })
})

// Shortest line edit script via a longest common subsequence. Trim matching
// ends and cap the table at 4 MiB, replacing the changed region above that.
const changes = (a: string[], b: string[]) => {
  let start = 0, left = a.length, right = b.length
  while (start < left && a[start] === b[start]) start++
  while (start < left && start < right && a[left - 1] === b[right - 1]) { left--; right-- }
  const width = right - start + 1
  const cells = width * (left - start + 1)
  const lengths = cells <= 1024 * 1024 ? new Uint32Array(cells) : undefined
  const at = (i: number, j: number) => (i - start) * width + j - start
  if (lengths) {
    for (let i = left - 1; i >= start; i--) {
      for (let j = right - 1; j >= start; j--) {
        lengths[at(i, j)] = a[i] === b[j] ? 1 + lengths[at(i + 1, j + 1)]!
          : Math.max(lengths[at(i + 1, j)]!, lengths[at(i, j + 1)]!)
      }
    }
  }
  const output: string[] = []
  for (let i = start, j = start; i < left || j < right;) {
    if (i < left && j < right && a[i] === b[j]) { i++; j++ }
    else if (i < left && (j === right || !lengths || lengths[at(i + 1, j)]! >= lengths[at(i, j + 1)]!)) {
      output.push(`- ${i + 1}: ${a[i++]}`)
    } else output.push(`+ ${j + 1}: ${b[j++]}`)
  }
  return output.join("\n")
}

const diff = Command.make({
  name: "diff", description: "Show removed (-) and added (+) lines with their line numbers",
  input: Schema.Struct({ left: Schema.NonEmptyString, right: Schema.NonEmptyString }),
  arguments: { positional: ["left", "right"] }, output: Schema.String, error: FileSystemError, capabilities: read,
  execute: Effect.fnUntraced(function* ({ left, right }) {
    const before = yield* Stream.runCollect(fileLines(left))
    const after = yield* Stream.runCollect(fileLines(right))
    return changes(before, after)
  })
})

const base64 = Command.make({
  name: "base64", description: "Encode a file, or decode a Base64 file to UTF-8 with -d",
  input: options, arguments: rest, output: Schema.String, capabilities: read, error: fileError,
  execute: Effect.fnUntraced(function* ({ args }) {
    const decode = args[0] === "-d"
    const [path, extra] = decode ? args.slice(1) : args
    if (!path || extra) return yield* new InputError({ command: "base64", message: "usage: base64 [-d] <file>" })
    const file = yield* resolvePath(path)
    const bytes = yield* attempt(file, () => fs.readFile(file))
    const transform = decode
      ? Schema.decodeEffect(Schema.StringFromBase64)(new TextDecoder().decode(bytes).replace(/\s/g, ""))
      : Schema.encodeEffect(Schema.Uint8ArrayFromBase64)(bytes)
    return yield* transform.pipe(Effect.mapError(error => new InputError({ command: "base64", message: error.message })))
  })
})

const sha256sum = Command.make({
  name: "sha256sum", description: "Compute a file's SHA-256 checksum",
  input: pathInput, arguments: pathArgs, capabilities: read, error: FileSystemError,
  output: Schema.Struct({ sha256: Schema.String, path: Schema.String }),
  execute: Effect.fnUntraced(function* ({ path }) {
    const file = yield* resolvePath(path)
    const hash = yield* Effect.try({ try: () => new Bun.CryptoHasher("sha256"), catch: FileSystemError.fromUnknown(file) })
    yield* Stream.runForEach(fileBytes(file), bytes => Effect.sync(() => hash.update(bytes)))
    return { sha256: hash.digest("hex"), path: file }
  })
})

export const textCommands = [echo, grep, sliceLines("head"), sliceLines("tail"), wc, diff, base64, sha256sum] as const
