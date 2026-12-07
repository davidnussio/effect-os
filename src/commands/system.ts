import { Effect, Option, Schema, Stream } from "effect"
import { constants } from "node:os"
import { FiberError, FiberRegistry } from "../fibers"
import * as Command from "../command"
import { Power } from "../pid1"
import { ExitStatus, lines, ProcessIoError, ProcessManager, SpawnError } from "../processes"
import { ServiceUnavailableError } from "./kernel"
import { currentDirectory } from "../session"

export { ExitStatus, SpawnError }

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

export const run = Command.make({
  name: "run",
  description: "Run a program with its output on the console and wait for it to exit",
  input: Schema.Struct({ argv: Schema.NonEmptyArray(Schema.String) }),
  output: ExitStatus,
  error: SpawnError,
  arguments: { rest: "argv" },
  capabilities: ["spawn-processes"],
  execute: Effect.fn("run")(function* ({ argv }) {
    const manager = yield* ProcessManager
    const cwd = yield* currentDirectory
    // Interrupting the command closes the scope, which stops the process.
    return yield* Effect.scoped(Effect.flatMap(manager.spawn(argv, { cwd, output: "inherit" }), child => child.exit))
  })
})

export const OutputLine = Schema.Struct({
  source: Schema.Literals(["stdout", "stderr"]),
  line: Schema.String
})

export class ProcessFailed extends Schema.TaggedError<ProcessFailed>()("ProcessFailed", {
  program: Schema.String,
  status: Schema.NullOr(Schema.Int),
  signal: Schema.NullOr(Schema.String)
}) {
  override get message() {
    return this.signal ? `${this.program} terminated by ${this.signal}` : `${this.program} exited with status ${this.status}`
  }
}

export const exec = Command.stream({
  name: "exec",
  description: "Run a program and stream its output lines; fails if it exits with an error",
  input: Schema.Struct({ argv: Schema.NonEmptyArray(Schema.String) }),
  element: OutputLine,
  error: Schema.Union([SpawnError, ProcessIoError, ProcessFailed]),
  arguments: { rest: "argv" },
  capabilities: ["spawn-processes"],
  // The process lives in the stream's scope: ending the stream early, for
  // example with take, stops it.
  stream: ({ argv }) => Stream.unwrap(Effect.gen(function* () {
    const manager = yield* ProcessManager
    const child = yield* manager.spawn(argv, { cwd: yield* currentDirectory, output: "pipe" })
    const tagged = (source: "stdout" | "stderr", output: typeof child.stdout) =>
      lines(output).pipe(Stream.map(line => ({ source, line })))
    const exit = Stream.unwrap(Effect.map(child.exit, status =>
      status.status === 0 ? Stream.empty : Stream.fail(new ProcessFailed(status))))
    return Stream.merge(tagged("stdout", child.stdout), tagged("stderr", child.stderr)).pipe(Stream.concat(exit))
  }))
})

export class KillError extends Schema.TaggedError<KillError>()("KillError", {
  target: Schema.String,
  message: Schema.String
}) {}

// SIGTERM, TERM and 15 all name the same signal.
const signalNumber = (text: string): number | undefined => {
  if (/^\d+$/.test(text)) return Number(text)
  const name = text.toUpperCase().startsWith("SIG") ? text.toUpperCase() : `SIG${text.toUpperCase()}`
  return (constants.signals as Record<string, number | undefined>)[name]
}

export const kill = Command.make({
  name: "kill",
  description: "Send a signal to a process (kill 123 INT) or interrupt a job's fiber (kill #12)",
  input: Schema.Struct({ target: Schema.String, signal: Schema.optionalKey(Schema.String) }),
  output: Schema.Void,
  error: Schema.Union([KillError, FiberError, ServiceUnavailableError]),
  arguments: { positional: ["target", "signal"] },
  capabilities: ["control-processes"],
  execute: Effect.fn("kill")(function* ({ target, signal }) {
    if (target.startsWith("#")) {
      if (signal !== undefined) {
        return yield* new KillError({ target, message: "fibers are interrupted, not signalled; leave out the signal" })
      }
      const registry = yield* Effect.serviceOption(FiberRegistry)
      if (Option.isNone(registry)) {
        return yield* new ServiceUnavailableError({ service: "FiberRegistry", message: "fibers are tracked only by PID 1" })
      }
      return yield* registry.value.interrupt(target)
    }
    if (!/^\d+$/.test(target)) {
      return yield* new KillError({ target, message: "the target is a process ID such as 123 or a fiber such as #12" })
    }
    const pid = Number(target)
    if (pid === 1 || pid === process.pid) {
      return yield* new KillError({ target, message: "EffectOS stops with poweroff, not with a signal" })
    }
    const number = signalNumber(signal ?? "TERM")
    if (number === undefined) return yield* new KillError({ target, message: `unknown signal ${signal}` })
    yield* Effect.try({
      try: () => { process.kill(pid, number) },
      catch: error => new KillError({
        target,
        message: error instanceof Error && "code" in error && error.code === "ESRCH" ? `no process ${pid}` : String(error)
      })
    })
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
