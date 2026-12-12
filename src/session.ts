import { Context, Effect, Layer, Ref } from "effect"
import { resolve } from "node:path"
import type { Progress } from "./commands/tour"
import { home } from "./playground"
import { Jobs } from "./jobs"
import { ProcessManager } from "./processes"

/** State owned by one shell session. Commands never change the process cwd. */
export class Session extends Context.Service<Session, {
  readonly tour: Progress
  readonly history: string[]
  readonly home: string
  readonly cwd: Ref.Ref<string>
}>()("effect-os/Session") {
  static readonly layer = (cwd: string, homeDirectory = home) => Layer.effect(Session,
    Effect.map(Ref.make(cwd), cwd => Session.of({
      cwd, home: homeDirectory, history: [], tour: { done: new Set() }
    }))
  )
}

export const currentDirectory = Effect.gen(function* () {
  const session = yield* Session
  return yield* Ref.get(session.cwd)
})

/** Resolves a path against the session's working directory. */
export const expandHome = (path: string, directory: string) =>
  path === "~" || path.startsWith("~/") ? directory + path.slice(1) : path

export const resolvePath = (path: string) => Effect.gen(function* () {
  const session = yield* Session
  return resolve(yield* Ref.get(session.cwd), expandHome(path, session.home))
})

/** What every shell session provides to its commands: its own state, a process manager and its jobs. */
export type SessionServices = Session | ProcessManager | Jobs

export const sessionLayer = (cwd: string, homeDirectory = home) => Layer.mergeAll(Session.layer(cwd, homeDirectory), ProcessManager.layer(), Jobs.layer)
