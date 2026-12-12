import { Effect, Option, Schema, Stream } from "effect"
import { traceCommand, traceCommandStream } from "./traces"

/**
 * How a text adapter such as the shell maps positional arguments to input
 * fields. `rest` collects the remaining arguments into an array field.
 */
export interface Arguments {
  readonly positional?: ReadonlyArray<string>
  readonly rest?: string
}

/**
 * What a command may do to the system. Adapters decide which capabilities
 * they expose: the console shell allows all of them, while a remote adapter
 * such as MCP starts from the read-only ones.
 */
export type Capability =
  | "write-files"
  | "terminal"
  | "network"
  | "read-files"
  | "read-system"
  | "spawn-processes"
  | "control-processes"
  | "mount"
  | "power"

export const readOnlyCapabilities: ReadonlyArray<Capability> = ["read-files", "read-system"]

export const allCapabilities: ReadonlyArray<Capability> = [
  "write-files", "terminal", "network", "read-files", "read-system", "spawn-processes", "control-processes", "mount", "power"
]

/**
 * A schema that decodes and encodes without services. Adapters can then
 * decode input and encode output, for example as JSON, for any command.
 */
export type CommandSchema = Schema.Top & {
  readonly DecodingServices: never
  readonly EncodingServices: never
}

/**
 * Input of a command without arguments: an object with no properties. Its
 * JSON Schema is an object, as MCP requires, which Schema.Struct({}) is not.
 */
export const NoInput = Schema.Record(Schema.String, Schema.Never)

/**
 * The contract every EffectOS command implements. The schemas describe the
 * data at the boundary, so adapters can decode input, document the command
 * and render or serialize its output without knowing the command itself.
 */
export interface Command<
  Name extends string,
  Input extends CommandSchema,
  Output extends CommandSchema,
  Failure extends CommandSchema,
  R
> {
  readonly name: Name
  readonly description: string
  readonly input: Input
  readonly output: Output
  readonly error: Failure
  readonly arguments: Arguments
  readonly capabilities: ReadonlyArray<Capability>
  // Method syntax keeps commands with different inputs assignable to AnyCommand.
  execute(input: Input["Type"]): Effect.Effect<Output["Type"], Failure["Type"], R>
  /** Decodes untyped input at an adapter boundary, then executes the command. */
  invoke(input: unknown): Effect.Effect<
    Output["Type"],
    Failure["Type"] | Schema.SchemaError,
    R
  >
}

/**
 * A command that produces its result element by element. Its output is the
 * array of its elements, so `execute` collects the stream and every adapter
 * can still treat it as an ordinary command.
 */
export interface StreamingCommand<
  Name extends string,
  Input extends CommandSchema,
  Element extends CommandSchema,
  Failure extends CommandSchema,
  R
> extends Command<Name, Input, Schema.$Array<Element>, Failure, R> {
  readonly element: Element
  stream(input: Input["Type"]): Stream.Stream<Element["Type"], Failure["Type"], R>
  /** Decodes untyped input, then streams the elements. */
  invokeStream(input: unknown): Stream.Stream<Element["Type"], Failure["Type"] | Schema.SchemaError, R>
}

export type AnyCommand = Command<string, CommandSchema, CommandSchema, CommandSchema, unknown>
export type AnyStreamingCommand = StreamingCommand<string, CommandSchema, CommandSchema, CommandSchema, unknown>

export const isStreaming = (command: AnyCommand): command is AnyStreamingCommand => "stream" in command

/** A synopsis such as `cat <path>`, derived from the argument mapping. */
export const usage = (command: AnyCommand) => {
  const { positional = [], rest } = command.arguments
  return [command.name, ...positional.map(name => `<${name}>`), ...(rest ? [`<${rest}...>`] : [])].join(" ")
}

export type CommandInput<C> = C extends Command<string, infer I, CommandSchema, CommandSchema, unknown> ? I["Type"] : never
export type CommandOutput<C> = C extends Command<string, CommandSchema, infer O, CommandSchema, unknown> ? O["Type"] : never
export type CommandElement<C> = C extends StreamingCommand<string, CommandSchema, infer A, CommandSchema, unknown> ? A["Type"] : never
export type CommandError<C> = C extends Command<string, CommandSchema, CommandSchema, infer E, unknown> ? E["Type"] : never
export type CommandRequirements<C> = C extends Command<string, CommandSchema, CommandSchema, CommandSchema, infer R> ? R : never

interface Definition<Name extends string, Input extends CommandSchema, Failure extends CommandSchema> {
  readonly name: Name
  readonly description: string
  readonly input: Input
  /** Use Schema.Never for a command that cannot fail. */
  readonly error: Failure
  readonly arguments?: Arguments
  /** Leave empty for a command that only reads or changes its own session. */
  readonly capabilities?: ReadonlyArray<Capability>
}

/** Infers the literal name and the schema types of a command definition. */
export const make = <
  const Name extends string,
  Input extends CommandSchema,
  Output extends CommandSchema,
  Failure extends CommandSchema,
  R = never
>(definition: Definition<Name, Input, Failure> & {
  readonly output: Output
  readonly execute: (input: Input["Type"]) => Effect.Effect<Output["Type"], Failure["Type"], R>
}): Command<Name, Input, Output, Failure, R> => {
  const decode = Schema.decodeUnknownEffect(definition.input)
  return {
    name: definition.name,
    description: definition.description,
    input: definition.input,
    output: definition.output,
    error: definition.error,
    arguments: definition.arguments ?? {},
    capabilities: definition.capabilities ?? [],
    execute: definition.execute,
    invoke: input => Effect.flatMap(decode(input), definition.execute)
  }
}

/** Defines a command whose result is a stream of `element` values. */
export const stream = <
  const Name extends string,
  Input extends CommandSchema,
  Element extends CommandSchema,
  Failure extends CommandSchema,
  R = never
>(definition: Definition<Name, Input, Failure> & {
  readonly element: Element
  readonly stream: (input: Input["Type"]) => Stream.Stream<Element["Type"], Failure["Type"], R>
}): StreamingCommand<Name, Input, Element, Failure, R> => ({
  ...make({
    ...definition,
    output: Schema.Array(definition.element),
    execute: input => Stream.runCollect(definition.stream(input))
  }),
  element: definition.element,
  stream: definition.stream,
  invokeStream: input => Stream.unwrap(Effect.map(Schema.decodeUnknownEffect(definition.input)(input), definition.stream))
})

type Named<C, N> = Extract<C, { readonly name: N }>

export interface Registry<C extends AnyCommand> {
  readonly commands: ReadonlyArray<C>
  readonly lookup: (name: string) => Option.Option<C>
  /** Decodes and runs the named command, if it exists. */
  readonly invoke: (name: string, input: unknown) => Option.Option<Effect.Effect<
    unknown,
    CommandError<C> | Schema.SchemaError,
    CommandRequirements<C>
  >>
  /**
   * Decodes input and returns the command's elements as a stream: the
   * stream of a streaming command, or the items of an array result.
   */
  readonly invokeStream: (name: string, input: unknown) => Option.Option<Stream.Stream<
    unknown,
    CommandError<C> | Schema.SchemaError,
    CommandRequirements<C>
  >>
  /** Runs a command with already typed input. Its name selects the result types. */
  readonly run: <const N extends C["name"]>(
    name: N,
    input: CommandInput<Named<C, N>>
  ) => Effect.Effect<CommandOutput<Named<C, N>>, CommandError<Named<C, N>>, CommandRequirements<Named<C, N>>>
  /** Streams the elements of a streaming command, keeping their item, error and service types. */
  readonly stream: <const N extends Extract<C, AnyStreamingCommand>["name"]>(
    name: N,
    input: CommandInput<Named<C, N>>
  ) => Stream.Stream<CommandElement<Named<C, N>>, CommandError<Named<C, N>>, CommandRequirements<Named<C, N>>>
}

export const registry = <const Commands extends ReadonlyArray<AnyCommand>>(
  ...commands: Commands
): Registry<Commands[number]> => {
  const byName = new Map<string, Commands[number]>()
  for (const command of commands) {
    if (byName.has(command.name)) throw new Error(`Duplicate command: ${command.name}`)
    byName.set(command.name, command)
  }
  const lookup = (name: string) => Option.fromNullishOr(byName.get(name))
  const streaming = (name: string) => {
    const command = byName.get(name)
    if (command === undefined || !isStreaming(command)) throw new Error(`Not a streaming command: ${name}`)
    return command
  }
  // The registry traces every run, whichever adapter asked for it.
  return {
    commands,
    lookup,
    // A generic C erases the per-command types. Each function below restores
    // the types its signature derives from the command's literal name.
    run: (name, input) => traceCommand(name, Effect.suspend(() => byName.get(name)!.execute(input))) as never,
    invoke: (name, input) => Option.map(lookup(name), command => traceCommand(name, command.invoke(input))) as never,
    stream: (name, input) => traceCommandStream(name, Stream.suspend(() => streaming(name).stream(input))) as never,
    invokeStream: (name, input) => Option.map(lookup(name), command => traceCommandStream(name,
      isStreaming(command)
        ? command.invokeStream(input)
        : Stream.unwrap(Effect.map(command.invoke(input), result => Stream.fromIterable(Array.isArray(result) ? result : [result])))
    )) as never
  }
}
