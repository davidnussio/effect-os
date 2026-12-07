import { Context, DateTime, Effect, Logger, Predicate, Schema } from "effect"
import { CurrentLogAnnotations } from "effect/References"
import { writeSync } from "node:fs"

/**
 * Structured logging for PID 1. Code logs with Effect.log and a `service`
 * annotation; loggers write each entry to the console and to a bounded
 * in-memory buffer that the `logs` command reads.
 */

export const LogLevel = Schema.Literals(["Fatal", "Error", "Warn", "Info", "Debug", "Trace"])
export type LogLevel = typeof LogLevel.Type

export const LogEntry = Schema.Struct({
  time: Schema.DateTimeUtcFromString,
  level: LogLevel,
  service: Schema.String,
  message: Schema.String
})
export type LogEntry = typeof LogEntry.Type

export class LogBuffer extends Context.Service<LogBuffer, {
  readonly entries: Effect.Effect<ReadonlyArray<LogEntry>>
  readonly append: (entry: LogEntry) => void
}>()("effect-os/LogBuffer") {}

/** Keeps the newest `capacity` entries. */
export const makeLogBuffer = (capacity: number) => {
  const entries: Array<LogEntry> = []
  return LogBuffer.of({
    entries: Effect.sync(() => [...entries]),
    append: entry => {
      entries.push(entry)
      if (entries.length > capacity) entries.splice(0, entries.length - capacity)
    }
  })
}

/** Logs a message for a service. Finalizers run outside the service's fiber, so they name it here. */
export const log = (service: string, message: string, level: "Info" | "Warn" | "Error" = "Info") => {
  const write = level === "Error" ? Effect.logError(message) : level === "Warn" ? Effect.logWarning(message) : Effect.logInfo(message)
  return Effect.annotateLogs(write, { service })
}

const entryOf = (options: Logger.Options<unknown>): LogEntry => {
  const annotations = options.fiber.getRef(CurrentLogAnnotations)
  const service = annotations["service"]
  const level = options.logLevel
  return {
    time: DateTime.fromDateUnsafe(options.date),
    level: level === "All" || level === "None" ? "Info" : level,
    service: Predicate.isString(service) ? service : "init",
    message: Array.isArray(options.message) ? options.message.map(String).join(" ") : String(options.message)
  }
}

export const bufferLogger = (buffer: LogBuffer["Service"]) => Logger.make(options => buffer.append(entryOf(options)))

/** Synchronous, so the last lines reach the console before reboot(2) powers off. */
export const consoleLogger = Logger.make(options => {
  const entry = entryOf(options)
  writeSync(1, `EffectOS ${entry.service}: ${entry.message}\n`)
})
