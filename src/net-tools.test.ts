import { expect, test } from "bun:test"
import { Effect, Fiber, Layer, Stream } from "effect"
import { mkdtemp, rm, symlink, writeFile } from "node:fs/promises"
import { networkInterfaces, tmpdir } from "node:os"
import { join } from "node:path"
import { curl, nslookup, ping, serve, sockets } from "./commands/net-tools"
import { Linux } from "./linux"
import { fakeLinux } from "./linux.fake"
import { Network, networkLayer } from "./network"
import { ProcessManager } from "./processes"
import { Session } from "./session"
import { loadSettings, Settings } from "./settings"

test("web boot configures loopback without loading virtio modules or waiting for a NIC", async () => {
  const calls: Array<string> = []
  const record = (call: string) => Effect.sync(() => { calls.push(call) })
  const linux = Layer.succeed(Linux, fakeLinux({
    loadModule: path => record(path),
    setLink: name => record(name),
    setIpv4: (name, ip, prefix) => record(`${name} ${ip}/${prefix}`)
  }))
  const settings = Layer.effect(Settings, loadSettings({
    file: "network.interface = eth0\nnetwork.address = 10.0.2.15/24",
    cmdline: "effectos.network.interface=lo"
  }))
  await Effect.runPromise(Network.pipe(Effect.provide(networkLayer()), Effect.provide(Layer.merge(linux, settings))))
  expect(calls).toEqual(["lo", "lo 127.0.0.1/8"])
})

test("ss decodes the kernel's local and peer addresses and socket states", () => {
  expect(sockets("tcp", "sl local_address rem_address st\n 0: 0100007F:1F90 00000000:0000 0A")).toEqual([
    { protocol: "tcp", state: "LISTEN", local: "127.0.0.1:8080", peer: "0.0.0.0:0" }
  ])
  expect(sockets("udp6", " 1: 00000000000000000000000001000000:0035 00000000000000000000000000000000:0000 07")).toEqual([
    { protocol: "udp6", state: "UNCONN", local: "[0:0:0:0:0:0:0:1]:53", peer: "[0:0:0:0:0:0:0:0]:0" }
  ])
})

test("ping reports a typed reply and passes a numeric address to the managed helper", async () => {
  const manager = ProcessManager.of({
    spawn: argv => {
      expect(argv).toEqual(["/bin/ping4", "127.0.0.1"])
      return Effect.succeed({
        pid: 30, stdout: Stream.succeed(new TextEncoder().encode("0.029\n")), stderr: Stream.empty,
        exit: Effect.succeed({ program: argv[0], status: 0, signal: null })
      })
    }
  })
  const result = await Effect.runPromise(ping.execute({ argv: ["-c", "1", "localhost"] }).pipe(
    Effect.provideService(ProcessManager, manager)
  ))
  expect(result).toEqual([{ address: "127.0.0.1", sequence: 1, timeMs: 0.029, status: "reply" }])
})

test("localhost can be resolved offline and curl rejects non-HTTP URLs", async () => {
  expect(await Effect.runPromise(nslookup.execute({ host: "localhost" }))).toEqual([
    { host: "localhost", family: 4, address: "127.0.0.1" }
  ])
  expect((await Effect.runPromise(Effect.flip(curl.execute({ url: "file:///etc/passwd" }))))._tag).toBe("NetworkError")
})

test("serve reads live files on loopback, refuses links and releases its port on interrupt", async () => {
  const directory = await mkdtemp(join(tmpdir(), "effectos-server-"))
  const listener = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response() })
  const port = listener.port!
  await listener.stop(true)
  const base = `http://127.0.0.1:${port}/`
  const server = Effect.runFork(serve.invoke({ port: String(port) }).pipe(Effect.provide(Session.layer(directory))))
  try {
    const index = join(directory, "index.html")
    await writeFile(index, "First")
    await symlink(index, join(directory, "link"))
    expect(await Effect.runPromise(curl.execute({ url: base }))).toBe("First")
    await writeFile(index, "Second")
    expect(await Effect.runPromise(curl.execute({ url: `http://localhost:${port}/` }))).toBe("Second")
    expect((await fetch(base + "link")).status).toBe(404)
    expect((await fetch(base + "%2e%2e%2findex.html")).status).toBe(404)
    expect((await fetch(base, { method: "POST" })).status).toBe(405)
  } finally {
    await Effect.runPromise(Fiber.interrupt(server))
    await rm(directory, { recursive: true, force: true })
  }
  const next = Bun.serve({ hostname: "127.0.0.1", port, fetch: () => new Response() })
  await next.stop(true)
})

test("serve listens on the address it is given and refuses a name", async () => {
  const directory = await mkdtemp(join(tmpdir(), "effectos-server-"))
  const listener = Bun.serve({ hostname: "0.0.0.0", port: 0, fetch: () => new Response() })
  const port = String(listener.port!)
  await listener.stop(true)
  const start = (address: string) => serve.invoke({ port, address }).pipe(Effect.provide(Session.layer(directory)))
  const server = Effect.runFork(start("0.0.0.0"))
  try {
    await writeFile(join(directory, "index.html"), "Everywhere")
    expect(await Effect.runPromise(curl.execute({ url: `http://127.0.0.1:${port}/` }))).toBe("Everywhere")
    const other = Object.values(networkInterfaces()).flat().find(item => item?.family === "IPv4" && !item.internal)
    if (other) expect(await (await fetch(`http://${other.address}:${port}/`)).text()).toBe("Everywhere")
  } finally {
    await Effect.runPromise(Fiber.interrupt(server))
    await rm(directory, { recursive: true, force: true })
  }
  const failure = await Effect.runPromise(Effect.flip(start("example.com")))
  expect(failure.message).toBe("serve: expected an IPv4 address such as 0.0.0.0, not example.com")
})
