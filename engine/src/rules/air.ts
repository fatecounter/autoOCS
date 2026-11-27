import type {
  AirCombatRound,
  AirMissionRecord,
  AirMissionType,
  Airbase,
  AirdropPlan,
  GameAction,
  GameEvent,
  GameState,
  HexId,
  MapDefinition,
  Side,
  UnitInstance,
} from "../types.ts";
import { EngineError } from "../types.ts";
import {
  adjacentHexes,
  canonicalHexId,
  getHexDefinition,
  hexDistance,
  makeHexFromGlobal,
  parseHex,
  unitsInHex,
} from "../hex-model.ts";
import {
  BARRAGE_COLUMNS,
  barrageCell,
  barrageColumnIndex,
  describeBarrageCell,
  shiftBarrageColumn,
  type BarrageCell,
} from "./barrage-table.ts";
import { combatTerrainClass } from "./terrain.ts";
import { die, rollTwo } from "./rng.ts";
import { oppositeSide } from "./sides.ts";
import { fortLevel } from "./campaign.ts";
import {
  effectiveStackPoints,
  isGroundAttacker,
  isGroundCombatUnit,
  transportEquivalent,
} from "./unit-values.ts";
import { isEnemyZOCAt } from "./zoc.ts";
import { sideAllowed } from "./titles.ts";
import {
  flightConditionRejection,
  weatherHalvesAirRefit,
  weatherProhibitsConstruction,
} from "./weather.ts";

/** OCS 14.0-15.4 air subsystem. */

const AIR_PHASES = new Set(["movement", "combat", "reaction", "exploit"]);
const MAX_MISSION_AIRCRAFT = 4;
const PATROL_RADIUS = 10;

export interface AirMissionPreview {
  ok: boolean;
  reason?: string;
  missionType: AirMissionType;
  unitIds: string[];
  targetHex: HexId;
  distance: number;
  range: number;
  strength: number;
  capacity: number;
  cargoNeededT: number;
  flakModifier: number;
  inEnemyPatrolZone: boolean;
  interceptable: boolean;
  interceptorCandidates: string[];
  interceptorUnitId: string | null;
  enemyAircraftUnitIds: string[];
  targetUnitIds: string[];
  /** TTW air-command limit applied to this mission, if any. */
  airCommandName?: string;
  airCommandHqHex?: string | null;
  airCommandRange?: number | null;
  /** OCS 21.4: at least one aircraft is beyond half its printed range. */
  longRange?: boolean;
}

function maybeUnit(state: GameState, unitId: string): UnitInstance | undefined {
  return state.units.find(unit => unit.id === unitId);
}

function isAircraft(unit: UnitInstance): boolean {
  return unit.type === "aircraft";
}

function isFighter(unit: UnitInstance): boolean {
  return isAircraft(unit) && (unit.aircraftClass === "fighter");
}

function hasAirCombat(unit: UnitInstance): boolean {
  return isAircraft(unit) && effectiveAirCombat(unit) > 0 && !unit.airCombatParenthesized;
}

function effectiveAirCombat(unit: UnitInstance): number {
  if (!isAircraft(unit)) return 0;
  if (unit.stepLosses > 0 && unit.airCombatBack !== undefined) return unit.airCombatBack;
  return Math.max(0, unit.airCombat ?? 0);
}

function effectiveAirBarrage(unit: UnitInstance): number {
  if (!isAircraft(unit)) return 0;
  if (unit.stepLosses > 0 && unit.airBarrageBack !== undefined) return unit.airBarrageBack;
  return Math.max(0, unit.airBarrage ?? 0);
}

/**
 * TTW 2.2f: escorting aircraft may fly with a tank-buster mission but may not
 * add their barrage strength to the attack. The tank-buster's own red barrage
 * value is the entire printed strength of the mission.
 */
function missionBarrageStrength(aircraft: UnitInstance[]): number {
  const tankBusters = aircraft.filter(unit => unit.tankBuster);
  const contributors = tankBusters.length ? tankBusters : aircraft;
  return contributors.reduce((sum, unit) => sum + effectiveAirBarrage(unit), 0);
}

export function airbaseAt(state: GameState, hex: HexId): Airbase | undefined {
  const canonical = canonicalHexId(hex);
  return (state.airbases ?? []).find(base => base.hex === canonical);
}

function friendlyAirbaseAt(state: GameState, hex: HexId, side: Side): Airbase | undefined {
  const base = airbaseAt(state, hex);
  return base && base.side === side ? base : undefined;
}

function baseLevel(base: Airbase | undefined): number {
  if (!base) return 0;
  return base.airstrip ? 0 : Math.max(0, Math.min(3, base.level));
}

function activeAircraftAt(state: GameState, hex: HexId, side: Side): UnitInstance[] {
  const canonical = canonicalHexId(hex);
  return state.units.filter(unit =>
    isAircraft(unit) && unit.side === side && unit.hex === canonical && unit.active,
  );
}

function enemyAircraftAt(state: GameState, hex: HexId, side: Side): UnitInstance[] {
  return activeAircraftAt(state, hex, oppositeSide(state, side));
}

function groundCombatUnitsInHex(state: GameState, hex: HexId, side?: Side): UnitInstance[] {
  return unitsInHex(state, hex).filter(unit =>
    isGroundCombatUnit(unit) && (!side || unit.side === side),
  );
}

function hasGroundSpotter(
  state: GameState,
  map: MapDefinition,
  side: Side,
  target: HexId,
): boolean {
  const neighbors = new Set(adjacentHexes(map, target));
  return state.units.some(unit =>
    unit.side === side
    && isGroundCombatUnit(unit)
    && Boolean(unit.hex)
    && neighbors.has(unit.hex!),
  );
}

export function patrolZonesForSide(state: GameState, map: MapDefinition, side: Side): HexId[] {
  const zones = new Set<HexId>();
  for (const unit of state.units) {
    if (!isFighter(unit) || unit.side !== side || !unit.active || !unit.baseHex) continue;
    if (!friendlyAirbaseAt(state, unit.baseHex, side)) continue;
    for (let col = -PATROL_RADIUS; col <= PATROL_RADIUS; col += 1) {
      for (let row = -PATROL_RADIUS; row <= PATROL_RADIUS; row += 1) {
        // Use a real map hex as the seed and rely on the hex-distance filter.
        const candidate = shiftHex(map, unit.baseHex, col, row);
        if (!candidate || !map.hexes[candidate]) continue;
        if (hexDistance(map, unit.baseHex, candidate) <= PATROL_RADIUS) zones.add(candidate);
      }
    }
  }
  return [...zones].sort((left, right) => left.localeCompare(right, undefined, { numeric: true }));
}

function shiftHex(
  map: MapDefinition,
  hex: HexId,
  dc: number,
  dr: number,
): HexId | null {
  const parsed = parseHex(map, hex);
  return makeHexFromGlobal(map, parsed.globalColumn + dc, parsed.globalRow + dr);
}

function airArmyOf(unit: UnitInstance): string {
  return (unit.airArmy ?? "").trim();
}

/**
 * TTW 2.2c/3.2c: the target of a fire, sweep, or train-busting mission must
 * lie within the owning air HQ's command distance. Air-army aircraft must use
 * their own air army HQ; independent aircraft may use any friendly air HQ.
 */
function airCommandRestriction(
  state: GameState,
  map: MapDefinition,
  missionType: AirMissionType,
  target: HexId,
  aircraft: UnitInstance[],
  enemyGroundCount: number,
): {
  reason?: string;
  hq?: UnitInstance;
  distance?: number;
  range?: number;
} | null {
  if (!["strike", "hipShoot", "sweep", "trainbusting"].includes(missionType)) return null;
  if (!state.titleRules?.air.commandRequired) return null;
  const armies = [...new Set(aircraft.map(airArmyOf).filter(Boolean))];
  if (state.titleRules.air.airArmyCooperation && armies.length > 1) {
    return { reason: "不同航空队的空军部队不能协同执行同一任务（TTW 3.2d）。" };
  }
  const army = armies[0] ?? "";
  const hqs = state.units.filter(unit =>
    unit.side === state.currentSide
    && Boolean(unit.airHQCommand)
    && Boolean(unit.hex),
  );
  if (!hqs.length) {
    return army
      ? { reason: `地图上没有 ${army} 的空军 HQ，无法为该航空队提供任务指挥（TTW 3.2c）。` }
      : null;
  }
  const candidates = army ? hqs.filter(hq => hq.airHQCommand === army) : hqs;
  if (!candidates.length) {
    return { reason: `地图上没有 ${army} 的空军 HQ，无法为该航空队提供任务指挥（TTW 3.2c）。` };
  }
  const ranked = candidates
    .map(hq => ({
      hq,
      distance: hexDistance(map, hq.hex!, target),
      range: Math.max(0, hq.airHQRange
        ?? state.titleRules?.air.airHqRange[state.currentSide]
        ?? 0),
    }))
    .sort((left, right) => left.distance - right.distance);
  const nearest = ranked[0];
  if (nearest.distance > nearest.range) {
    return {
      reason: `目标距离 ${nearest.hq.airHQCommand} ${nearest.distance} 格，超过 ${nearest.range} 格任务半径（TTW 2.2c/3.2c）。`,
      hq: nearest.hq,
      distance: nearest.distance,
      range: nearest.range,
    };
  }
  if (nearest.hq.frontReorganizing) {
    if (missionType === "sweep") {
      return { reason: `${nearest.hq.airHQCommand} 处于重整状态，不能执行战机扫荡（TTW 3.2d）。` };
    }
    if (missionType === "trainbusting") {
      return { reason: `${nearest.hq.airHQCommand} 处于重整状态，不能执行运输破坏（TTW 3.2d）。` };
    }
    if (missionType === "hipShoot") {
      return { reason: `${nearest.hq.airHQCommand} 处于重整状态，不能执行低空扫射（TTW 3.2d）。` };
    }
    if (missionType === "strike" && enemyGroundCount > 0) {
      return {
        reason: `${nearest.hq.airHQCommand} 处于重整状态，不能对地面单位执行射击任务；对设施射击不受影响（TTW 3.2d）。`,
      };
    }
  }
  return { hq: nearest.hq, distance: nearest.distance, range: nearest.range };
}

export function isInPatrolZone(
  state: GameState,
  map: MapDefinition,
  hex: HexId,
  side: Side,
): boolean {
  const canonical = canonicalHexId(hex);
  if (!map.hexes[canonical]) return false;
  for (const unit of state.units) {
    if (!isFighter(unit) || unit.side !== side || !unit.active || !unit.baseHex) continue;
    if (!friendlyAirbaseAt(state, unit.baseHex, side)) continue;
    if (hexDistance(map, unit.baseHex, canonical) <= PATROL_RADIUS) return true;
  }
  return false;
}

function flakValue(unit: UnitInstance): number {
  if (unit.flak !== undefined) return Math.max(0, unit.flak);
  if (unit.symbol !== "aa") return 0;
  const printed = Math.abs(unit.attack);
  return Number.isFinite(printed) ? printed : 0;
}

function maxMissionDistance(unit: UnitInstance, missionType: AirMissionType): number {
  const range = Math.max(0, unit.airRange ?? 0);
  return missionType === "transport" || missionType === "transfer" ? range * 2 : range;
}

function capacityAtDistance(unit: UnitInstance, missionType: AirMissionType, distance: number): number {
  const base = Math.max(0, unit.airTransportCapacity ?? 0);
  if (missionType !== "transport" && missionType !== "drop") return 0;
  const range = Math.max(0, unit.airRange ?? 0);
  return distance * 2 <= range ? base * 2 : base;
}

function totalCapacity(
  map: MapDefinition,
  units: UnitInstance[],
  missionType: AirMissionType,
  target: HexId,
): number {
  return units.reduce((sum, unit) => {
    const distance = unit.baseHex ? hexDistance(map, unit.baseHex, target) : 0;
    return sum + capacityAtDistance(unit, missionType, distance);
  }, 0);
}

function cargoLoadT(
  state: GameState,
  action: Extract<GameAction, { type: "AIR_MISSION" }>,
): number {
  const sp = Math.max(0, action.cargoSpT ?? 0);
  const unitIds = [...new Set(action.cargoUnitIds ?? [])];
  return sp + unitIds.reduce((sum, unitId) => {
    const unit = maybeUnit(state, unitId);
    return sum + (unit ? Math.max(0.25, transportEquivalent(unit)) : 0);
  }, 0);
}

function baseUnloadCapacity(base: Airbase): number {
  return base.airstrip ? 2 : Math.max(0, base.level) * 2;
}

function transportsStayAtTarget(
  map: MapDefinition,
  aircraft: UnitInstance[],
  target: HexId,
): boolean {
  return aircraft.length > 0 && aircraft.every(unit =>
    !unit.baseHex || hexDistance(map, unit.baseHex, target) > Math.max(0, unit.airRange ?? 0),
  );
}

function unloadedTAlready(
  state: GameState,
  hex: HexId,
  side: Side,
): number {
  return (state.airUnloadByBase ?? [])
    .filter(record => record.hex === hex
      && record.side === side
      && record.turn === state.turn
      && record.phase === state.phase)
    .reduce((sum, record) => sum + record.t, 0);
}

function missionPhaseAllowed(phase: string, missionType: AirMissionType): boolean {
  if (missionType === "hipShoot" || missionType === "sweep") return phase === "movement";
  if (missionType === "transfer" || missionType === "transport" || missionType === "drop") {
    return phase === "movement" || phase === "reaction" || phase === "exploit";
  }
  // OCS 10.2a: air barrage belongs to a phase's barrage segment. The actual
  // Movement Phase is reserved for hip shoots and non-barrage air missions.
  return phase === "combat" || phase === "reaction" || phase === "exploit";
}

function missionPhaseReason(missionType: AirMissionType, phase: string): string {
  if (missionType === "hipShoot" || missionType === "sweep") {
    return `${missionName(missionType)}只能在移动阶段执行（OCS 14.6/14.7d）。`;
  }
  if (missionType === "strike" || missionType === "trainbusting") {
    return `${missionName(missionType)}属于射击环节，必须在战斗/反应/进击阶段执行；移动阶段只能进行低空扫射等移动任务（OCS 10.2a）。`;
  }
  return `当前阶段不能执行${missionName(missionType)}（${phase}）。`;
}

function cargoNeededT(
  state: GameState,
  action: Extract<GameAction, { type: "AIR_MISSION" }>,
): number {
  for (const unitId of new Set(action.cargoUnitIds ?? [])) {
    if (!maybeUnit(state, unitId)) {
      throw new EngineError("UNIT_NOT_FOUND", `unknown cargo unit: ${unitId}`);
    }
  }
  return cargoLoadT(state, action);
}

export function activeAirdropPlan(state: GameState, unitId: string): AirdropPlan | undefined {
  return (state.airdropPlans ?? []).find(plan =>
    plan.unitId === unitId
    && plan.status === "planned",
  );
}

function plannedDropFor(
  state: GameState,
  unitId: string,
  turn: number,
  target: HexId,
): AirdropPlan | undefined {
  return (state.airdropPlans ?? []).find(plan =>
    plan.unitId === unitId
    && plan.status === "planned"
    && plan.dropTurn === turn
    && plan.targetHex === target,
  );
}

/** OCS 14.9d: an air-transported ground unit may use at most half its MA that phase. */
function airliftMoveCap(state: GameState, unit: UnitInstance): number {
  const base = Math.max(0, unit.moveModeMA ?? unit.movementAllowance);
  if (state.phase === "movement") return Math.floor(base / 2);
  if (state.phase === "reaction") return Math.floor(base / 4);
  if (state.phase === "exploit") return unit.releasedReserve ? Math.floor(base / 2) : 0;
  return 0;
}

/**
 * OCS 14.4g: after flak damages a transport, excess cargo is destroyed.
 * The owning player chooses; this implementation drops the largest ground
 * cargo first and then T of supply.
 */
function adjustCargoAfterLoss(
  state: GameState,
  map: MapDefinition,
  action: Extract<GameAction, { type: "AIR_MISSION" }>,
  remaining: UnitInstance[],
  target: HexId,
  mission: AirMissionRecord,
  events: GameEvent[],
): Extract<GameAction, { type: "AIR_MISSION" }> {
  let sp = Math.max(0, action.cargoSpT ?? 0);
  let unitIds = [...new Set(action.cargoUnitIds ?? [])];
  let available = totalCapacity(map, remaining, action.missionType, target);
  let need = sp + unitIds.reduce((sum, unitId) => {
    const unit = maybeUnit(state, unitId);
    return sum + (unit ? Math.max(0.25, transportEquivalent(unit)) : 0);
  }, 0);
  while (need > available + 1e-9) {
    const ranked = unitIds
      .map(unitId => maybeUnit(state, unitId))
      .filter((unit): unit is UnitInstance => Boolean(unit))
      .sort((left, right) => transportEquivalent(right) - transportEquivalent(left));
    if (ranked.length) {
      const victim = ranked[0];
      unitIds = unitIds.filter(unitId => unitId !== victim.id);
      need -= Math.max(0.25, transportEquivalent(victim));
      events.push({ type: "UNIT_REMOVED", unitId: victim.id, hex: victim.hex ?? "", reason: "flak-cargo" });
      state.units = state.units.filter(unit => unit.id !== victim.id);
      mission.notes.push(`${victim.id} destroyed as excess cargo`);
      continue;
    }
    if (sp > 0) {
      const drop = Math.min(sp, Math.ceil((need - available) * 4) / 4);
      sp -= drop;
      need -= drop;
      mission.notes.push(`${drop}T cargo destroyed by flak`);
      continue;
    }
    break;
  }
  return { ...action, cargoSpT: sp, cargoUnitIds: unitIds };
}

function missionName(missionType: AirMissionType): string {
  switch (missionType) {
    case "strike": return "空中射击";
    case "hipShoot": return "低空扫射";
    case "sweep": return "战机扫荡";
    case "intercept": return "拦截";
    case "trainbusting": return "运输破坏";
    case "transport": return "空运";
    case "drop": return "空投";
    case "transfer": return "基地转移";
  }
}

function validateCargo(
  state: GameState,
  map: MapDefinition,
  aircraft: UnitInstance[],
  action: Extract<GameAction, { type: "AIR_MISSION" }>,
): void {
  const sp = Math.max(0, action.cargoSpT ?? 0);
  const unitIds = [...new Set(action.cargoUnitIds ?? [])];
  if (sp <= 0 && unitIds.length === 0) {
    throw new EngineError("NO_CARGO", `${missionName(action.missionType)} requires cargo`);
  }
  const need = cargoNeededT(state, action);
  const available = totalCapacity(map, aircraft, action.missionType, canonicalHexId(action.targetHex));
  if (need > available + 1e-9) {
    throw new EngineError(
      "CARGO_CAPACITY",
      `cargo needs ${need}T but the mission only carries ${available}T`,
    );
  }
  const baseHexes = new Set(aircraft.map(unit => unit.baseHex).filter(Boolean) as HexId[]);
  for (const unitId of unitIds) {
    const unit = maybeUnit(state, unitId)!;
    if (unit.side !== state.currentSide || !unit.hex || !baseHexes.has(unit.hex)) {
      throw new EngineError("CARGO_NOT_AT_BASE", `${unitId} is not at a take-off airbase`);
    }
    if (unit.type === "formation" || unit.type === "aircraft" || unit.mode !== "movement") {
      throw new EngineError("CARGO_INELIGIBLE", `${unitId} cannot be air transported (OCS 14.9c)`);
    }
    const legMa = unit.moveModeMA ?? unit.movementAllowance;
    const legType = unit.moveModeMovementType ?? unit.movementType ?? "leg";
    if (legType !== "leg" || legMa > 10) {
      throw new EngineError("CARGO_INELIGIBLE", `${unitId} is not a leg-MA<=10 unit in move mode`);
    }
    const moveCap = airliftMoveCap(state, unit);
    const usedMp = Math.max(0, legMa - unit.remainingMA);
    if (usedMp > moveCap + 1e-9) {
      throw new EngineError(
        "CARGO_ALREADY_MOVED",
        `${unitId} has already used ${usedMp} MP; only ${moveCap} MP are allowed when airlifted (OCS 14.9d)`,
      );
    }
  }
  if (action.missionType === "drop" && unitIds.length) {
    if (state.phase !== "movement") {
      throw new EngineError("DROP_PHASE", "combat-unit air drops are only allowed in the Movement Phase (OCS 14.10b)");
    }
    if (!sideAllowed(state.titleRules?.air.airdropSides ?? null, state.currentSide)) {
      const rawLabel = state.sideLabels?.[state.currentSide] ?? state.currentSide;
      const sideLabel = rawLabel.charAt(0).toUpperCase() + rawLabel.slice(1);
      throw new EngineError(
        "AIRDROP_SIDE_RESTRICTED",
        `${sideLabel} cannot air-drop combat units in this title（${sideLabel}不可空投）`,
      );
    }
    for (const unitId of unitIds) {
      const unit = maybeUnit(state, unitId)!;
      if (!unit.airdropCapable) {
        throw new EngineError("NOT_AIRDROP_CAPABLE", `${unitId} has no parachute capability (OCS 14.10a)`);
      }
      const plansForUnit = (state.airdropPlans ?? []).filter(plan =>
        plan.unitId === unitId && plan.status === "planned");
      if (plansForUnit.length) {
        const plan = plannedDropFor(state, unitId, state.turn, canonicalHexId(action.targetHex));
        if (!plan) {
          throw new EngineError(
            "AIRDROP_NOT_PLANNED",
            `${unitId} has no drop plan for this hex and turn (OCS 14.10b)`,
          );
        }
      } else if (!unit.airdropPlanned) {
        throw new EngineError("AIRDROP_NOT_PLANNED", `${unitId} has no pre-planned drop (OCS 14.10b)`);
      }
    }
  }
  if (sp > 0) {
    const available = state.supplyDumps
      .filter(dump => dump.side === state.currentSide && baseHexes.has(dump.hex))
      .reduce((sum, dump) => sum + dump.t, 0);
    if (available + 1e-9 < sp) {
      throw new EngineError("NO_CARGO_SP", `take-off base has ${available}T but ${sp}T are loaded`);
    }
  }
}

export function airMissionPreview(
  state: GameState,
  map: MapDefinition,
  action: Extract<GameAction, { type: "AIR_MISSION" }>,
): AirMissionPreview {
  const target = canonicalHexId(action.targetHex);
  const ids = [...new Set(action.unitIds)];
  const units = ids.map(unitId => {
    const unit = maybeUnit(state, unitId);
    if (!unit) throw new EngineError("UNIT_NOT_FOUND", `unknown aircraft: ${unitId}`);
    return unit;
  });
  const enemySide: Side = oppositeSide(state, state.currentSide);
  const base: AirMissionPreview = {
    ok: false,
    missionType: action.missionType,
    unitIds: ids,
    targetHex: target,
    distance: 0,
    range: 0,
    strength: 0,
    capacity: totalCapacity(map, units, action.missionType, target),
    cargoNeededT: 0,
    flakModifier: 0,
    inEnemyPatrolZone: isInPatrolZone(state, map, target, enemySide),
    interceptable: false,
    interceptorCandidates: [],
    interceptorUnitId: null,
    enemyAircraftUnitIds: enemyAircraftAt(state, target, state.currentSide).map(unit => unit.id),
    targetUnitIds: groundCombatUnitsInHex(state, target, enemySide).map(unit => unit.id),
  };
  const reject = (reason: string): AirMissionPreview => ({ ...base, reason });
  if (!AIR_PHASES.has(state.phase)) return reject(`当前阶段不能执行空中任务（${state.phase}）。`);
  if (ids.length === 0) return reject("至少选择一架飞机。");
  if (ids.length > MAX_MISSION_AIRCRAFT) return reject("一次任务最多 4 架飞机（OCS 14.2a）。");
  if (units.some(unit => unit.side !== state.currentSide)) return reject("只能由当前行动方派出飞机。");
  if (units.some(unit => !isAircraft(unit))) return reject("所选单位中包含非飞机。");
  const flightRejection = flightConditionRejection(state, action.missionType);
  if (flightRejection) return reject(flightRejection);
  if (units.some(unit => !unit.active)) return reject("不活跃的飞机不能执行任务（OCS 14.1a）。");
  if (units.some(unit => unit.moved || unit.missionType)) return reject("同一阶段中一架飞机只能执行一次任务。");
  if (units.some(unit => !unit.baseHex || !friendlyAirbaseAt(state, unit.baseHex, state.currentSide))) {
    return reject("飞机必须停放在己方空军基地。");
  }
  if (units.some(unit => unit.tankBuster)
    && action.missionType !== "strike"
    && action.missionType !== "hipShoot") {
    return reject("坦克克星只能执行空中射击或低空扫射（TTW 2.2f）。");
  }
  const distances = units.map(unit => hexDistance(map, unit.baseHex!, target));
  const rangeLimit = Math.min(...units.map(unit => maxMissionDistance(unit, action.missionType)));
  const distance = Math.max(...distances);
  base.distance = distance;
  base.range = rangeLimit;
  base.longRange = Boolean(state.titleRules?.optionalRules.longRangeMissions)
    && units.some(unit =>
      hexDistance(map, unit.baseHex!, target) > Math.max(0, unit.airRange ?? 0) / 2);
  if (!missionPhaseAllowed(state.phase, action.missionType)) {
    return reject(missionPhaseReason(action.missionType, state.phase));
  }
  if (distance > rangeLimit) return reject(`目标距离 ${distance} 格，超过航程 ${rangeLimit}。`);
  if (!map.hexes[target]) return reject(`目标格 ${target} 不在地图上。`);

  const enemyGround = groundCombatUnitsInHex(state, target, enemySide);
  const enemyBase = airbaseAt(state, target);
  const enemyBaseHere = enemyBase && enemyBase.side === enemySide;
  const airCommand = airCommandRestriction(
    state,
    map,
    action.missionType,
    target,
    units,
    enemyGround.length,
  );
  base.airCommandName = airCommand?.hq?.airHQCommand;
  base.airCommandHqHex = airCommand?.hq?.hex ?? null;
  base.airCommandRange = airCommand?.range ?? null;
  if (airCommand?.reason) return reject(airCommand.reason);
  const strength = missionBarrageStrength(units);
  base.strength = strength;
  try {
    base.cargoNeededT = cargoNeededT(state, action);
  } catch (error) {
    return reject(error instanceof Error ? error.message : "货物不合法");
  }
  base.interceptable = aircraftFlakApplies(state, map, target, action.missionType);
  base.interceptorCandidates = interceptorCandidatesFor(state, map, action, target).map(unit => unit.id);

  switch (action.missionType) {
    case "strike": {
      if (strength <= 0) return reject("所选飞机没有射击值。");
      if (!enemyGround.length && !enemyBaseHere) return reject("目标格没有敌方单位或设施。");
      if ((state.airMissions ?? []).some(mission =>
        mission.turn === state.turn
        && mission.phase === state.phase
        && mission.targetHex === target
        && mission.type !== "hipShoot")) {
        return reject("同一阶段内该格只能进行一次空中射击（低空扫射除外，OCS 14.7）。");
      }
      if (units.some(unit => unit.tankBuster)) {
        if (!hasGroundSpotter(state, map, state.currentSide, target)) {
          return reject("坦克克星射击需要观察员（TTW 2.2f）。");
        }
        const hasArmor = enemyGround.some(unit => unit.type === "armor" || unit.type === "mech");
        if (!hasArmor) return reject("坦克克星只能射击含装甲/机械单位的格子（TTW 2.2f）。");
      }
      break;
    }
    case "hipShoot": {
      if (units.length !== 1) return reject("低空扫射每次只能由一架飞机发起（OCS 14.7d）。");
      if (!sideAllowed(state.titleRules?.air.lowAltitudeSides ?? null, state.currentSide)) {
        return reject("该方不能低空扫射（作品规则）。");
      }
      if (!units[0].lowAltitudeCapable) return reject("该机型不能低空扫射（TTW 2.2a）。");
      if (!enemyGround.length) return reject("目标格没有敌方地面单位。");
      if (!hasGroundSpotter(state, map, state.currentSide, target)) return reject("低空扫射需要观察员（OCS 14.7d）。");
      break;
    }
    case "sweep": {
      if (units.some(unit => !isFighter(unit) || !hasAirCombat(unit))) {
        return reject("战机扫荡只能由不带括号空战值的战斗机执行（OCS 14.6）。");
      }
      if (!enemyBaseHere || !activeAircraftAt(state, target, enemySide).length) {
        return reject("战机扫荡的目标必须是含活跃敌机的空军基地。");
      }
      break;
    }
    case "trainbusting": {
      if (strength <= 0) return reject("所选飞机没有射击值。");
      if ((state.trainbusting ?? []).some(marker => marker.hex === target)) {
        return reject("该格已有运输破坏标志。");
      }
      if ((state.airMissions ?? []).some(mission =>
        mission.turn === state.turn
        && mission.phase === state.phase
        && mission.targetHex === target
        && mission.type === "trainbusting")) {
        return reject("同一阶段内该格只能进行一次运输破坏尝试（OCS 14.8）。");
      }
      break;
    }
    case "transport": {
      const targetBase = friendlyAirbaseAt(state, target, state.currentSide);
      if (!targetBase) return reject("空运目标必须是己方空军基地。");
      if (enemyGround.length) return reject("敌方地面单位占据目标基地。");
      try {
        validateCargo(state, map, units, action);
      } catch (error) {
        return reject(error instanceof Error ? error.message : "货物不合法");
      }
      if (!transportsStayAtTarget(map, units, target)) {
        const loadT = cargoLoadT(state, action);
        const capacityT = baseUnloadCapacity(targetBase);
        const usedT = unloadedTAlready(state, target, state.currentSide);
        if (usedT + loadT > capacityT + 1e-9) {
          return reject(
            `${target} 本阶段已卸载 ${usedT}T，剩余卸载上限 ${Math.max(0, capacityT - usedT)}T（OCS 14.9f）。`,
          );
        }
      }
      break;
    }
    case "drop": {
      if (enemyGround.length) return reject("不能向敌方战斗单位占据的格子空投（OCS 14.10d）。");
      try {
        validateCargo(state, map, units, action);
      } catch (error) {
        return reject(error instanceof Error ? error.message : "货物不合法");
      }
      break;
    }
    case "transfer": {
      if (!friendlyAirbaseAt(state, target, state.currentSide)) return reject("基地转移目标必须是己方空军基地。");
      if (action.cargoSpT || action.cargoUnitIds?.length) return reject("基地转移不能携带货物。");
      break;
    }
    case "intercept": {
      return reject("拦截由引擎在敌方任务进入巡查区时自动结算。");
    }
  }

  if (base.interceptable && base.interceptorCandidates.length) {
    if (action.interceptorUnitId === null) {
      base.interceptorUnitId = null;
    } else if (typeof action.interceptorUnitId === "string" && action.interceptorUnitId !== "auto") {
      if (!base.interceptorCandidates.includes(action.interceptorUnitId)) {
        return reject("所选拦截机不在本任务的巡逻区内或不可用。");
      }
      base.interceptorUnitId = action.interceptorUnitId;
    } else {
      base.interceptorUnitId = bestInterceptorId(state, base.interceptorCandidates);
    }
  }

  if (action.returnBaseHex) {
    const returnBase = friendlyAirbaseAt(state, action.returnBaseHex, state.currentSide);
    if (!returnBase) return reject("返回基地必须是己方空军基地。");
    if (units.some(unit => {
      const range = Math.max(0, unit.airRange ?? 0);
      const limit = action.missionType === "transport" && returnBase.hex !== unit.baseHex
        ? Math.floor(range / 2)
        : range;
      return hexDistance(map, target, returnBase.hex) > limit;
    })) {
      return reject("至少一架飞机无法从目标格返回该基地。");
    }
  }

  base.flakModifier = flakModifier(state, map, target, units, action.missionType);
  return { ...base, ok: true };
}

function flakModifier(
  state: GameState,
  map: MapDefinition,
  target: HexId,
  aircraft: UnitInstance[],
  missionType: AirMissionType,
): number {
  let modifier = 0;
  if (aircraft.length >= 3) modifier += 1;
  const targetUnits = groundCombatUnitsInHex(state, target);
  // OCS 14.4e: one or more HQs in the target hex add a single +1, and
  // TTW 1.6a allows only one flak/AA unit per hex to contribute its DRM.
  if (targetUnits.some(unit => unit.type === "headquarters")) modifier += 1;
  modifier += targetUnits.reduce((best, unit) => Math.max(best, flakValue(unit)), 0);
  const base = airbaseAt(state, target);
  const enemySide: Side = oppositeSide(state, aircraft[0]?.side ?? state.currentSide);
  if (base && base.side === enemySide) modifier += baseLevel(base);
  const inPz = isInPatrolZone(state, map, target, enemySide);
  const hasFighter = aircraft.some(unit => isFighter(unit));
  if (inPz) modifier += hasFighter ? 1 : 2;
  if (missionType === "trainbusting") modifier += 1;
  return modifier;
}

function aircraftFlakApplies(
  state: GameState,
  map: MapDefinition,
  target: HexId,
  missionType: AirMissionType,
): boolean {
  if (missionType === "sweep" || missionType === "intercept") return false;
  if (missionType === "strike" || missionType === "hipShoot" || missionType === "trainbusting") return true;
  const enemySide: Side = oppositeSide(state, state.currentSide);
  return isInPatrolZone(state, map, target, enemySide);
}

/**
 * OCS 14.5: the defender may send one active fighter from an airbase whose
 * patrol zone covers the mission target. A fighter must have an unparenthesized
 * air-combat value, be within its own range, and not have flown this phase.
 */
function interceptorCandidatesFor(
  state: GameState,
  map: MapDefinition,
  action: Extract<GameAction, { type: "AIR_MISSION" }>,
  target: HexId,
): UnitInstance[] {
  if (!aircraftFlakApplies(state, map, target, action.missionType)) return [];
  const defenderSide: Side = oppositeSide(state, state.currentSide);
  return state.units.filter(unit => {
    if (!isFighter(unit) || unit.side !== defenderSide || !unit.active) return false;
    if (!hasAirCombat(unit) || unit.moved || unit.missionType) return false;
    if (!unit.baseHex || !friendlyAirbaseAt(state, unit.baseHex, defenderSide)) return false;
    if (hexDistance(map, unit.baseHex, target) > PATROL_RADIUS) return false;
    return hexDistance(map, unit.baseHex, target) <= Math.max(0, unit.airRange ?? 0);
  });
}

function bestInterceptorId(state: GameState, candidates: string[]): string | null {
  const units = candidates
    .map(unitId => maybeUnit(state, unitId))
    .filter((unit): unit is UnitInstance => Boolean(unit))
    .sort((left, right) =>
      effectiveAirCombat(right) - effectiveAirCombat(left)
      || left.id.localeCompare(right.id, undefined, { numeric: true }));
  return units[0]?.id ?? null;
}

function damageAircraft(
  state: GameState,
  unit: UnitInstance,
  reason: string,
  events: GameEvent[],
): boolean {
  unit.stepLosses += 1;
  events.push({
    type: "AIRCRAFT_STEP_LOSS",
    unitId: unit.id,
    stepLosses: unit.stepLosses,
    steps: unit.steps,
    reason,
  });
  if (unit.stepLosses >= unit.steps) {
    events.push({ type: "UNIT_REMOVED", unitId: unit.id, hex: unit.hex ?? "", reason });
    state.units = state.units.filter(candidate => candidate.id !== unit.id);
    return true;
  }
  return false;
}

function sendAircraftHome(state: GameState, unit: UnitInstance, baseHex?: HexId | null): void {
  const base = baseHex ?? unit.baseHex ?? null;
  unit.hex = base;
  unit.baseHex = base;
  unit.active = false;
  unit.missionType = null;
  unit.moved = true;
}

export function pickMissionLossTarget(
  state: GameState,
  aircraft: UnitInstance[],
  dice: number | undefined,
  preference: string[] = [],
): UnitInstance | undefined {
  if (!aircraft.length) return undefined;
  const tankBuster = aircraft.find(unit => unit.tankBuster);
  if (tankBuster) return tankBuster;
  if (aircraft.length === 1) return aircraft[0];
  const roll = dice ?? die(state);
  if (aircraft.length === 2) return roll <= 3 ? aircraft[0] : aircraft[1];
  if (aircraft.length === 3) {
    if (roll <= 2) return aircraft[0];
    if (roll <= 4) return aircraft[1];
    return aircraft[2];
  }
  if (roll <= 4) return aircraft[roll - 1];
  const preferenceRank = (unit: UnitInstance): number => {
    const index = preference.indexOf(unit.id);
    return index < 0 ? preference.length : index;
  };
  const ordered = [...aircraft].sort((left, right) =>
    effectiveAirBarrage(left) - effectiveAirBarrage(right)
    || preferenceRank(left) - preferenceRank(right)
    || left.id.localeCompare(right.id));
  return roll === 5 ? ordered[0] : ordered[ordered.length - 1];
}

function resolveAirCombat(
  state: GameState,
  map: MapDefinition,
  mission: AirMissionRecord,
  missionAircraft: UnitInstance[],
  target: HexId,
  dice: NonNullable<Extract<GameAction, { type: "AIR_MISSION" }>["dice"]> | undefined,
  events: GameEvent[],
  defenderOverride?: UnitInstance[],
): { remaining: UnitInstance[]; defenders: UnitInstance[]; aborted: boolean } {
  const defenderSide: Side = oppositeSide(state, state.currentSide);
  const longRange = new Set(
    state.titleRules?.optionalRules.longRangeMissions
      ? missionAircraft
        .filter(unit => unit.baseHex
          && hexDistance(map, unit.baseHex, target) > Math.max(0, unit.airRange ?? 0) / 2)
        .map(unit => unit.id)
      : [],
  );
  const combatValue = (unit: UnitInstance): number =>
    Math.max(0, effectiveAirCombat(unit) - (longRange.has(unit.id) ? 1 : 0));
  const canFight = (unit: UnitInstance): boolean =>
    isAircraft(unit) && !unit.airCombatParenthesized && combatValue(unit) > 0;
  let defenders = defenderOverride ?? activeAircraftAt(state, target, defenderSide);
  if (!defenders.length) return { remaining: missionAircraft, defenders, aborted: false };
  let attackers = [...missionAircraft];
  let roundIndex = 0;
  const diceOffset = mission.airCombat.length;

  while (attackers.length > 0 && defenders.length > 0 && roundIndex < 20) {
    const attackerHasNonParen = attackers.some(canFight);
    const defenderHasNonParen = defenders.some(canFight);
    if (!attackerHasNonParen && !defenderHasNonParen) break;
    const attackerSideIsMission = attackerHasNonParen;
    const attackerPool = attackerSideIsMission ? attackers : defenders;
    const defenderPool = attackerSideIsMission ? defenders : attackers;
    const attacker = [...attackerPool]
      .filter(canFight)
      .sort((left, right) => combatValue(right) - combatValue(left) || left.id.localeCompare(right.id))[0];
    const defender = [...defenderPool]
      .sort((left, right) => combatValue(right) - combatValue(left) || left.id.localeCompare(right.id))[0];
    if (!attacker || !defender) break;

    const supplied = dice?.airCombat?.[diceOffset + roundIndex];
    const pair = supplied
      ? [supplied.attacker, supplied.defender]
      : rollTwo(state);
    const drm = combatValue(attacker) - combatValue(defender);
    const total = pair[0] + pair[1] + drm;
    const result = total <= 6 ? "attackerAborts" : total === 7 ? "bothAbort" : "defenderAborts";
    const lossDie = supplied?.loss ?? die(state);
    const aborts: UnitInstance[] = [];
    if (result === "attackerAborts" || result === "bothAbort") aborts.push(attacker);
    if (result === "defenderAborts" || result === "bothAbort") aborts.push(defender);
    let lossUnitId: string | null = null;
    if (lossDie >= 5 && aborts.length) {
      const victim = aborts[0];
      lossUnitId = victim.id;
      damageAircraft(state, victim, "air-combat", events);
    }
    for (const unit of aborts) {
      sendAircraftHome(state, unit);
    }
    const round: AirCombatRound = {
      attackerUnitId: attacker.id,
      defenderUnitId: defender.id,
      roll: pair[0] + pair[1],
      drm,
      result,
      lossDie,
      lossUnitId,
    };
    mission.airCombat.push(round);
    events.push({ type: "AIR_COMBAT_ROUND", missionId: mission.id, round });

    const abortIds = new Set(aborts.map(unit => unit.id));
    attackers = attackers.filter(unit => unit.id !== attacker.id || !abortIds.has(unit.id));
    defenders = defenders.filter(unit => unit.id !== defender.id || !abortIds.has(unit.id));
    // Damage may have destroyed an aircraft entirely.
    attackers = attackers.filter(unit => Boolean(maybeUnit(state, unit.id)));
    defenders = defenders.filter(unit => Boolean(maybeUnit(state, unit.id)));
    roundIndex += 1;
  }

  return { remaining: attackers, defenders, aborted: attackers.length === 0 };
}

type FacilityToken = { hits: number; star: boolean; check: number | null };

const FACILITY_TABLE: string[][] = [
  ["-", "-", "-", "-", "-", "-", "(5)", "1(5)"],
  ["-", "-", "-", "-", "-", "(5)", "1(4)", "1(4)"],
  ["-", "-", "-", "-", "(5)", "1(5)", "1(4)", "1(4)"],
  ["-", "-", "-", "*(6)", "1*(5)", "1*(4)", "1*(4)", "2*(4)"],
  ["-", "(6)", "*(6)", "1*(5)", "1*(4)", "2*(4)", "2*(4)", "2*(3)"],
  ["(6)", "*(5)", "1*(5)", "1*(4)", "1*(4)", "2*(4)", "2*(3)", "2*(3)"],
];

const FACILITY_COLUMNS: Array<(strength: number) => boolean> = [
  value => value <= 1,
  value => value === 2,
  value => value >= 3 && value <= 4,
  value => value >= 5 && value <= 10,
  value => value >= 11 && value <= 20,
  value => value >= 21 && value <= 40,
  value => value >= 41 && value <= 80,
  value => value >= 81,
];

function facilityToken(strength: number, roll: number): FacilityToken {
  const column = Math.max(0, FACILITY_COLUMNS.findIndex(test => test(strength)));
  const raw = FACILITY_TABLE[Math.max(1, Math.min(6, roll)) - 1][column];
  if (raw === "-") return { hits: 0, star: false, check: null };
  const match = /^(\d+)?\*?\((\d+)\)$/.exec(raw);
  if (!match) return { hits: 0, star: false, check: null };
  return {
    hits: match[1] ? Number(match[1]) : 0,
    star: raw.includes("*"),
    check: Number(match[2]),
  };
}

function applyStepLossesToUnits(
  state: GameState,
  unitIds: string[],
  points: number,
  events: GameEvent[],
  options: { armorMechOnly?: boolean } = {},
): number {
  let applied = 0;
  for (let index = 0; index < points; index += 1) {
    const pool = unitIds
      .map(unitId => maybeUnit(state, unitId))
      .filter((unit): unit is UnitInstance => Boolean(unit) && unit!.stepLosses < unit!.steps)
      .filter(unit => !options.armorMechOnly
        || ((unit.type === "armor" || unit.type === "mech") && unit.mode === "combat"))
      .sort((left, right) =>
        (options.armorMechOnly ? right.attack - left.attack : 0)
        || (right.steps - right.stepLosses) - (left.steps - left.stepLosses)
        || right.actionRating - left.actionRating
        || left.id.localeCompare(right.id));
    const unit = pool[0];
    if (!unit) break;
    unit.stepLosses += 1;
    applied += 1;
    events.push({
      type: "UNIT_STEP_LOSS",
      unitId: unit.id,
      stepLosses: unit.stepLosses,
      steps: unit.steps,
      source: "air",
    });
    if (unit.stepLosses >= unit.steps) {
      events.push({ type: "UNIT_REMOVED", unitId: unit.id, hex: unit.hex!, reason: "air" });
      state.units = state.units.filter(candidate => candidate.id !== unit.id);
    }
  }
  return applied;
}

function disruptUnits(state: GameState, unitIds: string[], events: GameEvent[]): string[] {
  const ids: string[] = [];
  for (const unitId of unitIds) {
    const unit = maybeUnit(state, unitId);
    if (!unit || unit.disrupted) continue;
    unit.disrupted = true;
    ids.push(unit.id);
    events.push({ type: "UNIT_DISRUPTED", unitId: unit.id, hex: unit.hex!, reason: "air" });
  }
  return ids;
}

function resolveAirBarrage(
  state: GameState,
  map: MapDefinition,
  mission: AirMissionRecord,
  aircraft: UnitInstance[],
  target: HexId,
  dicePair: [number, number] | undefined,
  events: GameEvent[],
): { result: string; strength: number; column: string } {
  const enemySide: Side = oppositeSide(state, state.currentSide);
  const targetUnits = groundCombatUnitsInHex(state, target, enemySide);
  const strength = missionBarrageStrength(aircraft);
  if (strength <= 0 || !targetUnits.length) return { result: "no target", strength, column: "-" };

  const targetIds = targetUnits.map(unit => unit.id);
  const densityUnits = targetUnits.filter(unit => unit.type !== "headquarters");
  const re = densityUnits.reduce((sum, unit) => sum + Math.min(3, effectiveStackPoints(unit)), 0);
  const terrainClass = combatTerrainClass(map, target);
  const terrainShift = terrainClass === "open"
    ? 0
    : terrainClass === "extremelyClose"
      ? -2
      : -1;
  const densityShift = re <= 1 ? -1
    : re <= 3 ? 0
      : re <= 4 ? 1
        : re <= 5 ? 2
          : re <= 6 ? 3
            : 4;
  const strategic = aircraft.some(unit => unit.strategicBomber);
  const spotter = !strategic && hasGroundSpotter(state, map, state.currentSide, target);
  const hqShift = targetUnits.some(unit => unit.type === "headquarters") ? 1 : 0;
  const hedgehogShift = fortLevel(state, map, target) ? -1 : 0;
  const longRangeShift = state.titleRules?.optionalRules.longRangeMissions
    && aircraft.some(unit => unit.baseHex
      && hexDistance(map, unit.baseHex, target) > Math.max(0, unit.airRange ?? 0) / 2)
    ? -1
    : 0;
  const shortRange = !strategic
    && aircraft.every(unit => unit.baseHex && hexDistance(map, unit.baseHex, target) <= 10);
  const shift = (spotter ? 0 : -3) + terrainShift + hedgehogShift
    + densityShift + hqShift + (shortRange ? 1 : 0) + longRangeShift;
  const baseIndex = barrageColumnIndex(strength);
  const columnIndex = shiftBarrageColumn(baseIndex, shift);
  const roll = (dicePair?.[0] ?? die(state)) + (dicePair?.[1] ?? die(state));
  const tankBuster = aircraft.some(unit => unit.tankBuster);
  const finalRoll = tankBuster ? Math.min(12, roll + 1) : roll;
  const raw = barrageCell(finalRoll, columnIndex);
  let cell: BarrageCell = raw;
  if (tankBuster) {
    // TTW 2.2f: [1/2], 1/2, 2 and 3 all become "1" (one step plus DG).
    if (cell.kind === "half" || cell.kind === "loss") cell = { kind: "loss", steps: 1 };
  } else if (cell.kind === "half" && cell.bracketed && !spotter) cell = { kind: "dg" };
  else if (cell.kind === "half") {
    cell = die(state) >= 4 ? { kind: "loss", steps: 1 } : { kind: "dg" };
  }
  let steps = cell.kind === "loss" ? cell.steps : 0;
  let dg = cell.kind === "dg" || cell.kind === "loss";
  const lossIds = steps > 0
    ? applyStepLossesToUnits(state, targetIds, steps, events, { armorMechOnly: tankBuster })
    : 0;
  const dgIds = dg ? disruptUnits(state, targetIds.filter(id => Boolean(maybeUnit(state, id))), events) : [];
  const result = `${describeBarrageCell(cell)}${lossIds ? ` (${lossIds} step)` : ""}${dgIds.length ? " DG" : ""}`;
  mission.barrageStrength = strength;
  mission.barrageColumn = BARRAGE_COLUMNS[columnIndex].label;
  mission.barrageRoll = roll;
  mission.barrageResult = result;
  return { result, strength, column: BARRAGE_COLUMNS[columnIndex].label };
}

function resolveFacilityAttack(
  state: GameState,
  mission: AirMissionRecord,
  aircraft: UnitInstance[],
  target: HexId,
  dicePair: [number, number] | undefined,
  events: GameEvent[],
  placeTrainbusting: boolean,
): string {
  const strength = aircraft.reduce((sum, unit) => sum + effectiveAirBarrage(unit), 0);
  const roll = dicePair?.[0] ?? die(state);
  const token = facilityToken(strength, roll);
  mission.barrageStrength = strength;
  mission.barrageColumn = "facility";
  mission.barrageRoll = roll;
  const base = airbaseAt(state, target);
  let text = token.star ? "*" : "-";
  if (base && token.hits > 0) {
    base.level = Math.max(1, base.level - token.hits);
    text = `${token.hits} hit(s) → airbase level ${base.level}`;
  }
  if (base && token.check !== null) {
    for (const unit of activeAircraftAt(state, target, base.side)) {
      if (die(state) >= token.check) damageAircraft(state, unit, "airbase-strike", events);
    }
  }
  if (placeTrainbusting && token.star) {
    state.trainbusting = [...(state.trainbusting ?? []), { hex: target, owner: state.currentSide, turn: state.turn }];
    mission.trainbustingPlaced = true;
    text = "Trainbusting marker placed";
    events.push({ type: "TRAINBUSTING_PLACED", hex: target, owner: state.currentSide });
  }
  mission.barrageResult = text;
  return text;
}

function consumeDumpAtBase(
  state: GameState,
  baseHexes: Set<HexId>,
  amountT: number,
  events: GameEvent[],
): void {
  let remaining = amountT;
  const dumps = state.supplyDumps
    .filter(dump => dump.side === state.currentSide && baseHexes.has(dump.hex))
    .sort((left, right) => right.t - left.t || left.id.localeCompare(right.id));
  for (const dump of dumps) {
    if (remaining <= 0) break;
    const take = Math.min(dump.t, remaining);
    dump.t -= take;
    remaining -= take;
    if (dump.t <= 0) {
      state.supplyDumps = state.supplyDumps.filter(candidate => candidate.id !== dump.id);
      events.push({ type: "SUPPLY_DUMP_EMPTY", side: dump.side, dumpId: dump.id, hex: dump.hex });
    }
  }
  if (remaining > 0) throw new EngineError("NO_CARGO_SP", `missing ${remaining}T of cargo SP`);
}

function consumeDumpWithin(
  state: GameState,
  map: MapDefinition,
  center: HexId,
  radius: number,
  amountT: number,
  events: GameEvent[],
): void {
  let remaining = amountT;
  const dumps = state.supplyDumps
    .filter(dump => dump.side === state.currentSide && hexDistance(map, dump.hex, center) <= radius)
    .sort((left, right) =>
      hexDistance(map, left.hex, center) - hexDistance(map, right.hex, center)
      || right.t - left.t
      || left.id.localeCompare(right.id));
  for (const dump of dumps) {
    if (remaining <= 0) break;
    const take = Math.min(dump.t, remaining);
    dump.t -= take;
    remaining -= take;
    if (dump.t <= 0) {
      state.supplyDumps = state.supplyDumps.filter(candidate => candidate.id !== dump.id);
      events.push({ type: "SUPPLY_DUMP_EMPTY", side: dump.side, dumpId: dump.id, hex: dump.hex });
    }
  }
  if (remaining > 0) throw new EngineError("NO_SUPPLY", `missing ${remaining}T within ${radius} hexes`);
}

function dropModifier(state: GameState, map: MapDefinition, target: HexId): number {
  // TTW takes place before 8/44, so a Soviet drop applies both the Soviet
  // modifier and the ETO "8/44 or before" modifier from the Air Transport
  // Success Table. Terrain modifiers belong to optional rule 21.12e and are
  // intentionally not applied by default.
  let modifier = state.titleRules?.air.airdropDrmBySide[state.currentSide] ?? 0;
  if (state.titleRules?.optionalRules.airTransportTerrainDrm) {
    const terrain = combatTerrainClass(map, target);
    if (terrain === "extremelyClose") modifier -= 2;
    else if (terrain === "veryClose") modifier -= 1;
  }
  return modifier;
}

function dropSuccess(state: GameState, map: MapDefinition, target: HexId, roll: number): boolean {
  const friendly = state.units.some(unit => unit.side === state.currentSide && unit.hex === target);
  const terrain = getHexDefinition(map, target);
  const closed = terrain.terrain.some(value => value !== "open" && value !== "clear" && value !== "village");
  if (friendly) return closed ? roll >= 6 : roll >= 5;
  return closed ? roll >= 7 : roll >= 6;
}

function applyCargo(
  state: GameState,
  map: MapDefinition,
  action: Extract<GameAction, { type: "AIR_MISSION" }>,
  target: HexId,
  mission: AirMissionRecord,
  events: GameEvent[],
): void {
  const cargoUnits = [...new Set(action.cargoUnitIds ?? [])];
  const sp = Math.max(0, action.cargoSpT ?? 0);
  const baseHexes = new Set(mission.baseHexes);
  if (sp > 0) consumeDumpAtBase(state, baseHexes, sp, events);

  if (action.missionType === "transport") {
    const targetBase = friendlyAirbaseAt(state, target, state.currentSide);
    const staysAtTarget = transportsStayAtTarget(
      map,
      mission.unitIds.map(unitId => maybeUnit(state, unitId)).filter((unit): unit is UnitInstance => Boolean(unit)),
      target,
    );
    const loadT = sp + cargoUnits.reduce((sum, unitId) => {
      const unit = maybeUnit(state, unitId);
      return sum + (unit ? Math.max(0.25, transportEquivalent(unit)) : 0);
    }, 0);
    if (targetBase && !staysAtTarget) {
      const capacityT = baseUnloadCapacity(targetBase);
      const usedT = unloadedTAlready(state, target, state.currentSide);
      if (usedT + loadT > capacityT + 1e-9) {
        throw new EngineError(
          "AIR_UNLOAD_CAPACITY",
          `${target} can unload only ${capacityT}T this phase (OCS 14.9f)`,
        );
      }
      state.airUnloadByBase = [...(state.airUnloadByBase ?? []), {
        hex: target,
        side: state.currentSide,
        turn: state.turn,
        phase: state.phase,
        t: loadT,
      }];
    }
    for (const unitId of cargoUnits) {
      const unit = maybeUnit(state, unitId);
      if (!unit) continue;
      unit.hex = target;
      unit.moved = true;
      const baseMa = Math.max(0, unit.moveModeMA ?? unit.movementAllowance);
      const moveCap = airliftMoveCap(state, unit);
      const usedMp = Math.max(0, baseMa - unit.remainingMA);
      unit.remainingMA = Math.max(0, Math.min(unit.remainingMA, moveCap - usedMp));
      mission.notes.push(`${unit.id} airlifted`);
    }
    if (sp > 0) {
      const dump = {
        id: `air-${mission.id}`,
        side: state.currentSide,
        hex: target,
        t: sp,
        kind: "dump" as const,
        name: "空运补给",
      };
      state.supplyDumps.push(dump);
      mission.transportT = sp;
    }
    return;
  }

  // Air drop: each 1T / unit is rolled separately (14.10d).
  const loads: Array<{ kind: "sp"; t: number } | { kind: "unit"; id: string }> = [];
  for (let t = 0; t < sp; t += 1) loads.push({ kind: "sp", t: 1 });
  for (const id of cargoUnits) loads.push({ kind: "unit", id });
  for (const load of loads) {
    const roll = die(state) + die(state) + dropModifier(state, map, target);
    const success = dropSuccess(state, map, target, roll);
    if (!success) {
      mission.notes.push(`drop failed (${roll})`);
      if (load.kind === "unit") {
        const unit = maybeUnit(state, load.id);
        if (unit) {
          events.push({ type: "UNIT_REMOVED", unitId: unit.id, hex: target, reason: "airdrop" });
          state.units = state.units.filter(candidate => candidate.id !== unit.id);
        }
      }
      continue;
    }
    if (load.kind === "unit") {
      const unit = maybeUnit(state, load.id);
      if (!unit) continue;
      unit.hex = target;
      unit.moved = true;
      unit.remainingMA = 0;
      mission.dropUnitIds.push(unit.id);
    } else {
      state.supplyDumps.push({
        id: `airdrop-${mission.id}-${mission.dropUnitIds.length}-${load.t}`,
        side: state.currentSide,
        hex: target,
        t: load.t,
        kind: "dump",
        name: "空投补给",
      });
      mission.transportT += load.t;
    }
  }
  if (action.missionType === "drop") {
    for (const unitId of new Set(mission.dropUnitIds)) {
      const plan = plannedDropFor(state, unitId, state.turn, target);
      if (!plan) continue;
      plan.status = "completed";
      plan.history.push({ turn: state.turn, action: "planned" });
      const unit = maybeUnit(state, unitId);
      if (unit) unit.airdropPlanned = false;
      events.push({
        type: "AIRDROP_COMPLETED",
        side: state.currentSide,
        planId: plan.id,
        unitId,
      });
    }
  }
}

export function resolveAirMission(
  state: GameState,
  map: MapDefinition,
  action: Extract<GameAction, { type: "AIR_MISSION" }>,
  events: GameEvent[],
): void {
  const preview = airMissionPreview(state, map, action);
  if (!preview.ok) throw new EngineError("AIR_MISSION_ILLEGAL", preview.reason ?? "illegal air mission");
  const aircraft = action.unitIds.map(unitId => maybeUnit(state, unitId)!);
  const target = preview.targetHex;
  const mission: AirMissionRecord = {
    id: `air-${(state.airMissions?.length ?? 0) + 1}`,
    side: state.currentSide,
    type: action.missionType,
    unitIds: [...action.unitIds],
    targetHex: target,
    baseHexes: [...new Set(aircraft.map(unit => unit.baseHex!).filter(Boolean))],
    turn: state.turn,
    phase: state.phase,
    airCombat: [],
    flakRoll: null,
    flakModifier: 0,
    flakLossUnitId: null,
    interceptedBy: null,
    interceptionWon: null,
    barrageStrength: 0,
    barrageColumn: null,
    barrageRoll: null,
    barrageResult: null,
    trainbustingPlaced: false,
    transportT: 0,
    dropUnitIds: [],
    aborted: false,
    notes: [],
  };
  state.airMissions = [...(state.airMissions ?? []), mission];
  events.push({
    type: "AIR_MISSION_DECLARED",
    missionId: mission.id,
    side: state.currentSide,
    missionType: action.missionType,
    unitIds: mission.unitIds,
    targetHex: target,
  });

  // Move the mission stack to the target.
  for (const unit of aircraft) {
    unit.hex = target;
    unit.missionType = action.missionType;
  }

  let remaining = [...aircraft];
  const interceptor = preview.interceptorUnitId
    ? maybeUnit(state, preview.interceptorUnitId)
    : undefined;
  if (interceptor) {
    interceptor.hex = target;
    interceptor.missionType = "intercept";
    mission.interceptedBy = interceptor.id;
    const interception = resolveAirCombat(
      state,
      map,
      mission,
      remaining,
      target,
      action.dice,
      events,
      [interceptor],
    );
    remaining = interception.remaining;
    const interceptorAlive = Boolean(maybeUnit(state, interceptor.id));
    const interceptionWon = interceptorAlive
      && interception.defenders.length > 0
      && remaining.length === 0;
    mission.interceptionWon = interceptionWon;
    if (interceptorAlive) {
      interceptor.hex = interceptor.baseHex ?? null;
      interceptor.missionType = null;
      interceptor.moved = !interceptionWon;
      interceptor.active = interceptionWon;
    }
    events.push({
      type: "AIR_INTERCEPTED",
      missionId: mission.id,
      interceptorUnitId: interceptor.id,
      survived: interceptorAlive,
    });
  }

  if (remaining.length > 0) {
    const combat = resolveAirCombat(state, map, mission, remaining, target, action.dice, events);
    remaining = combat.remaining;
  }
  if (remaining.length === 0) {
    mission.aborted = true;
    mission.notes.push("air combat aborted the mission");
    finishMission(state, map, mission, target, action, [], events);
    return;
  }

  if (aircraftFlakApplies(state, map, target, action.missionType)) {
    const modifier = flakModifier(state, map, target, remaining, action.missionType);
    const pair = action.dice?.flak ?? rollTwo(state);
    const roll = pair[0] + pair[1] + modifier;
    mission.flakRoll = roll;
    mission.flakModifier = modifier;
    if (roll >= 11) {
      const victim = pickMissionLossTarget(
        state,
        remaining,
        action.dice?.lossSelect?.[0],
        action.lossPreference,
      );
      if (victim) {
        mission.flakLossUnitId = victim.id;
        damageAircraft(state, victim, "flak", events);
        remaining = remaining.filter(unit => Boolean(maybeUnit(state, unit.id)));
      }
    }
    events.push({
      type: "FLAK_RESOLVED",
      missionId: mission.id,
      targetHex: target,
      roll,
      modifier,
      lossUnitId: mission.flakLossUnitId,
    });
    if (!remaining.length) {
      mission.aborted = true;
      finishMission(state, map, mission, target, action, [], events);
      return;
    }
  }

  let effectiveAction = action;
  if (mission.flakLossUnitId && (action.missionType === "transport" || action.missionType === "drop")) {
    effectiveAction = adjustCargoAfterLoss(state, map, action, remaining, target, mission, events);
  }

  if (action.missionType === "strike") {
    const enemySide: Side = oppositeSide(state, state.currentSide);
    const enemyGround = groundCombatUnitsInHex(state, target, enemySide);
    const base = airbaseAt(state, target);
    if (enemyGround.length) {
      resolveAirBarrage(state, map, mission, remaining, target, action.dice?.barrage, events);
    } else if (base && base.side === enemySide) {
      resolveFacilityAttack(state, mission, remaining, target, action.dice?.barrage, events, false);
    }
  } else if (action.missionType === "trainbusting") {
    resolveFacilityAttack(state, mission, remaining, target, action.dice?.barrage, events, true);
  } else if (action.missionType === "hipShoot") {
    resolveAirBarrage(state, map, mission, remaining, target, action.dice?.barrage, events);
  } else if (action.missionType === "transport" || action.missionType === "drop") {
    applyCargo(state, map, effectiveAction, target, mission, events);
  }

  finishMission(state, map, mission, target, action, remaining, events);
}

function finishMission(
  state: GameState,
  map: MapDefinition,
  mission: AirMissionRecord,
  target: HexId,
  action: Extract<GameAction, { type: "AIR_MISSION" }>,
  survivors: UnitInstance[],
  events: GameEvent[],
): void {
  for (const unit of survivors) {
    if (!maybeUnit(state, unit.id)) continue;
    const originBase = unit.baseHex;
    if (action.missionType === "transfer") {
      unit.hex = target;
      unit.baseHex = target;
      unit.missionType = null;
      unit.moved = true;
      unit.active = isFighter(unit) && Boolean(originBase)
        && hexDistance(map, originBase!, target) <= (unit.airRange ?? 0);
      if (unit.active
        && state.titleRules?.optionalRules.longRangeMissions
        && hexDistance(map, originBase!, target) > Math.max(0, unit.airRange ?? 0) / 2) {
        unit.active = false;
      }
      if (unit.active && state.titleRules?.optionalRules.baseTransferLimit) {
        const transferBase = friendlyAirbaseAt(state, target, unit.side);
        const limit = transferBase
          ? (transferBase.airstrip ? 1 : Math.max(1, baseLevel(transferBase)))
          : 0;
        state.airTransferActive = state.airTransferActive ?? [];
        const record = state.airTransferActive.find(entry =>
          entry.hex === target && entry.turn === state.turn);
        const used = record?.count ?? 0;
        if (used >= limit) {
          unit.active = false;
        } else if (record) {
          record.count += 1;
        } else {
          state.airTransferActive.push({ hex: target, turn: state.turn, count: 1 });
        }
      }
      const base = friendlyAirbaseAt(state, target, unit.side);
      if (base && unit.active) {
        const cap = 4 + baseLevel(base);
        if (activeAircraftAt(state, target, unit.side).length > cap) unit.active = false;
      }
    } else {
      const targetDistance = originBase ? hexDistance(map, originBase, target) : Infinity;
      const mustStay = action.missionType === "transport"
        && targetDistance > Math.max(0, unit.airRange ?? 0);
      const home = mustStay
        ? target
        : (action.returnBaseHex ?? unit.baseHex ?? mission.baseHexes[0]);
      sendAircraftHome(state, unit, home);
    }
  }
  events.push({
    type: "AIR_MISSION_RESOLVED",
    missionId: mission.id,
    side: mission.side,
    missionType: mission.type,
    unitIds: mission.unitIds,
    targetHex: target,
    result: mission.barrageResult ?? (mission.aborted ? "aborted" : mission.notes.join("; ") || "completed"),
    aborted: mission.aborted,
    trainbustingPlaced: mission.trainbustingPlaced,
    transportT: mission.transportT,
  });
}

/** OCS 15.1: one service per base per refit phase, 1T, level×2 aircraft. */
export function serviceAircraft(
  state: GameState,
  map: MapDefinition,
  action: Extract<GameAction, { type: "SERVICE_AIRCRAFT" }>,
  events: GameEvent[],
): void {
  if (state.phase !== "supply") {
    throw new EngineError("WRONG_PHASE", "aircraft are serviced in the aircraft refit phase (folded into Supply)");
  }
  const hex = canonicalHexId(action.airbaseHex);
  const base = friendlyAirbaseAt(state, hex, state.currentSide);
  if (!base) throw new EngineError("NO_AIRBASE", `${hex} is not a friendly airbase`);
  state.servicedAirbases = state.servicedAirbases ?? [];
  if (state.servicedAirbases.some(record =>
    record.hex === hex && record.turn === state.turn && record.phase === state.phase)) {
    throw new EngineError("ALREADY_SERVICED", "this airbase already serviced aircraft this phase (OCS 15.1a)");
  }
  if (isEnemyZOCAt(state, hex, state.currentSide, { ignoreCancellation: true, map })) {
    throw new EngineError("AIRBASE_IN_ZOC", "an airbase in an enemy ZOC cannot service aircraft (OCS 15.1c)");
  }
  const fullCapacity = base.airstrip ? 1 : baseLevel(base) * 2;
  const capacity = weatherHalvesAirRefit(state)
    ? Math.floor(fullCapacity / 2)
    : fullCapacity;
  if (capacity <= 0) throw new EngineError("AIRBASE_LEVEL", "this airbase cannot service aircraft");
  const pool = state.units.filter(unit =>
    isAircraft(unit)
    && unit.side === state.currentSide
    && unit.baseHex === hex
    && !unit.active
    && !unit.missionType,
  );
  const requestedIds = [...new Set(action.unitIds ?? [])];
  const requested = requestedIds.length
    ? requestedIds.map(unitId => {
      const unit = pool.find(candidate => candidate.id === unitId);
      if (!unit) throw new EngineError("AIRCRAFT_NOT_AT_BASE", `${unitId} is not inactive at ${hex}`);
      return unit;
    })
    : pool.slice(0, capacity);
  if (requested.length > capacity) {
    throw new EngineError("SERVICE_CAPACITY", `${hex} can service only ${capacity} aircraft this phase`);
  }
  if (!requested.length) throw new EngineError("NO_AIRCRAFT_TO_SERVICE", "no inactive aircraft at this base");
  const dump = state.supplyDumps
    .filter(candidate => candidate.side === state.currentSide && candidate.t >= 1)
    .filter(candidate => hexDistance(map, candidate.hex, hex) <= state.directDrawRange)
    .sort((left, right) =>
      hexDistance(map, left.hex, hex) - hexDistance(map, right.hex, hex)
      || right.t - left.t
      || left.id.localeCompare(right.id))[0];
  if (!dump) {
    throw new EngineError("NO_SERVICE_SUPPLY", "servicing an airbase costs 1T within direct draw range");
  }
  dump.t -= 1;
  if (dump.t <= 0) {
    state.supplyDumps = state.supplyDumps.filter(candidate => candidate.id !== dump.id);
    events.push({ type: "SUPPLY_DUMP_EMPTY", side: dump.side, dumpId: dump.id, hex: dump.hex });
  }
  for (const unit of requested) unit.active = true;
  state.servicedAirbases.push({ hex, turn: state.turn, phase: state.phase });
  events.push({
    type: "AIRCRAFT_SERVICED",
    side: state.currentSide,
    airbaseHex: hex,
    unitIds: requested.map(unit => unit.id),
    capacity,
  });
}

/** OCS 15.2/15.3 / 13.8d: engineer builds or upgrades an airbase within 2 hexes. */
export function buildAirstrip(
  state: GameState,
  map: MapDefinition,
  action: Extract<GameAction, { type: "BUILD_AIRSTRIP" }>,
  events: GameEvent[],
): void {
  if (state.phase !== "movement") throw new EngineError("WRONG_PHASE", "airstrips are built in the Movement Phase");
  if (weatherProhibitsConstruction(state)) {
    throw new EngineError("WEATHER_NO_CONSTRUCTION", "mud weather prohibits construction and repair (TTW 1.8)");
  }
  const hex = canonicalHexId(action.hex);
  if (!map.hexes[hex]) throw new EngineError("HEX_NOT_FOUND", `${hex} is not on the map`);
  const engineer = state.units.find(unit =>
    unit.side === state.currentSide
    && unit.hex
    && unit.engineer
    && !unit.moved
    && unit.mode === "combat"
    && hexDistance(map, unit.hex, hex) <= 2,
  );
  if (!engineer) {
    throw new EngineError(
      "ENGINEER_REQUIRED",
      "an unmoved combat-mode engineer within 2 hexes is required (OCS 13.8d/15.3)",
    );
  }
  const base = airbaseAt(state, hex);
  if (base?.side && base.side !== state.currentSide) throw new EngineError("ENEMY_AIRBASE", "capture the airbase first");
  state.airbaseBuilds = state.airbaseBuilds ?? [];
  if (state.airbaseBuilds.some(record =>
    record.hex === hex && record.turn === state.turn && record.side === state.currentSide)) {
    throw new EngineError("AIRBASE_ALREADY_BUILT", "this hex can be built/upgraded only once per turn (OCS 15.3)");
  }
  // OCS 15.2/15.3: an airstrip costs 1T, completing it into a level-1 base
  // costs the remaining 3T, and each later level costs 1 SP (4T).
  let cost = 1;
  if (base?.airstrip) cost = 3;
  else if (base) cost = 4;
  if (base && !base.airstrip && base.level >= 3) {
    throw new EngineError("AIRBASE_MAX_LEVEL", "an airbase cannot exceed level 3");
  }
  consumeDumpWithin(state, map, hex, state.directDrawRange, cost, events);
  if (base?.airstrip) {
    base.airstrip = false;
    base.level = 1;
  } else if (base) {
    base.level = Math.min(3, base.level + 1);
  } else {
    state.airbases = [...(state.airbases ?? []), { hex, side: state.currentSide, level: 0, airstrip: true, name: "Airstrip" }];
  }
  state.airbaseBuilds.push({ hex, turn: state.turn, side: state.currentSide });
}

/**
 * OCS 15.4: reduce a friendly airbase by one level in the Movement Phase.
 * The worker is an unmoved combat-mode engineer within two hexes or a 1 RE
 * combat unit in the airbase hex. Airstrips never reduce, and the level floor
 * is 1.
 */
export function downgradeAirbase(
  state: GameState,
  map: MapDefinition,
  action: Extract<GameAction, { type: "DOWNGRADE_AIRBASE" }>,
  events: GameEvent[],
): void {
  if (state.phase !== "movement") {
    throw new EngineError("WRONG_PHASE", "an airbase is reduced only in the Movement Phase (OCS 15.4)");
  }
  const hex = canonicalHexId(action.hex);
  const base = friendlyAirbaseAt(state, hex, state.currentSide);
  if (!base) throw new EngineError("NO_AIRBASE", `${hex} is not a friendly airbase`);
  if (base.airstrip) {
    throw new EngineError("AIRSTRIP_NO_REDUCTION", "an airstrip never reduces (OCS 15.2e)");
  }
  if (base.level <= 1) {
    throw new EngineError("AIRBASE_MIN_LEVEL", "an airbase cannot be reduced below level 1 (OCS 15.4)");
  }
  state.airbaseReductions = state.airbaseReductions ?? [];
  if (state.airbaseReductions.some(record =>
    record.hex === hex && record.turn === state.turn && record.phase === state.phase)) {
    throw new EngineError("AIRBASE_ALREADY_REDUCED", "this airbase was already reduced this phase (OCS 15.4)");
  }

  const eligible = (unit: UnitInstance): boolean => {
    if (unit.side !== state.currentSide || !unit.hex || unit.moved || unit.mode !== "combat") return false;
    if (unit.engineer && hexDistance(map, unit.hex, hex) <= 2) return true;
    return unit.hex === hex
      && isGroundCombatUnit(unit)
      && effectiveStackPoints(unit) <= 1;
  };
  let worker: UnitInstance | undefined;
  if (action.unitId) {
    worker = state.units.find(unit => unit.id === action.unitId);
    if (!worker) throw new EngineError("UNIT_NOT_FOUND", `unknown unit: ${action.unitId}`);
    if (!eligible(worker)) {
      throw new EngineError(
        "AIRBASE_WORKER_INELIGIBLE",
        "an unmoved combat-mode engineer within two hexes, or a 1 RE combat unit in the hex, is required (OCS 15.4/13.8d)",
      );
    }
  } else {
    worker = state.units
      .filter(eligible)
      .sort((left, right) =>
        hexDistance(map, left.hex!, hex) - hexDistance(map, right.hex!, hex)
        || Number(Boolean(right.engineer)) - Number(Boolean(left.engineer))
        || left.id.localeCompare(right.id))[0];
  }
  if (!worker) {
    throw new EngineError(
      "AIRBASE_WORKER_REQUIRED",
      "an unmoved combat-mode engineer within two hexes, or a 1 RE combat unit in the hex, is required (OCS 15.4)",
    );
  }

  const fromLevel = base.level;
  base.level = Math.max(1, base.level - 1);
  worker.moved = true;
  state.airbaseReductions.push({
    hex,
    turn: state.turn,
    phase: state.phase,
    side: state.currentSide,
    unitId: worker.id,
  });
  events.push({
    type: "AIRBASE_REDUCED",
    hex,
    side: state.currentSide,
    fromLevel,
    toLevel: base.level,
    unitId: worker.id,
  });
}

/**
 * OCS 9.14f/14.2c: an enemy ground combat unit entering an airbase captures it.
 * Aircraft roll on the Air Base Capture Table and displace to a friendly base.
 */
export function captureAirbases(
  state: GameState,
  map: MapDefinition,
  events: GameEvent[],
): void {
  const byAdvance = state.phase === "combat" || state.phase === "exploit";
  for (const base of state.airbases ?? []) {
    const capturer = state.units.find(unit =>
      unit.hex === base.hex
      && unit.side !== base.side
      && isGroundAttacker(unit),
    );
    if (!capturer) continue;
    const fromSide = base.side;
    const toSide = capturer.side;
    base.side = toSide;
    const damaged: string[] = [];
    const displaced: string[] = [];
    for (const aircraft of state.units.filter(unit =>
      isAircraft(unit) && unit.side === fromSide && (unit.baseHex === base.hex || unit.hex === base.hex),
    )) {
      const roll = die(state) + die(state) + (aircraft.active ? 2 : 0) + (byAdvance ? 2 : 0);
      if (roll <= 6) {
        damaged.push(aircraft.id);
        damageAircraft(state, aircraft, "airbase-capture", events);
      }
      if (!maybeUnit(state, aircraft.id)) continue;
      const range = Math.max(0, aircraft.airRange ?? 0) * 2;
      const refuge = nearestFriendlyAirbase(state, aircraft, map, range);
      if (!refuge) {
        events.push({
          type: "UNIT_REMOVED",
          unitId: aircraft.id,
          hex: aircraft.hex ?? base.hex,
          reason: "airbase-capture-no-refuge",
        });
        state.units = state.units.filter(unit => unit.id !== aircraft.id);
        continue;
      }
      aircraft.baseHex = refuge.hex;
      aircraft.hex = refuge.hex;
      aircraft.active = false;
      aircraft.missionType = null;
      displaced.push(aircraft.id);
    }
    events.push({
      type: "AIRBASE_CAPTURED",
      hex: base.hex,
      fromSide,
      toSide,
      damagedUnitIds: damaged,
      displacedUnitIds: displaced,
    });
  }
}

function nearestFriendlyAirbase(
  state: GameState,
  aircraft: UnitInstance,
  map: MapDefinition,
  maxDistance = Infinity,
): Airbase | undefined {
  return (state.airbases ?? [])
    .filter(base => base.side === aircraft.side && base.hex !== aircraft.baseHex)
    .filter(base => map.hexes[base.hex])
    .filter(base => hexDistance(map, base.hex, aircraft.hex ?? base.hex) <= maxDistance)
    .sort((left, right) =>
      hexDistance(map, left.hex, aircraft.hex ?? left.hex) - hexDistance(map, right.hex, aircraft.hex ?? right.hex))
    [0];
}

export function aircraftAtBase(state: GameState, hex: HexId, side: Side): UnitInstance[] {
  const canonical = canonicalHexId(hex);
  return state.units
    .filter(unit => isAircraft(unit) && unit.side === side && unit.baseHex === canonical)
    .sort((left, right) => Number(right.active) - Number(left.active) || left.id.localeCompare(right.id));
}

export function airMissionHistory(state: GameState): AirMissionRecord[] {
  return state.airMissions ?? [];
}

/** OCS 14.10b: record a combat-unit drop at least two turns ahead. */
export function planAirdrop(
  state: GameState,
  map: MapDefinition,
  action: Extract<GameAction, { type: "PLAN_AIRDROP" }>,
  events: GameEvent[],
): void {
  if (state.phase !== "supply") {
    throw new EngineError("WRONG_PHASE", "air-drop plans are made during the aircraft refit phase (OCS 14.10b)");
  }
  const unit = maybeUnit(state, action.unitId);
  if (!unit) throw new EngineError("UNIT_NOT_FOUND", `unknown unit: ${action.unitId}`);
  if (unit.side !== state.currentSide) {
    throw new EngineError("WRONG_SIDE", "only the active side may plan an air drop");
  }
  if (!unit.airdropCapable) {
    throw new EngineError("NOT_AIRDROP_CAPABLE", `${unit.id} has no parachute capability (OCS 14.10a)`);
  }
  if (!unit.hex) throw new EngineError("UNIT_OFF_MAP", "off-map units cannot plan an air drop");
  if (activeAirdropPlan(state, unit.id)) {
    throw new EngineError("AIRDROP_ALREADY_PLANNED", `${unit.id} already has an active drop plan`);
  }
  const target = canonicalHexId(action.targetHex);
  if (!map.hexes[target]) throw new EngineError("HEX_NOT_FOUND", `unknown target hex: ${target}`);
  const dropTurn = action.dropTurn ?? state.turn + 2;
  if (!Number.isInteger(dropTurn) || dropTurn < state.turn + 2) {
    throw new EngineError(
      "AIRDROP_PLAN_TOO_LATE",
      "an air-drop plan must be made at least two turns before execution (OCS 14.10b)",
    );
  }
  const plan: AirdropPlan = {
    id: `drop-plan-${(state.airdropPlans?.length ?? 0) + 1}`,
    side: state.currentSide,
    unitId: unit.id,
    targetHex: target,
    plannedTurn: state.turn,
    dropTurn,
    status: "planned",
    history: [{ turn: state.turn, action: "planned" }],
  };
  state.airdropPlans = [...(state.airdropPlans ?? []), plan];
  unit.airdropPlanned = true;
  events.push({
    type: "AIRDROP_PLANNED",
    side: state.currentSide,
    planId: plan.id,
    unitId: unit.id,
    targetHex: target,
    dropTurn,
  });
}

function activePlanOrThrow(state: GameState, planId: string): AirdropPlan {
  const plan = (state.airdropPlans ?? []).find(candidate => candidate.id === planId);
  if (!plan) throw new EngineError("AIRDROP_PLAN_NOT_FOUND", `unknown air-drop plan: ${planId}`);
  if (plan.side !== state.currentSide) {
    throw new EngineError("WRONG_SIDE", "only the active side may change an air-drop plan");
  }
  if (plan.status !== "planned") {
    throw new EngineError("AIRDROP_PLAN_INACTIVE", `${planId} is ${plan.status}`);
  }
  return plan;
}

/** OCS 14.10c: delay an air-drop plan by one turn. */
export function delayAirdrop(
  state: GameState,
  action: Extract<GameAction, { type: "DELAY_AIRDROP" }>,
  events: GameEvent[],
): void {
  if (state.phase !== "supply") {
    throw new EngineError("WRONG_PHASE", "air-drop plans are changed during the aircraft refit phase (OCS 14.10c)");
  }
  const plan = activePlanOrThrow(state, action.planId);
  plan.dropTurn += 1;
  plan.history.push({ turn: state.turn, action: "delayed" });
  events.push({
    type: "AIRDROP_DELAYED",
    side: state.currentSide,
    planId: plan.id,
    dropTurn: plan.dropTurn,
  });
}

/** OCS 14.10c: cancel an air-drop plan. */
export function cancelAirdrop(
  state: GameState,
  action: Extract<GameAction, { type: "CANCEL_AIRDROP" }>,
  events: GameEvent[],
): void {
  if (state.phase !== "supply") {
    throw new EngineError("WRONG_PHASE", "air-drop plans are changed during the aircraft refit phase (OCS 14.10c)");
  }
  const plan = activePlanOrThrow(state, action.planId);
  plan.status = "cancelled";
  plan.history.push({ turn: state.turn, action: "cancelled" });
  const unit = maybeUnit(state, plan.unitId);
  if (unit && !activeAirdropPlan(state, unit.id)) unit.airdropPlanned = false;
  events.push({
    type: "AIRDROP_CANCELLED",
    side: state.currentSide,
    planId: plan.id,
  });
}

/**
 * TTW 2.2b: once per game the Axis air HQ may place 2SP at an airbase or 1SP
 * on any other friendly hex within 60 hexes. This is not an air mission.
 */
export function airHqSupplyDrop(
  state: GameState,
  map: MapDefinition,
  action: Extract<GameAction, { type: "AIR_HQ_SUPPLY" }>,
  events: GameEvent[],
): void {
  const dropRules = state.titleRules?.air.airHqSupplyDrop;
  if (!dropRules?.enabled) {
    throw new EngineError("AIR_HQ_DROP_DISABLED", "this title does not use one-time air-HQ supply drops");
  }
  if (state.phase === "end") {
    throw new EngineError("WRONG_PHASE", "air-HQ supply cannot be dropped in the cleanup phase");
  }
  const hq = maybeUnit(state, action.hqUnitId);
  if (!hq) throw new EngineError("UNIT_NOT_FOUND", `unknown air HQ: ${action.hqUnitId}`);
  if (hq.side !== state.currentSide) {
    throw new EngineError("WRONG_SIDE", "only the active side may use its air HQ");
  }
  if (!sideAllowed(dropRules.sides, hq.side)) {
    throw new EngineError("AIR_HQ_DROP_SIDE", "this side has no air-HQ supply drop in this title");
  }
  if (!hq.airHQCommand || !hq.hex) {
    throw new EngineError("NOT_AIR_HQ", `${hq.id} is not an on-map air HQ`);
  }
  if (!hq.airHQDropAvailable) {
    throw new EngineError("AIR_HQ_DROP_USED", `${hq.airHQCommand} has already made its one supply drop`);
  }
  const target = canonicalHexId(action.targetHex);
  if (!map.hexes[target]) throw new EngineError("HEX_NOT_FOUND", `unknown target hex: ${target}`);
  const range = Math.max(0, hq.airHQRange
    ?? state.titleRules?.air.airHqRange[hq.side]
    ?? 0);
  const distance = hexDistance(map, hq.hex, target);
  if (distance > range) {
    throw new EngineError(
      "AIR_HQ_RANGE",
      `${target} is ${distance} hexes from ${hq.airHQCommand}; limit is ${range}`,
    );
  }
  const base = airbaseAt(state, target);
  const friendlyHex = state.units.some(unit =>
    unit.side === hq.side && unit.hex === target)
    || base?.side === hq.side;
  if (!friendlyHex) {
    throw new EngineError("NOT_FRIENDLY_HEX", "the supply drop must land on a friendly hex");
  }
  const maxSp = base?.side === hq.side
    ? dropRules.spAtAirbase
    : dropRules.spElsewhere;
  if (!Number.isInteger(action.sp) || action.sp < 1 || action.sp > maxSp) {
    throw new EngineError(
      "AIR_HQ_SP",
      `this hex allows ${maxSp}SP under the title's air-HQ drop rule`,
    );
  }
  hq.airHQDropAvailable = false;
  const existing = state.supplyDumps.find(dump =>
    dump.side === hq.side && dump.hex === target && dump.kind === "dump");
  if (existing) {
    existing.t += action.sp * 4;
  } else {
    state.supplyDumps.push({
      id: `airhq-${hq.id}-${state.turn}`,
      side: hq.side,
      hex: target,
      t: action.sp * 4,
      kind: "dump",
      name: `${hq.airHQCommand} 空运补给`,
    });
  }
  state.airHQDrops = [...(state.airHQDrops ?? []), {
    hqUnitId: hq.id,
    side: hq.side,
    hex: target,
    sp: action.sp,
    turn: state.turn,
  }];
  events.push({
    type: "AIR_HQ_SUPPLY_DROPPED",
    side: hq.side,
    hqUnitId: hq.id,
    hex: target,
    sp: action.sp,
  });
}

/** TTW 3.3c/3.3d/3.3e: front status changes in the Soviet reinforcement phase. */
export function setFrontStatus(
  state: GameState,
  action: Extract<GameAction, { type: "SET_FRONT_STATUS" }>,
  events: GameEvent[],
): void {
  const rules = state.titleRules?.air.frontStatus;
  if (!rules?.enabled) {
    throw new EngineError("NO_FRONT_STATUS", "this title does not use front/HQ reorganisation status");
  }
  if (state.phase !== rules.phase) {
    throw new EngineError(
      "WRONG_PHASE",
      `front status changes only in the ${rules.phase} phase（只能在增援阶段变更）`,
    );
  }
  const hq = maybeUnit(state, action.hqUnitId);
  if (!hq) throw new EngineError("UNIT_NOT_FOUND", `unknown HQ: ${action.hqUnitId}`);
  if (hq.side !== state.currentSide) {
    throw new EngineError("WRONG_SIDE", "only the active side may change front status");
  }
  if (!sideAllowed(rules.sides, hq.side) || !hq.airHQCommand) {
    throw new EngineError("NOT_FRONT_HQ", `${hq.id} is not an eligible front air HQ`);
  }
  const since = hq.frontStatusSinceTurn ?? 0;
  if (state.turn - since < rules.minTurns) {
    const lockText = rules.minTurns === 3
      ? "three turns（三回合）"
      : `${rules.minTurns} turns（${rules.minTurns} 回合）`;
    throw new EngineError(
      "FRONT_STATUS_LOCKED",
      `${hq.airHQCommand} must keep its current status for at least ${lockText}`,
    );
  }
  if (Boolean(hq.frontReorganizing) === action.reorganizing) {
    throw new EngineError("FRONT_STATUS_UNCHANGED", `${hq.airHQCommand} already has that status`);
  }
  hq.frontReorganizing = action.reorganizing;
  hq.frontStatusSinceTurn = state.turn;
  events.push({
    type: "FRONT_STATUS_CHANGED",
    side: hq.side,
    hqUnitId: hq.id,
    reorganizing: action.reorganizing,
  });
}
