import { Effect, Option } from "effect"
import { readdirSync, readFileSync, statSync } from "node:fs"
import { resolve } from "node:path"
import { commands } from "./commands"
import { inferElement, parseCsv, parseJson } from "./commands/data"
import { elementOf, plan, stageNames } from "./pipeline"
import { expandHome } from "./session"

// Completion is a read-only preview. Never execute the user's partial line.
export const complete = (line: string, cwd: string, home: string): [string[], string] => {
  // Only the segment being typed keeps a trailing empty word, which stands
  // for the word about to start. In earlier stages it would name no field.
  const segments = line.trimStart().split("|").map((segment, index, all) =>
    (index === all.length - 1 ? segment.trimStart() : segment.trim()).split(/\s+/))
  const current = segments.at(-1)!
  const prefix = current.at(-1) ?? ""
  const matches = (names: readonly string[]): [string[], string] => [names.filter(s => s.startsWith(prefix)), prefix]
  const [name, arg] = segments[0]!
  if (current.length === 1) return matches(segments.length > 1 ? stageNames : commands.commands.map(c => c.name))
  if (segments.length === 1 && ["help", "man", "which"].includes(name!)) return matches(commands.commands.map(c => c.name))
  const path = (name: string) => resolve(cwd, expandHome(name, home))
  try {
    if (segments.length > 1 && current[0] !== "save") {
      const source = Option.getOrThrow(commands.lookup(name!))
      const schema = () => {
        if (name !== "open" || !arg) return Option.getOrThrow(elementOf(source.output.ast))
        const file = path(arg)
        const info = statSync(file)
        if (!info.isFile() || info.size > 512 * 1024 || !info.size) return undefined
        const text = readFileSync(file, "utf8")
        return inferElement(Effect.runSync(/\.csv$/i.test(arg) ? parseCsv(text) : parseJson(text)))
      }
      const input = schema()
      if (!input) return [[], prefix]
      const { element } = Effect.runSync(plan(input, segments.slice(1, -1)))
      return matches(element.fields.map(f => f.name))
    }
    const folder = prefix.slice(0, prefix.lastIndexOf("/") + 1)
    const dir = path(folder)
    return matches(readdirSync(dir, { withFileTypes: true }).map(f => folder + f.name + (f.isDirectory() ? "/" : "")))
  } catch {
    return [[], prefix]
  }
}
