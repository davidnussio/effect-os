import { Array as Arr, DateTime, Effect, Option, Predicate, Ref, Schema } from "effect"
import type { Stats } from "node:fs"
import { lstat, readdir, readFile, stat } from "node:fs/promises"
import { join } from "node:path"
import * as Command from "../command"
import { currentDirectory, resolvePath, Session } from "../session"

export class FileSystemError extends Schema.TaggedError<FileSystemError>()("FileSystemError", {
  path: Schema.String,
  code: Schema.String,
  message: Schema.String
}) {
  static readonly fromUnknown = (path: string) => (error: unknown) => new FileSystemError({
    path,
    code: Predicate.hasProperty(error, "code") && Predicate.isString(error.code) ? error.code : "EUNKNOWN",
    message: error instanceof Error ? error.message : String(error)
  })
}

const attempt = <A>(path: string, operation: () => Promise<A>) =>
  Effect.tryPromise({ try: operation, catch: FileSystemError.fromUnknown(path) })

export const FileType = Schema.Literals(["file", "directory", "symlink", "character-device", "block-device", "fifo", "socket"])
export type FileType = typeof FileType.Type

export const FileEntry = Schema.Struct({
  name: Schema.String,
  path: Schema.String,
  type: FileType,
  size: Schema.Int,
  modifiedAt: Schema.DateTimeUtcFromString
})
export type FileEntry = typeof FileEntry.Type

const fileType = (stats: Stats): FileType =>
  stats.isSymbolicLink() ? "symlink"
    : stats.isDirectory() ? "directory"
    : stats.isCharacterDevice() ? "character-device"
    : stats.isBlockDevice() ? "block-device"
    : stats.isFIFO() ? "fifo"
    : stats.isSocket() ? "socket"
    : "file"

// Describes the link itself, not its target, like ls -l.
const entry = (path: string, name: string) => Effect.map(attempt(path, () => lstat(path)), (stats): FileEntry => ({
  name,
  path,
  type: fileType(stats),
  size: stats.size,
  modifiedAt: DateTime.fromDateUnsafe(stats.mtime)
}))

export const pwd = Command.make({
  name: "pwd",
  description: "Print the session's working directory",
  input: Schema.Struct({}),
  output: Schema.String,
  error: Schema.Never,
  execute: () => currentDirectory
})

export const cd = Command.make({
  name: "cd",
  description: "Change the session's working directory",
  input: Schema.Struct({ path: Schema.optionalKey(Schema.String) }),
  output: Schema.Void,
  error: FileSystemError,
  arguments: { positional: ["path"] },
  execute: Effect.fn("cd")(function* ({ path = "/" }) {
    const target = yield* resolvePath(path)
    const stats = yield* attempt(target, () => stat(target))
    if (!stats.isDirectory()) {
      return yield* new FileSystemError({ path: target, code: "ENOTDIR", message: `ENOTDIR: not a directory, chdir '${target}'` })
    }
    const session = yield* Session
    yield* Ref.set(session.cwd, target)
  })
})

export const ls = Command.make({
  name: "ls",
  description: "List a directory",
  input: Schema.Struct({ path: Schema.optionalKey(Schema.String) }),
  output: Schema.Array(FileEntry),
  error: FileSystemError,
  arguments: { positional: ["path"] },
  execute: Effect.fn("ls")(function* ({ path = "." }) {
    const directory = yield* resolvePath(path)
    const names = yield* attempt(directory, () => readdir(directory))
    // Entries can vanish between readdir and lstat, for example in /proc.
    const entries = yield* Effect.forEach(names.sort(), name => entry(join(directory, name), name).pipe(
      Effect.map(Option.some),
      Effect.catchIf(error => error.code === "ENOENT", () => Effect.succeedNone)
    ))
    return Arr.getSomes(entries)
  })
})

export const cat = Command.make({
  name: "cat",
  description: "Print a file",
  input: Schema.Struct({ path: Schema.String }),
  output: Schema.String,
  error: FileSystemError,
  arguments: { positional: ["path"] },
  execute: Effect.fn("cat")(function* ({ path }) {
    const file = yield* resolvePath(path)
    return yield* attempt(file, () => readFile(file, "utf8"))
  })
})
