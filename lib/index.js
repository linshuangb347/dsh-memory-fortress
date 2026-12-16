// dsh-memory-fortress — the package's single Host entry.
//
// DSH 0.3.0-rc.2 derives one Client boot-graph row per *resolved package* and
// refuses a package that resolves from more than one active Loader source
// ("package <name> resolves from multiple active Loader sources"). Three
// subpath rows (`dsh-memory-fortress/memory-evolve`, `/graph-memory`,
// `/status-pill`) all resolve to this one package, so they are mounted from a
// single row instead, keeping one source per package.

import * as memoryEvolve from './memory-evolve/lib/index.js'
import * as graphMemory from './graph-memory/host.js'
import * as statusPill from './status-pill/host.js'

export const name = 'dsh-memory-fortress'

/**
 * Mount the three cooperating plugins as sub-plugins of this one row, so each
 * keeps its own `inject` gate and fiber.
 *
 * @param ctx - the row's Cordis context.
 * @param config - `{ memoryEvolve?, graphMemory?, statusPill? }`; memory-evolve
 *   is the only plugin that reads configuration, and the other two ignore it.
 */
export function apply(ctx, config = {}) {
  ctx.plugin(memoryEvolve, config.memoryEvolve ?? {})
  ctx.plugin(graphMemory)
  ctx.plugin(statusPill)
}
