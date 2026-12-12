import { Effect, Schema } from "effect"
import * as fs from "node:fs/promises"
import * as Command from "../command"
import { attempt, FileSystemError, InputError } from "../errors"
import { resolvePath } from "../session"
import { bar, clean, fullScreen, type Screen } from "../terminal"

const highlight = (text: string) => text.replace(
  /"[^"]*"|'[^']*'|\b(?:const|export|let|import|return|function|type|number|string|true|false|null|\d+)\b/g,
  token => `\x1b[${/^["']/.test(token) ? 92 : 95}m${token}\x1b[0m`
)
const read = (path: string) => attempt(path, async () => {
  const info = await fs.stat(path)
  if (!info.isFile() || info.size > 2 ** 20) throw new Error("Expected a text file up to 1 MiB")
  const text = await fs.readFile(path, "utf8")
  if (text.includes("\0")) throw new Error("Binary file")
  return text
})

export const editor = (screen: Screen, path: string) => Effect.gen(function* () {
  let saved = yield* read(path).pipe(Effect.catchIf(e => e.code === "ENOENT", () => Effect.succeed("")))
  const color = /\.(ts|json|js)$/.test(path)
  const lines = saved.split("\n").map(line => Array.from(line))
  let y = 0, x = 0, top = 0, left = 0
  let mode: "edit" | "quit" | "search" = "edit"
  let query = "", status = "", dirty = false
  const page = screen.height - 2
  const toolbar = "^S Save   ^X Exit   ^F Find   ^G Help"
  // Keep the file name in view when the directory does not fit the title.
  const room = Math.max(8, screen.width - 30)
  const name = path.length > room ? "…" + path.slice(1 - room) : path
  while (true) {
    top = Math.max(y - page + 1, Math.min(y, top))
    left = Math.max(x - screen.width + 1, Math.min(x, left))
    const frame = [bar(screen, ` EffectOS Editor   ${name}`, dirty ? "Modified" : "")]
    for (let i = top; i < top + page; i++) {
      const chars = lines[i] ?? []
      const part = (a: number, b: number) => {
        const text = clean(chars.slice(a, b).join(""))
        return color ? highlight(text) : text
      }
      frame.push(i === y ? part(left, x) + "\x1b[7m" + clean(chars[x] ?? " ") + "\x1b[0m" + part(x+1, left+screen.width)
        : part(left, left+screen.width))
    }
    frame.push(bar(screen, mode === "quit" ? " Unsaved changes: [s]ave  [d]iscard  [c]ancel"
      : mode === "search" ? " Find: " + query : " " + (status || toolbar), `Ln ${y+1}, Col ${x+1}`))
    screen.draw(frame.join("\n"))
    const key = yield* screen.read()
    status = ""
    const back = key === "\x7f" || key === "\b"
    const enter = key === "\r" || key === "\n"
    const printable = Array.from(key).length === 1 && key >= " " && !back
    if (mode === "search") {
      if (key === "\x18") mode = "edit"
      else if (back) query = Array.from(query).slice(0, -1).join("")
      else if (printable) query += key
      else if (enter) {
        mode = "edit"
        status = "Not found"
        for (let step = 0; query && step <= lines.length; step++) {
          const row = (y + step) % lines.length
          const line = lines[row]!.join("")
          const index = line.indexOf(query, step === 0 ? lines[y]!.slice(0, x+1).join("").length : 0)
          if (index < 0) continue
          y = row
          x = Array.from(line.slice(0, index)).length
          status = "Found " + query
          break
        }
      }
      continue
    }
    if (mode === "quit" && key === "d") return
    if (key === "\x13" || (mode === "quit" && key === "s")) {
      const text = lines.map(row => row.join("")).join("\n")
      const result = yield* Effect.result(attempt(path, () => fs.writeFile(path, text)))
      if (result._tag === "Failure") status = result.failure.message
      else {
        saved = text
        dirty = false
        status = "Saved " + path
        if (mode === "quit") return
      }
      mode = "edit"
      continue
    }
    if (mode === "quit") { mode = "edit"; continue }
    const line = lines[y]!
    switch (key) {
      case "\x18":
        if (!dirty || lines.map(row => row.join("")).join("\n") === saved) return
        mode = "quit"
        break
      case "\x06": mode = "search"; query = ""; break
      case "\x07": status = "Arrows move, PgUp/PgDn scroll. Enter finds, ^X cancels search."; break
      case "\x1b[A": case "\x1b[5~": y = Math.max(0, y - (key.endsWith("A") ? 1 : page)); break
      case "\x1b[B": case "\x1b[6~": y = Math.min(lines.length-1, y + (key.endsWith("B") ? 1 : page)); break
      case "\x1b[D":
        if (x) x--
        else if (y) x = lines[--y]!.length
        break
      case "\x1b[C":
        if (x < line.length) x++
        else if (y+1 < lines.length) { y++; x = 0 }
        break
      case "\x1b[H": case "\x01": x = 0; break
      case "\x1b[F": case "\x05": x = line.length; break
      case "\r": case "\n": lines.splice(++y, 0, line.splice(x)); x = 0; dirty = true; break
      case "\x7f": case "\b":
        if (x) { line.splice(--x, 1); dirty = true }
        else if (y) {
          x = lines[y-1]!.length
          lines[y-1] = lines[y-1]!.concat(line)
          lines.splice(y--, 1)
          dirty = true
        }
        break
      case "\x1b[3~":
        if (x < line.length) { line.splice(x, 1); dirty = true }
        else if (y+1 < lines.length) { lines[y] = line.concat(lines.splice(y+1, 1)[0]!); dirty = true }
        break
      default:
        if (printable || key === "\t") { line.splice(x++, 0, key); dirty = true }
    }
    x = Math.min(x, lines[y]!.length)
  }
})

const pager = (screen: Screen, path: string) => Effect.gen(function* () {
  const lines = (yield* read(path)).split("\n")
  let top = 0, left = 0
  const page = screen.height - 1
  while (true) {
    const rows = lines.slice(top, top + page).map(line => clean(line).slice(left, left + screen.width))
    screen.draw([...rows, bar(screen, ` ${top+1}/${lines.length}   Arrows scroll   Space next   b back   q quit`)].join("\n"))
    const key = yield* screen.read()
    if (key === "q") return
    if (key === "\x1b[C") left += 10
    if (key === "\x1b[D") left = Math.max(0, left-10)
    if (key === "g") top = 0
    if (key === "G") top = lines.length
    if (key === " " || key === "\x1b[6~") top += page
    if (key === "b" || key === "\x1b[5~") top -= page
    if (key === "j" || key === "\x1b[B") top++
    if (key === "k" || key === "\x1b[A") top--
    top = Math.max(0, Math.min(top, lines.length - page))
  }
})

const fileScreen = <const N extends "edit" | "less">(name: N) => Command.make({
  name, description: name === "edit" ? "Edit a text file (^S save, ^F find, ^X exit)" : "Page through a text file (q exits)",
  input: Schema.Struct({ path: Schema.NonEmptyString }), arguments: { positional: ["path"] },
  output: Schema.Void, error: Schema.Union([FileSystemError, InputError]),
  capabilities: name === "edit" ? ["terminal", "read-files", "write-files"] : ["terminal", "read-files"],
  execute: ({ path }) => fullScreen(screen => Effect.flatMap(resolvePath(path), file =>
    name === "edit" ? editor(screen, file) : pager(screen, file)))
})
export const fileScreens = [fileScreen("edit"), fileScreen("less")] as const
