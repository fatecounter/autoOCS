import type {
  BarrageRecord,
  GameAction,
  GameEvent,
  GameState,
  HexId,
  MapDefinition,
  Phase,
  SupplyDump,
  UnitInstance,
} from "../types.ts";
import { EngineError } from "../types.ts";
import {
  adjacentHexes,
  canonicalHexId,
  hexDistance,
  unitsInHex,
} from "../hex-model.ts";
import { combatTerrainClass } from "./terrain.ts";
import {
  BARRAGE_COLUMNS,
  barrageCell,
  barrageColumnIndex,
  barrageCostT,
  describeBarrageCell,
  shiftBarrageColumn,
  type BarrageCell,
} from "./barrage-table.ts";
import { combatSupplyQuote, type SupplyDumpOption } from "./supply.ts";
import { die } from "./rng.ts";
import { effectiveStackPoints, isGroundCombatUnit } from "./unit-values.ts";

/**
 * OCS 10.0/10.1 artillery barrage.
 *
 * Implemented scope: ground artillery (and rocket/mortar units that print a
 * barrage value) firing at enemy combat units. Facility, ship, and air
 * barrages are out of scope for this scenario build.
 */

const TERRAIN_SHIFT: Record<string, number> = {
  open: 0,
  close: -1,
  veryClose: -2,
  extremelyClose: -3,
};

/** OCS 10.0c Barrage vs Facility Table columns. */
const FACILITY_COLUMNS = [
  { label: "1 or less", max: 1, costT: 1 },
  { label: "2", max: 2, costT: 1 },
  { label: "3-4", max: 4, costT: 1 },
  { label: "5-10", max: 10, costT: 2 },
  { label: "11-20", max: 20, costT: 2 },
  { label: "21-40", max: 40, costT: 4 },
  { label: "41-80", max: 80, costT: 6 },
  { label: "81+", max: Number.POSITIVE_INFINITY, costT: 8 },
] as const;

const FACILITY_TABLE: string[][] = [
  ["-", "-", "-", "-", "-", "-", "(5)", "1(5)"],
  ["-", "-", "-", "-", "-", "(5)", "1(4)", "1(4)"],
  ["-", "-", "-", "-", "(5)", "1(5)", "1(4)", "1(4)"],
  ["-", "-", "-", "*(6)", "1*(5)", "1*(4)", "1*(4)", "2*(4)"],
  ["-", "(6)", "*(6)", "1*(5)", "1*(4)", "2*(4)", "2*(4)", "2*(3)"],
  ["(6)", "*(5)", "1*(5)", "1*(4)", "1*(4)", "2*(4)", "2*(3)", "2*(3)"],
];

export interface FacilityBarrageToken {
  hits: number;
  star: boolean;
  check: number | null;
}

function facilityColumnIndex(strength: number): number {
  const value = Math.max(1, Math.floor(strength));
  const index = FACILITY_COLUMNS.findIndex(column => value <= column.max);
  return index < 0 ? FACILITY_COLUMNS.length - 1 : index;
}

export function facilityBarrageToken(strength: number, roll: number): FacilityBarrageToken {
  const column = facilityColumnIndex(strength);
  const raw = FACILITY_TABLE[Math.max(1, Math.min(6, Math.round(roll))) - 1][column];
  if (raw === "-") return { hits: 0, star: false, check: null };
  const match = /^(\d+)?\*?\((\d+)\)$/.exec(raw);
  if (!match) return { hits: 0, star: false, check: null };
  return {
    hits: match[1] ? Number(match[1]) : 0,
    star: raw.includes("*"),
    check: Number(match[2]),
  };
}

export interface BarragePreview {
  ok: boolean;
  reason?: string;
  phase: Phase;
  unitIds: string[];
  targetHex: HexId;
  targetType: "combat" | "airbase" | "port";
  printedStrength: number;
  strength: number;
  spotter: boolean;
  terrainClass: string;
  terrainShift: number;
  re: number;
  reShift: number;
  shift: number;
  baseColumnIndex: number;
  baseColumn: string;
  columnIndex: number;
  column: string;
  costT: number;
  supplyAvailableT: number;
  supplyDumps: SupplyDumpOption[];
  targetUnitIds: string[];
  targetSteps: number;
  /** Friendly/enemy facility affected by an OCS 10.0c barrage. */
  facility?: {
    kind: "airbase" | "port";
    side?: string;
    level?: number;
    capacity?: number;
    damage?: number;
  };
}

function isCombatUnit(unit: UnitInstance): boolean {
  return isGroundCombatUnit(unit);
}

function combatUnitsInHex(state: GameState, hex: HexId): UnitInstance[] {
  return unitsInHex(state, hex).filter(isCombatUnit);
}

function isArtillery(unit: UnitInstance): boolean {
  return (unit.barrage ?? 0) > 0;
}

/** OCS 10.0e phase restrictions for ground artillery. */
export function canBarrageInPhase(state: GameState, unit: UnitInstance): boolean {
  if (unit.side !== state.currentSide || !unit.hex || unit.mode === "reserve") return false;
  if (!isArtillery(unit)) return false;
  if (state.phase === "combat") return true;
  if (state.phase === "reaction") {
    if (state.titleRules?.optionalRules.reactionBarrage) {
      // OCS 21.9a: reaction artillery may fire without being Reserve, but it
      // may not move or perform any other action in the same phase.
      return !unit.moved;
    }
    return Boolean(unit.releasedReserve);
  }
  if (state.phase === "exploit") return Boolean(unit.releasedReserve || unit.exploitMode);
  return false;
}

function usedThisPhase(state: GameState, unitId: string): boolean {
  return (state.barrages ?? []).some(record =>
    record.turn === state.turn
    && record.phase === state.phase
    && record.unitIds.includes(unitId),
  );
}

function targetBarragedThisPhase(state: GameState, hex: HexId): boolean {
  return (state.barrages ?? []).some(record =>
    record.turn === state.turn
    && record.phase === state.phase
    && record.targetHex === hex,
  );
}

function strengthFor(state: GameState, unit: UnitInstance): number {
  let printed = Math.max(0, Math.floor(unit.barrage ?? 0));
  // TTW 1.6d: a multi-step artillery/rocket division's barrage strength is
  // proportional to its remaining steps (84 x 2/3 = 56, etc.).
  if (state.titleRules?.combat.multiStepBarrageScaling && unit.steps > 1) {
    const remaining = Math.max(0, unit.steps - unit.stepLosses);
    printed = Math.floor(printed * remaining / unit.steps);
  }
  return unit.disrupted ? Math.floor(printed / 2) : printed;
}

function hasSpotter(state: GameState, map: MapDefinition, side: string, target: HexId): boolean {
  const neighbors = new Set(adjacentHexes(map, target));
  return state.units.some(unit =>
    unit.side === side
    && unit.hex !== null
    && isCombatUnit(unit)
    && neighbors.has(unit.hex),
  );
}

export function barragePreview(
  state: GameState,
  map: MapDefinition,
  unitIds: string[],
  targetHex: HexId,
  targetType: "combat" | "airbase" | "port" = "combat",
): BarragePreview {
  const target = canonicalHexId(targetHex);
  const ids = [...new Set(unitIds)];
  const units = ids.map(unitId => {
    const unit = state.units.find(candidate => candidate.id === unitId);
    if (!unit) throw new EngineError("UNIT_NOT_FOUND", `unknown unit: ${unitId}`);
    return unit;
  });
  const enemyTargets = combatUnitsInHex(state, target).filter(unit => unit.side !== state.currentSide);
  const re = enemyTargets.reduce((sum, unit) => sum + Math.min(3, effectiveStackPoints(unit)), 0);
  const printedStrength = units.reduce((sum, unit) => sum + Math.max(0, Math.floor(unit.barrage ?? 0)), 0);
  const strength = units.reduce((sum, unit) => sum + strengthFor(state, unit), 0);
  const terrainClass = targetType === "combat" ? combatTerrainClass(map, target) : "-";
  const terrainShift = targetType === "combat" ? (TERRAIN_SHIFT[terrainClass] ?? 0) : 0;
  const reShift = targetType === "combat" ? Math.min(4, Math.floor(re / 2)) : 0;
  const spotter = targetType === "combat" && hasSpotter(state, map, state.currentSide, target);
  const airbase = targetType === "airbase"
    ? state.airbases?.find(base => base.hex === target)
    : undefined;
  const portDefinition = targetType === "port" ? map.hexes[target] : undefined;
  const portOwner = targetType === "port" ? state.portControl?.[target] : undefined;
  const portDamage = targetType === "port" ? (state.portDamage?.[target] ?? 0) : 0;
  const facility = targetType === "airbase"
    ? {
      kind: "airbase" as const,
      side: airbase?.side,
      level: airbase?.level,
    }
    : targetType === "port"
      ? {
        kind: "port" as const,
        side: portOwner,
        capacity: portDefinition?.portCapacity ?? 4,
        damage: portDamage,
      }
      : undefined;
  const baseColumnIndex = targetType === "combat"
    ? barrageColumnIndex(strength)
    : facilityColumnIndex(strength);
  const costT = targetType === "combat"
    ? barrageCostT(strength)
    : FACILITY_COLUMNS[baseColumnIndex].costT;
  const shift = targetType === "combat" ? (spotter ? 0 : -3) + terrainShift + reShift : 0;
  const columnIndex = targetType === "combat"
    ? shiftBarrageColumn(baseColumnIndex, shift)
    : baseColumnIndex;
  const unitHexes = units
    .map(unit => unit.hex)
    .filter((hex): hex is HexId => Boolean(hex));
  const quote = combatSupplyQuote(
    state,
    map,
    state.currentSide,
    costT,
    unitHexes,
  );

  let reason: string | undefined;
  if (!ids.length) reason = "至少选择一门火炮。";
  else if (units.some(unit => unit.side !== state.currentSide)) reason = "只能由当前行动方射击。";
  else if (units.some(unit => !unit.hex)) reason = "火炮必须在地图上。";
  else if (units.some(unit => !isArtillery(unit))) reason = "所选单位没有射击值。";
  else if (units.some(unit => !(unit.barrageRange && unit.barrageRange > 0))) reason = "所选火炮缺少射程数据。";
  else if (units.some(unit => !canBarrageInPhase(state, unit))) {
    reason = state.phase === "movement"
      ? "移动阶段只有海军/空军可以射击（OCS 10.0e）。"
      : state.phase === "reaction"
        ? "反应阶段只有已释放的预备炮兵可以射击。"
        : `当前阶段不能由该炮兵射击（${state.phase}）。`;
  } else if (units.some(unit => usedThisPhase(state, unit.id))) reason = "同一炮兵单位在同一阶段只能射击一次。";
  else if (targetBarragedThisPhase(state, target)) reason = "同一目标格在同一阶段只能被射击一次。";
  else if (units.some(unit => hexDistance(map, unit.hex!, target) > (unit.barrageRange ?? 0))) {
    reason = "目标超出射程。";
  } else if (targetType === "combat" && !enemyTargets.length) reason = "目标格内没有敌方战斗单位。";
  else if (targetType === "airbase" && (!airbase || airbase.side === state.currentSide)) {
    reason = "目标格内没有敌方空军基地。";
  } else if (targetType === "port" && (!portDefinition?.port || portOwner === state.currentSide)) {
    reason = "目标格内没有敌方港口。";
  }
  else if (!quote.enabled || !quote.available) reason = `射击需要 ${costT}T 战斗补给，但可用补给不足。`;
  else if (!quote.options.some(option => option.t >= costT)) {
    reason = `射击需要单堆 ${costT}T 战斗补给（OCS 10.1b），当前没有单堆足够。`;
  }

  return {
    ok: !reason,
    reason,
    phase: state.phase,
    unitIds: ids,
    targetHex: target,
    targetType,
    printedStrength,
    strength,
    spotter,
    terrainClass,
    terrainShift,
    re,
    reShift,
    shift,
    baseColumnIndex,
    baseColumn: targetType === "combat"
      ? BARRAGE_COLUMNS[baseColumnIndex].label
      : FACILITY_COLUMNS[baseColumnIndex].label,
    columnIndex,
    column: targetType === "combat"
      ? BARRAGE_COLUMNS[columnIndex].label
      : FACILITY_COLUMNS[columnIndex].label,
    costT,
    supplyAvailableT: quote.availableT,
    supplyDumps: quote.options,
    targetUnitIds: targetType === "combat" ? enemyTargets.map(unit => unit.id) : [],
    targetSteps: targetType === "combat"
      ? enemyTargets.reduce((sum, unit) => sum + Math.max(0, unit.steps - unit.stepLosses), 0)
      : 0,
    facility,
  };
}

function applyStepLosses(
  state: GameState,
  unitIds: string[],
  points: number,
  events: GameEvent[],
): Array<{ unitId: string; stepLosses: number; steps: number }> {
  const losses: Array<{ unitId: string; stepLosses: number; steps: number }> = [];
  for (let index = 0; index < points; index += 1) {
    const pool = unitIds
      .map(unitId => state.units.find(unit => unit.id === unitId))
      .filter((unit): unit is UnitInstance => Boolean(unit) && unit!.stepLosses < unit!.steps)
      .sort((left, right) =>
        right.steps - right.stepLosses - (left.steps - left.stepLosses)
        || right.actionRating - left.actionRating
        || left.id.localeCompare(right.id));
    const unit = pool[0];
    if (!unit) break;
    unit.stepLosses += 1;
    losses.push({ unitId: unit.id, stepLosses: unit.stepLosses, steps: unit.steps });
    events.push({
      type: "UNIT_STEP_LOSS",
      unitId: unit.id,
      stepLosses: unit.stepLosses,
      steps: unit.steps,
      source: "barrage",
    });
    if (unit.stepLosses >= unit.steps) {
      events.push({ type: "UNIT_REMOVED", unitId: unit.id, hex: unit.hex!, reason: "barrage" });
      state.units = state.units.filter(candidate => candidate.id !== unit.id);
    }
  }
  return losses;
}

function disruptTargets(
  state: GameState,
  unitIds: string[],
  events: GameEvent[],
): string[] {
  const disrupted: string[] = [];
  for (const unitId of unitIds) {
    const unit = state.units.find(candidate => candidate.id === unitId);
    if (!unit || unit.hex === null || unit.disrupted) continue;
    unit.disrupted = true;
    disrupted.push(unit.id);
    events.push({ type: "UNIT_DISRUPTED", unitId: unit.id, hex: unit.hex, reason: "barrage" });
  }
  return disrupted;
}

function resolveCell(
  state: GameState,
  cell: BarrageCell,
  spotter: boolean,
  hedgehogLevel: number,
  fireType: "ground" | "air" | "ship",
  events: GameEvent[],
): { cell: BarrageCell; steps: number } {
  if (cell.kind !== "half") return { cell, steps: cell.kind === "loss" ? cell.steps : 0 };
  // OCS 16.0d/Barrage Table: a bracketed [1/2] is only a regular 1/2 when a
  // ground artillery barrage has a correct spotter and the target is *not*
  // inside a level 3-4 hedgehog. Air/ship fire always treats it as DG.
  if (cell.bracketed && (fireType !== "ground" || !spotter || hedgehogLevel >= 3)) {
    return { cell: { kind: "dg" }, steps: 0 };
  }
  const roll = die(state);
  return roll >= 4 ? { cell: { kind: "loss", steps: 1 }, steps: 1 } : { cell: { kind: "dg" }, steps: 0 };
}

function hedgehogLevel(state: GameState, map: MapDefinition, hex: HexId): number {
  const canonical = canonicalHexId(hex);
  return state.fortLevels?.[canonical] ?? map.hexes[canonical]?.fort ?? 0;
}

function resolveFacilityBarrage(
  state: GameState,
  preview: BarragePreview,
  roll: number,
  events: GameEvent[],
): {
  result: string;
  stepLosses: Array<{ unitId: string; stepLosses: number; steps: number }>;
} {
  const token = facilityBarrageToken(preview.strength, roll);
  const hex = preview.targetHex;
  const stepLosses: Array<{ unitId: string; stepLosses: number; steps: number }> = [];
  if (preview.targetType === "airbase") {
    const base = state.airbases?.find(candidate => candidate.hex === hex);
    if (!base) return { result: "no airbase", stepLosses };
    const fromLevel = base.level;
    if (token.hits > 0) {
      base.level = Math.max(1, base.level - token.hits);
      events.push({
        type: "AIRBASE_DAMAGED",
        hex,
        side: base.side,
        fromLevel,
        toLevel: base.level,
        hits: token.hits,
      });
    }
    if (token.check !== null) {
      for (const aircraft of state.units.filter(unit =>
        unit.side === base.side
        && (unit.baseHex === hex || unit.hex === hex)
        && unit.type === "aircraft")) {
        if (die(state) < token.check) continue;
        aircraft.stepLosses += 1;
        stepLosses.push({
          unitId: aircraft.id,
          stepLosses: aircraft.stepLosses,
          steps: aircraft.steps,
        });
        events.push({
          type: "UNIT_STEP_LOSS",
          unitId: aircraft.id,
          stepLosses: aircraft.stepLosses,
          steps: aircraft.steps,
          source: "barrage",
        });
        if (aircraft.stepLosses >= aircraft.steps) {
          events.push({
            type: "UNIT_REMOVED",
            unitId: aircraft.id,
            hex: aircraft.hex ?? hex,
            reason: "barrage",
          });
          state.units = state.units.filter(unit => unit.id !== aircraft.id);
        }
      }
    }
    const parts = [`${token.hits ? `${token.hits} hit(s)` : "-"} → level ${base.level}`];
    if (token.star) parts.push("*");
    return { result: parts.join(" "), stepLosses };
  }

  const definition = state.portDamage ?? {};
  const fromDamage = definition[hex] ?? 0;
  const toDamage = Math.min(4, fromDamage + token.hits);
  state.portDamage = { ...definition, [hex]: toDamage };
  if (token.hits > 0) {
    const capacity = preview.facility?.capacity ?? 4;
    events.push({
      type: "PORT_DAMAGED",
      hex,
      side: preview.facility?.side ?? state.currentSide,
      fromDamage,
      toDamage,
      capacity,
    });
  }
  return {
    result: `${token.hits ? `${token.hits} hit(s)` : "-"} → port damage ${toDamage}/4`,
    stepLosses,
  };
}

export function resolveBarrage(
  state: GameState,
  map: MapDefinition,
  action: Extract<GameAction, { type: "BARRAGE" }>,
  events: GameEvent[],
): void {
  const targetType = action.targetType ?? "combat";
  const preview = barragePreview(state, map, action.unitIds, action.targetHex, targetType);
  if (!preview.ok) throw new EngineError("BARRAGE_ILLEGAL", preview.reason ?? "barrage is not legal");
  const facilityAttack = targetType !== "combat";
  if (action.roll !== undefined) {
    const valid = facilityAttack
      ? Number.isInteger(action.roll) && action.roll >= 1 && action.roll <= 6
      : Number.isInteger(action.roll) && action.roll >= 2 && action.roll <= 12;
    if (!valid) {
      throw new EngineError(
        "INVALID_DICE",
        facilityAttack ? "facility barrage roll must be 1..6" : "barrage roll must be 2..12",
      );
    }
  }
  const roll = action.roll ?? (facilityAttack ? die(state) : die(state) + die(state));
  const paymentLines: Array<{ dump: SupplyDump; t: number }> = [];
  if (action.supplyDumpId) {
    const option = preview.supplyDumps.find(candidate => candidate.dumpId === action.supplyDumpId);
    if (!option) throw new EngineError("NO_COMBAT_SUPPLY", "no reachable supply dump can pay for this barrage");
    if (option.t < preview.costT) {
      throw new EngineError(
        "INSUFFICIENT_SUPPLY",
        `${option.dumpId} has ${option.t}T but ${preview.costT}T are required (OCS 10.1b)`,
      );
    }
    paymentLines.push({ dump: state.supplyDumps.find(candidate => candidate.id === option.dumpId)!, t: preview.costT });
  } else {
    // OCS 10.1b: a barrage's combat supply must come from one HQ or one dump.
    const option = [...preview.supplyDumps]
      .filter(candidate => candidate.t >= preview.costT)
      .sort((left, right) => right.t - left.t || left.reachCost - right.reachCost)[0];
    if (!option) {
      throw new EngineError(
        "NO_COMBAT_SUPPLY",
        `barrage needs ${preview.costT}T from a single dump (OCS 10.1b)`,
      );
    }
    paymentLines.push({ dump: state.supplyDumps.find(candidate => candidate.id === option.dumpId)!, t: preview.costT });
  }
  const paidDumpIds: string[] = [];
  for (const line of paymentLines) {
    const dump = line.dump;
    dump.t -= line.t;
    paidDumpIds.push(dump.id);
    if (dump.t <= 0) {
      state.supplyDumps = state.supplyDumps.filter(candidate => candidate.id !== dump.id);
      events.push({ type: "SUPPLY_DUMP_EMPTY", side: dump.side, dumpId: dump.id, hex: dump.hex });
    }
  }

  const targetUnitIds = [...preview.targetUnitIds];
  let result = "";
  let stepLosses: Array<{ unitId: string; stepLosses: number; steps: number }> = [];
  let dgUnitIds: string[] = [];
  if (facilityAttack) {
    const resolved = resolveFacilityBarrage(state, preview, roll, events);
    result = resolved.result;
    stepLosses = resolved.stepLosses;
  } else {
    const rawCell = barrageCell(roll, preview.columnIndex);
    const resolved = resolveCell(
      state,
      rawCell,
      preview.spotter,
      hedgehogLevel(state, map, preview.targetHex),
      "ground",
      events,
    );
    stepLosses = resolved.steps > 0
      ? applyStepLosses(state, targetUnitIds, resolved.steps, events)
      : [];
    dgUnitIds = resolved.cell.kind === "dg" || resolved.cell.kind === "loss"
      ? disruptTargets(state, targetUnitIds, events)
      : [];
    result = describeBarrageCell(resolved.cell);
  }

  const record: BarrageRecord = {
    id: `barrage-${(state.barrages?.length ?? 0) + 1}`,
    side: state.currentSide,
    turn: state.turn,
    phase: state.phase,
    unitIds: preview.unitIds,
    targetHex: preview.targetHex,
    strength: preview.strength,
    column: preview.column,
    columnIndex: preview.columnIndex,
    roll,
    result,
    spotter: preview.spotter,
    shift: preview.shift,
    supplyCostT: preview.costT,
    supplyDumpId: paidDumpIds[0] ?? null,
    supplyDumpIds: paidDumpIds,
    targetType,
  };
  state.barrages = [...(state.barrages ?? []), record];

  events.push({
    type: "BARRAGE_RESOLVED",
    side: record.side,
    unitIds: record.unitIds,
    targetHex: record.targetHex,
    strength: record.strength,
    column: record.column,
    columnIndex: record.columnIndex,
    roll,
    result: record.result,
    spotter: record.spotter,
    shift: record.shift,
    dgUnitIds,
    stepLosses,
    supplyCostT: preview.costT,
    supplyDumpId: paidDumpIds[0] ?? null,
    supplyDumpIds: paidDumpIds,
    targetType,
  });
}
