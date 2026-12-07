import { Effect, Layer, Option, Schema } from "effect"
import { createReadStream } from "node:fs"
import { readlink } from "node:fs/promises"
import { createInterface } from "node:readline"
import { type AnyCommand, type Registry, usage } from "./command"
import { commands } from "./commands"
import { Procfs } from "./procfs"
import { renderText } from "./render"
import { currentDirectory, Session } from "./session"

export class InputError extends Schema.TaggedError<InputError>()("InputError", {
  command: Schema.String,
  message: Schema.String
}) {}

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

/** Splits a line into words. Single and double quotes group words. */
export const words = (line: string) => Effect.gen(function* () {
  const result: Array<string> = []
  let word: string | undefined
  let quote: string | undefined
  for (const char of line) {
    if (quote) {
      if (char === quote) quote = undefined
      else word += char
    } else if (char === "'" || char === "\"") {
      quote = char
      word ??= ""
    } else if (/\s/.test(char)) {
      if (word !== undefined) result.push(word)
      word = undefined
    } else {
      word = (word ?? "") + char
    }
  }
  if (quote) return yield* new InputError({ command: "", message: `Unterminated ${quote} quote` })
  if (word !== undefined) result.push(word)
  return result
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

/** Parses one line, runs the command through the registry and renders its result. */
export const execute = <C extends AnyCommand>(registry: Registry<C>, line: string) => Effect.gen(function* () {
  const [name, ...args] = yield* words(line)
  if (!name) return ""
  const command = registry.lookup(name)
  if (Option.isNone(command)) return `Unknown command: ${name}\n`
  const input = yield* toInput(command.value, args)
  // lookup found the command, so invoke returns Some.
  const result = yield* Option.getOrThrow(registry.invoke(name, input)).pipe(
    Effect.catchIf(Schema.isSchemaError, invalidInput(command.value))
  )
  return renderText(result)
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

  yield* print("\nWelcome to EffectOS v0.3-dev\n")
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
  session(open).pipe(Effect.provide(Layer.merge(Session.layer(process.cwd()), Procfs.layer())))

/** Each session reopens the console, so init can start a new one after EOF. */
export const consoleShell = shell(() => createReadStream("/dev/console"))

export const stdinShell = shell(() => process.stdin)
