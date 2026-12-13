import { Clock, Context, Effect, Layer, Schema } from "effect"
import { lstat, readdir, readFile } from "node:fs/promises"
import { join } from "node:path"
import { attempt, FileSystemError } from "./errors"
import { Linux, ProcessError } from "./linux"
import { log } from "./logs"
import { Settings } from "./settings"

/**
 * The network service. It loads the image's network driver, brings up loopback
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

/**
 * The modules of the network driver, in load order, as paths under
 * `<root>/<release>/kernel` without `.ko`. The build writes the list for the
 * image's kernel to `network.load`; a kernel with the driver built in has none.
 */
const networkModules = (root: string, release: string) =>
  Effect.promise(() => readFile(join(root, release, "network.load"), "utf8").catch(() => "")).pipe(
    Effect.map(text => text.split("\n").map(line => line.trim()).filter(line => line !== ""))
  )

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

export const networkLayer = (sysfs = "/sys", waitMillis = 2000, modules = "/lib/modules") => Layer.effect(Network, Effect.gen(function* () {
  const linux = yield* Linux
  const settings = (yield* Settings).values.network
  // The browser launcher explicitly requests "lo" only. In that mode the
  // default gateway and eth0 address in effectos.conf do not apply.
  const name = settings.interface === "lo" ? "" : settings.interface
  if (name !== "") {
    const { release } = yield* linux.uname
    for (const module of yield* networkModules(modules, release)) {
      yield* linux.loadModule(join(modules, release, "kernel", `${module}.ko`))
    }
  }
  yield* linux.setLink("lo", true)
  // A browser guest has no NIC. The local demo server still needs IPv4.
  if ((yield* linux.ipv4("lo")) === null) yield* linux.setIpv4("lo", "127.0.0.1", 8)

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

const networkFailure = (action: string) => (error: unknown) =>
  new NetworkError({ message: `${action}: ${error instanceof Error ? error.message : String(error)}` })

const within = (action: string, duration: number) => Effect.timeoutOrElse({
  duration, orElse: () => Effect.fail(new NetworkError({ message: `${action}: timed out` }))
})

// The console buffers text results. Bound both decoded HTTP payloads and
// files served from the guest, whose RAM is also its filesystem.
const maxBytes = 4 * 1024 * 1024

const getText = async (url: string, signal: AbortSignal) => {
  if (typeof fetch !== "function") throw new Error("HTTP requires the Bun runtime")
  if (!/^https?:\/\//i.test(url)) throw new Error("expected an http:// or https:// URL")
  const response = await fetch(url, { signal })
  if (!response.body) return ""
  const reader = response.body.getReader()
  const decoder = new TextDecoder()
  let text = ""
  let bytes = 0
  while (true) {
    const chunk = await reader.read()
    if (chunk.done) break
    bytes += chunk.value.length
    if (bytes > maxBytes) {
      await reader.cancel()
      throw new Error("response exceeds 4 MiB")
    }
    text += decoder.decode(chunk.value, { stream: true })
  }
  return text + decoder.decode()
}

const staticSite = (directory: string) => async (request: Request) => {
  if (request.method !== "GET" && request.method !== "HEAD") return new Response(null, { status: 405 })
  const missing = () => new Response("Not found", { status: 404 })
  try {
    const path = decodeURIComponent(new URL(request.url).pathname)
    const parts = (path.endsWith("/") ? path + "index.html" : path).split("/").filter(Boolean)
    let file = directory
    let info
    for (const part of parts) {
      if (part.startsWith(".") || part.includes("\0")) return missing()
      file = join(file, part)
      info = await lstat(file)
      if (info.isSymbolicLink()) return missing()
    }
    if (!info?.isFile()) return missing()
    if (info.size > maxBytes) return new Response(null, { status: 413 })
    const data = Bun.file(file)
    return new Response(request.method === "HEAD" ? null : data, {
      headers: { "Content-Type": data.type || "application/octet-stream", "Content-Length": String(info.size) }
    })
  } catch {
    return missing()
  }
}

const isIpv4 = (text: string) => ipv4Pattern.test(`${text}/32`) && text.split(".").every(n => Number(n) <= 255)

// Keep runtime-specific operations separate from the command contracts.
// A replacement runtime can override this service without changing commands.
export const NetworkTools = Context.Reference("effect-os/NetworkTools", {
  defaultValue: () => ({
    lookup: (host: string, family: 0 | 4 = 0) => Effect.tryPromise({
      try: async () => {
        if (!host.trim()) throw new Error("expected a hostname")
        if (host === "localhost") return [{ address: "127.0.0.1", family: 4 }]
        if (family === 4 && isIpv4(host)) {
          return [{ address: host, family: 4 }]
        }
        if (!Bun.dns) throw new Error("DNS requires the Bun runtime")
        return await Bun.dns.lookup(host, { family })
      },
      catch: networkFailure(host)
    }).pipe(within(host, 5000)),
    get: (url: string) => Effect.tryPromise({
      try: signal => getText(url, signal),
      catch: networkFailure("curl")
    }).pipe(within("curl", 15000)),
    serve: (directory: string, port: number, address = "127.0.0.1") => Effect.acquireUseRelease(
      Effect.try({
        try: () => {
          if (!Bun.serve) throw new Error("HTTP requires the Bun runtime")
          // A name would be resolved, and could bind an address nobody chose.
          if (!isIpv4(address)) throw new Error(`expected an IPv4 address such as 0.0.0.0, not ${address}`)
          return Bun.serve({ hostname: address, port, fetch: staticSite(directory), development: false })
        },
        catch: networkFailure("serve")
      }),
      () => Effect.never,
      server => Effect.tryPromise({ try: () => server.stop(true), catch: networkFailure("serve") })
    )
  })
})
