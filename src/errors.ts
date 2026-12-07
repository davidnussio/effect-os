import { Effect, Predicate, Schema } from "effect"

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

/** Runs a Node filesystem call and turns its rejection into a FileSystemError. */
export const attempt = <A>(path: string, operation: () => Promise<A>) =>
  Effect.tryPromise({ try: operation, catch: FileSystemError.fromUnknown(path) })
