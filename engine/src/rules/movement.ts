import type { GameEvent, GameState, HexId, MapDefinition, MovementType, Side, UnitInstance } from "../types.ts";
import { EngineError } from "../types.ts";
import {
  adjacentHexes,
  canonicalHexId,
  getHexDefinition,
  hexDistance,
  unitsInHex,
} from "../hex-model.ts";
import { canMoveInPhase, movementTypeForMode } from "./turn-manager.ts";
import { entryCost } from "./terrain.ts";
import { isEnemyZOCAt } from "./zoc.ts";
import { fuelStatusForUnit } from "./supply.ts";
import { isGroundAttacker, isGroundCombatUnit } from "./unit-values.ts";
import { bridgeHexesForSide } from "./engineering.ts";

export interface MovementCheck {
  ok: boolean;
  code?: string;
  reason?: string;
  cost?: number;
  enteredZOC?: boolean;
}

function findUnit(state: GameState, unitId: string) {
  return state.units.find(unit => unit.id === unitId);
}

function blocksGroundEntry(unit: UnitInstance): boolean {
  return unit.unitClass === "ground"
    && unit.type !== "transport"
    && unit.type !== "formation";
}

/**
 * OCS 6.1c minimum move: a unit with at least 1 MP may enter one hex whose
 * terrain cost exceeds its remaining MA, spending all remaining MA.
 */
function payableEntryCost(remainingMA: number, cost: number): number | null {
  if (!Number.isFinite(cost)) return null;
  if (cost <= remainingMA) return cost;
  return remainingMA >= 1 ? remainingMA : null;
}

/** Title rule: some air HQ markers may stop only in towns or friendly airbases. */
function airHqMoveRestriction(
  state: GameState,
  map: MapDefinition,
  unit: UnitInstance,
  target: HexId,
): string | null {
  if (!unit.airHQCommand) return null;
  const terrain = getHexDefinition(map, target).terrain;
  const town = terrain.some(value => value === "village" || value === "city" || value === "majorCity");
  const friendlyBase = (state.airbases ?? []).some(base =>
    base.hex === target && base.side === unit.side);
  if (state.titleRules?.air.airHqMoveTownsOnly && !town && !friendlyBase) {
    return "空军 HQ 必须停在村庄/城市格或友军空军基地（作品规则）";
  }
  const minDistance = unit.airHQStandoff
    ?? state.titleRules?.air.airHqStandoff[unit.side]
    ?? 0;
  const threatened = state.units.some(other =>
    other.side !== unit.side
    && Boolean(other.hex)
    && other.supplied
    && isGroundCombatUnit(other)
    && hexDistance(map, other.hex!, target) < minDistance,
  );
  if (threatened) {
    return `空军 HQ 必须距有补的敌方战斗单位至少 ${minDistance} 格（作品规则）`;
  }
  return null;
}

export function canMove(
  state: GameState,
  map: MapDefinition,
  unitId: string,
  to: HexId,
): MovementCheck {
  const unit = findUnit(state, unitId);
  if (!unit) return { ok: false, code: "UNIT_NOT_FOUND", reason: `unknown unit: ${unitId}` };
  if (unit.carriedBy) {
    return {
      ok: false,
      code: "UNIT_IS_CARGO",
      reason: `${unit.id} is loaded on ${unit.carriedBy}; move or unload the transport instead`,
    };
  }
  if (unit.side !== state.currentSide) {
    return { ok: false, code: "WRONG_SIDE", reason: "unit does not belong to the active side" };
  }
  if (unit.type === "formation" && !unit.airHQCommand) {
    return {
      ok: false,
      code: "FORMATION_MARKER",
      reason: "formation markers follow their formation anchor and cannot move independently",
    };
  }
  if (unit.type === "aircraft") {
    return {
      ok: false,
      code: "AIRCRAFT_MISSION",
      reason: "aircraft move only by flying an air mission (OCS 14.2c)",
    };
  }
  if (!unit.hex) return { ok: false, code: "UNIT_OFF_MAP", reason: "off-map units cannot move yet" };
  if (!canMoveInPhase(state, unit)) {
    return {
      ok: false,
      code: "WRONG_PHASE",
      reason: state.phase === "reaction"
        ? "only released Reserve units may move in the Reaction Phase"
        : state.phase === "exploit"
          ? "only Exploitation-mode or released Reserve units may move in the Exploitation Phase"
          : "moves are not allowed in this phase",
    };
  }
  if (state.phase === "reaction"
    && state.titleRules?.optionalRules.reactionBarrage
    && (state.barrages ?? []).some(record =>
      record.turn === state.turn
      && record.phase === "reaction"
      && record.unitIds.includes(unit.id))) {
    return {
      ok: false,
      code: "REACTION_BARRAGE_USED",
      reason: "artillery that fired under OCS 21.9a may not move in the same Reaction Phase",
    };
  }
  if (unit.remainingMA <= 0) {
    return { ok: false, code: "NO_MOVEMENT", reason: "unit has no remaining movement allowance" };
  }
  const fuel = fuelStatusForUnit(state, map, unit);
  if (fuel.needsFuel && !fuel.fueled) {
    return {
      ok: false,
      code: "NO_FUEL",
      reason: "track/truck movement requires fuel this phase; right-click the unit and refuel first (OCS 12.5a)",
    };
  }

  let target: HexId;
  try {
    target = canonicalHexId(to);
  } catch {
    return { ok: false, code: "INVALID_HEX", reason: `invalid target hex: ${to}` };
  }
  if (!adjacentHexes(map, unit.hex).includes(target)) {
    return { ok: false, code: "NOT_ADJACENT", reason: `${target} is not adjacent to ${unit.hex}` };
  }
  const enemyUnits = unitsInHex(state, target).filter(other => other.side !== unit.side);
  const blocking = enemyUnits.filter(other =>
    other.unitClass === "ground"
    && other.type !== "transport"
    && other.type !== "formation",
  );
  if (blocking.length) {
    return { ok: false, code: "ENEMY_OCCUPIED", reason: `target hex ${target} contains an enemy combat unit` };
  }
  if (enemyUnits.length && !isGroundAttacker(unit)) {
    return {
      ok: false,
      code: "ATTACK_UNIT_REQUIRED",
      reason: "entering a hex with enemy non-combat units or aircraft requires an attack unit (OCS 5.3a/9.14)",
    };
  }
  const airHqReason = airHqMoveRestriction(state, map, unit, target);
  if (airHqReason) {
    return { ok: false, code: "AIR_HQ_RESTRICTION", reason: airHqReason };
  }
  if (unit.zocStopped) {
    return {
      ok: false,
      code: "ZOC_STOPPED",
      reason: "unit already stopped by an enemy ZOC this phase; only an overrun may continue (OCS 4.5a)",
    };
  }

  const movementType = movementTypeForMode(unit);
  const bridges = bridgeHexesForSide(state, unit.side);

  const cost = entryCost({
    map,
    from: unit.hex,
    to: target,
    movementType: movementType ?? "leg",
    weather: state.weather ?? "dry",
    trainbusting: inTrainbustingZone(state, map, target, unit.side, movementType ?? "leg"),
    bridges,
  });
  if (!Number.isFinite(cost)) {
    return { ok: false, code: "IMPASSABLE", reason: `target hex ${target} is impassable` };
  }
  const paid = payableEntryCost(unit.remainingMA, cost);
  if (paid === null) {
    return {
      ok: false,
      code: "INSUFFICIENT_MA",
      reason: `entering ${target} costs ${cost} MP but only ${unit.remainingMA} remain`,
    };
  }

  const enteredZOC = movementType === "truck"
    && isEnemyZOCAt(state, target, unit.side, { excludeUnitIds: new Set([unit.id]), map });
  return { ok: true, cost: paid, enteredZOC };
}

export function applyMove(
  state: GameState,
  map: MapDefinition,
  unitId: string,
  to: HexId,
): GameEvent {
  const check = canMove(state, map, unitId, to);
  if (!check.ok || check.cost === undefined) {
    throw new EngineError(check.code ?? "MOVE_INVALID", check.reason ?? "move is invalid");
  }

  const unit = findUnit(state, unitId)!;
  const from = canonicalHexId(unit.hex!);
  const target = canonicalHexId(to);
  unit.hex = target;
  unit.remainingMA -= check.cost;
  unit.moved = true;
  unit.supplySourceId = unit.supplied ? unit.supplySourceId : null;

  if (check.enteredZOC) unit.zocStopped = true;

  return {
    type: "MOVE_HEX",
    unitId,
    from,
    to: target,
    cost: check.cost,
    enteredZOC: Boolean(check.enteredZOC),
  };
}

export function legalMoves(
  state: GameState,
  map: MapDefinition,
  unitId: string,
): HexId[] {
  const unit = findUnit(state, unitId);
  if (!unit || !unit.hex) return [];
  return adjacentHexes(map, unit.hex).filter(hex => canMove(state, map, unitId, hex).ok);
}

export interface ReachableHex {
  hex: HexId;
  cost: number;
  path: HexId[];
  perUnit: Record<string, number>;
}

export interface ReachOptions {
  /** Allow the final hex to be enemy-occupied (overrun target preview). */
  allowEnemyTarget?: boolean;
  /** Ignore road/rail rate overrides (OCS 8.1c: overruns may not use roads). */
  ignoreRoads?: boolean;
}

function movementProfile(unit: UnitInstance): MovementType {
  return movementTypeForMode(unit) ?? "leg";
}

/**
 * OCS 14.8b/c: a Trainbusting Zone is the marker hex plus its six neighbours.
 * Leg units are affected only when entering the marker hex itself.
 */
export function inTrainbustingZone(
  state: GameState,
  map: MapDefinition,
  hex: HexId,
  side: Side,
  movementType: MovementType,
): boolean {
  const target = canonicalHexId(hex);
  return (state.trainbusting ?? []).some(marker => {
    if (marker.owner === side) return false;
    const markerHex = canonicalHexId(marker.hex);
    if (markerHex === target) return true;
    return movementType !== "leg" && adjacentHexes(map, markerHex).includes(target);
  });
}

interface Frontier {
  hex: HexId;
  costs: Record<string, number>;
  path: HexId[];
  stopped: boolean;
}

function frontierScore(frontier: Frontier): number {
  const values = Object.values(frontier.costs);
  return Math.max(...values) * 1000 + values.reduce((sum, value) => sum + value, 0);
}

/**
 * Dijkstra over hexes for one unit or a co-moving stack. A stack pays each
 * hex entry once per unit (own movement type); its budget is the smallest
 * remaining MA. Truck units stop on entering an uncancelled enemy ZOC,
 * mirroring canMove. Leg and track MP ignore ZOC.
 */
export function reachableHexes(
  state: GameState,
  map: MapDefinition,
  unitIds: string[],
  options: ReachOptions = {},
): ReachableHex[] {
  if (unitIds.length === 0) return [];
  const requested = unitIds.map(unitId => {
    const unit = findUnit(state, unitId);
    if (!unit) throw new EngineError("UNIT_NOT_FOUND", `unknown unit: ${unitId}`);
    return unit;
  });
  const units = requested.filter(unit => unit.type !== "formation" && unit.type !== "aircraft");
  if (!units.length) return [];
  const origin = units[0].hex;
  if (!origin) return [];
  if (units.some(unit => unit.hex !== origin)) {
    throw new EngineError("STACK_NOT_COLOCATED", "all moving units must start in the same hex");
  }
  if (units.some(unit => unit.side !== state.currentSide)) {
    throw new EngineError("WRONG_SIDE", "units do not belong to the active side");
  }
  if (!units.every(unit => canMoveInPhase(state, unit))) return [];
  const budget = Math.min(...units.map(unit => unit.remainingMA));
  if (budget <= 0) return [];
  if (units.some(unit => unit.zocStopped)) return [];
  const fuelStates = units.map(unit => fuelStatusForUnit(state, map, unit));
  if (fuelStates.some(status => status.needsFuel && !status.fueled)) return [];

  const movingIds = new Set(units.map(unit => unit.id));
  const start: Frontier = {
    hex: origin,
    costs: Object.fromEntries(units.map(unit => [unit.id, 0])),
    path: [origin],
    stopped: false,
  };
  const best = new Map<HexId, Frontier>([[origin, start]]);
  const queue: Frontier[] = [start];
  const enemyHexes = new Set(
    state.units
      .filter(unit => unit.side !== state.currentSide && unit.hex && blocksGroundEntry(unit))
      .map(unit => unit.hex!),
  );
  const bridges = bridgeHexesForSide(state, state.currentSide);

  while (queue.length) {
    queue.sort((left, right) => frontierScore(left) - frontierScore(right));
    const current = queue.shift()!;
    if (best.get(current.hex) !== current) continue;
    if (current.stopped) continue;
    for (const next of adjacentHexes(map, current.hex)) {
      if (current.path.includes(next)) continue;
      const enemyHere = enemyHexes.has(next);
      if (enemyHere && !(options.allowEnemyTarget && !current.path.slice(1).some(hex => enemyHexes.has(hex)))) {
        continue;
      }
      const nextIsZOC = isEnemyZOCAt(state, next, state.currentSide, { excludeUnitIds: movingIds, map });
      const costs: Record<string, number> = {};
      let feasible = true;
      let anyStopped = enemyHere;
      for (const unit of units) {
        const movementType = movementProfile(unit);
        const step = entryCost({
          map,
          from: current.hex,
          to: next,
          movementType,
          weather: state.weather ?? "dry",
          ignoreRoads: options.ignoreRoads,
          trainbusting: inTrainbustingZone(state, map, next, state.currentSide, movementType),
          bridges,
        });
        const remainingNow = unit.remainingMA - current.costs[unit.id];
        const paid = payableEntryCost(remainingNow, step);
        if (paid === null) {
          feasible = false;
          break;
        }
        const total = current.costs[unit.id] + paid;
        costs[unit.id] = total;
        if (movementType === "truck" && nextIsZOC) anyStopped = true;
      }
      if (!feasible) continue;
      const candidate: Frontier = {
        hex: next,
        costs,
        path: [...current.path, next],
        stopped: anyStopped,
      };
      const existing = best.get(next);
      if (!existing || frontierScore(candidate) < frontierScore(existing)) {
        best.set(next, candidate);
        queue.push(candidate);
      }
    }
  }

  const results: ReachableHex[] = [];
  for (const [hex, frontier] of best) {
    if (hex === origin) continue;
    if (enemyHexes.has(hex) && !options.allowEnemyTarget) continue;
    results.push({
      hex,
      cost: Math.max(...Object.values(frontier.costs)),
      path: frontier.path,
      perUnit: frontier.costs,
    });
  }
  return results.sort((left, right) => left.cost - right.cost || left.hex.localeCompare(right.hex, undefined, { numeric: true }));
}

/** Move one unit or a whole stack along the cheapest path to the target hex. */
export function applyStackMove(
  state: GameState,
  map: MapDefinition,
  unitIds: string[],
  to: HexId,
): GameEvent[] {
  const movers = unitIds
    .map(unitId => findUnit(state, unitId))
    .filter((unit): unit is UnitInstance => Boolean(unit) && unit!.type !== "formation" && unit!.type !== "aircraft")
    .map(unit => unit.id);
  if (!movers.length) {
    throw new EngineError("NO_MOVABLE_UNITS", "formation markers move with their anchor unit, not independently");
  }
  const target = canonicalHexId(to);
  const reachable = reachableHexes(state, map, movers);
  const entry = reachable.find(candidate => candidate.hex === target);
  if (!entry) {
    throw new EngineError("UNREACHABLE", `hex ${target} is not reachable within the remaining movement allowance`);
  }
  const units = movers.map(unitId => findUnit(state, unitId)!);
  const movingIds = new Set(units.map(unit => unit.id));
  const from = canonicalHexId(units[0].hex!);
  const costs: Record<string, number> = {};
  const events: GameEvent[] = [];
  for (const unit of units) {
    const paid = entry.perUnit[unit.id];
    const unitFrom = canonicalHexId(unit.hex!);
    unit.hex = target;
    unit.remainingMA -= paid;
    unit.moved = true;
    const movementType = movementProfile(unit);
    const enteredZOC = movementType === "truck"
      && isEnemyZOCAt(state, target, unit.side, { excludeUnitIds: movingIds, map });
    if (enteredZOC) unit.zocStopped = true;
    unit.supplySourceId = unit.supplied ? unit.supplySourceId : null;
    costs[unit.id] = paid;
    events.push({
      type: "MOVE_HEX",
      unitId: unit.id,
      from: unitFrom,
      to: target,
      cost: paid,
      enteredZOC,
    });
  }
  events.push({
    type: "MOVE_PATH",
    unitIds: movers,
    from,
    to: target,
    path: entry.path,
    costs,
    totalCosts: entry.perUnit,
  });
  return events;
}
