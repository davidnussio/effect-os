import { DateTime, Effect, Ref, Schema, Stream } from "effect"
import type { Stats } from "node:fs"
import { lstat, readdir, readFile, stat } from "node:fs/promises"
import { join } from "node:path"
import * as Command from "../command"
import { Bytes } from "../units"
import { attempt, FileSystemError, readEach } from "../errors"
import { currentDirectory, resolvePath, Session } from "../session"

export const FileType = Schema.Literals(["file", "directory", "symlink", "character-device", "block-device", "fifo", "socket"])
export type FileType = typeof FileType.Type

export const FileEntry = Schema.Struct({
  name: Schema.String,
  path: Schema.String,
  type: FileType,
  size: Bytes,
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
export const entry = (path: string, name: string) => Effect.map(attempt(path, () => lstat(path)), (stats): FileEntry => ({
  name,
  path,
  type: fileType(stats),
  size: stats.size,
  modifiedAt: DateTime.fromDateUnsafe(stats.mtime)
}))

export const pwd = Command.make({
  name: "pwd",
  description: "Print the session's working directory",
  input: Command.NoInput,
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
  capabilities: ["read-files"],
  execute: Effect.fnUntraced(function* ({ path = "~" }) {
    const target = yield* resolvePath(path)
    const stats = yield* attempt(target, () => stat(target))
    if (!stats.isDirectory()) {
      return yield* new FileSystemError({ path: target, code: "ENOTDIR", message: `ENOTDIR: not a directory, chdir '${target}'` })
    }
    const session = yield* Session
    yield* Ref.set(session.cwd, target)
  })
})

export const ls = Command.stream({
  name: "ls",
  description: "List a directory",
  input: Schema.Struct({ path: Schema.optionalKey(Schema.String) }),
  element: FileEntry,
  error: FileSystemError,
  arguments: { positional: ["path"] },
  capabilities: ["read-files"],
  stream: ({ path = "." }) => Stream.unwrap(Effect.gen(function* () {
    const directory = yield* resolvePath(path)
    const names = yield* attempt(directory, () => readdir(directory))
    return readEach(names.sort(), name => entry(join(directory, name), name))
  }))
})

export const cat = Command.make({
  name: "cat",
  description: "Print a file",
  input: Schema.Struct({ path: Schema.String }),
  output: Schema.String,
  error: FileSystemError,
  arguments: { positional: ["path"] },
  capabilities: ["read-files"],
  execute: Effect.fnUntraced(function* ({ path }) {
    const file = yield* resolvePath(path)
    return yield* attempt(file, () => readFile(file, "utf8"))
  })
})
