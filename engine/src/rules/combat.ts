import type {
  CombatDeclaration,
  GameAction,
  GameEvent,
  GameState,
  HexId,
  MapDefinition,
  PendingCombat,
  RetreatPath,
  Side,
  SupplyAllocation,
  UnitInstance,
} from "../types.ts";
import { EngineError } from "../types.ts";
import {
  adjacentHexes,
  canonicalHexId,
  getHexDefinition,
  hexDistance,
  unitsInHex,
} from "../hex-model.ts";
import { baseTerrainKey, combatMultiplier, combatTerrainClass, entryCost } from "./terrain.ts";
import {
  canGroundAttackInPhase,
  canOverrunInPhase,
  faceMovementAllowance,
  movementTypeForMode,
} from "./turn-manager.ts";
import { reachableHexes } from "./movement.ts";
import { isEnemyZOCAt } from "./zoc.ts";
import { bridgeHexesForSide } from "./engineering.ts";
import { oppositeSide } from "./sides.ts";
import { fortLevel } from "./campaign.ts";
import { combatSupplyQuote, payCombatSupply, type CombatSupplyQuote } from "./supply.ts";
import {
  chooseCombatColumn,
  combatColumns,
  combatResult,
  combatRowIndex,
  type CombatResultParts,
  type CombatTerrainClass,
} from "./combat-table.ts";
import { die, rollTwo } from "./rng.ts";
import {
  effectiveStackPoints,
  isGroundAttacker,
  isGroundCombatUnit,
} from "./unit-values.ts";

export interface ResolvedDice {
  surprise: [number, number];
  shift: number;
  combat: [number, number];
}

type DiceRequest = { surprise?: [number, number]; shift?: number; combat?: [number, number] };
type AdvanceMode = "none" | "auto" | "ask";

const MAX_RETREAT_OPTIONS = 24;

function assertUnique<T>(values: T[], code: string, label: string): void {
  const seen = new Set<T>();
  for (const value of values) {
    if (seen.has(value)) throw new EngineError(code, `duplicate ${label}: ${String(value)}`);
    seen.add(value);
  }
}

function findUnit(state: GameState, unitId: string): UnitInstance {
  const unit = state.units.find(candidate => candidate.id === unitId);
  if (!unit) throw new EngineError("UNIT_NOT_FOUND", `unknown unit: ${unitId}`);
  return unit;
}

function maybeUnit(state: GameState, unitId: string): UnitInstance | undefined {
  return state.units.find(candidate => candidate.id === unitId);
}

function isCombatUnit(unit: UnitInstance): boolean {
  return isGroundCombatUnit(unit);
}

function isArtilleryUnit(unit: UnitInstance): boolean {
  return unit.type !== "armor"
    && unit.type !== "mech"
    && unit.type !== "headquarters"
    && (unit.barrage ?? 0) > 0
    && (unit.symbol === undefined || /art|artillery|rocket|mortar/i.test(unit.symbol));
}

/**
 * TTW 4.4: mountain units add their printed bonus to the Action Rating when
 * attacking or defending in a mountain hex.
 */
export function combatActionRating(
  state: GameState,
  map: MapDefinition,
  unit: UnitInstance,
  hex: HexId,
): number {
  const bonus = state.titleRules?.combat.mountainArBonus ?? 0;
  const mountain = bonus > 0
    && unit.symbol === "mountain"
    && baseTerrainKey(getHexDefinition(map, hex), map.tec) === "mountain";
  return unit.actionRating + (mountain ? bonus : 0) - (unit.disrupted ? 1 : 0);
}

function activeFace(unit: UnitInstance): "combat" | "movement" {
  if (unit.mode === "reserve") return unit.reserveFace ?? "combat";
  return unit.mode;
}

function proportionalStepFactor(unit: UnitInstance, state: GameState): number | null {
  if (!state.titleRules?.optionalRules.proportionalCombat || unit.steps <= 1) return null;
  const currentSteps = Math.max(0, unit.steps - unit.stepLosses);
  return currentSteps / unit.steps;
}

function attackStrengthForSupply(unit: UnitInstance, state: GameState): number {
  const base = activeFace(unit) === "movement" && unit.moveModeAttack !== undefined
    ? unit.moveModeAttack
    : unit.attack;
  let value = Math.abs(base);
  const stepFactor = proportionalStepFactor(unit, state);
  if (stepFactor !== null) value *= stepFactor;
  else if (unit.stepLosses > 0) value /= 2;
  if (unit.disrupted) value /= 2;
  if (!unit.supplied) value /= 2;
  return value;
}

function effectiveAttack(unit: UnitInstance, hasCombatSupply: boolean, state: GameState): number {
  if (!hasCombatSupply) return 0;
  return attackStrengthForSupply(unit, state);
}

function effectiveDefense(unit: UnitInstance, hasCombatSupply: boolean, state: GameState): number {
  // OCS 13.1c: an HQ uses 5 on its combat face and 1 on its movement face.
  // OCS 13.4b: artillery units defend with 1.
  const base = unit.type === "headquarters"
    ? (activeFace(unit) === "movement" ? 1 : 5)
    : isArtilleryUnit(unit)
      ? (state.titleRules?.combat.artilleryDefenseFromRe && unit.steps > 1
        ? effectiveStackPoints(unit)
        : 1)
      : activeFace(unit) === "movement" && unit.moveModeDefense !== undefined
        ? unit.moveModeDefense
        : unit.defense;
  let value = Math.abs(base);
  const stepFactor = proportionalStepFactor(unit, state);
  if (stepFactor !== null) value *= stepFactor;
  if (unit.disrupted) value /= 2;
  if (unit.mode === "reserve") value /= 2;
  if (!unit.supplied) value /= hasCombatSupply ? 2 : 4;
  else if (!hasCombatSupply) value /= 2;
  else if (stepFactor === null && unit.stepLosses >= Math.ceil(unit.steps / 2)) value /= 2;
  return value;
}

export function terrainCombatClass(map: MapDefinition, hex: HexId): CombatTerrainClass {
  return combatTerrainClass(map, hex);
}

/** OCS 9.4b/c: defender chooses the hex/hexside terrain used for the battle. */
function chosenTerrainHex(
  map: MapDefinition,
  defenderHex: HexId,
  requested: HexId | undefined,
): HexId {
  const target = canonicalHexId(defenderHex);
  if (!requested) return target;
  const chosen = canonicalHexId(requested);
  if (chosen !== target && !adjacentHexes(map, target).includes(chosen)) {
    throw new EngineError(
      "INVALID_TERRAIN_HEX",
      "defender terrain must be the defender hex or an adjacent hex/hexside",
    );
  }
  if (!map.hexes[chosen]) {
    throw new EngineError("INVALID_TERRAIN_HEX", `${chosen} is not on the map`);
  }
  return chosen;
}

function attackerTerrainChoice(
  map: MapDefinition,
  defenderHex: HexId,
  sourceHexes: HexId[],
  requested: Record<HexId, HexId> | undefined,
): Record<HexId, HexId> {
  const target = canonicalHexId(defenderHex);
  const sources = new Set(sourceHexes.map(hex => canonicalHexId(hex)));
  const choices: Record<HexId, HexId> = {};
  for (const source of sources) choices[source] = target;
  if (!requested) return choices;
  for (const [rawSource, rawTerrain] of Object.entries(requested)) {
    const source = canonicalHexId(rawSource);
    if (!sources.has(source)) {
      throw new EngineError(
        "INVALID_TERRAIN_HEX",
        `${source} is not an attacking source hex in this combat`,
      );
    }
    choices[source] = chosenTerrainHex(map, target, rawTerrain);
  }
  return choices;
}

/**
 * OCS 9.4e: armor/mech terrain x2 is reduced to x1.5 when the defender hex
 * contains an equal or higher AT level. Light AT affects mech only; heavy AT
 * affects both armor and mech.
 */
function unitAntiTankLevel(unit: UnitInstance): 0 | 1 | 2 {
  const printed = unit.antiTank;
  if (printed === "heavy") return 2;
  if (printed === "light") return 1;
  if (typeof printed === "number" && Number.isFinite(printed)) {
    return printed >= 2 ? 2 : printed >= 1 ? 1 : 0;
  }
  if (unit.type === "armor") return 2;
  if (unit.symbol === "antitank" || unit.symbol === "aa") return 2;
  if (unit.type === "mech" && unit.symbol === "tank") return 2;
  if (unit.type === "mech" && (unit.symbol === "recon" || unit.symbol === "armored-infantry")) {
    return 1;
  }
  return 0;
}

function antiTankLevelAt(
  state: GameState,
  map: MapDefinition,
  defenderHex: HexId,
): 0 | 1 | 2 {
  if (state.titleRules?.combat.antiTank === false) return 0;
  const target = canonicalHexId(defenderHex);
  if (fortLevel(state, map, target) > 0) return 2;
  let level: 0 | 1 | 2 = 0;
  for (const unit of state.units) {
    if (unit.hex !== target || !isGroundCombatUnit(unit)) continue;
    const candidate = unitAntiTankLevel(unit);
    if (candidate === 2) return 2;
    if (candidate === 1) level = 1;
  }
  return level;
}

function terrainMultiplierForAttacker(
  map: MapDefinition,
  terrainHex: HexId,
  unit: UnitInstance,
  antiTankLevel: 0 | 1 | 2,
): number {
  const unitClass = unitCombatClass(unit);
  const base = combatMultiplier(map, terrainHex, unitClass, true);
  if (Math.abs(base - 2) > 1e-9) return base;
  if (antiTankLevel === 2) return 1.5;
  if (antiTankLevel === 1 && unitClass === "mech") return 1.5;
  return base;
}

function unitCombatClass(unit: UnitInstance): "armor" | "mech" | "other" {
  if (unit.type === "armor") return "armor";
  if (unit.type === "mech") return "mech";
  return "other";
}

function attackerStrength(
  state: GameState,
  map: MapDefinition,
  unitIds: string[],
  defenderHex: HexId,
  hasCombatSupply: boolean,
  terrainHex: HexId = defenderHex,
  terrainHexes?: Record<HexId, HexId>,
): number {
  const antiTankLevel = antiTankLevelAt(state, map, defenderHex);
  return unitIds.reduce((sum, unitId) => {
    const unit = findUnit(state, unitId);
    const source = unit.hex ? canonicalHexId(unit.hex) : defenderHex;
    const chosenTerrain = terrainHexes?.[source] ?? terrainHex;
    return sum + effectiveAttack(unit, hasCombatSupply, state)
      * terrainMultiplierForAttacker(map, chosenTerrain, unit, antiTankLevel);
  }, 0);
}

function defenderStrength(
  state: GameState,
  map: MapDefinition,
  hex: HexId,
  hasCombatSupply: boolean,
  terrainHex: HexId = hex,
): number {
  return state.units
    .filter(unit => unit.hex === hex && isCombatUnit(unit))
    .reduce((sum, unit) => sum + effectiveDefense(unit, hasCombatSupply, state) * combatMultiplier(map, terrainHex, unitCombatClass(unit), false), 0);
}

function stackPointsAt(state: GameState, hex: HexId, exclude: Set<string> = new Set()): number {
  return state.units
    .filter(unit => unit.hex === hex && !exclude.has(unit.id))
    .reduce((sum, unit) => sum + effectiveStackPoints(unit), 0);
}

function enemyHexesAtStart(state: GameState, side: Side): HexId[] {
  return [...new Set(state.units
    .filter(unit => unit.side !== side && unit.hex)
    .map(unit => unit.hex!))];
}

/**
 * OCS 9.12f is side-relative. A retreat may not pass through a hex that was
 * occupied by an *enemy of the retreating side* when combat began. The
 * declaration stores the attacker's view, so the defender needs its own list
 * (the attacker start hexes) rather than reusing the attacker's forbidden set.
 */
function retreatForbiddenHexes(combat: CombatDeclaration, side: Side): HexId[] {
  if (side === combat.side) return combat.enemyHexesAtStart ?? [];
  return combat.defenderEnemyHexesAtStart ?? combat.enemyHexesAtStart ?? [];
}

function dumpsEnabled(state: GameState): boolean {
  return state.supplyDumps.length > 0;
}

/** OCS 12.4: attacker pays 1T per attacking step (current steps after losses). */
function attackerCombatSupplyCost(state: GameState, unitIds: string[]): number {
  const units = unitIds
    .map(unitId => maybeUnit(state, unitId))
    .filter((unit): unit is UnitInstance => Boolean(unit));
  const total = units.reduce((sum, unit) => {
    return sum + Math.max(0, unit.steps - (unit.stepLosses || 0));
  }, 0);
  if (total <= 0) return 0;
  const independentOnly = units.length > 0 && units.every(unit => !unit.formation);
  const multiplier = state.titleRules?.optionalRules.independentUnits && independentOnly ? 2 : 1;
  return Math.ceil(total * multiplier - 1e-9);
}

/** OCS 12.4: defender pays 2T per battle, or 1T when the force is at most 1 RE. */
function defenderCombatSupplyCost(state: GameState, hex: HexId): number {
  const re = state.units
    .filter(unit => unit.hex === hex && isCombatUnit(unit))
    .reduce((sum, unit) => sum + effectiveStackPoints(unit), 0);
  return re <= 1 ? 1 : 2;
}

interface CombatSupplyReservation {
  attacker: { enabled: boolean; paid: boolean; costT: number; dumpId: string | null; dumpIds: string[] };
  defender: { enabled: boolean; paid: boolean; costT: number; dumpId: string | null; dumpIds: string[] };
  attackerHas: boolean;
  defenderHas: boolean;
  attackerInternalStock?: { used: boolean; unitIds: string[]; costT: number };
  defenderInternalStock?: { used: boolean; unitIds: string[]; costT: number };
}

function currentSteps(unit: UnitInstance): number {
  return Math.max(0, unit.steps - (unit.stepLosses || 0));
}

function internalStockAfterUse(unit: UnitInstance): "low" | "exhausted" | null {
  if (unit.internalStock === "exhausted") return null;
  return unit.internalStock === "low" ? "exhausted" : "low";
}

function useInternalStock(
  state: GameState,
  units: UnitInstance[],
  role: "attacker" | "defender",
  combatId: string,
  costT: number,
  events: GameEvent[],
): { used: boolean; unitIds: string[]; costT: number } {
  if (!units.length) return { used: false, unitIds: [], costT: 0 };
  const levels: Record<string, "low" | "exhausted"> = {};
  for (const unit of units) {
    const next = internalStockAfterUse(unit);
    if (!next) {
      throw new EngineError(
        "INTERNAL_STOCK_EXHAUSTED",
        `${unit.id} has no internal stocks left (OCS 12.10b)`,
      );
    }
    unit.internalStock = next;
    levels[unit.id] = next;
  }
  events.push({
    type: "INTERNAL_STOCK_USED",
    side: units[0].side,
    role,
    combatId,
    unitIds: units.map(unit => unit.id),
    levels,
    costT,
  });
  return { used: true, unitIds: units.map(unit => unit.id), costT };
}

function planAttackerSupply(
  units: UnitInstance[],
  availableT: number,
  useInternal: boolean,
): { spUnits: UnitInstance[]; spCostT: number; internalUnits: UnitInstance[] } {
  const total = units.reduce((sum, unit) => sum + currentSteps(unit), 0);
  if (!useInternal) {
    return { spUnits: units, spCostT: total, internalUnits: [] };
  }
  if (availableT >= total) {
    throw new EngineError(
      "SP_AVAILABLE_USE_SP",
      "internal stocks may be used only when concrete supply cannot cover the combat (OCS 12.10a)",
    );
  }
  let budget = availableT;
  const spUnits: UnitInstance[] = [];
  const internalUnits: UnitInstance[] = [];
  for (const unit of units) {
    const cost = currentSteps(unit);
    if (cost <= 0) continue;
    if (cost <= budget) {
      spUnits.push(unit);
      budget -= cost;
      continue;
    }
    if (!internalStockAfterUse(unit)) {
      throw new EngineError(
        "NO_COMBAT_SUPPLY",
        `${unit.id} cannot draw SP and has no internal stocks left (OCS 12.10)`,
      );
    }
    internalUnits.push(unit);
  }
  return {
    spUnits,
    spCostT: spUnits.reduce((sum, unit) => sum + currentSteps(unit), 0),
    internalUnits,
  };
}

function reserveCombatSupply(
  state: GameState,
  map: MapDefinition,
  combatId: string,
  attackers: UnitInstance[],
  defenders: UnitInstance[],
  events: GameEvent[],
  preferred: {
    attackerDumpId?: string;
    defenderDumpId?: string;
    attackerAllocations?: SupplyAllocation[];
    defenderAllocations?: SupplyAllocation[];
    attackerUseInternalStock?: boolean;
    defenderUseInternalStock?: boolean;
    defenderRefusesSupply?: boolean;
  } = {},
): CombatSupplyReservation {
  const attackerSide = attackers[0].side;
  const defenderSide = defenders[0].side;
  const attackerHexes = [...new Set(attackers.map(unit => unit.hex!).filter(Boolean))];
  const defenderHexes = [...new Set(defenders.map(unit => unit.hex!).filter(Boolean))];
  const independentAttack = attackers.length > 0 && attackers.every(unit => !unit.formation);
  if (state.titleRules?.optionalRules.independentUnits
    && independentAttack
    && preferred.attackerUseInternalStock) {
    throw new EngineError(
      "INDEPENDENT_NO_INTERNAL_STOCK",
      "independent units attacking without a divisional unit may not use internal stocks (OCS 21.3)",
    );
  }
  if (preferred.defenderRefusesSupply && preferred.defenderUseInternalStock) {
    throw new EngineError(
      "SUPPLY_CHOICE_CONFLICT",
      "the defender cannot decline combat supply and use internal stocks at the same time",
    );
  }
  const attackerCost = attackerCombatSupplyCost(state, attackers.map(unit => unit.id));
  const defenderCost = defenderCombatSupplyCost(state, defenders[0].hex!);
  const attackerQuote = combatSupplyQuote(
    state,
    map,
    attackerSide,
    attackerCost,
    attackerHexes,
    preferred.attackerDumpId,
  );
  const defenderQuote = combatSupplyQuote(
    state,
    map,
    defenderSide,
    defenderCost,
    defenderHexes,
    preferred.defenderDumpId,
  );

  let attackerPayment = {
    enabled: attackerQuote.enabled || Boolean(preferred.attackerUseInternalStock),
    paid: false,
    costT: 0,
    dumpId: null as string | null,
    dumpIds: [] as string[],
  };
  let attackerInternalStock: { used: boolean; unitIds: string[]; costT: number } | undefined;
  if (attackerCost <= 0) {
    attackerPayment = { ...attackerPayment, paid: true };
  } else if (preferred.attackerUseInternalStock) {
    const plan = planAttackerSupply(attackers, attackerQuote.availableT, true);
    let spDumpId: string | null = null;
    let spDumpIds: string[] = [];
    if (plan.spCostT > 0) {
      const payment = payCombatSupply(
        state,
        map,
        attackerSide,
        plan.spCostT,
        attackerHexes,
        plan.spUnits.map(unit => unit.id),
        "attacker",
        combatId,
        events,
        preferred.attackerDumpId,
        preferred.attackerAllocations,
      );
      spDumpId = payment.dumpId;
      spDumpIds = payment.dumpIds;
    }
    if (plan.internalUnits.length) {
      attackerInternalStock = useInternalStock(
        state,
        plan.internalUnits,
        "attacker",
        combatId,
        plan.internalUnits.reduce((sum, unit) => sum + currentSteps(unit), 0),
        events,
      );
    }
    const covered = plan.spCostT + (attackerInternalStock?.costT ?? 0);
    attackerPayment = {
      enabled: true,
      paid: covered >= attackerCost,
      costT: covered,
      dumpId: spDumpId,
      dumpIds: spDumpIds,
    };
  } else if (attackerQuote.enabled) {
    const payment = payCombatSupply(
      state,
      map,
      attackerSide,
      attackerCost,
      attackerHexes,
      attackers.map(unit => unit.id),
      "attacker",
      combatId,
      events,
      preferred.attackerDumpId,
      preferred.attackerAllocations,
    );
    attackerPayment = {
      enabled: payment.enabled,
      paid: payment.paid,
      costT: payment.costT,
      dumpId: payment.dumpId,
      dumpIds: payment.dumpIds,
    };
  }

  let defenderPayment = {
    enabled: defenderQuote.enabled || Boolean(preferred.defenderUseInternalStock),
    paid: false,
    costT: 0,
    dumpId: null as string | null,
    dumpIds: [] as string[],
  };
  let defenderInternalStock: { used: boolean; unitIds: string[]; costT: number } | undefined;
  if (defenderCost <= 0) {
    defenderPayment = { ...defenderPayment, paid: true };
  } else if (preferred.defenderRefusesSupply) {
    // OCS 12.4: the defender may choose to fight without combat supply before
    // the dice are rolled. Supplied defenders then defend at half strength.
    defenderPayment = {
      enabled: false,
      paid: false,
      costT: 0,
      dumpId: null,
      dumpIds: [],
    };
    events.push({
      type: "COMBAT_SUPPLY_DECLINED",
      side: defenderSide,
      combatId,
      role: "defender",
    });
  } else if (preferred.defenderUseInternalStock) {
    if (defenderQuote.availableT >= defenderCost) {
      throw new EngineError(
        "SP_AVAILABLE_USE_SP",
        "internal stocks may be used only when concrete supply cannot cover the combat (OCS 12.10a)",
      );
    }
    const holder = defenders.find(unit => internalStockAfterUse(unit));
    if (!holder) {
      throw new EngineError(
        "NO_COMBAT_SUPPLY",
        "defenders cannot draw SP and have no internal stocks left (OCS 12.10)",
      );
    }
    defenderInternalStock = useInternalStock(
      state,
      [holder],
      "defender",
      combatId,
      defenderCost,
      events,
    );
    defenderPayment = {
      enabled: true,
      paid: true,
      costT: defenderCost,
      dumpId: null,
      dumpIds: [],
    };
  } else if (defenderQuote.enabled && defenderQuote.available && defenderQuote.options.length > 0) {
    const payment = payCombatSupply(
      state,
      map,
      defenderSide,
      defenderCost,
      defenderHexes,
      defenders.map(unit => unit.id),
      "defender",
      combatId,
      events,
      preferred.defenderDumpId,
      preferred.defenderAllocations,
    );
    defenderPayment = {
      enabled: payment.enabled,
      paid: payment.paid,
      costT: payment.costT,
      dumpId: payment.dumpId,
      dumpIds: payment.dumpIds,
    };
  }

  return {
    attacker: attackerPayment,
    defender: defenderPayment,
    attackerHas: attackerInternalStock?.used
      ? attackerPayment.paid
      : attackerQuote.enabled
        ? attackerPayment.paid
        : attackers.every(unit => unit.supplied),
    // With no paid combat supply, supplied defenders fight at half and
    // out-of-supply defenders at one quarter (OCS 9.5a / 12.8d).
    defenderHas: preferred.defenderRefusesSupply
      ? false
      : defenderInternalStock?.used
        ? defenderPayment.paid
        : defenderQuote.enabled
          ? defenderPayment.paid
          : defenders.every(unit => unit.supplied),
    attackerInternalStock,
    defenderInternalStock,
  };
}

/**
 * OCS 21.8b: an attack against an empty hex pays normal attacker combat
 * supply, but there is no defender payment and no combat dice.
 */
function payEmptyHexAttackSupply(
  state: GameState,
  map: MapDefinition,
  combatId: string,
  attackers: UnitInstance[],
  events: GameEvent[],
  preferred: {
    attackerDumpId?: string;
    attackerAllocations?: SupplyAllocation[];
    attackerUseInternalStock?: boolean;
  },
): { costT: number; paidT: number; dumpIds: string[] } {
  const side = attackers[0].side;
  const costT = attackerCombatSupplyCost(state, attackers.map(unit => unit.id));
  if (costT <= 0) return { costT: 0, paidT: 0, dumpIds: [] };
  const hexes = [...new Set(attackers.map(unit => unit.hex!).filter(Boolean))];
  const quote = combatSupplyQuote(state, map, side, costT, hexes, preferred.attackerDumpId);
  const independentOnly = attackers.every(unit => !unit.formation);
  if (preferred.attackerUseInternalStock
    && state.titleRules?.optionalRules.independentUnits
    && independentOnly) {
    throw new EngineError(
      "INDEPENDENT_NO_INTERNAL_STOCK",
      "independent units attacking without a divisional unit may not use internal stocks (OCS 21.3)",
    );
  }
  if (preferred.attackerUseInternalStock) {
    const plan = planAttackerSupply(attackers, quote.availableT, true);
    let paidT = 0;
    let dumpIds: string[] = [];
    if (plan.spCostT > 0) {
      const payment = payCombatSupply(
        state,
        map,
        side,
        plan.spCostT,
        hexes,
        plan.spUnits.map(unit => unit.id),
        "attacker",
        combatId,
        events,
        preferred.attackerDumpId,
        preferred.attackerAllocations,
      );
      paidT += payment.costT;
      dumpIds = payment.dumpIds;
    }
    if (plan.internalUnits.length) {
      const stock = useInternalStock(
        state,
        plan.internalUnits,
        "attacker",
        combatId,
        plan.internalUnits.reduce((sum, unit) => sum + currentSteps(unit), 0),
        events,
      );
      paidT += stock.costT;
    }
    if (paidT < costT) {
      throw new EngineError("NO_COMBAT_SUPPLY", "empty-hex attack supply is short (OCS 21.8b)");
    }
    return { costT, paidT, dumpIds };
  }
  if (quote.enabled) {
    if (!quote.available) {
      throw new EngineError(
        "NO_COMBAT_SUPPLY",
        `${side} has ${quote.availableT}T of reachable SP but the empty-hex attack needs ${costT}T`,
      );
    }
    const payment = payCombatSupply(
      state,
      map,
      side,
      costT,
      hexes,
      attackers.map(unit => unit.id),
      "attacker",
      combatId,
      events,
      preferred.attackerDumpId,
      preferred.attackerAllocations,
    );
    if (!payment.paid) {
      throw new EngineError("NO_COMBAT_SUPPLY", "the empty-hex attack could not be supplied (OCS 21.8b)");
    }
    return { costT, paidT: payment.costT, dumpIds: payment.dumpIds };
  }
  if (!attackers.every(unit => unit.supplied)) {
    throw new EngineError("OUT_OF_SUPPLY", "out-of-supply units cannot attack an empty hex (OCS 21.8b)");
  }
  return { costT, paidT: 0, dumpIds: [] };
}

export interface CombatSupplyPreview {
  attacker: {
    side: Side;
    costT: number;
    quote: CombatSupplyQuote;
    internalStock: {
      availableUnitIds: string[];
      exhaustedUnitIds: string[];
      levelByUnit: Record<string, "fresh" | "low" | "exhausted">;
    };
  };
  defender: {
    side: Side;
    costT: number;
    quote: CombatSupplyQuote;
    internalStock: {
      availableUnitIds: string[];
      exhaustedUnitIds: string[];
      levelByUnit: Record<string, "fresh" | "low" | "exhausted">;
    };
  };
}

function internalStockPreview(units: UnitInstance[]): CombatSupplyPreview["attacker"]["internalStock"] {
  const levelByUnit: Record<string, "fresh" | "low" | "exhausted"> = {};
  for (const unit of units) {
    levelByUnit[unit.id] = unit.internalStock === "low"
      ? "low"
      : unit.internalStock === "exhausted"
        ? "exhausted"
        : "fresh";
  }
  return {
    availableUnitIds: units.filter(unit => internalStockAfterUse(unit)).map(unit => unit.id),
    exhaustedUnitIds: units.filter(unit => !internalStockAfterUse(unit)).map(unit => unit.id),
    levelByUnit,
  };
}

/** Read-only preview used by the attack-prep sidebar (OCS 12.4). */
export function combatSupplyPreview(
  state: GameState,
  map: MapDefinition,
  attackerUnitIds: string[],
  defenderHex: HexId,
): CombatSupplyPreview {
  const attackers = attackerUnitIds
    .map(unitId => maybeUnit(state, unitId))
    .filter((unit): unit is UnitInstance => Boolean(unit));
  if (!attackers.length) throw new EngineError("NO_ATTACKERS", "at least one attacking unit is required");
  const target = canonicalHexId(defenderHex);
  const defenderSide = oppositeSide(state, attackers[0].side);
  const defenders = state.units.filter(unit =>
    unit.hex === target && unit.side === defenderSide && isCombatUnit(unit),
  );
  const attackerCost = attackerCombatSupplyCost(state, attackers.map(unit => unit.id));
  const defenderCost = defenderCombatSupplyCost(state, target);
  return {
    attacker: {
      side: attackers[0].side,
      costT: attackerCost,
      quote: combatSupplyQuote(
        state,
        map,
        attackers[0].side,
        attackerCost,
        [...new Set(attackers.map(unit => unit.hex!).filter(Boolean))],
      ),
      internalStock: internalStockPreview(attackers),
    },
    defender: {
      side: defenderSide,
      costT: defenderCost,
      quote: combatSupplyQuote(
        state,
        map,
        defenderSide,
        defenderCost,
        [target],
      ),
      internalStock: internalStockPreview(defenders),
    },
  };
}

export interface CombatTargetInfo {
  hex: HexId;
  defenderUnitIds: string[];
  defenderStrength: number;
  terrainClass: CombatTerrainClass;
  declared: boolean;
}

/** Return the legal enemy-occupied adjacent targets for one unit. */
export function combatTargets(state: GameState, map: MapDefinition, unitId: string): CombatTargetInfo[] {
  const unit = findUnit(state, unitId);
  if (!unit.hex
    || unit.side !== state.currentSide
    || !isGroundAttacker(unit)
    || unit.attack < 0
    || !canGroundAttackInPhase(state, unit)
    || (!unit.supplied && !dumpsEnabled(state))) {
    return [];
  }
  const targets: CombatTargetInfo[] = [];
  for (const hex of adjacentHexes(map, unit.hex)) {
    const defenders = state.units.filter(candidate =>
      candidate.hex === hex && candidate.side !== state.currentSide && isCombatUnit(candidate),
    );
    if (!defenders.length || defenders.some(candidate => candidate.side !== defenders[0].side)) continue;
    targets.push({
      hex: hex,
      defenderUnitIds: defenders.map(candidate => candidate.id),
      defenderStrength: defenderStrength(state, map, hex, dumpsEnabled(state)),
      terrainClass: terrainCombatClass(map, hex),
      declared: state.combats.some(combat =>
        combat.phase === state.phase && combat.status === "declared" && combat.defenderHex === hex),
    });
  }
  return targets.sort((left, right) => left.hex.localeCompare(right.hex, undefined, { numeric: true }));
}

export interface CombatCandidate {
  attackerUnitIds: string[];
  defenderHex: HexId;
  defenderUnitIds: string[];
  attackerStrength: number;
  defenderStrength: number;
  terrainClass: CombatTerrainClass;
}

/** Build one legal mass-attack declaration per adjacent enemy stack. */
export function combatCandidates(state: GameState, map: MapDefinition): CombatCandidate[] {
  if (state.phase !== "combat" && state.phase !== "exploit") return [];
  const phaseCombats = state.combats.filter(combat => combat.phase === state.phase);
  const assigned = new Set<string>(phaseCombats.flatMap(combat => combat.attackerUnitIds));
  const declaredTargets = new Set(phaseCombats.map(combat => combat.defenderHex));
  const byTarget = new Map<HexId, string[]>();

  for (const attacker of state.units) {
    if (!attacker.hex || attacker.side !== state.currentSide || assigned.has(attacker.id)) continue;
    if (!isGroundAttacker(attacker) || attacker.attack < 0 || (!attacker.supplied && !dumpsEnabled(state))) continue;
    if (!canGroundAttackInPhase(state, attacker)) continue;
    for (const target of adjacentHexes(map, attacker.hex)) {
      if (declaredTargets.has(target)) continue;
      const defenders = state.units.filter(candidate =>
        candidate.hex === target && candidate.side !== state.currentSide && isCombatUnit(candidate),
      );
      if (!defenders.length || defenders.some(candidate => candidate.side !== defenders[0].side)) continue;
      const group = byTarget.get(target) || [];
      if (!group.includes(attacker.id) && !assigned.has(attacker.id)) {
        group.push(attacker.id);
        assigned.add(attacker.id);
      }
      byTarget.set(target, group);
    }
  }

  const candidates: CombatCandidate[] = [];
  for (const [target, attackers] of byTarget) {
    const units = attackers.map(unitId => findUnit(state, unitId));
    for (const attacker of units) assigned.add(attacker.id);
    const defenders = state.units.filter(candidate =>
      candidate.hex === target && candidate.side !== state.currentSide && isCombatUnit(candidate),
    );
    candidates.push({
      attackerUnitIds: units.map(unit => unit.id).sort((left, right) => left.localeCompare(right)),
      defenderHex: target,
      defenderUnitIds: defenders.map(unit => unit.id),
      attackerStrength: attackerStrength(state, map, attackers, target, true),
      defenderStrength: defenderStrength(state, map, target, dumpsEnabled(state)),
      terrainClass: terrainCombatClass(map, target),
    });
  }
  return candidates.sort((left, right) => left.defenderHex.localeCompare(right.defenderHex, undefined, { numeric: true }));
}

interface AttackValidation {
  attackers: UnitInstance[];
  defenders: UnitInstance[];
  target: HexId;
}

function validateAttack(
  state: GameState,
  map: MapDefinition,
  attackerUnitIds: string[],
  defenderHex: HexId,
): AttackValidation {
  assertUnique(attackerUnitIds, "DUPLICATE_ATTACKER", "attacker unit");
  if (attackerUnitIds.length === 0) {
    throw new EngineError("NO_ATTACKERS", "at least one attacking unit is required");
  }

  const target = canonicalHexId(defenderHex);
  const attackers = attackerUnitIds.map(unitId => findUnit(state, unitId));
  for (const unit of attackers) {
    if (unit.side !== state.currentSide) {
      throw new EngineError("WRONG_SIDE", "attacker does not belong to the active side");
    }
    if (!unit.hex) throw new EngineError("UNIT_OFF_MAP", "off-map units cannot attack");
    if (!isGroundAttacker(unit)) throw new EngineError("NOT_COMBAT_UNIT", `${unit.id} cannot attack`);
    if (unit.attack < 0) throw new EngineError("UNIT_CANNOT_ATTACK", `${unit.id} has no attack strength`);
    if (unit.mode === "reserve") {
      throw new EngineError("RESERVE_CANNOT_ATTACK", `${unit.id} is in Reserve mode (OCS 5.7)`);
    }
    if (!canGroundAttackInPhase(state, unit)) {
      throw new EngineError(
        "UNIT_NOT_ELIGIBLE",
        state.phase === "exploit"
          ? `${unit.id} is neither in Exploitation mode nor a released Reserve (OCS 11.0a)`
          : `${unit.id} cannot conduct regular ground combat in the ${state.phase} phase`,
      );
    }
    if (!unit.supplied && !dumpsEnabled(state)) {
      throw new EngineError("OUT_OF_SUPPLY", `${unit.id} is out of supply and cannot attack (OCS 12.8d)`);
    }
    if (state.combats.some(combat =>
      combat.phase === state.phase && combat.attackerUnitIds.includes(unit.id))) {
      throw new EngineError("UNIT_ALREADY_ATTACKING", `${unit.id} is already attacking this phase`);
    }
    if (!adjacentHexes(map, unit.hex).includes(target)) {
      throw new EngineError("NOT_ADJACENT", `target ${target} is not adjacent to ${unit.id}`);
    }
  }

  const defenders = state.units.filter(unit =>
    unit.hex === target && unit.side !== state.currentSide && isCombatUnit(unit),
  );
  if (defenders.length === 0) {
    const enemyPresence = state.units.some(unit =>
      unit.hex === target && unit.side !== state.currentSide);
    if (!state.titleRules?.optionalRules.attackEmptyHex || enemyPresence) {
      throw new EngineError("NO_DEFENDERS", `target hex ${target} has no enemy units`);
    }
    return { attackers, defenders, target };
  }
  if (defenders.some(unit => unit.side !== defenders[0].side)) {
    throw new EngineError("MIXED_DEFENDERS", "target contains units from more than one enemy side");
  }
  return { attackers, defenders, target };
}

export function declareCombat(
  state: GameState,
  map: MapDefinition,
  action: Extract<GameAction, { type: "DECLARE_COMBAT" }>,
  events: GameEvent[],
): void {
  if (state.phase !== "combat" && state.phase !== "exploit") {
    throw new EngineError("WRONG_PHASE", "regular combat can be declared only in the Combat or Exploitation Phase");
  }
  const target = canonicalHexId(action.defenderHex);
  if (state.combats.some(combat => combat.phase === state.phase && combat.defenderHex === target)) {
    throw new EngineError("TARGET_ALREADY_DECLARED", `target hex ${target} is already declared`);
  }
  const { attackers, defenders, target: validatedTarget } = validateAttack(
    state,
    map,
    action.attackerUnitIds,
    action.defenderHex,
  );
  if (defenders.length === 0) {
    throw new EngineError(
      "EMPTY_HEX_USE_ATTACK",
      "an empty-hex attack resolves immediately; use ATTACK instead of DECLARE_COMBAT (OCS 21.8)",
    );
  }
  const combatId = `C${state.combats.length + 1}`;
  const supply = reserveCombatSupply(
    state,
    map,
    combatId,
    attackers,
    defenders,
    events,
    {
      attackerDumpId: action.attackerSupplyDumpId,
      defenderDumpId: action.defenderSupplyDumpId,
      attackerAllocations: action.attackerSupplyAllocations,
      defenderAllocations: action.defenderSupplyAllocations,
      attackerUseInternalStock: action.attackerUseInternalStock,
      defenderUseInternalStock: action.defenderUseInternalStock,
      defenderRefusesSupply: action.defenderRefusesSupply,
    },
  );
  if (supply.attacker.enabled && !supply.attackerHas) {
    throw new EngineError("NO_COMBAT_SUPPLY", "attacker has no combat supply (OCS 12.4)");
  }

  const terrainHex = chosenTerrainHex(map, validatedTarget, action.defenderTerrainHex);
  const attackerHexes = [...new Set(attackers.map(unit => canonicalHexId(unit.hex!)))];
  const attackerTerrainHexes = attackerTerrainChoice(
    map,
    validatedTarget,
    attackerHexes,
    action.attackerTerrainHexes,
  );
  const attackerTotal = attackerStrength(
    state,
    map,
    action.attackerUnitIds,
    validatedTarget,
    supply.attackerHas,
    terrainHex,
    attackerTerrainHexes,
  );
  const defenderTotal = defenderStrength(state, map, validatedTarget, supply.defenderHas, terrainHex);
  const terrain = terrainCombatClass(map, terrainHex);
  const combat: CombatDeclaration = {
    id: combatId,
    attackerUnitIds: [...action.attackerUnitIds],
    defenderHex: target,
    terrainHex,
    attackerHexes,
    attackerTerrainHexes,
    attackerStrength: attackerTotal,
    defenderStrength: defenderTotal,
    terrainClass: terrain,
    status: "declared",
    kind: "regular",
    phase: state.phase,
    side: state.currentSide,
    attackerCombatSupplyT: supply.attacker.costT,
    defenderCombatSupplyT: supply.defender.costT,
    attackerCombatSupplyDumpId: supply.attacker.dumpId,
    defenderCombatSupplyDumpId: supply.defender.dumpId,
    attackerCombatSupplyDumpIds: supply.attacker.dumpIds,
    defenderCombatSupplyDumpIds: supply.defender.dumpIds,
    attackerCombatSupplyAllocations: action.attackerSupplyAllocations,
    defenderCombatSupplyAllocations: action.defenderSupplyAllocations,
    attackerHasCombatSupply: supply.attackerHas,
    defenderHasCombatSupply: supply.defenderHas,
    enemyHexesAtStart: enemyHexesAtStart(state, state.currentSide),
    defenderEnemyHexesAtStart: enemyHexesAtStart(state, oppositeSide(state, state.currentSide)),
  };
  state.combats.push(combat);
  events.push({
    type: "COMBAT_DECLARED",
    combatId: combat.id,
    attackerUnitIds: combat.attackerUnitIds,
    defenderHex: combat.defenderHex,
    attackerStrength: attackerTotal,
    defenderStrength: defenderTotal,
    terrainClass: terrain,
  });
}

function validateDie(value: number | undefined, label: string, required: true): number;
function validateDie(value: number | undefined, label: string, required: false): number | undefined;
function validateDie(value: number | undefined, label: string, required: boolean): number | undefined {
  if (value === undefined) {
    if (required) throw new EngineError("INVALID_DICE", `missing ${label}`);
    return undefined;
  }
  if (!Number.isInteger(value) || value < 1 || value > 6) {
    throw new EngineError("INVALID_DICE", `${label} must be 1..6`);
  }
  return value;
}

function validateTwoDice(value: [number, number] | undefined, label: string): [number, number] | undefined {
  if (value === undefined) return undefined;
  validateDie(value[0], `${label}[0]`, true);
  validateDie(value[1], `${label}[1]`, true);
  return value;
}

function selectRatingUnit(
  state: GameState,
  map: MapDefinition,
  unitIds: string[],
  hex: HexId,
  requestedId: string | undefined,
  label: string,
): UnitInstance {
  if (requestedId) {
    const unit = findUnit(state, requestedId);
    if (!unitIds.includes(unit.id)) {
      throw new EngineError("RATING_UNIT_NOT_IN_COMBAT", `${label} unit is not in this combat`);
    }
    return unit;
  }
  const units = unitIds.map(unitId => findUnit(state, unitId));
  return units.reduce((best, unit) =>
    combatActionRating(state, map, unit, hex) > combatActionRating(state, map, best, hex)
      ? unit
      : best,
  );
}

function allocateLoss(
  state: GameState,
  unitIds: string[],
  ratingUnitId: string | null,
  points: number,
  events: GameEvent[],
  chosenUnitIds: string[] = [],
): string[] {
  if (points <= 0) return [];
  let pool = unitIds
    .map(unitId => maybeUnit(state, unitId))
    .filter((unit): unit is UnitInstance => Boolean(unit) && unit!.stepLosses < unit!.steps);
  if (pool.length === 0) return [];

  const rating = ratingUnitId ? maybeUnit(state, ratingUnitId) : undefined;
  const chosen = new Set(chosenUnitIds);
  pool = pool.sort((left, right) => {
    if (chosen.has(left.id) !== chosen.has(right.id)) return chosen.has(left.id) ? -1 : 1;
    if (rating && left.id === rating.id) return -1;
    if (rating && right.id === rating.id) return 1;
    return right.steps - left.steps || right.actionRating - left.actionRating || left.id.localeCompare(right.id);
  });

  const lost: string[] = [];
  for (let point = 0; point < points; point += 1) {
    pool = pool.filter(unit => unit.stepLosses < unit.steps);
    const unit = pool[0];
    if (!unit) break;
    unit.stepLosses += 1;
    lost.push(unit.id);
    events.push({
      type: "UNIT_STEP_LOSS",
      unitId: unit.id,
      stepLosses: unit.stepLosses,
      steps: unit.steps,
      source: "combat",
    });
    if (unit.stepLosses >= unit.steps) {
      events.push({ type: "UNIT_REMOVED", unitId: unit.id, hex: unit.hex!, reason: "combat" });
      state.units = state.units.filter(candidate => candidate.id !== unit.id);
    }
  }
  return [...new Set(lost)];
}

function remainingSteps(state: GameState, unitIds: string[]): number {
  return unitIds.reduce((sum, unitId) => {
    const unit = maybeUnit(state, unitId);
    return sum + (unit ? Math.max(0, unit.steps - unit.stepLosses) : 0);
  }, 0);
}

function livingIds(state: GameState, unitIds: string[]): string[] {
  return unitIds.filter(unitId => Boolean(maybeUnit(state, unitId)));
}

function stacksAreAdjacent(map: MapDefinition, hexes: HexId[]): boolean {
  if (hexes.length < 2) return true;
  if (hexes.length > 2) return false;
  return adjacentHexes(map, hexes[0]).includes(hexes[1]);
}

/**
 * OCS 9.13: an attacker exploit result allows surviving participating units
 * whose AR is at least the printed e-rating to adopt Exploitation mode.
 * Overruns, DG attackers, and attacks made during the Exploitation Phase are
 * ignored. At most two adjacent attacking stacks may qualify.
 *
 * The candidate list is recorded when the combat resolves, but the marker is
 * only granted after the attacker's optional result is known (9.10d).
 */
function recordExploitCandidates(
  state: GameState,
  map: MapDefinition,
  combat: CombatDeclaration,
  result: CombatResultParts,
  attackerUnitIds: string[],
): void {
  const rating = result.attackerExploitRating;
  if (rating === null) return;
  if (combat.kind === "overrun" || state.phase === "exploit") return;
  if (!stacksAreAdjacent(map, combat.attackerHexes)) return;
  const eligible = livingIds(state, attackerUnitIds)
    .map(unitId => findUnit(state, unitId))
    .filter(unit => !unit.disrupted && unit.actionRating >= rating && Boolean(unit.hex));
  if (!eligible.length) return;
  combat.exploitRating = rating;
  combat.exploitEligibleUnitIds = eligible.map(unit => unit.id);
}

function grantExploitResult(
  state: GameState,
  combat: CombatDeclaration,
  attackerRetreated: boolean,
  events: GameEvent[],
): void {
  if (attackerRetreated) {
    combat.attackerRetreated = true;
    combat.exploitEligibleUnitIds = [];
    return;
  }
  const rating = combat.exploitRating ?? null;
  if (rating === null || !combat.exploitEligibleUnitIds?.length) return;
  const eligible = combat.exploitEligibleUnitIds
    .map(unitId => maybeUnit(state, unitId))
    .filter((unit): unit is UnitInstance => Boolean(unit) && !unit!.disrupted && Boolean(unit!.hex));
  if (!eligible.length) return;
  for (const unit of eligible) unit.exploitMode = true;
  events.push({
    type: "EXPLOIT_GAINED",
    side: eligible[0].side,
    combatId: combat.id,
    unitIds: eligible.map(unit => unit.id),
    rating,
  });
}

/** OCS 5.7d: any defender result breaks a Reserve marker after the combat. */
function breakDefenderReserves(
  state: GameState,
  combat: CombatDeclaration,
  defenderUnitIds: string[],
  result: CombatResultParts,
  events: GameEvent[],
): void {
  const anyDefenderResult = result.defenderLoss > 0
    || result.defenderOptions > 0
    || result.defenderDisrupted;
  if (!anyDefenderResult) return;
  const broken: string[] = [];
  for (const unitId of livingIds(state, defenderUnitIds)) {
    const unit = findUnit(state, unitId);
    if (unit.mode !== "reserve") continue;
    unit.mode = unit.reserveFace ?? "combat";
    unit.reserveFace = null;
    unit.releasedReserve = false;
    unit.remainingMA = 0;
    broken.push(unit.id);
  }
  if (broken.length) {
    events.push({
      type: "RESERVE_BROKEN",
      side: broken.length ? findUnit(state, broken[0]).side : combat.side,
      unitIds: broken,
      combatId: combat.id,
    });
  }
}

/**
 * Legal retreat destinations for a whole stack. OCS 9.12: retreat is one hex
 * per option point, cannot enter an enemy-occupied hex, and must be passable
 * by leg MP. Entering an enemy ZOC is legal but disrupts the retreating units
 * (9.12e).
 */
function legalRetreatPaths(
  state: GameState,
  map: MapDefinition,
  unitIds: string[],
  distance: number,
  forbiddenHexes: HexId[] = [],
): RetreatPath[] {
  if (distance <= 0 || unitIds.length === 0) return [];
  const units = unitIds.map(unitId => maybeUnit(state, unitId)).filter((unit): unit is UnitInstance => Boolean(unit));
  if (!units.length) return [];
  const side = units[0].side;
  const start = units[0].hex;
  if (!start) return [];
  const enemyHexes = new Set(
    state.units.filter(unit => unit.side !== side && unit.hex).map(unit => unit.hex!),
  );
  // OCS 9.12f: retreat may not pass through a hex that held an enemy unit
  // when the combat began, even if that unit has since been eliminated.
  for (const hex of forbiddenHexes) enemyHexes.add(hex);
  const movingPoints = units.reduce((sum, unit) => sum + effectiveStackPoints(unit), 0);
  const movingIds = new Set(units.map(unit => unit.id));
  const bridges = bridgeHexesForSide(state, units[0].side);
  const results: RetreatPath[] = [];

  const walk = (hex: HexId, path: HexId[]): void => {
    if (path.length - 1 === distance) {
      if (hexDistance(map, start, hex) < distance) return;
      const occupied = stackPointsAt(state, hex, movingIds);
      if (occupied > 0 && occupied + movingPoints > state.stackLimit) return;
      results.push({ hex, path });
      return;
    }
    for (const next of adjacentHexes(map, hex)) {
      if (path.includes(next)) continue;
      if (enemyHexes.has(next)) continue;
      if (!map.hexes[next]) continue;
      const cost = entryCost({
        map,
        from: hex,
        to: next,
        movementType: "leg",
        weather: state.weather ?? "dry",
        bridges,
      });
      if (!Number.isFinite(cost)) continue;
      walk(next, [...path, next]);
    }
  };

  walk(start, [start]);

  const supplyHexes = state.supplySources[side] ?? [];
  const score = (path: RetreatPath): number => {
    if (!supplyHexes.length) return 0;
    return Math.min(...supplyHexes.map(source => hexDistance(map, path.hex, source)));
  };
  return results
    .sort((left, right) => score(left) - score(right) || left.hex.localeCompare(right.hex, undefined, { numeric: true }))
    .slice(0, MAX_RETREAT_OPTIONS);
}

/** OCS 9.12c: each retreating unit may choose its own legal direction. */
function perUnitRetreatPaths(
  state: GameState,
  map: MapDefinition,
  unitIds: string[],
  distance: number,
  forbiddenHexes: HexId[] = [],
): Record<string, RetreatPath[]> {
  const result: Record<string, RetreatPath[]> = {};
  for (const unitId of livingIds(state, unitIds)) {
    result[unitId] = legalRetreatPaths(state, map, [unitId], distance, forbiddenHexes);
  }
  return result;
}

function performIndividualRetreats(
  state: GameState,
  map: MapDefinition,
  unitIds: string[],
  pathsByUnit: Record<string, RetreatPath[]>,
  destinations: Record<string, HexId>,
  events: GameEvent[],
): void {
  for (const unitId of livingIds(state, unitIds)) {
    const destination = destinations[unitId];
    const options = pathsByUnit[unitId] ?? [];
    if (!options.length) {
      // OCS 9.12: a unit with no legal retreat path is eliminated.
      const unit = findUnit(state, unitId);
      state.units = state.units.filter(candidate => candidate.id !== unitId);
      events.push({
        type: "UNIT_REMOVED",
        unitId,
        hex: unit.hex ?? "",
        reason: "retreat",
      });
      continue;
    }
    if (!destination) {
      throw new EngineError(
        "RETREAT_REQUIRED",
        `${unitId} must receive an individual retreat destination (OCS 9.12c)`,
      );
    }
    const path = options.find(candidate => candidate.hex === destination);
    if (!path) {
      throw new EngineError(
        "RETREAT_REQUIRED",
        `${destination} is not a legal retreat destination for ${unitId}`,
      );
    }
    performRetreat(state, map, [unitId], path, events);
  }
}

function performRetreat(
  state: GameState,
  map: MapDefinition,
  unitIds: string[],
  path: RetreatPath,
  events: GameEvent[],
): void {
  let units = livingIds(state, unitIds)
    .map(unitId => findUnit(state, unitId))
    .filter(unit => Boolean(unit.hex));
  if (!units.length) return;
  // OCS 9.12b: a unit with MA 0 flips to its movement face before retreating.
  // A unit that cannot move on any face is eliminated instead.
  const eliminated: UnitInstance[] = [];
  for (const unit of units) {
    const movementFaceMA = unit.moveModeMA ?? unit.movementAllowance;
    if (movementFaceMA <= 0) {
      eliminated.push(unit);
      continue;
    }
    // OCS 9.12b only requires a face change when the *current* face has MA 0.
    // A normal combat-face unit keeps its face while retreating with its
    // printed (halved) MA.
    if (faceMovementAllowance(unit) <= 0) {
      unit.mode = "movement";
      unit.reserveFace = null;
    }
  }
  if (eliminated.length) {
    const ids = new Set(eliminated.map(unit => unit.id));
    state.units = state.units.filter(unit => !ids.has(unit.id));
    for (const unit of eliminated) {
      events.push({ type: "UNIT_REMOVED", unitId: unit.id, hex: unit.hex!, reason: "combat" });
    }
    units = units.filter(unit => !ids.has(unit.id));
  }
  if (!units.length) return;
  const from = canonicalHexId(units[0].hex!);
  const side = units[0].side;
  const distance = Math.max(0, path.path.length - 1);
  const disruptedBefore = units.filter(unit => unit.disrupted);
  const enteredZoc = path.path
    .slice(1)
    .some(hex => isEnemyZOCAt(state, hex, side, { ignoreCancellation: true, map }));
  for (const unit of units) {
    unit.hex = path.hex;
    unit.moved = true;
  }
  // OCS 5.10a(b)/9.12a: a retreat of two or more hexes disrupts the unit.
  if (distance >= 2) {
    for (const unit of units) {
      if (unit.disrupted) continue;
      unit.disrupted = true;
      events.push({ type: "UNIT_DISRUPTED", unitId: unit.id, hex: path.hex, reason: "retreat-distance" });
    }
  }
  if (enteredZoc) {
    for (const unit of units) {
      if (unit.disrupted) continue;
      unit.disrupted = true;
      events.push({ type: "UNIT_DISRUPTED", unitId: unit.id, hex: path.hex, reason: "retreat-zoc" });
    }
    for (const unit of state.units) {
      if (unit.side !== side || unit.hex !== path.hex || unit.disrupted || !isCombatUnit(unit)) continue;
      if (units.some(moving => moving.id === unit.id)) continue;
      unit.disrupted = true;
      events.push({ type: "UNIT_DISRUPTED", unitId: unit.id, hex: path.hex, reason: "retreat-zoc" });
    }
    // OCS 5.10a(c)/9.12e: if the retreating stack already had a DG unit
    // before entering the enemy ZOC, the stack loses one step.
    if (disruptedBefore.length > 0) {
      const dgIds = disruptedBefore
        .filter(unit => livingIds(state, units.map(candidate => candidate.id)).includes(unit.id))
        .map(unit => unit.id);
      allocateLoss(state, dgIds.length ? dgIds : units.map(unit => unit.id), null, 1, events);
    }
  }
  events.push({
    type: "UNIT_RETREAT",
    unitIds: units.map(unit => unit.id),
    from,
    to: path.hex,
  });
}

function advanceEligibleUnits(
  state: GameState,
  map: MapDefinition,
  combat: CombatDeclaration,
): UnitInstance[] {
  const target = combat.defenderHex;
  if (unitsInHex(state, target).length > 0) return [];
  return livingIds(state, combat.attackerUnitIds)
    .map(unitId => findUnit(state, unitId))
    .filter(unit => Boolean(unit.hex) && adjacentHexes(map, unit!.hex!).includes(target));
}

function advanceIsAvailable(state: GameState, map: MapDefinition, combat: CombatDeclaration): boolean {
  if (combat.attackerRetreated) return false;
  return advanceEligibleUnits(state, map, combat).length > 0;
}

function performAdvance(
  state: GameState,
  map: MapDefinition,
  combat: CombatDeclaration,
  events: GameEvent[],
  selectedUnitIds?: string[],
): { from: HexId; to: HexId; unitIds: string[] } | null {
  const target = combat.defenderHex;
  const eligible = advanceEligibleUnits(state, map, combat);
  if (!eligible.length) return null;

  let used = 0;
  const moved: UnitInstance[] = [];
  if (selectedUnitIds) {
    const wanted = new Set(selectedUnitIds);
    const byId = new Map(eligible.map(unit => [unit.id, unit]));
    for (const unitId of wanted) {
      if (!byId.has(unitId)) {
        throw new EngineError(
          "ADVANCE_UNIT_INELIGIBLE",
          `${unitId} cannot advance into ${target} (not a living adjacent attacker)`,
        );
      }
    }
    for (const unit of eligible) {
      if (!wanted.has(unit.id)) continue;
      used += effectiveStackPoints(unit);
      moved.push(unit);
    }
    if (used > state.stackLimit) {
      throw new EngineError(
        "ADVANCE_OVERSTACK",
        `advancing units need ${used} RE but the hex limit is ${state.stackLimit} RE`,
      );
    }
  } else {
    for (const unit of eligible) {
      if (used + effectiveStackPoints(unit) > state.stackLimit) continue;
      used += effectiveStackPoints(unit);
      moved.push(unit);
    }
  }
  if (!moved.length) return null;

  const byFrom = new Map<HexId, string[]>();
  for (const unit of moved) {
    const from = canonicalHexId(unit.hex!);
    const group = byFrom.get(from) ?? [];
    group.push(unit.id);
    byFrom.set(from, group);
    unit.hex = target;
    unit.moved = true;
  }
  for (const [from, unitIds] of byFrom) {
    events.push({ type: "UNIT_ADVANCE", unitIds, from, to: target });
  }
  return { from: [...byFrom.keys()][0] ?? target, to: target, unitIds: moved.map(unit => unit.id) };
}

function makePending(
  combat: CombatDeclaration,
  defenderUnitIds: string[],
  result: CombatResultParts,
  attackerOptions: number,
  defenderOptions: number,
  attackerCanLoss: boolean,
  defenderCanLoss: boolean,
  attackerRetreats: RetreatPath[],
  defenderRetreats: RetreatPath[],
  autoAdvance: boolean,
  attackerUnitRetreats?: Record<string, RetreatPath[]>,
  defenderUnitRetreats?: Record<string, RetreatPath[]>,
): PendingCombat {
  return {
    combatId: combat.id,
    stage: "options",
    defenderHex: combat.defenderHex,
    attackerUnitIds: [...combat.attackerUnitIds],
    defenderUnitIds: [...defenderUnitIds],
    rawResult: result.raw,
    attackerOptions,
    defenderOptions,
    attackerCanLoss,
    defenderCanLoss,
    attackerRetreats,
    defenderRetreats,
    attackerUnitRetreats,
    defenderUnitRetreats,
    advanceAvailable: false,
    autoAdvance,
  };
}

function choiceIsAmbiguous(points: number, canLoss: boolean, retreats: RetreatPath[]): boolean {
  if (points <= 0) return false;
  if (canLoss) return retreats.length > 0;
  return retreats.length > 1;
}

function applyAutoOption(
  state: GameState,
  map: MapDefinition,
  unitIds: string[],
  ratingUnitId: string | null,
  points: number,
  canLoss: boolean,
  retreats: RetreatPath[],
  events: GameEvent[],
): "loss" | "retreat" | "none" {
  if (points <= 0) return "none";
  if (canLoss || retreats.length === 0) {
    allocateLoss(state, unitIds, ratingUnitId, points, events);
    return "loss";
  }
  performRetreat(state, map, unitIds, retreats[0], events);
  return "retreat";
}

function finishAfterChoices(
  state: GameState,
  map: MapDefinition,
  combat: CombatDeclaration,
  pending: PendingCombat | null,
  advanceMode: AdvanceMode,
  requestedAdvance: boolean | undefined,
  events: GameEvent[],
): void {
  const available = advanceIsAvailable(state, map, combat);
  if (pending) {
    pending.advanceAvailable = available;
    pending.stage = "advance";
    pending.advanceEligibleUnitIds = advanceEligibleUnits(state, map, combat).map(unit => unit.id);
  }
  if (!available || advanceMode === "none") {
    state.pendingCombat = null;
    return;
  }
  if (advanceMode === "auto" || (pending?.autoAdvance && requestedAdvance !== false)) {
    performAdvance(state, map, combat, events);
    state.pendingCombat = null;
    return;
  }
  if (requestedAdvance === true) {
    performAdvance(state, map, combat, events);
    state.pendingCombat = null;
    return;
  }
  if (requestedAdvance === false) {
    state.pendingCombat = null;
    return;
  }

  const advancePending = pending ?? makePending(
    combat,
    [],
    { raw: "", attackerLoss: 0, attackerOptions: 0, attackerExploitRating: null, defenderLoss: 0, defenderOptions: 0, defenderExploitRating: null, defenderDisrupted: false },
    0, 0, false, false, [], [], false,
  );
  advancePending.stage = "advance";
  advancePending.advanceAvailable = true;
  advancePending.advanceEligibleUnitIds = advanceEligibleUnits(state, map, combat).map(unit => unit.id);
  advancePending.attackerOptions = 0;
  advancePending.defenderOptions = 0;
  state.pendingCombat = advancePending;
  events.push({
    type: "COMBAT_CHOICE_REQUIRED",
    combatId: combat.id,
    stage: "advance",
    attackerOptions: 0,
    defenderOptions: 0,
  });
}

interface ResolveOptions {
  dice?: DiceRequest;
  attackerRatingUnitId?: string;
  defenderRatingUnitId?: string;
  autoChoices: boolean;
  advanceMode: AdvanceMode;
}

function resolveCombatRecord(
  state: GameState,
  map: MapDefinition,
  combat: CombatDeclaration,
  options: ResolveOptions,
  events: GameEvent[],
): void {
  const isOverrun = combat.kind === "overrun";
  const legalPhase = isOverrun
    ? state.phase === "movement" || state.phase === "reaction" || state.phase === "exploit"
    : state.phase === "combat" || state.phase === "exploit";
  if (!legalPhase) {
    throw new EngineError("WRONG_PHASE", isOverrun
      ? "overruns resolve during a movement, reaction, or exploitation phase"
      : "combat can only be resolved in the combat or exploitation phase");
  }

  const attackerUnits = livingIds(state, combat.attackerUnitIds);
  if (attackerUnits.length === 0) throw new EngineError("NO_ATTACKERS", "all attackers have been removed");
  const attackerSide = findUnit(state, attackerUnits[0]).side;
  const defenderUnits = state.units
    .filter(unit => unit.hex === combat.defenderHex && unit.side !== attackerSide && isCombatUnit(unit))
    .map(unit => unit.id);
  if (defenderUnits.length === 0) throw new EngineError("NO_DEFENDERS", "target hex has no defenders");

  const attackerRating = selectRatingUnit(
    state,
    map,
    attackerUnits,
    combat.defenderHex,
    options.attackerRatingUnitId,
    "attacker action-rating",
  );
  const defenderRating = selectRatingUnit(
    state,
    map,
    defenderUnits,
    combat.defenderHex,
    options.defenderRatingUnitId,
    "defender action-rating",
  );

  const requested = options.dice;
  if (requested) {
    validateTwoDice(requested.surprise, "dice.surprise");
    validateDie(requested.shift, "dice.shift", true);
    validateTwoDice(requested.combat, "dice.combat");
  }
  const attackerRatingValue = combatActionRating(state, map, attackerRating, combat.defenderHex);
  const defenderRatingValue = combatActionRating(state, map, defenderRating, combat.defenderHex);
  const ratingDifferential = attackerRatingValue - defenderRatingValue;
  const surprisePair = requested?.surprise ?? rollTwo(state);
  const surpriseTotal = surprisePair[0] + surprisePair[1]
    - (fortLevel(state, map, combat.defenderHex) ? 1 : 0)
    + ratingDifferential;

  let surprise: "attacker" | "defender" | "none" = "none";
  let shift = 0;
  const attackerSurpriseAt = isOverrun ? 9 : 10;
  const defenderSurpriseAt = isOverrun ? 6 : 5;
  if (surpriseTotal >= attackerSurpriseAt) {
    surprise = "attacker";
    shift = requested?.shift ?? die(state);
  } else if (surpriseTotal <= defenderSurpriseAt) {
    surprise = "defender";
    shift = requested?.shift ?? die(state);
  }

  const combatPair = requested?.combat ?? rollTwo(state);
  const fort = fortLevel(state, map, combat.defenderHex);
  const drm = ratingDifferential - fort;
  const combatRoll = combatPair[0] + combatPair[1] + drm;
  const ratio = combat.defenderStrength > 0
    ? combat.attackerStrength / combat.defenderStrength
    : Number.POSITIVE_INFINITY;
  // OCS 9.14a: 0-strength attackers use the leftmost column, 0-strength
  // defenders use the rightmost column (before any column shifts). If both
  // sides are 0, fight at 1:1.
  const allColumns = combatColumns(combat.terrainClass);
  const zeroZero = combat.attackerStrength <= 0 && combat.defenderStrength <= 0;
  const selectedColumn = zeroZero
    ? allColumns.find(column => Math.abs(column.odds - 1) < 1e-9) ?? allColumns[Math.floor(allColumns.length / 2)]
    : combat.attackerStrength <= 0
      ? allColumns[0]
      : combat.defenderStrength <= 0
        ? allColumns[allColumns.length - 1]
        : chooseCombatColumn(ratio, combat.terrainClass);
  let columnIndex = combatColumnsIndex(combat.terrainClass, selectedColumn.label);
  columnIndex += surprise === "attacker" ? shift : surprise === "defender" ? -shift : 0;

  const result = combatResult(combat.terrainClass, combatRowIndex(combatRoll), columnIndex);
  const finalColumns = combatColumns(combat.terrainClass);
  const finalColumn = finalColumns[Math.max(0, Math.min(finalColumns.length - 1, columnIndex))];

  const attackerLossIds = allocateLoss(
    state,
    attackerUnits,
    attackerRating.id,
    result.attackerLoss,
    events,
  );
  const defenderLossIds = allocateLoss(
    state,
    defenderUnits,
    defenderRating.id,
    result.defenderLoss,
    events,
  );

  if (result.defenderDisrupted) {
    for (const unitId of defenderUnits) {
      const unit = maybeUnit(state, unitId);
      if (unit && !unit.disrupted) {
        unit.disrupted = true;
        events.push({
          type: "UNIT_DISRUPTED",
          unitId: unit.id,
          hex: unit.hex ?? combat.defenderHex,
          reason: "combat",
        });
      }
    }
  }
  breakDefenderReserves(state, combat, defenderUnits, result, events);
  recordExploitCandidates(state, map, combat, result, attackerUnits);
  combat.status = "resolved";

  const attackersLeft = livingIds(state, attackerUnits);
  const defendersLeft = livingIds(state, defenderUnits);
  const attackerCanLoss = remainingSteps(state, attackersLeft) >= result.attackerOptions;
  const defenderCanLoss = remainingSteps(state, defendersLeft) >= result.defenderOptions;
  const attackerRetreats = result.attackerOptions > 0
    ? legalRetreatPaths(
      state,
      map,
      attackersLeft,
      result.attackerOptions,
      retreatForbiddenHexes(combat, combat.side),
    )
    : [];
  const defenderRetreats = result.defenderOptions > 0
    ? legalRetreatPaths(
      state,
      map,
      defendersLeft,
      result.defenderOptions,
      retreatForbiddenHexes(combat, oppositeSide(state, combat.side)),
    )
    : [];
  const attackerUnitRetreats = result.attackerOptions > 0
    ? perUnitRetreatPaths(
      state,
      map,
      attackersLeft,
      result.attackerOptions,
      retreatForbiddenHexes(combat, combat.side),
    )
    : {};
  const defenderUnitRetreats = result.defenderOptions > 0
    ? perUnitRetreatPaths(
      state,
      map,
      defendersLeft,
      result.defenderOptions,
      retreatForbiddenHexes(combat, oppositeSide(state, combat.side)),
    )
    : {};
  const attackerNeedsChoice = !options.autoChoices
    && choiceIsAmbiguous(result.attackerOptions, attackerCanLoss, attackerRetreats);
  const defenderNeedsChoice = !options.autoChoices
    && choiceIsAmbiguous(result.defenderOptions, defenderCanLoss, defenderRetreats);

  let attackerOption: "loss" | "retreat" | "none" | "pending" = "none";
  let defenderOption: "loss" | "retreat" | "none" | "pending" = "none";
  if (attackerNeedsChoice) {
    attackerOption = "pending";
  } else {
    attackerOption = applyAutoOption(
      state,
      map,
      attackersLeft,
      attackerRating.id,
      result.attackerOptions,
      attackerCanLoss,
      attackerRetreats,
      events,
    );
  }
  if (defenderNeedsChoice) {
    defenderOption = "pending";
  } else {
    defenderOption = applyAutoOption(
      state,
      map,
      defendersLeft,
      defenderRating.id,
      result.defenderOptions,
      defenderCanLoss,
      defenderRetreats,
      events,
    );
  }
  if (attackerOption !== "pending") {
    grantExploitResult(state, combat, attackerOption === "retreat", events);
  }

  events.push({
    type: "COMBAT_RESOLVED",
    combatId: combat.id,
    rawResult: result.raw,
    terrainClass: combat.terrainClass,
    attackerStrength: combat.attackerStrength,
    defenderStrength: combat.defenderStrength,
    odds: ratio === Number.POSITIVE_INFINITY ? Number.MAX_SAFE_INTEGER : ratio,
    column: finalColumn.label,
    surprise,
    combatRoll,
    drm,
    attackerOption,
    defenderOption,
    attackerLosses: attackerLossIds,
    defenderLosses: defenderLossIds,
  });

  if (attackerNeedsChoice || defenderNeedsChoice) {
    const pending = makePending(
      combat,
      defenderUnits,
      result,
      attackerNeedsChoice ? result.attackerOptions : 0,
      defenderNeedsChoice ? result.defenderOptions : 0,
      attackerNeedsChoice ? attackerCanLoss : false,
      defenderNeedsChoice ? defenderCanLoss : false,
      attackerNeedsChoice ? attackerRetreats : [],
      defenderNeedsChoice ? defenderRetreats : [],
      options.advanceMode === "auto",
      attackerNeedsChoice ? attackerUnitRetreats : {},
      defenderNeedsChoice ? defenderUnitRetreats : {},
    );
    state.pendingCombat = pending;
    events.push({
      type: "COMBAT_CHOICE_REQUIRED",
      combatId: combat.id,
      stage: "options",
      attackerOptions: pending.attackerOptions,
      defenderOptions: pending.defenderOptions,
    });
    return;
  }

  finishAfterChoices(state, map, combat, null, options.advanceMode, undefined, events);
}

/**
 * Instant combat: validate the attack, create the combat record and resolve it
 * in one action. If an option result needs a player decision the state carries
 * a PendingCombat and the client sends COMBAT_CHOICE next.
 */
export function attackNow(
  state: GameState,
  map: MapDefinition,
  action: Extract<GameAction, { type: "ATTACK" }>,
  events: GameEvent[],
): void {
  if (state.phase !== "combat" && state.phase !== "exploit") {
    throw new EngineError("WRONG_PHASE", "attacks can be made only in the Combat or Exploitation Phase");
  }
  if (state.pendingCombat) {
    throw new EngineError("COMBAT_CHOICE_PENDING", "resolve the pending combat result before attacking again");
  }
  const { attackers, defenders, target } = validateAttack(
    state,
    map,
    action.attackerUnitIds,
    action.defenderHex,
  );
  const combatId = `C${state.combats.length + 1}`;
  if (defenders.length === 0) {
    // OCS 21.8: no defender means no combat roll, no exploit result, but the
    // attackers must still pay normal combat supply and may occupy the hex.
    const attackerTotal = attackerStrength(
      state,
      map,
      action.attackerUnitIds,
      target,
      true,
      action.defenderTerrainHex ?? target,
      action.attackerTerrainHexes,
    );
    if (attackerTotal <= 0) {
      throw new EngineError("ZERO_ATTACK_STRENGTH", "an empty-hex attack needs a non-zero combat value (OCS 21.8b)");
    }
    const supply = payEmptyHexAttackSupply(state, map, combatId, attackers, events, {
      attackerDumpId: action.attackerSupplyDumpId,
      attackerAllocations: action.attackerSupplyAllocations,
      attackerUseInternalStock: action.attackerUseInternalStock,
    });
    const fromHexes = [...new Set(attackers.map(unit => canonicalHexId(unit.hex!)))];
    const combat: CombatDeclaration = {
      id: combatId,
      attackerUnitIds: [...action.attackerUnitIds],
      defenderHex: target,
      attackerHexes: fromHexes,
      terrainHex: action.defenderTerrainHex ?? target,
      attackerStrength: attackerTotal,
      defenderStrength: 0,
      terrainClass: terrainCombatClass(map, action.defenderTerrainHex ?? target),
      status: "resolved",
      kind: "regular",
      phase: state.phase,
      side: state.currentSide,
      attackerCombatSupplyT: supply.paidT,
      attackerCombatSupplyDumpIds: supply.dumpIds,
      attackerHasCombatSupply: true,
      defenderHasCombatSupply: false,
    };
    state.combats.push(combat);
    events.push({
      type: "COMBAT_DECLARED",
      combatId,
      attackerUnitIds: combat.attackerUnitIds,
      defenderHex: target,
      attackerStrength: attackerTotal,
      defenderStrength: 0,
      terrainClass: combat.terrainClass,
    });
    for (const from of fromHexes) {
      const moving = attackers.filter(unit => canonicalHexId(unit.hex!) === from);
      for (const unit of moving) {
        unit.hex = target;
        unit.moved = true;
        unit.remainingMA = 0;
      }
      events.push({
        type: "UNIT_ADVANCE",
        unitIds: moving.map(unit => unit.id),
        from,
        to: target,
      });
    }
    events.push({
      type: "COMBAT_RESOLVED",
      combatId,
      rawResult: "empty hex (OCS 21.8)",
      terrainClass: combat.terrainClass,
      attackerStrength: attackerTotal,
      defenderStrength: 0,
      odds: Number.POSITIVE_INFINITY,
      column: "-",
      surprise: "none",
      combatRoll: 0,
      drm: 0,
      attackerOption: "none",
      defenderOption: "none",
      attackerLosses: [],
      defenderLosses: [],
    });
    return;
  }
  const supply = reserveCombatSupply(
    state,
    map,
    combatId,
    attackers,
    defenders,
    events,
    {
      attackerDumpId: action.attackerSupplyDumpId,
      defenderDumpId: action.defenderSupplyDumpId,
      attackerAllocations: action.attackerSupplyAllocations,
      defenderAllocations: action.defenderSupplyAllocations,
      attackerUseInternalStock: action.attackerUseInternalStock,
      defenderUseInternalStock: action.defenderUseInternalStock,
      defenderRefusesSupply: action.defenderRefusesSupply,
    },
  );
  if (supply.attacker.enabled && !supply.attackerHas) {
    throw new EngineError("NO_COMBAT_SUPPLY", "attacker has no combat supply (OCS 12.4)");
  }
  const terrainHex = chosenTerrainHex(map, target, action.defenderTerrainHex);
  const attackerHexes = [...new Set(attackers.map(unit => canonicalHexId(unit.hex!)))];
  const attackerTerrainHexes = attackerTerrainChoice(
    map,
    target,
    attackerHexes,
    action.attackerTerrainHexes,
  );
  const attackerTotal = attackerStrength(
    state,
    map,
    action.attackerUnitIds,
    target,
    supply.attackerHas,
    terrainHex,
    attackerTerrainHexes,
  );
  const defenderTotal = defenderStrength(state, map, target, supply.defenderHas, terrainHex);
  const terrain = terrainCombatClass(map, terrainHex);
  const combat: CombatDeclaration = {
    id: combatId,
    attackerUnitIds: [...action.attackerUnitIds],
    defenderHex: target,
    terrainHex,
    attackerHexes,
    attackerTerrainHexes,
    attackerStrength: attackerTotal,
    defenderStrength: defenderTotal,
    terrainClass: terrain,
    status: "declared",
    kind: "regular",
    phase: state.phase,
    side: state.currentSide,
    attackerCombatSupplyT: supply.attacker.costT,
    defenderCombatSupplyT: supply.defender.costT,
    attackerCombatSupplyDumpId: supply.attacker.dumpId,
    defenderCombatSupplyDumpId: supply.defender.dumpId,
    attackerCombatSupplyDumpIds: supply.attacker.dumpIds,
    defenderCombatSupplyDumpIds: supply.defender.dumpIds,
    attackerCombatSupplyAllocations: action.attackerSupplyAllocations,
    defenderCombatSupplyAllocations: action.defenderSupplyAllocations,
    attackerHasCombatSupply: supply.attackerHas,
    defenderHasCombatSupply: supply.defenderHas,
    enemyHexesAtStart: enemyHexesAtStart(state, state.currentSide),
    defenderEnemyHexesAtStart: enemyHexesAtStart(state, oppositeSide(state, state.currentSide)),
  };
  state.combats.push(combat);
  events.push({
    type: "COMBAT_DECLARED",
    combatId: combat.id,
    attackerUnitIds: combat.attackerUnitIds,
    defenderHex: combat.defenderHex,
    attackerStrength: attackerTotal,
    defenderStrength: defenderTotal,
    terrainClass: terrain,
  });
  resolveCombatRecord(state, map, combat, {
    dice: action.dice,
    attackerRatingUnitId: action.attackerRatingUnitId,
    defenderRatingUnitId: action.defenderRatingUnitId,
    autoChoices: false,
    advanceMode: "ask",
  }, events);
}

export function resolveCombat(
  state: GameState,
  map: MapDefinition,
  action: Extract<GameAction, { type: "RESOLVE_COMBAT" }>,
  events: GameEvent[],
): void {
  const combat = state.combats.find(candidate => candidate.id === action.combatId);
  if (!combat) throw new EngineError("COMBAT_NOT_FOUND", `unknown combat: ${action.combatId}`);
  if (combat.status === "resolved") throw new EngineError("COMBAT_RESOLVED", `${combat.id} is already resolved`);
  resolveCombatRecord(state, map, combat, {
    dice: action.dice,
    attackerRatingUnitId: action.attackerRatingUnitId,
    defenderRatingUnitId: action.defenderRatingUnitId,
    autoChoices: true,
    advanceMode: "none",
  }, events);
}

export interface CombatChoicePreview {
  combatId: string;
  side: Side;
  /** Total optional result points still available to this side. */
  options: number;
  /** Maximum step losses this side can currently take. */
  maxLoss: number;
  /** Option points converted to step losses. */
  lossCount: number;
  /** Remaining option points, each of which is one retreat hex. */
  retreatDistance: number;
  canLoss: boolean;
  canRetreat: boolean;
  retreats: RetreatPath[];
  unitRetreats: Record<string, RetreatPath[]>;
  survivingUnitIds: string[];
  stepCapacity: Record<string, number>;
}

/**
 * Read-only preview for OCS 9.10a mixed optional results. The player may take
 * any number of option points as step losses and retreat the surviving units
 * for the remaining distance. Losses change the surviving stack, so retreat
 * paths must be recomputed instead of reusing the full-retreat options.
 */
export function combatChoicePreview(
  state: GameState,
  map: MapDefinition,
  combatId: string,
  side: "attacker" | "defender",
  lossCount = 0,
  lossUnitIds: string[] = [],
): CombatChoicePreview {
  const pending = state.pendingCombat;
  if (!pending || pending.combatId !== combatId || pending.stage !== "options") {
    throw new EngineError("NO_PENDING_CHOICE", `${combatId} is not waiting for an optional-result choice`);
  }
  const combat = state.combats.find(candidate => candidate.id === combatId);
  if (!combat) throw new EngineError("COMBAT_NOT_FOUND", `unknown combat: ${combatId}`);
  const attacker = side === "attacker";
  const unitIds = attacker ? pending.attackerUnitIds : pending.defenderUnitIds;
  const options = attacker ? pending.attackerOptions : pending.defenderOptions;
  const sideId = attacker ? combat.side : oppositeSide(state, combat.side);
  const maxLoss = Math.min(options, remainingSteps(state, unitIds));
  if (!Number.isInteger(lossCount) || lossCount < 0 || lossCount > maxLoss) {
    throw new EngineError("INVALID_LOSS_COUNT", `${side} loss count must be 0..${maxLoss}`);
  }

  const preview = structuredClone(state);
  if (lossCount > 0) {
    allocateLoss(preview, unitIds, null, lossCount, [], lossUnitIds);
  }
  const survivingUnitIds = livingIds(preview, unitIds);
  const retreatDistance = options - lossCount;
  const forbidden = retreatForbiddenHexes(combat, sideId);
  const retreats = retreatDistance > 0
    ? legalRetreatPaths(preview, map, survivingUnitIds, retreatDistance, forbidden)
    : [];
  const unitRetreats = retreatDistance > 0
    ? perUnitRetreatPaths(preview, map, survivingUnitIds, retreatDistance, forbidden)
    : {};
  return {
    combatId,
    side: sideId,
    options,
    maxLoss,
    lossCount,
    retreatDistance,
    canLoss: maxLoss > 0,
    canRetreat: retreats.length > 0
      || Object.values(unitRetreats).some(paths => paths.length > 0),
    retreats,
    unitRetreats,
    survivingUnitIds,
    stepCapacity: Object.fromEntries(unitIds.map(unitId => {
      const unit = maybeUnit(state, unitId);
      return [unitId, unit ? Math.max(0, unit.steps - unit.stepLosses) : 0];
    })),
  };
}

function applySideChoice(
  state: GameState,
  map: MapDefinition,
  unitIds: string[],
  ratingUnitId: string | null,
  points: number,
  canLoss: boolean,
  retreats: RetreatPath[],
  choice: "loss" | "retreat" | undefined,
  retreatTo: HexId | undefined,
  label: string,
  events: GameEvent[],
  allowDecline = false,
  lossCount?: number,
  lossUnitIds: string[] = [],
  mixedRetreats: RetreatPath[] = [],
  individualRetreats?: Record<string, RetreatPath[]>,
  individualRetreatTo?: Record<string, HexId>,
): "loss" | "retreat" | "none" {
  if (points <= 0) return "none";
  if (lossCount !== undefined) {
    if (!Number.isInteger(lossCount) || lossCount < 0 || lossCount > points) {
      throw new EngineError("INVALID_LOSS_COUNT", `${label} loss count must be 0..${points}`);
    }
    if (lossCount > 0) {
      if (!canLoss) {
        throw new EngineError("OPTIONS_REQUIRE_RETREAT", `${label} no longer has enough steps to take the loss`);
      }
      allocateLoss(state, unitIds, ratingUnitId, lossCount, events, lossUnitIds);
    }
    const retreatDistance = points - lossCount;
    if (retreatDistance <= 0) return lossCount > 0 ? "loss" : "none";
    if (individualRetreatTo) {
      if (!individualRetreats) {
        throw new EngineError("RETREAT_REQUIRED", `${label} has no per-unit retreat options`);
      }
      performIndividualRetreats(state, map, livingIds(state, unitIds), individualRetreats, individualRetreatTo, events);
      return "retreat";
    }
    const path = retreatTo
      ? mixedRetreats.find(candidate => candidate.hex === retreatTo)
      : mixedRetreats.length === 1 ? mixedRetreats[0] : undefined;
    if (!path) {
      throw new EngineError("RETREAT_REQUIRED", `${label} must select a legal retreat destination`);
    }
    performRetreat(state, map, livingIds(state, unitIds), path, events);
    return "retreat";
  }
  if (!choice) {
    if (allowDecline) return "none";
    throw new EngineError("COMBAT_CHOICE_REQUIRED", `${label} must choose loss or retreat`);
  }
  if (choice === "loss") {
    if (!canLoss) {
      throw new EngineError("OPTIONS_REQUIRE_RETREAT", `${label} no longer has enough steps to take the loss`);
    }
    allocateLoss(state, unitIds, ratingUnitId, points, events, lossUnitIds);
    return "loss";
  }
  if (individualRetreatTo) {
    if (!individualRetreats) {
      throw new EngineError("RETREAT_REQUIRED", `${label} has no per-unit retreat options`);
    }
    performIndividualRetreats(state, map, livingIds(state, unitIds), individualRetreats, individualRetreatTo, events);
    return "retreat";
  }
  const path = retreatTo
    ? retreats.find(candidate => candidate.hex === retreatTo)
    : retreats.length === 1 ? retreats[0] : undefined;
  if (!path) {
    throw new EngineError("RETREAT_REQUIRED", `${label} must select a legal retreat destination`);
  }
  performRetreat(state, map, unitIds, path, events);
  return "retreat";
}

export function chooseCombat(
  state: GameState,
  map: MapDefinition,
  action: Extract<GameAction, { type: "COMBAT_CHOICE" }>,
  events: GameEvent[],
): void {
  const pending = state.pendingCombat;
  if (!pending) {
    throw new EngineError("NO_PENDING_COMBAT", "there is no combat result awaiting a choice");
  }
  if (pending.combatId !== action.combatId) {
    throw new EngineError("COMBAT_NOT_PENDING", `combat ${action.combatId} is not the pending combat`);
  }
  const combat = state.combats.find(candidate => candidate.id === pending.combatId);
  if (!combat) throw new EngineError("COMBAT_NOT_FOUND", `unknown combat: ${pending.combatId}`);

  if (pending.stage === "advance") {
    if (action.advance === false) {
      // explicit "no advance"
    } else if (Array.isArray(action.advanceUnitIds)) {
      performAdvance(state, map, combat, events, action.advanceUnitIds);
    } else {
      performAdvance(state, map, combat, events);
    }
    state.pendingCombat = null;
    events.push({ type: "COMBAT_CHOICE_MADE", combatId: combat.id });
    return;
  }

  const attackerChoice = applySideChoice(
    state,
    map,
    livingIds(state, pending.attackerUnitIds),
    null,
    pending.attackerOptions,
    pending.attackerCanLoss,
    pending.attackerRetreats,
    action.attackerOption,
    action.attackerRetreatTo,
    "attacker",
    events,
    false,
    action.attackerLossCount,
    action.attackerLossUnitIds,
    action.attackerLossCount !== undefined && action.attackerLossCount < pending.attackerOptions
      ? legalRetreatPaths(
        state,
        map,
        livingIds(state, pending.attackerUnitIds),
        pending.attackerOptions - action.attackerLossCount,
        retreatForbiddenHexes(combat, combat.side),
      )
      : pending.attackerRetreats,
    action.attackerLossCount !== undefined && action.attackerLossCount < pending.attackerOptions
      ? perUnitRetreatPaths(
        state,
        map,
        livingIds(state, pending.attackerUnitIds),
        pending.attackerOptions - action.attackerLossCount,
        retreatForbiddenHexes(combat, combat.side),
      )
      : pending.attackerUnitRetreats,
    action.attackerUnitRetreats,
  );
  const defenderChoice = applySideChoice(
    state,
    map,
    livingIds(state, pending.defenderUnitIds),
    null,
    pending.defenderOptions,
    pending.defenderCanLoss,
    pending.defenderRetreats,
    action.defenderOption,
    action.defenderRetreatTo,
    "defender",
    events,
    // OCS 9.10c: if the attacker retreated, the defender may ignore its
    // optional result.
    attackerChoice === "retreat",
    action.defenderLossCount,
    action.defenderLossUnitIds,
    action.defenderLossCount !== undefined && action.defenderLossCount < pending.defenderOptions
      ? legalRetreatPaths(
        state,
        map,
        livingIds(state, pending.defenderUnitIds),
        pending.defenderOptions - action.defenderLossCount,
        retreatForbiddenHexes(combat, oppositeSide(state, combat.side)),
      )
      : pending.defenderRetreats,
    action.defenderLossCount !== undefined && action.defenderLossCount < pending.defenderOptions
      ? perUnitRetreatPaths(
        state,
        map,
        livingIds(state, pending.defenderUnitIds),
        pending.defenderOptions - action.defenderLossCount,
        retreatForbiddenHexes(combat, oppositeSide(state, combat.side)),
      )
      : pending.defenderUnitRetreats,
    action.defenderUnitRetreats,
  );
  grantExploitResult(state, combat, attackerChoice === "retreat", events);
  events.push({
    type: "COMBAT_CHOICE_MADE",
    combatId: combat.id,
    attackerOption: attackerChoice === "none" ? undefined : attackerChoice,
    defenderOption: defenderChoice === "none" ? undefined : defenderChoice,
  });
  finishAfterChoices(state, map, combat, pending, "ask", action.advance, events);
}

function combatColumnsIndex(terrain: CombatTerrainClass, label: string): number {
  return combatColumns(terrain).findIndex(column => column.label === label);
}

export const OVERRUN_MP_COST = 3;

/**
 * OCS 8.0 overrun: move the attacking stack adjacent to the target (roads
 * prohibited for this move, 8.1c), pay a flat 3 MP per unit (8.1a), then
 * resolve a regular combat immediately with improved surprise odds.
 */
export function declareOverrun(
  state: GameState,
  map: MapDefinition,
  action: Extract<GameAction, { type: "OVERRUN" }>,
  events: GameEvent[],
): void {
  if (state.phase !== "movement" && state.phase !== "reaction" && state.phase !== "exploit") {
    throw new EngineError("WRONG_PHASE", "overruns happen during a movement, reaction, or exploitation phase");
  }
  assertUnique(action.attackerUnitIds, "DUPLICATE_ATTACKER", "attacker unit");
  if (action.attackerUnitIds.length === 0) {
    throw new EngineError("NO_ATTACKERS", "at least one attacking unit is required");
  }
  const target = canonicalHexId(action.defenderHex);
  const attackers = action.attackerUnitIds.map(unitId => findUnit(state, unitId));
  const origin = attackers[0].hex;
  if (!origin) throw new EngineError("UNIT_OFF_MAP", "off-map units cannot overrun");
  if (attackers.length > 1) {
    const phaseStart = attackers.map(unit => state.phaseStartHexes?.[unit.id] ?? null);
    if (phaseStart.some(hex => hex !== phaseStart[0])) {
      throw new EngineError(
        "STACK_NOT_TOGETHER_AT_PHASE_START",
        "overrunning units must have started the phase stacked together (OCS 8.1a)",
      );
    }
  }
  for (const unit of attackers) {
    if (unit.side !== state.currentSide) {
      throw new EngineError("WRONG_SIDE", "attacker does not belong to the active side");
    }
    if (unit.hex !== origin) {
      throw new EngineError("STACK_NOT_COLOCATED", "overrun attackers must start stacked together (OCS 8.1)");
    }
    if (!isGroundAttacker(unit)) throw new EngineError("NOT_COMBAT_UNIT", `${unit.id} cannot attack`);
    if (unit.attack < 0) throw new EngineError("UNIT_CANNOT_ATTACK", `${unit.id} has no attack strength`);
    if (unit.disrupted) {
      throw new EngineError("DG_CANNOT_OVERRUN", `${unit.id} is DG and cannot overrun (OCS 5.10b)`);
    }
    if (!unit.supplied && !dumpsEnabled(state)) {
      throw new EngineError("OUT_OF_SUPPLY", `${unit.id} is out of supply and cannot overrun (OCS 12.8d)`);
    }
    if (!canOverrunInPhase(state, unit)) {
      throw new EngineError(
        "WRONG_MODE",
        state.phase === "reaction"
          ? `${unit.id} must be a released Reserve to overrun in the Reaction Phase (OCS 5.7b)`
          : state.phase === "exploit"
            ? `${unit.id} is neither in Exploitation mode nor a released Reserve (OCS 11.0a)`
            : `${unit.id} cannot overrun in its current mode`,
      );
    }
    if (unit.remainingMA < OVERRUN_MP_COST) {
      throw new EngineError("INSUFFICIENT_MA", `${unit.id} needs at least ${OVERRUN_MP_COST} MP to overrun (OCS 8.1a)`);
    }
  }

  const defenders = unitsInHex(state, target).filter(unit => unit.side !== state.currentSide);
  if (!defenders.some(unit => isCombatUnit(unit))) {
    throw new EngineError("NO_DEFENDERS", `target hex ${target} has no enemy combat units`);
  }
  if (defenders.some(unit => unit.side !== defenders[0].side)) {
    throw new EngineError("MIXED_DEFENDERS", "target contains units from more than one enemy side");
  }

  if (!adjacentHexes(map, origin).includes(target)) {
    const reach = reachableHexes(state, map, action.attackerUnitIds, { ignoreRoads: true });
    const staging = reach
      .filter(candidate => adjacentHexes(map, candidate.hex).includes(target))
      .sort((left, right) => left.cost - right.cost)[0];
    if (!staging) {
      throw new EngineError("UNREACHABLE", `no hex adjacent to ${target} is reachable without roads`);
    }
    for (const unit of attackers) {
      const from = canonicalHexId(unit.hex!);
      unit.hex = staging.hex;
      unit.remainingMA -= staging.perUnit[unit.id];
      unit.moved = true;
      events.push({
        type: "MOVE_HEX",
        unitId: unit.id,
        from,
        to: staging.hex,
        cost: staging.perUnit[unit.id],
        enteredZOC: false,
      });
    }
    events.push({
      type: "MOVE_PATH",
      unitIds: [...action.attackerUnitIds],
      from: canonicalHexId(origin),
      to: staging.hex,
      path: staging.path,
      costs: staging.perUnit,
      totalCosts: staging.perUnit,
    });
  }

  const approachHex = canonicalHexId(attackers[0].hex!);
  for (const unit of attackers) {
    // OCS 8.1b: use the actual hex the overrun is launched from, not an
    // arbitrary neighbour of the target (river/hexside costs depend on it).
    const targetCost = entryCost({
      map,
      from: approachHex,
      to: target,
      movementType: movementTypeForMode(unit) ?? "leg",
      weather: state.weather ?? "dry",
      ignoreRoads: true,
      bridges: bridgeHexesForSide(state, unit.side),
    });
    if (!Number.isFinite(targetCost) || targetCost > OVERRUN_MP_COST) {
      throw new EngineError("OVERRUN_TERRAIN", `target hex costs ${unit.id} more than ${OVERRUN_MP_COST} MP to enter (OCS 8.1b)`);
    }
  }

  for (const unit of attackers) {
    if (unit.remainingMA < OVERRUN_MP_COST) {
      throw new EngineError("INSUFFICIENT_MA", `${unit.id} cannot pay the ${OVERRUN_MP_COST} MP overrun cost after approach`);
    }
  }
  for (const unit of attackers) {
    unit.remainingMA -= OVERRUN_MP_COST;
  }

  const defenderCombatUnits = defenders.filter(isCombatUnit);
  const combatId = `C${state.combats.length + 1}`;
  const supply = reserveCombatSupply(
    state,
    map,
    combatId,
    attackers,
    defenderCombatUnits,
    events,
    {
      attackerDumpId: action.attackerSupplyDumpId,
      defenderDumpId: action.defenderSupplyDumpId,
      attackerAllocations: action.attackerSupplyAllocations,
      defenderAllocations: action.defenderSupplyAllocations,
      attackerUseInternalStock: action.attackerUseInternalStock,
      defenderUseInternalStock: action.defenderUseInternalStock,
      defenderRefusesSupply: action.defenderRefusesSupply,
    },
  );
  if (supply.attacker.enabled && !supply.attackerHas) {
    throw new EngineError("NO_COMBAT_SUPPLY", "attacker has no combat supply (OCS 12.4)");
  }
  const terrainHex = chosenTerrainHex(map, target, action.defenderTerrainHex);
  const attackerHexes = [...new Set(attackers.map(unit => canonicalHexId(unit.hex!)))];
  const attackerTerrainHexes = attackerTerrainChoice(
    map,
    target,
    attackerHexes,
    action.attackerTerrainHexes,
  );
  const attackerTotal = attackerStrength(
    state,
    map,
    action.attackerUnitIds,
    target,
    supply.attackerHas,
    terrainHex,
    attackerTerrainHexes,
  );
  const defenderTotal = defenderStrength(state, map, target, supply.defenderHas, terrainHex);
  const terrain = terrainCombatClass(map, terrainHex);
  const combat: CombatDeclaration = {
    id: combatId,
    attackerUnitIds: [...action.attackerUnitIds],
    defenderHex: target,
    terrainHex,
    attackerHexes,
    attackerTerrainHexes,
    attackerStrength: attackerTotal,
    defenderStrength: defenderTotal,
    terrainClass: terrain,
    status: "declared",
    kind: "overrun",
    phase: state.phase,
    side: state.currentSide,
    attackerCombatSupplyT: supply.attacker.costT,
    defenderCombatSupplyT: supply.defender.costT,
    attackerCombatSupplyDumpId: supply.attacker.dumpId,
    defenderCombatSupplyDumpId: supply.defender.dumpId,
    attackerCombatSupplyDumpIds: supply.attacker.dumpIds,
    defenderCombatSupplyDumpIds: supply.defender.dumpIds,
    attackerCombatSupplyAllocations: action.attackerSupplyAllocations,
    defenderCombatSupplyAllocations: action.defenderSupplyAllocations,
    attackerHasCombatSupply: supply.attackerHas,
    defenderHasCombatSupply: supply.defenderHas,
    enemyHexesAtStart: enemyHexesAtStart(state, state.currentSide),
    defenderEnemyHexesAtStart: enemyHexesAtStart(state, oppositeSide(state, state.currentSide)),
  };
  state.combats.push(combat);
  events.push({
    type: "OVERRUN_DECLARED",
    combatId: combat.id,
    attackerUnitIds: combat.attackerUnitIds,
    defenderHex: target,
    attackerStrength: attackerTotal,
    defenderStrength: defenderTotal,
    terrainClass: terrain,
  });

  const advanceFrom = canonicalHexId(attackers[0].hex!);
  resolveCombatRecord(state, map, combat, {
    dice: action.dice,
    attackerRatingUnitId: action.attackerRatingUnitId,
    defenderRatingUnitId: action.defenderRatingUnitId,
    autoChoices: true,
    advanceMode: "auto",
  }, events);

  const survivors = livingIds(state, combat.attackerUnitIds);
  const advanced = survivors.filter(unitId => maybeUnit(state, unitId)?.hex === target);
  if (advanced.length > 0) {
    events.push({ type: "OVERRUN_ADVANCE", unitIds: advanced, from: advanceFrom, to: target });
  }
  for (const unitId of survivors) {
    const unit = findUnit(state, unitId);
    if (advanced.includes(unitId)) unit.zocStopped = false;
  }
}
