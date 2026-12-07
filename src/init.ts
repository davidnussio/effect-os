import { Effect } from "effect"
import { readdir, readFile, readlink } from "node:fs/promises"
import { createInterface } from "node:readline"
import { LinuxLive, mountEarlyFilesystems } from "./linux"

const print = (message: string) =>
  Effect.sync(() => process.stdout.write(message))

const commands = {
  ls: (path: string) =>
    Effect.tryPromise(() => readdir(path || ".")).pipe(
      Effect.flatMap(files => print(files.join("\n") + "\n"))
    ),

  cd: (path: string) =>
    Effect.try(() => process.chdir(path || "/")),

  cat: (path: string) =>
    Effect.tryPromise(() => readFile(path, "utf8")).pipe(
      Effect.flatMap(print)
    ),

  pwd: () =>
    print(process.cwd() + "\n"),

  pid: () =>
    print(`PID: ${process.pid}\n`),

  help: () =>
    print("ls cd cat pwd pid help exit\n")
}

const execute = (line: string) =>
  Effect.gen(function* () {
    const [name, ...args] = line.trim().split(/\s+/)

    if (!name) return

    if (!Object.hasOwn(commands, name)) {
      yield* print(`Unknown command: ${name}\n`)
      return
    }

    const command = commands[name as keyof typeof commands]

    yield* command(args.join(" "))
  })

const shell = Effect.gen(function* () {
  const terminal = createInterface({
    input: process.stdin,
    output: process.stdout,
    terminal: false
  })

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

    const next = yield* Effect.promise(() => lines.next())

    if (next.done) break

    if (next.value.trim() === "exit") {
      if (process.pid !== 1) break

      yield* print("Cannot terminate PID 1\n")
      continue
    }

    yield* execute(next.value).pipe(
      Effect.catch(error => print(`${error}\n`))
    )
  }

  terminal.close()

  // PID 1 must never terminate.
  if (process.pid === 1) {
    yield* Effect.forever(Effect.sleep("1 hour"))
  }
})

const init = Effect.gen(function* () {
  if (process.pid === 1) {
    yield* mountEarlyFilesystems.pipe(
      Effect.provide(LinuxLive),
      Effect.catch(error => Effect.gen(function* () {
        yield* print(`EffectOS init: ${error}\n`)
        yield* Effect.forever(Effect.sleep("1 hour"))
      }))
    )
  }
  yield* shell
})

await Effect.runPromise(init)
