// Serves build/web on http://localhost:8088 with the cross-origin isolation
// headers that WebAssembly threads need, as coi-serviceworker does on GitHub Pages.
const root = new URL("../build/web/", import.meta.url).pathname
const port = Number(process.env.PORT ?? 8088)

Bun.serve({
  port,
  fetch: async request => {
    const path = new URL(request.url).pathname
    const file = Bun.file(root + (path.endsWith("/") ? `${path}index.html` : path).replace(/^\/+/, ""))
    if (!path.split("/").every(part => part !== "..") || !(await file.exists())) return new Response("Not found", { status: 404 })
    return new Response(file, {
      headers: {
        "Cross-Origin-Opener-Policy": "same-origin",
        "Cross-Origin-Embedder-Policy": "require-corp",
        "Cross-Origin-Resource-Policy": "cross-origin"
      }
    })
  }
})
console.log(`EffectOS web demo on http://localhost:${port}/`)
