import { Effect, Option, Schema } from "effect"
import * as Command from "../command"
import { ServiceInfo, ServiceManager } from "../services"
import { ServiceUnavailableError } from "./kernel"

export const services = Command.make({
  name: "services",
  description: "List system services with their status, dependencies and fibers",
  input: Command.NoInput,
  output: Schema.Array(ServiceInfo),
  error: ServiceUnavailableError,
  capabilities: ["read-system"],
  execute: () => Effect.gen(function* () {
    const manager = yield* Effect.serviceOption(ServiceManager)
    if (Option.isNone(manager)) {
      return yield* new ServiceUnavailableError({ service: "ServiceManager", message: "services are managed only by PID 1" })
    }
    return yield* manager.value.list
  })
})
