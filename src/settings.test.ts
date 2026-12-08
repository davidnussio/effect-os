import { expect, test } from "bun:test"
import { DateTime, Effect, Layer, Logger } from "effect"
import { commands } from "./commands"
import { bufferLogger, log, LogBuffer, makeLogBuffer } from "./logs"
import { Procfs } from "./procfs"
import { type Session, sessionLayer } from "./session"
import { loadSettings, parseCmdline, parseFile, Settings } from "./settings"
import { execute } from "./shell"

const load = (cmdline: string, file = "") => {
  const buffer = makeLogBuffer(10)
  return Effect.runPromise(loadSettings({ cmdline, file }).pipe(
    Effect.flatMap(settings => Effect.map(buffer.entries, entries => ({ settings, warnings: entries.map(entry => entry.message) }))),
    Effect.provide(Logger.layer([bufferLogger(buffer)]))
  ))
}

test("the command line and the file are parsed into keys", () => {
  expect(parseCmdline("console=ttyAMA0 effectos.shell.respawnSeconds=2 quiet effectos.a.b=x=y")).toEqual(
    new Map([["shell.respawnSeconds", "2"], ["a.b", "x=y"]])
  )
  expect(parseFile("# defaults\nprocesses.termGraceSeconds = 5  # longer\n\nnot a setting\n")).toEqual(
    new Map([["processes.termGraceSeconds", "5"]])
  )
})

test("the command line overrides the file, which overrides the defaults", async () => {
  const { settings, warnings } = await load(
    "rdinit=/init effectos.processes.termGraceSeconds=7",
    "processes.termGraceSeconds = 5\nprocesses.killGraceSeconds = 2\n"
  )
  expect(settings.values.processes).toEqual({ termGraceSeconds: 7, killGraceSeconds: 2, sweepSeconds: 10 })
  expect(settings.table).toEqual([
    { key: "processes.termGraceSeconds", value: "7", source: "cmdline" },
    { key: "processes.killGraceSeconds", value: "2", source: "file" },
    { key: "processes.sweepSeconds", value: "10", source: "default" },
    { key: "shell.respawnSeconds", value: "1", source: "default" },
    { key: "network.interface", value: "eth0", source: "default" },
    { key: "network.address", value: "", source: "default" },
    { key: "network.gateway", value: "", source: "default" }
  ])
  expect(warnings).toEqual([])
})

test("schedule.* lines declare recurring commands, which the config table lists", async () => {
  const { settings, warnings } = await load("", `schedule.heartbeat = 1m uptime | text\nschedule.nightly = "0 3 * * *" ls /\n`)
  expect(settings.values.schedule).toEqual({ heartbeat: "1m uptime | text", nightly: `"0 3 * * *" ls /` })
  expect(settings.table.filter(setting => setting.key.startsWith("schedule."))).toEqual([
    { key: "schedule.heartbeat", value: "1m uptime | text", source: "file" },
    { key: "schedule.nightly", value: `"0 3 * * *" ls /`, source: "file" }
  ])
  expect(warnings).toEqual([])
  expect((await load("")).settings.values.schedule).toEqual({})
})

test("an invalid value falls back to the defaults and is reported", async () => {
  const { settings, warnings } = await load("effectos.shell.respawnSeconds=soon effectos.shell.colour=blue")
  expect(settings.values.shell.respawnSeconds).toBe(1)
  expect(settings.table.every(setting => setting.source === "default")).toBe(true)
  expect(warnings).toEqual([
    `invalid settings, using defaults: SchemaError(Expected a string representing a finite number at ["shell"]["respawnSeconds"])`,
    "unknown setting shell.colour"
  ])
})

test("log entries carry time, level, service and message, and the buffer keeps the newest", async () => {
  const buffer = makeLogBuffer(2)
  await Effect.runPromise(Effect.gen(function* () {
    yield* log("one", "first")
    yield* log("two", "second", "Warn")
    yield* Effect.logError("third").pipe(Effect.annotateLogs({ service: "three" }))
  }).pipe(Effect.provide(Logger.layer([bufferLogger(buffer)]))))
  const entries = await Effect.runPromise(buffer.entries)
  expect(entries.map(({ level, service, message }) => ({ level, service, message }))).toEqual([
    { level: "Warn", service: "two", message: "second" },
    { level: "Error", service: "three", message: "third" }
  ])
  expect(DateTime.isDateTime(entries[0]!.time)).toBe(true)
})

test("the logs and config commands read the services of PID 1", async () => {
  const buffer = makeLogBuffer(10)
  const settings = await Effect.runPromise(loadSettings({ cmdline: "effectos.shell.respawnSeconds=3", file: "" }))
  const context = Layer.mergeAll(
    sessionLayer("/"),
    Procfs.layer("/nonexistent"),
    Layer.succeed(LogBuffer, buffer),
    Layer.succeed(Settings, settings)
  )
  const shell = (line: string) => Effect.runPromise(execute(commands, line).pipe(
    Effect.provide(context),
    Effect.provide(Logger.layer([bufferLogger(buffer)]))
  ))
  await Effect.runPromise(Effect.all([log("shell", "session ended"), log("processes", "reaper: busy", "Warn")]).pipe(
    Effect.provide(Logger.layer([bufferLogger(buffer)]))
  ))
  expect(await shell("logs | filter level = Warn | select service message | text")).toBe("processes\treaper: busy\n")
  expect(await shell("config | filter source != default | text")).toBe("shell.respawnSeconds\t3\tcmdline\n")
  const outside = await Effect.runPromise(Effect.flip(execute(commands, "logs")).pipe(
    Effect.provide(Layer.merge(sessionLayer("/"), Procfs.layer()))
  ))
  expect(outside.message).toBe("logs are kept only by PID 1")
})
