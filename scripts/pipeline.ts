// Runs one shell line through the command registry on the host, with the
// session in the given directory. verify-build.sh compares its output with
// the guest's output for the same pipeline.
import { Effect, Layer } from "effect"
import { commands } from "../src/commands"
import { Procfs } from "../src/procfs"
import { type Session, sessionLayer } from "../src/session"
import { execute } from "../src/shell"

const [directory, line] = process.argv.slice(2)
if (directory === undefined || line === undefined) {
  console.error("usage: bun scripts/pipeline.ts <directory> <line>")
  process.exit(2)
}
const output = await Effect.runPromise(
  execute(commands, line).pipe(Effect.provide(Layer.merge(sessionLayer(directory), Procfs.layer())))
)
process.stdout.write(output)
