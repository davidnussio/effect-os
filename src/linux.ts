import { dlopen } from "bun:ffi"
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

export class Linux extends Context.Service<Linux, {
  readonly mount: (filesystem: string, target: string) => Effect.Effect<void, MountError>
}>()("effect-os/Linux") {}

export const LinuxLive = Layer.effect(Linux, Effect.gen(function* () {
  const library = yield* Effect.acquireRelease(
    Effect.try(() => dlopen("/lib/libeffectos.so", {
      effectos_mount: { args: ["cstring", "cstring"], returns: "int" }
    })),
    library => Effect.sync(() => library.close())
  )
  return Linux.of({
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
