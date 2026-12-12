import { Effect } from "effect"
import { Linux } from "./linux"

type LinuxShape = Parameters<typeof Linux.of>[0]

/** A Linux service for host tests. Each test overrides the calls it observes. */
export const fakeLinux = (overrides: Partial<LinuxShape> = {}) => Linux.of({
  mount: () => Effect.void,
  loadModule: () => Effect.void,
  setLink: () => Effect.void,
  setIpv4: () => Effect.void,
  ipv4: () => Effect.succeed(null),
  addDefaultRoute: () => Effect.void,
  uname: Effect.succeed({
    sysname: "Linux",
    nodename: "(none)",
    release: "7.3.7-1-virt",
    version: "#1 SMP",
    machine: "aarch64",
    domainname: "(none)"
  }),
  spawn: () => Effect.die("spawn is not available in host tests"),
  reapAdopted: Effect.void,
  childrenPending: Effect.succeed(false),
  stopChildren: () => Effect.void,
  reboot: Effect.void,
  poweroff: Effect.void,
  ...overrides
})
