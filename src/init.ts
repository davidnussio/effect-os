import { Effect } from "effect"
import { runInit } from "./pid1"
import { consoleShell, runCommand, stdinShell } from "./shell"

await Effect.runPromise(process.pid === 1 ? runInit(consoleShell, runCommand) : stdinShell)
