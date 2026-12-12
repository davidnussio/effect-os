import { Cause, Clock, Context, Deferred, Effect, Exit, Layer, Logger, Queue, Scope } from "effect"
import { readFile } from "node:fs/promises"
import { Linux, LinuxLive } from "./linux"
import { FiberRegistry, makeFiberRegistry } from "./fibers"
import { bufferLogger, consoleLogger, log, LogBuffer, makeLogBuffer } from "./logs"
import { networkLayer } from "./network"
import { Procfs } from "./procfs"
import { Scheduler } from "./schedules"
import { define, makeManager, ServiceGraph, ServiceManager } from "./services"
import { type ConfigSources, loadSettings, Settings } from "./settings"
import { makeTraceBuffer, TraceBuffer } from "./traces"

export type ShutdownSignal = "SIGTERM" | "SIGINT"
export type InitSignal = ShutdownSignal | "SIGCHLD"
export type ShutdownReason = ShutdownSignal | "poweroff" | "reboot"

/** Lets a shell session ask init to shut down. Only PID 1 provides it. */
export class Power extends Context.Service<Power, {
  /** Starts the shutdown sequence. Init interrupts the caller's session. */
  readonly reboot: Effect.Effect<never>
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
  /** Where sysfs is mounted, for the network service. */
  readonly sysfs: string
  /** One shell session. The shell service starts a new one when it ends. */
  readonly session: Effect.Effect<void, unknown>
  /** Runs a command line for the scheduler, as a shell session would, and returns its output. */
  readonly runCommand: (line: string) => Effect.Effect<string, unknown>
  /** Reads the kernel command line and /etc/effectos.conf for the config service. */
  readonly readConfig: Effect.Effect<ConfigSources>
  /** Interval between checks for remaining children during shutdown. */
  readonly pollMillis: number
  readonly restartLimit: number
  readonly restartDelayMillis: number
  /** Entries kept for the logs command. */
  readonly logCapacity: number
  /** Finished spans kept for the traces command. */
  readonly traceCapacity: number
}

const readOptional = (path: string) =>
  Effect.tryPromise(() => readFile(path, "utf8")).pipe(Effect.orElseSucceed(() => ""))

export const defaultOptions = {
  kernel: LinuxLive,
  signals: SignalsLive,
  procfs: Procfs.layer(),
  sysfs: "/sys",
  readConfig: Effect.all({ cmdline: readOptional("/proc/cmdline"), file: readOptional("/etc/effectos.conf") }),
  pollMillis: 50,
  restartLimit: 5,
  restartDelayMillis: 100,
  logCapacity: 1000,
  traceCapacity: 500
} satisfies Omit<InitOptions, "session" | "runCommand">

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
  const { processes } = (yield* Settings).values
  const report = (message: string) => log("processes", message, "Warn")
  const reap = linux.reapAdopted.pipe(Effect.catchCause(cause => report(`reaper: ${describe(cause)}`)))
  // Returns true when init has no children left, either running or exited.
  const drain = (timeoutMillis: number) => Effect.gen(function* () {
    const deadline = (yield* Clock.currentTimeMillis) + timeoutMillis
    while (true) {
      yield* reap
      const pending = yield* linux.childrenPending.pipe(Effect.catch(error => report(error.message).pipe(Effect.as(true))))
      if (!pending) return true
      if ((yield* Clock.currentTimeMillis) >= deadline) return false
      yield* Effect.sleep(options.pollMillis)
    }
  })
  const signalAll = (force: boolean) => linux.stopChildren(force).pipe(Effect.catch(error => report(error.message)))

  yield* signalAll(false)
  if (!(yield* drain(processes.termGraceSeconds * 1000))) {
    yield* report(`still running after ${processes.termGraceSeconds} s, sending SIGKILL`)
    yield* signalAll(true)
    if (!(yield* drain(processes.killGraceSeconds * 1000))) yield* report("some processes did not exit")
  }
})

/**
 * The services of PID 1, in start order. Shutdown releases them in reverse:
 * the shell closes, schedules stop, every process stops, and releasing
 * `power` powers off. The shell does not depend on the scheduler, so it
 * starts even if the scheduler fails.
 */
export const initGraph = (options: InitOptions) => ServiceGraph.make<ShutdownRequest | ServiceManager | LogBuffer | FiberRegistry | TraceBuffer>()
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
      let restart = false
      yield* Effect.addFinalizer(() => log("power", restart ? "rebooting" : "powering off").pipe(
        Effect.andThen(restart ? linux.reboot : linux.poweroff),
        Effect.catch(error => log("power", error.message, "Error"))
      ))
      const request = (reason: "poweroff" | "reboot") => Effect.sync(() => {
        if (Deferred.doneUnsafe(shutdown, Effect.succeed(reason))) restart = reason === "reboot"
      }).pipe(Effect.andThen(Effect.never))
      return Power.of({ poweroff: request("poweroff"), reboot: request("reboot") })
    }))
  }))
  .add(mount("mount-proc", "proc", "/proc"))
  .add(mount("mount-sys", "sysfs", "/sys"))
  .add(mount("mount-dev", "devtmpfs", "/dev"))
  .add(define({
    name: "config",
    description: "Settings from the kernel command line and /etc/effectos.conf",
    dependencies: ["mount-proc"],
    layer: Layer.effect(Settings, Effect.flatMap(options.readConfig, loadSettings))
  }))
  .add(define({
    name: "network",
    description: "virtio-net driver, loopback and the configured interface",
    dependencies: ["kernel", "mount-sys", "config"],
    layer: networkLayer(options.sysfs)
  }))
  .add(define({ name: "procfs", description: "Reads /proc", dependencies: ["mount-proc"], layer: options.procfs }))
  .add(define({
    name: "processes",
    description: "Reaps adopted children; stops every process when released",
    dependencies: ["kernel", "signals", "mount-proc", "config"],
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
      const { processes } = (yield* Settings).values
      const reap = linux.reapAdopted.pipe(Effect.catchCause(cause => Effect.logWarning(`reaper: ${describe(cause)}`)))
      // Each sweep reaps every exited adopted child, so one queued notification is enough.
      yield* Effect.all([
        Effect.forever(Effect.andThen(Queue.take(exits), reap)),
        Effect.forever(Effect.andThen(Effect.sleep(processes.sweepSeconds * 1000), reap))
      ], { concurrency: "unbounded", discard: true })
    })
  }))
  .add(define({
    name: "scheduler",
    description: "Recurring commands from schedule.* settings and the schedule command",
    dependencies: ["config", "procfs", "processes"],
    layer: Layer.unwrap(Effect.gen(function* () {
      const { schedule } = (yield* Settings).values
      return Scheduler.layer(options.runCommand, schedule)
    }))
  }))
  .add(define({
    name: "shell",
    description: "Serial console shell, restarted when a session ends",
    dependencies: ["config", "procfs", "power", "processes"],
    layer: Layer.empty,
    run: Effect.forever(Effect.gen(function* () {
      const respawnMillis = (yield* Settings).values.shell.respawnSeconds * 1000
      const started = yield* Clock.currentTimeMillis
      const exit = yield* Effect.exit(options.session)
      yield* Exit.isSuccess(exit) ? Effect.logInfo("session ended") : Effect.logWarning(`session failed: ${describe(exit.cause)}`)
      const elapsed = (yield* Clock.currentTimeMillis) - started
      if (elapsed < respawnMillis) yield* Effect.sleep(respawnMillis - elapsed)
      yield* Effect.logInfo("restarting")
    }))
  }))

// Keeps PID 1 running when nothing else holds Bun's event loop open.
const idle = Effect.forever(Effect.sleep("1 hour"))

/**
 * Starts the init services and waits for a shutdown request, then releases
 * them in reverse order. On real hardware releasing `power` never returns.
 */
export const boot = (options: InitOptions) => {
  const buffer = makeLogBuffer(options.logCapacity)
  const tracing = makeTraceBuffer(options.traceCapacity)
  return Effect.scoped(Effect.gen(function* () {
    yield* Effect.forkScoped(idle)
    const shutdown = yield* Deferred.make<ShutdownReason>()
    const fibers = makeFiberRegistry()
    const manager = yield* makeManager({ ...options, fibers })
    const services = yield* Scope.make()
    const base = Context.make(ShutdownRequest, shutdown).pipe(
      Context.add(ServiceManager, manager.service),
      Context.add(LogBuffer, buffer),
      Context.add(FiberRegistry, fibers),
      Context.add(TraceBuffer, tracing.buffer)
    )
    yield* manager.start(initGraph(options), base).pipe(Effect.provideService(Scope.Scope, services))

    const reason = yield* Deferred.await(shutdown)
    yield* log("init", `${reason === "poweroff" || reason === "reboot" ? `${reason} requested` : `${reason} received`}, shutting down`)
    yield* Scope.close(services, Exit.void)
  })).pipe(
    // Every span of every service, session and job goes to the traces buffer.
    Effect.withTracer(tracing.tracer),
    // Every log line also goes to the buffer the logs command reads.
    Effect.provide(Logger.layer([bufferLogger(buffer)], { mergeWithExisting: true }))
  )
}

const guardProcess = Effect.sync(() => {
  // Bun exits on an unhandled error, and the kernel panics when PID 1 exits.
  const report = (error: unknown) => Effect.runFork(log("init", `unhandled error: ${error}`, "Error").pipe(
    Effect.provide(Logger.layer([consoleLogger]))
  ))
  process.on("uncaughtException", report)
  process.on("unhandledRejection", report)
})

export const runInit = (
  session: Effect.Effect<void, unknown>,
  runCommand: InitOptions["runCommand"],
  options: Partial<InitOptions> = {}
) => {
  const resolved: InitOptions = { ...defaultOptions, session, runCommand, ...options }
  return guardProcess.pipe(
    Effect.andThen(boot(resolved)),
    Effect.catchCause(cause => log("init", `fatal: ${describe(cause)}`, "Error")),
    // PID 1 must not exit, even when poweroff fails.
    Effect.andThen(idle),
    Effect.provide(Logger.layer([consoleLogger]))
  )
}
