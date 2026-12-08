import { afterAll, beforeAll, expect, test } from "bun:test"
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { Context, Deferred, Effect, Fiber, Layer, Logger, Option } from "effect"
import { Linux, MountError, ProcessError } from "./linux"
import { FiberRegistry, makeFiberRegistry } from "./fibers"
import { fakeLinux } from "./linux.fake"
import { bufferLogger, log, LogBuffer } from "./logs"
import { boot, initGraph, type InitOptions, type InitSignal, Power, type ShutdownReason, ShutdownRequest, Signals } from "./pid1"
import { Procfs } from "./procfs"
import { Scheduler } from "./schedules"
import { TraceBuffer } from "./traces"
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

/** A sysfs with lo and eth0, as the network service and ip command read it. */
let sysfs = ""
beforeAll(async () => {
  sysfs = await mkdtemp(join(tmpdir(), "effectos-sysfs-"))
  const interfaces = { lo: ["0x9", "unknown", "00:00:00:00:00:00", "65536"], eth0: ["0x1003", "up", "52:54:00:12:34:56", "1500"] }
  for (const [name, [flags, operstate, address, mtu]] of Object.entries(interfaces)) {
    const directory = join(sysfs, "class/net", name)
    await mkdir(directory, { recursive: true })
    await Promise.all([["flags", flags], ["operstate", operstate], ["address", address], ["mtu", mtu]]
      .map(([file, text]) => writeFile(join(directory, file!), `${text}\n`)))
  }
})
afterAll(() => rm(sysfs, { recursive: true, force: true }))

const fastShutdown = "effectos.processes.termGraceSeconds=0.03 effectos.processes.killGraceSeconds=0.03 effectos.shell.respawnSeconds=0"

/** Records each log line as "service: message". */
const captureLogs = (events: Array<string>) => Logger.layer([bufferLogger(LogBuffer.of({
  entries: Effect.succeed([]),
  append: entry => { events.push(`${entry.service}: ${entry.message}`) }
}))])

const harness = (linux: LinuxOverrides = {}) => {
  const events: string[] = []
  const record = (event: string) => Effect.sync(() => { events.push(event) })
  const signals = fakeSignals()
  const options = (session: Effect.Effect<void, unknown>, overrides: Partial<InitOptions> = {}, cmdline = fastShutdown): InitOptions => ({
    kernel: Layer.succeed(Linux, fakeLinux({
      stopChildren: force => record(force ? "SIGKILL all" : "SIGTERM all"),
      poweroff: record("poweroff"),
      ...linux
    })),
    signals: signals.layer,
    procfs: Layer.succeed(Procfs, Procfs.of({ read: () => Effect.succeed(""), pids: Effect.succeed([]) })),
    sysfs,
    session,
    readConfig: Effect.succeed({ cmdline, file: "" }),
    pollMillis: 5,
    restartLimit: 2,
    restartDelayMillis: 1,
    logCapacity: 100,
    traceCapacity: 100,
    runCommand: line => Effect.succeed(`ran ${line}\n`),
    ...overrides
  })
  const run = (session: Effect.Effect<void, unknown>, overrides: Partial<InitOptions> = {}, cmdline = fastShutdown) =>
    Effect.runPromise(boot(options(session, overrides, cmdline)).pipe(Effect.provide(captureLogs(events))))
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
    "network: eth0 up",
    "shell started",
    "init: SIGTERM received, shutting down",
    "shell: stopping",
    "shell closed",
    "scheduler: stopping",
    "processes: stopping",
    "SIGTERM all",
    "procfs: stopping",
    "network: stopping",
    "network: eth0 down",
    "config: stopping",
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
  const message = "processes: still running after 0.03 s, sending SIGKILL"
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
  expect(h.events.slice(1, 8)).toEqual([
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
  await h.run(session, {}, "effectos.shell.respawnSeconds=0.04")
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
const startInit = (options: InitOptions, events: Array<string>) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
  const manager = yield* makeManager(options)
  const shutdown = yield* Deferred.make<ShutdownReason>()
  const base = Context.make(ShutdownRequest, shutdown).pipe(Context.add(ServiceManager, manager.service))
  yield* manager.start(initGraph(options), base)
  yield* Effect.sleep(10)
  return yield* manager.service.list
})).pipe(Effect.provide(captureLogs(events))))

test("a failed mount blocks only the services that need it", async () => {
  const h = harness({
    mount: (filesystem, target) => filesystem === "sysfs"
      ? Effect.fail(new MountError({ filesystem, target, errno: 2 }))
      : Effect.void
  })
  const table = await startInit(h.options(blockingSession(h)), h.events)
  expect(Object.fromEntries(table.map(info => [info.name, info.status]))).toEqual({
    kernel: "running",
    signals: "running",
    power: "running",
    "mount-proc": "running",
    "mount-sys": "failed",
    "mount-dev": "running",
    config: "running",
    network: "blocked",
    procfs: "running",
    processes: "running",
    scheduler: "running",
    shell: "running"
  })
  expect(table.find(info => info.name === "mount-sys")!.error).toBe("mount sysfs on /sys failed (errno 2)")
  expect(h.events).toContain("mount-sys: failed to start: mount sysfs on /sys failed (errno 2)")
  expect(h.events).toContain("shell started")
})

test("without the kernel service, every service that needs it is blocked", async () => {
  const h = harness()
  const table = await startInit(h.options(blockingSession(h), { kernel: Layer.effect(Linux, Effect.fail(new Error("dlopen failed"))) }), h.events)
  const status = Object.fromEntries(table.map(info => [info.name, [info.status, info.error]]))
  expect(status["kernel"]).toEqual(["failed", "dlopen failed"])
  expect(status["signals"]).toEqual(["running", null])
  expect(status["power"]).toEqual(["blocked", "needs kernel"])
  expect(status["procfs"]).toEqual(["blocked", "needs mount-proc"])
  expect(status["shell"]).toEqual(["blocked", "needs config, procfs, power, processes"])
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
    const manager = yield* makeManager({ restartLimit: 3, restartDelayMillis: 1 })
    yield* manager.start(graph, Context.empty())
    yield* Effect.sleep(50)
    return yield* manager.service.list
  })).pipe(Effect.provide(captureLogs(events))))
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
  const runNeedsLinux = define({ name: "e", description: "", dependencies: [], layer: Layer.empty, run: Effect.asVoid(Effect.gen(function* () {
    yield* Linux
  })) })
  // @ts-expect-error the run effect needs Linux too
  graph.add(runNeedsLinux)
})

test("the file's settings reach the services, and every log line reaches the buffer", async () => {
  const h = harness({ childrenPending: Effect.succeed(true) })
  let buffered: ReadonlyArray<string> = []
  // The shell's session sees the LogBuffer that boot fills.
  const session = blockingSession(h, Effect.gen(function* () {
    yield* log("test", "from the session", "Warn")
    const buffer = yield* Effect.serviceOption(LogBuffer)
    if (Option.isSome(buffer)) buffered = (yield* buffer.value.entries).map(entry => `${entry.level} ${entry.service}: ${entry.message}`)
    yield* h.send("SIGTERM")
  }))
  await Effect.runPromise(boot({ ...h.options(session), readConfig: Effect.succeed({ cmdline: "", file: "processes.termGraceSeconds = 0.02\nprocesses.killGraceSeconds = 0.01\n" }) }).pipe(
    Effect.provide(Logger.layer([bufferLogger(LogBuffer.of({ entries: Effect.succeed([]), append: entry => { h.events.push(`${entry.service}: ${entry.message}`) } }))]))
  ))
  expect(h.events).toContain("processes: still running after 0.02 s, sending SIGKILL")
  expect(buffered).toEqual(["Info network: eth0 up", "Warn test: from the session"])
})

test("service runs are listed as fibers that kill cannot interrupt", async () => {
  const h = harness()
  let listed: ReadonlyArray<string> = []
  let refused = ""
  const session = blockingSession(h, Effect.gen(function* () {
    const registry = yield* Effect.serviceOption(FiberRegistry)
    if (Option.isNone(registry)) return
    const fibers = yield* registry.value.list
    listed = fibers.map(fiber => `${fiber.name} ${fiber.owner} ${fiber.id.startsWith("#")}`)
    refused = yield* registry.value.interrupt(fibers[0]!.id).pipe(
      Effect.match({ onFailure: error => error.message, onSuccess: () => "interrupted" })
    )
    yield* h.send("SIGTERM")
  }))
  await h.run(session)
  expect(listed).toEqual(["processes service true", "shell service true"])
  expect(refused).toMatch(/^#\d+ runs the processes service, which the service manager stops$/)
})

test("a job's fiber can be interrupted and leaves the registry when it ends", async () => {
  const registry = makeFiberRegistry()
  const result = await Effect.runPromise(Effect.gen(function* () {
    const fiber = yield* Effect.forkChild(Effect.never)
    const id = yield* registry.register("sleep", "job", fiber)
    const before = (yield* registry.list).map(info => info.id)
    yield* registry.interrupt(id)
    yield* Fiber.await(fiber)
    return { id, before, after: yield* registry.list, missing: yield* Effect.flip(registry.interrupt(id)) }
  }))
  expect(result.before).toEqual([result.id])
  expect(result.after).toEqual([])
  expect(result.missing.message).toBe(`no fiber ${result.id}`)
})

test("schedules declared in the file run through init's command runner and are traced", async () => {
  const h = harness()
  let schedules: ReadonlyArray<{ name: string; runs: number; output: string }> = []
  let spans: ReadonlyArray<string> = []
  const session = blockingSession(h, Effect.gen(function* () {
    const scheduler = yield* Effect.serviceOption(Scheduler)
    const traces = yield* Effect.serviceOption(TraceBuffer)
    if (Option.isNone(scheduler) || Option.isNone(traces)) return yield* h.send("SIGTERM")
    while ((yield* scheduler.value.list).every(info => info.runs < 2)) yield* Effect.sleep(5)
    schedules = yield* scheduler.value.list
    spans = (yield* traces.value.spans).map(span => span.name)
    yield* h.send("SIGTERM")
  }))
  const file = "schedule.tick = 20ms uptime | text\n"
  await Effect.runPromise(boot({ ...h.options(session), readConfig: Effect.succeed({ cmdline: fastShutdown, file }) }).pipe(
    Effect.provide(captureLogs(h.events))
  ))
  expect(schedules).toMatchObject([{ name: "tick", source: "config", output: "ran uptime | text\n" }])
  expect(spans).toContain("schedule tick")
  expect(h.events).not.toContain("config: unknown setting schedule.tick")
  expect(h.events.indexOf("scheduler: stopping")).toBeLessThan(h.events.indexOf("processes: stopping"))
})
