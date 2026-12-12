import * as fs from "node:fs/promises"
import { join } from "node:path"

export const home = "/home/user"
const json = (value: unknown) => JSON.stringify(value, null, 2) + "\n"
const rows = <A>(count: number, f: (n: number) => A) => Array.from({ length: count }, (_, i) => f(i + 1))

// One deterministic seed for the archive and reset-demo. No host paths or dates.
export const examples = () => {
  const names = ["Ada", "Luca", "Emma", "Leo", "Nora", "Hugo", "Eva", "Lina"]
  const cities = ["Lugano", "Bern", "Zurich", "Basel", "Geneva"]
  const products = ["Keyboard", "Mouse", "Monitor", "Headset", "Camera", "Dock"]
  const users = rows(240, id => ({
    id, name: names[id % names.length] + " " + id, email: `user${id}@example.org`,
    age: 18 + (id * 17) % 55, city: cities[id % cities.length], active: id % 4 !== 0
  }))
  const log = rows(300, i => {
    const time = new Date(Date.UTC(2026, 0, 1) + i * 10000).toISOString()
    const status = i % 23 === 0 ? 500 : i % 7 === 0 ? 404 : 200
    return { time, status, path: status === 404 ? "/missing" : i % 2 ? "/" : "/api/items" }
  })
  const messages = log.map(({ time, status, path }) => `${time} ${status === 500 ? "ERROR" : "INFO"} GET ${path} ${status}\n`)
  return {
    "README.md": `# Welcome to EffectOS

Try tour or help. Press Tab to complete a command or path.
find . | filter type = file | sort size desc | take 3
open data/users.json | filter active = true | select name city | take 5
grep ERROR logs/application.log
edit documents/todo.txt

Changes live in RAM. reset-demo restores example files. Reboot clears everything.
`,
    "welcome.txt": "Hello from the Linux guest! Try tree or tour.\n",
    ".config/effectos.json": json({ theme: "mint", editor: "edit" }),
    "documents/todo.txt": "[ ] Edit this list\n[ ] Start a local web server\n[ ] Find the treasure\n",
    "documents/notes.md": "# Field notes\n\nEffectOS commands return typed values. Try ps | describe.\n",
    "documents/shopping.txt": "Flour\nEggs\nPecorino\nTomatoes\n",
    "documents/recipes/pizza.md": "# Pizza\nMix flour, water, yeast and salt. Let rise. Stretch, top and bake.\n",
    "documents/recipes/carbonara.md": "# Carbonara\nToss spaghetti with guanciale. Off the heat, stir in eggs, pecorino and pepper.\n",
    "projects/hello/main.ts": 'const message: string = "Hello, EffectOS!"\nconsole.log(message)\n',
    "projects/hello/package.json": json({ name: "hello", private: true, type: "module" }),
    "projects/calculator/main.ts": "export const add = (a: number, b: number) => a + b\n",
    "projects/calculator/README.md": "# Calculator\nA small TypeScript example to explore with edit.\n",
    "data/users.json": json(users),
    "data/products.json": json(rows(180, id => ({ id, name: products[id % 6] + " " + id, price: ((id * 3217) % 40000) / 100, stock: id % 19 }))),
    "data/countries.csv": "country,continent,capital\nSwitzerland,Europe,Bern\nItaly,Europe,Rome\nJapan,Asia,Tokyo\nKenya,Africa,Nairobi\nChile,South America,Santiago\nCanada,North America,Ottawa\nFrance,Europe,Paris\nAustralia,Oceania,Canberra\n",
    "data/weather.json": json(cities.map((city, i) => ({ city, temperature: 19 - i, rain: i % 2 === 1 }))),
    "logs/access.log": log.map(({ time, path, status }) => `${time} GET ${path} ${status}\n`).join(""),
    "logs/application.log": messages.join(""),
    "logs/errors.log": messages.filter(line => line.includes("ERROR")).join(""),
    "website/index.html": '<!doctype html>\n<title>EffectOS</title>\n<link rel="stylesheet" href="style.css">\n<h1>Hello from EffectOS!</h1>\n<script src="app.js"></script>\n',
    "website/style.css": "body { background: #102026; color: #5deac5; font: 18px monospace; }\n",
    "website/app.js": 'console.log("Served by EffectOS")\n',
    "website/users.json": json(users.slice(0, 10)),
    "downloads/example.txt": "Hello from the downloads folder.\n",
    "downloads/archive.txt": "Hello from the archive folder.\n",
    ".secret/treasure.txt": "You found the treasure! The secret word is FIBER.\n"
  }
}

// Restore only named fixtures. Refuse symlink directories and replace files
// by rename so a link in the playground cannot redirect a reset elsewhere.
export async function seed(root: string) {
  const directory = async (path: string) => {
    await fs.mkdir(path).catch(error => { if (error.code !== "EEXIST") throw error })
    if (!(await fs.lstat(path)).isDirectory()) throw new Error(`Expected directory: ${path}`)
  }
  await directory(root)
  await directory(join(root, "playground"))
  for (const [relative, text] of Object.entries(examples())) {
    const parts = relative.split("/")
    const filename = parts.pop()!
    let folder = root
    for (const part of parts) {
      folder = join(folder, part)
      await directory(folder)
    }
    const path = join(folder, filename)
    const temp = path + ".seed"
    await fs.writeFile(temp, text, { flag: "wx" })
    await fs.rename(temp, path)
  }
}
