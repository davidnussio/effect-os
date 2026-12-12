import { Context, Effect, Option, Queue } from "effect"
import { InputError } from "./errors"
import type { Procfs } from "./procfs"
import type { SessionServices } from "./session"

export interface Screen {
  readonly width: number
  readonly height: number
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
// A status line. The right-hand text stays visible when the message is long.
export const bar = (screen: Screen, message: string, right = "") => {
  const end = right ? ` ${clean(right)} `.slice(0, screen.width) : ""
  const space = screen.width - end.length
  return "\x1b[30;106m" + clean(message).slice(0, space).padEnd(space) + end + "\x1b[0m"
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
      feed = keyboard(key => {
        if (key === "\x03") interrupt()
        else Queue.offerUnsafe(keys, key)
      })
      write("\x1b[?1049h\x1b[?25l\x1b[2J")
      return {
        width: Math.max(20, (process.stdout.columns || 80) - 1),
        height: Math.max(6, (process.stdout.rows || 24) - 1),
        draw: frame => write("\x1b[H" + frame.replaceAll("\n", "\x1b[K\r\n") + "\x1b[J"),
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
