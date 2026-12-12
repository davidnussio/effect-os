import { Effect } from "effect"
import { runInit } from "./pid1"
import { consoleShell, runCommand, stdinShell } from "./shell"

// The kernel starts init without PATH. Programs such as helper live in /bin.
if (process.pid === 1) {
  process.env.PATH ??= "/bin"
  process.env.HOME = "/home/user"
}

await Effect.runPromise(process.pid === 1 ? runInit(consoleShell, runCommand) : stdinShell)
