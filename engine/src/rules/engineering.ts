import type { GameState, HexId, Side } from "../types.ts";
import { canonicalHexId } from "../hex-model.ts";

/**
 * OCS 13.8b: a combat-mode engineer bridges every river hexside of its hex.
 * The effect is automatic, costs no SP, and disappears with the engineer's
 * ability or when it leaves the hex.
 */
export function bridgeHexesForSide(state: GameState, side: Side): Set<HexId> {
  const bridges = new Set<HexId>();
  for (const unit of state.units) {
    if (unit.side !== side || !unit.hex || unit.carriedBy) continue;
    if (!unit.engineer || unit.mode !== "combat") continue;
    bridges.add(canonicalHexId(unit.hex));
  }
  return bridges;
}
