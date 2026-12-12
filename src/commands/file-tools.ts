import { Effect, Schema, Stream } from "effect"
import * as fs from "node:fs/promises"
import { basename, dirname, join } from "node:path"
import * as Command from "../command"
import { attempt, FileSystemError, InputError, readEach } from "../errors"
import { currentDirectory, resolvePath } from "../session"
import { Bytes } from "../units"
import { entry, FileEntry } from "./files"
import { textCommands } from "./text-tools"

const pathInput = Schema.Struct({ path: Schema.NonEmptyString })
const optionalPath = Schema.Struct({ path: Schema.optionalKey(Schema.NonEmptyString) })
const pathArgs = { positional: ["path"] }
const fileError = Schema.Union([InputError, FileSystemError])
const read = ["read-files"] as const
const write = ["read-files", "write-files"] as const

const touch = Command.make({
  name: "touch", description: "Create a file or update its timestamps",
  input: pathInput, arguments: pathArgs, output: Schema.Void, error: FileSystemError, capabilities: write,
  execute: Effect.fnUntraced(function* ({ path }) {
    const file = yield* resolvePath(path)
    const now = new Date()
    yield* attempt(file, () => fs.utimes(file, now, now)).pipe(
      Effect.catchIf(error => error.code === "ENOENT", () => attempt(file, () => fs.writeFile(file, "", { flag: "wx" })))
    )
  })
})

// Resolve the parent, but leave the last component alone: removing a symlink
// removes only that directory entry. Never recursively remove the cwd or its parents.
const protect = (command: string, path: string) => Effect.gen(function* () {
  const cwd = yield* currentDirectory
  const here = yield* attempt(cwd, () => fs.realpath(cwd))
  const parent = yield* attempt(path, () => fs.realpath(dirname(path)))
  const target = join(parent, basename(path))
  if (target === "/" || target === here || here.startsWith(target + "/") ||
      /^\/(?:init|home|home\/user|etc|bin|lib|usr|root)$/.test(target) || /^\/(?:proc|sys|dev)(?:\/|$)/.test(target)) {
    return yield* new InputError({ command, message: `refusing to modify ${path}` })
  }
  return target
})

const modify = <const N extends "mkdir" | "rm">(name: N) => Command.make({
  name, description: name === "mkdir" ? "Create directories (-p creates parents)" : "Remove files (-r for directories)",
  input: Schema.Struct({ paths: Schema.NonEmptyArray(Schema.NonEmptyString) }), arguments: { rest: "paths" },
  output: Schema.Void, error: fileError, capabilities: write,
  execute: Effect.fnUntraced(function* ({ paths }) {
    const flag = name === "mkdir" ? "-p" : "-r"
    const recursive = paths[0] === flag
    const names = recursive || paths[0] === "--" ? paths.slice(1) : paths
    if (names.length === 0 || (paths[0] !== "--" && names.some(p => p.startsWith("-")))) {
      return yield* new InputError({ command: name, message: `usage: ${name} [${flag}] <path...>` })
    }
    for (const value of names) {
      const path = yield* resolvePath(value)
      if (name === "mkdir") yield* attempt(path, () => fs.mkdir(path, { recursive }))
      else {
        const target = yield* protect(name, path)
        yield* attempt(path, () => fs.rm(target, { recursive }))
      }
    }
  })
})

const transfer = <const N extends "cp" | "mv" | "ln">(name: N) => Command.make({
  name, description: name === "cp" ? "Copy a file or a directory (-r)" : name === "mv" ? "Move or rename" : "Create a link (-s for symbolic)",
  input: Schema.Struct({ paths: Schema.NonEmptyArray(Schema.NonEmptyString) }), arguments: { rest: "paths" },
  output: Schema.Void, error: fileError, capabilities: write,
  execute: Effect.fnUntraced(function* ({ paths }) {
    const option = name === "cp" ? "-r" : name === "ln" ? "-s" : undefined
    const enabled = paths[0] === option
    const [from, to, extra] = enabled || paths[0] === "--" ? paths.slice(1) : paths
    if (!from || !to || extra || (paths[0] !== "--" && from.startsWith("-"))) {
      return yield* new InputError({ command: name, message: `usage: ${name}${option ? ` [${option}]` : ""} <source> <destination>` })
    }
    const source = yield* resolvePath(from)
    const dest = yield* resolvePath(to)
    const directory = yield* attempt(dest, async () => (await fs.stat(dest)).isDirectory()).pipe(
      Effect.catchIf(error => error.code === "ENOENT", () => Effect.succeed(false))
    )
    const target = yield* protect(name, directory ? join(dest, basename(source)) : dest)
    if (name === "ln") {
      // Relative symlink targets are relative to the link's parent.
      const link = from === "~" || from.startsWith("~/") ? source : from
      yield* attempt(target, () => enabled ? fs.symlink(link, target) : fs.link(source, target))
    } else if (name === "mv") {
      const original = yield* protect(name, source)
      yield* attempt(source, () => fs.rename(original, target))
    } else {
      const info = yield* attempt(source, () => fs.lstat(source))
      if (info.isDirectory()) {
        const original = yield* attempt(source, () => fs.realpath(source))
        if (!enabled || original === "/" || target === original || target.startsWith(original + "/")) {
          return yield* new InputError({ command: name, message: "copy a directory with cp -r to a location outside it" })
        }
      }
      yield* attempt(source, () => fs.cp(source, target, { recursive: enabled, verbatimSymlinks: true }))
    }
  })
})

interface Node {
  readonly file: FileEntry
  readonly prefix: string
}

// A depth-first walk. lstat describes symlinks without traversing them. Delay
// reading children until demanded so "find . | take 1" never scans the tree.
const walk = (file: FileEntry, indent = "", last?: boolean): Stream.Stream<Node, FileSystemError> => {
  const prefix = indent + (last === undefined ? "" : last ? "└── " : "├── ")
  const self = Stream.succeed({ file, prefix })
  if (file.type !== "directory") return self
  const next = indent + (last === undefined ? "" : last ? "    " : "│   ")
  return Stream.concat(self, Stream.unwrap(Effect.gen(function* () {
    const names = (yield* attempt(file.path, () => fs.readdir(file.path))).sort()
    return readEach(names, name => entry(join(file.path, name), name)).pipe(
      Stream.flatMap(child => walk(child, next, child.name === names.at(-1)))
    )
  })))
}

const inspect = (path: string) => Effect.flatMap(resolvePath(path), file => entry(file, basename(file) || "/"))
const traverse = (path: string) => Stream.unwrap(Effect.map(inspect(path), file => walk(file)))

const stat = Command.make({
  name: "stat", description: "Inspect a file or symbolic link",
  input: pathInput, arguments: pathArgs, output: FileEntry, error: FileSystemError, capabilities: read,
  execute: ({ path }) => inspect(path)
})

const find = Command.stream({
  name: "find", description: "Walk a tree, optionally matching names (find . -name '*.txt')",
  input: Schema.Struct({
    path: Schema.optionalKey(Schema.NonEmptyString),
    option: Schema.optionalKey(Schema.Literals(["-name", "-type"])),
    pattern: Schema.optionalKey(Schema.NonEmptyString)
  }),
  arguments: { positional: ["path", "option", "pattern"] }, element: FileEntry, error: fileError, capabilities: read,
  stream: ({ path = ".", option, pattern }) => {
    const files = traverse(path).pipe(Stream.map(node => node.file))
    if (option === undefined && pattern === undefined) return files
    if (option === "-type" && (pattern === "f" || pattern === "d" || pattern === "l")) {
      const type = { f: "file", d: "directory", l: "symlink" }[pattern]
      return files.pipe(Stream.filter(file => file.type === type))
    }
    if (option === "-name" && pattern) {
      return Stream.unwrap(Effect.try({
        try: () => new Bun.Glob(pattern),
        catch: error => new InputError({ command: "find", message: String(error) })
      }).pipe(Effect.map(glob => files.pipe(Stream.filter(file => glob.match(file.name))))))
    }
    return Stream.fail(new InputError({ command: "find", message: "usage: find <path> [-name <glob> | -type f|d|l]" }))
  }
})

const tree = Command.make({
  name: "tree", description: "Display a directory tree",
  input: optionalPath, arguments: pathArgs, output: Schema.String, error: FileSystemError, capabilities: read,
  execute: ({ path = "." }) => traverse(path).pipe(
    Stream.map(({ file, prefix }) => prefix + (prefix ? file.name : path)),
    Stream.runCollect, Effect.map(lines => lines.join("\n"))
  )
})

const du = Command.make({
  name: "du", description: "Total apparent file size, including symlinks, without following them",
  input: optionalPath, arguments: pathArgs, output: Schema.Struct({ path: Schema.String, size: Bytes }),
  error: FileSystemError, capabilities: read,
  execute: Effect.fnUntraced(function* ({ path = "." }) {
    const file = yield* inspect(path)
    const size = yield* Stream.runFold(walk(file), () => 0, (sum, node) =>
      node.file.type === "directory" ? sum : sum + node.file.size)
    return { path: file.path, size }
  })
})

const df = Command.make({
  name: "df", description: "Show disk space for the filesystem containing a path",
  input: optionalPath, arguments: pathArgs, capabilities: read, error: FileSystemError,
  output: Schema.Struct({ path: Schema.String, totalBytes: Bytes, usedBytes: Bytes, availableBytes: Bytes }),
  execute: Effect.fnUntraced(function* ({ path = "." }) {
    const file = yield* resolvePath(path)
    const stats = yield* attempt(file, () => fs.statfs(file))
    return {
      path: file, totalBytes: stats.bsize * stats.blocks,
      usedBytes: stats.bsize * (stats.blocks - stats.bfree), availableBytes: stats.bsize * stats.bavail
    }
  })
})

export const fileCommands = [
  touch, modify("mkdir"), modify("rm"), transfer("cp"), transfer("mv"), transfer("ln"),
  find, tree, du, df, stat, ...textCommands
] as const
