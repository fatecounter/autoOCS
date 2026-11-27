import type { GameAction, GameEvent, GameState, HexId, MapDefinition, SupplyDump, UnitInstance } from "../types.ts";
import { EngineError } from "../types.ts";
import { canonicalHexId } from "../hex-model.ts";
import { applyMove } from "./movement.ts";
import { transportEquivalent } from "./unit-values.ts";

function findUnit(state: GameState, unitId: string): UnitInstance {
  const unit = state.units.find(candidate => candidate.id === unitId);
  if (!unit) throw new EngineError("UNIT_NOT_FOUND", `unknown unit ${unitId}`);
  return unit;
}

function recalculateTransportUsed(state: GameState, transport: UnitInstance): number {
  transport.cargoUnitIds = (transport.cargoUnitIds ?? []).filter(unitId =>
    state.units.some(unit => unit.id === unitId && unit.carriedBy === transport.id),
  );
  const unitLoad = (transport.cargoUnitIds ?? []).reduce((sum, unitId) => {
    const cargo = state.units.find(unit => unit.id === unitId);
    return sum + (cargo ? transportEquivalent(cargo) : 0);
  }, 0);
  return unitLoad + Math.max(0, transport.cargoSpT ?? 0) / 4;
}

function assertTransport(state: GameState, transportId: string): UnitInstance {
  const transport = findUnit(state, transportId);
  if (transport.side !== state.currentSide) {
    throw new EngineError("WRONG_SIDE", "transport belongs to the other side");
  }
  if (transport.unitClass !== "ground" || transport.type === "formation" || transport.type === "headquarters") {
    throw new EngineError("NOT_TRANSPORT", `${transportId} is not a ground transport unit`);
  }
  if (!transport.hex) throw new EngineError("UNIT_OFF_MAP", "off-map transports cannot load");
  if ((transport.transportPoints ?? 0) <= 0) {
    throw new EngineError("NO_TRANSPORT_POINTS", `${transportId} has no transport points`);
  }
  if (transport.disrupted) throw new EngineError("UNIT_DISRUPTED", "a DG transport cannot load");
  return transport;
}

/** OCS 13.2: load ground units onto a transport-point unit. */
export function loadTransport(
  state: GameState,
  action: Extract<GameAction, { type: "LOAD_TRANSPORT" }>,
  events: GameEvent[],
): void {
  if (state.phase !== "movement") {
    throw new EngineError("WRONG_PHASE", "loading happens in the Movement Phase (OCS 13.2)");
  }
  const transport = assertTransport(state, action.transportId);
  if (transport.moved) throw new EngineError("TRANSPORT_ALREADY_MOVED", "a moved transport cannot load");
  const cargoIds = [...new Set(action.unitIds)];
  const spT = action.spT ?? 0;
  if (!Number.isInteger(spT) || spT < 0) {
    throw new EngineError("INVALID_CARGO", "loaded supply must be a non-negative whole number of T");
  }
  if (!cargoIds.length && spT <= 0) {
    throw new EngineError("NO_CARGO", "select at least one cargo unit or an amount of supply");
  }
  let used = recalculateTransportUsed(state, transport);
  for (const unitId of cargoIds) {
    const cargo = findUnit(state, unitId);
    if (cargo.side !== transport.side) throw new EngineError("WRONG_SIDE", "cargo belongs to the other side");
    if (cargo.hex !== transport.hex) throw new EngineError("STACK_NOT_COLOCATED", "cargo must start with the transport");
    if (cargo.id === transport.id) throw new EngineError("INVALID_CARGO", "a transport cannot carry itself");
    if (cargo.carriedBy) throw new EngineError("ALREADY_LOADED", `${cargo.id} is already loaded`);
    if (cargo.unitClass !== "ground" || cargo.type === "formation") {
      throw new EngineError("INVALID_CARGO", `${cargo.id} cannot be carried by ground transport`);
    }
    if (cargo.moved) throw new EngineError("CARGO_ALREADY_MOVED", `${cargo.id} has already moved`);
    used += transportEquivalent(cargo);
  }
  let dump: SupplyDump | undefined;
  if (spT > 0) {
    if (!action.supplyDumpId) {
      throw new EngineError("SUPPLY_DUMP_REQUIRED", "loading SP needs a supply dump in the transport's hex");
    }
    dump = state.supplyDumps.find(candidate => candidate.id === action.supplyDumpId);
    if (!dump) throw new EngineError("DUMP_NOT_FOUND", `unknown supply dump: ${action.supplyDumpId}`);
    if (dump.side !== transport.side) throw new EngineError("WRONG_DUMP_SIDE", "the dump belongs to the other side");
    if (canonicalHexId(dump.hex) !== canonicalHexId(transport.hex)) {
      throw new EngineError("SUPPLY_DUMP_NOT_HERE", "a transport can only load SP in the dump's hex");
    }
    if (dump.t < spT) {
      throw new EngineError("INSUFFICIENT_SUPPLY", `${dump.id} has ${dump.t}T but ${spT}T were requested`);
    }
    used += spT / 4;
  }
  const capacity = transport.transportPoints ?? 0;
  if (used > capacity + 1e-9) {
    throw new EngineError(
      "TRANSPORT_CAPACITY",
      `${transport.id} can carry ${capacity} RE but the load is ${used} RE`,
    );
  }
  if (dump && spT > 0) {
    dump.t -= spT;
    transport.cargoSpT = (transport.cargoSpT ?? 0) + spT;
    events.push({
      type: "TRANSPORT_SP_LOADED",
      transportId: transport.id,
      hex: canonicalHexId(transport.hex!),
      dumpId: dump.id,
      t: spT,
      cargoSpT: transport.cargoSpT,
      remainingT: dump.t,
    });
    if (dump.t <= 0) {
      state.supplyDumps = state.supplyDumps.filter(candidate => candidate.id !== dump.id);
      events.push({ type: "SUPPLY_DUMP_EMPTY", side: dump.side, dumpId: dump.id, hex: dump.hex });
    }
  }
  transport.cargoUnitIds = [...(transport.cargoUnitIds ?? []), ...cargoIds];
  for (const unitId of cargoIds) {
    const cargo = findUnit(state, unitId);
    cargo.carriedBy = transport.id;
    cargo.remainingMA = 0;
  }
  events.push({
    type: "TRANSPORT_LOADED",
    transportId: transport.id,
    unitIds: cargoIds,
    hex: canonicalHexId(transport.hex),
    capacity,
    used,
  });
}

/** OCS 13.2: unload cargo in the transport's current hex. */
export function unloadTransport(
  state: GameState,
  action: Extract<GameAction, { type: "UNLOAD_TRANSPORT" }>,
  events: GameEvent[],
): void {
  if (state.phase !== "movement") {
    throw new EngineError("WRONG_PHASE", "unloading happens in the Movement Phase (OCS 13.2)");
  }
  const transport = assertTransport(state, action.transportId);
  const unloadAll = !action.unitIds?.length && action.spT === undefined;
  const requested = action.unitIds?.length
    ? [...new Set(action.unitIds)]
    : (unloadAll ? [...(transport.cargoUnitIds ?? [])] : []);
  const requestedSpT = action.spT ?? (unloadAll ? Math.max(0, transport.cargoSpT ?? 0) : 0);
  if (!Number.isInteger(requestedSpT) || requestedSpT < 0) {
    throw new EngineError("INVALID_CARGO", "unloaded supply must be a non-negative whole number of T");
  }
  if (!requested.length && requestedSpT <= 0) {
    throw new EngineError("NO_CARGO", "the transport has no selected cargo to unload");
  }
  for (const unitId of requested) {
    const cargo = findUnit(state, unitId);
    if (cargo.carriedBy !== transport.id) {
      throw new EngineError("NOT_LOADED", `${unitId} is not loaded on ${transport.id}`);
    }
  }
  if (requestedSpT > (transport.cargoSpT ?? 0)) {
    throw new EngineError(
      "INSUFFICIENT_CARGO_SUPPLY",
      `${transport.id} carries ${transport.cargoSpT ?? 0}T but ${requestedSpT}T were requested`,
    );
  }
  for (const unitId of requested) {
    const cargo = findUnit(state, unitId);
    cargo.carriedBy = null;
  }
  transport.cargoUnitIds = (transport.cargoUnitIds ?? []).filter(unitId => !requested.includes(unitId));
  events.push({
    type: "TRANSPORT_UNLOADED",
    transportId: transport.id,
    unitIds: requested,
    hex: canonicalHexId(transport.hex!),
  });
  if (requestedSpT > 0) {
    const hex = canonicalHexId(transport.hex!);
    transport.cargoSpT = Math.max(0, (transport.cargoSpT ?? 0) - requestedSpT);
    let dump = state.supplyDumps.find(candidate =>
      candidate.side === transport.side
      && canonicalHexId(candidate.hex) === hex
      && candidate.kind === "dump",
    );
    if (dump) {
      dump.t += requestedSpT;
    } else {
      dump = {
        id: `unload-${transport.id}-${state.turn}-${state.eventLog.length + events.length}`,
        side: transport.side,
        hex,
        t: requestedSpT,
        kind: "dump",
        name: `卸载补给（${transport.name}）`,
      };
      state.supplyDumps.push(dump);
    }
    events.push({
      type: "TRANSPORT_SP_UNLOADED",
      transportId: transport.id,
      hex,
      t: requestedSpT,
      dumpId: dump.id,
      cargoSpT: transport.cargoSpT,
    });
  }
}

/** OCS 13.2: move a loaded transport; cargo follows without spending MP. */
export function moveTransport(
  state: GameState,
  map: MapDefinition,
  action: Extract<GameAction, { type: "MOVE_TRANSPORT" }>,
  events: GameEvent[],
): void {
  const transport = assertTransport(state, action.transportId);
  const cargoIds = [...(transport.cargoUnitIds ?? [])];
  const from = transport.hex;
  if (!from) throw new EngineError("UNIT_OFF_MAP", "off-map transports cannot move");
  const moveEvent = applyMove(state, map, transport.id, action.to);
  events.push(moveEvent);
  const to = canonicalHexId(action.to);
  for (const unitId of cargoIds) {
    const cargo = findUnit(state, unitId);
    cargo.hex = to;
    cargo.moved = true;
    cargo.remainingMA = 0;
    cargo.zocStopped = transport.zocStopped;
  }
  events.push({
    type: "TRANSPORT_MOVED",
    transportId: transport.id,
    unitIds: cargoIds,
    from: canonicalHexId(from),
    to,
  });
}

