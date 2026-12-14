import { afterAll, beforeAll, expect, test } from "bun:test"
import { Effect, Fiber, Layer, Stream } from "effect"
import { mkdtemp, readFile, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { commands } from "./commands"
import { lines, ProcessManager } from "./processes"
import { Procfs } from "./procfs"
import { sessionLayer } from "./session"
import { execute } from "./shell"

let directory = ""
beforeAll(async () => { directory = await mkdtemp(join(tmpdir(), "effectos-proc-")) })
afterAll(() => rm(directory, { recursive: true, force: true }))

const alive = (pid: number) => {
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}

const waitUntil = async (condition: () => boolean, millis = 2000) => {
  const deadline = Date.now() + millis
  while (!condition() && Date.now() < deadline) await Bun.sleep(10)
  return condition()
}

const shell = (line: string) => Effect.runPromise(execute(commands, line).pipe(
  Effect.provide(Layer.merge(sessionLayer(directory), Procfs.layer()))
))

test("lines decodes split UTF-8 chunks", async () => {
  const encoder = new TextEncoder()
  const bytes = encoder.encode("première\nseconde\r\ntroisième")
  const chunks = [bytes.slice(0, 3), bytes.slice(3, 12), bytes.slice(12)]
  expect(await Effect.runPromise(Stream.runCollect(lines(Stream.fromIterable(chunks))))).toEqual(["première", "seconde", "troisième"])
})

test("exec streams stdout and stderr as typed lines", async () => {
  const json = JSON.parse(await shell(`exec sh -c "echo one; echo two >&2; echo three" | json`))
  expect(json.filter((line: { source: string }) => line.source === "stdout")).toEqual([
    { source: "stdout", line: "one" },
    { source: "stdout", line: "three" }
  ])
  expect(json.filter((line: { source: string }) => line.source === "stderr")).toEqual([{ source: "stderr", line: "two" }])
})

test("exec fails with the exit status of a failing program", async () => {
  const error = await Effect.runPromise(Effect.flip(execute(commands, `exec sh -c "echo partial; exit 3"`)).pipe(
    Effect.provide(Layer.merge(sessionLayer(directory), Procfs.layer()))
  ))
  expect(error._tag).toBe("ProcessFailed")
  expect(error.message).toBe("sh exited with status 3")
})

test("ending the stream early stops the process", async () => {
  const pidFile = join(directory, "counter.pid")
  const output = await shell(`exec sh -c 'echo $$ > ${pidFile}; i=0; while true; do i=$((i+1)); echo $i; sleep 0.01; done' | take 2 | select line | text`)
  expect(output).toBe("1\n2\n")
  const pid = Number((await readFile(pidFile, "utf8")).trim())
  expect(await waitUntil(() => !alive(pid))).toBe(true)
})

// Runs a line as the foreground shell does, with a writer for live rows.
const live = (line: string) => {
  const writes: Array<string> = []
  const fiber = Effect.runFork(execute(commands, line, { write: text => { writes.push(text) } }).pipe(
    Effect.provide(Layer.merge(sessionLayer(directory), Procfs.layer()))
  ))
  return { writes, fiber }
}

test("a quick command renders one table at the end, even with a writer", async () => {
  const { writes, fiber } = live(`exec sh -c "echo one; echo three"`)
  expect(await Effect.runPromise(Fiber.join(fiber))).toBe("source  line\nstdout  one\nstdout  three\n")
  expect(writes).toEqual([])
})

test("a slow command writes its rows while it runs", async () => {
  const { writes, fiber } = live(`exec sh -c "echo one; sleep 0.6; echo two"`)
  expect(await waitUntil(() => writes.length > 0)).toBe(true)
  expect(writes).toEqual(["source  line\nstdout  one\n"])
  expect(await Effect.runPromise(Fiber.join(fiber))).toBe("")
  expect(writes).toEqual(["source  line\nstdout  one\n", "stdout  two\n"])

  const text = live(`exec sh -c "echo one; sleep 0.6; echo two" | select line | text`)
  expect(await Effect.runPromise(Fiber.join(text.fiber))).toBe("")
  expect(text.writes.join("")).toBe("one\ntwo\n")
})

test("rows written live stay after an interrupt", async () => {
  const { writes, fiber } = live(`exec sh -c "echo first; exec sleep 60"`)
  expect(await waitUntil(() => writes.length > 0)).toBe(true)
  await Effect.runPromise(Fiber.interrupt(fiber))
  expect(writes).toEqual(["source  line\nstdout  first\n"])
})

test("JSON waits for the last row", async () => {
  const { writes, fiber } = live(`exec sh -c "echo one; sleep 0.4; echo two" | select line | json`)
  expect(JSON.parse(await Effect.runPromise(Fiber.join(fiber)))).toEqual([{ line: "one" }, { line: "two" }])
  expect(writes).toEqual([])
})

test("closing the scope sends SIGTERM, and SIGKILL to a process that ignores it", async () => {
  const program = (script: string) => Effect.gen(function* () {
    const manager = yield* ProcessManager
    const child = yield* manager.spawn(["sh", "-c", script], { cwd: directory, output: "pipe" })
    // Wait until the shell has installed its trap.
    yield* Stream.runHead(lines(child.stdout))
    return child.pid
  })
  const run = (script: string) => Effect.runPromise(Effect.scoped(program(script)).pipe(Effect.provide(ProcessManager.layer(100))))
  const polite = await run("echo ready; sleep 60")
  expect(alive(polite)).toBe(false)
  const started = Date.now()
  const stubborn = await run(`trap "" TERM; echo ready; while true; do sleep 0.05; done`)
  expect(alive(stubborn)).toBe(false)
  expect(Date.now() - started).toBeGreaterThanOrEqual(100)
})

test("interrupting run stops the program", async () => {
  const pidFile = join(directory, "run.pid")
  const fiber = Effect.runFork(execute(commands, `run sh -c 'echo $$ > ${pidFile}; exec sleep 60'`).pipe(
    Effect.provide(Layer.merge(sessionLayer(directory), Procfs.layer()))
  ))
  expect(await waitUntil(() => Bun.file(pidFile).size > 0)).toBe(true)
  const pid = Number((await readFile(pidFile, "utf8")).trim())
  expect(alive(pid)).toBe(true)
  await Effect.runPromise(Fiber.interrupt(fiber))
  expect(await waitUntil(() => !alive(pid))).toBe(true)
})

test("kill signals processes and refuses PID 1 and bad targets", async () => {
  const pidFile = join(directory, "kill.pid")
  const fiber = Effect.runFork(execute(commands, `run sh -c 'echo $$ > ${pidFile}; exec sleep 60'`).pipe(
    Effect.provide(Layer.merge(sessionLayer(directory), Procfs.layer()))
  ))
  expect(await waitUntil(() => Bun.file(pidFile).size > 0)).toBe(true)
  const pid = (await readFile(pidFile, "utf8")).trim()
  expect(await shell(`kill ${pid} INT`)).toBe("")
  expect(await Effect.runPromise(Fiber.join(fiber))).toBe(`program: sh\nstatus: -\nsignal: SIGINT\n`)

  const failure = (line: string) => Effect.runPromise(Effect.flip(execute(commands, line)).pipe(
    Effect.provide(Layer.merge(sessionLayer(directory), Procfs.layer())),
    Effect.map(error => error.message)
  ))
  expect(await failure("kill 1")).toBe("EffectOS stops with poweroff, not with a signal")
  expect(await failure(`kill ${process.pid}`)).toBe("EffectOS stops with poweroff, not with a signal")
  expect(await failure(`kill ${pid}`)).toBe(`no process ${pid}`)
  expect(await failure("kill 999999 WINCHESTER")).toBe("unknown signal WINCHESTER")
  expect(await failure("kill shell")).toBe("the target is a process ID such as 123, a job such as %1 or a fiber such as #12")
  expect(await failure("kill #3 TERM")).toBe("fibers are interrupted, not signalled; leave out the signal")
  expect(await failure("kill #3")).toBe("fibers are tracked only by PID 1")
})

test("exec sleep and run sleep wait with the Effect command, without a process", async () => {
  const spawned: Array<ReadonlyArray<string>> = []
  const manager = ProcessManager.of({ spawn: argv => {
    spawned.push(argv)
    return Effect.die("no process expected")
  } })
  const layer = Layer.mergeAll(sessionLayer(directory), Procfs.layer(), Layer.succeed(ProcessManager, manager))
  const line = (text: string) => Effect.result(execute(commands, text)).pipe(Effect.provide(layer))
  const started = Date.now()
  const exec = await Effect.runPromise(line("exec sleep 120ms"))
  const run = await Effect.runPromise(line("run sleep 0.05"))
  expect(Date.now() - started).toBeGreaterThanOrEqual(160)
  expect(exec._tag).toBe("Success")
  expect(run).toMatchObject({ _tag: "Success" })
  expect(String(run._tag === "Success" && run.success)).toContain("sleep")
  const bad = await Effect.runPromise(line("exec sleep soon"))
  expect(bad).toMatchObject({ _tag: "Failure", failure: { _tag: "SpawnError", program: "sleep" } })
  expect(spawned).toEqual([])

  // Interrupting the command interrupts the wait.
  const fiber = Effect.runFork(line("exec sleep 60"))
  await Bun.sleep(20)
  const before = Date.now()
  await Effect.runPromise(Fiber.interrupt(fiber))
  expect(Date.now() - before).toBeLessThan(100)
})
