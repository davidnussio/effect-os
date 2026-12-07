import { expect, test } from "bun:test"
import { Context, Deferred, Effect, Layer, Option } from "effect"
import { Linux, MountError, ProcessError } from "./linux"
import { fakeLinux } from "./linux.fake"
import { boot, initGraph, type InitOptions, type InitSignal, Power, type ShutdownReason, ShutdownRequest, Signals } from "./pid1"
import { Procfs } from "./procfs"
import { define, makeManager, ServiceGraph, ServiceManager } from "./services"

const fakeSignals = () => {
  const handlers = new Set<(signal: InitSignal) => void>()
  const layer = Layer.succeed(Signals, Signals.of({
    subscribe: (signals, handler) => Effect.acquireRelease(
      Effect.sync(() => {
        const listener = (signal: InitSignal) => { if (signals.includes(signal)) handler(signal) }
        handlers.add(listener)
        return listener
      }),
      listener => Effect.sync(() => { handlers.delete(listener) })
    ).pipe(Effect.asVoid)
  }))
  const send = (signal: InitSignal) => Effect.sync(() => {
    if (handlers.size === 0) throw new Error(`no subscription for ${signal}`)
    handlers.forEach(handler => handler(signal))
  })
  return { layer, send }
}

type LinuxOverrides = Parameters<typeof fakeLinux>[0]

const harness = (linux: LinuxOverrides = {}) => {
  const events: string[] = []
  const record = (event: string) => Effect.sync(() => { events.push(event) })
  const signals = fakeSignals()
  const options = (session: Effect.Effect<void, unknown>, overrides: Partial<InitOptions> = {}): InitOptions => ({
    kernel: Layer.succeed(Linux, fakeLinux({
      stopChildren: force => record(force ? "SIGKILL all" : "SIGTERM all"),
      poweroff: record("poweroff"),
      ...linux
    })),
    signals: signals.layer,
    procfs: Layer.succeed(Procfs, Procfs.of({ read: () => Effect.succeed(""), pids: Effect.succeed([]) })),
    session,
    termGraceMillis: 30,
    killGraceMillis: 30,
    pollMillis: 5,
    respawnMillis: 0,
    sweepMillis: 10_000,
    restartLimit: 2,
    restartDelayMillis: 1,
    log: (service, message) => record(`${service}: ${message}`),
    ...overrides
  })
  const run = (session: Effect.Effect<void, unknown>, overrides: Partial<InitOptions> = {}) =>
    Effect.runPromise(boot(options(session, overrides)))
  return { events, record, send: signals.send, options, run }
}

// A session that blocks until init interrupts it.
const blockingSession = (h: ReturnType<typeof harness>, onStart: Effect.Effect<void> = Effect.void) =>
  Effect.acquireRelease(h.record("shell started"), () => h.record("shell closed")).pipe(
    Effect.andThen(onStart),
    Effect.andThen(Effect.never),
    Effect.scoped
  )

test("shutdown releases the services in reverse start order and powers off last", async () => {
  const h = harness()
  await h.run(blockingSession(h, h.send("SIGTERM")))
  expect(h.events).toEqual([
    "shell started",
    "init: SIGTERM received, shutting down",
    "shell: stopping",
    "shell closed",
    "processes: stopping",
    "SIGTERM all",
    "procfs: stopping",
    "mount-dev: stopping",
    "mount-sys: stopping",
    "mount-proc: stopping",
    "power: stopping",
    "power: powering off",
    "poweroff",
    "signals: stopping",
    "kernel: stopping"
  ])
})

test("SIGINT requests the same shutdown, and a repeated signal is ignored", async () => {
  const h = harness()
  await h.run(blockingSession(h, h.send("SIGINT").pipe(Effect.andThen(h.send("SIGTERM")))))
  expect(h.events.filter(event => event.includes("received"))).toEqual(["init: SIGINT received, shutting down"])
  expect(h.events.filter(event => event === "poweroff")).toHaveLength(1)
})

test("the shell session can request poweroff through the Power service", async () => {
  const h = harness()
  // The shell service runs the session with the context of the services it needs.
  const poweroff = Effect.flatMap(Effect.serviceOption(Power), power =>
    Option.isSome(power) ? power.value.poweroff : Effect.die("no Power service"))
  await h.run(blockingSession(h, poweroff))
  expect(h.events).toContain("init: poweroff requested, shutting down")
  expect(h.events.slice(-3)).toEqual(["poweroff", "signals: stopping", "kernel: stopping"])
})

test("processes that ignore SIGTERM receive SIGKILL after the grace period", async () => {
  let killed = false
  const h = harness({
    childrenPending: Effect.sync(() => !killed),
    stopChildren: force => Effect.sync(() => { if (force) killed = true })
  })
  await h.run(blockingSession(h, h.send("SIGTERM")))
  const message = "processes: still running after 30 ms, sending SIGKILL"
  expect(killed).toBe(true)
  expect(h.events.indexOf(message)).toBeGreaterThan(0)
  expect(h.events.indexOf(message)).toBeLessThan(h.events.indexOf("power: powering off"))
})

test("init waits for children reaped during shutdown before powering off", async () => {
  let remaining = 3
  const h = harness({
    reapAdopted: Effect.sync(() => { remaining-- }),
    childrenPending: Effect.sync(() => remaining > 0)
  })
  await h.run(blockingSession(h, h.send("SIGTERM")))
  expect(remaining).toBeLessThanOrEqual(0)
  expect(h.events).not.toContain("SIGKILL all")
})

test("the shell restarts after EOF, a failure and a defect", async () => {
  const h = harness()
  let sessions = 0
  const session = Effect.suspend(() => {
    sessions++
    if (sessions === 1) return h.record("eof")
    if (sessions === 2) return Effect.fail(new Error("readline failed"))
    if (sessions === 3) return Effect.die(new Error("command crashed"))
    return blockingSession(h, h.send("SIGTERM"))
  })
  await h.run(session)
  expect(h.events.slice(0, 7)).toEqual([
    "eof",
    "shell: session ended",
    "shell: restarting",
    "shell: session failed: readline failed",
    "shell: restarting",
    "shell: session failed: command crashed",
    "shell: restarting"
  ])
  expect(h.events).toContain("poweroff")
})

test("the shell throttles sessions that end immediately", async () => {
  const h = harness()
  let sessions = 0
  const started = Date.now()
  const session = Effect.suspend(() => ++sessions < 3 ? Effect.void : blockingSession(h, h.send("SIGTERM")))
  await h.run(session, { respawnMillis: 40 })
  expect(Date.now() - started).toBeGreaterThanOrEqual(75)
})

test("coalesced SIGCHLD notifications trigger a bounded number of reaper sweeps", async () => {
  let sweeps = 0
  const h = harness({ reapAdopted: Effect.sync(() => { sweeps++ }) })
  const burst = Effect.gen(function* () {
    for (let i = 0; i < 10; i++) yield* h.send("SIGCHLD")
    yield* Effect.sleep(20)
    yield* h.record(`sweeps before shutdown: ${sweeps}`)
    yield* h.send("SIGTERM")
  })
  await h.run(blockingSession(h, burst))
  const before = Number(h.events.find(event => event.startsWith("sweeps"))!.split(": ")[1])
  expect(before).toBeGreaterThanOrEqual(1)
  expect(before).toBeLessThanOrEqual(2)
})

test("a reaper error is reported and does not stop supervision", async () => {
  const h = harness({ reapAdopted: Effect.fail(new ProcessError({ operation: "waitpid(7)", errno: 5 })) })
  const session = blockingSession(h, h.send("SIGCHLD").pipe(
    Effect.andThen(Effect.sleep(10)),
    Effect.andThen(h.send("SIGTERM"))
  ))
  await h.run(session)
  expect(h.events).toContain("processes: reaper: waitpid(7) failed (errno 5)")
  expect(h.events).toContain("power: powering off")
})

test("a failed poweroff is reported", async () => {
  const h = harness({ poweroff: Effect.fail(new ProcessError({ operation: "poweroff", errno: 1 })) })
  await h.run(blockingSession(h, h.send("SIGTERM")))
  expect(h.events).toContain("power: poweroff failed (errno 1)")
})

/** Starts the init graph without waiting for shutdown and returns the service table. */
const startInit = (options: InitOptions) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
  const manager = yield* makeManager(options)
  const shutdown = yield* Deferred.make<ShutdownReason>()
  const base = Context.make(ShutdownRequest, shutdown).pipe(Context.add(ServiceManager, manager.service))
  yield* manager.start(initGraph(options), base)
  yield* Effect.sleep(10)
  return yield* manager.service.list
})))

test("a failed mount blocks only the services that need it", async () => {
  const h = harness({
    mount: (filesystem, target) => filesystem === "sysfs"
      ? Effect.fail(new MountError({ filesystem, target, errno: 2 }))
      : Effect.void
  })
  const table = await startInit(h.options(blockingSession(h)))
  expect(Object.fromEntries(table.map(info => [info.name, info.status]))).toEqual({
    kernel: "running",
    signals: "running",
    power: "running",
    "mount-proc": "running",
    "mount-sys": "failed",
    "mount-dev": "running",
    procfs: "running",
    processes: "running",
    shell: "running"
  })
  expect(table.find(info => info.name === "mount-sys")!.error).toBe("mount sysfs on /sys failed (errno 2)")
  expect(h.events).toContain("mount-sys: failed to start: mount sysfs on /sys failed (errno 2)")
  expect(h.events).toContain("shell started")
})

test("without the kernel service, every service that needs it is blocked", async () => {
  const h = harness()
  const table = await startInit(h.options(blockingSession(h), { kernel: Layer.effect(Linux, Effect.fail(new Error("dlopen failed"))) }))
  const status = Object.fromEntries(table.map(info => [info.name, [info.status, info.error]]))
  expect(status["kernel"]).toEqual(["failed", "dlopen failed"])
  expect(status["signals"]).toEqual(["running", null])
  expect(status["power"]).toEqual(["blocked", "needs kernel"])
  expect(status["procfs"]).toEqual(["blocked", "needs mount-proc"])
  expect(status["shell"]).toEqual(["blocked", "needs procfs, power, processes"])
  expect(h.events).not.toContain("shell started")
})

test("a failing run restarts with backoff and gives up after the limit", async () => {
  const events: string[] = []
  let flakyRuns = 0
  const graph = ServiceGraph.make<never>()
    .add(define({
      name: "flaky",
      description: "",
      dependencies: [],
      layer: Layer.empty,
      run: Effect.suspend(() => ++flakyRuns <= 2 ? Effect.fail(new Error(`attempt ${flakyRuns}`)) : Effect.never)
    }))
    .add(define({ name: "broken", description: "", dependencies: [], layer: Layer.empty, run: Effect.die(new Error("always")) }))
  const table = await Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const manager = yield* makeManager({
      restartLimit: 3,
      restartDelayMillis: 1,
      log: (service, message) => Effect.sync(() => { events.push(`${service}: ${message}`) })
    })
    yield* manager.start(graph, Context.empty())
    yield* Effect.sleep(50)
    return yield* manager.service.list
  })))
  const flaky = table.find(info => info.name === "flaky")!
  expect([flaky.status, flaky.restarts, flaky.fiber?.startsWith("#")]).toEqual(["running", 2, true])
  const broken = table.find(info => info.name === "broken")!
  expect([broken.status, broken.restarts, broken.error]).toEqual(["failed", 3, "always"])
  expect(events.filter(event => event.startsWith("broken")).slice(0, 5)).toEqual([
    "broken: failed: always",
    "broken: failed: always",
    "broken: failed: always",
    "broken: failed: always",
    "broken: gave up after 3 restarts"
  ])
})

test("the graph rejects duplicate names, unknown dependencies and unmet requirements", () => {
  const graph = ServiceGraph.make<never>().add(define({ name: "a", description: "", dependencies: [], layer: Layer.empty }))
  expect(() => graph.add(define({ name: "a", description: "", dependencies: [], layer: Layer.empty }))).toThrow("Duplicate service: a")
  expect(() => graph.add(define({ name: "b", description: "", dependencies: ["c"], layer: Layer.empty }))).toThrow(
    "b depends on services added later or not at all: c"
  )
  const needsLinux = define({ name: "d", description: "", dependencies: [], layer: Layer.effectDiscard(Effect.gen(function* () {
    yield* Linux
  }))
  })
  // @ts-expect-error nothing in this graph provides Linux
  graph.add(needsLinux)
})
