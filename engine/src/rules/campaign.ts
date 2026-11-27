import type {
  FlightWeather,
  GameAction,
  GameEvent,
  GameState,
  HexId,
  MapDefinition,
  ReinforcementDefinition,
  ReinforcementSupply,
  Side,
  SupplyAllocation,
  UnitInstance,
  UnitSetup,
} from "../types.ts";
import { EngineError } from "../types.ts";
import { canonicalHexId, hexDistance } from "../hex-model.ts";
import { die, rollTwo } from "./rng.ts";
import { oppositeSide } from "./sides.ts";
import { createUnitInstance } from "./unit-factory.ts";
import { effectiveStackPoints, isGroundAttacker, isGroundCombatUnit, transportEquivalent } from "./unit-values.ts";
import { isRailStationHex, railNetworkForSide } from "./rail.ts";
import { combatSupplyQuote } from "./supply.ts";
import { weatherProhibitsConstruction } from "./weather.ts";

export function rollWeather(
  state: GameState,
): { weather: NonNullable<GameState["weather"]>; dice: number[]; drm: number } {
  const table = state.weatherTable;
  if (!table?.entries?.length) {
    return { weather: state.weather ?? "dry", dice: [], drm: 0 };
  }
  const diceCount = table.dice ?? 2;
  const dice = Array.from({ length: diceCount }, () => die(state));
  const total = dice.reduce((sum, value) => sum + value, 0);
  const rows = table.entries.filter(entry =>
    (entry.fromTurn === undefined || state.turn >= entry.fromTurn)
    && (entry.toTurn === undefined || state.turn <= entry.toTurn),
  );
  const entry = rows.find(row =>
    !row.roll || (total >= row.roll[0] && total <= row.roll[1]),
  ) ?? rows[0];
  return {
    weather: entry?.weather ?? "dry",
    dice,
    drm: entry?.drm ?? 0,
  };
}

/**
 * TTW 1.8: roll the separate flight condition after the ground condition is
 * known. The table is keyed by ground weather and a 1d6/2d6 total.
 */
export function rollFlightWeather(
  state: GameState,
  groundWeather: NonNullable<GameState["weather"]>,
  diceOverride?: number[],
): { flightWeather: FlightWeather; dice: number[] } {
  const rules = state.titleRules?.weather.flight;
  if (!rules) return { flightWeather: "normal", dice: [] };
  const band = rules.byGround[groundWeather];
  if (!band) return { flightWeather: "normal", dice: [] };
  const dice = diceOverride?.length
    ? diceOverride.slice(0, rules.dice)
    : Array.from({ length: rules.dice }, () => die(state));
  const total = dice.reduce((sum, value) => sum + value, 0);
  const within = (range?: [number, number]): boolean =>
    Boolean(range && total >= range[0] && total <= range[1]);
  if (within(band.normal)) return { flightWeather: "normal", dice };
  if (within(band.limited)) return { flightWeather: "limited", dice };
  if (within(band.noFlight)) return { flightWeather: "noFlight", dice };
  return { flightWeather: "normal", dice };
}

/**
 * Roll weather and initiative for a new game turn. The weather roll happens
 * first; initiative then decides which side takes the first player turn.
 */
export function startNewTurn(state: GameState, events: GameEvent[]): void {
  const fromTurn = state.turn;
  state.turn += 1;

  const weather = rollWeather(state);
  state.weather = weather.weather;
  const flight = rollFlightWeather(state, weather.weather);
  state.flightWeather = flight.flightWeather;
  events.push({
    type: "WEATHER_DETERMINED",
    turn: state.turn,
    weather: weather.weather,
    flightWeather: flight.flightWeather,
    flightDice: flight.dice,
    dice: weather.dice,
    drm: weather.drm,
  });

  let firstSide = state.firstSide;
  if (state.initiativeEnabled) {
    const rolls: Record<Side, number> = {};
    for (const side of state.sides) {
      rolls[side] = die(state) + die(state);
    }
    const ordered = [...state.sides].sort((left, right) =>
      rolls[right] - rolls[left] || state.sides.indexOf(left) - state.sides.indexOf(right),
    );
    firstSide = ordered[0];
    state.initiativeSide = firstSide;
    state.initiativeRoll = rolls;
    events.push({
      type: "INITIATIVE_DETERMINED",
      turn: state.turn,
      side: firstSide,
      rolls,
    });
  } else {
    state.initiativeSide = null;
    state.initiativeRoll = {};
  }

  state.turnSide = firstSide;
  state.currentSide = firstSide;
  state.railUsed = Object.fromEntries(state.sides.map(side => [side, 0]));
  events.push({
    type: "TURN_ADVANCED",
    fromTurn,
    toTurn: state.turn,
    side: firstSide,
  });
}

export function chooseInitiative(
  state: GameState,
  action: Extract<GameAction, { type: "CHOOSE_INITIATIVE" }>,
  events: GameEvent[],
): void {
  if (state.phase !== "supply") {
    throw new EngineError("WRONG_PHASE", "initiative may be chosen only at the start of the supply phase");
  }
  if (!state.sides.includes(action.side)) {
    throw new EngineError("UNKNOWN_SIDE", `${action.side} is not a scenario side`);
  }
  if (!state.initiativeEnabled) {
    throw new EngineError("NO_INITIATIVE", "this scenario does not use initiative");
  }
  state.turnSide = action.side;
  state.currentSide = action.side;
  state.initiativeSide = action.side;
  events.push({ type: "INITIATIVE_CHOSEN", turn: state.turn, side: action.side });
}

/**
 * Candidate arrival hexes shown to the player. A fixed scenario hex wins;
 * otherwise a group may use all printed off-board entry points. Reinforcements
 * are never placed automatically, so every candidate in this list is clickable.
 */
function reinforcementCandidateHexes(
  state: GameState,
  group: ReinforcementDefinition,
): HexId[] {
  if (group.hex) return [canonicalHexId(group.hex)];
  if (group.entry === "friendly-hq") {
    return [...new Set(state.units
      .filter(unit =>
        unit.side === group.side
        && unit.hex
        && unit.type === "headquarters"
        && unit.unitClass === "ground"
      )
      .map(unit => canonicalHexId(unit.hex!)))];
  }
  if (group.entry === "friendly-airbase") {
    return [...new Set((state.airbases ?? [])
      .filter(base => base.side === group.side)
      .map(base => canonicalHexId(base.hex)))];
  }
  if (group.entry === "friendly-hq-airbase") {
    return [...new Set([
      ...state.units
        .filter(unit =>
          unit.side === group.side
          && unit.hex
          && unit.type === "headquarters"
          && unit.unitClass === "ground"
        )
        .map(unit => canonicalHexId(unit.hex!)),
      ...(state.airbases ?? [])
        .filter(base => base.side === group.side)
        .map(base => canonicalHexId(base.hex)),
    ])];
  }
  const unitHexes = [...new Set(group.units
    .map(unit => unit.hex)
    .filter((hex): hex is HexId => Boolean(hex))
    .map(hex => canonicalHexId(hex)))];
  if (unitHexes.length) return unitHexes;
  if (group.entry) {
    const area = state.offboardAreas?.find(candidate => candidate.id === group.entry);
    return [...new Set((area?.entryHexes ?? []).map(hex => canonicalHexId(hex)))];
  }
  return [];
}

function queueReinforcement(
  state: GameState,
  reinforcementId: string,
  kind: "schedule" | "breakout",
  side: Side,
  units: UnitSetup[],
  candidateHexes: HexId[],
  supplies: ReinforcementSupply[],
  events: GameEvent[],
): void {
  const pendingId = `reinforce:${reinforcementId}`;
  if (state.pendingReinforcements?.some(pending => pending.id === pendingId)) return;
  if (!candidateHexes.length) {
    throw new EngineError(
      "REINFORCEMENT_HEX_REQUIRED",
      `reinforcement ${reinforcementId} needs a hex or an off-board entry with entryHexes`,
    );
  }
  for (const setup of units) {
    if (state.units.some(unit => unit.id === setup.unitId)) {
      throw new EngineError("DUPLICATE_UNIT", `reinforcement unit ${setup.unitId} already exists`);
    }
    if (!state.unitTemplates?.[setup.templateId]) {
      throw new EngineError(
        "TEMPLATE_NOT_FOUND",
        `reinforcement ${reinforcementId} references missing template ${setup.templateId}`,
      );
    }
  }
  const pendingSupplies = supplies.map((supply, index) => ({
    ...supply,
    id: supply.id ?? `${pendingId}:supply-${index + 1}`,
    sp: Math.max(0, Math.round(supply.sp)),
  })).filter(supply => supply.sp > 0);
  for (const supply of pendingSupplies) {
    if (state.supplyDumps?.some(dump => dump.id === supply.id)) {
      throw new EngineError("DUPLICATE_SUPPLY", `reinforcement supply ${supply.id} already exists`);
    }
  }
  if (!units.length && !pendingSupplies.length) {
    throw new EngineError(
      "REINFORCEMENT_EMPTY",
      `reinforcement ${reinforcementId} has neither units nor supplies`,
    );
  }
  const pending = {
    id: pendingId,
    reinforcementId,
    kind,
    side,
    turn: state.turn,
    units: units.map(setup => ({ ...setup, hex: null })),
    supplies: pendingSupplies,
    candidateHexes: [...candidateHexes],
  };
  state.pendingReinforcements = [...(state.pendingReinforcements ?? []), pending];
  events.push({
    type: "REINFORCEMENT_ARRIVAL_REQUIRED",
    reinforcementId,
    pendingId,
    side,
    unitIds: units.map(unit => unit.unitId),
    supplySp: pendingSupplies.reduce((sum, supply) => sum + supply.sp, 0),
    candidateHexes: pending.candidateHexes,
  });
}

/** Place one queued group at the hex clicked by the owning player. */
export function placeReinforcement(
  state: GameState,
  map: MapDefinition,
  action: Extract<GameAction, { type: "PLACE_REINFORCEMENT" }>,
  events: GameEvent[],
): void {
  if (state.phase !== "reinforcement") {
    throw new EngineError(
      "WRONG_PHASE",
      "reinforcements are placed only in the Reinforcement Phase (OCS 13.6)",
    );
  }
  const pending = (state.pendingReinforcements ?? [])
    .find(candidate => candidate.id === action.pendingId);
  if (!pending) {
    throw new EngineError(
      "REINFORCEMENT_NOT_PENDING",
      `unknown pending reinforcement: ${action.pendingId}`,
    );
  }
  if (pending.side !== state.currentSide) {
    throw new EngineError("WRONG_SIDE", "only the owning side may place this reinforcement");
  }
  const hex = canonicalHexId(action.hex);
  if (!pending.candidateHexes.includes(hex)) {
    throw new EngineError(
      "REINFORCEMENT_HEX_ILLEGAL",
      `${hex} is not a listed arrival hex for ${pending.reinforcementId}`,
    );
  }
  if (!map.hexes[hex]) {
    throw new EngineError("HEX_NOT_FOUND", `${hex} is not on the map`);
  }
  if (state.units.some(unit =>
    unit.hex === hex
    && unit.side !== pending.side
    && isGroundCombatUnit(unit)
  )) {
    throw new EngineError(
      "REINFORCEMENT_HEX_OCCUPIED",
      `an enemy combat unit occupies ${hex}`,
    );
  }
  for (const setup of pending.units) {
    if (state.units.some(unit => unit.id === setup.unitId)) {
      throw new EngineError("DUPLICATE_UNIT", `reinforcement unit ${setup.unitId} already exists`);
    }
    const template = state.unitTemplates?.[setup.templateId];
    if (!template) {
      throw new EngineError(
        "TEMPLATE_NOT_FOUND",
        `reinforcement ${pending.reinforcementId} references missing template ${setup.templateId}`,
      );
    }
  }
  const unitIds: string[] = [];
  for (const setup of pending.units) {
    const template = state.unitTemplates![setup.templateId];
    state.units.push(createUnitInstance({ ...setup, hex }, template));
    unitIds.push(setup.unitId);
  }
  const supplyDumpIds: string[] = [];
  let supplySp = 0;
  for (const supply of pending.supplies ?? []) {
    const sp = Math.max(0, Math.round(supply.sp));
    if (sp <= 0) continue;
    const dumpId = supply.id ?? `${pending.id}:supply-${supplyDumpIds.length + 1}`;
    if (state.supplyDumps.some(dump => dump.id === dumpId)) {
      throw new EngineError("DUPLICATE_SUPPLY", `supply dump ${dumpId} already exists`);
    }
    state.supplyDumps.push({
      id: dumpId,
      side: pending.side,
      hex,
      t: sp * 4,
      kind: "dump",
      name: supply.name ?? `${pending.side} ${sp} SP`,
    });
    supplyDumpIds.push(dumpId);
    supplySp += sp;
  }
  state.pendingReinforcements = (state.pendingReinforcements ?? [])
    .filter(candidate => candidate.id !== pending.id);
  if (pending.kind === "schedule") {
    const arrived = new Set(state.arrivedReinforcementIds ?? []);
    arrived.add(pending.reinforcementId);
    state.arrivedReinforcementIds = [...arrived];
  }
  events.push({
    type: "REINFORCEMENT_PLACED",
    reinforcementId: pending.reinforcementId,
    pendingId: pending.id,
    side: pending.side,
    unitIds,
    supplyDumpIds,
    supplySp,
    hex,
  });
  events.push({
    type: "REINFORCEMENT_ARRIVED",
    reinforcementId: pending.reinforcementId,
    side: pending.side,
    unitIds,
    hex,
  });
}

/**
 * OCS 12.8e breakout. A combat unit that is out of supply at the start of its
 * Movement Phase may try to filter back to friendly lines if it can reach a
 * supplied friendly combat unit within 15 hexes (straight distance).
 * 1-4 destroys the unit; 5-6 removes it from the map and schedules its return
 * as a reinforcement after 1d6 turns.
 */
export function attemptBreakout(
  state: GameState,
  map: MapDefinition,
  action: Extract<GameAction, { type: "BREAKOUT" }>,
  events: GameEvent[],
): void {
  if (state.phase !== "movement") {
    throw new EngineError("WRONG_PHASE", "breakout is attempted at the start of the Movement Phase (OCS 12.8e)");
  }
  const unit = state.units.find(candidate => candidate.id === action.unitId);
  if (!unit) throw new EngineError("UNIT_NOT_FOUND", `unknown unit: ${action.unitId}`);
  if (unit.side !== state.currentSide) {
    throw new EngineError("WRONG_SIDE", "only the active side may attempt breakout");
  }
  if (!unit.hex) throw new EngineError("UNIT_OFF_MAP", "off-map units cannot attempt breakout");
  if (!isGroundCombatUnit(unit) || unit.type === "headquarters") {
    throw new EngineError("NOT_COMBAT_UNIT", "only combat units may attempt breakout (OCS 12.8e)");
  }
  if (unit.supplied) {
    throw new EngineError("UNIT_SUPPLIED", `${unit.id} has a supply line and cannot break out`);
  }
  const printedMA = unit.moveModeMA ?? unit.movementAllowance;
  if (printedMA < 1) {
    throw new EngineError("NO_MOVEMENT", `${unit.id} has a printed MA below 1 and cannot break out`);
  }
  if (state.units.some(candidate =>
    candidate.side === unit.side && candidate.moved && candidate.id !== unit.id)) {
    throw new EngineError(
      "BREAKOUT_AFTER_MOVEMENT",
      "breakout must be resolved before any friendly unit moves this phase",
    );
  }
  const friendly = state.units.find(candidate =>
    candidate.side === unit.side
    && candidate.id !== unit.id
    && Boolean(candidate.hex)
    && candidate.supplied
    && isGroundCombatUnit(candidate)
    && candidate.type !== "headquarters"
    && hexDistance(map, unit.hex!, candidate.hex!) <= 15,
  );
  if (!friendly) {
    throw new EngineError(
      "BREAKOUT_NO_FRIENDLY",
      "no supplied friendly combat unit is within 15 hexes (OCS 12.8e)",
    );
  }

  const roll = action.dice?.[0] ?? die(state);
  if (roll <= 4) {
    state.units = state.units.filter(candidate => candidate.id !== unit.id);
    events.push({ type: "UNIT_REMOVED", unitId: unit.id, hex: unit.hex, reason: "breakout" });
    events.push({
      type: "BREAKOUT_RESOLVED",
      side: unit.side,
      unitId: unit.id,
      hex: unit.hex,
      roll,
      success: false,
    });
    return;
  }

  const delay = Math.max(1, action.dice?.[1] ?? die(state));
  const returnTurn = state.turn + delay;
  const sources = state.supplySources[unit.side] ?? [];
  const returnHex = sources.length
    ? [...sources].sort((left, right) =>
      hexDistance(map, left, unit.hex!) - hexDistance(map, right, unit.hex!),
    )[0]
    : unit.hex;
  state.units = state.units.filter(candidate => candidate.id !== unit.id);
  state.breakoutReturns = [
    ...(state.breakoutReturns ?? []),
    {
      unitId: unit.id,
      templateId: unit.templateId,
      side: unit.side,
      returnTurn,
      stepLosses: unit.stepLosses,
      hex: canonicalHexId(returnHex),
      breakoutHex: unit.hex,
    },
  ];
  events.push({
    type: "BREAKOUT_RESOLVED",
    side: unit.side,
    unitId: unit.id,
    hex: unit.hex,
    roll,
    success: true,
    returnTurn,
  });
}

/** Return successful breakout survivors during their side's Reinforcement Phase. */
function processBreakoutReturns(state: GameState, events: GameEvent[]): void {
  const pending = state.breakoutReturns ?? [];
  if (!pending.length) return;
  const remaining: NonNullable<GameState["breakoutReturns"]> = [];
  for (const entry of pending) {
    if (entry.side !== state.currentSide || state.turn < entry.returnTurn) {
      remaining.push(entry);
      continue;
    }
    queueReinforcement(
      state,
      `breakout:${entry.unitId}`,
      "breakout",
      entry.side,
      [{
        unitId: entry.unitId,
        templateId: entry.templateId,
        hex: entry.hex,
        mode: "combat",
        stepLosses: entry.stepLosses,
      }],
      [entry.hex],
      [],
      events,
    );
  }
  state.breakoutReturns = remaining;
}

/**
 * OCS 13.6: process the active side's reinforcement schedule at the start of
 * its Reinforcement Phase. Variable groups delay themselves in state.
 */
export function processReinforcements(state: GameState, events: GameEvent[]): void {
  if (state.phase !== "reinforcement") return;
  processBreakoutReturns(state, events);
  const arrived = new Set(state.arrivedReinforcementIds ?? []);
  for (const group of state.reinforcements ?? []) {
    if (group.side !== state.currentSide) continue;
    if (arrived.has(group.id)) continue;
    if (state.turn < group.turn) continue;
    if (group.releaseTurn !== undefined && state.turn < group.releaseTurn) continue;

    if (group.variable) {
      const dice = group.variable.dice ?? 2;
      let roll = 0;
      for (let index = 0; index < dice; index += 1) roll += die(state);
      if (roll < group.variable.on) {
        group.turn = state.turn + group.variable.delay;
        events.push({
          type: "REINFORCEMENT_DELAYED",
          reinforcementId: group.id,
          side: group.side,
          untilTurn: group.turn,
          roll,
        });
        continue;
      }
    }

    const candidateHexes = reinforcementCandidateHexes(state, group);
    if (!candidateHexes.length) {
      throw new EngineError(
        "REINFORCEMENT_HEX_REQUIRED",
        `reinforcement ${group.id} needs a hex or an off-board entry with entryHexes`,
      );
    }
    queueReinforcement(
      state,
      group.id,
      "schedule",
      group.side,
      group.units,
      candidateHexes,
      group.supplies ?? [],
      events,
    );
  }
  state.arrivedReinforcementIds = [...arrived];
}

/** OCS 13.5 rebuild: spend a replacement pool to place a new unit. */
export function rebuildUnit(
  state: GameState,
  action: Extract<GameAction, { type: "REBUILD_UNIT" }>,
  events: GameEvent[],
): void {
  if (state.phase !== "reinforcement") {
    throw new EngineError("WRONG_PHASE", "replacements are built in the Reinforcement Phase (OCS 13.5)");
  }
  const side = state.currentSide;
  const template = state.unitTemplates?.[action.templateId];
  if (!template) throw new EngineError("TEMPLATE_NOT_FOUND", `unknown template ${action.templateId}`);
  if (template.side !== side) throw new EngineError("WRONG_SIDE", "replacement template belongs to the other side");
  const definition = (state.replacementUnits ?? []).find(candidate =>
    candidate.templateId === action.templateId && candidate.side === side,
  );
  if (!definition) {
    throw new EngineError("NOT_REBUILDABLE", `${action.templateId} is not in the replacement table`);
  }
  const poolName = action.pool ?? definition.type ?? "repl";
  const pool = state.replacementPools?.[side];
  if (!pool) throw new EngineError("NO_REPLACEMENT_POOL", `${side} has no replacement pool`);
  const available = poolName === "pax" ? (pool.pax ?? 0) : poolName === "eq" ? (pool.eq ?? 0) : pool.repl;
  if (available < definition.cost) {
    throw new EngineError("INSUFFICIENT_REPLACEMENTS", `${side} needs ${definition.cost} ${poolName}`);
  }
  const hex = canonicalHexId(action.hex);
  const friendlyAnchor = state.units.some(unit =>
    unit.side === side
    && unit.hex === hex
    && (unit.supplied || unit.type === "headquarters"),
  ) || (state.supplySources[side] ?? []).includes(hex);
  if (!friendlyAnchor) {
    throw new EngineError(
      "REBUILD_LOCATION",
      "rebuild at a supplied friendly unit, HQ, or supply source",
    );
  }
  const unitId = action.unitId ?? `${action.templateId}-r${(state.destroyedUnits?.length ?? 0) + 1}`;
  if (state.units.some(unit => unit.id === unitId)) {
    throw new EngineError("DUPLICATE_UNIT", `unit ${unitId} already exists`);
  }
  if (poolName === "pax") pool.pax = (pool.pax ?? 0) - definition.cost;
  else if (poolName === "eq") pool.eq = (pool.eq ?? 0) - definition.cost;
  else pool.repl -= definition.cost;

  const setup: UnitSetup = {
    unitId,
    templateId: action.templateId,
    hex,
    mode: "combat",
  };
  state.units.push(createUnitInstance(setup, template));
  events.push({
    type: "REPLACEMENT_BUILT",
    side,
    unitId,
    templateId: action.templateId,
    hex,
    cost: definition.cost,
    pool: poolName,
  });
}

function breakdownFor(state: GameState, parentTemplateId: string) {
  return (state.breakdowns ?? []).find(candidate => candidate.parentTemplateId === parentTemplateId);
}

/** OCS 20.0: split one multi-unit counter into its breakdown counters. */
export function splitUnit(
  state: GameState,
  action: Extract<GameAction, { type: "SPLIT_UNIT" }>,
  events: GameEvent[],
): void {
  if (state.phase !== "movement" && state.phase !== "reinforcement") {
    throw new EngineError("WRONG_PHASE", "breakdown happens in the Movement or Reinforcement Phase");
  }
  const unit = state.units.find(candidate => candidate.id === action.unitId);
  if (!unit) throw new EngineError("UNIT_NOT_FOUND", `unknown unit ${action.unitId}`);
  if (unit.side !== state.currentSide) throw new EngineError("WRONG_SIDE", "only the active side may split");
  if (!unit.hex) throw new EngineError("UNIT_OFF_MAP", "off-map units cannot split");
  if (unit.moved) throw new EngineError("UNIT_ALREADY_MOVED", "a moved unit cannot split");
  if (unit.disrupted) throw new EngineError("UNIT_DISRUPTED", "a DG unit cannot split");
  const definition = breakdownFor(state, unit.templateId);
  if (!definition) throw new EngineError("NOT_BREAKDOWN_CAPABLE", `${unit.templateId} has no breakdown counters`);
  const childTemplates = (action.childTemplateIds ?? definition.childTemplateIds)
    .map(templateId => state.unitTemplates?.[templateId])
    .filter(Boolean);
  if (childTemplates.length !== definition.childTemplateIds.length) {
    throw new EngineError("INVALID_BREAKDOWN", "all breakdown child templates are required");
  }
  const parentRe = effectiveStackPoints(unit);
  const childRe = childTemplates.reduce((sum, template) => sum + (template?.stackPoints ?? 0), 0);
  if (childRe > parentRe) {
    throw new EngineError("BREAKDOWN_OVERSTACK", `breakdown children are ${childRe} RE, parent is ${parentRe} RE`);
  }
  const childUnitIds = childTemplates.map((template, index) => `${unit.id}-b${index + 1}`);
  if (childUnitIds.some(unitId => state.units.some(candidate => candidate.id === unitId))) {
    throw new EngineError("DUPLICATE_UNIT", "breakdown child id already exists");
  }
  state.units = state.units.filter(candidate => candidate.id !== unit.id);
  for (let index = 0; index < childTemplates.length; index += 1) {
    const template = childTemplates[index]!;
    state.units.push(createUnitInstance({
      unitId: childUnitIds[index],
      templateId: template.id,
      hex: unit.hex,
      mode: unit.mode === "strategic" ? "movement" : unit.mode,
    }, template));
  }
  events.push({ type: "UNIT_SPLIT", parentUnitId: unit.id, childUnitIds, hex: unit.hex });
}

/** OCS 20.0: merge breakdown counters back into their parent. */
export function mergeUnits(
  state: GameState,
  action: Extract<GameAction, { type: "MERGE_UNITS" }>,
  events: GameEvent[],
): void {
  if (state.phase !== "movement" && state.phase !== "reinforcement") {
    throw new EngineError("WRONG_PHASE", "merging happens in the Movement or Reinforcement Phase");
  }
  const ids = [...new Set(action.unitIds)];
  const units = ids.map(unitId => state.units.find(candidate => candidate.id === unitId));
  if (units.some(unit => !unit)) throw new EngineError("UNIT_NOT_FOUND", "unknown merge unit");
  const present = units as UnitInstance[];
  if (new Set(present.map(unit => unit.side)).size !== 1) {
    throw new EngineError("MIXED_SIDES", "merge units must belong to one side");
  }
  if (new Set(present.map(unit => unit.hex)).size !== 1) {
    throw new EngineError("STACK_NOT_COLOCATED", "merge units must be stacked together");
  }
  if (present.some(unit => unit.side !== state.currentSide)) {
    throw new EngineError("WRONG_SIDE", "only the active side may merge");
  }
  if (present.some(unit => unit.moved || unit.disrupted)) {
    throw new EngineError("UNIT_CANNOT_MERGE", "moved or DG units cannot merge");
  }
  const templateIds = present.map(unit => unit.templateId).sort();
  const definition = (state.breakdowns ?? []).find(candidate =>
    (!action.parentTemplateId || candidate.parentTemplateId === action.parentTemplateId)
    && [...candidate.childTemplateIds].sort().join("|") === templateIds.join("|"),
  );
  if (!definition) throw new EngineError("NO_MERGE_DEFINITION", "these units do not merge into a parent");
  const parentTemplate = state.unitTemplates?.[definition.parentTemplateId];
  if (!parentTemplate) throw new EngineError("TEMPLATE_NOT_FOUND", `missing parent template ${definition.parentTemplateId}`);
  const hex = present[0].hex!;
  const stepLosses = Math.min(
    parentTemplate.steps - 1,
    present.reduce((sum, unit) => sum + unit.stepLosses, 0),
  );
  const parentUnitId = action.parentTemplateId
    ? `${action.parentTemplateId}-m${state.units.length + 1}`
    : `${definition.parentTemplateId}-m${state.units.length + 1}`;
  if (state.units.some(unit => unit.id === parentUnitId)) {
    throw new EngineError("DUPLICATE_UNIT", `unit ${parentUnitId} already exists`);
  }
  state.units = state.units.filter(unit => !ids.includes(unit.id));
  state.units.push(createUnitInstance({
    unitId: parentUnitId,
    templateId: definition.parentTemplateId,
    hex,
    mode: present[0].mode === "reserve" ? "reserve" : present[0].mode,
    stepLosses,
  }, parentTemplate));
  events.push({ type: "UNIT_MERGED", childUnitIds: ids, parentUnitId, hex });
}

/** OCS 13.3: strategic-mode units may ride the rail network. */
export function railTransport(
  state: GameState,
  map: MapDefinition,
  action: Extract<GameAction, { type: "RAIL_TRANSPORT" }>,
  events: GameEvent[],
): void {
  if (state.phase !== "movement") {
    throw new EngineError("WRONG_PHASE", "rail transport happens in the Movement Phase");
  }
  const side = state.currentSide;
  const units = action.unitIds.map(unitId => state.units.find(candidate => candidate.id === unitId));
  if (units.some(unit => !unit)) throw new EngineError("UNIT_NOT_FOUND", "unknown rail unit");
  const present = units as UnitInstance[];
  if (present.some(unit => unit.side !== side)) throw new EngineError("WRONG_SIDE", "rail units must belong to the active side");
  if (new Set(present.map(unit => unit.hex)).size !== 1 || !present[0].hex) {
    throw new EngineError("STACK_NOT_COLOCATED", "rail units must start stacked on one hex");
  }
  if (present.some(unit => unit.mode !== "strategic")) {
    throw new EngineError("STRATEGIC_REQUIRED", "rail transport requires strategic mode (OCS 5.8)");
  }
  if (present.some(unit => unit.moved || unit.disrupted)) {
    throw new EngineError("UNIT_CANNOT_RAIL", "moved or DG units cannot use rail transport");
  }
  const from = canonicalHexId(present[0].hex!);
  const to = canonicalHexId(action.to);
  if (!isRailStationHex(state, map, from, side) || !isRailStationHex(state, map, to, side)) {
    throw new EngineError("NOT_A_STATION", "rail transport must start and end at a rail station");
  }
  const network = railNetworkForSide(state, map, side);
  const connected = new Set(network.connected);
  if (!connected.has(from) || !connected.has(to)) {
    throw new EngineError("RAIL_DISCONNECTED", "both stations must be connected to this side's rail network");
  }
  const cost = present.reduce((sum, unit) => sum + transportEquivalent(unit), 0);
  const capacity = state.railCapacity?.[side] ?? Number.POSITIVE_INFINITY;
  const used = state.railUsed?.[side] ?? 0;
  if (used + cost > capacity) {
    throw new EngineError("RAIL_CAPACITY", `${side} has ${Math.max(0, capacity - used)} RE rail capacity left`);
  }
  state.railUsed = { ...(state.railUsed ?? {}), [side]: used + cost };
  for (const unit of present) {
    unit.hex = to;
    unit.remainingMA = 0;
    unit.moved = true;
    unit.zocStopped = false;
  }
  events.push({
    type: "RAIL_TRANSPORT",
    side,
    unitIds: present.map(unit => unit.id),
    from,
    to,
    costRe: cost,
    remainingCapacity: capacity === Number.POSITIVE_INFINITY
      ? Number.POSITIVE_INFINITY
      : capacity - (used + cost),
  });
}

/**
 * OCS 4.3 capture table (1d6). The same table is used for transport points;
 * dumps use the "dump" row and lose the remainder.
 */
export const CAPTURE_TABLE_PERCENT: Record<number, number> = {
  1: 0,
  2: 25,
  3: 25,
  4: 50,
  5: 50,
  6: 75,
};

/** Capture Table columns: dumps, trucks (MA > 10), and wagons (MA <= 10). */
export const CAPTURE_TABLE: Record<number, { dump: number; truck: number; wagon: number }> = {
  1: { dump: 0, truck: 0, wagon: 0 },
  2: { dump: 25, truck: 0, wagon: 0 },
  3: { dump: 25, truck: 25, wagon: 25 },
  4: { dump: 50, truck: 50, wagon: 50 },
  5: { dump: 50, truck: 50, wagon: 75 },
  6: { dump: 75, truck: 75, wagon: 100 },
};

function isCaptureAttacker(unit: UnitInstance): boolean {
  return isGroundAttacker(unit) && unit.type !== "transport";
}

function isCaptureDefender(unit: UnitInstance): boolean {
  return unit.unitClass === "ground"
    && unit.type !== "formation"
    && unit.type !== "transport"
    && unit.type !== "headquarters";
}

/** OCS 9.14b/12.11b: enemy ground units capture supply dumps in their hex. */
export function captureSupplyDumps(state: GameState, events: GameEvent[]): void {
  const capturedDumpIds = new Set<string>();
  for (const dump of state.supplyDumps) {
    const capturers = state.units.filter(unit =>
      unit.hex === dump.hex
      && unit.side !== dump.side
      && isCaptureAttacker(unit),
    );
    if (!capturers.length) continue;
    const defender = state.units.some(unit =>
      unit.hex === dump.hex
      && unit.side === dump.side
      && isCaptureDefender(unit),
    );
    if (defender) continue;
    const fromSide = dump.side;
    const roll = die(state);
    const percent = CAPTURE_TABLE_PERCENT[roll] ?? 0;
    const capturedT = Math.min(dump.t, Math.round(dump.t * percent / 100));
    const destroyedT = Math.max(0, dump.t - capturedT);
    if (capturedT <= 0) {
      capturedDumpIds.add(dump.id);
      events.push({
        type: "SUPPLY_DUMP_DESTROYED",
        dumpId: dump.id,
        hex: dump.hex,
        side: fromSide,
      });
      continue;
    }
    dump.side = capturers[0].side;
    dump.t = capturedT;
    events.push({
      type: "SUPPLY_DUMP_CAPTURED",
      dumpId: dump.id,
      hex: dump.hex,
      fromSide,
      toSide: dump.side,
      roll,
      percent,
      capturedT,
      destroyedT,
    });
  }
  if (capturedDumpIds.size) {
    state.supplyDumps = state.supplyDumps.filter(dump => !capturedDumpIds.has(dump.id));
  }
}

function transportCaptureColumn(unit: UnitInstance): "truck" | "wagon" {
  const ma = Math.max(unit.movementAllowance, unit.moveModeMA ?? 0);
  return ma > 10 ? "truck" : "wagon";
}

function capturedTransportMA(unit: UnitInstance): number {
  if (unit.mode === "movement") return unit.moveModeMA ?? unit.movementAllowance;
  return unit.moveModeMA === undefined
    ? Math.floor(unit.movementAllowance / 2)
    : unit.movementAllowance;
}

/**
 * Displacement ignores enemy units, ZOC, and terrain (OCS 9.14c), so this is
 * a map-wide search. The owning player may choose; the engine picks a hex at
 * the allowed distance closest to that side's supply network.
 */
function transportDisplacementHex(
  state: GameState,
  map: MapDefinition,
  side: Side,
  from: HexId,
  maxDistance: number,
): HexId | null {
  const sources = (state.supplySources?.[side] ?? []).map(hex => canonicalHexId(hex));
  let best: { hex: HexId; distance: number; sourceDistance: number } | null = null;
  for (const candidate of Object.keys(map.hexes)) {
    const hex = canonicalHexId(candidate);
    const distance = hexDistance(map, from, hex);
    if (distance < 1 || distance > maxDistance) continue;
    const sourceDistance = sources.length
      ? Math.min(...sources.map(source => hexDistance(map, hex, source)))
      : 0;
    const better = !best
      || distance > best.distance
      || (distance === best.distance && sourceDistance < best.sourceDistance)
      || (distance === best.distance && sourceDistance === best.sourceDistance && hex < best.hex);
    if (better) best = { hex, distance, sourceDistance };
  }
  return best?.hex ?? null;
}

function transportDisplacementCandidates(
  state: GameState,
  map: MapDefinition,
  side: Side,
  from: HexId,
  maxDistance: number,
): HexId[] {
  const sources = (state.supplySources?.[side] ?? []).map(hex => canonicalHexId(hex));
  return Object.keys(map.hexes)
    .map(candidate => canonicalHexId(candidate))
    .filter(hex => {
      const distance = hexDistance(map, from, hex);
      return distance >= 1 && distance <= maxDistance;
    })
    .sort((left, right) => {
      const leftSource = sources.length
        ? Math.min(...sources.map(source => hexDistance(map, left, source)))
        : 0;
      const rightSource = sources.length
        ? Math.min(...sources.map(source => hexDistance(map, right, source)))
        : 0;
      return leftSource - rightSource
        || hexDistance(map, from, left) - hexDistance(map, from, right)
        || left.localeCompare(right);
    });
}

function queueTransportDisplacement(
  state: GameState,
  map: MapDefinition,
  unit: UnitInstance,
  fromHex: HexId,
  maxDistance: number,
): string | null {
  const candidates = transportDisplacementCandidates(state, map, unit.side, fromHex, maxDistance);
  if (!candidates.length) return null;
  const pending = {
    id: `transport-displacement-${state.turn}-${state.eventLog.length}-${unit.id}`,
    unitId: unit.id,
    side: unit.side,
    fromHex,
    maxDistance,
    candidates,
  };
  state.pendingTransportDisplacements = [
    ...(state.pendingTransportDisplacements ?? []),
    pending,
  ];
  return pending.id;
}

function displaceTransport(
  state: GameState,
  map: MapDefinition,
  unit: UnitInstance,
  maxDistance: number,
): HexId | null {
  const destination = transportDisplacementHex(state, map, unit.side, unit.hex!, maxDistance);
  if (!destination) return null;
  unit.hex = destination;
  unit.moved = true;
  unit.remainingMA = 0;
  unit.zocStopped = false;
  return destination;
}

/**
 * OCS 9.14c: an enemy attack unit entering a hex captures transport points.
 * One roll applies to each category in the hex (truck MA > 10, wagon MA <= 10).
 * Percentages are applied to transport points and carried SP; on rolls 2-3 the
 * remainder displaces 10/5 hexes, otherwise it is destroyed.
 */
export function captureTransportPoints(
  state: GameState,
  map: MapDefinition,
  events: GameEvent[],
): void {
  const byHex = new Map<HexId, UnitInstance[]>();
  for (const unit of state.units) {
    if (!unit.hex || (unit.transportPoints ?? 0) <= 0) continue;
    const hex = canonicalHexId(unit.hex);
    if (byHex.has(hex)) continue;
    const transportSide = unit.side;
    const capturers = state.units.filter(candidate =>
      candidate.hex
      && canonicalHexId(candidate.hex) === hex
      && candidate.side !== transportSide
      && isCaptureAttacker(candidate),
    );
    if (!capturers.length) continue;
    const defended = state.units.some(candidate =>
      candidate.hex
      && canonicalHexId(candidate.hex) === hex
      && candidate.side === transportSide
      && isCaptureDefender(candidate),
    );
    if (defended) continue;
    byHex.set(hex, state.units.filter(candidate =>
      candidate.hex
      && canonicalHexId(candidate.hex) === hex
      && candidate.side === transportSide
      && (candidate.transportPoints ?? 0) > 0,
    ));
  }

  for (const [hex, transports] of byHex) {
    if (!transports.length) continue;
    const toSide = state.units.find(candidate =>
      candidate.hex
      && canonicalHexId(candidate.hex) === hex
      && candidate.side !== transports[0].side
      && isCaptureAttacker(candidate),
    )?.side;
    if (!toSide) continue;
    // OCS 9.14c: each transport category in the hex rolls separately: trucks
    // (MA > 10) on the truck column and wagons (MA <= 10) on the wagon column.
    const byColumn = new Map<"truck" | "wagon", UnitInstance[]>();
    for (const unit of transports) {
      const column = transportCaptureColumn(unit);
      const group = byColumn.get(column) ?? [];
      group.push(unit);
      byColumn.set(column, group);
    }
    for (const column of ["truck", "wagon"] as const) {
      const group = byColumn.get(column);
      if (!group?.length) continue;
      const roll = die(state);
      const choiceMode = Boolean(state.titleRules?.transport?.displacementChoice);
      for (const unit of [...group].sort((left, right) => left.id.localeCompare(right.id))) {
        let displacedTo: HexId | null = null;
        let displacementPendingId: string | undefined;
        const fromSide = unit.side;
        const percent = CAPTURE_TABLE[roll]?.[column] ?? 0;
        const totalPoints = Math.max(0, unit.transportPoints ?? 0);
        const totalCargoT = Math.max(0, unit.cargoSpT ?? 0);
        let capturedPoints = Math.round(totalPoints * percent / 100);
        capturedPoints = Math.max(0, Math.min(totalPoints, capturedPoints));
        let capturedCargoT = Math.round(totalCargoT * percent / 100);
        capturedCargoT = Math.max(0, Math.min(totalCargoT, capturedCargoT));
        const displacedPoints = totalPoints - capturedPoints;
        const displacedCargoT = totalCargoT - capturedCargoT;

        if (capturedPoints <= 0) {
          if (roll === 2 || roll === 3) {
            if (choiceMode) {
              unit.moved = true;
              unit.remainingMA = 0;
              unit.zocStopped = false;
              displacementPendingId = queueTransportDisplacement(
                state,
                map,
                unit,
                hex,
                roll === 2 ? 10 : 5,
              ) ?? undefined;
            } else {
              displacedTo = displaceTransport(state, map, unit, roll === 2 ? 10 : 5) ?? displacedTo;
            }
          } else {
            state.units = state.units.filter(candidate => candidate.id !== unit.id);
          }
          events.push({
            type: "TRANSPORT_CAPTURED",
            transportId: unit.id,
            hex,
            fromSide,
            toSide,
            roll,
            percent,
            capturedPoints: 0,
            displacedPoints,
            capturedCargoT: 0,
            displacedCargoT,
            displacedTo: roll === 2 || roll === 3 ? displacedTo : null,
            displacementPendingId,
          });
          continue;
        }

        // Capture-table data normally has one transport point per counter. Keep
        // the model correct for multi-point counters by splitting off the
        // remainder before it displaces or is destroyed.
        let remainder: UnitInstance | null = null;
        if (displacedPoints > 0) {
          remainder = structuredClone(unit);
          remainder.id = `${unit.id}-remainder-${state.turn}-${state.eventLog.length + events.length}`;
          remainder.transportPoints = displacedPoints;
          remainder.cargoSpT = displacedCargoT;
          remainder.cargoUnitIds = [];
          unit.transportPoints = capturedPoints;
          unit.cargoSpT = capturedCargoT;
        }

        unit.side = toSide;
        unit.cargoSpT = capturedCargoT;
        unit.moved = state.phase === "movement" ? false : true;
        unit.remainingMA = state.phase === "movement" ? capturedTransportMA(unit) : 0;
        unit.zocStopped = false;
        if (remainder) {
          if (roll === 2 || roll === 3) {
            if (choiceMode) {
              remainder.moved = true;
              remainder.remainingMA = 0;
              remainder.zocStopped = false;
              state.units.push(remainder);
              displacementPendingId = queueTransportDisplacement(
                state,
                map,
                remainder,
                hex,
                roll === 2 ? 10 : 5,
              ) ?? undefined;
            } else {
              displacedTo = displaceTransport(state, map, remainder, roll === 2 ? 10 : 5);
              if (displacedTo) state.units.push(remainder);
            }
          }
          // Rows 4-6 do not displace the remainder; it is destroyed.
        }
        events.push({
          type: "TRANSPORT_CAPTURED",
          transportId: unit.id,
          hex,
          fromSide,
          toSide,
          roll,
          percent,
          capturedPoints,
          displacedPoints,
          capturedCargoT,
          displacedCargoT,
          displacedTo: remainder && displacedTo ? displacedTo : null,
          displacementPendingId,
        });
      }
    }
  }
}

/** Resolve a queued OCS 9.14c transport-remainder displacement. */
export function chooseTransportDisplacement(
  state: GameState,
  action: Extract<GameAction, { type: "CHOOSE_TRANSPORT_DISPLACEMENT" }>,
  events: GameEvent[],
): void {
  const pending = (state.pendingTransportDisplacements ?? []).find(item => item.id === action.pendingId);
  if (!pending) {
    throw new EngineError("TRANSPORT_DISPLACEMENT_NOT_FOUND", `unknown transport displacement ${action.pendingId}`);
  }
  const destination = canonicalHexId(action.toHex);
  if (!pending.candidates.includes(destination)) {
    throw new EngineError(
      "INVALID_TRANSPORT_DISPLACEMENT",
      `${destination} is not a legal displacement hex for this transport remainder`,
    );
  }
  const unit = state.units.find(candidate => candidate.id === pending.unitId);
  if (!unit) {
    throw new EngineError("UNIT_NOT_FOUND", `transport remainder ${pending.unitId} no longer exists`);
  }
  unit.hex = destination;
  unit.moved = true;
  unit.remainingMA = 0;
  unit.zocStopped = false;
  state.pendingTransportDisplacements = (state.pendingTransportDisplacements ?? [])
    .filter(item => item.id !== pending.id);
  events.push({
    type: "TRANSPORT_DISPLACED",
    pendingId: pending.id,
    transportId: unit.id,
    side: pending.side,
    from: pending.fromHex,
    to: destination,
  });
}

/**
 * OCS 9.14e/9.14h: forts and ports change hands when an enemy attack unit
 * enters the hex and no combat unit of the owner remains. A captured fort
 * keeps its level; a captured port becomes immediately usable, including as a
 * rail station when the hex is on a rail line.
 */
export function captureFacilities(
  state: GameState,
  map: MapDefinition,
  events: GameEvent[],
): void {
  state.fortControl = state.fortControl ?? {};
  state.portControl = state.portControl ?? {};
  for (const [rawHex, level] of Object.entries(state.fortLevels ?? {})) {
    if (level <= 0) continue;
    const hex = canonicalHexId(rawHex);
    const owner = state.fortControl?.[hex];
    if (!owner) continue;
    const capturer = state.units.find(unit =>
      unit.hex
      && canonicalHexId(unit.hex) === hex
      && unit.side !== owner
      && isCaptureAttacker(unit),
    );
    if (!capturer) continue;
    const defended = state.units.some(unit =>
      unit.hex
      && canonicalHexId(unit.hex) === hex
      && unit.side === owner
      && isCaptureDefender(unit),
    );
    if (defended) continue;
    state.fortControl![hex] = capturer.side;
    // OCS 21.11c: a captured counter fort is reduced one level. Printed map
    // forts are exempt; a counter fort is identifiable because its current
    // level differs from (or has no) printed map level.
    const printed = map.hexes[hex]?.fort;
    let capturedLevel = level;
    if (state.titleRules?.optionalRules.fortDowngradeOnCapture
      && (printed === undefined || level !== printed)) {
      capturedLevel = Math.max(0, level - 1);
      state.fortLevels = { ...(state.fortLevels ?? {}), [hex]: capturedLevel };
    }
    events.push({
      type: "FORT_CAPTURED",
      hex,
      fromSide: owner,
      toSide: capturer.side,
      level: capturedLevel,
      fromLevel: level,
      toLevel: capturedLevel,
    });
  }

  for (const [rawHex, definition] of Object.entries(map.hexes)) {
    if (!definition.port) continue;
    const hex = canonicalHexId(rawHex);
    const owner = state.portControl?.[hex];
    if (!owner) continue;
    const capturer = state.units.find(unit =>
      unit.hex
      && canonicalHexId(unit.hex) === hex
      && unit.side !== owner
      && isCaptureAttacker(unit),
    );
    if (!capturer) continue;
    const defended = state.units.some(unit =>
      unit.hex
      && canonicalHexId(unit.hex) === hex
      && unit.side === owner
      && isCaptureDefender(unit),
    );
    if (defended) continue;
    state.portControl![hex] = capturer.side;
    if ((definition.railEdges ?? []).length) {
      const oldControl = new Set(state.railControl[owner] ?? []);
      oldControl.delete(hex);
      state.railControl[owner] = [...oldControl];
      const newControl = new Set(state.railControl[capturer.side] ?? []);
      newControl.add(hex);
      state.railControl[capturer.side] = [...newControl];
    }
    events.push({
      type: "PORT_CAPTURED",
      hex,
      fromSide: owner,
      toSide: capturer.side,
    });
  }
}

export function destroySupplyDump(
  state: GameState,
  action: Extract<GameAction, { type: "DESTROY_SUPPLY_DUMP" }>,
  events: GameEvent[],
): void {
  if (state.phase !== "reaction" && state.phase !== "exploit" && state.phase !== "movement") {
    throw new EngineError("WRONG_PHASE", "supply dumps can be destroyed in movement, reaction, or exploitation");
  }
  const dump = state.supplyDumps.find(candidate => candidate.id === action.dumpId);
  if (!dump) throw new EngineError("DUMP_NOT_FOUND", `unknown dump ${action.dumpId}`);
  if (dump.side !== state.currentSide) {
    throw new EngineError("WRONG_SIDE", "only the active side may destroy its own dump");
  }
  state.dumpDestructionAttempts = state.dumpDestructionAttempts ?? [];
  if (state.dumpDestructionAttempts.some(record =>
    record.dumpId === dump.id
    && record.turn === state.turn
    && record.phase === state.phase)) {
    throw new EngineError(
      "DUMP_ALREADY_ATTEMPTED",
      "each dump may be blown only once per friendly movement segment (OCS 12.11a)",
    );
  }
  const roll = action.dice ?? die(state);
  if (!Number.isInteger(roll) || roll < 1 || roll > 6) {
    throw new EngineError("INVALID_DICE", "dump destruction uses one d6 (OCS 12.11a)");
  }
  const percent = roll === 1 ? 25 : roll <= 3 ? 50 : roll <= 5 ? 75 : 100;
  const attemptedT = action.t === undefined
    ? dump.t
    : Math.max(0, Math.min(dump.t, Math.trunc(action.t)));
  if (attemptedT <= 0) {
    throw new EngineError("NO_SUPPLY_SELECTED", "select at least 1T of supply to destroy (OCS 12.11a)");
  }
  // OCS 4.1: fractional tons below .5 round down, .5 and above round up.
  const destroyedT = Math.min(attemptedT, Math.round(attemptedT * percent / 100));
  dump.t -= destroyedT;
  state.dumpDestructionAttempts.push({
    dumpId: dump.id,
    turn: state.turn,
    phase: state.phase,
    side: dump.side,
  });
  if (dump.t <= 0) {
    state.supplyDumps = state.supplyDumps.filter(candidate => candidate.id !== dump.id);
  }
  events.push({
    type: "SUPPLY_DUMP_DESTROYED",
    dumpId: dump.id,
    hex: dump.hex,
    side: dump.side,
    roll,
    percent,
    attemptedT,
    destroyedT,
  });
  if (dump.t <= 0) {
    events.push({ type: "SUPPLY_DUMP_EMPTY", side: dump.side, dumpId: dump.id, hex: dump.hex });
  }
}

export function fortLevel(state: GameState, map: MapDefinition, hex: HexId): number {
  const canonical = canonicalHexId(hex);
  return state.fortLevels?.[canonical]
    ?? map.hexes[canonical]?.fort
    ?? 0;
}

function fortWorkerFor(
  state: GameState,
  map: MapDefinition,
  hex: HexId,
  requestedUnitId?: string,
  requireEngineer = false,
): UnitInstance {
  const side = state.currentSide;
  const projects = state.fortProjects ?? [];
  const eligible = (unit: UnitInstance): boolean => {
    if (unit.side !== side || !unit.hex || unit.moved || unit.mode !== "combat") return false;
    if (requireEngineer && !unit.engineer) return false;
    if (projects.some(record =>
      record.turn === state.turn && record.side === side && record.unitId === unit.id)) {
      return false;
    }
    if ((state.portRepairProjects ?? []).some(record =>
      record.turn === state.turn && record.side === side && record.unitId === unit.id)) {
      return false;
    }
    const distance = hexDistance(map, unit.hex, hex);
    if (unit.engineer) return distance <= 2;
    return distance === 0
      && isGroundCombatUnit(unit)
      && effectiveStackPoints(unit) <= 1;
  };
  let worker: UnitInstance | undefined;
  if (requestedUnitId) {
    worker = state.units.find(unit => unit.id === requestedUnitId);
    if (!worker) throw new EngineError("UNIT_NOT_FOUND", `unknown engineer/combat unit: ${requestedUnitId}`);
    if (!eligible(worker)) {
      throw new EngineError(
        "CONSTRUCTION_UNIT_INELIGIBLE",
        requireEngineer
          ? "only an unmoved combat-mode engineer within 2 hexes can upgrade a fort above level 1 (OCS 21.11a)"
          : "the selected unit must be an unmoved combat-mode engineer within 2 hexes, or a 1 RE combat unit in the target hex (OCS 16.0b)",
      );
    }
    return worker;
  }
  worker = state.units
    .filter(eligible)
    .sort((left, right) =>
      hexDistance(map, left.hex!, hex) - hexDistance(map, right.hex!, hex)
      || Number(Boolean(right.engineer)) - Number(Boolean(left.engineer))
      || left.id.localeCompare(right.id),
    )[0];
  if (!worker) {
    throw new EngineError(
      "ENGINEER_REQUIRED",
      requireEngineer
        ? "an unmoved combat-mode engineer within 2 hexes is required to upgrade a fort above level 1 (OCS 21.11a)"
        : "an unmoved combat-mode engineer within 2 hexes, or a 1 RE combat unit in the hex, is required (OCS 16.0b)",
    );
  }
  return worker;
}

function forbidSecondFortProject(
  state: GameState,
  hex: HexId,
  side: Side,
  unitId: string,
): void {
  const projects = state.fortProjects ?? [];
  if (projects.some(record => record.turn === state.turn && record.hex === hex)) {
    throw new EngineError(
      "FORT_HEX_ALREADY_WORKED",
      `${hex} can be built or reduced only once per turn (OCS 16.0c)`,
    );
  }
  if (projects.some(record =>
    record.turn === state.turn && record.side === side && record.unitId === unitId)) {
    throw new EngineError(
      "CONSTRUCTION_UNIT_ALREADY_WORKED",
      `${unitId} has already performed one construction task this turn (OCS 16.0b)`,
    );
  }
  if ((state.portRepairProjects ?? []).some(record =>
    record.turn === state.turn && record.side === side && record.unitId === unitId)) {
    throw new EngineError(
      "CONSTRUCTION_UNIT_ALREADY_WORKED",
      `${unitId} has already performed one construction task this turn (OCS 16.0b)`,
    );
  }
  if ((state.portRepairProjects ?? []).some(record =>
    record.turn === state.turn && record.hex === hex)) {
    throw new EngineError(
      "PORT_ALREADY_REPAIRED",
      `${hex} can be repaired only once per phase (OCS 19.0d)`,
    );
  }
}

/**
 * OCS 16.0b/16.0c: a construction task is one level of build or demolition.
 * Building costs 2 SP (8T); demolition is free. The task is recorded per hex
 * and per worker so neither can be repeated in the same turn.
 */
export function buildFort(
  state: GameState,
  map: MapDefinition,
  action: Extract<GameAction, { type: "BUILD_FORT" }>,
  events: GameEvent[],
): void {
  if (state.phase !== "movement") {
    throw new EngineError("WRONG_PHASE", "fort construction happens in the Movement Phase (OCS 16.0)");
  }
  if (weatherProhibitsConstruction(state)) {
    throw new EngineError("WEATHER_NO_CONSTRUCTION", "mud weather prohibits construction and repair (TTW 1.8)");
  }
  const hex = canonicalHexId(action.hex);
  if (!map.hexes[hex]) throw new EngineError("HEX_NOT_FOUND", `${hex} is not on the map`);
  const side = state.currentSide;
  const current = fortLevel(state, map, hex);
  const target = action.level ?? current + 1;
  const requireEngineer = Boolean(
    state.titleRules?.optionalRules.bigForts && current >= 1 && target > 1,
  );
  const worker = fortWorkerFor(state, map, hex, action.unitId, requireEngineer);
  forbidSecondFortProject(state, hex, side, worker.id);
  if (target !== current + 1) {
    throw new EngineError(
      "FORT_UNCHANGED",
      "a fort can be built or upgraded by only one level per turn (OCS 16.0b)",
    );
  }
  if (target > 4) throw new EngineError("FORT_LEVEL", "fort level cannot exceed 4");

  // OCS 16.0b: 2 SP = 8T. Combat-supply reach is used so the player can draw
  // from any dump that can legitimately supply the construction hex.
  const costT = 8;
  const quote = combatSupplyQuote(state, map, side, costT, [hex], action.supplyDumpId);
  if (!quote.enabled) {
    throw new EngineError("CONSTRUCTION_SUPPLY_REQUIRED", "2 SP (8T) are required to build a fort");
  }
  if (!quote.available) {
    throw new EngineError(
      "NO_CONSTRUCTION_SUPPLY",
      `${side} has ${quote.availableT}T of reachable SP but needs ${costT}T to build at ${hex}`,
    );
  }
  const allocations = mergeFortAllocations(action.supplyAllocations, costT);
  const options = new Map(quote.options.map(option => [option.dumpId, option]));
  const lines: Array<{ dumpId: string; t: number }> = [];
  if (allocations) {
    for (const [dumpId, t] of allocations) {
      if (!options.has(dumpId)) {
        throw new EngineError("DUMP_OUT_OF_RANGE", `${dumpId} is not a reachable supply dump`);
      }
      lines.push({ dumpId, t });
    }
  } else {
    let remaining = costT;
    for (const option of quote.options) {
      if (remaining <= 0) break;
      const dump = state.supplyDumps.find(candidate => candidate.id === option.dumpId);
      if (!dump || dump.t <= 0) continue;
      const take = Math.min(dump.t, remaining);
      remaining -= take;
      lines.push({ dumpId: dump.id, t: take });
    }
    if (remaining > 0) {
      throw new EngineError("NO_CONSTRUCTION_SUPPLY", `construction supply short by ${remaining}T`);
    }
  }
  for (const line of lines) {
    const dump = state.supplyDumps.find(candidate => candidate.id === line.dumpId);
    if (!dump) throw new EngineError("DUMP_NOT_FOUND", `unknown supply dump: ${line.dumpId}`);
    if (line.t > dump.t) {
      throw new EngineError("INSUFFICIENT_SUPPLY", `${dump.id} has ${dump.t}T but ${line.t}T were allocated`);
    }
    dump.t -= line.t;
    events.push({
      type: "CONSTRUCTION_SUPPLY_PAID",
      side,
      unitId: worker.id,
      hex,
      dumpId: dump.id,
      costT: line.t,
      remainingT: dump.t,
      project: "fort",
    });
    if (dump.t <= 0) {
      state.supplyDumps = state.supplyDumps.filter(candidate => candidate.id !== dump.id);
      events.push({ type: "SUPPLY_DUMP_EMPTY", side, dumpId: dump.id, hex: dump.hex });
    }
  }

  state.fortLevels = { ...(state.fortLevels ?? {}), [hex]: target };
  state.fortControl = { ...(state.fortControl ?? {}), [hex]: side };
  state.fortProjects = [
    ...(state.fortProjects ?? []),
    { hex, turn: state.turn, side, unitId: worker.id, action: "build" },
  ];
  worker.moved = true;
  events.push({ type: "FORT_LEVEL_CHANGED", hex, fromLevel: current, toLevel: target, side });
}

function mergeFortAllocations(
  allocations: SupplyAllocation[] | undefined,
  requiredT: number,
): Map<string, number> | null {
  if (!allocations?.length) return null;
  const merged = new Map<string, number>();
  for (const allocation of allocations) {
    if (!allocation || typeof allocation.dumpId !== "string") {
      throw new EngineError("INVALID_ALLOCATION", "supply allocation needs a dumpId");
    }
    if (!Number.isInteger(allocation.t) || allocation.t <= 0) {
      throw new EngineError("INVALID_ALLOCATION", `invalid T amount for ${allocation.dumpId}`);
    }
    merged.set(allocation.dumpId, (merged.get(allocation.dumpId) ?? 0) + allocation.t);
  }
  const total = [...merged.values()].reduce((sum, value) => sum + value, 0);
  if (total !== requiredT) {
    throw new EngineError(
      "INVALID_ALLOCATION",
      `allocations total ${total}T but ${requiredT}T are required`,
    );
  }
  return merged;
}

/** OCS 16.0c: reduce a fort by one level; level 0 removes it. */
export function demolishFort(
  state: GameState,
  map: MapDefinition,
  action: Extract<GameAction, { type: "DEMOLISH_FORT" }>,
  events: GameEvent[],
): void {
  if (state.phase !== "movement") {
    throw new EngineError("WRONG_PHASE", "fort demolition happens in the Movement Phase (OCS 16.0c)");
  }
  const hex = canonicalHexId(action.hex);
  if (!map.hexes[hex]) throw new EngineError("HEX_NOT_FOUND", `${hex} is not on the map`);
  const side = state.currentSide;
  const worker = fortWorkerFor(state, map, hex, action.unitId);
  forbidSecondFortProject(state, hex, side, worker.id);
  const current = fortLevel(state, map, hex);
  if (current <= 0) throw new EngineError("NO_FORT", `${hex} has no fort to reduce`);
  const target = current - 1;
  state.fortLevels = { ...(state.fortLevels ?? {}), [hex]: target };
  state.fortProjects = [
    ...(state.fortProjects ?? []),
    { hex, turn: state.turn, side, unitId: worker.id, action: "demolish" },
  ];
  worker.moved = true;
  events.push({ type: "FORT_LEVEL_CHANGED", hex, fromLevel: current, toLevel: target, side });
}

/** OCS 19.0b: damage points 0..4 scale a port's printed capacity linearly. */
export function portCapacitySp(
  state: GameState,
  map: MapDefinition,
  hex: HexId,
): number {
  const canonical = canonicalHexId(hex);
  const printed = Math.max(0, map.hexes[canonical]?.portCapacity ?? 4);
  const damage = Math.max(0, Math.min(4, state.portDamage?.[canonical] ?? 0));
  return printed * (4 - damage) / 4;
}

/** Port capacity in tonnes; 1 SP is 4T. */
export function portCapacityT(
  state: GameState,
  map: MapDefinition,
  hex: HexId,
): number {
  return portCapacitySp(state, map, hex) * 4;
}

/**
 * OCS 19.0d: one engineer repairs one damage point for 1SP (4T).
 * OCS 21.11b: when the damaged capacity is below 1SP, the repair cost drops to
 * that capacity instead.
 */
function portRepairCostT(state: GameState, map: MapDefinition, hex: HexId): number {
  const capacityT = portCapacityT(state, map, hex);
  if (!state.titleRules?.optionalRules.smallPorts) return 4;
  if (capacityT >= 4) return 4;
  return Math.max(1, Math.round(capacityT));
}

export function repairPort(
  state: GameState,
  map: MapDefinition,
  action: Extract<GameAction, { type: "REPAIR_PORT" }>,
  events: GameEvent[],
): void {
  if (state.phase !== "movement") {
    throw new EngineError("WRONG_PHASE", "port repair happens in the Movement Phase (OCS 19.0d)");
  }
  if (weatherProhibitsConstruction(state)) {
    throw new EngineError("WEATHER_NO_CONSTRUCTION", "mud weather prohibits construction and repair (TTW 1.8)");
  }
  const hex = canonicalHexId(action.hex);
  const definition = map.hexes[hex];
  if (!definition) throw new EngineError("HEX_NOT_FOUND", `${hex} is not on the map`);
  if (!definition.port) throw new EngineError("NOT_A_PORT", `${hex} has no port`);
  const side = state.currentSide;
  const owner = state.portControl?.[hex];
  if (owner && owner !== side) {
    throw new EngineError("ENEMY_PORT", `${hex} is controlled by ${owner}`);
  }
  const fromDamage = state.portDamage?.[hex] ?? 0;
  if (fromDamage <= 0) throw new EngineError("PORT_UNDAMAGED", `${hex} has no port damage to repair`);
  const worker = fortWorkerFor(state, map, hex, action.unitId, true);
  forbidSecondFortProject(state, hex, side, worker.id);
  const costT = portRepairCostT(state, map, hex);
  const quote = combatSupplyQuote(state, map, side, costT, [hex], action.supplyDumpId);
  if (!quote.enabled) {
    throw new EngineError("PORT_REPAIR_SUPPLY_REQUIRED", "port repair needs 1SP of construction supply");
  }
  if (!quote.available) {
    throw new EngineError(
      "NO_PORT_REPAIR_SUPPLY",
      `${side} has ${quote.availableT}T of reachable SP but needs ${costT}T to repair ${hex}`,
    );
  }
  const allocations = mergeFortAllocations(action.supplyAllocations, costT);
  const options = new Map(quote.options.map(option => [option.dumpId, option]));
  const lines: Array<{ dumpId: string; t: number }> = [];
  if (allocations) {
    for (const [dumpId, t] of allocations) {
      if (!options.has(dumpId)) {
        throw new EngineError("DUMP_OUT_OF_RANGE", `${dumpId} is not a reachable supply dump`);
      }
      lines.push({ dumpId, t });
    }
  } else {
    let remaining = costT;
    for (const option of quote.options) {
      if (remaining <= 0) break;
      const dump = state.supplyDumps.find(candidate => candidate.id === option.dumpId);
      if (!dump || dump.t <= 0) continue;
      const take = Math.min(dump.t, remaining);
      remaining -= take;
      lines.push({ dumpId: dump.id, t: take });
    }
    if (remaining > 0) {
      throw new EngineError("NO_PORT_REPAIR_SUPPLY", `port repair supply short by ${remaining}T`);
    }
  }
  for (const line of lines) {
    const dump = state.supplyDumps.find(candidate => candidate.id === line.dumpId);
    if (!dump) throw new EngineError("DUMP_NOT_FOUND", `unknown supply dump: ${line.dumpId}`);
    if (line.t > dump.t) {
      throw new EngineError("INSUFFICIENT_SUPPLY", `${dump.id} has ${dump.t}T but ${line.t}T were allocated`);
    }
    dump.t -= line.t;
    events.push({
      type: "CONSTRUCTION_SUPPLY_PAID",
      side,
      unitId: worker.id,
      hex,
      dumpId: dump.id,
      costT: line.t,
      remainingT: dump.t,
      project: "port",
    });
    if (dump.t <= 0) {
      state.supplyDumps = state.supplyDumps.filter(candidate => candidate.id !== dump.id);
      events.push({ type: "SUPPLY_DUMP_EMPTY", side, dumpId: dump.id, hex: dump.hex });
    }
  }
  const toDamage = Math.max(0, fromDamage - 1);
  state.portDamage = { ...(state.portDamage ?? {}), [hex]: toDamage };
  state.portRepairProjects = [
    ...(state.portRepairProjects ?? []),
    { hex, turn: state.turn, phase: state.phase, side, unitId: worker.id },
  ];
  worker.moved = true;
  events.push({
    type: "PORT_REPAIRED",
    hex,
    side,
    fromDamage,
    toDamage,
    costT,
    unitId: worker.id,
  });
}

export interface StrategicOverstackInfo {
  hex: HexId;
  side: Side;
  re: number;
  unitIds: string[];
}

/** OCS 21.12c: at most 3 RE of strategic-mode units may end a phase in one hex. */
export function strategicOverstacks(state: GameState): StrategicOverstackInfo[] {
  if (!state.titleRules?.optionalRules.strategicStackLimit) return [];
  const byHex = new Map<HexId, UnitInstance[]>();
  for (const unit of state.units) {
    if (!unit.hex || unit.unitClass !== "ground" || unit.mode !== "strategic") continue;
    const hex = canonicalHexId(unit.hex);
    const list = byHex.get(hex) ?? [];
    list.push(unit);
    byHex.set(hex, list);
  }
  const result: StrategicOverstackInfo[] = [];
  for (const [hex, units] of byHex) {
    if (units.length === 1 && units[0].steps > 1) continue;
    const re = units.reduce((sum, unit) => sum + effectiveStackPoints(unit), 0);
    if (re <= 3 + 1e-9) continue;
    result.push({
      hex,
      side: units[0].side,
      re,
      unitIds: units.map(unit => unit.id).sort(),
    });
  }
  return result.sort((left, right) => left.hex.localeCompare(right.hex, undefined, { numeric: true }));
}

/** Owner-selected discard for an OCS 21.12c strategic overstack. */
export function discardStrategicUnits(
  state: GameState,
  action: Extract<GameAction, { type: "DISCARD_STRATEGIC_UNITS" }>,
  events: GameEvent[],
): void {
  if (!state.titleRules?.optionalRules.strategicStackLimit) {
    throw new EngineError("RULE_DISABLED", "OCS 21.12c is not enabled");
  }
  const hex = canonicalHexId(action.hex);
  const record = strategicOverstacks(state).find(candidate => candidate.hex === hex);
  if (!record) throw new EngineError("NO_STRATEGIC_OVERSTACK", `${hex} is not over the 3 RE limit`);
  if (record.side !== state.currentSide) {
    throw new EngineError("WRONG_SIDE", "only the owning side may discard its strategic-mode units");
  }
  if (!action.unitIds.length) {
    throw new EngineError("NO_UNITS_SELECTED", "select at least one strategic-mode unit to discard");
  }
  const chosen = [...new Set(action.unitIds)];
  for (const unitId of chosen) {
    if (!record.unitIds.includes(unitId)) {
      throw new EngineError("UNIT_NOT_IN_HEX", `${unitId} is not a strategic-mode unit in ${hex}`);
    }
  }
  const removed = state.units.filter(unit => chosen.includes(unit.id));
  state.units = state.units.filter(unit => !chosen.includes(unit.id));
  state.destroyedUnits.push(...removed.map(unit => ({
    unit: structuredClone(unit),
    turn: state.turn,
    side: unit.side,
    reason: "strategic overstack (OCS 21.12c)",
  })));
  events.push({ type: "STRATEGIC_UNITS_DISCARDED", hex, side: record.side, unitIds: chosen });
  for (const unitId of chosen) {
    events.push({ type: "UNIT_REMOVED", unitId, hex, reason: "overstack" });
  }
  const remaining = strategicOverstacks(state).find(candidate => candidate.hex === hex);
  if (remaining) {
    events.push({
      type: "STRATEGIC_OVERSTACK",
      hex,
      side: remaining.side,
      re: remaining.re,
      unitIds: remaining.unitIds,
    });
  }
}

/** Recompute objective control and VP. Control changes only when one side is present. */
export function updateVpControl(state: GameState, events: GameEvent[]): void {
  const control = { ...(state.vpControl ?? {}) };
  const scored = { ...(state.scoredObjectives ?? {}) };
  const vp: Record<Side, number> = Object.fromEntries(state.sides.map(side => [side, 0]));
  for (const objective of state.objectives ?? []) {
    const hexes = [...new Set([objective.hex, ...(objective.hexes ?? [])]
      .map(hex => canonicalHexId(hex)))];
    const sidesHere = new Set<Side>();
    for (const hex of hexes) {
      const here = new Set(
        state.units
          .filter(unit => unit.hex === hex && unit.unitClass === "ground")
          .map(unit => unit.side),
      );
      if (here.size === 1) {
        const side = [...here][0];
        control[hex] = side;
        sidesHere.add(side);
      } else {
        for (const side of here) sidesHere.add(side);
      }
    }
    const key = objective.id ?? hexes[0];
    if (sidesHere.size === 1) {
      control[key] = [...sidesHere][0];
    }
  }
  state.vpControl = control;
  for (const objective of state.objectives ?? []) {
    const key = objective.id ?? canonicalHexId(objective.hex);
    if (objective.once && scored[key]) {
      vp[scored[key]] += objective.vp;
      continue;
    }
    const controller = control[key] ?? control[canonicalHexId(objective.hex)];
    if (!controller || !state.sides.includes(controller)) continue;
    if (objective.side && objective.side !== controller) continue;
    if (objective.once) scored[key] = controller;
    vp[controller] += objective.vp;
  }
  state.scoredObjectives = scored;
  const changed = state.sides.some(side => (state.vp?.[side] ?? 0) !== vp[side]);
  state.vp = vp;
  if (changed) {
    for (const side of state.sides) {
      events.push({ type: "VP_UPDATED", side, vp: vp[side], control });
    }
  }
}

/** Check scenario victory conditions after a VP/control update. */
export function checkVictory(state: GameState, events: GameEvent[]): void {
  if (state.gameOver) return;
  const finalTurnReached = state.lastTurn !== undefined && state.turn > state.lastTurn;
  for (const condition of state.victoryConditions ?? []) {
    if (!state.sides.includes(condition.side)) continue;
    if (condition.timing === "final" && !finalTurnReached) continue;
    const subject = condition.subject ?? condition.side;
    let met = false;
    if (condition.type === "vp") {
      met = (state.vp?.[subject] ?? 0) >= (condition.target ?? Number.POSITIVE_INFINITY);
    } else if (condition.type === "vpAtMost") {
      met = (state.vp?.[subject] ?? 0) <= (condition.target ?? Number.NEGATIVE_INFINITY);
    } else if (condition.type === "objectives") {
      const wanted = condition.hexes?.map(hex => canonicalHexId(hex));
      const count = (state.objectives ?? []).filter(objective => {
        const key = objective.id ?? canonicalHexId(objective.hex);
        if (wanted && !wanted.includes(canonicalHexId(objective.hex))) return false;
        return state.vpControl?.[key] === condition.side;
      }).length;
      met = count >= (condition.target ?? Number.POSITIVE_INFINITY);
    } else if (condition.type === "suddenDeath") {
      met = condition.byTurn !== undefined
        && state.turn > condition.byTurn
        && (state.vp?.[condition.side] ?? 0) >= (condition.target ?? 0);
    }
    if (condition.byTurn !== undefined && state.turn > condition.byTurn) {
      met = false;
    }
    if (!met) continue;
    state.gameOver = {
      winner: condition.side,
      reason: `victory condition: ${condition.type}`,
      turn: state.turn,
    };
    events.push({
      type: "GAME_OVER",
      winner: condition.side,
      reason: state.gameOver.reason,
      turn: state.turn,
    });
    return;
  }
  if (finalTurnReached) {
    state.gameOver = {
      winner: null,
      reason: "campaign reached its final turn without a victory threshold",
      turn: state.turn,
    };
    events.push({
      type: "GAME_OVER",
      winner: null,
      reason: state.gameOver.reason,
      turn: state.turn,
    });
  }
}

/** Record destroyed units once, from the UNIT_REMOVED events of an action. */
export function recordDestroyedUnits(
  state: GameState,
  before: Map<string, UnitInstance>,
  events: GameEvent[],
): void {
  for (const event of events) {
    if (event.type !== "UNIT_REMOVED") continue;
    const unit = before.get(event.unitId);
    if (!unit) continue;
    state.destroyedUnits = state.destroyedUnits ?? [];
    if (state.destroyedUnits.some(record => record.unit.id === unit.id)) continue;
    state.destroyedUnits.push({
      unit: structuredClone(unit),
      turn: state.turn,
      side: unit.side,
      reason: event.reason,
    });
  }
}

