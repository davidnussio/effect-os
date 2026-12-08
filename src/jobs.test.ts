import { afterAll, beforeAll, expect, test } from "bun:test"
import { Effect, Exit, Layer, Scope } from "effect"
import { mkdtemp, readFile, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { commands } from "./commands"
import { Jobs } from "./jobs"
import { Procfs } from "./procfs"
import { sessionLayer } from "./session"
import { execute, parseLine, words } from "./shell"

let directory = ""
beforeAll(async () => { directory = await mkdtemp(join(tmpdir(), "effectos-jobs-")) })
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

const inSession = <A, E>(program: Effect.Effect<A, E, Jobs | Procfs | Exclude<Layer.Success<ReturnType<typeof sessionLayer>>, never>>) =>
  Effect.runPromise(Effect.scoped(program.pipe(Effect.provide(Layer.merge(sessionLayer(directory), Procfs.layer())))))

test("& marks a background job only at the end of the line", async () => {
  expect(await Effect.runPromise(parseLine("ps | take 1 &"))).toEqual({ segments: [["ps"], ["take", "1"]], background: true })
  expect(await Effect.runPromise(parseLine(`cat "a & b"`))).toEqual({ segments: [["cat", "a & b"]], background: false })
  expect((await Effect.runPromise(Effect.flip(parseLine("ps & ls")))).message).toBe("& must end the line")
  expect((await Effect.runPromise(Effect.flip(words("ps &")))).message).toBe("& starts a background job only at the shell prompt")
})

test("a background job runs, is reported once, and fg returns its output", async () => {
  const result = await inSession(Effect.gen(function* () {
    const jobs = yield* Jobs
    const started = yield* jobs.start("exec", execute(commands, `exec sh -c "sleep 0.05; echo hi" | select line | text`))
    const running = (yield* jobs.list).map(job => job.status)
    yield* Effect.sleep(300)
    const finished = (yield* jobs.finished).map(job => `${job.job} ${job.status}`)
    const again = yield* jobs.finished
    const output = yield* jobs.wait(started.job)
    return { started, running, finished, again, output, after: yield* jobs.list }
  }))
  expect(result.started.fiber).toMatch(/^#\d+$/)
  expect(result.running).toEqual(["running"])
  expect(result.finished).toEqual(["1 done"])
  expect(result.again).toEqual([])
  expect(result.output).toBe("hi\n")
  expect(result.after).toEqual([])
})

test("kill %n interrupts a job and stops the program it spawned", async () => {
  const pidFile = join(directory, "job.pid")
  const result = await inSession(Effect.gen(function* () {
    const jobs = yield* Jobs
    yield* jobs.start("sleeper", execute(commands, `exec sh -c 'echo $$ > ${pidFile}; exec sleep 60'`))
    yield* Effect.promise(() => waitUntil(() => Bun.file(pidFile).size > 0))
    const pid = Number((yield* Effect.promise(() => readFile(pidFile, "utf8"))).trim())
    yield* execute(commands, "kill %1")
    const gone = yield* Effect.promise(() => waitUntil(() => !alive(pid)))
    const status = (yield* jobs.list)[0]!.status
    const waited = yield* Effect.flip(jobs.wait())
    return { gone, status, waited: waited.message }
  }))
  expect(result).toEqual({ gone: true, status: "interrupted", waited: "job %1 was interrupted" })
})

test("a failing job reports its error through fg", async () => {
  const message = await inSession(Effect.gen(function* () {
    const jobs = yield* Jobs
    yield* jobs.start("missing", execute(commands, "cat /nonexistent"))
    return (yield* Effect.flip(execute(commands, "fg %1"))).message
  }))
  expect(message).toBe("job %1 failed: ENOENT: no such file or directory, open '/nonexistent'")
})

test("closing the session interrupts its jobs and their programs", async () => {
  const pidFile = join(directory, "session.pid")
  // The session's services live as long as this scope, as in the shell.
  const scope = await Effect.runPromise(Scope.make())
  const context = await Effect.runPromise(Layer.buildWithScope(Layer.merge(sessionLayer(directory), Procfs.layer()), scope))
  await Effect.runPromise(Effect.gen(function* () {
    const jobs = yield* Jobs
    yield* jobs.start("sleeper", execute(commands, `exec sh -c 'echo $$ > ${pidFile}; exec sleep 60'`))
  }).pipe(Effect.provideContext(context)))
  expect(await waitUntil(() => Bun.file(pidFile).size > 0)).toBe(true)
  const pid = Number((await readFile(pidFile, "utf8")).trim())
  expect(alive(pid)).toBe(true)
  await Effect.runPromise(Scope.close(scope, Exit.void))
  expect(await waitUntil(() => !alive(pid))).toBe(true)
})

test("fg and kill name missing jobs", async () => {
  const errors = await inSession(Effect.gen(function* () {
    return [
      (yield* Effect.flip(execute(commands, "fg"))).message,
      (yield* Effect.flip(execute(commands, "fg %4"))).message,
      (yield* Effect.flip(execute(commands, "kill %4"))).message,
      (yield* Effect.flip(execute(commands, "kill %1 TERM"))).message,
      (yield* Effect.flip(execute(commands, "fg job"))).message
    ]
  }))
  expect(errors).toEqual(["no jobs", "no job %4", "no job %4", "jobs are interrupted, not signalled; leave out the signal", "a job looks like %1"])
})
