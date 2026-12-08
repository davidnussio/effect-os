import { Effect, Schema } from "effect"
import * as Command from "../command"
import { cat, cd, ls, pwd } from "./files"
import { ip, mount, uname } from "./kernel"
import { free, ps, uptime } from "./proc"
import { schedule, schedules, unschedule } from "./schedules"
import { config, fibers, logs, metrics, services, traces } from "./services"
import { exec, fg, jobs, kill, pid, poweroff, run } from "./system"

const HelpEntry = Schema.Struct({ name: Schema.String, usage: Schema.String, description: Schema.String })
type HelpEntry = typeof HelpEntry.Type

const help = Command.make({
  name: "help",
  description: "List the available commands",
  input: Command.NoInput,
  output: Schema.Array(HelpEntry),
  error: Schema.Never,
  // The annotation breaks the cycle between help and the registry that lists it.
  execute: (): Effect.Effect<ReadonlyArray<HelpEntry>> => Effect.sync(() => commands.commands.map(command => ({
    name: command.name,
    usage: Command.usage(command),
    description: command.description
  })))
})

export const commands = Command.registry(
  ls, cd, cat, pwd,
  ps, fibers, free, uptime, uname, mount, ip, services, logs, traces, metrics, config,
  pid, run, exec, jobs, fg, kill, schedules, schedule, unschedule, help, poweroff
)
