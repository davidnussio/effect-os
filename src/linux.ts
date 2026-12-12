import { dlopen } from "bun:ffi"
import { readdirSync } from "node:fs"
import { Context, Effect, Layer, Schema } from "effect"

export class MountError extends Schema.TaggedError<MountError>()("MountError", {
  filesystem: Schema.String,
  target: Schema.String,
  errno: Schema.Int
}) {
  override get message() {
    return `mount ${this.filesystem} on ${this.target} failed (errno ${this.errno})`
  }
}

export class ProcessError extends Schema.TaggedError<ProcessError>()("ProcessError", {
  operation: Schema.String,
  errno: Schema.Int
}) {
  override get message() {
    return `${this.operation} failed (errno ${this.errno})`
  }
}

export const Uname = Schema.Struct({
  sysname: Schema.String,
  nodename: Schema.String,
  release: Schema.String,
  version: Schema.String,
  machine: Schema.String,
  domainname: Schema.String
})
export type Uname = typeof Uname.Type

// effectos_uname writes six NUL-terminated slots of EFFECTOS_UTS_FIELD bytes.
const utsField = 65
export const utsnameBytes = 6 * utsField

export const decodeUtsname = (buffer: Uint8Array): Uname => {
  const decoder = new TextDecoder()
  const slot = (index: number) => {
    const bytes = buffer.subarray(index * utsField, (index + 1) * utsField)
    const end = bytes.indexOf(0)
    return decoder.decode(end < 0 ? bytes : bytes.subarray(0, end))
  }
  return { sysname: slot(0), nodename: slot(1), release: slot(2), version: slot(3), machine: slot(4), domainname: slot(5) }
}

const checked = (operation: string, errno: number) =>
  errno === 0 ? Effect.void : Effect.fail(new ProcessError({ operation, errno }))

export interface SpawnOptions {
  readonly cwd: string
  /** "pipe" exposes stdout and stderr as streams; "inherit" writes them to the console. */
  readonly output: "pipe" | "inherit"
}

/** A child process. stdout and stderr are null unless its output is piped. */
export interface Child {
  readonly pid: number
  readonly stdout: ReadableStream<Uint8Array> | null
  readonly stderr: ReadableStream<Uint8Array> | null
  /** Resolves with the exit code, or null when a signal ended the process. */
  readonly exited: Promise<number | null>
  readonly signal: () => string | null
  /** False once the process has exited and Bun has collected its status. */
  readonly running: () => boolean
  readonly kill: (signal: NodeJS.Signals | number) => void
}

/** Starts a program with Bun. In PID 1, call this only through Linux.spawn. */
export const spawnChild = (argv: ReadonlyArray<string>, { cwd, output }: SpawnOptions): Child => {
  const child = Bun.spawn([...argv], { cwd, stdin: "ignore", stdout: output, stderr: output })
  return {
    pid: child.pid,
    stdout: child.stdout instanceof ReadableStream ? child.stdout : null,
    stderr: child.stderr instanceof ReadableStream ? child.stderr : null,
    exited: child.exited.then(code => child.signalCode ? null : code),
    signal: () => child.signalCode === null ? null : String(child.signalCode),
    running: () => child.exitCode === null && child.signalCode === null,
    kill: signal => child.kill(signal)
  }
}

export class Linux extends Context.Service<Linux, {
  readonly mount: (filesystem: string, target: string) => Effect.Effect<void, MountError>
  readonly uname: Effect.Effect<Uname, ProcessError>
  readonly loadModule: (path: string) => Effect.Effect<void, ProcessError>
  readonly setLink: (name: string, up: boolean) => Effect.Effect<void, ProcessError>
  readonly setIpv4: (name: string, address: string, prefix: number) => Effect.Effect<void, ProcessError>
  /** The interface's IPv4 address as "a.b.c.d/prefix", or null without one. */
  readonly ipv4: (name: string) => Effect.Effect<string | null, ProcessError>
  readonly addDefaultRoute: (gateway: string) => Effect.Effect<void, ProcessError>
  readonly spawn: (argv: ReadonlyArray<string>, options: SpawnOptions) => Effect.Effect<Child, Error>
  readonly reapAdopted: Effect.Effect<void, Error>
  readonly childrenPending: Effect.Effect<boolean, ProcessError>
  readonly stopChildren: (force: boolean) => Effect.Effect<void, ProcessError>
  readonly reboot: Effect.Effect<void, ProcessError>
  readonly poweroff: Effect.Effect<void, ProcessError>
}>()("effect-os/Linux") {}

export const LinuxLive = Layer.effect(Linux, Effect.gen(function* () {
  const library = yield* Effect.acquireRelease(
    Effect.try(() => dlopen("/lib/libeffectos.so", {
      effectos_mount: { args: ["cstring", "cstring"], returns: "int" },
      effectos_reap: { args: ["int"], returns: "int" },
      effectos_children_pending: { args: [], returns: "int" },
      effectos_stop_children: { args: ["int"], returns: "int" },
      effectos_reboot: { args: [], returns: "int" },
      effectos_poweroff: { args: [], returns: "int" },
      effectos_uname: { args: ["ptr"], returns: "int" },
      effectos_load_module: { args: ["cstring"], returns: "int" },
      effectos_link_set: { args: ["cstring", "int"], returns: "int" },
      effectos_ipv4_set: { args: ["cstring", "cstring", "int"], returns: "int" },
      effectos_ipv4_get: { args: ["cstring", "ptr"], returns: "int" },
      effectos_route_default: { args: ["cstring"], returns: "int" }
    })),
    library => Effect.sync(() => library.close())
  )
  const native = library.symbols
  const managed = new Map<number, Child>()
  return Linux.of({
    spawn: (argv, options) => Effect.try(() => {
      const child = spawnChild(argv, options)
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
    reboot: Effect.suspend(() => checked("reboot", native.effectos_reboot())),
    poweroff: Effect.suspend(() => checked("poweroff", native.effectos_poweroff())),
    loadModule: path => Effect.suspend(() => checked(`load module ${path}`, native.effectos_load_module(path))),
    setLink: (name, up) => Effect.suspend(() => checked(`set ${name} ${up ? "up" : "down"}`, native.effectos_link_set(name, up ? 1 : 0))),
    setIpv4: (name, address, prefix) => Effect.suspend(() =>
      checked(`set ${name} address ${address}/${prefix}`, native.effectos_ipv4_set(name, address, prefix))),
    ipv4: name => Effect.suspend(() => {
      const buffer = new Uint8Array(32)
      const errno = native.effectos_ipv4_get(name, buffer)
      if (errno !== 0) return Effect.fail(new ProcessError({ operation: `read ${name} address`, errno }))
      const text = new TextDecoder().decode(buffer.subarray(0, buffer.indexOf(0)))
      return Effect.succeed(text === "" ? null : text)
    }),
    addDefaultRoute: gateway => Effect.suspend(() => checked(`add default route via ${gateway}`, native.effectos_route_default(gateway))),
    uname: Effect.suspend(() => {
      const buffer = new Uint8Array(utsnameBytes)
      const errno = native.effectos_uname(buffer)
      return errno === 0 ? Effect.succeed(decodeUtsname(buffer)) : Effect.fail(new ProcessError({ operation: "uname", errno }))
    }),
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
