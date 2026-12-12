import { afterEach, beforeEach, expect, test } from "bun:test"
import { Effect, Stream } from "effect"
import { appendFile, mkdtemp, readFile, realpath, rm, symlink, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { registry } from "./command"
import { fileCommands } from "./commands/file-tools"
import { Session } from "./session"

const files = registry(...fileCommands)
let root: string
beforeEach(async () => { root = await realpath(await mkdtemp(join(tmpdir(), "effectos-files-"))) })
afterEach(() => rm(root, { recursive: true, force: true }))
const run = <A, E>(effect: Effect.Effect<A, E, Session>) => Effect.runPromise(effect.pipe(Effect.provide(Session.layer(root, root))))

test("file commands work relative to the session and preserve existing data on touch", async () => {
  await run(files.run("mkdir", { paths: ["-p", "work/a"] }))
  const path = "work/a/hello.txt"
  await run(files.run("touch", { path }))
  expect((await run(files.run("stat", { path }))).size).toBe(0)
  await writeFile(join(root, path), await run(files.run("echo", { args: ["Hello", "world"] })))
  await run(files.run("touch", { path }))
  await run(files.run("cp", { paths: ["-r", "work", "copy"] }))
  await run(files.run("mv", { paths: ["copy/a/hello.txt", "."] }))
  await run(files.run("rm", { paths: ["-r", "copy"] }))
  expect(await readFile(join(root, "hello.txt"), "utf8")).toBe("Hello world\n")
  expect(await run(files.run("du", { path: "work" }))).toEqual({ path: join(root, "work"), size: 12 })
  expect((await run(files.run("df", {}))).availableBytes).toBeGreaterThanOrEqual(0)
  expect((await run(files.run("find", { path: "~", option: "-name", pattern: "*.txt" }))).map(f => f.path))
    .toEqual([join(root, "hello.txt"), join(root, path)])
  await run(files.run("rm", { paths: ["hello.txt"] }))
  expect(await run(files.run("tree", {}))).toBe(".\n└── work\n    └── a\n        └── hello.txt")
})

test("walks and recursive removals do not follow a symlink back to the parent", async () => {
  await run(files.run("mkdir", { paths: ["folder"] }))
  await run(files.run("ln", { paths: ["-s", "..", "folder/link"] }))
  expect((await run(files.run("find", {}))).map(file => file.type)).toEqual(["directory", "directory", "symlink"])
  expect((await run(Effect.flip(files.run("cp", { paths: ["-r", "folder", "folder/copy"] }))))._tag).toBe("InputError")
  expect((await run(Effect.flip(files.run("rm", { paths: ["-r", "."] }))))._tag).toBe("InputError")
  await symlink("folder", join(root, "alias"))
  expect((await run(Effect.flip(files.run("cp", { paths: ["-r", "folder", "alias/nested"] }))))._tag).toBe("InputError")
  await run(files.run("rm", { paths: ["-r", "folder"] }))
  expect((await run(files.run("stat", { path: "alias" }))).type).toBe("symlink")
})

test("line streams preserve numbers, Unicode, blank lines and unterminated lines", async () => {
  await writeFile(join(root, "before"), "Hello 🌱\r\n\nhello\nlast")
  await writeFile(join(root, "after"), "Hello 🌱\n\nnew\nlast")
  expect(await run(files.run("grep", { args: ["-i", "hello", "before"] }))).toEqual([
    { line: "Hello 🌱", lineNumber: 1 }, { line: "hello", lineNumber: 3 }
  ])
  expect(await run(files.run("head", { args: ["-n", "2", "before"] }))).toEqual([{ line: "Hello 🌱" }, { line: "" }])
  expect(await run(files.run("tail", { args: ["-1", "before"] }))).toEqual([{ line: "last" }])
  expect(await run(files.run("wc", { path: "before" }))).toEqual({ lines: 3, words: 4, characters: 20, bytes: 23 })
  expect(await run(files.run("diff", { left: "before", right: "after" }))).toBe("- 3: hello\n+ 3: new")
})

test("tail -f reads appended lines and finishes when the downstream consumer stops", async () => {
  const file = join(root, "test.log")
  await writeFile(file, "old\ninitial\n")
  const follow = files.stream("tail", { args: ["-f", "-n", "1", "test.log"] }).pipe(
    Stream.tap(({ line }) => line === "initial" ? Effect.promise(() => appendFile(file, "new\n")) : Effect.void),
    Stream.take(2), Stream.runCollect, Effect.timeout(2000)
  )
  expect(await run(follow)).toEqual([{ line: "initial" }, { line: "new" }])
})

test("base64 and sha256sum operate on file bytes", async () => {
  await writeFile(join(root, "hello"), "abc")
  const value = await run(files.run("base64", { args: ["hello"] }))
  expect(value).toBe("YWJj")
  await writeFile(join(root, "encoded"), value + "\n")
  expect(await run(files.run("base64", { args: ["-d", "encoded"] }))).toBe("abc")
  expect((await run(files.run("sha256sum", { path: "hello" }))).sha256)
    .toBe("ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad")
})

test("line processing keeps UTF-8 characters split across read buffers intact", async () => {
  const line = "a".repeat(16_383) + "🌱"
  await writeFile(join(root, "unicode"), line + "\n")
  expect(await run(files.run("wc", { path: "unicode" }))).toEqual({ words: 1, lines: 1, bytes: 16_388, characters: 16_385 })
  expect(await run(files.run("head", { args: ["-1", "unicode"] }))).toEqual([{ line }])
})

test("bad options, missing paths and invalid data produce typed errors", async () => {
  expect((await run(Effect.flip(files.run("head", { args: ["-n", "???", "file"] }))))._tag).toBe("InputError")
  expect((await run(Effect.flip(files.run("grep", { args: ["word", "missing"] }))))._tag).toBe("FileSystemError")
  await writeFile(join(root, "invalid"), "!!!")
  expect((await run(Effect.flip(files.run("base64", { args: ["-d", "invalid"] }))))._tag).toBe("InputError")
})
