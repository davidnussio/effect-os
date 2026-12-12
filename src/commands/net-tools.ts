import { Effect, Schema, Stream } from "effect"
import * as Command from "../command"
import { FileSystemError } from "../errors"
import { NetworkError, NetworkTools } from "../network"
import { lines, ProcessManager } from "../processes"
import { Procfs } from "../procfs"
import { currentDirectory } from "../session"

export const nslookup = Command.make({
  name: "nslookup",
  description: "Resolve a hostname to IP addresses",
  input: Schema.Struct({ host: Schema.String }),
  arguments: { positional: ["host"] },
  output: Schema.Array(Schema.Struct({ host: Schema.String, address: Schema.String, family: Schema.Int })),
  error: NetworkError,
  capabilities: ["network"],
  execute: Effect.fnUntraced(function* ({ host }) {
    const records = yield* (yield* NetworkTools).lookup(host)
    return records.map(({ address, family }) => ({ host, address, family }))
  })
})

export const curl = Command.make({
  name: "curl",
  description: "GET an HTTP or HTTPS URL as text (up to 4 MiB)",
  input: Schema.Struct({ url: Schema.String }),
  arguments: { positional: ["url"] },
  output: Schema.String,
  error: NetworkError,
  capabilities: ["network"],
  execute: ({ url }) => Effect.flatMap(NetworkTools, service => service.get(url))
})

export const serve = Command.make({
  name: "serve",
  description: "Serve this directory on localhost (default 8080), or on every interface with serve 8080 0.0.0.0. Run serve 8080 & for a background job",
  input: Schema.Struct({
    port: Schema.optionalKey(Schema.NumberFromString.check(Schema.isInt(), Schema.isBetween({ minimum: 1, maximum: 65535 }))),
    address: Schema.optionalKey(Schema.String)
  }),
  arguments: { positional: ["port", "address"] },
  output: Schema.Void,
  error: NetworkError,
  capabilities: ["network", "read-files"],
  execute: Effect.fnUntraced(function* ({ port = 8080, address }) {
    const directory = yield* currentDirectory
    return yield* (yield* NetworkTools).serve(directory, port, address)
  })
})

const probe = (address: string) => Effect.scoped(Effect.gen(function* () {
  const child = yield* (yield* ProcessManager).spawn(["/bin/ping4", address], { cwd: "/", output: "pipe" })
  // The helper emits just one line of output or one diagnostic.
  const status = yield* child.exit
  if (status.status !== 0) {
    const message = (yield* Stream.runCollect(lines(child.stderr))).join(" ")
    return yield* new NetworkError({ message: message || "ping failed" })
  }
  const [reply] = yield* Stream.runCollect(lines(child.stdout))
  if (reply === "timeout") return null
  if (!reply || !Number.isFinite(Number(reply))) return yield* new NetworkError({ message: "invalid ping result" })
  return Number(reply)
})).pipe(Effect.mapError(error => new NetworkError({ message: error.message })))

export const ping = Command.stream({
  name: "ping",
  description: "Send four IPv4 ICMP echo requests, or ping -c <count> <host>",
  input: Schema.Struct({ argv: Schema.NonEmptyArray(Schema.String) }),
  arguments: { rest: "argv" },
  element: Schema.Struct({ address: Schema.String, sequence: Schema.Int, timeMs: Schema.NullOr(Schema.Number), status: Schema.String }),
  error: NetworkError,
  capabilities: ["network", "spawn-processes"],
  stream: ({ argv }) => Stream.unwrap(Effect.gen(function* () {
    const count = argv.length === 1 ? 4 : argv.length === 3 && argv[0] === "-c" ? Number(argv[1]) : 0
    if (!Number.isInteger(count) || count < 1 || count > 1000) {
      return yield* new NetworkError({ message: "usage: ping [-c 1..1000] <host>" })
    }
    const host = argv.at(-1)!
    const [target] = yield* (yield* NetworkTools).lookup(host, 4)
    if (!target) return yield* new NetworkError({ message: `no IPv4 address for ${host}` })
    const address = target.address
    return Stream.range(1, count).pipe(Stream.mapEffect(Effect.fnUntraced(function* (sequence) {
      if (sequence > 1) yield* Effect.sleep(1000)
      const timeMs = yield* probe(address)
      return { address, sequence, timeMs, status: timeMs === null ? "timeout" : "reply" }
    })))
  }))
})

const tcpStates = ["UNKNOWN", "ESTABLISHED", "SYN-SENT", "SYN-RECV", "FIN-WAIT-1", "FIN-WAIT-2", "TIME-WAIT",
  "CLOSE", "CLOSE-WAIT", "LAST-ACK", "LISTEN", "CLOSING", "NEW-SYN-RECV"]

// Linux procfs stores each 32-bit address word in host byte order (little
// endian on ARM64), while the port is already printed in network order.
const endpoint = (raw: string) => {
  const [hex, port] = raw.split(":")
  const bytes = hex!.match(/.{8}/g)!.flatMap(word => word.match(/../g)!.reverse())
  const address = bytes.length === 4 ? bytes.map(byte => parseInt(byte, 16)).join(".")
    : "[" + bytes.join("").match(/..../g)!.map(pair => parseInt(pair, 16).toString(16)).join(":") + "]"
  return `${address}:${parseInt(port!, 16)}`
}

export const sockets = (protocol: string, text: string) => text.split("\n").flatMap(line => {
  const [, local, peer, code] = line.trim().split(/\s+/)
  const valid = /^(?:[\da-f]{8}|[\da-f]{32}):[\da-f]{4}$/i
  if (!local || !peer || !code || !valid.test(local) || !valid.test(peer)) return []
  const state = protocol.startsWith("udp") && code === "07" ? "UNCONN" : tcpStates[parseInt(code, 16)] ?? code
  return [{ protocol, state, local: endpoint(local), peer: endpoint(peer) }]
})

export const ss = Command.make({
  name: "ss",
  description: "List TCP and UDP sockets",
  input: Command.NoInput,
  output: Schema.Array(Schema.Struct({ protocol: Schema.String, state: Schema.String, local: Schema.String, peer: Schema.String })),
  error: FileSystemError,
  capabilities: ["read-system"],
  execute: () => Effect.gen(function* () {
    const proc = yield* Procfs
    const tables = yield* Effect.forEach(["tcp", "udp", "tcp6", "udp6"], protocol =>
      proc.read(`net/${protocol}`).pipe(
        Effect.catchIf(error => error.code === "ENOENT" && protocol.endsWith("6"), () => Effect.succeed("")),
        Effect.map(text => sockets(protocol, text))
      ))
    return tables.flat()
  })
})

export const netCommands = [ping, curl, nslookup, ss, serve] as const
