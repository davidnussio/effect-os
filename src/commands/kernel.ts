import { Effect, Option, Schema } from "effect"
import * as Command from "../command"
import { FileSystemError } from "../errors"
import { Linux, MountError, ProcessError, Uname } from "../linux"
import { Interface, Network } from "../network"
import { parseMounts, Procfs } from "../procfs"
import { resolvePath } from "../session"

/** The command needs a native service that only PID 1 loads. */
export class ServiceUnavailableError extends Schema.TaggedError<ServiceUnavailableError>()("ServiceUnavailableError", {
  service: Schema.String,
  message: Schema.String
}) {}

const linux = Effect.flatMap(Effect.serviceOption(Linux), Option.match({
  onNone: () => Effect.fail(new ServiceUnavailableError({ service: "Linux", message: "this command needs the Linux service of PID 1" })),
  onSome: Effect.succeed
}))

export const uname = Command.make({
  name: "uname",
  description: "Show kernel and machine identification",
  input: Command.NoInput,
  output: Uname,
  error: Schema.Union([ProcessError, ServiceUnavailableError]),
  capabilities: ["read-system"],
  execute: () => Effect.flatMap(linux, service => service.uname)
})

export const MountEntry = Schema.Struct({
  source: Schema.String,
  target: Schema.String,
  type: Schema.String,
  options: Schema.Array(Schema.String)
})

export const mount = Command.make({
  name: "mount",
  description: "List mounted filesystems, or mount a filesystem type on a directory",
  input: Schema.Struct({
    type: Schema.optionalKey(Schema.String),
    target: Schema.optionalKey(Schema.String)
  }).check(Schema.makeFilter(input =>
    (input.type === undefined) === (input.target === undefined) || "give both a filesystem type and a target, or neither"
  )),
  output: Schema.Array(MountEntry),
  error: Schema.Union([FileSystemError, MountError, ServiceUnavailableError]),
  arguments: { positional: ["type", "target"] },
  capabilities: ["read-system", "mount"],
  execute: Effect.fn("mount")(function* ({ type, target }) {
    if (type !== undefined && target !== undefined) {
      const service = yield* linux
      yield* service.mount(type, yield* resolvePath(target))
    }
    const procfs = yield* Procfs
    return parseMounts(yield* procfs.read("mounts"))
  })
})

export const ip = Command.make({
  name: "ip",
  description: "List network interfaces with their state and IPv4 address",
  input: Command.NoInput,
  output: Schema.Array(Interface),
  error: Schema.Union([FileSystemError, ProcessError, ServiceUnavailableError]),
  capabilities: ["read-system"],
  execute: () => Effect.gen(function* () {
    const network = yield* Effect.serviceOption(Network)
    if (Option.isNone(network)) {
      return yield* new ServiceUnavailableError({ service: "Network", message: "the network service is not running" })
    }
    return yield* network.value.interfaces
  })
})
