import { Effect, Schema } from "effect"
import * as fs from "node:fs/promises"
import { basename, dirname, join } from "node:path"
import * as Command from "../command"
import { attempt, FileSystemError, InputError } from "../errors"
import { resolvePath } from "../session"
import { bar, clean, clip, fullScreen, type Screen } from "../terminal"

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

// Changes go to a temporary file beside the target, which then replaces it
// by rename: a failed or interrupted save leaves the original intact. The
// scope owns the temporary file, so it is removed whatever happens, and the
// release has nothing left to remove after the rename.
const write = (path: string, text: string) => Effect.gen(function* () {
  const target = yield* attempt(path, () => fs.realpath(path).catch(e => e.code === "ENOENT" ? path : Promise.reject(e)))
  const mode = yield* attempt(path, () => fs.stat(target).then(info => info.mode & 0o7777, () => 0o644))
  const temp = join(dirname(target), `.${basename(target)}.${process.pid}-${Date.now().toString(36)}.edit`)
  const file = yield* Effect.acquireRelease(
    attempt(temp, () => fs.open(temp, "wx", mode)),
    file => Effect.promise(() => file.close().catch(() => {}).then(() => fs.unlink(temp)).catch(() => {}))
  )
  yield* attempt(temp, async () => {
    await file.writeFile(text)
    await file.sync()
    await file.close()
  })
  yield* attempt(path, () => fs.rename(temp, target))
}).pipe(Effect.scoped)

const title = (screen: Screen, path: string, dirty: boolean) => {
  const prefix = screen.width >= 44 ? " EffectOS Editor   " : ""
  const state = dirty ? (screen.width >= 32 ? "Modified" : "*") : ""
  const room = Math.max(1, screen.width - prefix.length - (state ? state.length + 2 : 0))
  const name = Bun.stringWidth(path) <= room ? path : "…" + clip(path, room - 1, true)
  return bar(screen, prefix + name, state)
}

const shortcuts = [" ^S Save   ^X Exit   ^F Find   ^G Help", " ^S Save ^X Exit ^F Find", "^S ^X ^F", "^S ^X"]

const footer = (screen: Screen, mode: "edit" | "search" | "quit", query: string, status: string, y: number, x: number) => {
  const { width } = screen
  if (mode === "quit") {
    const prompt = width >= 45 ? " Unsaved changes: [s]ave  [d]iscard  [c]ancel"
      : width >= 25 ? "s:save d:discard c:cancel" : "Save? s/d/c"
    return bar(screen, prompt)
  }
  if (mode === "search") {
    const prefix = width >= 10 ? "Find: " : "/"
    return bar(screen, prefix + clip(query, width - prefix.length, true))
  }
  const position = width >= 40 ? `Ln ${y+1}, Col ${x+1}` : `${y+1}:${x+1}`
  const right = position.length + 10 <= width ? position : ""
  const room = width - (right ? right.length + 2 : 0)
  return bar(screen, status || shortcuts.find(text => text.length <= room) || "^S", right)
}

export const editor = (screen: Screen, path: string) => Effect.gen(function* () {
  let saved = yield* read(path).pipe(Effect.catchIf(e => e.code === "ENOENT", () => Effect.succeed("")))
  const color = /\.(ts|json|js)$/.test(path)
  const lines = saved.split("\n").map(line => Array.from(line))
  let y = 0, x = 0, top = 0, left = 0
  let mode: "edit" | "quit" | "search" = "edit"
  let query = "", status = "", dirty = false
  if (screen.watchSize) yield* Effect.forkScoped(screen.watchSize, { startImmediately: true })
  let lastWidth = screen.width
  const paint = (text: string) => color ? highlight(text) : text
  while (true) {
    const { width, height } = screen
    const page = Math.max(1, height - 2)
    top = Math.max(0, y - page + 1, Math.min(y, top, lines.length - page))
    // Only inspect a window around the cursor, even on very long lines.
    const current = lines[y]!
    const cursor = clip(clean(current[x] ?? " "), width) || " "
    const start = Math.max(0, x - width, width > lastWidth ? 0 : Math.min(left, x))
    const before = clip(clean(current.slice(start, x).join("")), width - Bun.stringWidth(cursor), true)
    left = x - Array.from(before).length
    lastWidth = width
    const frame = height >= 3 ? [title(screen, path, dirty)] : []
    for (let i = top; i < top + page; i++) {
      const chars = lines[i] ?? []
      if (i === y) {
        const room = width - Bun.stringWidth(before) - Bun.stringWidth(cursor)
        const after = clip(clean(chars.slice(x+1, x+1+room).join("")), room)
        frame.push(paint(before) + "\x1b[7m" + cursor + "\x1b[0m" + paint(after))
      } else {
        frame.push(paint(clip(clean(chars.slice(left, left+width).join("")), width)))
      }
    }
    if (height >= 2 || mode !== "edit") frame[height - 1] = footer(screen, mode, query, status, y, x)
    screen.draw(frame.join("\n"))
    const key = yield* screen.read()
    if (key === "") continue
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
          if (step && step % 1024 === 0) yield* Effect.yieldNow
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
      const result = yield* Effect.result(write(path, text))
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
}).pipe(Effect.scoped)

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
