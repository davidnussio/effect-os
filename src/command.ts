import { Effect, Option, Schema } from "effect"

/**
 * How a text adapter such as the shell maps positional arguments to input
 * fields. `rest` collects the remaining arguments into an array field.
 */
export interface Arguments {
  readonly positional?: ReadonlyArray<string>
  readonly rest?: string
}

/**
 * The contract every EffectOS command implements. The schemas describe the
 * data at the boundary, so adapters can decode input, document the command
 * and render or serialize its output without knowing the command itself.
 */
export interface Command<
  Name extends string,
  Input extends Schema.Constraint,
  Output extends Schema.Constraint,
  Failure extends Schema.Constraint,
  R
> {
  readonly name: Name
  readonly description: string
  readonly input: Input
  readonly output: Output
  readonly error: Failure
  readonly arguments: Arguments
  // Method syntax keeps commands with different inputs assignable to AnyCommand.
  execute(input: Input["Type"]): Effect.Effect<Output["Type"], Failure["Type"], R>
  /** Decodes untyped input at an adapter boundary, then executes the command. */
  invoke(input: unknown): Effect.Effect<
    Output["Type"],
    Failure["Type"] | Schema.SchemaError,
    R | Input["DecodingServices"]
  >
}

/** A synopsis such as `cat <path>`, derived from the argument mapping. */
export const usage = (command: AnyCommand) => {
  const { positional = [], rest } = command.arguments
  return [command.name, ...positional.map(name => `<${name}>`), ...(rest ? [`<${rest}...>`] : [])].join(" ")
}

export type AnyCommand = Command<string, Schema.Constraint, Schema.Constraint, Schema.Constraint, unknown>

export type CommandInput<C> = C extends Command<string, infer I, Schema.Constraint, Schema.Constraint, unknown> ? I["Type"] : never
export type CommandOutput<C> = C extends Command<string, Schema.Constraint, infer O, Schema.Constraint, unknown> ? O["Type"] : never
export type CommandError<C> = C extends Command<string, Schema.Constraint, Schema.Constraint, infer E, unknown> ? E["Type"] : never
export type CommandRequirements<C> = C extends Command<string, infer I, Schema.Constraint, Schema.Constraint, infer R> ? R | I["DecodingServices"] : never

/** Infers the literal name and the schema types of a command definition. */
export const make = <
  const Name extends string,
  Input extends Schema.Constraint,
  Output extends Schema.Constraint,
  Failure extends Schema.Constraint,
  R = never
>(definition: {
  readonly name: Name
  readonly description: string
  readonly input: Input
  readonly output: Output
  /** Use Schema.Never for a command that cannot fail. */
  readonly error: Failure
  readonly arguments?: Arguments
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
    execute: definition.execute,
    invoke: input => Effect.flatMap(decode(input), definition.execute)
  }
}

export interface Registry<C extends AnyCommand> {
  readonly commands: ReadonlyArray<C>
  readonly lookup: (name: string) => Option.Option<C>
  /** Decodes and runs the named command, if it exists. */
  readonly invoke: (name: string, input: unknown) => Option.Option<Effect.Effect<
    unknown,
    CommandError<C> | Schema.SchemaError,
    CommandRequirements<C>
  >>
  /** Runs a command with already typed input. Its name selects the result types. */
  readonly run: <const N extends C["name"]>(
    name: N,
    input: CommandInput<Extract<C, { readonly name: N }>>
  ) => Effect.Effect<
    CommandOutput<Extract<C, { readonly name: N }>>,
    CommandError<Extract<C, { readonly name: N }>>,
    CommandRequirements<Extract<C, { readonly name: N }>>
  >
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
  return {
    commands,
    lookup,
    // The map holds the command whose literal name is N, so its execute has the
    // types that Registry.run declares for N.
    // A generic C erases the per-command types, so both functions restore the
    // types their signatures derive from the command's literal name.
    run: (name, input) => Effect.suspend(() => byName.get(name)!.execute(input)) as never,
    invoke: (name, input) => Option.map(lookup(name), command => command.invoke(input)) as never
  }
}
