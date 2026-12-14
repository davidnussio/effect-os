import { expect, test } from "bun:test"
import { Effect, Layer } from "effect"
import { chmod, lstat, mkdir, mkdtemp, readdir, readFile, rm, stat, symlink, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { mkdirSync } from "node:fs"
import { join } from "node:path"
import { commands } from "./commands"
import { editor } from "./commands/editor"
import { checkMission, tour } from "./commands/tour"
import { calendar, fastfetch } from "./commands/utilities"
import { complete } from "./completion"
import { examples, seed } from "./playground"
import { Procfs } from "./procfs"
import { Session, sessionLayer } from "./session"
import { execute, parseLine } from "./shell"
import type { Screen } from "./terminal"

const withHome = async (use: (root: string) => Promise<void>) => {
  const root = await mkdtemp(join(tmpdir(), "effectos-home-"))
  try {
    await seed(root)
    await use(root)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
}

const shell = (root: string) => {
  const layer = Layer.merge(sessionLayer(root, root), Procfs.layer())
  return (line: string) => Effect.runPromise(execute(commands, line).pipe(Effect.provide(layer)))
}

test("the image manifest lists exactly the seeded home", async () => {
  const manifest = await readFile(join(import.meta.dir, "../scripts/initramfs.mtree"), "utf8")
  const listed = (type: string) => Array.from(
    manifest.matchAll(new RegExp(`^\\./home/user/(\\S+) type=${type} `, "gm")), match => match[1]!
  ).sort()
  const files = Object.keys(examples())
  const folders = new Set(["playground"])
  for (const file of files) {
    const parts = file.split("/").slice(0, -1)
    parts.forEach((_, index) => folders.add(parts.slice(0, index + 1).join("/")))
  }
  expect(listed("file")).toEqual(files.sort())
  expect(listed("dir")).toEqual([...folders].sort())
})

test("the seed is deterministic and has enough rows to query", () => {
  const first = examples()
  expect(examples()).toEqual(first)
  expect(JSON.parse(first["data/users.json"])).toHaveLength(240)
  expect(JSON.parse(first["data/products.json"])).toHaveLength(180)
  expect(first["logs/access.log"].split("\n")).toHaveLength(301)
  expect(first["logs/errors.log"]).toContain(" ERROR ")
})

test("reseeding restores the examples, keeps other files and refuses a linked folder", () => withHome(async root => {
  await writeFile(join(root, "welcome.txt"), "changed")
  await writeFile(join(root, "playground/mine.txt"), "keep me")
  await seed(root)
  expect(await readFile(join(root, "welcome.txt"), "utf8")).toBe(examples()["welcome.txt"])
  expect(await readFile(join(root, "playground/mine.txt"), "utf8")).toBe("keep me")

  const outside = await mkdtemp(join(tmpdir(), "effectos-outside-"))
  try {
    await rm(join(root, "documents"), { recursive: true })
    await symlink(outside, join(root, "documents"))
    await expect(seed(root)).rejects.toThrow("Expected directory")
    expect(await Bun.file(join(outside, "todo.txt")).exists()).toBe(false)
  } finally {
    await rm(outside, { recursive: true, force: true })
  }
}))

test("redirection ends a line, and > stays a comparison inside filter", async () => {
  const parse = (line: string) => Effect.runPromise(parseLine(line))
  expect(await parse('echo "a > b" > out.txt')).toEqual({
    segments: [["echo", "a > b"]], background: false, redirect: { append: false, path: "out.txt" }
  })
  expect(await parse("echo more >> ~/out.txt")).toMatchObject({ redirect: { append: true, path: "~/out.txt" } })
  expect(await parse("ls | filter size > 10 | take 1")).toEqual({
    segments: [["ls"], ["filter", "size", ">", "10"], ["take", "1"]], background: false
  })
  expect(await parse("ls | filter size >= 10 | csv > big.csv")).toMatchObject({
    segments: [["ls"], ["filter", "size", ">=", "10"], ["csv"]], redirect: { append: false, path: "big.csv" }
  })
  for (const line of ["echo a >", "echo a > b c", "echo a > b > c", "echo a > b | text"]) {
    expect((await Effect.runPromise(Effect.flip(parseLine(line))))._tag).toBe("InputError")
  }
})

test("the shell writes, appends and saves pipelines in the session's directory", () => withHome(async root => {
  const run = shell(root)
  await run('echo "Hello EffectOS!" > playground/hello.txt')
  await run("echo Hello again >> playground/hello.txt")
  expect(await run("cat ~/playground/hello.txt")).toBe("Hello EffectOS!\nHello again\n")

  await run("open data/products.json | filter price > 100 | json > playground/expensive.json")
  const expensive = JSON.parse(await readFile(join(root, "playground/expensive.json"), "utf8"))
  expect(expensive.length).toBeGreaterThan(0)
  expect(expensive.every((product: { price: number }) => product.price > 100)).toBe(true)

  await run("find documents | filter name ~ .md | select name size | csv > playground/notes.csv")
  expect((await readFile(join(root, "playground/notes.csv"), "utf8")).split("\n")[0]).toBe("name,size")
  expect(await run("open playground/notes.csv | count | text")).toBe("3\n")
  expect(await run("open data/countries.csv | filter continent = Europe | count | text")).toBe("3\n")

  // A failed plan must not truncate the file it would have written.
  await Effect.runPromise(Effect.flip(execute(commands, "open data/users.json | sort nope > playground/hello.txt").pipe(
    Effect.provide(Layer.merge(sessionLayer(root, root), Procfs.layer()))
  )))
  expect(await run("cat playground/hello.txt")).toContain("Hello again")
}))

test("Tab completes commands, stages, paths and the fields a stage can see", () => withHome(async root => {
  const names = (line: string, cwd = root) => complete(line, cwd, root)[0]
  expect(names("ca")).toEqual(["cat", "cal"])
  expect(complete("fastf", root, root)).toEqual([["fastfetch"], "fastf"])
  expect(names("help to")).toEqual(["touch", "top", "tour"])
  expect(names("ls | so")).toEqual(["sort"])
  expect(names("cat wel")).toEqual(["welcome.txt"])
  expect(names("cat ~/doc")).toEqual(["~/documents/"])
  expect(names("cat ../documents/recipes/p", join(root, "data"))).toEqual(["../documents/recipes/pizza.md"])
  expect(names("ls | sort mod")).toEqual(["modifiedAt"])
  expect(names("ls | select name size | sort ")).toEqual(["name", "size"])
  // The fields of a data file come from its rows, read without running the line.
  expect(names("open data/users.json | filter a")).toEqual(["age", "active"])
  expect(names("open data/countries.csv | group-by c")).toEqual(["country", "continent", "capital"])
  expect(names("open data/users.json | count | sort ")).toEqual(["count"])
  expect(names("open data/missing.json | filter ")).toEqual([])
  expect(names("nonsense | filter ")).toEqual([])
}))

test("a mission completes only with the real output of the right command", () => withHome(async root => {
  const run = shell(root)
  const line = async (text: string) => {
    const { segments } = await Effect.runPromise(parseLine(text))
    return [segments, await run(text)] as const
  }
  await Effect.runPromise(Effect.gen(function* () {
    const { tour: progress } = yield* Session
    expect(yield* tour.execute({})).toContain("[8] Find the hidden treasure")
    expect(progress.active).toBe(0)
    expect(yield* tour.execute({ mission: "3" })).toContain("Mission 3")

    const wrong = yield* Effect.promise(() => line("find ~ | filter type = file | take 3"))
    expect(checkMission(progress, ...wrong)).toBe("")
    const right = yield* Effect.promise(() => line("find ~ | filter type = file | sort size desc | take 3"))
    expect(checkMission(progress, ...right)).toContain("Mission 3 complete! 1/8")
    expect(progress.active).toBeUndefined()

    // The treasure counts only after find has shown where it is.
    yield* tour.execute({ mission: "8" })
    const read = yield* Effect.promise(() => line("cat .secret/treasure.txt"))
    expect(checkMission(progress, ...read)).toBe("")
    expect(checkMission(progress, ...(yield* Effect.promise(() => line("find ~ -name treasure.txt"))))).toBe("")
    expect(checkMission(progress, ...read)).toContain("Mission 8 complete! 2/8")
    expect(yield* tour.execute({})).toContain("[3] Typed pipelines  ✓")

    expect((yield* Effect.flip(tour.execute({ mission: "9" }))).message).toContain("1 to 8")
    yield* tour.execute({ mission: "1" })
    expect(yield* tour.execute({ mission: "stop" })).toBe("Tour stopped.")
    expect(progress.active).toBeUndefined()
  }).pipe(Effect.provide(Session.layer(root, root))))
}))

// Feeds keys to a full-screen application and keeps the frames it drew.
const fakeScreen = (keys: ReadonlyArray<string | { width: number, height: number }>) => {
  const pending = [...keys]
  const frames: Array<string> = []
  let size = { width: 140, height: 8 }
  const screen: Screen = {
    get width() { return size.width },
    get height() { return size.height },
    draw: frame => { frames.push(frame) },
    read: () => Effect.suspend(() => {
      const key = pending.shift()
      if (typeof key === "object") {
        size = key
        return Effect.succeed("")
      }
      return key === undefined ? Effect.die("the application read past the scripted keys") : Effect.succeed(key)
    }),
    run: () => Effect.succeed("")
  }
  return { screen, frames, pending }
}
const type = (text: string) => Array.from(text)
const keys = { left: "\x1b[D", down: "\x1b[B", save: "\x13", exit: "\x18", find: "\x06", enter: "\r", backspace: "\x7f" }

test("the editor inserts, deletes, saves and reports the cursor", () => withHome(async root => {
  const path = join(root, "playground/note.txt")
  const { screen, frames, pending } = fakeScreen([
    ...type("abc"), keys.left, "!", keys.enter, ...type("xy"), keys.backspace, keys.save, keys.exit
  ])
  await Effect.runPromise(editor(screen, path))
  expect(await readFile(path, "utf8")).toBe("ab!\nxc")
  expect(pending).toEqual([])
  expect(frames[0]).toContain("Ln 1, Col 1")
  expect(frames[0]).not.toContain("Modified")
  expect(frames[0]).toContain("^S Save")
  expect(frames.at(-1)).toContain("Saved " + path)
  expect(frames.at(-2)).toContain("Modified")
  expect(frames.at(-1)).not.toContain("Modified")
  expect(frames.at(-1)).toContain("Ln 2, Col 2")
}))

test("the editor saves through a temporary file it always removes", () => withHome(async root => {
  const dir = join(root, "playground")
  const target = join(dir, "target.txt")
  await writeFile(target, "old")
  await chmod(target, 0o600)
  await symlink("target.txt", join(dir, "link.txt"))

  // Through a link: the target changes, the link stays, the mode is kept.
  const edit = fakeScreen(["!", keys.save, keys.exit])
  await Effect.runPromise(editor(edit.screen, join(dir, "link.txt")))
  expect(await readFile(target, "utf8")).toBe("!old")
  expect((await lstat(join(dir, "link.txt"))).isSymbolicLink()).toBe(true)
  expect((await stat(target)).mode & 0o777).toBe(0o600)
  expect((await readdir(dir)).sort()).toEqual(["link.txt", "target.txt"])

  // A failed rename (the target became a directory) leaves no temporary file.
  const blocked = join(dir, "blocked")
  const failing = fakeScreen(["x", keys.save, keys.exit, "d"])
  const read = failing.screen.read
  const screen = { ...failing.screen, read: () => Effect.suspend(() => {
    if (failing.pending[0] === keys.save) mkdirSync(join(blocked, "inside"), { recursive: true })
    return read()
  }) }
  await Effect.runPromise(editor(screen, blocked))
  expect(failing.frames.some(frame => /EISDIR|ENOTEMPTY|EEXIST|directory/i.test(frame))).toBe(true)
  expect((await readdir(dir)).sort()).toEqual(["blocked", "link.txt", "target.txt"])
}))

test("the editor finds text and asks before discarding changes", () => withHome(async root => {
  const path = join(root, "documents/shopping.txt")
  const original = examples()["documents/shopping.txt"]

  // Cancel the first exit, then discard: the file keeps its content.
  const discard = fakeScreen([keys.find, ...type("Pecorino"), keys.enter, "X", keys.exit, "c", keys.exit, "d"])
  await Effect.runPromise(editor(discard.screen, path))
  expect(await readFile(path, "utf8")).toBe(original)
  expect(discard.frames.some(frame => frame.includes("Found Pecorino"))).toBe(true)
  expect(discard.frames.some(frame => frame.includes("Unsaved changes"))).toBe(true)

  // The search moved the cursor to the match, and saving from the prompt exits.
  const save = fakeScreen([keys.find, ...type("Pecorino"), keys.enter, "X", keys.exit, "s"])
  await Effect.runPromise(editor(save.screen, path))
  expect(await readFile(path, "utf8")).toBe(original.replace("Pecorino", "XPecorino"))

  const missing = fakeScreen([keys.find, ...type("Parmesan"), keys.enter, keys.exit])
  await Effect.runPromise(editor(missing.screen, path))
  expect(missing.frames.at(-1)).toContain("Not found")
}))

test("the editor scrolls with the cursor and colors TypeScript", () => withHome(async root => {
  const path = join(root, "playground/long.ts")
  await writeFile(path, Array.from({ length: 30 }, (_, i) => `const line${i} = ${i}`).join("\n"))
  const { screen, frames } = fakeScreen([...Array.from({ length: 12 }, () => keys.down), keys.exit])
  await Effect.runPromise(editor(screen, path))
  expect(frames[0]).toContain("\x1b[95mconst\x1b[0m")
  expect(frames[0]).toContain("line1 ")
  expect(frames.at(-1)).toContain("Ln 13, Col 1")
  expect(frames.at(-1)).toContain("line12 ")
  expect(frames.at(-1)).not.toContain("line1 ")
}))

test("a narrow editor keeps the file name, the state and the cursor position in view", () => withHome(async root => {
  const path = join(root, "playground/a-rather-long-file-name.txt")
  const { screen, frames } = fakeScreen(["x", keys.exit, "d"])
  await Effect.runPromise(editor({ ...screen, width: 44 }, path))
  const [title, , , , , , , status] = frames[1]!.replace(/\x1b\[[\d;]*m/g, "").split("\n")
  expect(title).toHaveLength(44)
  expect(title).toContain("…")
  expect(title).toContain("name.txt")
  expect(title!.endsWith(" Modified ")).toBe(true)
  expect(status).toHaveLength(44)
  expect(status!.endsWith(" Ln 1, Col 2 ")).toBe(true)
}))

test("edit resizes both axes, keeps the cursor visible and pages by the new height", () => withHome(async root => {
  const path = join(root, "playground/long.txt")
  const lines = Array.from({ length: 20 }, (_, i) => `line ${i + 1} ${"界".repeat(20)}`)
  await writeFile(path, lines.join("\n"))
  const { screen, frames } = fakeScreen([
    "\x1b[6~", "\x05", { width: 18, height: 4 }, "\x1b[6~", { width: 100, height: 22 }, keys.exit
  ])
  await Effect.runPromise(editor(screen, path))
  const small = frames[3]!.split("\n")
  expect(small).toHaveLength(4)
  expect(small.map(row => Bun.stringWidth(row))).toEqual([18, 16, 17, 18])
  expect(small[2]).toContain("\x1b[7m \x1b[0m")
  expect(small[3]).toContain("7:28")
  const large = frames[5]!.split("\n")
  expect(large).toHaveLength(22)
  expect(large[1]).toBe(lines[0]!)
  expect(large[9]).toContain(lines[8]!)
  expect(large[20]).toBe(lines[19]!)
  expect(large[21]).toContain("Ln 9, Col 28")
  expect(Bun.stringWidth(large[21]!)).toBe(100)
}))

test("resizing preserves search, unsaved changes and the exit prompt", () => withHome(async root => {
  const path = join(root, "documents/shopping.txt")
  const { screen, frames } = fakeScreen([
    keys.find, ...type("Egg"), { width: 24, height: 2 }, keys.enter, "X", keys.exit,
    { width: 90, height: 12 }, "s"
  ])
  await Effect.runPromise(editor(screen, path))
  expect(frames[5]!.split("\n")).toHaveLength(2)
  expect(frames[5]).toContain("Find: Egg")
  expect(frames.at(-1)).toContain("Unsaved changes")
  expect(frames.at(-1)).toContain("Modified")
  expect(await readFile(path, "utf8")).toContain("XEggs")
}))

test("the editor refuses directories and binary files", () => withHome(async root => {
  await mkdir(join(root, "playground/folder"))
  await writeFile(join(root, "playground/binary"), new Uint8Array([1, 0, 2]))
  for (const name of ["folder", "binary"]) {
    const failure = await Effect.runPromise(Effect.flip(editor(fakeScreen([]).screen, join(root, "playground", name))))
    expect(failure._tag).toBe("FileSystemError")
  }
}))

test("cal lays out a month from Monday and fastfetch shows what it can read", async () => {
  expect(calendar(new Date(Date.UTC(2026, 1, 1)))).toBe([
    "2026-02", "Mo Tu We Th Fr Sa Su",
    "                   1", " 2  3  4  5  6  7  8", " 9 10 11 12 13 14 15",
    "16 17 18 19 20 21 22", "23 24 25 26 27 28"
  ].join("\n"))
  const lines = (await Effect.runPromise(fastfetch.execute({}).pipe(Effect.provide(Procfs.layer())))).split("\n")
  const plain = lines.map(line => line.replace(/\x1b\[\d+m/g, ""))
  expect(plain[0]).toMatch(/█+ +\S+@\S+$/)
  expect(plain.some(line => /Runtime +Bun \d/.test(line))).toBe(true)
  expect(plain.some(line => line.includes("Shell     Effect Shell"))).toBe(true)
  expect(plain.at(-1)).toBe(" ".repeat(17) + Array.from({ length: 8 }, () => "██").join(" "))
  expect(plain.every(line => line === line.trimEnd())).toBe(true)
})
