import { cp } from "node:fs/promises"
import path from "node:path"

import type { RootfsCopier } from "../../services/preview-worker/gvisor/rootfsCopy"

/**
 * Portable stand-in for the production `cp -a` copier, for unit tests that run
 * on hosts without GNU cp or without root. Same observable layout (the top-level
 * `dev` entry is omitted); metadata fidelity is NOT claimed -- the real copier
 * is covered by tests/rootfsCopy.test.ts (Linux) and the real-gVisor suites.
 */
export const portableRootfsCopier: RootfsCopier = {
  async copy(source, destination) {
    await cp(source, destination, {
      recursive: true,
      verbatimSymlinks: true,
      filter: (entry) => {
        const relative = path.relative(source, entry)
        return !(relative === "dev" || relative.startsWith(`dev${path.sep}`))
      },
    })
  },
}
