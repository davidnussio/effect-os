import { Effect, Option, Schema } from "effect"
import * as Command from "../command"
import { ScheduleError, ScheduleInfo, Scheduler } from "../schedules"
import { ServiceUnavailableError } from "./kernel"

const scheduler = Effect.gen(function* () {
  const scheduler = yield* Effect.serviceOption(Scheduler)
  if (Option.isNone(scheduler)) {
    return yield* new ServiceUnavailableError({ service: "Scheduler", message: "schedules run only in PID 1" })
  }
  return scheduler.value
})

/** Quotes a word again where the shell would otherwise split it. */
const quote = (word: string) =>
  /^[^\s|&'"]+$/.test(word) ? word : word.includes("\"") ? `'${word}'` : `"${word}"`

export const schedules = Command.make({
  name: "schedules",
  description: "List recurring commands with their last and next run",
  input: Command.NoInput,
  output: Schema.Array(ScheduleInfo),
  error: ServiceUnavailableError,
  capabilities: ["read-system"],
  execute: () => Effect.flatMap(scheduler, scheduler => scheduler.list)
})

export const schedule = Command.make({
  name: "schedule",
  description: "Run a command line every interval (30s, 5m, 1h) or on a cron expression (\"0 3 * * *\", UTC); quote a pipeline",
  input: Schema.Struct({
    name: Schema.String,
    when: Schema.String,
    command: Schema.NonEmptyArray(Schema.String)
  }),
  output: ScheduleInfo,
  error: Schema.Union([ScheduleError, ServiceUnavailableError]),
  arguments: { positional: ["name", "when"], rest: "command" },
  // The scheduled command runs later with every capability of the shell.
  capabilities: Command.allCapabilities,
  execute: ({ name, when, command }) => Effect.flatMap(scheduler, scheduler =>
    scheduler.add(name, when, command.length === 1 ? command[0] : command.map(quote).join(" ")))
})

export const unschedule = Command.make({
  name: "unschedule",
  description: "Cancel a recurring command, including a run in progress",
  input: Schema.Struct({ name: Schema.String }),
  output: Schema.Void,
  error: Schema.Union([ScheduleError, ServiceUnavailableError]),
  arguments: { positional: ["name"] },
  capabilities: ["control-processes"],
  execute: ({ name }) => Effect.flatMap(scheduler, scheduler => scheduler.cancel(name))
})
