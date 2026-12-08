import { expect, test } from "bun:test"
import { Context, DateTime, Effect, Exit, Layer, Logger, Scope } from "effect"
import { FiberRegistry, makeFiberRegistry } from "./fibers"
import { bufferLogger, LogBuffer } from "./logs"
import { parseDeclaration, parseWhen, Scheduler } from "./schedules"

const waitUntil = async (condition: () => boolean, millis = 2000) => {
  const deadline = Date.now() + millis
  while (!condition() && Date.now() < deadline) await Bun.sleep(5)
  return condition()
}

test("an interval or a cron expression says when a schedule runs", async () => {
  const parse = (when: string) => Effect.runPromise(Effect.exit(parseWhen("t", when)))
  for (const when of ["30s", "5m", "1h", "1d", "250ms", "0 3 * * *", "*/10 * * * * *"]) {
    expect(Exit.isSuccess(await parse(when))).toBe(true)
  }
  expect(await Effect.runPromise(Effect.flip(parseWhen("t", "0s")))).toMatchObject({ message: "the interval must be longer than zero" })
  expect((await Effect.runPromise(Effect.flip(parseWhen("t", "often")))).message).toContain("neither an interval")
})

test("a declaration is the time, then the command; a cron expression is quoted", async () => {
  const parse = (text: string) => Effect.runPromise(parseDeclaration("t", text))
  expect(await parse("10s uptime | text")).toEqual({ when: "10s", command: "uptime | text" })
  expect(await parse(`"0 3 * * *" ls /`)).toEqual({ when: "0 3 * * *", command: "ls /" })
  expect((await Effect.runPromise(Effect.flip(parseDeclaration("t", "10s")))).message).toContain("expected")
})

/** A scheduler whose commands are recorded instead of run; `fail` makes a command fail. */
const start = async (declared: Record<string, string> = {}) => {
  const ran: Array<string> = []
  const logs: Array<string> = []
  const fibers = makeFiberRegistry()
  const scope = Effect.runSync(Scope.make())
  const run = (line: string) => line === "fail"
    ? Effect.fail(new Error("it failed"))
    : Effect.sync(() => { ran.push(line); return `ran ${line}\n` })
  const context = await Effect.runPromise(Layer.buildWithScope(Scheduler.layer(run, declared), scope).pipe(
    Effect.provideService(FiberRegistry, fibers),
    Effect.provide(Logger.layer([bufferLogger(LogBuffer.of({
      entries: Effect.succeed([]),
      append: entry => { logs.push(`${entry.service}: ${entry.message}`) }
    }))]))
  ))
  const scheduler = Context.get(context, Scheduler)
  const call = <A, E>(effect: Effect.Effect<A, E>) => Effect.runPromise(effect)
  return { ran, logs, fibers, scheduler, call, close: () => Effect.runPromise(Scope.close(scope, Exit.void)) }
}

test("a schedule waits for its first interval, then runs its command each time", async () => {
  const s = await start()
  const info = await s.call(s.scheduler.add("tick", "40ms", "uptime | text"))
  expect(info).toMatchObject({ name: "tick", when: "40ms", command: "uptime | text", source: "shell", runs: 0, lastRun: null })
  expect(s.ran).toEqual([])
  expect(await waitUntil(() => s.ran.length >= 2)).toBe(true)
  const [listed] = await s.call(s.scheduler.list)
  expect(listed).toMatchObject({ name: "tick", lastStatus: "ok", failures: 0, output: "ran uptime | text\n" })
  expect(listed!.runs).toBeGreaterThanOrEqual(2)
  expect(listed!.nextRun).not.toBeNull()
  await s.close()
})

test("a failed run is counted and logged, and the schedule keeps running", async () => {
  const s = await start()
  await s.call(s.scheduler.add("broken", "20ms", "fail"))
  expect(await waitUntil(() => s.logs.filter(line => line === "scheduler: broken failed: it failed").length >= 2)).toBe(true)
  const [info] = await s.call(s.scheduler.list)
  expect(info).toMatchObject({ lastStatus: "failed", output: "it failed\n" })
  expect(info!.failures).toBe(info!.runs)
  await s.close()
})

test("unschedule stops a schedule; its fiber is listed until then and cannot be killed", async () => {
  const s = await start()
  const info = await s.call(s.scheduler.add("tick", "20ms", "uptime"))
  expect(await s.call(s.fibers.list)).toMatchObject([{ id: info.fiber, name: "schedule tick", owner: "schedule" }])
  expect((await s.call(Effect.flip(s.fibers.interrupt(info.fiber)))).message).toBe(`${info.fiber} runs the schedule tick; cancel it with unschedule tick`)
  expect(await waitUntil(() => s.ran.length >= 1)).toBe(true)
  await s.call(s.scheduler.cancel("tick"))
  const count = s.ran.length
  await Bun.sleep(80)
  expect(s.ran.length).toBe(count)
  expect(await s.call(s.scheduler.list)).toEqual([])
  expect(await s.call(s.fibers.list)).toEqual([])
  expect((await s.call(Effect.flip(s.scheduler.cancel("tick")))).message).toBe("no schedule tick")
  await s.close()
})

test("names are unique and simple", async () => {
  const s = await start()
  await s.call(s.scheduler.add("tick", "1h", "uptime"))
  expect((await s.call(Effect.flip(s.scheduler.add("tick", "1h", "uptime")))).message).toBe("tick is already scheduled")
  expect((await s.call(Effect.flip(s.scheduler.add("a b", "1h", "uptime")))).message).toBe("a name has letters, digits, - and _")
  await s.close()
})

test("declared schedules start with the scheduler; an invalid one is reported and skipped", async () => {
  const s = await start({ heartbeat: "20ms uptime | text", nightly: `"0 3 * * *" ls /`, bad: "sometimes uptime" })
  expect((await s.call(s.scheduler.list)).map(info => [info.name, info.when, info.source])).toEqual([
    ["heartbeat", "20ms", "config"],
    ["nightly", "0 3 * * *", "config"]
  ])
  expect(s.logs).toContain(`scheduler: schedule.bad: "sometimes" is neither an interval such as 30s or 5m nor a cron expression such as "0 3 * * *"`)
  const nightlyInfo = () => Effect.runSync(s.scheduler.list).find(info => info.name === "nightly")!
  expect(await waitUntil(() => nightlyInfo().nextRun !== null)).toBe(true)
  const nightly = nightlyInfo()
  // The next 03:00 UTC is less than a day away.
  const next = DateTime.toEpochMillis(nightly.nextRun!)
  expect(next - Date.now()).toBeGreaterThan(0)
  expect(next - Date.now()).toBeLessThanOrEqual(86_400_000)
  await s.close()
})

test("closing the scheduler interrupts its schedules", async () => {
  const s = await start()
  const info = await s.call(s.scheduler.add("tick", "10ms", "uptime"))
  await s.close()
  const count = s.ran.length
  await Bun.sleep(50)
  expect(s.ran.length).toBe(count)
  expect(await s.call(s.fibers.list)).toEqual([])
  expect(info.fiber).toMatch(/^#\d+$/)
})
