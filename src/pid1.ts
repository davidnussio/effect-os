import { Cause, Clock, Context, Deferred, Effect, Exit, Fiber, Layer, Queue, Scope } from "effect"
import { writeSync } from "node:fs"
import { Linux, LinuxLive, mountEarlyFilesystems } from "./linux"

export type ShutdownSignal = "SIGTERM" | "SIGINT"
export type InitSignal = ShutdownSignal | "SIGCHLD"
export type ShutdownReason = ShutdownSignal | "poweroff"

/** Lets a shell session ask init to shut down. Only PID 1 provides it. */
export class Power extends Context.Service<Power, {
  /** Starts the shutdown sequence. Init interrupts the caller's session. */
  readonly poweroff: Effect.Effect<never>
}>()("effect-os/Power") {}

// PID 1 owns every signal subscription. Linux delivers only the signals init
// has a handler for, so TERM and INT do nothing until this service subscribes.
export class Signals extends Context.Service<Signals, {
  readonly subscribe: (
    signals: ReadonlyArray<InitSignal>,
    handler: (signal: InitSignal) => void
  ) => Effect.Effect<void, never, Scope.Scope>
}>()("effect-os/Signals") {}

export const SignalsLive = Layer.succeed(Signals, Signals.of({
  subscribe: (signals, handler) => Effect.acquireRelease(
    Effect.sync(() => signals.map(signal => {
      const listener = () => handler(signal)
      process.on(signal, listener)
      return () => process.off(signal, listener)
    })),
    unsubscribe => Effect.sync(() => unsubscribe.forEach(off => off()))
  ).pipe(Effect.asVoid)
}))

export interface InitPolicy {
  /** Time between SIGTERM and SIGKILL for the remaining processes. */
  readonly termGraceMillis: number
  /** Time allowed after SIGKILL before init powers off anyway. */
  readonly killGraceMillis: number
  readonly pollMillis: number
  /** Minimum time between two shell sessions. */
  readonly respawnMillis: number
  /** Reaper sweep without a SIGCHLD. The timer also keeps Bun's event loop alive. */
  readonly sweepMillis: number
  readonly log: (message: string) => Effect.Effect<void>
}

export const defaultPolicy: InitPolicy = {
  termGraceMillis: 3000,
  killGraceMillis: 1000,
  pollMillis: 50,
  respawnMillis: 1000,
  sweepMillis: 10_000,
  // Synchronous, so the last lines reach the console before reboot(2) powers off.
  log: message => Effect.sync(() => { writeSync(1, `EffectOS init: ${message}\n`) })
}

const describe = (cause: Cause.Cause<unknown>) => {
  const error = Cause.squash(cause)
  return error instanceof Error ? error.message : String(error)
}

// Keeps PID 1 running when nothing else holds Bun's event loop open.
const idle = Effect.forever(Effect.sleep("1 hour"))

/**
 * Runs shell sessions until SIGTERM or SIGINT, then stops every process and
 * powers off. A shell that ends or fails is restarted. On real hardware the
 * returned Effect completes only if poweroff succeeds, which never returns.
 */
export const supervise = <E, R>(session: Effect.Effect<void, E, R>, options: Partial<InitPolicy> = {}) =>
  Effect.scoped(Effect.gen(function* () {
    const policy = { ...defaultPolicy, ...options }
    const { log } = policy
    const linux = yield* Linux
    const signals = yield* Signals

    const shutdown = yield* Deferred.make<ShutdownReason>()
    // Linux coalesces pending SIGCHLDs, and each sweep reaps every exited
    // adopted child, so one queued notification is enough.
    const childEvents = yield* Queue.sliding<void>(1)
    yield* signals.subscribe(["SIGTERM", "SIGINT", "SIGCHLD"], signal => {
      if (signal === "SIGCHLD") Queue.offerUnsafe(childEvents, undefined)
      else Deferred.doneUnsafe(shutdown, Effect.succeed(signal))
    })

    const reap = linux.reapAdopted.pipe(
      Effect.catchCause(cause => log(`reaper: ${describe(cause)}`))
    )
    yield* Effect.forkScoped(Effect.forever(Queue.take(childEvents).pipe(Effect.andThen(reap))))
    yield* Effect.forkScoped(Effect.forever(
      Effect.sleep(policy.sweepMillis).pipe(Effect.andThen(Queue.offer(childEvents, undefined)))
    ))

    const power = Power.of({
      poweroff: Deferred.succeed(shutdown, "poweroff").pipe(Effect.andThen(Effect.never))
    })

    const shell = yield* Effect.forkScoped(Effect.forever(Effect.gen(function* () {
      const started = yield* Clock.currentTimeMillis
      const exit = yield* Effect.exit(session.pipe(Effect.provideService(Power, power)))
      yield* log(Exit.isSuccess(exit) ? "shell session ended" : `shell failed: ${describe(exit.cause)}`)
      const elapsed = (yield* Clock.currentTimeMillis) - started
      if (elapsed < policy.respawnMillis) yield* Effect.sleep(policy.respawnMillis - elapsed)
      yield* log("restarting shell")
    })))

    const reason = yield* Deferred.await(shutdown)
    yield* log(`${reason === "poweroff" ? "poweroff requested" : `${reason} received`}, shutting down`)
    yield* Fiber.interrupt(shell)

    // Returns true when init has no children left, either running or exited.
    const drain = (timeoutMillis: number) => Effect.gen(function* () {
      const deadline = (yield* Clock.currentTimeMillis) + timeoutMillis
      while (true) {
        yield* reap
        const pending = yield* linux.childrenPending.pipe(
          Effect.catch(error => log(error.message).pipe(Effect.as(true)))
        )
        if (!pending) return true
        if ((yield* Clock.currentTimeMillis) >= deadline) return false
        yield* Effect.sleep(policy.pollMillis)
      }
    })
    const signalAll = (force: boolean) => linux.stopChildren(force).pipe(
      Effect.catch(error => log(error.message))
    )

    yield* signalAll(false)
    if (!(yield* drain(policy.termGraceMillis))) {
      yield* log(`processes still running after ${policy.termGraceMillis} ms, sending SIGKILL`)
      yield* signalAll(true)
      if (!(yield* drain(policy.killGraceMillis))) yield* log("some processes did not exit")
    }

    yield* log("powering off")
    yield* linux.poweroff.pipe(
      Effect.catch(error => log(error.message).pipe(Effect.andThen(Effect.never)))
    )
  }))

const guardProcess = (log: InitPolicy["log"]) => Effect.sync(() => {
  // Bun exits on an unhandled error, and the kernel panics when PID 1 exits.
  const report = (error: unknown) => Effect.runFork(log(`unhandled error: ${error}`))
  process.on("uncaughtException", report)
  process.on("unhandledRejection", report)
})

export const runInit = <E, R>(session: Effect.Effect<void, E, R>, options: Partial<InitPolicy> = {}) => {
  const log = options.log ?? defaultPolicy.log
  return Effect.gen(function* () {
    yield* guardProcess(log)
    // A failed mount leaves a usable shell to inspect the system and power off.
    yield* mountEarlyFilesystems.pipe(Effect.catch(error => log(error.message)))
    yield* supervise(session, options)
  }).pipe(
    Effect.provide(Layer.mergeAll(LinuxLive, SignalsLive)),
    Effect.catchCause(cause => log(`fatal: ${describe(cause)}`)),
    Effect.andThen(idle)
  )
}
