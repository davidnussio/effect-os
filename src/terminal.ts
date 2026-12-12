import { Context, Effect, Option, Queue } from "effect"
import { InputError } from "./errors"
import type { Procfs } from "./procfs"
import type { SessionServices } from "./session"

export interface Screen {
  readonly width: number
  readonly height: number
  /** While running, dimension changes wake a pending read with an empty string. */
  readonly watchSize?: Effect.Effect<never>
  readonly draw: (frame: string) => void
  readonly read: (timeout?: number) => Effect.Effect<string>
  readonly run: (line: string) => Effect.Effect<string, InputError, SessionServices | Procfs>
}

// Only foreground console commands get the keyboard. Jobs and schedules
// cannot take over readline. Scope release restores the screen on Ctrl+C.
export class Terminal extends Context.Service<Terminal, {
  acquire: Effect.Effect<Screen, InputError>
  release: Effect.Effect<void>
}>()("effect-os/Terminal") {}

export const fullScreen = <E, R>(use: (screen: Screen) => Effect.Effect<void, E, R>) => Effect.gen(function* () {
  const terminal = yield* Effect.serviceOption(Terminal)
  if (Option.isNone(terminal)) return yield* new InputError({ command: "", message: "requires a foreground terminal" })
  return yield* Effect.acquireUseRelease(terminal.value.acquire, use, () => terminal.value.release)
})

export const clean = (text: string) => text.replace(/[\x00-\x1f\x7f-\x9f]/g, " ")
// Clip by terminal cells, without splitting a wide character at the edge.
export const clip = (text: string, width: number, fromEnd = false) => {
  if (Bun.stringWidth(text) <= width) return text
  const chars = Array.from(text)
  if (fromEnd) chars.reverse()
  let n = 0
  for (const char of chars) {
    width -= Bun.stringWidth(char)
    if (width < 0) break
    n++
  }
  const kept = chars.slice(0, n)
  return (fromEnd ? kept.reverse() : kept).join("")
}
// A status line. The right-hand text stays visible when the message is long.
export const bar = (screen: Screen, message: string, right = "") => {
  const end = right ? clip(` ${clean(right)} `, screen.width) : ""
  const space = screen.width - Bun.stringWidth(end)
  const start = clip(clean(message), space)
  return "\x1b[30;106m" + start + " ".repeat(space - Bun.stringWidth(start)) + end + "\x1b[0m"
}

// CSI sequences and UTF-8 characters can span serial reads.
export const keyboard = (emit: (key: string) => void) => {
  const decoder = new TextDecoder()
  let pending = ""
  return (data: Uint8Array) => {
    for (const char of decoder.decode(data, { stream: true })) {
      if (!pending && char !== "\x1b") { emit(char); continue }
      pending += char
      if (pending === "\x1b" || pending === "\x1b[" || pending === "\x1bO") continue
      if (pending.length > 16 || /[A-Za-z~]$/.test(char) || pending.length === 2) {
        emit(pending)
        pending = ""
      }
    }
  }
}

export const consoleTerminal = (run: Screen["run"], interrupt: () => void) => {
  let feed: ((data: Uint8Array) => void) | undefined
  const write = (s: string) => { process.stdout.write(s) }
  const service = Terminal.of({
    acquire: Effect.gen(function* () {
      if (feed) return yield* new InputError({ command: "", message: "terminal already in use" })
      const keys = yield* Queue.sliding<string>(4096)
      let width = process.stdout.columns || 80
      let height = process.stdout.rows || 24
      let previous: string[] = []
      let waitingForSize = false
      const resize = (cols: number, rows: number) => {
        if (!cols || !rows || (cols === width && rows === height)) return
        width = cols
        height = rows
        previous = []
        Queue.offerUnsafe(keys, "")
      }
      feed = keyboard(key => {
        const position = /^\x1b\[(\d{1,4});(\d{1,4})R$/.exec(key)
        if (position) {
          if (waitingForSize) resize(Number(position[2]), Number(position[1]))
          waitingForSize = false
        } else if (key === "\x03") interrupt()
        else Queue.offerUnsafe(keys, key)
      })
      write("\x1b[?1049h\x1b[?25l\x1b[2J")
      return {
        get width() { return width },
        get height() { return height },
        // QEMU's UART doesn't forward host window changes. Ask the terminal
        // for the cursor position after moving to the bottom-right corner.
        watchSize: process.pid === 1
          ? Effect.forever(Effect.andThen(
            Effect.sync(() => {
              waitingForSize = true
              write("\x1b7\x1b[9999;9999H\x1b[6n\x1b8")
            }),
            Effect.sleep(400)
          ))
          : Effect.callback<never>(() => {
            const update = () => resize(process.stdout.columns, process.stdout.rows)
            process.stdout.on("resize", update)
            update()
            return Effect.sync(() => { process.stdout.off("resize", update) })
          }),
        draw: frame => {
          // Address rows directly. Erasing after a full-width line would
          // erase its last cell, and a newline on the last row would scroll.
          const rows = frame.split("\n", height)
          let output = ""
          for (let i = 0; i < Math.max(rows.length, previous.length); i++) {
            if (rows[i] !== previous[i]) output += `\x1b[${i + 1};1H\x1b[2K${rows[i] ?? ""}`
          }
          if (output) write("\x1b[?7l" + output + "\x1b[?7h")
          previous = rows
        },
        read: timeout => timeout === undefined ? Queue.take(keys) : Queue.take(keys).pipe(
          Effect.timeoutOption(timeout), Effect.map(Option.getOrElse(() => ""))
        ),
        run
      } satisfies Screen
    }),
    release: Effect.sync(() => {
      feed = undefined
      write("\x1b[0m\x1b[?25h\x1b[?1049l")
    })
  })
  return { service, route: (data: Uint8Array, forward: () => void) => feed ? feed(data) : forward() }
}
