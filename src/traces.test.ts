import { afterAll, beforeAll, expect, test } from "bun:test"
import { Effect, Layer, Metric } from "effect"
import { mkdtemp, realpath, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { commands } from "./commands"
import { Procfs } from "./procfs"
import { sessionLayer } from "./session"
import { execute } from "./shell"
import { makeTraceBuffer, type SpanRecord, TraceBuffer } from "./traces"

let root = ""
beforeAll(async () => {
  root = await realpath(await mkdtemp(join(tmpdir(), "effectos-traces-")))
  await writeFile(join(root, "a.txt"), "a\n")
  await writeFile(join(root, "b.txt"), "bb\n")
})
afterAll(() => rm(root, { recursive: true, force: true }))

/** Runs lines in one session with a fresh tracer and metric registry. */
const traced = async (...lines: ReadonlyArray<string>) => {
  const { tracer, buffer } = makeTraceBuffer(100)
  const outputs: Array<string> = []
  for (const line of lines) {
    outputs.push(await Effect.runPromise(execute(commands, line).pipe(
      Effect.catch(error => Effect.succeed(`error: ${error.message}`)),
      Effect.provide(Layer.merge(sessionLayer(root), Procfs.layer())),
      Effect.withTracer(tracer),
      Effect.provideService(TraceBuffer, buffer),
      Effect.provideService(Metric.MetricRegistry, registry)
    )))
  }
  return { outputs, spans: await Effect.runPromise(buffer.spans) }
}
let registry = new Map()

const byName = (spans: ReadonlyArray<SpanRecord>, name: string) => spans.find(span => span.name === name)!

test("a pipeline line is a trace: the command and each stage are spans under the line", async () => {
  registry = new Map()
  const { spans } = await traced("ls | filter size > 2 | take 1 | json")
  const line = byName(spans, "ls | filter size > 2 | take 1 | json")
  expect(line).toMatchObject({ parent: null, status: "ok", error: null })
  for (const name of ["ls", "filter size > 2", "take 1", "json"]) {
    expect(byName(spans, name)).toMatchObject({ trace: line.trace, parent: line.span, status: "ok" })
  }
  for (const span of spans) {
    expect(span.duration).toBeGreaterThanOrEqual(0)
    expect(span.duration).toBeLessThan(line.duration + 0.001)
  }
})

test("a failing command fails its spans and is counted in the metrics", async () => {
  registry = new Map()
  const { outputs, spans } = await traced("cat missing.txt", "cat a.txt", "metrics | json")
  expect(byName(spans, "cat missing.txt")).toMatchObject({ status: "failed" })
  const failed = spans.find(span => span.name === "cat" && span.status === "failed")!
  expect(failed.error).toContain("missing.txt")
  expect(spans.filter(span => span.name === "cat").map(span => span.status)).toEqual(["failed", "ok"])
  const rows = JSON.parse(outputs[2]!)
  expect(rows.find((row: { command: string }) => row.command === "cat")).toMatchObject({ command: "cat", runs: 2, failures: 1 })
  // metrics itself is still running when it reads the counters.
  expect(rows.map((row: { command: string }) => row.command)).toEqual(["cat"])
})

test("a stage that stops the source early interrupts the command, which is not a failure", async () => {
  registry = new Map()
  const { spans } = await traced("ls | take 1 | text", "metrics | json")
  expect(byName(spans, "take 1").status).toBe("ok")
  expect(["ok", "interrupted"]).toContain(byName(spans, "ls").status)
  expect(byName(spans, "ls | take 1 | text").status).toBe("ok")
})

test("traces returns the recorded spans as typed records; empty lines are not traced", async () => {
  registry = new Map()
  const { outputs, spans } = await traced("", "pwd", "traces | filter name = pwd | select name status | json")
  expect(spans.some(span => span.name === "")).toBe(false)
  expect(JSON.parse(outputs[2]!)).toEqual([{ name: "pwd", status: "ok" }, { name: "pwd", status: "ok" }])
})

test("the tracer keeps only the newest spans", async () => {
  const { tracer, buffer } = makeTraceBuffer(3)
  for (const name of ["a", "b", "c", "d"]) {
    await Effect.runPromise(Effect.void.pipe(Effect.withSpan(name), Effect.withTracer(tracer)))
  }
  expect((await Effect.runPromise(buffer.spans)).map(span => span.name)).toEqual(["b", "c", "d"])
})
