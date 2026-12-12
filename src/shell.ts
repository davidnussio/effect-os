import { Cause, Duration, Effect, Exit, Fiber, Layer, Option, Predicate, Schema, Stream } from "effect"
import { createReadStream, openSync } from "node:fs"
import { readlink } from "node:fs/promises"
import { PassThrough } from "node:stream"
import { createInterface } from "node:readline"
import { isatty, ReadStream } from "node:tty"
import { type AnyCommand, isStreaming, type Registry, usage } from "./command"

export { InputError }
import { commands } from "./commands"
import { inferElement, isRows, parseJson } from "./commands/data"
import { InputError } from "./errors"
import { Jobs } from "./jobs"
import { Procfs } from "./procfs"
import { apply, elementOf, plan, type Row } from "./pipeline"
import { liveRows, renderJson, renderRows, renderText } from "./render"
import { home } from "./playground"
import { complete } from "./completion"
import { checkMission } from "./commands/tour"
import { fastfetch } from "./commands/utilities"
import { consoleTerminal, Terminal } from "./terminal"
import { currentDirectory, Session, sessionLayer } from "./session"


// Schema issues name the input field. Show them with the command's synopsis.
const invalidInput = (command: AnyCommand) => (error: Schema.SchemaError) =>
  new InputError({ command: command.name, message: `${error.message.replace(/\n\s*/g, " ")}\nUsage: ${usage(command)}` })

const print = (message: string) =>
  Effect.sync(() => process.stdout.write(message))

// Effect.try and Effect.tryPromise wrap the thrown value in an UnknownError.
const describe = (error: unknown): string => {
  if (!(error instanceof Error)) return String(error)
  return error.cause instanceof Error ? describe(error.cause) : error.message
}

/**
 * Splits a line into pipeline segments of words. Single and double quotes
 * group words, an unquoted `|` separates segments, and an unquoted `&` at
 * the end asks for a background job.
 */
export const parseLine = (line: string) => Effect.gen(function* () {
  const segments: Array<Array<string>> = [[]]
  let word: string | undefined
  let quote: string | undefined
  let background = false
  const finishWord = () => {
    if (word !== undefined) segments.at(-1)!.push(word)
    word = undefined
  }
  let redirect: { append: boolean; path: string } | undefined
  for (let i = 0; i < line.length; i++) {
    const char = line[i]!
    const segment = segments.at(-1)!
    if (background && !/\s/.test(char)) {
      return yield* new InputError({ command: "", message: "& must end the line" })
    }
    if (quote) {
      if (char === quote) quote = undefined
      else word += char
    } else if (char === "'" || char === "\"") {
      quote = char
      word ??= ""
    } else if (char === ">" && !(segment[0] === "filter" && segment.length === 2 && word === undefined)) {
      if (redirect) return yield* new InputError({ command: "", message: "only one output path is allowed" })
      finishWord()
      const append = line[i + 1] === ">"
      if (append) i++
      redirect = { append, path: "" }
      segments.push([])
    } else if (char === "|") {
      if (redirect) return yield* new InputError({ command: "", message: "redirection must end the pipeline" })
      finishWord()
      segments.push([])
    } else if (char === "&") {
      finishWord()
      background = true
    } else if (/\s/.test(char)) {
      finishWord()
    } else {
      word = (word ?? "") + char
    }
  }
  if (quote) return yield* new InputError({ command: "", message: `Unterminated ${quote} quote` })
  finishWord()
  if (redirect) {
    const target = segments.pop()!
    if (target.length !== 1 || !target[0]) return yield* new InputError({ command: "", message: "expected one output path" })
    redirect.path = target[0]
  }
  return { segments, background, ...(redirect ? { redirect } : {}) }
})

/** The pipeline segments of a line that runs in the foreground. */
export const words = (line: string) => Effect.gen(function* () {
  const { segments, background } = yield* parseLine(line)
  if (background) return yield* new InputError({ command: "", message: "& starts a background job only at the shell prompt" })
  return segments
})

/** Maps shell words to the command's input fields, before schema decoding. */
export const toInput = (command: AnyCommand, words: ReadonlyArray<string>) => Effect.gen(function* () {
  const { positional = [], rest } = command.arguments
  if (!rest && words.length > positional.length) {
    return yield* new InputError({ command: command.name, message: `too many arguments\nUsage: ${usage(command)}` })
  }
  const fields: Record<string, unknown> = {}
  positional.forEach((name, index) => {
    if (index < words.length) fields[name] = words[index]
  })
  if (rest) fields[rest] = words.slice(positional.length)
  return fields
})

export interface ExecuteOptions {
  /**
   * Where a command that runs longer than `liveAfter` writes its rows as
   * they arrive. Without it, as for background jobs, rows are collected and
   * rendered when the command ends.
   */
  readonly write?: (text: string) => void
}

/** How long a command runs before the shell prints its rows as they arrive. */
export const liveAfter = Duration.millis(250)

/**
 * Collects rows and renders them when the stream ends. With a writer, a
 * stream still running after liveAfter goes live: the rows so far and every
 * later row are written as they come, so an endless command such as
 * `exec helper count` shows its output and keeps it after Ctrl+C. The result
 * is then empty, since everything was written.
 */
const renderStream = <E, R, E2>(
  rows: Stream.Stream<Row, E, R>,
  render: (rows: ReadonlyArray<Row>) => Effect.Effect<string, E2>,
  live: (seen: ReadonlyArray<Row>) => ((row: Row) => string) | undefined,
  write: ((text: string) => void) | undefined
) => Effect.gen(function* () {
  const buffered: Array<Row> = []
  let renderRow: ((row: Row) => string) | undefined
  // The writer and the stream's own handler run synchronously, so a row is
  // either still buffered when the writer flushes, or written live.
  const timer = write === undefined ? undefined : yield* Effect.forkChild(Effect.sleep(liveAfter).pipe(
    Effect.andThen(Effect.sync(() => {
      renderRow = live(buffered)
      if (renderRow) write(buffered.map(renderRow).join(""))
    }))
  ))
  yield* Stream.runForEach(rows, row => Effect.sync(() => {
    if (renderRow) write!(renderRow(row))
    else buffered.push(row)
  }))
  // Stop the timer before rendering, so the rows are not written twice.
  if (timer) yield* Fiber.interrupt(timer)
  return renderRow ? "" : yield* render(buffered)
})

/**
 * Parses one line, runs the command or pipeline through the registry and
 * renders its result. The line is the root span of its trace: the command
 * and each stage are spans under it.
 */
export const execute = <C extends AnyCommand>(registry: Registry<C>, line: string, options: ExecuteOptions = {}) =>
  line.trim() === "" ? Effect.succeed("") : executeLine(registry, line, options).pipe(Effect.withSpan(line.trim()))

const executeLine = <C extends AnyCommand>(registry: Registry<C>, line: string, { write }: ExecuteOptions) => Effect.gen(function* () {
  const { segments, background, redirect } = yield* parseLine(line)
  if (background) return yield* new InputError({ command: "", message: "& starts a background job only at the shell prompt" })
  const last = segments.at(-1)!
  const saving = segments.length > 1 && last[0] === "save"
  if (saving && (redirect || last.length !== 2 || !last[1])) {
    return yield* new InputError({ command: "save", message: "usage: ... | save <path>" })
  }
  if (saving) segments.pop()
  const output = redirect ?? (saving ? { path: last[1]!, append: false } : undefined)
  const format = output?.path.split(".").pop()?.toLowerCase()
  const explicit = segments.length > 1 && ["csv", "json", "table", "text"].includes(segments.at(-1)![0]!)
  if (saving && !explicit && (format === "csv" || format === "json")) segments.push([format])
  if (output && (!segments[0]?.[0] || Option.isNone(registry.lookup(segments[0][0])))) {
    return yield* new InputError({ command: "save", message: "expected a known source command" })
  }
  if (!output) return yield* renderLine(registry, segments, write)
  if (Option.isNone(registry.lookup("save"))) {
    return yield* new InputError({ command: "save", message: "file output is unavailable" })
  }
  const text = yield* renderLine(registry, segments, undefined)
  yield* Option.getOrThrow(registry.invoke("save", { ...output, text }))
  return ""
})

const renderLine = <C extends AnyCommand>(registry: Registry<C>, segments: string[][], write: ExecuteOptions["write"]) => Effect.gen(function* () {
  const [[name, ...args] = [], ...stages] = segments
  if (!name) {
    if (stages.length > 0) return yield* new InputError({ command: "", message: "A pipeline must start with a command" })
    return ""
  }
  const command = registry.lookup(name)
  if (Option.isNone(command)) return `Unknown command: ${name}\n`
  const input = yield* toInput(command.value, args)
  // lookup found the command, so the registry's invoke functions return Some.
  const run = Option.getOrThrow(registry.invoke(name, input)).pipe(
    Effect.catchIf(Schema.isSchemaError, invalidInput(command.value))
  )
  // Only these sources discover their fields at runtime. Decode once before
  // planning and never repeat a request or a file read for the renderer.
  const decode = stages[0]?.[0] === "from-json"
  if (name === "open" || decode) {
    if (decode && (stages[0]!.length !== 1 || command.value.output !== Schema.String)) {
      return yield* new InputError({ command: "from-json", message: "expected a text source and no arguments" })
    }
    const value = yield* run
    const rows = typeof value === "string" && decode ? yield* parseJson(value) : value
    if (!isRows(rows)) return yield* new InputError({ command: name, message: "expected rows" })
    const planned = yield* plan(inferElement(rows), decode ? stages.slice(1) : stages)
    const root = Option.getOrUndefined(yield* Effect.option(Effect.currentSpan))
    const result = yield* Stream.runCollect(apply(planned, Stream.fromIterable(rows), root))
    return yield* renderRows(planned.format, planned.element, result).pipe(Effect.withSpan(planned.format))
  }
  const element = elementOf(command.value.output.ast)
  const source = () => Option.getOrThrow(registry.invokeStream(name, input)).pipe(
    Stream.filter(Predicate.isObject),
    Stream.mapError(error => Schema.isSchemaError(error) ? invalidInput(command.value)(error) : error)
  )
  if (stages.length === 0) {
    // A streaming command's records can print while it runs, as a table
    // like renderText's, which does not right-align numbers.
    if (write === undefined || !isStreaming(command.value) || Option.isNone(element)) return renderText(yield* run)
    const records = element.value
    return yield* renderStream(
      source(),
      rows => Effect.succeed(renderText(rows)),
      seen => liveRows("table", records, seen, { alignNumbers: false }),
      write
    )
  }

  // Plan every stage before the command runs.
  const isJsonOnly = stages.length === 1 && stages[0]!.length === 1 && stages[0]![0] === "json"
  if (Option.isNone(element)) {
    if (isJsonOnly) return yield* renderJson(command.value.output, yield* run)
    // Text is the one output a stage can turn into records, so say how.
    const message = command.value.output === Schema.String
      ? `returns text, not records. Decode it first: ${name} … | from-json | ${stages.map(stage => stage.join(" ")).join(" | ")}`
      : "returns no records, so the only stage it supports is json"
    return yield* new InputError({ command: name, message })
  }
  const planned = yield* plan(element.value, stages)
  // A lone json stage keeps the command's own output shape, such as a single record.
  if (planned.renderOnly && planned.format === "json") return yield* renderJson(command.value.output, yield* run)
  const root = Option.getOrUndefined(yield* Effect.option(Effect.currentSpan))
  return yield* renderStream(
    apply(planned, source(), root),
    rows => renderRows(planned.format, planned.element, rows).pipe(Effect.withSpan(planned.format)),
    seen => liveRows(planned.format, planned.element, seen, { alignNumbers: true }),
    write
  )
})

const errorText = (error: unknown) =>
  error instanceof InputError && error.command ? `${error.command}: ${error.message}\n` : `${describe(error)}\n`

const isTerminal = (input: NodeJS.ReadableStream) => "isTTY" in input && input.isTTY === true

const session = (open: () => NodeJS.ReadableStream) => Effect.scoped(Effect.gen(function* () {
  // A terminal stays open across sessions: in raw mode Ctrl+D is a key, not
  // the end of the stream, and a reopened terminal would lose input to the
  // old stream's pending read. Other input ends with the session.
  const input = yield* Effect.acquireRelease(
    Effect.try(open),
    input => Effect.sync(() => {
      if (!isTerminal(input) && "destroy" in input && typeof input.destroy === "function") input.destroy()
    })
  )
  const terminal = isTerminal(input)
  const state = yield* Session
  const jobs = yield* Jobs
  let cwd = yield* currentDirectory
  let foreground: Fiber.Fiber<string, unknown> | undefined
  const interrupt = () => {
    if (foreground) Effect.runFork(Fiber.interrupt(foreground))
    else {
      process.stdout.write("^C\n")
      reader.prompt()
    }
  }
  const screen = consoleTerminal(line => execute(commands, line).pipe(
    Effect.mapError(error => new InputError({ command: "watch", message: describe(error) }))
  ), interrupt)
  // Readline must not interpret application keystrokes or echo them. A
  // private stream receives input only while no application owns the TTY.
  const proxy = new PassThrough()
  if (terminal && input instanceof ReadStream) {
    const route = (data: Buffer) => screen.route(data, () => {
      // Readline treats a Tab in a multi-byte chunk as pasted whitespace.
      // Serial terminals can coalesce keystrokes, especially under emulation.
      let start = 0
      for (let i = data.indexOf(9); i >= 0; i = data.indexOf(9, start)) {
        if (i > start) proxy.write(data.subarray(start, i))
        proxy.write(data.subarray(i, i+1))
        start = i + 1
      }
      if (start < data.length) proxy.write(data.subarray(start))
    })
    yield* Effect.acquireRelease(Effect.sync(() => {
      input.setRawMode(true)
      input.on("data", route)
    }), () => Effect.sync(() => {
      input.off("data", route)
      input.pause()
      input.setRawMode(false)
      proxy.destroy()
    }))
    input.resume()
  }
  const reader = yield* Effect.acquireRelease(
    Effect.sync(() => createInterface({
      input: terminal && input instanceof ReadStream ? proxy : input, output: process.stdout, terminal,
      completer: (line: string) => complete(line, cwd, state.home)
    })),
    reader => Effect.sync(() => reader.close())
  )
  reader.on("SIGINT", interrupt)

  const lines = reader[Symbol.asyncIterator]()

  yield* print("\nWelcome to EffectOS v0.6.1-dev\n")
  yield* print(`Bun ${Bun.version}\n`)
  yield* print(`PID: ${process.pid}\n`)
  if (process.pid === 1) {
    yield* Effect.tryPromise(() => readlink("/proc/1/exe")).pipe(
      Effect.flatMap(path => print(`/proc/1/exe -> ${path}\n`)),
      Effect.catch(error => print(`Could not read /proc/1/exe: ${describe(error)}\n`))
    )
  }
  if (terminal) {
    yield* print("\n" + (yield* fastfetch.execute({})) + "\n\n")
    yield* print("Try tour, tree or help. Tab completes paths and fields. Changes live in RAM.\n")
  }
  yield* print("\n")
  let failed = false

  while (true) {
    for (const job of yield* jobs.finished) yield* print(`[${job.job}] ${job.status}  ${job.command}\n`)
    cwd = yield* currentDirectory
    const dir = cwd === state.home || cwd.startsWith(state.home + "/") ? "~" + cwd.slice(state.home.length) : cwd
    const marker = failed ? "\x1b[91m! " : "\x1b[96m"
    const prompt = `${terminal ? marker : ""}effect:${dir} # ${terminal ? "\x1b[0m" : ""}`
    if (terminal) {
      yield* Effect.sync(() => {
        reader.setPrompt(prompt)
        reader.prompt()
      })
    } else {
      yield* print(prompt)
    }

    const next = yield* Effect.tryPromise(() => lines.next())

    if (next.done) {
      yield* print("\n")
      break
    }

    const typed = next.value.trim()
    const line = state.tour.active === 0 && /^[1-8]$/.test(typed) ? "tour " + typed : typed
    if (line) {
      state.history.push(line)
      if (state.history.length > 200) state.history.shift()
    }
    failed = false
    if (line === "exit") {
      if (process.pid !== 1) break

      yield* print("Cannot terminate PID 1\n")
      continue
    }

    const parsed = yield* Effect.result(parseLine(line))
    if (parsed._tag === "Failure") {
      failed = true
      yield* print(errorText(parsed.failure))
      continue
    }
    if (parsed.success.background) {
      const command = line.slice(0, line.lastIndexOf("&")).trim()
      if (command === "") {
        yield* print("& needs a command before it\n")
        continue
      }
      const job = yield* jobs.start(command, execute(commands, command))
      if (state.tour.active === 6 && parsed.success.segments[0]?.[0] === "sleep") {
        state.tour.job = job.job
        state.tour.inspected = false
      }
      yield* print(`[${job.job}] ${job.fiber}\n`)
      continue
    }

    let live = ""
    const program = execute(commands, line, { write: text => {
      if (state.tour.active && live.length < 16384) live += text
      process.stdout.write(text)
    } })
    const fiber = yield* Effect.forkChild(terminal ? program.pipe(Effect.provideService(Terminal, screen.service)) : program)
    foreground = fiber
    const exit = yield* Fiber.await(fiber)
    foreground = undefined
    failed = Exit.isFailure(exit) || exit.value.startsWith("Unknown command:")
    yield* print(Exit.isSuccess(exit)
      ? exit.value + checkMission(state.tour, parsed.success.segments, live + exit.value)
      : Cause.hasInterruptsOnly(exit.cause) ? "^C\n" : errorText(Cause.squash(exit.cause)))
  }
}))

/** Runs one shell session until the input ends. Each session has its own cwd and jobs. */
export const shell = (open: () => NodeJS.ReadableStream) =>
  session(open).pipe(Effect.provide(Layer.merge(sessionLayer(process.pid === 1 ? home : process.cwd(), process.pid === 1 ? home : process.env.HOME ?? process.cwd()), Procfs.layer())))

/** Runs one line outside any session, for the scheduler: its own cwd (/), process manager and jobs. */
export const runCommand = (line: string) =>
  execute(commands, line).pipe(Effect.provide(Layer.merge(sessionLayer("/"), Procfs.layer())))

let consoleInput: ReadStream | undefined

/** Sessions on the console share one terminal stream; other input is reopened per session. */
export const consoleShell = shell(() => {
  if (consoleInput && !consoleInput.destroyed) return consoleInput
  const fd = openSync("/dev/console", "r")
  if (!isatty(fd)) return createReadStream("", { fd })
  consoleInput = new ReadStream(fd)
  return consoleInput
})

export const stdinShell = shell(() => process.stdin)
