import { afterAll, beforeAll, expect, test } from "bun:test"
import { DateTime, Effect, Layer, Schema } from "effect"
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import * as Command from "./command"
import { commands } from "./commands"
import type { FileEntry } from "./commands/files"
import { renderText } from "./render"
import { Procfs } from "./procfs"
import { type Session, type SessionServices, sessionLayer } from "./session"
import { execute, words } from "./shell"

let root = ""
beforeAll(async () => {
  root = await realpath(await mkdtemp(join(tmpdir(), "effectos-")))
  await mkdir(join(root, "sub"))
  await writeFile(join(root, "hello.txt"), "hello\n")
})
afterAll(() => rm(root, { recursive: true, force: true }))

const inSession = <A, E>(effect: Effect.Effect<A, E, SessionServices | Procfs>, cwd = root) =>
  Effect.runPromise(Effect.provide(effect, Layer.merge(sessionLayer(cwd), Procfs.layer(join(root, "proc")))))

test("the registry keeps each command's input and result types", () => {
  const pwd: Effect.Effect<string, never, Session> = commands.run("pwd", {})
  const ls: Effect.Effect<ReadonlyArray<FileEntry>, unknown, Session> = commands.run("ls", { path: "/" })
  // @ts-expect-error cat requires a path
  commands.run("cat", {})
  // @ts-expect-error pid returns a record, not a string
  const pid: Effect.Effect<string> = commands.run("pid", {})
  // @ts-expect-error there is no such command
  commands.run("bogus", {})
  expect([pwd, ls, pid]).toHaveLength(3)
})

test("command names are unique", () => {
  const make = () => Command.make({
    name: "same",
    description: "",
    input: Command.NoInput,
    output: Schema.Void,
    error: Schema.Never,
    execute: () => Effect.void
  })
  expect(() => Command.registry(make(), make())).toThrow("Duplicate command: same")
})

test("ls returns typed entries, and the shell renders the same data", async () => {
  const entries = await inSession(commands.run("ls", {}))
  expect(entries.map(({ name, type, size }) => ({ name, type, size }))).toEqual([
    { name: "hello.txt", type: "file", size: 6 },
    { name: "sub", type: "directory", size: entries[1]!.size }
  ])
  expect(entries[0]!.path).toBe(join(root, "hello.txt"))
  expect(DateTime.isDateTime(entries[0]!.modifiedAt)).toBe(true)

  const rendered = await inSession(execute(commands, "ls"))
  expect(rendered).toBe(renderText(entries))
  expect(rendered.split("\n")[0]).toBe("name       path" + " ".repeat(join(root, "hello.txt").length - 4) + "  type       size  modifiedAt")
})

test("two sessions keep separate working directories", async () => {
  const program = Effect.gen(function* () {
    const first = yield* Layer.build(Layer.merge(sessionLayer(root), Procfs.layer()))
    const second = yield* Layer.build(Layer.merge(sessionLayer(root), Procfs.layer()))
    expect(yield* execute(commands, "cd sub").pipe(Effect.provideContext(first))).toBe("")
    return {
      first: yield* commands.run("pwd", {}).pipe(Effect.provideContext(first)),
      second: yield* commands.run("pwd", {}).pipe(Effect.provideContext(second))
    }
  })
  expect(await Effect.runPromise(Effect.scoped(program))).toEqual({ first: join(root, "sub"), second: root })
  expect(process.cwd()).not.toBe(join(root, "sub"))
})

test("relative paths resolve against the session directory", async () => {
  expect(await inSession(execute(commands, "cat hello.txt"))).toBe("hello\n")
  expect(await inSession(execute(commands, "cat ../hello.txt"), join(root, "sub"))).toBe("hello\n")
})

test("command errors keep their type", async () => {
  const error = await inSession(Effect.flip(commands.run("cat", { path: "missing" })))
  expect(error._tag).toBe("FileSystemError")
  expect(error.code).toBe("ENOENT")
  const notDirectory = await inSession(Effect.flip(commands.run("cd", { path: "hello.txt" })))
  expect(notDirectory.code).toBe("ENOTDIR")
})

test("the shell decodes words through the input schema", async () => {
  const missing = await inSession(Effect.flip(execute(commands, "cat")))
  expect(missing._tag).toBe("InputError")
  expect(missing.message).toContain("Usage: cat <path>")
  const extra = await inSession(Effect.flip(execute(commands, "cat a b")))
  expect(extra.message).toBe("too many arguments\nUsage: cat <path>")
  const noProgram = await inSession(Effect.flip(execute(commands, "run")))
  expect(noProgram.message).toContain("Usage: run <argv...>")
  expect(await inSession(execute(commands, "bogus"))).toBe("Unknown command: bogus\n")
})

test("quotes group words", async () => {
  expect(await Effect.runPromise(words(`run sh -c "exit 3" '' a"b c"d`))).toEqual([["run", "sh", "-c", "exit 3", "", "ab cd"]])
  expect(await Effect.runPromise(words(`cat "a|b"|json`))).toEqual([["cat", "a|b"], ["json"]])
  const error = await Effect.runPromise(Effect.flip(words(`echo "open`)))
  expect(error.message).toBe("Unterminated \" quote")
})

test("run reports the exit status and starts in the session directory", async () => {
  expect(await inSession(commands.run("run", { argv: ["sh", "-c", "exit 3"] }))).toEqual({ program: "sh", status: 3, signal: null })
  const check = `[ "$(pwd -P)" = "${join(root, "sub")}" ]`
  expect(await inSession(execute(commands, `run sh -c '${check}'`), join(root, "sub"))).toBe("program: sh\nstatus: 0\nsignal: -\n")
  const killed = await inSession(commands.run("run", { argv: ["sh", "-c", "kill -9 $$"] }))
  expect(killed).toEqual({ program: "sh", status: null, signal: "SIGKILL" })
})

test("help lists every command with its synopsis", async () => {
  const entries = await inSession(commands.run("help", {}))
  expect(entries.map(entry => entry.name)).toEqual(commands.commands.map(c => c.name))
  expect(entries.map(entry => entry.usage)).toEqual(expect.arrayContaining([
    "ls <path>", "cd <path>", "cat <path>", "pwd",
    "ps", "fibers", "free", "uptime", "uname", "mount <type> <target>", "ip", "services", "logs", "traces", "metrics", "config",
    "pid", "run <argv...>", "exec <argv...>", "jobs", "fg <job>", "kill <target> <signal>",
    "schedules", "schedule <name> <when> <command...>", "unschedule <name>", "help <command>", "poweroff",
    "edit <path>", "open <path>", "curl <url>", "tour <mission>", "reboot"
  ]))
})

test("text rendering", () => {
  expect(renderText(undefined)).toBe("")
  expect(renderText("a")).toBe("a\n")
  expect(renderText({ pid: 1, signal: null })).toBe("pid: 1\nsignal: -\n")
  expect(renderText([{ a: "x", b: 1 }, { a: "long", b: 22 }])).toBe("a     b\nx     1\nlong  22\n")
  expect(renderText([DateTime.makeUnsafe(0)])).toBe("1970-01-01T00:00:00.000Z\n")
})

test("json encodes dates as ISO strings and an empty result as null", async () => {
  const [entry] = JSON.parse(await inSession(execute(commands, "ls | json")))
  expect(entry).toMatchObject({ name: "hello.txt", type: "file", size: 6 })
  expect(DateTime.formatIso(DateTime.makeUnsafe(entry.modifiedAt))).toBe(entry.modifiedAt)
  expect(await inSession(execute(commands, "cd sub | json"))).toBe("null\n")
})
