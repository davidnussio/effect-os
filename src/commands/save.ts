import { Effect, Schema } from "effect"
import * as fs from "node:fs/promises"
import * as Command from "../command"
import { attempt, FileSystemError } from "../errors"
import { resolvePath } from "../session"

export const save = Command.make({
  name: "save", description: "Write text to a file, or end a pipeline with | save <path> (JSON/CSV by suffix)",
  input: Schema.Struct({ path: Schema.NonEmptyString, text: Schema.String, append: Schema.optionalKey(Schema.Boolean) }),
  arguments: { positional: ["path", "text"] },
  output: Schema.Void, error: FileSystemError, capabilities: ["write-files"],
  execute: Effect.fnUntraced(function* ({ path, text, append }) {
    const target = yield* resolvePath(path)
    yield* attempt(target, () => fs.writeFile(target, text, { flag: append ? "a" : "w" }))
  })
})
