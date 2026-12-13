import { afterAll, beforeAll, expect, test } from "bun:test"
import { Effect, Layer, Logger } from "effect"
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { commands } from "./commands"
import { Linux } from "./linux"
import { fakeLinux } from "./linux.fake"
import { bufferLogger, LogBuffer } from "./logs"
import { networkLayer, parseAddress } from "./network"
import { Procfs } from "./procfs"
import { type Session, sessionLayer } from "./session"
import { loadSettings, Settings } from "./settings"
import { execute } from "./shell"

let sysfs = ""
let modules = ""
beforeAll(async () => {
  sysfs = await mkdtemp(join(tmpdir(), "effectos-net-"))
  // The image lists the driver's modules for its kernel, in load order.
  modules = join(sysfs, "modules")
  await mkdir(join(modules, "7.3.7-1-virt"), { recursive: true })
  await writeFile(join(modules, "7.3.7-1-virt/network.load"), "net/core/failover\ndrivers/net/net_failover\ndrivers/net/virtio_net\n")
  for (const [name, flags, operstate, mac, mtu] of [
    ["lo", "0x9", "unknown", "00:00:00:00:00:00", "65536"],
    ["eth0", "0x1003", "up", "52:54:00:12:34:56", "1500"]
  ] as const) {
    const directory = join(sysfs, "class/net", name)
    await mkdir(directory, { recursive: true })
    for (const [file, text] of [["flags", flags], ["operstate", operstate], ["address", mac], ["mtu", mtu]] as const) {
      await writeFile(join(directory, file), `${text}\n`)
    }
  }
})
afterAll(() => rm(sysfs, { recursive: true, force: true }))

const start = (cmdline: string, program: (calls: Array<string>) => Effect.Effect<unknown, unknown, never>) => {
  const calls: Array<string> = []
  const record = (call: string) => Effect.sync(() => { calls.push(call) })
  const linux = Layer.succeed(Linux, fakeLinux({
    loadModule: path => record(`load ${path}`),
    setLink: (name, up) => record(`${name} ${up ? "up" : "down"}`),
    setIpv4: (name, address, prefix) => record(`${name} ${address}/${prefix}`),
    ipv4: name => Effect.succeed(name === "eth0" ? "10.0.2.15/24" : name === "lo" ? "127.0.0.1/8" : null),
    addDefaultRoute: gateway => record(`default via ${gateway}`)
  }))
  const settings = Layer.effect(Settings, loadSettings({ cmdline, file: "" }))
  const logs = Logger.layer([bufferLogger(LogBuffer.of({ entries: Effect.succeed([]), append: entry => { calls.push(`log ${entry.message}`) } }))])
  return Effect.runPromise(program(calls).pipe(
    Effect.provide(Layer.provideMerge(networkLayer(sysfs, 50, modules), Layer.merge(linux, settings))),
    Effect.provide(logs),
    Effect.as(calls)
  ))
}

test("the network service loads the driver and configures the interface from the settings", async () => {
  const calls = await start("effectos.network.address=10.0.2.15/24 effectos.network.gateway=10.0.2.2", () => Effect.void)
  expect(calls).toEqual([
    `load ${modules}/7.3.7-1-virt/kernel/net/core/failover.ko`,
    `load ${modules}/7.3.7-1-virt/kernel/drivers/net/net_failover.ko`,
    `load ${modules}/7.3.7-1-virt/kernel/drivers/net/virtio_net.ko`,
    "lo up",
    "eth0 up",
    "eth0 10.0.2.15/24",
    "default via 10.0.2.2",
    "log eth0 up with 10.0.2.15/24 via 10.0.2.2",
    // Releasing the service takes the interface down.
    "eth0 down",
    "log eth0 down"
  ])
})

test("ip returns the interfaces as typed data", async () => {
  let output = ""
  await start("", () => execute(commands, "ip | text").pipe(
    Effect.map(text => { output = text }),
    Effect.provide(Layer.merge(sessionLayer("/"), Procfs.layer()))
  ))
  expect(output).toBe([
    "eth0\ttrue\tup\t52:54:00:12:34:56\t1500\t10.0.2.15/24",
    "lo\ttrue\tunknown\t00:00:00:00:00:00\t65536\t127.0.0.1/8",
    ""
  ].join("\n"))
})

test("a missing interface or a bad address fails the service", async () => {
  const missing = await Effect.runPromise(Effect.flip(Effect.tryPromise(() => start("effectos.network.interface=eth9", () => Effect.void))))
  expect(String(missing.cause)).toContain("interface eth9 did not appear")
  const bad = await Effect.runPromise(Effect.flip(Effect.tryPromise(() => start("effectos.network.address=10.0.2.300/24", () => Effect.void))))
  expect(String(bad.cause)).toContain(`network.address must look like 10.0.2.15/24, got "10.0.2.300/24"`)
})

test("addresses are validated", async () => {
  expect(await Effect.runPromise(parseAddress("192.168.1.2/16"))).toEqual({ address: "192.168.1.2", prefix: 16 })
  for (const text of ["10.0.2.15", "10.0.2.15/33", "10.0.2/24", "a.b.c.d/8"]) {
    expect(await Effect.runPromise(Effect.flip(parseAddress(text)).pipe(Effect.map(error => error._tag)))).toBe("NetworkError")
  }
})

test("ip reports a network service that is not running", async () => {
  const error = await Effect.runPromise(Effect.flip(execute(commands, "ip")).pipe(
    Effect.provide(Layer.merge(sessionLayer("/"), Procfs.layer()))
  ))
  expect(error.message).toBe("the network service is not running")
})
