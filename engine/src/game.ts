import type {
  ActionResult,
  GameAction,
  GameEvent,
  GameState,
  MapDefinition,
  ScenarioDefinition,
  Side,
  TitleDefinition,
  UnitInstance,
  UnitMode,
} from "./types.ts";
import { EngineError } from "./types.ts";
import { canonicalHexId } from "./hex-model.ts";
import {
  advancePhase,
  effectiveMovementAllowance,
  movementAllowanceFor,
  PHASE_ORDER,
} from "./rules/turn-manager.ts";
import { applyMove, applyStackMove } from "./rules/movement.ts";
import {
  applySupply,
  directDrawUnits,
  eatSupply,
  refuelFormation,
  refuelHq,
  refuelUnits,
  runSupplyAttrition,
} from "./rules/supply.ts";
import { attackNow, chooseCombat, declareCombat, declareOverrun, resolveCombat } from "./rules/combat.ts";
import { resolveBarrage } from "./rules/barrage.ts";
import { isEnemyZOCAt } from "./rules/zoc.ts";
import { effectiveStackPoints } from "./rules/unit-values.ts";
import { assertTemplateExists, createUnitInstance } from "./rules/unit-factory.ts";
import {
  airHqSupplyDrop,
  buildAirstrip,
  cancelAirdrop,
  captureAirbases,
  delayAirdrop,
  downgradeAirbase,
  planAirdrop,
  resolveAirMission,
  setFrontStatus,
  serviceAircraft,
} from "./rules/air.ts";
import {
  attemptBreakout,
  buildFort,
  demolishFort,
  captureFacilities,
  captureSupplyDumps,
  captureTransportPoints,
  checkVictory,
  chooseInitiative,
  chooseTransportDisplacement,
  destroySupplyDump,
  discardStrategicUnits,
  mergeUnits,
  placeReinforcement,
  railTransport,
  rebuildUnit,
  recordDestroyedUnits,
  repairPort,
  splitUnit,
  strategicOverstacks,
  updateVpControl,
} from "./rules/campaign.ts";
import { loadTransport, moveTransport, unloadTransport } from "./rules/transport.ts";
import { normalizeMap, type MapInput } from "./rules/board.ts";
import { resolveAssets, resolveTitleRules } from "./rules/titles.ts";
import { assertScenarioValid, prepareScenario } from "./rules/scenario.ts";
import { repairRail } from "./rules/rail.ts";

function assertUnique<T>(values: T[], code: string, label: string): void {
  const seen = new Set<T>();
  for (const value of values) {
    if (seen.has(value)) throw new EngineError(code, `duplicate ${label}: ${String(value)}`);
    seen.add(value);
  }
}

function instantiateUnits(scenario: ScenarioDefinition): UnitInstance[] {
  const templates = new Map(scenario.templates.map(template => [template.id, template]));
  const units: UnitInstance[] = [];

  for (const setup of scenario.setup) {
    const template = assertTemplateExists(templates, setup.templateId, setup.unitId);
    units.push(createUnitInstance(setup, template));
  }

  return units;
}

/**
 * OCS 13.7: a formation marker represents one of its on-map units and moves
 * with it. The marker itself never moves independently.
 */
export function syncFormationMarkers(state: GameState): void {
  for (const marker of state.units) {
    if (marker.type !== "formation" || !marker.formation) continue;
    const candidates = state.units.filter(unit =>
      unit.side === marker.side
      && unit.formation === marker.formation
      && unit.type !== "formation"
      && Boolean(unit.hex),
    );
    if (!candidates.length) {
      marker.formationAnchorUnitId = null;
      continue;
    }
    const current = marker.formationAnchorUnitId
      ? candidates.find(unit => unit.id === marker.formationAnchorUnitId)
      : undefined;
    const anchor = current
      ?? candidates.find(unit => unit.hex === marker.hex)
      ?? candidates[0];
    marker.formationAnchorUnitId = anchor.id;
    marker.hex = anchor.hex;
  }
}

export function stackPointsInHex(state: GameState, hex: HexId): number {
  const canonical = canonicalHexId(hex);
  return state.units
    .filter(unit => unit.hex === canonical)
    .reduce((sum, unit) => sum + effectiveStackPoints(unit), 0);
}

export interface OverstackInfo {
  hex: HexId;
  points: number;
  limit: number;
  unitIds: string[];
}

export function overstackedHexes(state: GameState): OverstackInfo[] {
  const byHex = new Map<HexId, OverstackInfo>();
  for (const unit of state.units) {
    if (!unit.hex) continue;
    const canonical = canonicalHexId(unit.hex);
    let info = byHex.get(canonical);
    if (!info) {
      info = {
        hex: canonical,
        points: 0,
        limit: state.stackLimit,
        unitIds: [],
      };
      byHex.set(canonical, info);
    }
    info.points += effectiveStackPoints(unit);
    info.unitIds.push(unit.id);
  }

  return [...byHex.values()]
    .filter(info => info.points > info.limit)
    .sort((left, right) => left.hex.localeCompare(right.hex, undefined, { numeric: true }));
}

export function assertNoOverstack(state: GameState): void {
  const overstack = overstackedHexes(state);
  if (overstack.length > 0) {
    const detail = overstack
      .map(info => `${info.hex}: ${info.points}/${info.limit} RE`)
      .join(", ");
    throw new EngineError("OVERSTACK", `overstacked hexes must be resolved before ending the phase: ${detail}`);
  }
}

export function createGame(
  scenario: ScenarioDefinition,
  mapInput: MapInput,
  title?: TitleDefinition | null,
): GameState {
  const map = normalizeMap(mapInput);
  scenario = prepareScenario(scenario, map);
  const scenarioMapIds = scenario.mapIds?.length ? scenario.mapIds : [scenario.mapId];
  if (Array.isArray(mapInput)) {
    const provided = mapInput.map(map => map.id);
    const missing = scenarioMapIds.filter(id => !provided.includes(id));
    if (missing.length) {
      throw new EngineError(
        "MAP_MISMATCH",
        `scenario expects ${scenarioMapIds.join(", ")}, but got ${provided.join(", ")}`,
      );
    }
  } else if (!scenarioMapIds.includes(mapInput.id)) {
    throw new EngineError(
      "MAP_MISMATCH",
      `scenario expects ${scenarioMapIds.join(", ")}, but got ${mapInput.id}`,
    );
  }
  // Core game creation validates references and syntax. Map-bound checks are
  // performed by the scenario loader/import tools, where a complete map
  // registry is available; sparse test maps intentionally omit most hexes.
  assertUnique(scenario.templates.map(template => template.id), "DUPLICATE_TEMPLATE", "template id");
  assertUnique(scenario.setup.map(setup => setup.unitId), "DUPLICATE_UNIT", "unit id");
  assertScenarioValid(scenario);

  const sideIds = scenario.sides?.map(side => side.id)
    ?? Object.keys(scenario.supplySources ?? {});
  const sides: Side[] = sideIds.length === 2
    ? sideIds
    : Object.keys(scenario.supplySources ?? {});
  if (sides.length !== 2) {
    throw new EngineError("SIDES_REQUIRED", "an OCS scenario must define exactly two sides");
  }
  if (!sides.includes(scenario.firstSide)) {
    throw new EngineError("FIRST_SIDE_UNKNOWN", `${scenario.firstSide} is not one of the scenario sides`);
  }
  const titleRules = resolveTitleRules(scenario.titleId, sides, title, scenario.rules);
  // TTW 1.6a: flak/AA counters carry their DRM as artwork rather than data.
  // Titles describe the value by nationality so imported scenarios stay
  // data-driven and no title-specific branch leaks into the air rules.
  if (titleRules.combat.flakByNationality) {
    for (const template of scenario.templates) {
      if (template.flak !== undefined) continue;
      const isFlak = template.symbol === "aa"
        || /flak|anti-?air|防空|高炮/i.test(template.name ?? "");
      if (!isFlak) continue;
      const value = titleRules.combat.flakByNationality[template.nationality ?? ""];
      if (value) template.flak = value;
    }
  }
  const phaseSequence = scenario.phaseSequence?.length
    ? [...scenario.phaseSequence]
    : [...PHASE_ORDER];
  const startPhase = scenario.startPhase ?? phaseSequence[0];
  if (!phaseSequence.includes(startPhase)) {
    throw new EngineError(
      "START_PHASE_UNKNOWN",
      `start phase ${startPhase} is not in the scenario phase sequence`,
    );
  }
  const emptySideMap = <T>(value: Record<string, T> | undefined, fallback: T): Record<Side, T> =>
    Object.fromEntries(sides.map(side => [side, structuredClone(value?.[side] ?? fallback)]));


  const allowedModes: UnitMode[] = titleRules.unitModes;
  for (const setup of scenario.setup) {
    if (!allowedModes.includes(setup.mode)) {
      throw new EngineError("INVALID_SETUP_MODE", `invalid setup mode for ${setup.unitId}: ${setup.mode}`);
    }
  }

  for (const side of sides) {
    const sideSources = scenario.supplySources?.[side] ?? [];
    for (const source of sideSources) canonicalHexId(source);
  }
  for (const side of sides) {
    const sideSources = scenario.railSources?.[side] ?? [];
    for (const source of sideSources) canonicalHexId(source);
  }
  for (const side of sides) {
    const sideStations = scenario.railControl?.[side] ?? [];
    for (const station of sideStations) canonicalHexId(station);
  }
  for (const dump of scenario.supplyDumps ?? []) {
    canonicalHexId(dump.hex);
  }

  const airbases = new Map<string, { hex: string; side: Side; level: number; name?: string }>();
  for (const [hex, definition] of Object.entries(map.hexes)) {
    if (!definition.airbase?.side) continue;
    airbases.set(hex, {
      hex,
      side: definition.airbase.side,
      level: Math.max(0, Math.min(3, definition.airbase.level)),
      name: definition.airbase.name,
    });
  }
  for (const airbase of scenario.airbases ?? []) {
    const hex = canonicalHexId(airbase.hex);
    airbases.set(hex, {
      hex,
      side: airbase.side,
      level: Math.max(0, Math.min(3, airbase.level)),
      name: airbase.name,
    });
  }

  const state: GameState = {
    scenarioId: scenario.id,
    titleId: scenario.titleId ?? title?.id ?? "generic-ocs",
    titleName: title?.name,
    rulesetId: scenario.rulesetId ?? "ocs-4.3",
    // The logical board id belongs to the scenario; a composed multi-sheet
    // board is an internal coordinate carrier and must not leak into saves.
    mapId: scenario.mapId,
    mapIds: scenario.mapIds ?? [scenario.mapId],
    firstSide: scenario.firstSide,
    sides,
    sideLabels: Object.fromEntries(sides.map(side => {
      const definition = scenario.sides?.find(candidate => candidate.id === side);
      return [side, definition?.name ?? title?.sideLabels?.[side] ?? side];
    })),
    sideColors: Object.fromEntries(sides.map(side => [
      side,
      scenario.sides?.find(candidate => candidate.id === side)?.color,
    ])),
    assets: resolveAssets(title, scenario.assets),
    turn: scenario.startTurn,
    lastTurn: scenario.lastTurn,
    turnSide: scenario.firstSide,
    turnSidesPlayed: [],
    currentSide: scenario.firstSide,
    phase: startPhase,
    phaseSequence,
    stackLimit: scenario.stackLimit ?? 10,
    units: instantiateUnits(scenario),
    combats: [],
    eventLog: [],
    rngSeed: 1,
    rngCalls: 0,
    supplyPhasesCompleted: 0,
    weather: "dry",
    flightWeather: "normal",
    pendingCombat: null,
    pendingReinforcements: [],
    supplySources: emptySideMap(scenario.supplySources, []),
    supplyRange: scenario.supplyRange,
    supplyModel: scenario.supplyModel ?? "budget",
    railSources: emptySideMap(scenario.railSources, []),
    railControl: emptySideMap(scenario.railControl, []),
    railSupplyRange: scenario.railSupplyRange ?? scenario.supplyRange,
    supplyDumps: (scenario.supplyDumps ?? []).map(dump => {
      const canonical = canonicalHexId(dump.hex);
      return {
        id: dump.id,
        side: dump.side,
        hex: canonical,
        t: Math.max(0, Math.round(dump.sp * 4)),
        kind: dump.kind ?? "dump",
        name: dump.name,
      };
    }),
    directDrawRange: scenario.directDrawRange ?? 5,
    airbases: [...airbases.values()],
    trainbusting: [],
    airMissions: [],
    airTransferActive: [],
    phaseStartHexes: {},
    airUnloadByBase: [],
    servicedAirbases: [],
    airbaseBuilds: [],
    airdropPlans: [],
    airHQDrops: [],
    breakoutReturns: [],
    railGauge: (() => {
      const fallback = scenario.railGauge?.default ?? "standard";
      return {
        default: fallback,
        bySide: Object.fromEntries(sides.map(side => [
          side,
          scenario.railGauge?.bySide?.[side] ?? fallback,
        ])),
        hexes: Object.fromEntries(Object.entries(scenario.railGauge?.hexes ?? {}).map(
          ([hex, gauge]) => [canonicalHexId(hex), gauge],
        )),
      };
    })(),
    railRepairs: [],
    airbaseReductions: [],
    portDamage: {},
    dumpDestructionAttempts: [],
    pendingTransportDisplacements: [],
    supplyExtenders: [],
    unitTemplates: Object.fromEntries(scenario.templates.map(template => [template.id, structuredClone(template)])),
    reinforcements: structuredClone(scenario.reinforcements ?? []),
    arrivedReinforcementIds: [],
    replacementPools: Object.fromEntries(sides.map(side => [
      side,
      structuredClone(scenario.replacementPools?.[side] ?? { side, repl: 0 }),
    ])),
    replacementUnits: structuredClone(scenario.replacementUnits ?? []),
    breakdowns: structuredClone(scenario.breakdowns ?? []),
    destroyedUnits: [],
    railCapacity: scenario.railCapacity ? emptySideMap(scenario.railCapacity, 0) : {},
    railUsed: emptySideMap({}, 0),
    objectives: structuredClone(scenario.victory?.objectives ?? []),
    vpControl: {},
    scoredObjectives: {},
    vp: emptySideMap({}, 0),
    victoryConditions: structuredClone(scenario.victory?.conditions ?? []),
    offboardAreas: structuredClone(scenario.offboardAreas ?? []),
    fortLevels: Object.fromEntries(
      Object.entries(map.hexes)
        .filter(([, definition]) => definition.fort !== undefined)
        .map(([hex, definition]) => [hex, definition.fort]),
    ),
    fortControl: Object.fromEntries(
      Object.entries(scenario.fortControl ?? {}).map(([hex, side]) => [canonicalHexId(hex), side]),
    ),
    portControl: Object.fromEntries(
      Object.entries(scenario.portControl ?? {}).map(([hex, side]) => [canonicalHexId(hex), side]),
    ),
    weatherTable: structuredClone(scenario.weatherTable),
    initiativeEnabled: scenario.initiative ?? false,
    initiativeSide: null,
    initiativeRoll: {},
    gameOver: null,
    titleRules,
  };

  for (const unit of state.units) {
    state.phaseStartHexes![unit.id] = unit.hex;
  }

  if (!scenario.allowInitialOverstack) assertNoOverstack(state);

  const events: GameEvent[] = [
    { type: "GAME_CREATED", scenarioId: scenario.id, turn: state.turn, side: state.currentSide },
    { type: "PHASE_START", side: state.currentSide, phase: state.phase },
  ];

  syncFormationMarkers(state);
  // Warm-up passes so both sides' ZOC projection sees the other side's
  // initial supplied state, then a clean pass for the event log.
  for (let pass = 0; pass < 3; pass += 1) {
    for (const side of sides) applySupply(state, map, side);
  }
  for (const side of sides) events.push(...applySupply(state, map, side));
  updateVpControl(state, events);
  checkVictory(state, events);

  state.eventLog = events;
  return state;
}

function dismissOverstack(
  state: GameState,
  action: Extract<GameAction, { type: "DISMISS_OVERSTACK" }>,
  events: GameEvent[],
): void {
  const canonical = canonicalHexId(action.hex);
  const info = overstackedHexes(state).find(candidate => candidate.hex === canonical);
  if (!info) {
    throw new EngineError("NOT_OVERSTACKED", `hex ${canonical} is not overstacked`);
  }

  const requested = [...new Set(action.unitIds)];
  const units = requested.map(unitId => {
    const unit = state.units.find(candidate => candidate.id === unitId);
    if (!unit || unit.hex !== canonical) {
      throw new EngineError("UNIT_NOT_IN_HEX", `unit ${unitId} is not in ${canonical}`);
    }
    if (unit.side !== state.currentSide) {
      throw new EngineError("WRONG_SIDE", "only units of the active side may be removed to resolve overstack");
    }
    return unit;
  });

  const removedPoints = units.reduce((sum, unit) => sum + effectiveStackPoints(unit), 0);
  const pointsAfter = info.points - removedPoints;
  if (pointsAfter > state.stackLimit) {
    throw new EngineError(
      "INSUFFICIENT_REMOVAL",
      `removing ${removedPoints} RE leaves ${pointsAfter}/${state.stackLimit} RE in ${canonical}`,
    );
  }

  const removedIds = new Set(requested);
  state.units = state.units.filter(unit => !removedIds.has(unit.id));
  for (const unit of units) {
    events.push({ type: "UNIT_REMOVED", unitId: unit.id, hex: canonical, reason: "overstack" });
  }
  events.push({
    type: "OVERSTACK_DISMISSED",
    hex: canonical,
    removedUnitIds: requested,
    pointsAfter,
  });
}

export function apply(
  state: GameState,
  mapInput: MapInput,
  action: GameAction,
): ActionResult {
  if (state.gameOver) {
    throw new EngineError("GAME_OVER", `the game is over: ${state.gameOver.reason}`);
  }
  const map = normalizeMap(mapInput);
  const next: GameState = structuredClone(state);
  const beforeUnits = new Map(state.units.map(unit => [unit.id, unit]));
  const events: GameEvent[] = [];

  if ((next.pendingTransportDisplacements?.length ?? 0) > 0
    && action.type !== "CHOOSE_TRANSPORT_DISPLACEMENT") {
    throw new EngineError(
      "TRANSPORT_DISPLACEMENT_PENDING",
      "choose where the displaced transport remainder moves before continuing",
    );
  }
  if ((next.pendingReinforcements?.length ?? 0) > 0
    && action.type !== "PLACE_REINFORCEMENT") {
    throw new EngineError(
      "REINFORCEMENT_PENDING",
      "place every pending reinforcement before continuing",
    );
  }

  switch (action.type) {
    case "CHANGE_MODE": {
      if (next.phase !== "movement") {
        throw new EngineError("WRONG_PHASE", "mode changes are allowed only in the movement phase");
      }
      const unit = next.units.find(candidate => candidate.id === action.unitId);
      if (!unit) throw new EngineError("UNIT_NOT_FOUND", `unknown unit: ${action.unitId}`);
      if (unit.side !== next.currentSide) {
        throw new EngineError("WRONG_SIDE", "unit does not belong to the active side");
      }
      if (!unit.hex) throw new EngineError("UNIT_OFF_MAP", "off-map units cannot change map mode");
      if (unit.moved) {
        throw new EngineError("UNIT_ALREADY_MOVED", "a unit that has already moved cannot change mode");
      }
      if (unit.mode === action.mode) {
        throw new EngineError("MODE_UNCHANGED", `unit is already in ${action.mode} mode`);
      }
      if (unit.unitClass !== "ground") {
        throw new EngineError("MODE_NOT_ALLOWED", "only ground units use map modes");
      }
      if (unit.mode === "reserve") {
        throw new EngineError(
          "RESERVE_RELEASE_REQUIRED",
          "reserve markers are removed by releasing the unit during the Reaction or Exploitation Phase",
        );
      }
      if (action.mode === "reserve" && isEnemyZOCAt(next, unit.hex, unit.side, { ignoreCancellation: true, map })) {
        throw new EngineError(
          "RESERVE_IN_ENEMY_ZOC",
          "a unit in an enemy ZOC cannot adopt Reserve mode (OCS 5.7c)",
        );
      }
      if (action.mode === "reserve" && unit.mode === "strategic") {
        throw new EngineError("STRATEGIC_TO_RESERVE", "a strategic-mode unit must first adopt combat/movement mode");
      }
      if (action.mode === "strategic" && isEnemyZOCAt(next, unit.hex, unit.side, { ignoreCancellation: true, map })) {
        throw new EngineError("STRATEGIC_IN_ENEMY_ZOC", "a unit in an enemy ZOC cannot adopt strategic mode (OCS 5.8)");
      }

      const from = unit.mode;
      unit.mode = action.mode;
      if (action.mode === "reserve") {
        unit.reserveFace = from;
        unit.releasedReserve = false;
      } else {
        unit.reserveFace = null;
      }
      unit.remainingMA = movementAllowanceFor(next, unit);
      events.push({ type: "MODE_CHANGED", unitId: unit.id, from, to: action.mode });
      break;
    }

    case "RESERVE_HEX": {
      if (next.phase !== "movement") {
        throw new EngineError(
          "WRONG_PHASE",
          "Reserve mode can be adopted only in the movement phase",
        );
      }
      const hex = canonicalHexId(action.hex);
      const units = next.units.filter(unit =>
        unit.hex === hex
        && unit.side === next.currentSide
        && unit.unitClass === "ground"
        && unit.type !== "formation"
      );
      if (!units.length) {
        throw new EngineError("NO_UNITS", `no friendly ground units in ${hex}`);
      }
      if (isEnemyZOCAt(next, hex, next.currentSide, { ignoreCancellation: true, map })) {
        throw new EngineError(
          "RESERVE_IN_ENEMY_ZOC",
          "units in an enemy ZOC cannot adopt Reserve mode (OCS 5.7c)",
        );
      }
      const changed: string[] = [];
      const skipped: Array<{ unitId: string; reason: string }> = [];
      for (const unit of units) {
        if (unit.mode === "reserve") {
          skipped.push({ unitId: unit.id, reason: "already-reserve" });
          continue;
        }
        if (unit.moved) {
          skipped.push({ unitId: unit.id, reason: "already-moved" });
          continue;
        }
        if (unit.mode === "strategic") {
          skipped.push({ unitId: unit.id, reason: "strategic" });
          continue;
        }
        const from = unit.mode;
        unit.mode = "reserve";
        unit.reserveFace = from === "movement" ? "movement" : "combat";
        unit.releasedReserve = false;
        unit.remainingMA = movementAllowanceFor(next, unit);
        events.push({ type: "MODE_CHANGED", unitId: unit.id, from, to: "reserve" });
        changed.push(unit.id);
      }
      if (!changed.length) {
        throw new EngineError(
          "RESERVE_HEX_EMPTY",
          "no unit in the hex can adopt Reserve mode",
        );
      }
      events.push({ type: "HEX_RESERVED", hex, unitIds: changed, skipped });
      break;
    }

    case "RELEASE_RESERVE": {
      if (next.phase !== "reaction" && next.phase !== "exploit") {
        throw new EngineError(
          "WRONG_PHASE",
          "Reserve markers can be released only in the Reaction or Exploitation Phase (OCS 5.7b)",
        );
      }
      const ids = [...new Set(action.unitIds)];
      if (!ids.length) throw new EngineError("NO_UNITS", "select at least one Reserve unit to release");
      const units = ids.map(unitId => {
        const unit = next.units.find(candidate => candidate.id === unitId);
        if (!unit) throw new EngineError("UNIT_NOT_FOUND", `unknown unit: ${unitId}`);
        if (unit.side !== next.currentSide) {
          throw new EngineError("WRONG_SIDE", "only the active side may release Reserves");
        }
        if (unit.mode !== "reserve") {
          throw new EngineError("NOT_IN_RESERVE", `${unit.id} is not in Reserve mode`);
        }
        if (!unit.hex) throw new EngineError("UNIT_OFF_MAP", "off-map units cannot release Reserve");
        return unit;
      });
      if (units.some(unit => unit.hex !== units[0].hex)) {
        throw new EngineError("STACK_NOT_COLOCATED", "released Reserve units must be stacked together");
      }
      for (const unit of units) {
        const face = unit.reserveFace ?? "combat";
        unit.mode = face;
        unit.reserveFace = null;
        unit.releasedReserve = true;
        unit.moved = false;
        unit.zocStopped = false;
        unit.remainingMA = movementAllowanceFor(next, unit);
        // OCS 11.0b: released Reserves are shown with an Exploitation marker
        // during the Exploitation Phase, but use their full MA.
        unit.exploitMode = next.phase === "exploit";
      }
      events.push({
        type: "RESERVE_RELEASED",
        side: next.currentSide,
        unitIds: units.map(unit => unit.id),
        phase: next.phase,
        movementAllowance: units[0].remainingMA,
      });
      break;
    }

    case "MOVE_UNIT": {
      // OCS permits temporary overstack while moving. It is resolved when the
      // active player tries to end the movement segment/phase.
      events.push(applyMove(next, map, action.unitId, action.to));
      break;
    }

    case "MOVE_STACK": {
      events.push(...applyStackMove(next, map, action.unitIds, action.to));
      break;
    }

    case "EAT_SUPPLY": {
      events.push(...eatSupply(next, map, action.unitIds, action.dumpId));
      break;
    }

    case "BARRAGE": {
      resolveBarrage(next, map, action, events);
      break;
    }

    case "REFUEL_UNIT": {
      events.push(...refuelUnits(next, map, action.unitIds, action.allocations));
      break;
    }

    case "REFUEL_HQ": {
      events.push(...refuelHq(next, map, action.hqUnitId, action.allocations));
      break;
    }

    case "REFUEL_FORMATION": {
      events.push(...refuelFormation(next, map, action.formationMarkerId));
      break;
    }

    case "SET_FORMATION_ANCHOR": {
      const marker = next.units.find(unit => unit.id === action.formationMarkerId);
      if (!marker || marker.type !== "formation") {
        throw new EngineError("NOT_FORMATION_MARKER", `${action.formationMarkerId} is not a formation marker`);
      }
      if (!marker.formation) {
        throw new EngineError("NOT_FORMATION_MARKER", "the marker has no formation identity");
      }
      if (marker.side !== next.currentSide) {
        throw new EngineError("WRONG_SIDE", "only the active side may set a formation anchor");
      }
      const anchor = next.units.find(unit => unit.id === action.anchorUnitId);
      if (!anchor || !anchor.hex) {
        throw new EngineError("UNIT_NOT_FOUND", `unknown on-map anchor unit: ${action.anchorUnitId}`);
      }
      if (anchor.type === "formation" || anchor.side !== marker.side || anchor.formation !== marker.formation) {
        throw new EngineError(
          "INVALID_FORMATION_ANCHOR",
          "the anchor must be an on-map unit of the same formation",
        );
      }
      marker.formationAnchorUnitId = anchor.id;
      marker.hex = anchor.hex;
      break;
    }

    case "OVERRUN": {
      declareOverrun(next, map, action, events);
      break;
    }

    case "DISMISS_OVERSTACK": {
      dismissOverstack(next, action, events);
      break;
    }

    case "DECLARE_COMBAT": {
      declareCombat(next, map, action, events);
      break;
    }

    case "RESOLVE_COMBAT": {
      resolveCombat(next, map, action, events);
      break;
    }

    case "ATTACK": {
      attackNow(next, map, action, events);
      break;
    }

    case "COMBAT_CHOICE": {
      chooseCombat(next, map, action, events);
      break;
    }

    case "AIR_MISSION": {
      resolveAirMission(next, map, action, events);
      break;
    }

    case "SERVICE_AIRCRAFT": {
      serviceAircraft(next, map, action, events);
      break;
    }

    case "PLAN_AIRDROP": {
      planAirdrop(next, map, action, events);
      break;
    }

    case "DELAY_AIRDROP": {
      delayAirdrop(next, action, events);
      break;
    }

    case "CANCEL_AIRDROP": {
      cancelAirdrop(next, action, events);
      break;
    }

    case "AIR_HQ_SUPPLY": {
      airHqSupplyDrop(next, map, action, events);
      break;
    }

    case "SET_FRONT_STATUS": {
      setFrontStatus(next, action, events);
      break;
    }

    case "BUILD_AIRSTRIP": {
      buildAirstrip(next, map, action, events);
      break;
    }

    case "CHOOSE_INITIATIVE": {
      chooseInitiative(next, action, events);
      break;
    }

    case "REBUILD_UNIT": {
      rebuildUnit(next, action, events);
      break;
    }

    case "SPLIT_UNIT": {
      splitUnit(next, action, events);
      break;
    }

    case "MERGE_UNITS": {
      mergeUnits(next, action, events);
      break;
    }

    case "LOAD_TRANSPORT": {
      loadTransport(next, action, events);
      break;
    }

    case "UNLOAD_TRANSPORT": {
      unloadTransport(next, action, events);
      break;
    }

    case "MOVE_TRANSPORT": {
      moveTransport(next, map, action, events);
      break;
    }

    case "CHOOSE_TRANSPORT_DISPLACEMENT": {
      chooseTransportDisplacement(next, action, events);
      break;
    }

    case "PLACE_REINFORCEMENT": {
      placeReinforcement(next, map, action, events);
      break;
    }

    case "RAIL_TRANSPORT": {
      railTransport(next, map, action, events);
      break;
    }

    case "DESTROY_SUPPLY_DUMP": {
      destroySupplyDump(next, action, events);
      break;
    }

    case "BUILD_FORT": {
      buildFort(next, map, action, events);
      break;
    }

    case "REPAIR_PORT": {
      repairPort(next, map, action, events);
      break;
    }

    case "DEMOLISH_FORT": {
      demolishFort(next, map, action, events);
      break;
    }

    case "RAIL_REPAIR": {
      repairRail(next, map, action, events);
      break;
    }

    case "DOWNGRADE_AIRBASE": {
      downgradeAirbase(next, map, action, events);
      break;
    }

    case "BREAKOUT": {
      attemptBreakout(next, map, action, events);
      break;
    }

    case "DISCARD_STRATEGIC_UNITS": {
      discardStrategicUnits(next, action, events);
      break;
    }

    case "END_PHASE": {
      if (next.pendingCombat) {
        throw new EngineError("COMBAT_CHOICE_PENDING", "finish the pending combat result before ending the phase");
      }
      assertNoOverstack(next);
      if (next.combats.some(combat => combat.status === "declared" && combat.kind !== "overrun")) {
        throw new EngineError("COMBAT_UNRESOLVED", "declared combat must be resolved before ending the phase");
      }
      const strategicOverstack = strategicOverstacks(next)
        .find(record => record.side === next.currentSide);
      if (strategicOverstack) {
        throw new EngineError(
          "STRATEGIC_OVERSTACK",
          `${strategicOverstack.hex} has ${strategicOverstack.re} RE of strategic-mode units; discard down to 3 RE before ending the phase (OCS 21.12c)`,
        );
      }
      if (next.phase === "movement") {
        if (next.titleRules?.optionalRules.strategicDirectDraw) {
          const strategic = next.units.filter(unit =>
            unit.side === next.currentSide
            && unit.mode === "strategic"
            && Boolean(unit.hex),
          );
          if (strategic.length) {
            const directDraw = directDrawUnits(next, map, next.currentSide);
            const illegal = strategic.filter(unit => !directDraw.has(unit.id));
            if (illegal.length) {
              throw new EngineError(
                "STRATEGIC_DIRECT_DRAW",
                `${illegal.map(unit => `${unit.id}@${unit.hex}`).join(", ")} end movement in strategic mode without direct-draw supply (OCS 21.12d)`,
              );
            }
          }
        }
        for (const unit of next.units) {
          if (unit.side === next.currentSide) unit.remainingMA = 0;
        }
      }
      if (next.phase === "supply") {
        if (next.supplyPhasesCompleted > 0) {
          runSupplyAttrition(next, events);
        }
        next.supplyPhasesCompleted += 1;
      }
      advancePhase(next, map, events);
      updateVpControl(next, events);
      checkVictory(next, events);
      break;
    }

    default: {
      const exhaustive: never = action;
      throw new EngineError("ACTION_UNKNOWN", `unsupported action: ${JSON.stringify(exhaustive)}`);
    }
  }

  syncFormationMarkers(next);
  captureSupplyDumps(next, events);
  captureTransportPoints(next, map, events);
  captureFacilities(next, map, events);
  updateVpControl(next, events);
  checkVictory(next, events);
  recordDestroyedUnits(next, beforeUnits, events);
  // OCS 9.14f/14.2c: any ground move, advance, or overrun into an enemy
  // airbase captures it immediately.
  captureAirbases(next, map, events);
  next.eventLog.push(...events);
  return { state: next, events };
}
