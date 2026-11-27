import type { UnitClass, UnitInstance, UnitType } from "../types.ts";

/** Infer the broad unit class from the counter type for legacy data. */
export function unitClassOf(type: UnitType): UnitClass {
  if (type === "aircraft" || type === "glider") return "air";
  if (type === "naval") return "naval";
  if (type === "formation") return "marker";
  return "ground";
}

/**
 * OCS 4.6/9.11d: a multi-step unit loses one RE for each step loss. Aircraft
 * and formation markers never count against the ground stacking limit.
 */
export function effectiveStackPoints(unit: UnitInstance): number {
  if (unit.unitClass === "air" || unit.unitClass === "naval" || unit.unitClass === "marker") return 0;
  if (unit.steps > 1) return Math.max(0, unit.stackPoints - Math.max(0, unit.stepLosses));
  return unit.stackPoints;
}

/** Ground units that can be attacked, defend a hex, and count for stacking. */
export function isGroundCombatUnit(unit: UnitInstance): boolean {
  return unit.unitClass === "ground";
}

/** Units that may initiate a ground attack or overrun. */
export function isGroundAttacker(unit: UnitInstance): boolean {
  return isGroundCombatUnit(unit) && unit.type !== "headquarters" && unit.attack >= 0;
}

/** Aircraft are 2-step units but never use ground step-loss rules for RE. */
export function isAircraft(unit: UnitInstance): boolean {
  return unit.unitClass === "air";
}

/**
 * OCS 4.7b transport equivalent: leg-MP units with an MA of 1-6 use half
 * their RE size; every other ground unit uses its full RE size.
 */
export function transportEquivalent(unit: UnitInstance): number {
  const re = effectiveStackPoints(unit);
  if (re <= 0) return 0;
  const movementType = unit.moveModeMovementType ?? unit.movementType ?? "leg";
  const ma = unit.moveModeMA ?? unit.movementAllowance;
  if (movementType === "leg" && ma >= 1 && ma <= 6) return re / 2;
  return re;
}
