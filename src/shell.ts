import { Effect, Layer, Option, Predicate, Schema, Stream } from "effect"
import { createReadStream } from "node:fs"
import { readlink } from "node:fs/promises"
import { createInterface } from "node:readline"
import { type AnyCommand, type Registry, usage } from "./command"

export { InputError }
import { commands } from "./commands"
import { InputError } from "./errors"
import { Procfs } from "./procfs"
import { apply, elementOf, plan } from "./pipeline"
import { renderJson, renderRows, renderText } from "./render"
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
 * group words, and an unquoted `|` separates segments.
 */
export const words = (line: string) => Effect.gen(function* () {
  const segments: Array<Array<string>> = [[]]
  let word: string | undefined
  let quote: string | undefined
  const finishWord = () => {
    if (word !== undefined) segments.at(-1)!.push(word)
    word = undefined
  }
  for (const char of line) {
    if (quote) {
      if (char === quote) quote = undefined
      else word += char
    } else if (char === "'" || char === "\"") {
      quote = char
      word ??= ""
    } else if (char === "|") {
      finishWord()
      segments.push([])
    } else if (/\s/.test(char)) {
      finishWord()
    } else {
      word = (word ?? "") + char
    }
  }
  if (quote) return yield* new InputError({ command: "", message: `Unterminated ${quote} quote` })
  finishWord()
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

/** Parses one line, runs the command or pipeline through the registry and renders its result. */
export const execute = <C extends AnyCommand>(registry: Registry<C>, line: string) => Effect.gen(function* () {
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
  if (stages.length === 0) return renderText(yield* run)

  // Plan every stage before the command runs.
  const isJsonOnly = stages.length === 1 && stages[0]!.length === 1 && stages[0]![0] === "json"
  const element = elementOf(command.value.output.ast)
  if (Option.isNone(element)) {
    if (isJsonOnly) return yield* renderJson(command.value.output, yield* run)
    return yield* new InputError({ command: name, message: "returns no records, so the only stage it supports is json" })
  }
  const planned = yield* plan(element.value, stages)
  // A lone json stage keeps the command's own output shape, such as a single record.
  if (planned.renderOnly && planned.format === "json") return yield* renderJson(command.value.output, yield* run)
  const source = Option.getOrThrow(registry.invokeStream(name, input)).pipe(Stream.filter(Predicate.isObject))
  const rows = yield* Stream.runCollect(apply(planned, source)).pipe(
    Effect.catchIf(Schema.isSchemaError, invalidInput(command.value))
  )
  return yield* renderRows(planned.format, planned.element, rows)
})

const session = (open: () => NodeJS.ReadableStream) => Effect.scoped(Effect.gen(function* () {
  const input = yield* Effect.acquireRelease(
    Effect.try(open),
    input => Effect.sync(() => {
      if ("destroy" in input && typeof input.destroy === "function") input.destroy()
    })
  )
  const terminal = yield* Effect.acquireRelease(
    Effect.sync(() => createInterface({ input, output: process.stdout, terminal: false })),
    terminal => Effect.sync(() => terminal.close())
  )

  const lines = terminal[Symbol.asyncIterator]()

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
    yield* print(`effect:${yield* currentDirectory} # `)

    const next = yield* Effect.tryPromise(() => lines.next())

    if (next.done) {
      yield* print("\n")
      break
    }

    if (next.value.trim() === "exit") {
      if (process.pid !== 1) break

      yield* print("Cannot terminate PID 1\n")
      continue
    }

    const output = yield* execute(commands, next.value).pipe(
      Effect.catch(error => Effect.succeed(
        error._tag === "InputError" && error.command ? `${error.command}: ${error.message}\n` : `${describe(error)}\n`
      ))
    )
    yield* print(output)
  }
}))

/** Runs one shell session until the input ends. Each session has its own cwd. */
export const shell = (open: () => NodeJS.ReadableStream) =>
  session(open).pipe(Effect.provide(Layer.merge(sessionLayer(process.cwd()), Procfs.layer())))

/** Each session reopens the console, so init can start a new one after EOF. */
export const consoleShell = shell(() => createReadStream("/dev/console"))

export const stdinShell = shell(() => process.stdin)
