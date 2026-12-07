import { Effect } from "effect"
import { runInit } from "./pid1"
import { consoleShell, stdinShell } from "./shell"

await Effect.runPromise(process.pid === 1 ? runInit(consoleShell) : stdinShell)
