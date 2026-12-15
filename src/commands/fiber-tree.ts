import { Effect, Exit, Cause, Fiber, Schema } from "effect"
import * as Command from "../command"
import { InputError } from "../errors"
import { bar, clip, fullScreen, type Screen } from "../terminal"

/**
 * A tree of real Effect fibers. Each node forks its children into its own
 * scope, so when a node ends for any reason (interrupted, failed) the scope
 * closes and interrupts every child before the node itself is closed. Nobody
 * walks the tree to clean up: structured concurrency does it.
 */

export type NodeState = "running" | "stopping" | "closed"

export interface Node {
  id: string
  readonly name: string
  readonly parent: Node | undefined
  readonly children: Array<Node>
  state: NodeState
  /** Why the node ended, once it did. */
  reason: string
  ticks: number
  lastTick: number
  /** Set by the user: the node fails on its next turn. */
  crash: boolean
  /** Set by the user: children the node forks on its next turn. */
  forks: number
  fiber: Fiber.Fiber<void, string> | undefined
}

export interface Forest {
  readonly root: Node
  readonly events: Array<string>
  readonly nodes: () => Array<Node>
}

export interface Options {
  /** Children per depth: [3, 2] gives the root three children with two each. */
  readonly fanout: ReadonlyArray<number>
  /** Time between turns of a worker. */
  readonly tick: () => number
  /** Pause while a node closes, so the cascade can be watched. */
  readonly closing: number
}

export const defaults: Options = {
  fanout: [3, 2, 1],
  tick: () => 250 + Math.floor(Math.random() * 900),
  closing: 220
}

const services = ["http", "database", "scheduler", "metrics", "cache"]

export const plant = (options: Options = defaults) => {
  const events: Array<string> = []
  let workers = 0
  const log = (line: string) => {
    events.push(line)
    if (events.length > 200) events.shift()
  }
  const node = (name: string, parent: Node | undefined): Node => ({
    id: "#?", name, parent, children: [], state: "running", reason: "",
    ticks: 0, lastTick: 0, crash: false, forks: 0, fiber: undefined
  })
  const root = node("supervisor", undefined)

  const nameFor = (parent: Node | undefined) =>
    parent === undefined ? "supervisor"
      : parent.parent === undefined ? services[parent.children.length % services.length]!
      : `worker-${++workers}`

  // Forks a child into the scope of the running worker that calls it.
  const fork = (parent: Node) => Effect.gen(function* () {
    const child = node(nameFor(parent), parent)
    parent.children.push(child)
    child.fiber = yield* Effect.forkScoped(worker(child, depthOf(child)), { startImmediately: true })
    child.id = `#${child.fiber.id}`
  })

  const depthOf = (n: Node) => {
    let depth = 0
    for (let p = n.parent; p; p = p.parent) depth++
    return depth
  }

  const worker = (self: Node, depth: number): Effect.Effect<void, string> => Effect.gen(function* () {
    for (let i = 0; i < (options.fanout[depth] ?? 0); i++) yield* fork(self)
    while (true) {
      yield* Effect.sleep(options.tick())
      self.ticks++
      self.lastTick = Date.now()
      if (self.crash) return yield* Effect.fail(`${self.name} crashed`)
      for (; self.forks > 0; self.forks--) yield* fork(self)
    }
  }).pipe(
    // Runs first, while the children are still alive.
    Effect.onExit(exit => Effect.sync(() => {
      self.state = "stopping"
      const parent = self.parent
      self.reason = Exit.isSuccess(exit) ? "done"
        : !Cause.hasInterruptsOnly(exit.cause) ? `failed: ${Cause.squash(exit.cause)}`
        : parent && parent.state !== "running" ? `interrupted by ${parent.id}`
        : "interrupted"
      const alive = self.children.filter(child => child.state === "running").length
      log(`${self.id} ${self.name} ${self.reason}` + (alive ? `, closing ${alive} child${alive === 1 ? "" : "ren"}` : ""))
    })),
    // Closing the scope interrupts the children and waits for them.
    Effect.scoped,
    // Runs last: the node is closed only after its whole subtree.
    Effect.onExit(() => Effect.gen(function* () {
      if (options.closing) yield* Effect.sleep(options.closing)
      self.state = "closed"
      log(`${self.id} ${self.name} closed` + (self.children.length ? " after its children" : ""))
      yield* Effect.annotateCurrentSpan("fiber", self.id)
    })),
    // One span per node for its whole life. A child forks inside its
    // parent's span, so `traces` shows the tree; a span is recorded when it
    // ends, so a node appears there once it is closed.
    Effect.withSpan(`fiber ${self.name}`)
  )

  const start = Effect.gen(function* () {
    root.fiber = yield* Effect.forkScoped(worker(root, 0), { startImmediately: true })
    root.id = `#${root.fiber.id}`
    log(`${root.id} supervisor started ${root.children.length} services`)
  })

  const nodes = () => {
    const all: Array<Node> = []
    const visit = (n: Node) => { all.push(n); n.children.forEach(visit) }
    visit(root)
    return all
  }
  return { forest: { root, events, nodes } satisfies Forest, start }
}

/** Interrupts a fiber without waiting for it, so the screen keeps drawing the cascade. */
export const interrupt = (node: Node) =>
  node.fiber && node.state === "running" ? Effect.asVoid(Effect.forkDetach(Fiber.interrupt(node.fiber))) : Effect.void

const colors: Record<NodeState, string> = { running: "92", stopping: "91", closed: "90" }

export const rows = (forest: Forest, now: number) => {
  const lines: Array<{ node: Node, branch: string, text: string }> = []
  const visit = (node: Node, prefix: string, last: boolean, top: boolean) => {
    const branch = top ? "" : prefix + (last ? "└─ " : "├─ ")
    const pulse = node.state === "running" && now - node.lastTick < 160 ? "◉" : node.state === "closed" ? "○" : "●"
    const status = node.state === "running" ? `running  ${node.ticks} turn${node.ticks === 1 ? "" : "s"}` : node.state === "stopping" ? `stopping (${node.reason})` : `closed (${node.reason})`
    lines.push({ node, branch, text: `${pulse} ${node.id.padEnd(5)} ${node.name.padEnd(10)} ${status}` })
    const next = top ? "" : prefix + (last ? "   " : "│  ")
    node.children.forEach((child, i) => visit(child, next, i === node.children.length - 1, false))
  }
  visit(forest.root, "", true, true)
  return lines
}

const help = " ↑↓ select  k interrupt  f fail  n fork  r restart  q quit"

const view = (screen: Screen) => Effect.gen(function* () {
  if (screen.watchSize) yield* Effect.forkScoped(screen.watchSize, { startImmediately: true })
  let tree = plant()
  yield* tree.start
  let selected = 0, top = 0, quitting = false
  while (true) {
    const { forest } = tree
    const nodes = forest.nodes()
    const now = Date.now()
    const lines = rows(forest, now)
    selected = Math.min(selected, lines.length - 1)
    const running = nodes.filter(n => n.state === "running").length
    const logRows = Math.max(0, Math.min(6, screen.height - 8))
    const page = Math.max(1, screen.height - 2 - (logRows ? logRows + 1 : 0))
    top = Math.max(0, Math.min(top, selected), selected - page + 1)
    const frame = [bar(screen, " Fiber tree   Effect structured concurrency", `${running} running, ${nodes.length - running} closed`)]
    for (let i = top; i < top + page; i++) {
      const line = lines[i]
      if (!line) { frame.push(""); continue }
      const text = clip(line.branch + line.text, screen.width - 1)
      const branch = text.slice(0, line.branch.length)
      const colored = `\x1b[90m${branch}\x1b[${colors[line.node.state]}m${text.slice(branch.length)}\x1b[0m`
      frame.push(i === selected ? "\x1b[7m▶\x1b[0m" + colored : " " + colored)
    }
    if (logRows) {
      frame.push("\x1b[90m" + "─".repeat(screen.width) + "\x1b[0m")
      const recent = forest.events.slice(-logRows)
      for (let i = 0; i < logRows; i++) frame.push(clip(recent[i] ?? "", screen.width))
    }
    frame[screen.height - 1] = bar(screen, quitting ? " Closing the supervisor and every fiber under it…" : help)
    screen.draw(frame.join("\n"))

    if (quitting && forest.root.state === "closed") {
      yield* Effect.sleep(700)
      return
    }
    const key = yield* screen.read(120)
    const node = lines[selected]?.node
    if (key === "q") {
      if (quitting || forest.root.state === "closed") return
      quitting = true
      yield* interrupt(forest.root)
    }
    if (quitting) continue
    if (key === "\x1b[A") selected = Math.max(0, selected - 1)
    else if (key === "\x1b[B") selected = Math.min(lines.length - 1, selected + 1)
    else if ((key === "k" || key === "\x1b[3~") && node) yield* interrupt(node)
    else if (key === "f" && node?.state === "running") node.crash = true
    else if (key === "n" && node?.state === "running") node.forks++
    else if (key === "r") {
      yield* interrupt(forest.root)
      tree = plant()
      yield* tree.start
      selected = 0
    }
  }
}).pipe(Effect.scoped)

export const fiberTree = Command.make({
  name: "fiber-tree", description: "Watch a live tree of fibers; ending one closes all of its children (q exits)",
  input: Command.NoInput, output: Schema.Void, error: InputError, capabilities: ["terminal"],
  execute: () => fullScreen(view)
})
