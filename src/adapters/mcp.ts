import { Tool } from "effect/ai"
import { type AnyCommand, type Capability, readOnlyCapabilities, type Registry } from "../command"

/**
 * MCP adapter, first part: tool definitions derived from the command
 * registry. Effect's McpServer can serve these definitions; the handlers,
 * the transport and the allowlist from Config arrive in v0.7.
 *
 * The adapter decides which commands a remote client may call. It exposes
 * a command only if every capability the command declares is allowed, and
 * it allows only the read-only capabilities unless told otherwise.
 */
export interface ExposureOptions {
  readonly allow?: ReadonlyArray<Capability>
}

// Capabilities whose effects a client cannot undo: a power cycle, an
// arbitrary program or a stopped process.
const destructiveCapabilities: ReadonlyArray<Capability> = ["write-files", "power", "spawn-processes", "control-processes"]

export const isExposed = (command: AnyCommand, allow: ReadonlyArray<Capability>) =>
  command.capabilities.every(capability => allow.includes(capability))

export const toTool = (command: AnyCommand) =>
  Tool.make(command.name, {
    description: command.description,
    parameters: command.input,
    success: command.output,
    failure: command.error,
    // A typed command error is a result the client should see, not a protocol failure.
    failureMode: "return"
  })
    .annotate(Tool.Readonly, command.capabilities.every(capability => readOnlyCapabilities.includes(capability)))
    .annotate(Tool.Destructive, command.capabilities.some(capability => destructiveCapabilities.includes(capability)))

export const tools = <C extends AnyCommand>(registry: Registry<C>, options: ExposureOptions = {}) => {
  const allow = options.allow ?? readOnlyCapabilities
  return registry.commands.filter(command => isExposed(command, allow)).map(toTool)
}
