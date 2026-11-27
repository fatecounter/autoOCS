import type { GameState, GameEvent, MapDefinition, MovementType, Phase, Side, UnitMode } from "../types.ts";
import { applySupply } from "./supply.ts";
import { oppositeSide } from "./sides.ts";
import { processReinforcements, startNewTurn } from "./campaign.ts";
import { weatherZeroesGroundMA } from "./weather.ts";

export { oppositeSide } from "./sides.ts";

export const PHASE_ORDER = [
  "supply",
  "reinforcement",
  "reaction",
  "movement",
  "combat",
  "exploit",
  "end",
] as const;

export function nextPhase(phase: Phase, sequence: readonly Phase[] = PHASE_ORDER): Phase {
  const index = sequence.indexOf(phase);
  if (index < 0) throw new Error(`unknown phase: ${phase}`);
  return sequence[(index + 1) % sequence.length];
}

export function effectiveMovementAllowance(
  movementAllowance: number,
  mode: UnitMode,
  faces?: { moveModeMA?: number; reserveFace?: "combat" | "movement" | null },
): number {
  const face = mode === "reserve" ? (faces?.reserveFace ?? "combat") : mode;
  if (mode === "strategic") return 0;
  const base = printedFaceMovementAllowance(movementAllowance, face, faces?.moveModeMA);
  if (mode === "reserve") return Math.max(0, Math.floor(base / 4));
  return base;
}

/**
 * MA printed on one face. Units imported with a separate movement face use
 * `moveModeMA` there; units without that data treat `movementAllowance` as the
 * movement face and halve it on the combat face.
 */
function printedFaceMovementAllowance(
  movementAllowance: number,
  face: "combat" | "movement",
  moveModeMA?: number,
): number {
  if (movementAllowance <= 0) return 0;
  if (face === "movement") return moveModeMA ?? movementAllowance;
  return moveModeMA === undefined ? Math.floor(movementAllowance / 2) : movementAllowance;
}

/** Printed MA of the face currently showing (Reserve remembers its face, OCS 5.7a). */
export function faceMovementAllowance(unit: {
  movementAllowance: number;
  mode: UnitMode;
  moveModeMA?: number;
  reserveFace?: "combat" | "movement" | null;
}): number {
  const face = unit.mode === "reserve" ? (unit.reserveFace ?? "combat") : unit.mode;
  return printedFaceMovementAllowance(unit.movementAllowance, face, unit.moveModeMA);
}

function activeFaceMode(unit: {
  mode: UnitMode;
  reserveFace?: "combat" | "movement" | null;
}): "combat" | "movement" {
  if (unit.mode === "reserve") return unit.reserveFace ?? "combat";
  return unit.mode;
}

function standardFaceMA(unit: {
  movementAllowance: number;
  mode: UnitMode;
  moveModeMA?: number;
  reserveFace?: "combat" | "movement" | null;
}): number {
  return printedFaceMovementAllowance(unit.movementAllowance, activeFaceMode(unit), unit.moveModeMA);
}

/** OCS 5.7/5.9: phase-specific movement allowance for one unit. */
export function movementAllowanceFor(
  state: GameState,
  unit: {
    side: Side;
    type?: string;
    airHQCommand?: string;
    movementAllowance: number;
    mode: UnitMode;
    moveModeMA?: number;
    reserveFace?: "combat" | "movement" | null;
    releasedReserve?: boolean;
    exploitMode?: boolean;
    disrupted?: boolean;
  },
): number {
  if ((unit.type === "formation" && !unit.airHQCommand) || unit.type === "aircraft" || unit.type === "glider") return 0;
  if (unit.side !== state.currentSide) return 0;
  if (unit.mode === "strategic") return 0;
  // TTW 1.8 Thaw: ground MA is zero; only rail movement remains legal.
  if (weatherZeroesGroundMA(state)) return 0;
  const base = (() => {
    if (state.phase === "reaction") {
      if (!unit.releasedReserve) return 0;
      return Math.max(0, Math.floor(faceMovementAllowance(unit) / 2));
    }
    if (state.phase === "exploit") {
      if (unit.releasedReserve) return faceMovementAllowance(unit);
      if (unit.exploitMode) return Math.max(0, Math.floor(faceMovementAllowance(unit) / 2));
      return 0;
    }
    if (state.phase === "movement") {
      if (unit.mode === "reserve") {
        return Math.max(0, Math.floor(faceMovementAllowance(unit) / 4));
      }
      return standardFaceMA(unit);
    }
    return 0;
  })();
  // OCS 5.10b: DG halves movement allowance.
  return unit.disrupted ? Math.floor(base / 2) : base;
}

export function canMoveInPhase(
  state: GameState,
  unit: {
    side: Side;
    type?: string;
    airHQCommand?: string;
    mode: UnitMode;
    releasedReserve?: boolean;
    exploitMode?: boolean;
  },
): boolean {
  if (unit.side !== state.currentSide
    || (unit.type === "formation" && !unit.airHQCommand)
    || unit.type === "aircraft"
    || unit.type === "glider"
    || unit.mode === "strategic") return false;
  if (state.phase === "movement") return true;
  if (state.phase === "reaction") return Boolean(unit.releasedReserve);
  if (state.phase === "exploit") return Boolean(unit.releasedReserve || unit.exploitMode);
  return false;
}

export function canGroundAttackInPhase(
  state: GameState,
  unit: {
    side: Side;
    type?: string;
    mode: UnitMode;
    releasedReserve?: boolean;
    exploitMode?: boolean;
  },
): boolean {
  if (unit.side !== state.currentSide || unit.mode === "reserve" || unit.mode === "strategic" || unit.type === "aircraft" || unit.type === "glider") return false;
  if (state.phase === "combat") return true;
  if (state.phase === "exploit") return Boolean(unit.releasedReserve || unit.exploitMode);
  return false;
}

export function canOverrunInPhase(
  state: GameState,
  unit: {
    side: Side;
    type?: string;
    mode: UnitMode;
    releasedReserve?: boolean;
    exploitMode?: boolean;
  },
): boolean {
  if (unit.side !== state.currentSide || unit.mode === "reserve" || unit.mode === "strategic" || unit.type === "aircraft" || unit.type === "glider") return false;
  if (state.phase === "movement") return true;
  if (state.phase === "reaction") return Boolean(unit.releasedReserve);
  if (state.phase === "exploit") return Boolean(unit.releasedReserve || unit.exploitMode);
  return false;
}

export function movementTypeForMode(unit: {
  movementType?: MovementType;
  moveModeMovementType?: MovementType;
  mode: UnitMode;
  reserveFace?: "combat" | "movement" | null;
}): MovementType | undefined {
  const face = unit.mode === "reserve" ? (unit.reserveFace ?? "combat") : unit.mode;
  if (face === "movement" && unit.moveModeMovementType) return unit.moveModeMovementType;
  return unit.movementType;
}

export function resetSideMovement(state: GameState): void {
  for (const unit of state.units) {
    if (unit.side !== state.currentSide) continue;
    unit.remainingMA = movementAllowanceFor(state, unit);
    unit.moved = false;
    unit.zocStopped = false;
  }
}

export function advancePhase(state: GameState, map: MapDefinition, events: GameEvent[]): void {
  const from = state.phase;
  const to = nextPhase(from, state.phaseSequence);
  const previousSide = state.currentSide;
  state.phase = to;
  events.push({ type: "PHASE_ADVANCED", side: previousSide, from, to });

  // Moved shading is a within-phase indicator; clear it whenever a new
  // sub-phase starts so combat/reaction never shows stale movement shadows.
  for (const unit of state.units) {
    unit.moved = false;
    unit.zocStopped = false;
    state.phaseStartHexes = state.phaseStartHexes ?? {};
    state.phaseStartHexes[unit.id] = unit.hex;
    // OCS 12.5c: single-unit fuel lasts only to the end of the phase.
    if (unit.fuelMethod === "single") {
      unit.fueled = false;
      unit.fuelSourceId = null;
      unit.fuelMethod = null;
    }
  }

  // OCS 7.0: the non-phasing player acts in the Reaction Phase.
  if (to === "reaction") {
    state.currentSide = oppositeSide(state, state.turnSide);
    for (const unit of state.units) {
      if (unit.side !== state.currentSide) continue;
      unit.remainingMA = movementAllowanceFor(state, unit);
    }
  }

  if (to === "movement") {
    state.currentSide = state.turnSide;
    // A Reserve released during Reaction has done its job; it is a normal
    // unit again once the phasing player resumes moving.
    for (const unit of state.units) {
      if (unit.side === state.turnSide) continue;
      unit.releasedReserve = false;
    }
    resetSideMovement(state);
  }

  if (to === "combat") {
    state.currentSide = state.turnSide;
  }

  // OCS 11.0: only Exploitation-mode units and released Reserves move here.
  if (to === "exploit") {
    state.currentSide = state.turnSide;
    for (const unit of state.units) {
      if (unit.side !== state.currentSide) continue;
      unit.remainingMA = movementAllowanceFor(state, unit);
    }
  }

  if (to !== "end") {
    if (to === "reinforcement") {
      processReinforcements(state, events);
    }
    events.push({ type: "PHASE_START", side: state.currentSide, phase: to });
    return;
  }

  const endingSide = state.turnSide;
  const nextSide = oppositeSide(state, endingSide);
  // OCS 12.5d: HQ/formation fuel markers are removed in the friendly cleanup
  // phase, which this engine represents when the side turn ends.
  const clearedExploit: string[] = [];
  const clearedTrainbusting: string[] = [];
  const recovered: string[] = [];
  for (const unit of state.units) {
    if (unit.side !== endingSide) continue;
    unit.fueled = false;
    unit.fuelSourceId = null;
    unit.fuelMethod = null;
    if (unit.exploitMode) clearedExploit.push(unit.id);
    unit.exploitMode = false;
    unit.releasedReserve = false;
    // OCS 5.10: the side's DG markers are removed in its cleanup phase.
    if (unit.disrupted) {
      unit.disrupted = false;
      if (unit.hex) recovered.push(unit.id);
    }
  }
  // OCS 14.8d: a Trainbusting marker is removed in the enemy cleanup phase.
  if (state.trainbusting?.length) {
    state.trainbusting = state.trainbusting.filter(marker => {
      if (marker.owner === endingSide) return true;
      clearedTrainbusting.push(marker.hex);
      return false;
    });
  }
  if (clearedExploit.length) {
    events.push({ type: "EXPLOIT_CLEARED", side: endingSide, unitIds: clearedExploit });
  }
  for (const unitId of recovered) {
    const unit = state.units.find(candidate => candidate.id === unitId);
    if (unit?.hex) events.push({ type: "UNIT_RECOVERED", unitId, hex: unit.hex });
  }
  // Reserve markers persist until released or broken by enemy contact (5.7d).
  const played = [...(state.turnSidesPlayed ?? []), endingSide];
  const newGameTurn = played.length >= state.sides.length;
  state.turnSidesPlayed = newGameTurn ? [] : played;
  state.turnSide = nextSide;
  state.currentSide = nextSide;
  state.phase = "supply";
  state.combats = [];
  state.pendingCombat = null;
  state.barrages = [];
  state.airMissions = [];
  for (const unit of state.units) {
    unit.moved = false;
    unit.zocStopped = false;
  }

  if (newGameTurn) {
    startNewTurn(state, events);
  }

  events.push(...applySupply(state, map, state.currentSide));
  events.push({ type: "PHASE_START", side: state.currentSide, phase: "supply" });
}
