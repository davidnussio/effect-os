import { Cause, Clock, Context, Deferred, Effect, Exit, Layer, Queue, Scope } from "effect"
import { writeSync } from "node:fs"
import { Linux, LinuxLive } from "./linux"
import { Procfs } from "./procfs"
import { define, makeManager, ServiceGraph, ServiceManager } from "./services"

export type ShutdownSignal = "SIGTERM" | "SIGINT"
export type InitSignal = ShutdownSignal | "SIGCHLD"
export type ShutdownReason = ShutdownSignal | "poweroff"

/** Lets a shell session ask init to shut down. Only PID 1 provides it. */
export class Power extends Context.Service<Power, {
  /** Starts the shutdown sequence. Init interrupts the caller's session. */
  readonly poweroff: Effect.Effect<never>
}>()("effect-os/Power") {}

// PID 1 owns every signal subscription. Linux delivers only the signals init
// has a handler for, so TERM and INT do nothing until a service subscribes.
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

/** Completed once, by a signal or by the poweroff command. Init then releases the services. */
export class ShutdownRequest extends Context.Service<ShutdownRequest, Deferred.Deferred<ShutdownReason>>()(
  "effect-os/ShutdownRequest"
) {}

/** One notification per batch of SIGCHLDs, which Linux may coalesce. */
export class ChildExits extends Context.Service<ChildExits, Queue.Queue<void>>()("effect-os/ChildExits") {}

export interface InitOptions {
  readonly kernel: Layer.Layer<Linux, unknown>
  readonly signals: Layer.Layer<Signals>
  readonly procfs: Layer.Layer<Procfs>
  /** One shell session. The shell service starts a new one when it ends. */
  readonly session: Effect.Effect<void, unknown>
  /** Time between SIGTERM and SIGKILL for the remaining processes. */
  readonly termGraceMillis: number
  /** Time allowed after SIGKILL before init powers off anyway. */
  readonly killGraceMillis: number
  readonly pollMillis: number
  /** Minimum time between two shell sessions. */
  readonly respawnMillis: number
  /** Reaper sweep without a SIGCHLD. */
  readonly sweepMillis: number
  readonly restartLimit: number
  readonly restartDelayMillis: number
  readonly log: (service: string, message: string) => Effect.Effect<void>
}

export const defaultOptions = {
  kernel: LinuxLive,
  signals: SignalsLive,
  procfs: Procfs.layer(),
  termGraceMillis: 3000,
  killGraceMillis: 1000,
  pollMillis: 50,
  respawnMillis: 1000,
  sweepMillis: 10_000,
  restartLimit: 5,
  restartDelayMillis: 100,
  // Synchronous, so the last lines reach the console before reboot(2) powers off.
  log: (service: string, message: string) => Effect.sync(() => { writeSync(1, `EffectOS ${service}: ${message}\n`) })
} satisfies Omit<InitOptions, "session">

const describe = (cause: Cause.Cause<unknown>) => {
  const error = Cause.squash(cause)
  return error instanceof Error ? error.message : String(error)
}

const mount = (name: string, filesystem: string, target: string) => define({
  name,
  description: `Mount ${filesystem} on ${target}`,
  dependencies: ["kernel"],
  layer: Layer.effectDiscard(Effect.gen(function* () {
    const linux = yield* Linux
    yield* linux.mount(filesystem, target)
  }))
})

/** Stops every process: SIGTERM, a grace period, then SIGKILL for the rest. */
const stopProcesses = (options: InitOptions) => Effect.gen(function* () {
  const linux = yield* Linux
  const log = (message: string) => options.log("processes", message)
  const reap = linux.reapAdopted.pipe(Effect.catchCause(cause => log(`reaper: ${describe(cause)}`)))
  // Returns true when init has no children left, either running or exited.
  const drain = (timeoutMillis: number) => Effect.gen(function* () {
    const deadline = (yield* Clock.currentTimeMillis) + timeoutMillis
    while (true) {
      yield* reap
      const pending = yield* linux.childrenPending.pipe(Effect.catch(error => log(error.message).pipe(Effect.as(true))))
      if (!pending) return true
      if ((yield* Clock.currentTimeMillis) >= deadline) return false
      yield* Effect.sleep(options.pollMillis)
    }
  })
  const signalAll = (force: boolean) => linux.stopChildren(force).pipe(Effect.catch(error => log(error.message)))

  yield* signalAll(false)
  if (!(yield* drain(options.termGraceMillis))) {
    yield* log(`still running after ${options.termGraceMillis} ms, sending SIGKILL`)
    yield* signalAll(true)
    if (!(yield* drain(options.killGraceMillis))) yield* log("some processes did not exit")
  }
})

/**
 * The services of PID 1, in start order. Shutdown releases them in reverse:
 * the shell closes, every process stops, and releasing `power` powers off.
 */
export const initGraph = (options: InitOptions) => ServiceGraph.make<ShutdownRequest | ServiceManager>()
  .add(define({ name: "kernel", description: "Native Linux calls through FFI", dependencies: [], layer: options.kernel }))
  .add(define({ name: "signals", description: "Signal subscriptions of PID 1", dependencies: [], layer: options.signals }))
  .add(define({
    name: "power",
    description: "Shutdown on SIGTERM, SIGINT or poweroff; powers off when released",
    dependencies: ["kernel", "signals"],
    layer: Layer.effect(Power, Effect.gen(function* () {
      const linux = yield* Linux
      const signals = yield* Signals
      const shutdown = yield* ShutdownRequest
      yield* signals.subscribe(["SIGTERM", "SIGINT"], signal => {
        if (signal !== "SIGCHLD") Deferred.doneUnsafe(shutdown, Effect.succeed(signal))
      })
      // Every service started after power is released before this runs.
      yield* Effect.addFinalizer(() => options.log("power", "powering off").pipe(
        Effect.andThen(linux.poweroff),
        Effect.catch(error => options.log("power", error.message))
      ))
      return Power.of({ poweroff: Deferred.succeed(shutdown, "poweroff").pipe(Effect.andThen(Effect.never)) })
    }))
  }))
  .add(mount("mount-proc", "proc", "/proc"))
  .add(mount("mount-sys", "sysfs", "/sys"))
  .add(mount("mount-dev", "devtmpfs", "/dev"))
  .add(define({ name: "procfs", description: "Reads /proc", dependencies: ["mount-proc"], layer: options.procfs }))
  .add(define({
    name: "processes",
    description: "Reaps adopted children; stops every process when released",
    dependencies: ["kernel", "signals", "mount-proc"],
    layer: Layer.effect(ChildExits, Effect.gen(function* () {
      const signals = yield* Signals
      const exits = yield* Queue.sliding<void>(1)
      yield* signals.subscribe(["SIGCHLD"], () => Queue.offerUnsafe(exits, undefined))
      yield* Effect.addFinalizer(() => stopProcesses(options))
      return exits
    })),
    run: Effect.gen(function* () {
      const linux = yield* Linux
      const exits = yield* ChildExits
      const reap = linux.reapAdopted.pipe(Effect.catchCause(cause => options.log("processes", `reaper: ${describe(cause)}`)))
      // Each sweep reaps every exited adopted child, so one queued notification is enough.
      yield* Effect.all([
        Effect.forever(Effect.andThen(Queue.take(exits), reap)),
        Effect.forever(Effect.andThen(Effect.sleep(options.sweepMillis), reap))
      ], { concurrency: "unbounded", discard: true })
    })
  }))
  .add(define({
    name: "shell",
    description: "Serial console shell, restarted when a session ends",
    dependencies: ["procfs", "power", "processes"],
    layer: Layer.empty,
    run: Effect.forever(Effect.gen(function* () {
      const started = yield* Clock.currentTimeMillis
      const exit = yield* Effect.exit(options.session)
      yield* options.log("shell", Exit.isSuccess(exit) ? "session ended" : `session failed: ${describe(exit.cause)}`)
      const elapsed = (yield* Clock.currentTimeMillis) - started
      if (elapsed < options.respawnMillis) yield* Effect.sleep(options.respawnMillis - elapsed)
      yield* options.log("shell", "restarting")
    }))
  }))

// Keeps PID 1 running when nothing else holds Bun's event loop open.
const idle = Effect.forever(Effect.sleep("1 hour"))

/**
 * Starts the init services and waits for a shutdown request, then releases
 * them in reverse order. On real hardware releasing `power` never returns.
 */
export const boot = (options: InitOptions) => Effect.scoped(Effect.gen(function* () {
  yield* Effect.forkScoped(idle)
  const shutdown = yield* Deferred.make<ShutdownReason>()
  const manager = yield* makeManager(options)
  const services = yield* Scope.make()
  const base = Context.make(ShutdownRequest, shutdown).pipe(Context.add(ServiceManager, manager.service))
  yield* manager.start(initGraph(options), base).pipe(Effect.provideService(Scope.Scope, services))

  const reason = yield* Deferred.await(shutdown)
  yield* options.log("init", `${reason === "poweroff" ? "poweroff requested" : `${reason} received`}, shutting down`)
  yield* Scope.close(services, Exit.void)
}))

const guardProcess = (log: InitOptions["log"]) => Effect.sync(() => {
  // Bun exits on an unhandled error, and the kernel panics when PID 1 exits.
  const report = (error: unknown) => Effect.runFork(log("init", `unhandled error: ${error}`))
  process.on("uncaughtException", report)
  process.on("unhandledRejection", report)
})

export const runInit = (session: Effect.Effect<void, unknown>, options: Partial<InitOptions> = {}) => {
  const resolved: InitOptions = { ...defaultOptions, session, ...options }
  return guardProcess(resolved.log).pipe(
    Effect.andThen(boot(resolved)),
    Effect.catchCause(cause => resolved.log("init", `fatal: ${describe(cause)}`)),
    // PID 1 must not exit, even when poweroff fails.
    Effect.andThen(idle)
  )
}
