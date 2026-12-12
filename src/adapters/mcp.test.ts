import { expect, test } from "bun:test"
import { Context, Option } from "effect"
import { Tool } from "effect/ai"
import { allCapabilities } from "../command"
import { commands } from "../commands"
import { tools } from "./mcp"

const describe = (tool: ReturnType<typeof tools>[number]) => ({
  name: tool.name,
  readOnly: Context.get(tool.annotations, Tool.Readonly),
  destructive: Context.get(tool.annotations, Tool.Destructive)
})

test("by default the adapter exposes only read-only commands", () => {
  expect(tools(commands).map(tool => tool.name)).toEqual([
    "ls", "cd", "cat", "pwd", "find", "tree", "du", "df", "stat", "echo", "grep", "head", "tail",
    "wc", "diff", "base64", "sha256sum", "open", "ps", "fibers", "free", "uptime", "uname", "ip", "services", "logs", "traces", "metrics", "config",
    "pid", "jobs", "fg", "schedules", "ss", "date", "whoami", "id", "hostname", "sleep", "fastfetch",
    "benchmark", "cowsay", "cal", "fortune", "which", "man", "help"
  ])
})

test("privileged commands need their capability in the allowlist", () => {
  const all = tools(commands, { allow: allCapabilities }).map(describe)
  expect(all).toHaveLength(commands.commands.length)
  expect(all.filter(tool => tool.destructive).map(tool => tool.name)).toEqual([
    "touch", "mkdir", "rm", "cp", "mv", "ln", "save", "run", "exec", "kill", "schedule", "unschedule",
    "ping", "reboot", "reset-demo", "watch", "edit", "poweroff"
  ])
  expect(all.find(t => t.name === "mount")).toMatchObject({ readOnly: false, destructive: false })
  expect(all.find(t => t.name === "serve")).toMatchObject({ readOnly: false })
  // mount also lists, but it needs "mount" because it can mount too.
  expect(tools(commands, { allow: ["read-system", "power"] }).map(tool => tool.name)).toContain("poweroff")
  expect(tools(commands, { allow: ["read-system"] }).map(tool => tool.name)).not.toContain("mount")
  expect(tools(commands, { allow: ["read-system", "spawn-processes", "power"] }).map(tool => tool.name)).not.toContain("schedule")
})

test("tool parameters come from the input schemas", () => {
  const schema = (name: string) => Tool.getJsonSchema(tools(commands).find(tool => tool.name === name)!)
  expect(schema("cat")).toMatchObject({ type: "object", properties: { path: { type: "string" } }, required: ["path"] })
  expect(schema("ls")).toMatchObject({ type: "object", properties: { path: { type: "string" } } })
  expect(schema("ls")).not.toHaveProperty("required")
  // MCP requires an object schema even without parameters.
  expect(schema("ps")).toMatchObject({ type: "object" })
})

test("tool results and errors use the command schemas", () => {
  const tool = tools(commands).find(tool => tool.name === "ps")!
  const command = Option.getOrThrow(commands.lookup("ps"))
  expect(tool.successSchema).toBe(command.output)
  expect(tool.failureSchema).toBe(command.error)
})
