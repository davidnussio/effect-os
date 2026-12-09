import { Cause, Duration, Effect, Exit, Fiber, Layer, Option, Predicate, Schema, Stream } from "effect"
import { createReadStream, openSync } from "node:fs"
import { readlink } from "node:fs/promises"
import { createInterface } from "node:readline"
import { isatty, ReadStream } from "node:tty"
import { type AnyCommand, isStreaming, type Registry, usage } from "./command"

export { InputError }
import { commands } from "./commands"
import { InputError } from "./errors"
import { Jobs } from "./jobs"
import { Procfs } from "./procfs"
import { apply, elementOf, plan, type Row } from "./pipeline"
import { liveRows, renderJson, renderRows, renderText } from "./render"
import { currentDirectory, sessionLayer } from "./session"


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
  for (const char of line) {
    if (background && !/\s/.test(char)) {
      return yield* new InputError({ command: "", message: "& must end the line" })
    }
    if (quote) {
      if (char === quote) quote = undefined
      else word += char
    } else if (char === "'" || char === "\"") {
      quote = char
      word ??= ""
    } else if (char === "|") {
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
  return { segments, background }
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
  const [[name, ...args] = [], ...stages] = yield* words(line)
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
    return yield* new InputError({ command: name, message: "returns no records, so the only stage it supports is json" })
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
  // On a terminal, readline edits lines in raw mode and reports Ctrl+C as
  // an event. Raw mode also keeps the kernel from turning Ctrl+C into a
  // signal, so the key reaches the shell instead of a process group.
  const terminal = isTerminal(input)
  const reader = yield* Effect.acquireRelease(
    Effect.sync(() => createInterface({ input, output: process.stdout, terminal })),
    reader => Effect.sync(() => reader.close())
  )
  const jobs = yield* Jobs

  // Ctrl+C interrupts the foreground command's fiber, never init.
  let foreground: Fiber.Fiber<string, unknown> | undefined
  reader.on("SIGINT", () => {
    if (foreground) Effect.runFork(Fiber.interrupt(foreground))
    else {
      process.stdout.write("^C\n")
      reader.prompt()
    }
  })

  const lines = reader[Symbol.asyncIterator]()

  yield* print("\nWelcome to EffectOS v0.6-dev\n")
  yield* print(`Bun ${Bun.version}\n`)
  yield* print(`PID: ${process.pid}\n`)
  if (process.pid === 1) {
    yield* Effect.tryPromise(() => readlink("/proc/1/exe")).pipe(
      Effect.flatMap(path => print(`/proc/1/exe -> ${path}\n`)),
      Effect.catch(error => print(`Could not read /proc/1/exe: ${describe(error)}\n`))
    )
  }
  yield* print("\n")

  while (true) {
    for (const job of yield* jobs.finished) yield* print(`[${job.job}] ${job.status}  ${job.command}\n`)
    const prompt = `effect:${yield* currentDirectory} # `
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

    const line = next.value.trim()
    if (line === "exit") {
      if (process.pid !== 1) break

      yield* print("Cannot terminate PID 1\n")
      continue
    }

    const parsed = yield* Effect.result(parseLine(line))
    if (parsed._tag === "Failure") {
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
      yield* print(`[${job.job}] ${job.fiber}\n`)
      continue
    }

    const fiber = yield* Effect.forkChild(execute(commands, line, { write: text => process.stdout.write(text) }))
    foreground = fiber
    const exit = yield* Fiber.await(fiber)
    foreground = undefined
    yield* print(Exit.isSuccess(exit)
      ? exit.value
      : Cause.hasInterruptsOnly(exit.cause) ? "^C\n" : errorText(Cause.squash(exit.cause)))
  }
}))

/** Runs one shell session until the input ends. Each session has its own cwd and jobs. */
export const shell = (open: () => NodeJS.ReadableStream) =>
  session(open).pipe(Effect.provide(Layer.merge(sessionLayer(process.cwd()), Procfs.layer())))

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
