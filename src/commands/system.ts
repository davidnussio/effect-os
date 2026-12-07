import { Effect, Option, Schema } from "effect"
import * as Command from "../command"
import { Linux } from "../linux"
import { Power } from "../pid1"
import { currentDirectory } from "../session"

export class SpawnError extends Schema.TaggedError<SpawnError>()("SpawnError", {
  program: Schema.String,
  message: Schema.String
}) {}

export class PowerError extends Schema.TaggedError<PowerError>()("PowerError", {
  message: Schema.String
}) {}

export const pid = Command.make({
  name: "pid",
  description: "Print the process ID of EffectOS",
  input: Command.NoInput,
  output: Schema.Struct({ pid: Schema.Int }),
  error: Schema.Never,
  capabilities: ["read-system"],
  execute: () => Effect.sync(() => ({ pid: process.pid }))
})

export const ExitStatus = Schema.Struct({
  program: Schema.String,
  status: Schema.NullOr(Schema.Int),
  signal: Schema.NullOr(Schema.String)
})

// In PID 1 every child goes through the Linux service, so the adopted-child
// reaper never consumes an exit status that Bun is waiting for.
const spawn = (argv: ReadonlyArray<string>, cwd: string) => Effect.gen(function* () {
  const linux = yield* Effect.serviceOption(Linux)
  if (Option.isSome(linux)) return yield* linux.value.spawn(argv, { cwd })
  return yield* Effect.try(() => Bun.spawn([...argv], { cwd, stdin: "ignore", stdout: "inherit", stderr: "inherit" }))
})

export const run = Command.make({
  name: "run",
  description: "Run a program and wait for it to exit",
  input: Schema.Struct({ argv: Schema.NonEmptyArray(Schema.String) }),
  output: ExitStatus,
  error: SpawnError,
  arguments: { rest: "argv" },
  capabilities: ["spawn-processes"],
  execute: Effect.fn("run")(function* ({ argv }) {
    const program = argv[0]
    const cwd = yield* currentDirectory
    const child = yield* spawn(argv, cwd).pipe(
      Effect.mapError(error => new SpawnError({ program, message: error.message }))
    )
    const status = yield* Effect.promise(() => child.exited)
    const signal = child.signalCode === null ? null : String(child.signalCode)
    return { program, status: signal === null ? status : null, signal }
  })
})

export const poweroff = Command.make({
  name: "poweroff",
  description: "Stop all processes and power off",
  input: Command.NoInput,
  output: Schema.Void,
  error: PowerError,
  capabilities: ["power"],
  execute: () => Effect.gen(function* () {
    const power = yield* Effect.serviceOption(Power)
    if (Option.isNone(power)) return yield* new PowerError({ message: "poweroff is only available in PID 1" })
    // Init stops every process, interrupts this session and powers off.
    return yield* power.value.poweroff
  })
})
