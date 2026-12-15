import { expect, test } from "bun:test"
import { Effect } from "effect"
import { interrupt, plant, rows } from "./commands/fiber-tree"
import { makeTraceBuffer } from "./traces"

const settle = Effect.sleep(60)
const options = { fanout: [2, 2], tick: () => 5, closing: 0 }

test("interrupting a fiber closes its whole subtree, children first", () => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
  const { forest, start } = plant(options)
  yield* start
  expect(forest.nodes()).toHaveLength(7)
  const [http, database] = forest.root.children
  yield* interrupt(http!)
  yield* settle
  const subtree = [http!, ...http!.children]
  expect(subtree.map(n => n.state)).toEqual(["closed", "closed", "closed"])
  expect(http!.reason).toBe("interrupted")
  expect(http!.children.map(n => n.reason)).toEqual([`interrupted by ${http!.id}`, `interrupted by ${http!.id}`])
  // The parent is closed only after its children.
  const closed = forest.events.filter(line => line.endsWith("closed") || line.endsWith("after its children"))
  expect(closed.at(-1)).toBe(`${http!.id} http closed after its children`)
  // Siblings and the parent keep running.
  expect([forest.root, database!, ...database!.children].every(n => n.state === "running")).toBe(true)
}))))

test("a failing fiber takes its children down but not its parent", () => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
  const { forest, start } = plant(options)
  yield* start
  const database = forest.root.children[1]!
  database.crash = true
  yield* settle
  expect(database.reason).toBe("failed: database crashed")
  expect(database.children.every(n => n.state === "closed")).toBe(true)
  expect(forest.root.state).toBe("running")
  database.parent!.forks = 1
  yield* settle
  expect(forest.root.children).toHaveLength(3)
  expect(forest.root.children[2]!.children).toHaveLength(2)
}))))

test("closing the scope that owns the root closes every fiber", async () => {
  const { forest, start } = plant(options)
  await Effect.runPromise(Effect.scoped(start))
  expect(forest.nodes().every(n => n.state === "closed")).toBe(true)
  expect(rows(forest, Date.now()).map(row => row.branch + row.text.split(" ").slice(0, 2).join(" ")).join("\n")).toMatch(/^○ #\d+\n├─ ○ #\d+\n│  ├─ ○/)
})

test("each fiber has a span under its parent's, with the end it had", async () => {
  const { tracer, buffer } = makeTraceBuffer(100)
  const { forest, start } = plant(options)
  const spans = await Effect.runPromise(Effect.gen(function* () {
    yield* Effect.scoped(Effect.gen(function* () {
      yield* start
      forest.root.children[1]!.crash = true
      yield* settle
    }))
    return yield* buffer.spans
  }).pipe(Effect.withTracer(tracer)))
  expect(spans).toHaveLength(7)
  const [http, database] = forest.root.children
  const spanOf = (node: typeof http) => spans.find(span => span.name === `fiber ${node!.name}`)!
  const root = spanOf(forest.root)
  expect(root.parent).toBeNull()
  for (const service of [http, database]) {
    expect(spanOf(service)).toMatchObject({ trace: root.trace, parent: root.span })
    for (const worker of service!.children) expect(spanOf(worker).parent).toBe(spanOf(service).span)
  }
  expect(spanOf(database)).toMatchObject({ status: "failed", error: "database crashed" })
  expect(spanOf(http).status).toBe("interrupted")
  // A parent's span ends only after its children's.
  expect(spans.at(-1)!.span).toBe(root.span)
})
