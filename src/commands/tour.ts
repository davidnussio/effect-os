import { Effect, Schema } from "effect"
import * as Command from "../command"
import { InputError } from "../errors"
import { Session } from "../session"

const missions = [
  ["Explore the filesystem", "Read your welcome message.", "cat ~/welcome.txt"],
  ["Create a file", "Save a message in the playground, then read it.", "echo hello > ~/playground/note.txt   then   cat ~/playground/note.txt"],
  ["Typed pipelines", "List the three largest files in your home.", "find ~ | filter type = file | sort size desc | take 3"],
  ["Analyze a dataset", "Count European countries in the CSV.", "open ~/data/countries.csv | filter continent = Europe | count"],
  ["Start a web server", "Serve your site and fetch the home page.", "cd ~/website   then   serve 8080 &   then   curl http://localhost:8080"],
  ["Manage background jobs", "Start a sleeper, inspect jobs and stop it.", "sleep 60 &   then   jobs   then   kill %1 (use its job number)"],
  ["Explore Effect fibers", "Find the shell fiber.", "fibers | filter name = shell"],
  ["Find the hidden treasure", "Find and read treasure.txt.", "find ~ -name treasure.txt   then   cat <path>"]
] as const

export const tour = Command.make({
  name: "tour", description: "Choose a mission with tour 1..8, or tour stop",
  input: Schema.Struct({ mission: Schema.optionalKey(Schema.String) }), arguments: { positional: ["mission"] },
  output: Schema.String, error: InputError, capabilities: ["terminal"],
  execute: ({ mission }) => Effect.gen(function* () {
    const { tour } = yield* Session
    if (!mission) {
      tour.active = 0
      return ["Interactive Playground", ...missions.map(([title], i) =>
        ` [${i+1}] ${title}${tour.done.has(i+1) ? "  ✓" : ""}`), "Enter a number or type tour 1..8. Use tour stop to leave."].join("\n")
    }
    if (mission === "stop") { tour.active = undefined; return "Tour stopped." }
    const number = Number(mission)
    const item = missions[number-1]
    if (!item) return yield* new InputError({ command: "tour", message: "choose a mission from 1 to 8" })
    tour.active = number
    tour.job = undefined
    tour.inspected = false
    tour.found = false
    return `Mission ${number} — ${item[0]}\n${item[1]}\nHint: ${item[2]}`
  })
})

export interface Progress {
  active?: number
  job?: number
  inspected?: boolean
  found?: boolean
  readonly done: Set<number>
}

// Advance only after a successful foreground command, checking the real
// output (including live rows). Background job IDs come from Jobs.start.
export const checkMission = (tour: Progress, segments: string[][], output: string) => {
  const n = tour.active
  if (!n) return ""
  const [[command, path] = [], ...rest] = segments
  const has = (stage: string) => rest.some(words => words.join(" ") === stage)
  if (command === "jobs" && tour.job && output.includes("sleep") && output.includes("running")) tour.inspected = true
  if (command === "find" && output.includes("/.secret/treasure.txt")) tour.found = true
  const complete =
    n === 1 ? command === "cat" && output.includes("Hello from the Linux guest!") :
    n === 2 ? command === "cat" && path?.endsWith("note.txt") && output.trim().length > 0 :
    n === 3 ? command === "find" && has("filter type = file") && has("sort size desc") && has("take 3") &&
      output.trim().split("\n").length === 4 :
    n === 4 ? command === "open" && path?.endsWith("countries.csv") && has("filter continent = Europe") &&
      has("count") && /\b3\b/.test(output) :
    n === 5 ? command === "curl" && output.includes("Hello from EffectOS!") :
    n === 6 ? command === "kill" && tour.inspected && path === `%${tour.job}` :
    n === 7 ? command === "fibers" && has("filter name = shell") && output.includes("shell") :
    tour.found && command === "cat" && output.includes("secret word is FIBER")
  if (!complete) return ""
  tour.done.add(n)
  tour.active = undefined
  const next = n === 5 ? "Use jobs and kill %<number> to stop your server." :
    tour.done.size === missions.length ? "All missions completed!" : "Type tour to choose another."
  return `Mission ${n} complete! ${tour.done.size}/8   ${next}\n`
}
