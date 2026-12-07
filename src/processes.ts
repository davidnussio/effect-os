import { Context, Effect, Layer, Option, Schema, Scope, Stream } from "effect"
import { type Child, Linux, spawnChild, type SpawnOptions } from "./linux"

/**
 * External programs as scoped resources. A spawned process belongs to the
 * scope that spawned it: when the scope closes while the process still
 * runs, the manager sends SIGTERM, waits, and then sends SIGKILL.
 */

export class SpawnError extends Schema.TaggedError<SpawnError>()("SpawnError", {
  program: Schema.String,
  message: Schema.String
}) {}

export class ProcessIoError extends Schema.TaggedError<ProcessIoError>()("ProcessIoError", {
  program: Schema.String,
  message: Schema.String
}) {}

export const ExitStatus = Schema.Struct({
  program: Schema.String,
  status: Schema.NullOr(Schema.Int),
  signal: Schema.NullOr(Schema.String)
})
export type ExitStatus = typeof ExitStatus.Type

export interface ManagedProcess {
  readonly pid: number
  /** Raw output. Empty unless the process was spawned with output "pipe". */
  readonly stdout: Stream.Stream<Uint8Array, ProcessIoError>
  readonly stderr: Stream.Stream<Uint8Array, ProcessIoError>
  /** Waits for the process to end. */
  readonly exit: Effect.Effect<ExitStatus>
}

export class ProcessManager extends Context.Service<ProcessManager, {
  readonly spawn: (
    argv: readonly [string, ...Array<string>],
    options: SpawnOptions
  ) => Effect.Effect<ManagedProcess, SpawnError, Scope.Scope>
}>()("effect-os/ProcessManager") {
  /**
   * Spawns through the Linux service when PID 1 provides it, so the reaper
   * never takes an exit status that Bun waits for; otherwise through Bun.
   */
  static readonly layer = (killAfterMillis = 2000) => Layer.effect(ProcessManager, Effect.gen(function* () {
    const linux = yield* Effect.serviceOption(Linux)
    const start = (argv: ReadonlyArray<string>, options: SpawnOptions) => Option.isSome(linux)
      ? linux.value.spawn(argv, options)
      : Effect.try(() => spawnChild(argv, options))
    return ProcessManager.of({
      spawn: (argv, options) => {
        const program = argv[0]
        return Effect.acquireRelease(
          start(argv, options).pipe(Effect.mapError(error => new SpawnError({ program, message: error.message }))),
          child => stop(child, killAfterMillis)
        ).pipe(Effect.map(child => manage(program, child)))
      }
    })
  }))
}

const bytes = (program: string, stream: ReadableStream<Uint8Array> | null) =>
  stream === null
    ? Stream.empty
    : Stream.fromReadableStream({
      evaluate: () => stream,
      onError: error => new ProcessIoError({ program, message: error instanceof Error ? error.message : String(error) })
    })

const exitOf = (program: string, child: Child) =>
  Effect.promise(() => child.exited).pipe(Effect.map((status): ExitStatus => ({ program, status, signal: child.signal() })))

const manage = (program: string, child: Child): ManagedProcess => ({
  pid: child.pid,
  stdout: bytes(program, child.stdout),
  stderr: bytes(program, child.stderr),
  exit: exitOf(program, child)
})

/** SIGTERM, then SIGKILL if the process outlives the grace period. Does nothing for an exited process. */
const stop = (child: Child, killAfterMillis: number) => Effect.gen(function* () {
  if (!child.running()) return
  const exited = Effect.promise(() => child.exited)
  yield* Effect.sync(() => child.kill("SIGTERM"))
  const finished = yield* exited.pipe(Effect.timeoutOption(killAfterMillis))
  if (Option.isNone(finished)) {
    yield* Effect.sync(() => child.kill("SIGKILL"))
    yield* exited
  }
})

/** Decodes UTF-8 output into lines without their line endings. */
export const lines = <E, R>(output: Stream.Stream<Uint8Array, E, R>): Stream.Stream<string, E, R> =>
  output.pipe(Stream.decodeText(), Stream.splitLines)
