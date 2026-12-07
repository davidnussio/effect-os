import { expect, test } from "bun:test"
import { Effect, Fiber, Layer } from "effect"
import { Linux, ProcessError } from "./linux"
import { fakeLinux } from "./linux.fake"
import { type InitPolicy, type InitSignal, Power, Signals, supervise } from "./pid1"

const fakeSignals = () => {
  let deliver: ((signal: InitSignal) => void) | undefined
  const layer = Layer.succeed(Signals, Signals.of({
    subscribe: (_signals, handler) => Effect.acquireRelease(
      Effect.sync(() => { deliver = handler }),
      () => Effect.sync(() => { deliver = undefined })
    )
  }))
  const send = (signal: InitSignal) => Effect.sync(() => {
    if (!deliver) throw new Error(`no subscription for ${signal}`)
    deliver(signal)
  })
  return { layer, send }
}

const harness = (linux: Partial<Parameters<typeof fakeLinux>[0]> = {}) => {
  const events: string[] = []
  const record = (event: string) => Effect.sync(() => { events.push(event) })
  const signals = fakeSignals()
  const policy: Partial<InitPolicy> = {
    termGraceMillis: 30,
    killGraceMillis: 30,
    pollMillis: 5,
    respawnMillis: 0,
    log: message => record(`log: ${message}`)
  }
  // Init provides Power to the session, so the session may require it.
  const run = <E, R extends Power = never>(session: Effect.Effect<void, E, R>, overrides: Partial<InitPolicy> = {}) =>
    supervise(session, { ...policy, ...overrides }).pipe(
      Effect.provide(Layer.mergeAll(
        signals.layer,
        Layer.succeed(Linux, fakeLinux({
          stopChildren: force => record(force ? "SIGKILL all" : "SIGTERM all"),
          poweroff: record("poweroff"),
          ...linux
        }))
      ))
    )
  return { events, record, send: signals.send, run }
}

// A session that blocks until init interrupts it.
const blockingSession = <R = never>(h: ReturnType<typeof harness>, onStart: Effect.Effect<void, never, R> = Effect.void) =>
  Effect.acquireRelease(h.record("shell started"), () => h.record("shell closed")).pipe(
    Effect.andThen(onStart),
    Effect.andThen(Effect.never),
    Effect.scoped
  )

test("SIGTERM closes the shell, stops processes and then powers off", async () => {
  const h = harness()
  await Effect.runPromise(h.run(blockingSession(h, h.send("SIGTERM"))))
  expect(h.events).toEqual([
    "shell started",
    "log: SIGTERM received, shutting down",
    "shell closed",
    "SIGTERM all",
    "log: powering off",
    "poweroff"
  ])
})

test("SIGINT requests the same graceful shutdown, and a repeated signal is ignored", async () => {
  const h = harness()
  const session = blockingSession(h, h.send("SIGINT").pipe(Effect.andThen(h.send("SIGTERM"))))
  await Effect.runPromise(h.run(session))
  expect(h.events.filter(event => event.includes("received"))).toEqual(["log: SIGINT received, shutting down"])
  expect(h.events.filter(event => event === "poweroff")).toHaveLength(1)
})

test("processes that ignore SIGTERM receive SIGKILL after the grace period", async () => {
  let killed = false
  const h = harness({
    childrenPending: Effect.sync(() => !killed),
    stopChildren: force => Effect.sync(() => { if (force) killed = true })
  })
  await Effect.runPromise(h.run(blockingSession(h, h.send("SIGTERM"))))
  expect(h.events.slice(-3)).toEqual([
    "log: processes still running after 30 ms, sending SIGKILL",
    "log: powering off",
    "poweroff"
  ])
  expect(killed).toBe(true)
})

test("init waits for children reaped during shutdown before powering off", async () => {
  let remaining = 3
  const h = harness({
    reapAdopted: Effect.sync(() => { remaining-- }),
    childrenPending: Effect.sync(() => remaining > 0)
  })
  await Effect.runPromise(h.run(blockingSession(h, h.send("SIGTERM"))))
  expect(remaining).toBe(0)
  expect(h.events).not.toContain("SIGKILL all")
  expect(h.events.at(-1)).toBe("poweroff")
})

test("init restarts the shell after EOF, a failure and a defect", async () => {
  const h = harness()
  let sessions = 0
  const session = Effect.suspend(() => {
    sessions++
    if (sessions === 1) return h.record("eof")
    if (sessions === 2) return Effect.fail(new Error("readline failed"))
    if (sessions === 3) return Effect.die(new Error("command crashed"))
    return blockingSession(h, h.send("SIGTERM"))
  })
  await Effect.runPromise(h.run(session))
  expect(h.events.slice(0, 7)).toEqual([
    "eof",
    "log: shell session ended",
    "log: restarting shell",
    "log: shell failed: readline failed",
    "log: restarting shell",
    "log: shell failed: command crashed",
    "log: restarting shell"
  ])
  expect(h.events.at(-1)).toBe("poweroff")
})

test("init throttles a shell that ends immediately", async () => {
  const h = harness()
  let sessions = 0
  const started = Date.now()
  const session = Effect.suspend(() => ++sessions < 3 ? Effect.void : blockingSession(h, h.send("SIGTERM")))
  await Effect.runPromise(h.run(session, { respawnMillis: 40 }))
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
  await Effect.runPromise(h.run(blockingSession(h, burst)))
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
  await Effect.runPromise(h.run(session))
  expect(h.events).toContain("log: reaper: waitpid(7) failed (errno 5)")
  expect(h.events.at(-1)).toBe("poweroff")
})

test("init keeps running when poweroff fails", async () => {
  const h = harness({ poweroff: Effect.fail(new ProcessError({ operation: "poweroff", errno: 1 })) })
  const fiber = Effect.runFork(h.run(blockingSession(h, h.send("SIGTERM"))))
  await Effect.runPromise(Effect.sleep(50))
  expect(h.events.at(-1)).toBe("log: poweroff failed (errno 1)")
  expect(fiber.pollUnsafe()).toBeUndefined()
  await Effect.runPromise(Fiber.interrupt(fiber))
})

test("the session can request poweroff through the Power service", async () => {
  const h = harness()
  const session = blockingSession(h, Effect.gen(function* () {
    const power = yield* Power
    return yield* power.poweroff
  }))
  await Effect.runPromise(h.run(session))
  expect(h.events).toEqual([
    "shell started",
    "log: poweroff requested, shutting down",
    "shell closed",
    "SIGTERM all",
    "log: powering off",
    "poweroff"
  ])
})
