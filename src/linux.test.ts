import { expect, test } from "bun:test"
import { Effect } from "effect"
import { Linux, MountError, mountEarlyFilesystems } from "./linux"
import { fakeLinux } from "./linux.fake"

test("init requests proc, sysfs and devtmpfs in boot order", async () => {
  const calls: string[][] = []
  await Effect.runPromise(mountEarlyFilesystems.pipe(Effect.provideService(Linux, fakeLinux({
    mount: (filesystem, target) => Effect.sync(() => { calls.push([filesystem, target]) })
  }))))
  expect(calls).toEqual([["proc", "/proc"], ["sysfs", "/sys"], ["devtmpfs", "/dev"]])
})

test("init stops at the failed mount and preserves its diagnostic", async () => {
  const targets: string[] = []
  const error = await Effect.runPromise(mountEarlyFilesystems.pipe(
    Effect.provideService(Linux, fakeLinux({
      mount: (filesystem, target) => Effect.gen(function* () {
        targets.push(target)
        if (target === "/sys") return yield* new MountError({ filesystem, target, errno: 2 })
      })
    })),
    Effect.flip
  ))
  expect(targets).toEqual(["/proc", "/sys"])
  expect(error.message).toBe("mount sysfs on /sys failed (errno 2)")
})
