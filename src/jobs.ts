import { Cause, Clock, Context, DateTime, Effect, Exit, Fiber, Layer, Option, Schema } from "effect"
import { FiberRegistry } from "./fibers"

/**
 * Background jobs of one shell session. A job is a fiber in the session's
 * scope, so jobs that are still running when the session ends are
 * interrupted, and the scopes they opened, such as spawned programs, close.
 */

export const JobStatus = Schema.Literals(["running", "done", "failed", "interrupted"])
export type JobStatus = typeof JobStatus.Type

export const JobInfo = Schema.Struct({
  job: Schema.Int,
  fiber: Schema.String,
  status: JobStatus,
  command: Schema.String,
  startedAt: Schema.DateTimeUtcFromString
})
export type JobInfo = typeof JobInfo.Type

export class JobError extends Schema.TaggedError<JobError>()("JobError", {
  job: Schema.String,
  message: Schema.String
}) {}

const describe = (cause: Cause.Cause<unknown>) => {
  const error = Cause.squash(cause)
  return error instanceof Error ? error.message : String(error)
}

interface Job {
  info: JobInfo
  readonly fiber: Fiber.Fiber<string, unknown>
  reported: boolean
}

export class Jobs extends Context.Service<Jobs, {
  /** Runs a command in the background. Its result is the rendered output. */
  readonly start: <R>(command: string, run: Effect.Effect<string, unknown, R>) => Effect.Effect<JobInfo, never, R>
  readonly list: Effect.Effect<ReadonlyArray<JobInfo>>
  /** Finished jobs not reported yet; each is returned once. */
  readonly finished: Effect.Effect<ReadonlyArray<JobInfo>>
  /** Waits for a job (the newest when omitted), removes it and returns its output. Interrupting the wait interrupts the job. */
  readonly wait: (job?: number) => Effect.Effect<string, JobError>
  readonly interrupt: (job: number) => Effect.Effect<void, JobError>
}>()("effect-os/Jobs") {
  static readonly layer = Layer.effect(Jobs, Effect.gen(function* () {
    const scope = yield* Effect.scope
    const registry = yield* Effect.serviceOption(FiberRegistry)
    const jobs = new Map<number, Job>()
    let next = 1

    const find = (id: number | undefined) => {
      const job = id === undefined ? [...jobs.values()].at(-1) : jobs.get(id)
      return job ? Effect.succeed(job) : Effect.fail(new JobError({ job: id === undefined ? "%" : `%${id}`, message: id === undefined ? "no jobs" : `no job %${id}` }))
    }

    return Jobs.of({
      start: (command, run) => Effect.gen(function* () {
        const id = next++
        const fiber = yield* Effect.forkIn(run, scope)
        const startedAt = DateTime.makeUnsafe(yield* Clock.currentTimeMillis)
        const job: Job = {
          info: { job: id, fiber: `#${fiber.id}`, status: "running", command, startedAt },
          fiber,
          reported: false
        }
        jobs.set(id, job)
        fiber.addObserver(exit => {
          const status: JobStatus = Exit.isSuccess(exit) ? "done" : Cause.hasInterruptsOnly(exit.cause) ? "interrupted" : "failed"
          job.info = { ...job.info, status }
        })
        if (Option.isSome(registry)) yield* registry.value.register(`%${id} ${command}`, "job", fiber)
        return job.info
      }),
      list: Effect.sync(() => [...jobs.values()].map(job => job.info)),
      finished: Effect.sync(() => [...jobs.values()]
        .filter(job => job.info.status !== "running" && !job.reported)
        .map(job => {
          job.reported = true
          return job.info
        })),
      wait: id => Effect.gen(function* () {
        const job = yield* find(id)
        const label = `%${job.info.job}`
        const exit = yield* Fiber.await(job.fiber).pipe(Effect.onInterrupt(() => Fiber.interrupt(job.fiber)))
        jobs.delete(job.info.job)
        if (Exit.isSuccess(exit)) return exit.value
        return yield* new JobError({
          job: label,
          message: Cause.hasInterruptsOnly(exit.cause) ? `job ${label} was interrupted` : `job ${label} failed: ${describe(exit.cause)}`
        })
      }),
      interrupt: id => Effect.flatMap(find(id), job => Fiber.interrupt(job.fiber))
    })
  }))
}
