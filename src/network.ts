import { Clock, Context, Effect, Layer, Schema } from "effect"
import { readdir, readFile } from "node:fs/promises"
import { join } from "node:path"
import { attempt, FileSystemError } from "./errors"
import { Linux, ProcessError } from "./linux"
import { log } from "./logs"
import { Settings } from "./settings"

/**
 * The network service. It loads the virtio-net driver, brings up loopback
 * and the configured interface, and assigns the IPv4 address and default
 * gateway from the settings. Releasing it takes the interface down.
 */

export class NetworkError extends Schema.TaggedError<NetworkError>()("NetworkError", {
  message: Schema.String
}) {}

export const Interface = Schema.Struct({
  name: Schema.String,
  up: Schema.Boolean,
  state: Schema.String,
  mac: Schema.String,
  mtu: Schema.Int,
  ipv4: Schema.NullOr(Schema.String)
})
export type Interface = typeof Interface.Type

export class Network extends Context.Service<Network, {
  readonly interfaces: Effect.Effect<ReadonlyArray<Interface>, FileSystemError | ProcessError>
}>()("effect-os/Network") {}

/** Modules under /lib/modules/<release>/kernel, in load order. */
export const networkModules = ["net/core/failover", "drivers/net/net_failover", "drivers/net/virtio_net"] as const

const ipv4Pattern = /^(\d{1,3}(?:\.\d{1,3}){3})\/(\d{1,2})$/

export const parseAddress = (text: string) => {
  const match = ipv4Pattern.exec(text)
  const prefix = Number(match?.[2])
  const valid = match !== null && prefix <= 32 && match[1]!.split(".").every(octet => Number(octet) <= 255)
  return valid
    ? Effect.succeed({ address: match[1]!, prefix })
    : Effect.fail(new NetworkError({ message: `network.address must look like 10.0.2.15/24, got "${text}"` }))
}

const IFF_UP = 0x1

const readInterface = (sysfs: string, name: string) => Effect.gen(function* () {
  const linux = yield* Linux
  const read = (file: string) => {
    const path = join(sysfs, "class/net", name, file)
    return Effect.map(attempt(path, () => readFile(path, "utf8")), text => text.trim())
  }
  return {
    name,
    up: (Number.parseInt(yield* read("flags"), 16) & IFF_UP) !== 0,
    state: yield* read("operstate"),
    mac: yield* read("address"),
    mtu: Number(yield* read("mtu")),
    ipv4: yield* linux.ipv4(name)
  } satisfies Interface
})

const waitFor = (path: string, timeoutMillis: number) => Effect.gen(function* () {
  const deadline = (yield* Clock.currentTimeMillis) + timeoutMillis
  while (true) {
    // A sysfs interface entry is a symlink to a directory.
    if (yield* Effect.promise(() => readdir(path).then(() => true, () => false))) return true
    if ((yield* Clock.currentTimeMillis) >= deadline) return false
    yield* Effect.sleep(20)
  }
})

export const networkLayer = (sysfs = "/sys", waitMillis = 2000) => Layer.effect(Network, Effect.gen(function* () {
  const linux = yield* Linux
  const settings = (yield* Settings).values.network
  const { release } = yield* linux.uname
  for (const module of networkModules) {
    yield* linux.loadModule(`/lib/modules/${release}/kernel/${module}.ko`)
  }
  yield* linux.setLink("lo", true)

  const name = settings.interface
  if (name !== "") {
    if (!(yield* waitFor(join(sysfs, "class/net", name), waitMillis))) {
      return yield* new NetworkError({ message: `interface ${name} did not appear` })
    }
    yield* linux.setLink(name, true)
    yield* Effect.addFinalizer(() => linux.setLink(name, false).pipe(
      Effect.andThen(log("network", `${name} down`)),
      Effect.catch(error => log("network", error.message, "Warn"))
    ))
    if (settings.address !== "") {
      const { address, prefix } = yield* parseAddress(settings.address)
      yield* linux.setIpv4(name, address, prefix)
    }
    if (settings.gateway !== "") yield* linux.addDefaultRoute(settings.gateway)
    yield* log("network", `${name} up${settings.address ? ` with ${settings.address}` : ""}${settings.gateway ? ` via ${settings.gateway}` : ""}`)
  }

  return Network.of({
    interfaces: Effect.gen(function* () {
      const directory = join(sysfs, "class/net")
      const names = yield* attempt(directory, () => readdir(directory))
      return yield* Effect.forEach(names.sort(), name => readInterface(sysfs, name).pipe(Effect.provideService(Linux, linux)))
    })
  })
}))
