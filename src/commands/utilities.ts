import { Effect, Option, Schema } from "effect"
import * as fs from "node:fs/promises"
import * as Command from "../command"
import { attempt, FileSystemError, InputError } from "../errors"
import { Power } from "../pid1"
import { home, seed } from "../playground"
import { Session } from "../session"
import { uname } from "./kernel"
import { free, uptime } from "./proc"
import { fibers, services } from "./services"
import { PowerError } from "./system"

const text = <const Name extends string>(name: Name, description: string, read: () => string,
  capabilities: Command.Capability[] = []) => Command.make({
  name, description, capabilities, input: Command.NoInput, output: Schema.String, error: Schema.Never,
  execute: () => Effect.sync(read)
})

const reboot = Command.make({
  name: "reboot", description: "Shut down services and reboot the guest",
  input: Command.NoInput, output: Schema.Void, error: PowerError, capabilities: ["power"],
  execute: () => Effect.gen(function* () {
    const power = yield* Effect.serviceOption(Power)
    if (Option.isNone(power)) return yield* new PowerError({ message: "reboot is only available in PID 1" })
    return yield* power.value.reboot
  })
})

const history = Command.make({
  name: "history", description: "List the last 200 commands in this session",
  input: Command.NoInput, output: Schema.Array(Schema.Struct({ index: Schema.Int, line: Schema.String })),
  error: Schema.Never, capabilities: ["terminal"],
  execute: () => Effect.map(Session, session => session.history.map((line, i) => ({ index: i + 1, line })))
})

const sleep = Command.make({
  name: "sleep", description: "Wait for a duration such as 2, 500ms, 5s or 1m",
  input: Schema.Struct({ duration: Schema.String }), arguments: { positional: ["duration"] },
  error: InputError, output: Schema.Void,
  execute: ({ duration }) => {
    const match = /^(\d+(?:\.\d+)?)(ms|s|m|h)?$/.exec(duration)
    const ms = match && Number(match[1]) * ({ ms: 1, s: 1000, m: 60000, h: 3600000 }[match[2] ?? "s"] ?? 1000)
    return ms !== null && ms <= 2147483647 ? Effect.sleep(ms)
      : Effect.fail(new InputError({ command: "sleep", message: "expected a duration such as 2s" }))
  }
})

const reset = Command.make({
  name: "reset-demo", description: "Restore original sample files in ~/ without deleting other files",
  input: Command.NoInput, output: Schema.String, error: FileSystemError, capabilities: ["write-files"],
  execute: () => attempt(home, async () => {
    if (process.pid !== 1 || !(await fs.lstat("/home")).isDirectory()) throw new Error("Only available in the guest")
    await seed(home)
    return "Restored the original examples in /home/user."
  })
})

const uid = () => process.getuid?.() ?? 0
const username = () => uid() === 0 ? "root" : process.env.USER ?? String(uid())
const id = Command.make({
  name: "id", description: "Show numeric user and group IDs",
  input: Command.NoInput, output: Schema.Struct({ uid: Schema.Int, gid: Schema.Int, user: Schema.String }),
  error: Schema.Never, capabilities: ["read-system"],
  execute: () => Effect.sync(() => ({ uid: uid(), gid: process.getgid?.() ?? 0, user: username() }))
})
const env = Command.make({
  name: "env", description: "List process environment variables",
  input: Command.NoInput, output: Schema.Array(Schema.Struct({ name: Schema.String, value: Schema.String })),
  error: Schema.Never, capabilities: ["terminal", "read-system"],
  execute: () => Effect.sync(() => Object.keys(process.env).sort().map(name => ({ name, value: process.env[name] ?? "" })))
})

const hostname = Command.make({
  name: "hostname", description: "Show the kernel host name",
  input: Command.NoInput, output: Schema.String, error: uname.error, capabilities: ["read-system"],
  execute: () => Effect.map(uname.execute({}), kernel => kernel.nodename)
})

const fortunes = [
  "A pipeline is only as good as its first row.",
  "The treasure is hidden in plain sight. Try find .",
  "Every reboot is a clean slate.",
  "Today is a good day to interrupt a fiber."
]
const cowsay = Command.make({
  name: "cowsay", description: "Let a cow deliver your message",
  input: Schema.Struct({ words: Schema.Array(Schema.String) }), arguments: { rest: "words" },
  error: Schema.Never, output: Schema.String,
  execute: ({ words }) => {
    const line = words.join(" ") || "Moo!"
    const border = "-".repeat(line.length + 2)
    return Effect.succeed(` ${border}\n< ${line} >\n ${border}\n        \\   ^__^\n         \\  (oo)\\_______\n            (__)\\       )\\/\\\n                ||----w |\n                ||     ||`)
  }
})

export const calendar = (date: Date) => {
  const month = date.getUTCMonth(), year = date.getUTCFullYear()
  const offset = (new Date(Date.UTC(year, month, 1)).getUTCDay() + 6) % 7
  const length = new Date(Date.UTC(year, month + 1, 0)).getUTCDate()
  const cells = Array.from({ length: offset + length }, (_, i) => i < offset ? "  " : String(i - offset + 1).padStart(2))
  const lines = [date.toISOString().slice(0, 7), "Mo Tu We Th Fr Sa Su"]
  while (cells.length) lines.push(cells.splice(0, 7).join(" "))
  return lines.join("\n")
}

const benchmark = Command.make({
  name: "benchmark", description: "Time 500,000 integer mixing steps in the guest",
  input: Command.NoInput, output: Schema.Struct({ iterations: Schema.Int, milliseconds: Schema.Number, checksum: Schema.Int }),
  error: Schema.Never,
  execute: () => Effect.sync(() => {
    const start = performance.now()
    let value = 1
    for (let i = 0; i < 500000; i++) value = Math.imul(value ^ i, 16777619)
    return { iterations: 500000, milliseconds: performance.now() - start, checksum: value }
  })
})

export const runtimeName = () => `Bun ${Bun.version}`

const elapsed = (seconds: number) => {
  const s = Math.floor(seconds)
  if (s < 60) return `${s} second${s === 1 ? "" : "s"}`
  const m = Math.floor(s / 60)
  return m < 60 ? `${m} min ${s % 60} s` : `${Math.floor(m / 60)} h ${m % 60} min`
}

// NAME and VERSION as build.sh wrote them into the image.
const osRelease = Effect.tryPromise(() => fs.readFile("/etc/os-release", "utf8")).pipe(
  Effect.map(text => {
    const value = (key: string) => new RegExp(`^${key}="?([^"\n]*)"?$`, "m").exec(text)?.[1]
    return [value("NAME") ?? "EffectOS", value("VERSION")].filter(Boolean).join(" ")
  }),
  Effect.catch(() => Effect.succeed("EffectOS"))
)

// Every value is read from the running guest. A row whose source is missing,
// such as procfs on a development host, is left out.
export const fastfetch = Command.make({
  name: "fastfetch", description: "Show the logo with the guest's kernel, runtime and live resource usage",
  input: Command.NoInput, output: Schema.String, error: Schema.Never, capabilities: ["read-system"],
  execute: () => Effect.gen(function* () {
    const kernel = Option.getOrUndefined(yield* Effect.option(uname.execute({})))
    const memory = Option.getOrUndefined(yield* Effect.option(free.execute({})))
    const time = Option.getOrUndefined(yield* Effect.option(uptime.execute({})))
    const tasks = Option.getOrUndefined(yield* Effect.option(fibers.execute({})))
    const units = Option.getOrUndefined(yield* Effect.option(services.execute({})))
    const mib = (n: number) => `${Math.round(n / 1048576)} MiB`
    const title = `${username()}@${kernel?.nodename ?? "effectos"}`
    const rows: Array<[string, string | undefined]> = [
      ["OS", yield* osRelease],
      ["Kernel", kernel ? `${kernel.sysname} ${kernel.release}` : process.platform],
      ["Arch", kernel?.machine ?? process.arch],
      ["Shell", "Effect Shell"],
      ["Runtime", runtimeName()],
      ["Init", process.pid === 1 ? "TypeScript + Effect" : undefined],
      ["Uptime", time && elapsed(time.uptimeSeconds)],
      ["Memory", memory && `${mib(memory.usedBytes)} / ${mib(memory.totalBytes)}`],
      ["Fibers", tasks && String(tasks.length)],
      ["Services", units && `${units.filter(s => s.status === "running").length} running`]
    ]
    const info = [
      `\x1b[96m${title}\x1b[0m`, "─".repeat(title.length),
      ...rows.flatMap(([label, value]) => value ? [`\x1b[96m${label.padEnd(10)}\x1b[0m${value}`] : []),
      "", Array.from({ length: 8 }, (_, n) => `\x1b[${90 + n}m██\x1b[0m`).join(" ")
    ]
    const logo = ["    █████████", "  ██", " ██  ███████", " ██", " ██  ███████", "  ██", "    █████████"]
    return info.map((line, i) =>
      ((logo[i] ? `\x1b[96m${logo[i].padEnd(17)}\x1b[0m` : " ".repeat(17)) + line).trimEnd()).join("\n")
  })
})

export const utilities = [
  text("clear", "Clear the screen", () => "\x1b[2J\x1b[H", ["terminal"]), history, reboot, reset,
  text("date", "Show UTC date and time", () => new Date().toISOString(), ["read-system"]),
  text("whoami", "Show the effective user", username, ["read-system"]), id, env, hostname, sleep,
  fastfetch, benchmark, cowsay, text("cal", "Show the current month (UTC)", () => calendar(new Date())),
  text("fortune", "Print a random fortune", () => fortunes[Math.floor(Math.random() * fortunes.length)]!),
  text("colors", "Show the 16 ANSI terminal colors", () => [40, 100].map(base =>
    Array.from({ length: 8 }, (_, n) => `\x1b[${base+n}m     \x1b[0m`).join(" ")).join("\n"), ["terminal"])
] as const
