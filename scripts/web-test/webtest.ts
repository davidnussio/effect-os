// Boots the web build (build/web, from scripts/build-web.sh) in headless
// Chrome and prints the guest's serial output. Exits 0 when --expect matches.
//
//   bun scripts/web-test/webtest.ts --expect 'effect:~ #'
//   bun scripts/web-test/webtest.ts --script 'effect:~ #=>ps\n' --expect 'effect:~ #'
//   bun scripts/web-test/webtest.ts --initrdUrl tbtest.cpio.gz --expect 'TBTEST DONE failures=0'
//
// --script "REGEX=>text" types text once REGEX has appeared; steps run in order.
// --initrdUrl names a file in build/web-test (see build.sh) to boot instead of EffectOS.
import { parseArgs } from "util"
const { values } = parseArgs({
  args: Bun.argv.slice(2),
  options: {
    append: { type: "string" }, expect: { type: "string" },
    fail: { type: "string", default: "Kernel panic" }, timeout: { type: "string", default: "300" },
    cpu: { type: "string" }, smp: { type: "string" }, initrdUrl: { type: "string" }, quiet: { type: "boolean", default: false },
    script: { type: "string", multiple: true }
  }
})
// Files come from this directory, then build/web (or EFFECTOS_WEB_DIR), then build/web-test.
const web = process.env.EFFECTOS_WEB_DIR ? process.env.EFFECTOS_WEB_DIR.replace(/\/?$/, "/") : import.meta.dir + "/../../build/web/"
const roots = [import.meta.dir + "/", web, import.meta.dir + "/../../build/web-test/"]
const root = roots[0]
const server = Bun.serve({
  port: 0,
  fetch: async request => {
    const path = decodeURIComponent(new URL(request.url).pathname).replace(/^\/+/, "")
    if (path.split("/").includes("..")) return new Response("Not found", { status: 404 })
    let file = null
    for (const dir of roots) if (!file && await Bun.file(dir + path).exists()) file = Bun.file(dir + path)
    if (!file) return new Response("Not found", { status: 404 })
    return new Response(file, { headers: {
      "Cross-Origin-Opener-Policy": "same-origin", "Cross-Origin-Embedder-Policy": "require-corp",
      "Cross-Origin-Resource-Policy": "cross-origin", "Cache-Control": "no-store" } })
  }
})
const profile = `${process.env.TMPDIR ?? "/tmp"}/effectos-web-test-${process.pid}`
const chrome = Bun.spawn([process.env.CHROME ?? "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome", "--headless=new",
  "--remote-debugging-port=0", `--user-data-dir=${profile}`, "--no-first-run", "--no-default-browser-check",
  "--disable-background-timer-throttling", "--disable-renderer-backgrounding", "about:blank"], { stderr: "pipe", stdout: "ignore" })
const cleanup = async (code: number) => {
  chrome.kill(); await chrome.exited; server.stop(true)
  await Bun.$`rm -rf ${profile}`.quiet().nothrow(); process.exit(code)
}
let wsUrl = ""
const reader = chrome.stderr.getReader(); const dec = new TextDecoder(); let err = ""
while (!wsUrl) {
  const { value, done } = await reader.read(); if (done) break
  err += dec.decode(value); wsUrl = err.match(/DevTools listening on (ws:\S+)/)?.[1] ?? ""
}
if (!wsUrl) { console.error("Chrome did not start:\n" + err); await cleanup(2) }
const port = new URL(wsUrl).port
const params = new URLSearchParams()
for (const key of ["append", "cpu", "smp", "initrdUrl"] as const) if (values[key]) params.set(key, values[key]!)
const target = await (await fetch(`http://127.0.0.1:${port}/json/new?${encodeURIComponent(`http://localhost:${server.port}/test.html?${params}`)}`, { method: "PUT" })).json() as any
const ws = new WebSocket(target.webSocketDebuggerUrl)
await new Promise(resolve => ws.addEventListener("open", resolve))
let id = 0; const pending = new Map<number, (v: any) => void>()
ws.addEventListener("message", event => {
  const message = JSON.parse(String(event.data))
  if (message.id && pending.has(message.id)) { pending.get(message.id)!(message.result ?? message.error); pending.delete(message.id) }
  else if (message.method === "Runtime.exceptionThrown") console.error("[page exception]", message.params.exceptionDetails.exception?.description ?? message.params.exceptionDetails.text)
  else if (message.method === "Runtime.consoleAPICalled" && ["error", "warning"].includes(message.params.type)) console.error("[console]", message.params.args.map((a: any) => a.value ?? a.description).join(" "))
})
const send = (method: string, p: object = {}) => new Promise<any>(resolve => { pending.set(++id, resolve); ws.send(JSON.stringify({ id, method, params: p })) })
await send("Runtime.enable")
const evaluate = async (expression: string) => (await send("Runtime.evaluate", { expression, returnByValue: true })).result?.value
const expect = values.expect ? new RegExp(values.expect) : null
const fail = values.fail ? new RegExp(values.fail) : null
const script = (values.script ?? []).map(step => { const i = step.indexOf("=>"); return { after: new RegExp(step.slice(0, i)), text: step.slice(i + 2).replaceAll("\\n", "\n") } })
const started = Date.now(); let seen = 0, mark = 0, shownErrors = 0
for (;;) {
  await Bun.sleep(1000)
  const log: string = (await evaluate("globalThis.__log")) ?? ""
  const clean = log.replace(/\x1b\[[0-9;?]*[A-Za-z]/g, "")
  if (!values.quiet && clean.length > seen) process.stdout.write(clean.slice(seen))
  seen = clean.length
  const errors: string[] = (await evaluate("globalThis.__errors")) ?? []
  for (const e of errors.slice(shownErrors)) console.error("[qemu stderr]", e)
  shownErrors = errors.length
  const step = script[0]
  if (step?.after.test(clean.slice(mark))) {
    script.shift(); mark = clean.length; await evaluate(`globalThis.__type(${JSON.stringify(step.text)})`)
  }
  const elapsed = ((Date.now() - started) / 1000).toFixed(0)
  if (!script.length && expect?.test(clean.slice(mark))) { console.log(`\n=== PASS after ${elapsed}s: matched ${expect}`); await cleanup(0) }
  if (fail?.test(clean)) { console.log(`\n=== FAIL after ${elapsed}s: matched ${fail}`); await cleanup(1) }
  if (Date.now() - started > Number(values.timeout) * 1000) { console.log(`\n=== TIMEOUT after ${elapsed}s`); if (values.quiet) console.log(clean.slice(-3000)); await cleanup(3) }
}
