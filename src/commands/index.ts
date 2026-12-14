import { Effect, Schema } from "effect"
import * as fs from "node:fs/promises"
import { join } from "node:path"
import * as Command from "../command"
import { InputError } from "../errors"
import { cat, cd, ls, pwd } from "./files"
import { fileCommands } from "./file-tools"
import { open } from "./data"
import { save } from "./save"
import { netCommands } from "./net-tools"
import { screens } from "./screens"
import { fileScreens } from "./editor"
import { fiberTree } from "./fiber-tree"
import { tour } from "./tour"
import { utilities } from "./utilities"
import { ip, mount, uname } from "./kernel"
import { free, ps, uptime } from "./proc"
import { schedule, schedules, unschedule } from "./schedules"
import { config, fibers, logs, metrics, services, traces } from "./services"
import { exec, fg, jobs, kill, pid, poweroff, run } from "./system"

const HelpEntry = Schema.Struct({ name: Schema.String, usage: Schema.String, description: Schema.String })
type HelpEntry = typeof HelpEntry.Type

const examples: Record<string, string> = {
  tree: "tree ~/projects", du: "du ~/data", df: "df ~", stat: "stat ~/README.md",
  touch: "touch ~/playground/note.txt", rm: "rm ~/playground/note.txt", head: "head -n 3 ~/logs/access.log",
  wc: "wc ~/README.md", diff: "diff ~/downloads/example.txt ~/downloads/archive.txt",
  base64: "base64 ~/welcome.txt", sha256sum: "sha256sum ~/welcome.txt", which: "which helper",
  help: "help find", man: "man open", nslookup: "nslookup localhost", cowsay: "cowsay Hello",
  fg: "fg %1", kill: "kill %1", unschedule: "unschedule tick", run: "run helper print 2",
  find: "find . | filter type = file | sort size desc | take 3",
  open: "open ~/data/users.json | filter age > 30 | select name city | take 5",
  echo: 'echo "Hello!" > ~/playground/hello.txt', ls: "ls /lib | sort size desc",
  cat: "cat ~/README.md", cd: "cd ~/website", serve: "serve 8080 &",
  curl: "curl http://localhost:8080/users.json | from-json | take 2",
  save: "ps | save ~/playground/processes.json", grep: "grep ERROR ~/logs/application.log",
  edit: "edit ~/documents/todo.txt", watch: 'watch "ps | take 5"', ping: "ping -c 2 127.0.0.1",
  ps: "ps | sort residentBytes desc | take 5", tail: "tail -f ~/logs/access.log",
  exec: "exec helper count | take 5", schedule: 'schedule tick 10s "uptime | text"',
  "reset-demo": "reset-demo", tour: "tour 1", sleep: "sleep 2s &", less: "less ~/README.md",
  cp: "cp welcome.txt playground/", mv: "mv playground/hello.txt playground/note.txt",
  ln: "ln -s ../welcome.txt playground/link", mkdir: "mkdir -p playground/a/b",
  "fiber-tree": "fiber-tree   then select a service and press k"
}
const describe = (command: Command.AnyCommand, detail: boolean) => ({
  name: command.name, usage: Command.usage(command),
  description: command.description + (detail ? `\nExample: ${examples[command.name] ?? Command.usage(command)}` : "")
})
const lookup = (name: string): Command.AnyCommand | undefined => commands.commands.find(c => c.name === name)
const unknown = (name: string) => new InputError({ command: "help", message: `unknown command: ${name}` })
const help = Command.make({
  name: "help", description: "List commands or show help for one command",
  input: Schema.Struct({ command: Schema.optionalKey(Schema.String) }), arguments: { positional: ["command"] },
  output: Schema.Array(HelpEntry), error: InputError,
  execute: ({ command }): Effect.Effect<ReadonlyArray<HelpEntry>, InputError> => Effect.suspend(() => {
    if (!command) return Effect.succeed(commands.commands.map(c => describe(c, false)))
    const match = lookup(command)
    return match ? Effect.succeed([describe(match, true)]) : Effect.fail(unknown(command))
  })
})
const man = Command.make({
  name: "man", description: "Show a command's usage, permissions and example",
  input: Schema.Struct({ command: Schema.String }), arguments: { positional: ["command"] },
  output: Schema.String, error: InputError,
  execute: ({ command }): Effect.Effect<string, InputError> => Effect.suspend(() => {
    const match = lookup(command)
    if (!match) return Effect.fail(unknown(command))
    const { usage, description } = describe(match, true)
    return Effect.succeed(`${usage}\n${description}\nCapabilities: ${match.capabilities.join(", ") || "none"}`)
  })
})
const which = Command.make({
  name: "which", description: "Locate a command or executable on PATH",
  input: man.input, arguments: man.arguments, output: Schema.String, error: InputError, capabilities: ["read-files"],
  execute: ({ command }): Effect.Effect<string, InputError> => Effect.gen(function* () {
    if (lookup(command)) return `${command} is an EffectOS command`
    for (const dir of (process.env.PATH ?? "/bin").split(":")) {
      const path = join(dir, command)
      const file = yield* Effect.option(Effect.tryPromise(() => fs.stat(path)))
      if (file._tag === "Some" && file.value.isFile() && (file.value.mode & 0o111)) return path
    }
    return yield* unknown(command)
  })
})

export const commands = Command.registry(
  ls, cd, cat, pwd, ...fileCommands, open, save,
  ps, fibers, free, uptime, uname, mount, ip, services, logs, traces, metrics, config,
  pid, run, exec, jobs, fg, kill, schedules, schedule, unschedule,
  ...netCommands, ...utilities, ...screens, fiberTree, ...fileScreens, tour, which, man, help, poweroff
)
