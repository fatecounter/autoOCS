import type {
  GameAction,
  GameEvent,
  GameState,
  HexDefinition,
  HexId,
  MapDefinition,
  Side,
  UnitInstance,
} from "../types.ts";
import { EngineError } from "../types.ts";
import { canonicalHexId, getHexDefinition } from "../hex-model.ts";
import { isEnemyZOCAt } from "./zoc.ts";
import { oppositeSide } from "./sides.ts";
import { weatherProhibitsConstruction } from "./weather.ts";

export type RailSourceReason =
  | "missing"
  | "not-rail"
  | "enemy-occupied"
  | "enemy-zoc"
  | "wrong-gauge";
export type RailStationReason =
  | RailSourceReason
  | "not-controlled"
  | "disconnected";

export interface RailSourceInfo {
  hex: HexId;
  kind: "rail-source";
  valid: boolean;
  reason?: RailSourceReason;
  /** Rail path back to the source (a boundary entry or railhead). */
  path: HexId[];
}

export interface RailStationInfo {
  hex: HexId;
  kind: "rail-station";
  valid: boolean;
  controlled: boolean;
  connected: boolean;
  reason?: RailStationReason;
  /** Rail path from the connected rail source to this station. */
  path: HexId[];
  sourceHex: HexId | null;
}

export interface RailNetworkInfo {
  side: Side;
  sources: RailSourceInfo[];
  stations: RailStationInfo[];
  /** Hexes reachable along the side's rail net, including sources. */
  connected: HexId[];
}

interface RailEntry {
  sourceHex: HexId;
  prev: HexId | null;
}

function canonicalOrNull(hex: HexId): HexId | null {
  try {
    return canonicalHexId(hex);
  } catch {
    return null;
  }
}

/**
 * OCS 13.3f: each side uses one rail gauge. Scenarios that omit gauge data
 * (legacy TTW campaigns) treat every rail hex as compatible.
 */
export function railGaugeForSide(state: GameState, side: Side): string | undefined {
  return state.railGauge?.bySide?.[side] ?? state.railGauge?.default;
}

export function railGaugeAt(state: GameState, hex: HexId): string | undefined {
  const canonical = canonicalOrNull(hex);
  if (!canonical) return undefined;
  return state.railGauge?.hexes?.[canonical] ?? state.railGauge?.default;
}

export function railGaugeCompatible(state: GameState, hex: HexId, side: Side): boolean {
  const sideGauge = railGaugeForSide(state, side);
  const hexGauge = railGaugeAt(state, hex);
  return !sideGauge || !hexGauge || sideGauge === hexGauge;
}

export function isRailHex(map: MapDefinition, hex: HexId): boolean {
  const canonical = canonicalOrNull(hex);
  if (!canonical) return false;
  const definition = map.hexes[canonical];
  return Boolean(definition?.railEdges?.length);
}

/**
 * OCS 13.3f/13.3g rail conversion.
 *
 * A railroad-repair unit converts one rail hex after entering it. One unit may
 * convert at most four hexes per Movement Phase (or its printed MA if lower),
 * may not convert a hex in an enemy ZOC even if friendly units cancel it, and
 * may not use rail movement through a hex it converted this phase.
 */
export function repairRail(
  state: GameState,
  map: MapDefinition,
  action: Extract<GameAction, { type: "RAIL_REPAIR" }>,
  events: GameEvent[],
): void {
  if (state.phase !== "movement") {
    throw new EngineError("WRONG_PHASE", "rail conversion happens in the Movement Phase (OCS 13.3g)");
  }
  if (weatherProhibitsConstruction(state)) {
    throw new EngineError("WEATHER_NO_CONSTRUCTION", "mud weather prohibits construction and repair (TTW 1.8)");
  }
  const unit = state.units.find(candidate => candidate.id === action.unitId);
  if (!unit) throw new EngineError("UNIT_NOT_FOUND", `unknown unit: ${action.unitId}`);
  if (unit.side !== state.currentSide) {
    throw new EngineError("WRONG_SIDE", "only the active side may convert rail");
  }
  if (!unit.hex) throw new EngineError("UNIT_OFF_MAP", "off-map units cannot convert rail");
  if (!unit.railRepair) {
    throw new EngineError("RAIL_REPAIR_REQUIRED", `${unit.id} is not a railroad repair unit (OCS 13.3g)`);
  }
  const combatFace = unit.mode === "combat"
    || (unit.disrupted && unit.reserveFace === "combat");
  if (!combatFace) {
    throw new EngineError(
      "COMBAT_MODE_REQUIRED",
      "a rail repair unit must be in combat mode, or DG after having been in combat mode (OCS 13.3g)",
    );
  }
  const hex = canonicalHexId(action.hex ?? unit.hex);
  if (hex !== unit.hex) {
    throw new EngineError("MOVE_INTO_HEX", "move the rail repair unit into the target hex before converting it");
  }
  const phaseStart = state.phaseStartHexes?.[unit.id];
  if (phaseStart !== undefined && phaseStart === hex) {
    throw new EngineError("MOVE_INTO_HEX", "rail conversion requires entering the hex this phase (OCS 13.3g)");
  }
  if (!map.hexes[hex]) throw new EngineError("HEX_NOT_FOUND", `${hex} is not on the map`);
  if (!isRailHex(map, hex)) throw new EngineError("NOT_RAIL", `${hex} has no rail line`);
  if (state.units.some(other =>
    other.hex === hex
    && other.side !== unit.side
    && other.unitClass === "ground"
    && other.type !== "formation"
    && other.type !== "transport")) {
    throw new EngineError("ENEMY_OCCUPIED", "cannot convert rail in an enemy-occupied hex");
  }
  if (isEnemyZOCAt(state, hex, unit.side, { ignoreCancellation: true, map })) {
    throw new EngineError("ENEMY_ZOC", "rail in an enemy ZOC cannot be converted, even if the ZOC is cancelled (OCS 13.3f)");
  }
  const sideGauge = railGaugeForSide(state, unit.side);
  const hexGauge = railGaugeAt(state, hex);
  if (!sideGauge || !hexGauge) {
    throw new EngineError("NO_RAIL_GAUGE", "this scenario does not define rail gauges");
  }
  if (sideGauge === hexGauge) {
    throw new EngineError("RAIL_GAUGE_ALREADY_SIDE", `${hex} already uses ${sideGauge} gauge`);
  }
  const printedMA = unit.moveModeMA ?? unit.movementAllowance;
  const limit = Math.max(0, Math.min(4, printedMA));
  const conversions = (state.railRepairs ?? []).filter(record =>
    record.turn === state.turn
    && record.phase === state.phase
    && record.unitId === unit.id);
  if (conversions.length >= limit) {
    throw new EngineError(
      "RAIL_REPAIR_LIMIT",
      `${unit.id} may convert at most ${limit} rail hexes this phase (OCS 13.3g)`,
    );
  }
  if ((state.railRepairs ?? []).some(record =>
    record.turn === state.turn && record.phase === state.phase && record.hex === hex)) {
    throw new EngineError("RAIL_HEX_ALREADY_CONVERTED", `${hex} was already converted this phase`);
  }

  state.railGauge = {
    default: state.railGauge?.default ?? sideGauge,
    bySide: state.railGauge?.bySide ?? {},
    hexes: { ...(state.railGauge?.hexes ?? {}), [hex]: sideGauge },
  };
  state.railRepairs = [
    ...(state.railRepairs ?? []),
    { hex, turn: state.turn, phase: state.phase, side: unit.side, unitId: unit.id },
  ];
  events.push({
    type: "RAIL_GAUGE_CHANGED",
    hex,
    side: unit.side,
    fromGauge: hexGauge,
    toGauge: sideGauge,
    unitId: unit.id,
  });
}

/** OCS 13.3c terrain portion of a train station hex. */
export function stationTerrain(definition: HexDefinition): boolean {
  return definition.port === true
    || definition.terrain.some(terrain =>
      terrain === "village" || terrain === "city" || terrain === "majorCity",
    );
}

function isCombatUnit(unit: UnitInstance): boolean {
  return unit.type !== "formation";
}

function hasEngineerHq(state: GameState, hex: HexId, side: Side): boolean {
  return state.units.some(unit =>
    unit.side === side
    && unit.hex === hex
    && unit.type === "headquarters"
    && unit.engineer === true,
  );
}

/** OCS 13.3c: rail hex with a station feature or an engineer-capable HQ. */
export function isRailStationHex(
  state: GameState,
  map: MapDefinition,
  hex: HexId,
  side: Side,
): boolean {
  const canonical = canonicalOrNull(hex);
  if (!canonical || !isRailHex(map, canonical)) return false;
  return stationTerrain(getHexDefinition(map, canonical))
    || hasEngineerHq(state, canonical, side);
}

function buildRailAdjacency(map: MapDefinition): Map<HexId, Set<HexId>> {
  const adjacency = new Map<HexId, Set<HexId>>();
  for (const [rawHex, definition] of Object.entries(map.hexes)) {
    const hex = canonicalOrNull(rawHex);
    if (!hex || !definition.railEdges?.length) continue;
    const neighbors = adjacency.get(hex) ?? new Set<HexId>();
    for (const rawNeighbor of definition.railEdges) {
      const neighbor = canonicalOrNull(rawNeighbor);
      if (!neighbor) continue;
      if (!map.hexes[neighbor]?.railEdges?.length) continue;
      neighbors.add(neighbor);
      const reverse = adjacency.get(neighbor) ?? new Set<HexId>();
      reverse.add(hex);
      adjacency.set(neighbor, reverse);
    }
    adjacency.set(hex, neighbors);
  }
  return adjacency;
}

function pathFromEntry(hex: HexId, entries: Map<HexId, RailEntry>): HexId[] {
  const path: HexId[] = [];
  let cursor: HexId | null = hex;
  while (cursor) {
    path.push(cursor);
    cursor = entries.get(cursor)?.prev ?? null;
  }
  return path.reverse();
}

/**
 * Rail-network connectivity for one side (OCS 13.3c / 13.3h).
 *
 * Rail sources are scenario-defined boundary entries or railheads. A station
 * is usable only when it is controlled by the side and a rail path from one of
 * that side's sources reaches it without entering an enemy combat-unit hex or
 * an uncancelled enemy ZOC.
 */
export function railNetworkForSide(
  state: GameState,
  map: MapDefinition,
  side: Side,
): RailNetworkInfo {
  const enemyCombatHexes = new Set<HexId>(
    state.units
      .filter(unit => unit.side !== side && unit.hex && isCombatUnit(unit))
      .map(unit => unit.hex!),
  );
  const zocCache = new Map<HexId, boolean>();
  const zocAt = (hex: HexId): boolean => {
    const cached = zocCache.get(hex);
    if (cached !== undefined) return cached;
    const value = isEnemyZOCAt(state, hex, side, { map });
    zocCache.set(hex, value);
    return value;
  };

  const control = new Set<HexId>(
    (state.railControl[side] ?? [])
      .map(canonicalOrNull)
      .filter((hex): hex is HexId => Boolean(hex)),
  );
  const enemySide = oppositeSide(state, side);
  const enemyControl = new Set<HexId>(
    (state.railControl[enemySide] ?? [])
      .map(canonicalOrNull)
      .filter((hex): hex is HexId => Boolean(hex)),
  );

  const configuredSources = [...new Set(
    (state.railSources[side] ?? [])
      .map(canonicalOrNull)
      .filter((hex): hex is HexId => Boolean(hex)),
  )].sort((left, right) => left.localeCompare(right, undefined, { numeric: true }));

  const sources: RailSourceInfo[] = [];
  const roots: HexId[] = [];
  const sideGauge = railGaugeForSide(state, side);
  for (const hex of configuredSources) {
    let reason: RailSourceReason | undefined;
    if (!map.hexes[hex]) reason = "missing";
    else if (!isRailHex(map, hex)) reason = "not-rail";
    else if (enemyCombatHexes.has(hex)) reason = "enemy-occupied";
    else if (zocAt(hex)) reason = "enemy-zoc";
    else if (sideGauge && railGaugeAt(state, hex) !== sideGauge) reason = "wrong-gauge";
    if (reason) {
      sources.push({ hex, kind: "rail-source", valid: false, reason, path: [] });
      continue;
    }
    roots.push(hex);
    sources.push({ hex, kind: "rail-source", valid: true, path: [hex] });
  }

  const adjacency = buildRailAdjacency(map);
  const entries = new Map<HexId, RailEntry>();
  const queue: HexId[] = [];
  for (const hex of roots) {
    entries.set(hex, { sourceHex: hex, prev: null });
    queue.push(hex);
  }

  while (queue.length) {
    const current = queue.shift()!;
    for (const next of adjacency.get(current) ?? []) {
      if (entries.has(next)) continue;
      if (!map.hexes[next]) continue;
      if (enemyCombatHexes.has(next)) continue;
      if (next !== current && zocAt(next)) continue;
      if (sideGauge && railGaugeAt(state, next) !== sideGauge) continue;
      // A rail station controlled by the enemy is a hard break in the net.
      const nextDefinition = getHexDefinition(map, next);
      if (stationTerrain(nextDefinition) && enemyControl.has(next) && !control.has(next)) {
        continue;
      }
      entries.set(next, {
        sourceHex: entries.get(current)!.sourceHex,
        prev: current,
      });
      queue.push(next);
    }
  }

  const stations: RailStationInfo[] = [];
  const candidateHexes = Object.keys(map.hexes)
    .map(canonicalOrNull)
    .filter((hex): hex is HexId => Boolean(hex) && isRailStationHex(state, map, hex!, side))
    .sort((left, right) => left.localeCompare(right, undefined, { numeric: true }));

  for (const hex of candidateHexes) {
    const occupiedBySide = state.units.some(unit =>
      unit.side === side && unit.hex === hex && isCombatUnit(unit),
    );
    const controlled = control.has(hex) || occupiedBySide || hasEngineerHq(state, hex, side);
    const connected = entries.has(hex);
    let reason: RailStationReason | undefined;
    if (!controlled) reason = "not-controlled";
    else if (enemyCombatHexes.has(hex)) reason = "enemy-occupied";
    else if (!connected) reason = "disconnected";
    else if (zocAt(hex)) reason = "enemy-zoc";
    else if (sideGauge && railGaugeAt(state, hex) !== sideGauge) reason = "wrong-gauge";
    stations.push({
      hex,
      kind: "rail-station",
      valid: !reason,
      controlled,
      connected,
      reason,
      path: connected ? pathFromEntry(hex, entries) : [],
      sourceHex: entries.get(hex)?.sourceHex ?? null,
    });
  }

  return {
    side,
    sources,
    stations,
    connected: [...entries.keys()].sort((left, right) =>
      left.localeCompare(right, undefined, { numeric: true }),
    ),
  };
}
