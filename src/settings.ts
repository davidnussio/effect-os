import { Config, ConfigProvider, Context, Effect, Schema } from "effect"
import { log } from "./logs"

/**
 * Settings of PID 1, read with Effect Config. Values come from
 * `/etc/effectos.conf` (`processes.termGraceSeconds = 5`) and from the
 * kernel command line (`effectos.processes.termGraceSeconds=5`); the command
 * line wins. `#` starts a comment in the file, so a scheduled command
 * cannot contain one. Units are part of the names, because the command line cannot
 * hold values with spaces such as "5 seconds".
 */

const seconds = (name: string, fallback: number) =>
  Config.Finite(name).pipe(Config.withDefault(fallback))

export const SettingsConfig = Config.all({
  processes: Config.all({
    /** Time between SIGTERM and SIGKILL at shutdown. */
    termGraceSeconds: seconds("termGraceSeconds", 3),
    /** Time allowed after SIGKILL before power off. */
    killGraceSeconds: seconds("killGraceSeconds", 1),
    /** Reaper sweep without a SIGCHLD. */
    sweepSeconds: seconds("sweepSeconds", 10)
  }).pipe(Config.nested("processes")),
  shell: Config.all({
    /** Minimum time between two shell sessions. */
    respawnSeconds: seconds("respawnSeconds", 1)
  }).pipe(Config.nested("shell")),
  network: Config.all({
    /** The interface to configure; empty for loopback only. */
    interface: Config.String("interface").pipe(Config.withDefault("eth0")),
    /** IPv4 address with prefix length, such as 10.0.2.15/24; empty to leave it unset. */
    address: Config.String("address").pipe(Config.withDefault("")),
    /** IPv4 default gateway; empty for none. */
    gateway: Config.String("gateway").pipe(Config.withDefault(""))
  }).pipe(Config.nested("network")),
  /** Recurring commands, `schedule.<name> = <when> <command>`; see schedules.ts. */
  schedule: Config.Record(Schema.String, Schema.String, "schedule").pipe(Config.withDefault({}))
})
export type SettingsValues = Config.Success<typeof SettingsConfig>

export const defaultSettings: SettingsValues = {
  processes: { termGraceSeconds: 3, killGraceSeconds: 1, sweepSeconds: 10 },
  shell: { respawnSeconds: 1 },
  network: { interface: "eth0", address: "", gateway: "" },
  schedule: {}
}

export const SettingSource = Schema.Literals(["default", "file", "cmdline"])

export const Setting = Schema.Struct({
  key: Schema.String,
  value: Schema.String,
  source: SettingSource
})
export type Setting = typeof Setting.Type

export class Settings extends Context.Service<Settings, {
  readonly values: SettingsValues
  /** Every setting with its value and where it came from. */
  readonly table: ReadonlyArray<Setting>
}>()("effect-os/Settings") {}

export interface ConfigSources {
  /** Contents of /proc/cmdline. */
  readonly cmdline: string
  /** Contents of /etc/effectos.conf, or "" when it does not exist. */
  readonly file: string
}

const cmdlinePrefix = "effectos."

/** `effectos.a.b=v` words of the kernel command line, without the prefix. */
export const parseCmdline = (text: string) =>
  new Map(text.trim().split(/\s+/)
    .filter(word => word.startsWith(cmdlinePrefix) && word.includes("="))
    .map(word => {
      const [key, ...value] = word.slice(cmdlinePrefix.length).split("=")
      return [key!, value.join("=")] as const
    }))

/** `a.b = v` lines; `#` starts a comment. */
export const parseFile = (text: string) =>
  new Map(text.split("\n")
    .map(line => line.replace(/#.*$/, "").trim())
    .filter(line => line.includes("="))
    .map(line => {
      const [key, ...value] = line.split("=")
      return [key!.trim(), value.join("=").trim()] as const
    }))

const nest = (entries: ReadonlyMap<string, string>) => {
  const root: Record<string, unknown> = {}
  for (const [key, value] of entries) {
    const path = key.split(".")
    let node = root
    for (const segment of path.slice(0, -1)) {
      const child = node[segment]
      node = (node[segment] = typeof child === "object" && child !== null ? child : {}) as Record<string, unknown>
    }
    node[path.at(-1)!] = value
  }
  return root
}

const flatten = (values: SettingsValues) =>
  Object.entries(values).flatMap(([group, fields]) =>
    Object.entries(fields).map(([name, value]) => [`${group}.${name}`, String(value)] as const))

/**
 * Parses the settings. An invalid value is reported and every setting
 * falls back to its default, so a typo cannot stop the shell from starting.
 */
export const loadSettings = (sources: ConfigSources) => Effect.gen(function* () {
  const file = parseFile(sources.file)
  const cmdline = parseCmdline(sources.cmdline)
  const merged = new Map([...file, ...cmdline])
  const values = yield* SettingsConfig.parse(ConfigProvider.fromUnknown(nest(merged))).pipe(
    Effect.catch(error => log("config", `invalid settings, using defaults: ${error.message.replace(/\n\s*/g, " ")}`, "Warn")
      .pipe(Effect.as(defaultSettings)))
  )
  const known = new Set<string>(flatten(defaultSettings).map(([key]) => key))
  for (const key of merged.keys()) {
    if (!known.has(key) && !key.startsWith("schedule.")) yield* log("config", `unknown setting ${key}`, "Warn")
  }
  const table = flatten(values).map(([key, value]): Setting => ({
    key,
    value,
    source: values === defaultSettings ? "default" : cmdline.has(key) ? "cmdline" : file.has(key) ? "file" : "default"
  }))
  return Settings.of({ values, table })
})
