import { expect, test } from "bun:test"
import { DateTime, Effect, Fiber, Layer, Option, Schema, Stream } from "effect"
import { commands } from "./commands"
import type { ProcessEntry } from "./commands/proc"
import type { FileSystemError } from "./errors"
import { decodeLiteral, elementOf, plan } from "./pipeline"
import { Procfs, type ProcfsFormatError } from "./procfs"
import { renderRows } from "./render"
import { type Session, sessionLayer } from "./session"
import { execute } from "./shell"
import * as Stages from "./stages"
import { Bytes, Seconds } from "./units"

const stat = (pid: number) => `${pid} (proc${pid}) S 1 ${"0 ".repeat(15)}1 0 0 0\n`

/**
 * A procfs with `count` processes. Each read holds an "open handle" for
 * `delay` milliseconds, so tests can see reads in progress and leaks.
 */
const fakeProcfs = (count: number, delay = 0) => {
  const state = { reads: 0, open: 0, pidsListed: 0 }
  const contents = (path: string) => {
    const [pid, file] = path.split("/")
    if (file === "stat") return stat(Number(pid))
    if (file === "status") return `VmRSS:\t${Number(pid) * 1000} kB\n`
    return `/bin/proc${pid}\0`
  }
  const layer = Layer.succeed(Procfs, Procfs.of({
    read: path => Effect.acquireUseRelease(
      Effect.sync(() => { state.reads++; state.open++ }),
      () => Effect.as(Effect.sleep(delay), contents(path)),
      () => Effect.sync(() => { state.open-- })
    ),
    pids: Effect.sync(() => {
      state.pidsListed++
      return Array.from({ length: count }, (_, index) => index + 1)
    })
  }))
  return { state, layer }
}

const shell = (line: string, procfs = fakeProcfs(5)) =>
  Effect.runPromise(execute(commands, line).pipe(Effect.provide(Layer.merge(sessionLayer("/"), procfs.layer))))

const shellError = (line: string, procfs = fakeProcfs(5)) =>
  Effect.runPromise(Effect.flip(execute(commands, line)).pipe(Effect.provide(Layer.merge(sessionLayer("/"), procfs.layer))))

test("stages are checked against the element schema before the command runs", async () => {
  const cases: Array<[string, string]> = [
    ["ps | filter rss > 1", `no field "rss"; fields are pid, ppid, state, threads, residentBytes, name, command`],
    ["ps | filter name > b", "name is text; use =, !=, ~"],
    ["ps | filter residentBytes > lots", `residentBytes expects a number of bytes or a size such as 100MB or 4KiB, got "lots"`],
    ["ps | filter pid ~ 1", "pid is a number; use =, !=, <, <=, >, >="],
    ["ps | filter pid >", "usage: filter <field> <comparison> <value>"],
    ["ps | sort pid sideways", "usage: sort <field> [asc|desc]"],
    ["ps | select pid | filter name = x", `no field "name"; fields are pid`],
    ["ps | take few", "usage: take <count>, with a whole number"],
    ["ps | json | take 1", "must be the last stage"],
    ["ps | grep init", "unknown stage; stages are filter, sort, select, take, skip, reverse, unique, count, sum, avg, group-by, describe, from-json, save, table, json, csv, text"],
    ["ps | json extra", "json takes no arguments"],
    ["mount | sort options", "options cannot be sorted"]
  ]
  for (const [line, message] of cases) {
    const procfs = fakeProcfs(5)
    const error = await shellError(line, procfs)
    expect(error.message).toBe(message)
    expect(procfs.state.pidsListed + procfs.state.reads).toBe(0)
  }
})

test("literals decode through the field's schema and unit", async () => {
  const fields = Option.getOrThrow(elementOf(Schema.Struct({
    size: Bytes,
    age: Seconds,
    count: Schema.Int,
    at: Schema.DateTimeUtcFromString,
    kind: Schema.Literals(["file", "directory"]),
    exit: Schema.NullOr(Schema.Int),
    done: Schema.Boolean
  }).ast)).fields
  const field = (name: string) => fields.find(field => field.name === name)!
  const decode = (name: string, text: string) => Effect.runPromise(decodeLiteral("filter", field(name), text))
  expect(await decode("size", "1MB")).toBe(1_000_000)
  expect(await decode("size", "4KiB")).toBe(4096)
  expect(await decode("size", "2kB")).toBe(2000)
  expect(await decode("size", "2KB")).toBe(2000)
  expect(await decode("size", "1.5GiB")).toBe(1610612736)
  expect(await decode("size", "512")).toBe(512)
  expect(await decode("age", "90s")).toBe(90)
  expect(await decode("age", "5m")).toBe(300)
  expect(await decode("age", "2 hours")).toBe(7200)
  expect(await decode("age", "250ms")).toBe(0.25)
  expect(await decode("count", "42")).toBe(42)
  expect(DateTime.formatIso(await decode("at", "2026-01-02T03:04:05Z") as DateTime.Utc)).toBe("2026-01-02T03:04:05.000Z")
  expect(await decode("kind", "directory")).toBe("directory")
  expect(await decode("exit", "null")).toBe(null)
  expect(await decode("done", "true")).toBe(true)
  const error = await Effect.runPromise(Effect.flip(decodeLiteral("filter", field("count"), "1MB")))
  expect(error.message).toBe(`count expects a number, got "1MB"`)
})

test("filter, sort, select and take run on the typed stream", async () => {
  const output = await shell("ps | filter residentBytes >= 3MB | sort pid desc | select pid name residentBytes | take 2")
  expect(output).toBe([
    "pid  name   residentBytes",
    "  5  proc5        5120000",
    "  4  proc4        4096000",
    ""
  ].join("\n"))
})

test("the shell's JSON equals the same pipeline written in TypeScript", async () => {
  const procfs = fakeProcfs(8)
  const typed: Stream.Stream<Pick<ProcessEntry, "pid" | "name">, FileSystemError | ProcfsFormatError, Procfs> =
    commands.stream("ps", {}).pipe(
      Stages.filter("residentBytes", ">", 4_000_000),
      Stages.sort("pid", "desc"),
      Stages.select(["pid", "name"])
    )
  const direct = await Effect.runPromise(Stream.runCollect(typed).pipe(Effect.provide(procfs.layer)))
  const json = await shell("ps | filter residentBytes > 4MB | sort pid desc | select pid name | json", procfs)
  expect(JSON.parse(json)).toEqual(direct)
  expect(direct.map(entry => entry.pid)).toEqual([8, 7, 6, 5, 4])
})

test("renderers use the element schema", async () => {
  const element = Option.getOrThrow(elementOf(Schema.Struct({
    name: Schema.String,
    size: Bytes,
    at: Schema.DateTimeUtcFromString,
    tags: Schema.Array(Schema.String)
  }).ast))
  const rows = [
    { name: "plain", size: 1, at: DateTime.makeUnsafe(0), tags: ["a"] },
    { name: "with, \"quote\"", size: 22, at: DateTime.makeUnsafe(1000), tags: [] }
  ]
  const render = (format: "table" | "json" | "csv" | "text", input = rows) =>
    Effect.runPromise(renderRows(format, element, input))
  expect(await render("csv")).toBe([
    "name,size,at,tags",
    "plain,1,1970-01-01T00:00:00.000Z,\"[\"\"a\"\"]\"",
    "\"with, \"\"quote\"\"\",22,1970-01-01T00:00:01.000Z,[]",
    ""
  ].join("\n"))
  expect(await render("csv", [])).toBe("name,size,at,tags\n")
  expect(await render("text")).toBe("plain\t1\t1970-01-01T00:00:00.000Z\ta\nwith, \"quote\"\t22\t1970-01-01T00:00:01.000Z\t\n")
  expect(JSON.parse(await render("json"))[1]).toEqual({ name: "with, \"quote\"", size: 22, at: "1970-01-01T00:00:01.000Z", tags: [] })
  expect((await render("table")).split("\n")[0]).toBe("name           size  at                        tags")
})

test("a lone json stage keeps the command's output shape", async () => {
  expect(JSON.parse(await shell("pid | json"))).toEqual({ pid: process.pid })
  const pid = String(process.pid)
  expect(await shell("pid | table")).toBe(`${"pid".padStart(pid.length)}\n${pid.padStart(3)}\n`)
})

test("take stops the source after the elements it needs", async () => {
  const procfs = fakeProcfs(10_000)
  const output = await shell("ps | filter pid > 0 | take 1 | text", procfs)
  expect(output).toBe("1\t1\tS\t1\t1024000\tproc1\t/bin/proc1\n")
  // Three files per process; reading ahead by a process or two is fine, the other 9,998 are not.
  expect(procfs.state.reads).toBeLessThanOrEqual(9)
  expect(procfs.state.open).toBe(0)
})

test("interrupting a pipeline closes every read and stops all stages", async () => {
  const procfs = fakeProcfs(10_000, 5)
  const fiber = Effect.runFork(execute(commands, "ps | filter pid > 0 | sort pid desc").pipe(
    Effect.provide(Layer.merge(sessionLayer("/"), procfs.layer))
  ))
  await Effect.runPromise(Effect.sleep(60))
  expect(procfs.state.reads).toBeGreaterThan(0)
  await Effect.runPromise(Fiber.interrupt(fiber))
  const readsAtInterrupt = procfs.state.reads
  expect(procfs.state.open).toBe(0)
  await Effect.runPromise(Effect.sleep(60))
  // No stage kept a fiber running after the interrupt.
  expect(procfs.state.reads).toBe(readsAtInterrupt)
})

test("the planner keeps literal values typed", async () => {
  const planned = await Effect.runPromise(plan(Option.getOrThrow(elementOf(Schema.Array(Schema.Struct({ size: Bytes })).ast)), [["filter", "size", ">", "1KB"], ["csv"]]))
  expect(planned.format).toBe("csv")
  expect(planned.element.fields.map(field => field.name)).toEqual(["size"])
  const rows = await Effect.runPromise(Stream.runCollect(Stream.fromIterable([{ size: 999 }, { size: 1001 }]).pipe(planned.stages[0]!)))
  expect(rows).toEqual([{ size: 1001 }])
})
