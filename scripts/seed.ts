import { mkdir } from "node:fs/promises"
import { join } from "node:path"
import { seed } from "../src/playground"

const root = Bun.argv[2]
if (!root) throw new Error("Expected a rootfs staging path")
await mkdir(join(root, "home"))
await seed(join(root, "home/user"))
