import { Effect } from "effect"
import { Linux } from "./linux"

type LinuxShape = Parameters<typeof Linux.of>[0]

/** A Linux service for host tests. Each test overrides the calls it observes. */
export const fakeLinux = (overrides: Partial<LinuxShape> = {}) => Linux.of({
  mount: () => Effect.void,
  spawn: () => Effect.die("spawn is not available in host tests"),
  reapAdopted: Effect.void,
  childrenPending: Effect.succeed(false),
  stopChildren: () => Effect.void,
  poweroff: Effect.void,
  ...overrides
})
