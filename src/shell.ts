import { Effect, Option } from "effect"
import { createReadStream } from "node:fs"
import { readdir, readFile, readlink } from "node:fs/promises"
import { createInterface } from "node:readline"
import { Linux } from "./linux"

const print = (message: string) =>
  Effect.sync(() => process.stdout.write(message))

// Effect.try and Effect.tryPromise wrap the thrown value in an UnknownError.
const describe = (error: unknown): string => {
  if (!(error instanceof Error)) return String(error)
  return error.cause instanceof Error ? describe(error.cause) : error.message
}

// In PID 1 every child goes through the Linux service, so the adopted-child
// reaper never consumes an exit status that Bun is waiting for.
const spawn = (argv: string[]) => Effect.gen(function* () {
  const linux = yield* Effect.serviceOption(Linux)
  if (Option.isSome(linux)) return yield* linux.value.spawn(argv)
  return yield* Effect.try(() => Bun.spawn(argv, { stdin: "ignore", stdout: "inherit", stderr: "inherit" }))
})

const commands: Record<string, (args: string[]) => Effect.Effect<void, unknown>> = {
  ls: ([path]) =>
    Effect.tryPromise(() => readdir(path || ".")).pipe(
      Effect.flatMap(files => print(files.join("\n") + "\n"))
    ),

  cd: ([path]) =>
    Effect.try(() => process.chdir(path || "/")),

  cat: ([path]) =>
    Effect.tryPromise(() => readFile(path ?? "", "utf8")).pipe(
      Effect.flatMap(print)
    ),

  pwd: () =>
    print(process.cwd() + "\n"),

  pid: () =>
    print(`PID: ${process.pid}\n`),

  run: argv => Effect.gen(function* () {
    if (argv.length === 0) return yield* print("Usage: run <program> [arguments]\n")
    const child = yield* spawn(argv)
    const status = yield* Effect.promise(() => child.exited)
    yield* print(child.signalCode
      ? `${argv[0]} terminated by ${child.signalCode}\n`
      : `${argv[0]} exited with status ${status}\n`)
  }),

  poweroff: () => Effect.gen(function* () {
    if (process.pid !== 1) return yield* print("poweroff is only available in PID 1\n")
    // Use the same path as an external SIGTERM. Init interrupts this session.
    process.kill(1, "SIGTERM")
    return yield* Effect.never
  }),

  help: () =>
    print("ls cd cat pwd pid run help exit poweroff\n")
}

const execute = (line: string) =>
  Effect.gen(function* () {
    const [name, ...args] = line.trim().split(/\s+/)

    if (!name) return

    const command = Object.hasOwn(commands, name) ? commands[name] : undefined
    if (!command) return yield* print(`Unknown command: ${name}\n`)

    yield* command(args)
  })

/** Runs one shell session until the input ends. */
export const shell = (open: () => NodeJS.ReadableStream) => Effect.scoped(Effect.gen(function* () {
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

  yield* print("\nWelcome to EffectOS v0.2-dev\n")
  yield* print(`Bun ${Bun.version}\n`)
  yield* print(`PID: ${process.pid}\n`)
  if (process.pid === 1) {
    yield* Effect.tryPromise(() => readlink("/proc/1/exe")).pipe(
      Effect.flatMap(path => print(`/proc/1/exe -> ${path}\n`)),
      Effect.catch(error => print(`Could not read /proc/1/exe: ${error}\n`))
    )
  }
  yield* print("\n")

  while (true) {
    yield* print(`effect:${process.cwd()} # `)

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

    yield* execute(next.value).pipe(
      Effect.catch(error => print(`${describe(error)}\n`))
    )
  }
}))

/** Each session reopens the console, so init can start a new one after EOF. */
export const consoleShell = shell(() => createReadStream("/dev/console"))

export const stdinShell = shell(() => process.stdin)
