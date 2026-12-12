import { Effect, Schema } from "effect"
import * as Command from "../command"
import { InputError } from "../errors"
import { bar, clean, fullScreen, type Screen } from "../terminal"

const monitor = (command: string) => fullScreen(screen => Effect.gen(function* () {
  while (true) {
    const result = yield* screen.run(command)
    const lines = result.trimEnd().split("\n").slice(0, screen.height - 1)
    screen.draw([bar(screen, ` q quit   Every 2s   ${command}`),
      ...lines.map(line => clean(line).slice(0, screen.width))].join("\n"))
    if ((yield* screen.read(2000)) === "q") return
  }
}))

const top = Command.make({
  name: "top", description: "Live processes by resident memory (q exits)",
  input: Command.NoInput, output: Schema.Void, error: InputError, capabilities: ["terminal", "read-system"],
  execute: () => monitor("ps | sort residentBytes desc | select pid name state threads residentBytes")
})
const watch = Command.make({
  name: "watch", description: "Refresh a command every two seconds. Quote pipelines, press q to exit",
  input: Schema.Struct({ command: Schema.NonEmptyArray(Schema.NonEmptyString) }), arguments: { rest: "command" },
  output: Schema.Void, error: InputError, capabilities: Command.allCapabilities,
  execute: ({ command }) => monitor(command.join(" "))
})

const rain = (screen: Screen) => Effect.gen(function* () {
  const height = screen.height - 1
  const drops = Array.from({ length: Math.floor(screen.width/2) }, () => -Math.floor(Math.random()*height))
  while (true) {
    const lines = [bar(screen, " Matrix   q quit")]
    for (let row = 0; row < height; row++) {
      lines.push(drops.map(head => {
        const age = head - row
        if (age < 0 || age > 8) return "  "
        const color = age === 0 ? 97 : age < 4 ? 92 : 32
        return `\x1b[${color}m${String.fromCharCode(33 + Math.floor(Math.random() * 90))} `
      }).join("") + "\x1b[0m")
    }
    screen.draw(lines.join("\n"))
    if ((yield* screen.read(140)) === "q") return
    drops.forEach((y, i) => { drops[i] = y > height+8 ? -Math.floor(Math.random()*height) : y+1 })
  }
})

const game = (screen: Screen) => Effect.gen(function* () {
  const w = Math.min(32, Math.floor((screen.width-2)/2))
  const h = Math.min(16, screen.height-3)
  const middle = Math.floor(h/2)*w + Math.floor(w/2)
  const body = [middle, middle-1, middle-2]
  const food = () => {
    const empty = Array.from({ length: w*h }, (_, i) => i).filter(i => !body.includes(i))
    return empty[Math.floor(Math.random()*empty.length)]
  }
  let apple = food(), direction = 1, paused = false
  const directions: Record<string, number> = {
    "\x1b[A": -w, "\x1b[B": w, "\x1b[C": 1, "\x1b[D": -1, w: -w, a: -1, s: w, d: 1
  }
  const border = "+" + "-".repeat(2*w) + "+"
  while (true) {
    const frame = [bar(screen, ` Snake  ${body.length-3} pts   WASD / arrows   Space pause   q quit   ${paused ? "PAUSED" : ""}`), border]
    for (let y = 0; y < h; y++) {
      let line = "|"
      for (let x = 0; x < w; x++) {
        const cell = y*w + x
        line += cell === apple ? "\x1b[91m()\x1b[0m" : cell === body[0] ? "@@" : body.includes(cell) ? "\x1b[92m[]\x1b[0m" : "  "
      }
      frame.push(line + "|")
    }
    screen.draw([...frame, border].join("\n"))
    const key = yield* screen.read(paused ? undefined : Math.max(90, 270-body.length*5))
    if (key === "q") return
    if (key === " ") { paused = !paused; continue }
    if (paused) continue
    const nextDirection = directions[key]
    if (nextDirection && nextDirection !== -direction) direction = nextDirection
    const head = body[0]!, next = head+direction
    const wall = next < 0 || next >= w*h || (Math.abs(direction) === 1 && Math.floor(head/w) !== Math.floor(next/w))
    if (wall || body.slice(0, -1).includes(next)) break
    body.unshift(next)
    if (next !== apple) body.pop()
    else {
      apple = food()
      if (apple === undefined) break
    }
  }
  screen.draw(bar(screen, ` ${apple === undefined ? "You win!" : "Game over"}  Score ${body.length-3}   Press any key`))
  yield* screen.read()
})

const animation = <const N extends "snake" | "matrix">(name: N) => Command.make({
  name, description: name === "snake" ? "Eat apples with WASD or arrow keys (q exits)" : "Watch falling characters (q exits)",
  input: Command.NoInput, output: Schema.Void, error: InputError, capabilities: ["terminal"],
  execute: () => fullScreen(name === "snake" ? game : rain)
})

export const screens = [top, watch, animation("snake"), animation("matrix")] as const
