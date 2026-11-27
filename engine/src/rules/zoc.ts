import { adjacentDHexes, adjacentHexes, canonicalHexId } from "../hex-model.ts";
import type { GameState, HexId, MapDefinition, Side, UnitInstance } from "../types.ts";
import { oppositeSide } from "./sides.ts";

export interface ZocQueryOptions {
  /** Units currently moving never cancel an enemy ZOC for their own path. */
  excludeUnitIds?: ReadonlySet<string>;
  /** Retreat traces ignore cancellation (OCS 9.12e). */
  ignoreCancellation?: boolean;
  /** Map-aware adjacency; omitted only for legacy D-sheet callers/tests. */
  map?: MapDefinition;
}

/** OCS 4.5: only supplied, attack-capable units in combat mode exert ZOC. */
export function unitExertsZOC(unit: UnitInstance): boolean {
  return unit.unitClass === "ground"
    && Boolean(unit.hex)
    && unit.mode === "combat"
    && unit.supplied
    && unit.attack > 0;
}

/** OCS 4.5b: any friendly ground combat unit can cancel an enemy ZOC by staying put. */
export function unitCancelsZOC(unit: UnitInstance, side: Side): boolean {
  return unit.side === side
    && Boolean(unit.hex)
    && unit.stackPoints > 0
    && unit.unitClass === "ground"
    && unit.mode !== "strategic"
    && unit.type !== "headquarters";
}

export function isEnemyZOCAt(
  state: GameState,
  hex: HexId,
  side: Side,
  options: ZocQueryOptions = {},
): boolean {
  const canonical = canonicalHexId(hex);
  if (!options.ignoreCancellation) {
    const cancelled = state.units.some(unit =>
      unitCancelsZOC(unit, side)
      && unit.hex === canonical
      && !options.excludeUnitIds?.has(unit.id),
    );
    if (cancelled) return false;
  }
  const neighbors = options.map ? adjacentHexes(options.map, canonical) : adjacentDHexes(canonical);
  return neighbors.some(target =>
    state.units.some(unit =>
      unit.side !== side
      && unit.hex === target
      && unitExertsZOC(unit),
    ),
  );
}

/** All uncancelled ZOC hexes projected by `side`, for map overlays. */
export function zocHexesExertedBy(
  state: GameState,
  side: Side,
  map?: MapDefinition,
): HexId[] {
  const hexes = new Set<HexId>();
  for (const unit of state.units) {
    if (unit.side !== side || !unitExertsZOC(unit) || !unit.hex) continue;
    for (const hex of map ? adjacentHexes(map, unit.hex) : adjacentDHexes(unit.hex)) hexes.add(hex);
  }
  const opposing = oppositeSide(state, side);
  return [...hexes]
    .filter(hex => isEnemyZOCAt(state, hex, opposing, { map }))
    .sort((left, right) => left.localeCompare(right, undefined, { numeric: true }));
}

/** All uncancelled enemy-ZOC hexes affecting `side`. */
export function enemyZOCHexes(state: GameState, side: Side, map?: MapDefinition): HexId[] {
  const opposing = oppositeSide(state, side);
  return zocHexesExertedBy(state, opposing, map);
}
