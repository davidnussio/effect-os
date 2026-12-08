import { Clock, Context, DateTime, Effect, Fiber, Option, Schema } from "effect"

/**
 * The fibers of PID 1 that someone can name: service runs, schedules, and
 * jobs once the shell starts them. Interruption is the only way to stop a fiber;
 * signals are for Linux processes.
 */

export const FiberOwner = Schema.Literals(["service", "schedule", "job"])
export type FiberOwner = typeof FiberOwner.Type

export const FiberInfo = Schema.Struct({
  id: Schema.String,
  name: Schema.String,
  owner: FiberOwner,
  startedAt: Schema.DateTimeUtcFromString
})
export type FiberInfo = typeof FiberInfo.Type

export class FiberError extends Schema.TaggedError<FiberError>()("FiberError", {
  id: Schema.String,
  message: Schema.String
}) {}

export class FiberRegistry extends Context.Service<FiberRegistry, {
  /** Lists the fiber until it ends. */
  readonly register: (name: string, owner: FiberOwner, fiber: Fiber.Fiber<unknown, unknown>) => Effect.Effect<string>
  readonly list: Effect.Effect<ReadonlyArray<FiberInfo>>
  /** Interrupts a job's fiber. Service and schedule fibers belong to their managers. */
  readonly interrupt: (id: string) => Effect.Effect<void, FiberError>
}>()("effect-os/FiberRegistry") {}

export const makeFiberRegistry = () => {
  const fibers = new Map<string, { readonly info: FiberInfo; readonly fiber: Fiber.Fiber<unknown, unknown> }>()
  return FiberRegistry.of({
    register: (name, owner, fiber) => Effect.gen(function* () {
      const id = `#${fiber.id}`
      const startedAt = DateTime.makeUnsafe(yield* Clock.currentTimeMillis)
      fibers.set(id, { info: { id, name, owner, startedAt }, fiber })
      fiber.addObserver(() => { fibers.delete(id) })
      return id
    }),
    list: Effect.sync(() => [...fibers.values()].map(entry => entry.info)),
    interrupt: id => Effect.gen(function* () {
      const entry = Option.fromNullishOr(fibers.get(id))
      if (Option.isNone(entry)) return yield* new FiberError({ id, message: `no fiber ${id}` })
      if (entry.value.info.owner === "service") {
        return yield* new FiberError({ id, message: `${id} runs the ${entry.value.info.name} service, which the service manager stops` })
      }
      if (entry.value.info.owner === "schedule") {
        const name = entry.value.info.name.replace(/^schedule /, "")
        return yield* new FiberError({ id, message: `${id} runs the schedule ${name}; cancel it with unschedule ${name}` })
      }
      yield* Fiber.interrupt(entry.value.fiber)
    })
  })
}
