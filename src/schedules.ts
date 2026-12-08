import { Cause, Clock, Context, Cron, DateTime, Duration, Effect, Exit, Fiber, Layer, Option, Result, Schedule, Schema } from "effect"
import { FiberRegistry } from "./fibers"
import { log } from "./logs"

/**
 * Recurring work, in place of cron. A schedule runs a shell command line on
 * an Effect Schedule: a fixed interval such as `30s`, or a cron expression
 * such as `0 3 * * *`. Each schedule is a fiber in the scheduler's scope, so
 * shutdown interrupts it like any other service.
 */

export const ScheduleSource = Schema.Literals(["config", "shell"])
export const RunStatus = Schema.Literals(["ok", "failed"])

export const ScheduleInfo = Schema.Struct({
  name: Schema.String,
  when: Schema.String,
  command: Schema.String,
  source: ScheduleSource,
  fiber: Schema.String,
  runs: Schema.Int,
  failures: Schema.Int,
  lastRun: Schema.NullOr(Schema.DateTimeUtcFromString),
  lastStatus: Schema.NullOr(RunStatus),
  nextRun: Schema.NullOr(Schema.DateTimeUtcFromString),
  /** The last run's output, or its error. */
  output: Schema.String
})
export type ScheduleInfo = typeof ScheduleInfo.Type

export class ScheduleError extends Schema.TaggedError<ScheduleError>()("ScheduleError", {
  name: Schema.String,
  message: Schema.String
}) {}

const units: Record<string, number> = { ms: 1, s: 1000, m: 60_000, h: 3_600_000, d: 86_400_000 }
const intervalPattern = /^(\d+(?:\.\d+)?)(ms|s|m|h|d)$/

/**
 * `30s`, `5m`, `1h` and `1d` repeat at a fixed interval; five or six fields
 * are a cron expression in UTC. The first run waits for the first interval
 * or the first matching time.
 */
// A parsed cron expression cannot fail, but its schedule still declares the parse error.
export const parseWhen = (name: string, when: string): Effect.Effect<Schedule.Schedule<unknown, unknown, Cron.CronParseError>, ScheduleError> => {
  const interval = intervalPattern.exec(when.trim())
  if (interval) {
    const millis = Number(interval[1]) * units[interval[2]!]!
    return millis > 0
      ? Effect.succeed(Schedule.fixed(Duration.millis(millis)))
      : Effect.fail(new ScheduleError({ name, message: "the interval must be longer than zero" }))
  }
  const cron = Cron.parse(when, "UTC")
  return Result.isSuccess(cron)
    ? Effect.succeed(Schedule.cron(cron.success))
    : Effect.fail(new ScheduleError({ name, message: `"${when}" is neither an interval such as 30s or 5m nor a cron expression such as "0 3 * * *"` }))
}

/** Splits `<when> <command>` from the config file. A cron expression goes in quotes. */
export const parseDeclaration = (name: string, text: string): Effect.Effect<{ when: string; command: string }, ScheduleError> => {
  const trimmed = text.trim()
  const quote = trimmed[0] === "\"" || trimmed[0] === "'" ? trimmed[0] : undefined
  const end = quote ? trimmed.indexOf(quote, 1) : trimmed.search(/\s/)
  if (end <= 0) {
    return Effect.fail(new ScheduleError({ name, message: `expected "<when> <command>", got "${trimmed}"` }))
  }
  const when = quote ? trimmed.slice(1, end) : trimmed.slice(0, end)
  const command = trimmed.slice(end + 1).trim()
  return command === ""
    ? Effect.fail(new ScheduleError({ name, message: "the command is missing" }))
    : Effect.succeed({ when, command })
}

const namePattern = /^[A-Za-z0-9][A-Za-z0-9_-]*$/
// Keeps `schedules` readable when a command prints a lot.
const outputLimit = 2000

const describe = (cause: Cause.Cause<unknown>) => {
  const error = Cause.squash(cause)
  return error instanceof Error ? error.message : String(error)
}

export class Scheduler extends Context.Service<Scheduler, {
  readonly add: (name: string, when: string, command: string) => Effect.Effect<ScheduleInfo, ScheduleError>
  readonly list: Effect.Effect<ReadonlyArray<ScheduleInfo>>
  /** Interrupts the schedule, including a run in progress, and forgets it. */
  readonly cancel: (name: string) => Effect.Effect<void, ScheduleError>
}>()("effect-os/Scheduler") {
  /**
   * `run` executes a command line, as the shell would, and returns its
   * rendered output. `declared` maps names to `<when> <command>`.
   */
  static readonly layer = (
    run: (line: string) => Effect.Effect<string, unknown>,
    declared: Readonly<Record<string, string>> = {}
  ) => Layer.effect(Scheduler, Effect.gen(function* () {
    const scope = yield* Effect.scope
    const registry = yield* Effect.serviceOption(FiberRegistry)
    // Schedules run in the scheduler's context, whoever added them.
    const context = yield* Effect.context<never>()
    const entries = new Map<string, { info: ScheduleInfo; readonly cancel: Effect.Effect<void> }>()

    const start = (source: ScheduleInfo["source"]) => (name: string, when: string, command: string) => Effect.gen(function* () {
      if (!namePattern.test(name)) {
        return yield* new ScheduleError({ name, message: "a name has letters, digits, - and _" })
      }
      if (entries.has(name)) return yield* new ScheduleError({ name, message: `${name} is already scheduled` })
      const schedule = yield* parseWhen(name, when)
      const entry = {
        info: {
          name, when, command, source, fiber: "", runs: 0, failures: 0,
          lastRun: null, lastStatus: null, nextRun: null, output: ""
        } as ScheduleInfo,
        cancel: Effect.void as Effect.Effect<void>
      }
      const update = (changes: Partial<ScheduleInfo>) => Effect.sync(() => {
        entry.info = { ...entry.info, ...changes }
      })

      const once = Effect.gen(function* () {
        const started = DateTime.makeUnsafe(yield* Clock.currentTimeMillis)
        yield* update({ nextRun: null })
        const exit = yield* Effect.exit(run(command))
        const failed = Exit.isFailure(exit)
        const output = Exit.isSuccess(exit) ? exit.value : `${describe(exit.cause)}\n`
        yield* update({
          runs: entry.info.runs + 1,
          failures: entry.info.failures + (failed ? 1 : 0),
          lastRun: started,
          lastStatus: failed ? "failed" : "ok",
          output: output.length > outputLimit ? `…${output.slice(-outputLimit)}` : output
        })
        if (failed) yield* log("scheduler", `${name} failed: ${output.trim()}`, "Warn")
      }).pipe(Effect.withSpan(`schedule ${name}`))

      // The schedule reports each delay, which gives the next run time.
      const timed = schedule.pipe(Schedule.modifyDelay(metadata => update({
        nextRun: DateTime.makeUnsafe(metadata.now + Duration.toMillis(metadata.duration))
      }).pipe(Effect.as(metadata.duration))))

      const fiber = yield* once.pipe(
        Effect.schedule(timed),
        Effect.provideContext(context),
        Effect.forkIn(scope)
      )
      yield* update({ fiber: `#${fiber.id}` })
      entry.cancel = Fiber.interrupt(fiber)
      entries.set(name, entry)
      fiber.addObserver(() => { entries.delete(name) })
      if (Option.isSome(registry)) yield* registry.value.register(`schedule ${name}`, "schedule", fiber)
      return entry.info
    })

    for (const [name, text] of Object.entries(declared).sort(([a], [b]) => a < b ? -1 : 1)) {
      yield* parseDeclaration(name, text).pipe(
        Effect.flatMap(({ when, command }) => start("config")(name, when, command)),
        Effect.catch(error => log("scheduler", `schedule.${name}: ${error.message}`, "Warn"))
      )
    }

    return Scheduler.of({
      add: start("shell"),
      list: Effect.sync(() => [...entries.values()].map(entry => entry.info)),
      cancel: name => Effect.gen(function* () {
        const entry = entries.get(name)
        if (entry === undefined) return yield* new ScheduleError({ name, message: `no schedule ${name}` })
        entries.delete(name)
        yield* entry.cancel
      })
    })
  }))
}
