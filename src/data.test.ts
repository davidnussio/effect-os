import { expect, test } from "bun:test"
import { Effect, Layer, Option, Schema, Stream } from "effect"
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import * as Command from "./command"
import { commands } from "./commands"
import { inferElement, open, parseCsv, parseJson } from "./commands/data"
import { apply, elementOf, plan, type Row } from "./pipeline"
import { renderRows } from "./render"
import { Procfs } from "./procfs"
import { Session, sessionLayer } from "./session"
import { execute } from "./shell"
import { Bytes } from "./units"

const records = [
  { name: "Lin",  city: "Bern",  value: 25, active: false },
  { name: "Max",  city: "Basel", value: 5, active: true },
  { name: "Anna", city: "Bern",  value: null, active: true },
  { name: "Rita", city: "Bern",  value: 30, active: true }
]

const pipeline = (rows: ReadonlyArray<Row>, ...steps: string[]) => Effect.gen(function* () {
  const planned = yield* plan(inferElement(rows), steps.map(step => step.split(" ")))
  return yield* Stream.runCollect(apply(planned, Stream.fromIterable(rows)))
})

const run = (...steps: string[]) => Effect.runPromise(pipeline(records, ...steps))

test("open reads a JSON file relative to its own session", async () => {
  const rows = await Effect.runPromise(open.invoke({ path: "package.json" }).pipe(
    Effect.provide(Session.layer(process.cwd()))
  ))
  expect(rows[0]?.name).toBe("effect-os")
})

test("JSON accepts a record or a list of records and preserves sparse and mixed fields", async () => {
  const text = '[{"name":"Ada","value":null,"nested":[1]},{"value":"x","mixed":1},{"mixed":true}]'
  const rows = await Effect.runPromise(parseJson(text))
  const element = inferElement(rows)
  expect(element.fields.map(({ name, kind, nullable }) => [name, kind._tag, nullable])).toEqual([
    ["name", "string", true], ["value", "string", true], ["nested", "other", true], ["mixed", "other", true]
  ])
  expect(JSON.parse(await Effect.runPromise(renderRows("json", element, rows)))).toEqual(JSON.parse(text))
  expect(await Effect.runPromise(pipeline(rows, "filter name = null", "count"))).toEqual([{ count: 2 }])
  const grouped = await Effect.runPromise(plan(element, [["group-by", "name"]]))
  const groups = await Effect.runPromise(Stream.runCollect(apply(grouped, Stream.fromIterable(rows))))
  expect(JSON.parse(await Effect.runPromise(renderRows("json", grouped.element, groups))))
    .toEqual([{ name: "Ada", count: 1 }, { count: 2 }])
  expect(await Effect.runPromise(parseJson('{"enabled":true}'))).toEqual([{ enabled: true }])
  for (const invalid of ["{", "false", "[1]", "[null]", "[[]]"]) {
    const failure = await Effect.runPromise(Effect.flip(parseJson(invalid)))
    expect(failure.command).toBe("from-json")
  }
})

test("CSV handles BOM, quoted lines, escaped quotes, identifiers, booleans and numeric values", async () => {
  const csv = '\uFEFFcode,title,active,price\r\n001,"comma, ""quoted""\r\ntext",true,-1.2e1\r\n002,plain,false,\r\n'
  const rows = await Effect.runPromise(parseCsv(csv))
  expect(rows).toEqual([
    { code: "001", title: 'comma, "quoted"\r\ntext', active: true, price: -12 },
    { code: "002", title: "plain", active: false, price: null }
  ])
  expect(await Effect.runPromise(pipeline(rows, "filter active = true", "sum price"))).toEqual([{ sum: -12 }])
  const rendered = await Effect.runPromise(renderRows("csv", inferElement(rows), rows))
  expect(await Effect.runPromise(parseCsv(rendered))).toEqual(rows)
  for (const invalid of ["", ",b", "a,a", "a,b\n1", 'a\n"foo', 'a\nx"y', 'a\n"x"y']) {
    expect((await Effect.runPromise(Effect.flip(parseCsv(invalid)))).message).toStartWith("CSV record")
  }
})

test("new stages keep their outputs composable", async () => {
  expect(await run("group-by city", "sort count desc", "take 1")).toEqual([{ city: "Bern", count: 3 }])
  expect(await run("group-by city", "sum count")).toEqual([{ sum: 4 }])
  expect(await run("unique city", "reverse", "skip 1", "select name")).toEqual([{ name: "Lin" }])
  expect(await run("select city", "unique", "count")).toEqual([{ count: 2 }])
  expect(await run("filter active = true", "avg value")).toEqual([{ avg: 17.5 }])
  expect(await run("take 0", "avg value")).toEqual([{ avg: null }])
  expect(await run("take 0", "sum value")).toEqual([{ sum: 0 }])
  expect(await run("select city value", "describe")).toEqual([
    { name: "city", type: "string", nullable: false }, { name: "value", type: "number", nullable: true }
  ])
  expect(await Effect.runPromise(pipeline([], "count"))).toEqual([{ count: 0 }])
  for (const invalid of ["sum city", "avg unknown", "group-by", "count name", "skip -1", "unique a b", "reverse a", "describe x"]) {
    expect((await Effect.runPromise(Effect.flip(pipeline(records, invalid))))._tag).toBe("InputError")
  }
})

test("sum preserves units and each unique subscription gets its own state", async () => {
  const element = Option.getOrThrow(elementOf(Schema.Struct({ bytes: Bytes }).ast))
  const planned = await Effect.runPromise(plan(element, [
    ["unique", "bytes"], ["sum", "bytes"], ["filter", "sum", ">", "1KiB"]
  ]))
  const stream = apply(planned, Stream.make({ bytes: 600 }, { bytes: 500 }, { bytes: 500 }))
  for (let i = 0; i < 2; i++) {
    expect(await Effect.runPromise(Stream.runCollect(stream))).toEqual([{ sum: 1100 }])
  }
})

test("from-json executes the text source only once when discovering the schema", async () => {
  let calls = 0
  const request = Command.make({
    name: "request", description: "", input: Command.NoInput, output: Schema.String, error: Schema.Never,
    execute: () => Effect.sync(() => JSON.stringify([{ id: ++calls }]))
  })
  const result = await Effect.runPromise(execute(Command.registry(request),
    "request | from-json | filter id > 0 | json"
  ).pipe(Effect.provide(Session.layer("/"))))
  expect(JSON.parse(result)).toEqual([{ id: 1 }])
  expect(calls).toBe(1)
})

test("a record stage after a text source points to from-json and does not run the source", async () => {
  let calls = 0
  const request = Command.make({
    name: "request", description: "", input: Command.NoInput, output: Schema.String, error: Schema.Never,
    execute: () => Effect.sync(() => `${++calls}`)
  })
  const nothing = Command.make({
    name: "nothing", description: "", input: Command.NoInput, output: Schema.Void, error: Schema.Never,
    execute: () => Effect.void
  })
  const fail = (line: string) => Effect.runPromise(Effect.flip(execute(Command.registry(request, nothing), line)).pipe(
    Effect.provide(Session.layer("/"))
  ))
  expect((await fail("request | take 1 | select id")).message)
    .toBe("returns text, not records. Decode it first: request … | from-json | take 1 | select id")
  expect(calls).toBe(0)
  expect((await fail("nothing | take 1")).message).toBe("returns no records, so the only stage it supports is json")
})

test("shell round-trips dynamic rows through save and from-json", async () => {
  const root = await mkdtemp(join(tmpdir(), "effectos-rows-"))
  const layer = Layer.merge(sessionLayer(root, root), Procfs.layer())
  const run = (line: string) => Effect.runPromise(execute(commands, line).pipe(Effect.provide(layer)))
  const adults = [
    { name: "Ada, L.", age: 35, active: true },
    { name: 'Max "M"', age: 42, active: false }
  ]
  try {
    await writeFile(join(root, "input.json"), JSON.stringify([...adults, { name: "Mia", age: 30, active: true }]))
    await run("open input.json | filter age > 30 | save output.csv")
    expect(await readFile(join(root, "output.csv"), "utf8")).toBe(
      'name,age,active\n"Ada, L.",35,true\n"Max ""M""",42,false\n'
    )
    expect(JSON.parse(await run("open output.csv | json"))).toEqual(adults)
    await run('cat input.json | from-json | filter active = false | save "a file.json"')
    expect(JSON.parse(await readFile(join(root, "a file.json"), "utf8"))).toEqual([adults[1]])
    const failure = await Effect.runPromise(Effect.flip(execute(commands,
      "open input.json | filter missing = 1 | save output.csv"
    )).pipe(Effect.provide(layer)))
    expect(failure.message).toContain('no field "missing"')
    expect(JSON.parse(await run("open output.csv | json"))).toEqual(adults)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})
