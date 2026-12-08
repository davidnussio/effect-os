import { Context, Effect, Layer, Ref } from "effect"
import { resolve } from "node:path"
import { Jobs } from "./jobs"
import { ProcessManager } from "./processes"

/** State owned by one shell session. Commands never change the process cwd. */
export class Session extends Context.Service<Session, {
  readonly cwd: Ref.Ref<string>
}>()("effect-os/Session") {
  static readonly layer = (cwd: string) => Layer.effect(Session, Effect.map(Ref.make(cwd), cwd => Session.of({ cwd })))
}

export const currentDirectory = Effect.gen(function* () {
  const session = yield* Session
  return yield* Ref.get(session.cwd)
})

/** Resolves a path against the session's working directory. */
export const resolvePath = (path: string) => Effect.map(currentDirectory, cwd => resolve(cwd, path))

/** What every shell session provides to its commands: its own state, a process manager and its jobs. */
export type SessionServices = Session | ProcessManager | Jobs

export const sessionLayer = (cwd: string) => Layer.mergeAll(Session.layer(cwd), ProcessManager.layer(), Jobs.layer)
