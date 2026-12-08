import { Effect, Option, Schema, Stream } from "effect"
import * as Command from "../command"
import { FiberInfo, FiberRegistry } from "../fibers"
import { LogBuffer, LogEntry } from "../logs"
import { ServiceInfo, ServiceManager } from "../services"
import { Setting, Settings } from "../settings"
import { CommandMetrics, commandMetrics, SpanRecord, TraceBuffer } from "../traces"
import { ServiceUnavailableError } from "./kernel"

export const services = Command.make({
  name: "services",
  description: "List system services with their status, dependencies and fibers",
  input: Command.NoInput,
  output: Schema.Array(ServiceInfo),
  error: ServiceUnavailableError,
  capabilities: ["read-system"],
  execute: () => Effect.gen(function* () {
    const manager = yield* Effect.serviceOption(ServiceManager)
    if (Option.isNone(manager)) {
      return yield* new ServiceUnavailableError({ service: "ServiceManager", message: "services are managed only by PID 1" })
    }
    return yield* manager.value.list
  })
})

export const logs = Command.stream({
  name: "logs",
  description: "Show recent log entries of PID 1, oldest first",
  input: Command.NoInput,
  element: LogEntry,
  error: ServiceUnavailableError,
  capabilities: ["read-system"],
  stream: () => Stream.unwrap(Effect.gen(function* () {
    const buffer = yield* Effect.serviceOption(LogBuffer)
    if (Option.isNone(buffer)) {
      return yield* new ServiceUnavailableError({ service: "LogBuffer", message: "logs are kept only by PID 1" })
    }
    return Stream.fromIterable(yield* buffer.value.entries)
  }))
})

export const config = Command.make({
  name: "config",
  description: "Show the settings of PID 1 and where each value came from",
  input: Command.NoInput,
  output: Schema.Array(Setting),
  error: ServiceUnavailableError,
  capabilities: ["read-system"],
  execute: () => Effect.gen(function* () {
    const settings = yield* Effect.serviceOption(Settings)
    if (Option.isNone(settings)) {
      return yield* new ServiceUnavailableError({ service: "Settings", message: "settings are loaded only by PID 1" })
    }
    return settings.value.table
  })
})

export const fibers = Command.make({
  name: "fibers",
  description: "List the named fibers of PID 1: service runs, schedules and jobs",
  input: Command.NoInput,
  output: Schema.Array(FiberInfo),
  error: ServiceUnavailableError,
  capabilities: ["read-system"],
  execute: () => Effect.gen(function* () {
    const registry = yield* Effect.serviceOption(FiberRegistry)
    if (Option.isNone(registry)) {
      return yield* new ServiceUnavailableError({ service: "FiberRegistry", message: "fibers are tracked only by PID 1" })
    }
    return yield* registry.value.list
  })
})

export const traces = Command.stream({
  name: "traces",
  description: "Show recent trace spans of PID 1: shell lines, commands and pipeline stages, oldest first",
  input: Command.NoInput,
  element: SpanRecord,
  error: ServiceUnavailableError,
  capabilities: ["read-system"],
  stream: () => Stream.unwrap(Effect.gen(function* () {
    const buffer = yield* Effect.serviceOption(TraceBuffer)
    if (Option.isNone(buffer)) {
      return yield* new ServiceUnavailableError({ service: "TraceBuffer", message: "traces are kept only by PID 1" })
    }
    return Stream.fromIterable(yield* buffer.value.spans)
  }))
})

export const metrics = Command.make({
  name: "metrics",
  description: "Show how often each command ran, how often it failed and how long it took",
  input: Command.NoInput,
  output: Schema.Array(CommandMetrics),
  error: Schema.Never,
  capabilities: ["read-system"],
  execute: () => commandMetrics
})
