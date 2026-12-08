import { Cause, Clock, Context, DateTime, Duration, Effect, Exit, Metric, Option, Schema, Stream, Tracer } from "effect"
import { Seconds } from "./units"

/**
 * Tracing for PID 1. A tracer keeps the newest finished spans in memory, so
 * the `traces` command can return them as typed data, and the command
 * registry records a span and duration and failure metrics for every run.
 */

export const SpanStatus = Schema.Literals(["ok", "failed", "interrupted"])
export type SpanStatus = typeof SpanStatus.Type

export const SpanRecord = Schema.Struct({
  trace: Schema.String,
  span: Schema.String,
  parent: Schema.NullOr(Schema.String),
  name: Schema.String,
  start: Schema.DateTimeUtcFromString,
  duration: Seconds,
  status: SpanStatus,
  error: Schema.NullOr(Schema.String)
})
export type SpanRecord = typeof SpanRecord.Type

export class TraceBuffer extends Context.Service<TraceBuffer, {
  /** Finished spans, oldest first. */
  readonly spans: Effect.Effect<ReadonlyArray<SpanRecord>>
}>()("effect-os/TraceBuffer") {}

const describe = (cause: Cause.Cause<unknown>) => {
  const error = Cause.squash(cause)
  return error instanceof Error ? error.message : String(error)
}

// Span IDs are random hex; eight digits tell spans apart in a shell session.
const short = (id: string) => id.slice(0, 8)

const recordOf = (span: Tracer.NativeSpan, endTime: bigint, exit: Exit.Exit<unknown, unknown>): SpanRecord => ({
  trace: short(span.traceId),
  span: short(span.spanId),
  parent: Option.match(span.parent, { onNone: () => null, onSome: parent => short(parent.spanId) }),
  name: span.name,
  start: DateTime.makeUnsafe(Number(span.startTime / 1_000_000n)),
  // Microseconds are as precise as a shell user needs.
  duration: Math.round(Number(endTime - span.startTime) / 1000) / 1e6,
  status: Exit.isSuccess(exit) ? "ok" : Cause.hasInterruptsOnly(exit.cause) ? "interrupted" : "failed",
  error: Exit.isSuccess(exit) || Cause.hasInterruptsOnly(exit.cause) ? null : describe(exit.cause)
})

/** A tracer that keeps the newest `capacity` finished spans, and the buffer that reads them. */
export const makeTraceBuffer = (capacity: number) => {
  const records: Array<SpanRecord> = []
  class RecordedSpan extends Tracer.NativeSpan {
    override end(endTime: bigint, exit: Exit.Exit<unknown, unknown>) {
      if (this.status._tag === "Ended") return
      super.end(endTime, exit)
      records.push(recordOf(this, endTime, exit))
      if (records.length > capacity) records.splice(0, records.length - capacity)
    }
  }
  return {
    tracer: Tracer.make({ span: options => new RecordedSpan(options) }),
    buffer: TraceBuffer.of({ spans: Effect.sync(() => [...records]) })
  }
}

export const commandRuns = Metric.counter("effectos_command_runs", { description: "Command runs", incremental: true })
export const commandFailures = Metric.counter("effectos_command_failures", { description: "Command runs that failed", incremental: true })
export const commandDuration = Metric.timer("effectos_command_duration", { description: "Time a command ran" })

const recordRun = (command: string, startMillis: number, exit: Exit.Exit<unknown, unknown>) => Effect.gen(function* () {
  const attributes = { command }
  const elapsed = (yield* Clock.currentTimeMillis) - startMillis
  yield* Metric.update(Metric.withAttributes(commandRuns, attributes), 1)
  yield* Metric.update(Metric.withAttributes(commandDuration, attributes), Duration.millis(elapsed))
  // An interrupted run, such as one stopped with Ctrl+C or take, did not fail.
  if (Exit.isFailure(exit) && !Cause.hasInterruptsOnly(exit.cause)) {
    yield* Metric.update(Metric.withAttributes(commandFailures, attributes), 1)
  }
})

/** Runs a command in a span named after it and records its metrics. */
export const traceCommand = <A, E, R>(command: string, effect: Effect.Effect<A, E, R>) =>
  Effect.gen(function* () {
    const start = yield* Clock.currentTimeMillis
    return yield* effect.pipe(Effect.onExit(exit => recordRun(command, start, exit)))
  }).pipe(Effect.withSpan(command, { attributes: { command } }))

/** The stream variant of traceCommand: the span and the metrics cover the stream until it ends. */
export const traceCommandStream = <A, E, R>(command: string, stream: Stream.Stream<A, E, R>) =>
  Stream.unwrap(Effect.gen(function* () {
    const start = yield* Clock.currentTimeMillis
    yield* Effect.addFinalizer(exit => recordRun(command, start, exit))
    return stream
  })).pipe(Stream.withSpan(command, { attributes: { command } }))

export const CommandMetrics = Schema.Struct({
  command: Schema.String,
  runs: Schema.Int,
  failures: Schema.Int,
  total: Seconds,
  max: Seconds
})
export type CommandMetrics = typeof CommandMetrics.Type

/** The command metrics, one row per command that ran, ordered by name. */
export const commandMetrics = Effect.gen(function* () {
  const rows = new Map<string, { -readonly [K in keyof CommandMetrics]: CommandMetrics[K] }>()
  const row = (command: string) => {
    let entry = rows.get(command)
    if (entry === undefined) rows.set(command, entry = { command, runs: 0, failures: 0, total: 0, max: 0 })
    return entry
  }
  for (const snapshot of yield* Metric.snapshot) {
    const command = snapshot.attributes?.["command"]
    if (typeof command !== "string") continue
    if (snapshot.id === "effectos_command_runs" && snapshot.type === "Counter") row(command).runs = Number(snapshot.state.count)
    if (snapshot.id === "effectos_command_failures" && snapshot.type === "Counter") row(command).failures = Number(snapshot.state.count)
    if (snapshot.id === "effectos_command_duration" && snapshot.type === "Histogram") {
      row(command).total = snapshot.state.sum / 1000
      row(command).max = snapshot.state.count === 0 ? 0 : snapshot.state.max / 1000
    }
  }
  return [...rows.values()].sort((a, b) => a.command < b.command ? -1 : 1)
})

