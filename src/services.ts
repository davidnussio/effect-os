import { Cause, Clock, Context, DateTime, Effect, Exit, Layer, Ref, Schedule, Schema, Scope } from "effect"
import type { FiberRegistry } from "./fibers"
import { log } from "./logs"

/**
 * The service manager. A system service is a Layer with a name, the names
 * of the services it needs and an optional long-running `run` effect. The
 * manager starts services in graph order, each in its own scope, so a
 * failure blocks only the services that depend on it. Closing the manager's
 * scope releases the services in reverse start order: dependents first.
 */

export const ServiceStatus = Schema.Literals(["starting", "running", "restarting", "failed", "blocked", "stopping", "stopped"])
export type ServiceStatus = typeof ServiceStatus.Type

export const ServiceInfo = Schema.Struct({
  name: Schema.String,
  status: ServiceStatus,
  dependencies: Schema.Array(Schema.String),
  startedAt: Schema.NullOr(Schema.DateTimeUtcFromString),
  restarts: Schema.Int,
  fiber: Schema.NullOr(Schema.String),
  error: Schema.NullOr(Schema.String),
  description: Schema.String
})
export type ServiceInfo = typeof ServiceInfo.Type

export interface ServiceDefinition<Name extends string, Out, E, In, RunIn = never> {
  readonly name: Name
  readonly description: string
  /** Services that must be running first. Their layers provide `In`. */
  readonly dependencies: ReadonlyArray<string>
  readonly layer: Layer.Layer<Out, E, In>
  /** Background work, with the service's own output and its dependencies' services. The manager restarts it when it fails. */
  readonly run?: Effect.Effect<void, unknown, Out | RunIn> | undefined
}

// Layer is invariant in what it provides, so a list of different services
// needs `any` there. ServiceGraph.add keeps each service's own types checked.
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type AnyService = ServiceDefinition<string, any, unknown, unknown, unknown>

export const define = <const Name extends string, Out, E = never, In = never, RunIn = never>(
  definition: ServiceDefinition<Name, Out, E, In, RunIn>
) => definition

/**
 * An ordered set of services. `add` accepts a service only when the
 * services added before it, or the base context, provide everything its
 * layer and run need, so the start order is always valid.
 */
export class ServiceGraph<Provided> {
  private constructor(readonly services: ReadonlyArray<AnyService>) {}

  static make<Base>(): ServiceGraph<Base> {
    return new ServiceGraph<Base>([])
  }

  add<Out, E, In extends Provided, RunIn extends Provided | Out>(
    service: ServiceDefinition<string, Out, E, In, RunIn>
  ): ServiceGraph<Provided | Out> {
    const names = new Set(this.services.map(existing => existing.name))
    if (names.has(service.name)) throw new Error(`Duplicate service: ${service.name}`)
    const unknown = service.dependencies.filter(dependency => !names.has(dependency))
    if (unknown.length > 0) throw new Error(`${service.name} depends on services added later or not at all: ${unknown.join(", ")}`)
    return new ServiceGraph<Provided | Out>([...this.services, service])
  }
}

export class ServiceManager extends Context.Service<ServiceManager, {
  readonly list: Effect.Effect<ReadonlyArray<ServiceInfo>>
}>()("effect-os/ServiceManager") {}

export interface ManagerOptions {
  /** How often and how fast a failed `run` restarts. */
  readonly restartLimit: number
  readonly restartDelayMillis: number
  /** Where the fibers of service runs are listed. */
  readonly fibers?: FiberRegistry["Service"] | undefined
}

const describe = (cause: Cause.Cause<unknown>) => {
  const error = Cause.squash(cause)
  return error instanceof Error ? error.message : String(error)
}

export const makeManager = Effect.fnUntraced(function* (options: ManagerOptions) {
  const state = yield* Ref.make<ReadonlyArray<ServiceInfo>>([])
  const update = (name: string, change: Partial<ServiceInfo>) =>
    Ref.update(state, services => services.map(info => info.name === name ? { ...info, ...change } : info))
  const now = Effect.map(Clock.currentTimeMillis, millis => DateTime.makeUnsafe(millis))

  // Restarts back off exponentially and stop after the limit.
  const restartPolicy = (name: string) => Schedule.max([
    Schedule.exponential(options.restartDelayMillis),
    Schedule.recurs(options.restartLimit)
  ]).pipe(Schedule.tap(() => Ref.get(state).pipe(
    Effect.map(services => services.find(info => info.name === name)?.restarts ?? 0),
    Effect.flatMap(restarts => update(name, { status: "restarting", restarts: restarts + 1 }))
  )))

  const supervise = (service: AnyService, run: Effect.Effect<void, unknown, unknown>) => {
    const attempt = update(service.name, { status: "running" }).pipe(
      Effect.andThen(run),
      // Interruption is shutdown, not a failure to restart.
      Effect.catchCause(cause => Cause.hasInterruptsOnly(cause) ? Effect.interrupt : Effect.fail(describe(cause))),
      Effect.tapError(message => log(service.name, `failed: ${message}`, "Warn"))
    )
    return attempt.pipe(
      Effect.retry(restartPolicy(service.name)),
      Effect.catch(message => Effect.andThen(
        update(service.name, { status: "failed", error: message }),
        log(service.name, `gave up after ${options.restartLimit} restarts`, "Error")
      ))
    )
  }

  /**
   * Starts every service of the graph in the current scope. A service whose
   * dependencies are not all running is marked blocked and not started.
   */
  const start = <Base>(graph: ServiceGraph<unknown>, base: Context.Context<Base>) => Effect.gen(function* () {
    const scope = yield* Effect.scope
    yield* Ref.set(state, graph.services.map(service => ({
      name: service.name,
      status: "blocked",
      dependencies: service.dependencies,
      startedAt: null,
      restarts: 0,
      fiber: null,
      error: null,
      description: service.description
    } satisfies ServiceInfo)))
    // The outputs of the services started so far. Its static type knows
    // nothing, but ServiceGraph.add checked that the services before each
    // service provide what it needs, which is what the casts below rely on.
    let context: Context.Context<never> = base
    const running = new Set<string>()

    for (const service of graph.services) {
      const missing = service.dependencies.filter(dependency => !running.has(dependency))
      if (missing.length > 0) {
        yield* update(service.name, { status: "blocked", error: `needs ${missing.join(", ")}` })
        yield* log(service.name, `not started: needs ${missing.join(", ")}`, "Warn")
        continue
      }
      yield* update(service.name, { status: "starting", error: null })
      const serviceScope = yield* Scope.fork(scope)
      // Finalizers run in reverse order: this one runs last for the service.
      yield* Scope.addFinalizer(serviceScope, update(service.name, { status: "stopped", fiber: null }))
      const built = yield* Layer.buildWithScope(service.layer, serviceScope).pipe(
        Effect.provideContext(context as Context.Context<unknown>),
        Effect.annotateLogs({ service: service.name }),
        Effect.exit
      )
      if (Exit.isFailure(built)) {
        yield* Scope.close(serviceScope, Exit.void)
        yield* update(service.name, { status: "failed", error: describe(built.cause) })
        yield* log(service.name, `failed to start: ${describe(built.cause)}`, "Error")
        continue
      }
      context = Context.merge(context, built.value)
      running.add(service.name)
      yield* update(service.name, { status: "running", startedAt: yield* now })
      if (service.run) {
        const fiber = yield* supervise(service, service.run).pipe(
          Effect.provideContext(context as Context.Context<unknown>),
          Effect.annotateLogs({ service: service.name }),
          Effect.forkIn(serviceScope)
        )
        yield* update(service.name, { fiber: `#${fiber.id}` })
        if (options.fibers) yield* options.fibers.register(service.name, "service", fiber)
      }
      // Registered last, so it runs first when the service is released.
      yield* Scope.addFinalizer(serviceScope, Effect.andThen(
        update(service.name, { status: "stopping" }),
        log(service.name, "stopping")
      ))
    }
  })

  return {
    service: ServiceManager.of({ list: Ref.get(state) }),
    start
  }
})
