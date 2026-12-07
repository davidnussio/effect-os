import { Effect, Option, Predicate, Schema, Stream } from "effect"

/** Text input that an adapter could not turn into a command call. */
export class InputError extends Schema.TaggedError<InputError>()("InputError", {
  command: Schema.String,
  message: Schema.String
}) {}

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

// procfs and directory entries can disappear between listing and reading.
const vanished = (error: unknown) =>
  error instanceof FileSystemError && (error.code === "ENOENT" || error.code === "ESRCH")

/** Emits the result of `read` for each item, skipping items that disappeared meanwhile. */
export const readEach = <A, B, E, R>(items: Iterable<A>, read: (item: A) => Effect.Effect<B, E, R>) =>
  Stream.fromIterable(items).pipe(
    Stream.mapEffect(item => read(item).pipe(
      Effect.map(Option.some),
      Effect.catchIf(vanished, () => Effect.succeedNone)
    )),
    Stream.flatMap((entry: Option.Option<B>) => Option.isSome(entry) ? Stream.succeed(entry.value) : Stream.empty)
  )
