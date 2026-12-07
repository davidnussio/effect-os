import { dlopen } from "bun:ffi"
import { readdirSync } from "node:fs"
import { Context, Data, Effect, Layer } from "effect"

export class MountError extends Data.TaggedError("MountError")<{
  readonly filesystem: string
  readonly target: string
  readonly errno: number
}> {
  override get message() {
    return `mount ${this.filesystem} on ${this.target} failed (errno ${this.errno})`
  }
}

export class ProcessError extends Data.TaggedError("ProcessError")<{
  readonly operation: string
  readonly errno: number
}> {
  override get message() {
    return `${this.operation} failed (errno ${this.errno})`
  }
}

const checked = (operation: string, errno: number) =>
  errno === 0 ? Effect.void : Effect.fail(new ProcessError({ operation, errno }))

export class Linux extends Context.Service<Linux, {
  readonly mount: (filesystem: string, target: string) => Effect.Effect<void, MountError>
  readonly spawn: (
    argv: ReadonlyArray<string>,
    options: { readonly cwd: string }
  ) => Effect.Effect<Bun.Subprocess<"ignore", "inherit", "inherit">, Error>
  readonly reapAdopted: Effect.Effect<void, Error>
  readonly childrenPending: Effect.Effect<boolean, ProcessError>
  readonly stopChildren: (force: boolean) => Effect.Effect<void, ProcessError>
  readonly poweroff: Effect.Effect<void, ProcessError>
}>()("effect-os/Linux") {}

export const LinuxLive = Layer.effect(Linux, Effect.gen(function* () {
  const library = yield* Effect.acquireRelease(
    Effect.try(() => dlopen("/lib/libeffectos.so", {
      effectos_mount: { args: ["cstring", "cstring"], returns: "int" },
      effectos_reap: { args: ["int"], returns: "int" },
      effectos_children_pending: { args: [], returns: "int" },
      effectos_stop_children: { args: ["int"], returns: "int" },
      effectos_poweroff: { args: [], returns: "int" }
    })),
    library => Effect.sync(() => library.close())
  )
  const native = library.symbols
  const managed = new Map<number, Bun.Subprocess<"ignore", "inherit", "inherit">>()
  return Linux.of({
    spawn: (argv, { cwd }) => Effect.try(() => {
      const child = Bun.spawn([...argv], { cwd, stdin: "ignore", stdout: "inherit", stderr: "inherit" })
      managed.set(child.pid, child)
      const forget = () => {
        if (managed.get(child.pid) === child) managed.delete(child.pid)
      }
      child.exited.then(forget, forget)
      return child
    }),
    reapAdopted: Effect.gen(function* () {
      // Scan all PIDs per notification: Linux may coalesce several SIGCHLDs.
      // waitpid can reap only our children. Skip every PID still owned by Bun.
      const entries = yield* Effect.try(() => readdirSync("/proc"))
      for (const entry of entries) {
        const pid = Number(entry)
        if (Number.isInteger(pid) && pid > 1 && !managed.has(pid)) {
          yield* checked(`waitpid(${pid})`, native.effectos_reap(pid))
        }
      }
    }),
    childrenPending: Effect.gen(function* () {
      const result = native.effectos_children_pending()
      if (result < 0) return yield* new ProcessError({ operation: "waitid", errno: -result })
      return result === 1
    }),
    stopChildren: force => Effect.suspend(() =>
      checked("signal children", native.effectos_stop_children(force ? 1 : 0))),
    poweroff: Effect.suspend(() => checked("poweroff", native.effectos_poweroff())),
    mount: Effect.fn("Linux.mount")(function* (filesystem, target) {
      const errno = library.symbols.effectos_mount(filesystem, target)
      if (errno !== 0) return yield* new MountError({ filesystem, target, errno })
    })
  })
}))

export const mountEarlyFilesystems = Effect.gen(function* () {
  const linux = yield* Linux
  yield* linux.mount("proc", "/proc")
  yield* linux.mount("sysfs", "/sys")
  yield* linux.mount("devtmpfs", "/dev")
})
