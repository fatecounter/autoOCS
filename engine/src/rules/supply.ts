import type {
  GameEvent,
  GameState,
  HexId,
  MapDefinition,
  MovementType,
  Side,
  SupplyAllocation,
  SupplyDump,
  SupplyExtenderLink,
  UnitInstance,
} from "../types.ts";
import { EngineError } from "../types.ts";
import {
  adjacentHexes,
  canonicalHexId,
} from "../hex-model.ts";
import { entryCost } from "./terrain.ts";
import { isEnemyZOCAt } from "./zoc.ts";
import {
  railNetworkForSide,
  type RailNetworkInfo,
} from "./rail.ts";
import { bridgeHexesForSide } from "./engineering.ts";
import { effectiveStackPoints } from "./unit-values.ts";

/**
 * Supply v2 (OCS 12.3 / 12.4 / 12.6 / 12.8 / 13.3c).
 *
 * A supply line is traced from each unit back to a supply source. Sources are
 * HQ hexes (legacy scenario shorthand), scenario rail sources (map-edge rail
 * entries and railheads), and connected/controlled rail stations. A source HQ's
 * printed movement colour decides whether its throw uses truck, leg, or track
 * MP (12.3d); rail sources use truck MP. Units may receive supply in an adjacent
 * hex regardless of that hex's terrain (12.3c).
 *
 * `state.supplyRange` / `state.railSupplyRange` cap the simplified source-to-
 * unit trace. SP dumps are not ordinary supply sources: they are used for OCS
 * 12.6c "eat SP" and 12.4 combat supply, within direct-draw (5 MP) or HQ-throw
 * range.
 */

export type SupplyFailureReason =
  | "non-combat"
  | "no-source"
  | "off-map"
  | "out-of-range"
  | "blocked";

export type SupplySourceKind = "hq" | "rail-source" | "rail-station" | "extender";
export type SupplySourceReason =
  | "missing"
  | "not-rail"
  | "enemy-occupied"
  | "enemy-zoc"
  | "not-controlled"
  | "disconnected";

export interface SupplySourceInfo {
  id: string;
  hex: HexId;
  side: Side;
  kind: SupplySourceKind;
  movementType: MovementType;
  hqUnitId: string | null;
  valid: boolean;
  reason?: SupplySourceReason;
  /** Rail path from the side's rail source to a rail station. */
  railPath?: HexId[];
  railSourceHex?: HexId | null;
  /** OCS 12.7 extender that created this source. */
  extenderUnitId?: string;
  extendRange?: number;
}

export interface SupplyUnitDetail {
  unitId: string;
  side: Side;
  supplied: boolean;
  sourceId: HexId | null;
  sourceKind?: SupplySourceKind;
  movementType: MovementType | null;
  cost: number | null;
  path: HexId[];
  viaAdjacent: boolean;
  reason?: SupplyFailureReason;
}

export interface SupplyDumpInfo {
  id: string;
  side: Side;
  hex: HexId;
  t: number;
  sp: number;
  kind: SupplyDump["kind"];
  name?: string;
}

export interface SupplyDumpOption {
  dumpId: string;
  hex: HexId;
  t: number;
  sp: number;
  /** Total MP from the dump to the unit, including an HQ relay when used. */
  reachCost: number;
  via: "direct" | "hq";
  hqUnitId?: string;
}

export interface SupplySpOption {
  hex: HexId;
  unitIds: string[];
  re: number;
  costT: number;
  dumps: SupplyDumpOption[];
  /** Total T available from all reachable dumps; payment may combine them. */
  availableT: number;
  canPay: boolean;
}

export interface SupplyCalculation {
  side: Side;
  supplied: string[];
  unsupplied: string[];
  details: SupplyUnitDetail[];
  sources: SupplySourceInfo[];
  rail: RailNetworkInfo;
  extenders: SupplyExtenderLink[];
  dumps: SupplyDumpInfo[];
  spOptions: SupplySpOption[];
}

interface TraceEntry {
  cost: number;
  source: HexId;
  prev: HexId | null;
}

interface TraceResult {
  movementType: MovementType;
  entries: Map<HexId, TraceEntry>;
}

interface SourceGroup {
  movementType: MovementType;
  budget: number;
  hexes: Set<HexId>;
}

export interface DumpReach {
  cost: number;
  path: HexId[];
  via: "direct" | "hq";
  hqUnitId?: string;
}

const EPSILON = 1e-9;

function isFormation(unit: UnitInstance): boolean {
  return unit.type === "formation";
}

/** Aircraft and formation markers never trace supply lines (OCS 14.1d/15.0d). */
function isNonCombatSupplyUnit(unit: UnitInstance): boolean {
  return unit.type === "formation" || unit.type === "aircraft";
}

/** OCS 12.3d: enemy combat-unit hexes block a supply path. HQ counts as combat. */
function isSupplyBlocker(unit: UnitInstance): boolean {
  return !isNonCombatSupplyUnit(unit);
}

function sourceMovementType(state: GameState, hex: HexId, side: Side): {
  movementType: MovementType;
  hqUnitId: string | null;
} {
  const hq = state.units.find(unit =>
    unit.hex === hex
    && unit.side === side
    && unit.type === "headquarters"
    && !isFormation(unit),
  );
  if (!hq) return { movementType: "truck", hqUnitId: null };
  return {
    movementType: hq.movementType ?? hq.moveModeMovementType ?? "leg",
    hqUnitId: hq.id,
  };
}

function supplyEnemyContext(
  state: GameState,
  map: MapDefinition,
  side: Side,
): {
  enemyCombatHexes: Set<HexId>;
  zocAt: (hex: HexId) => boolean;
} {
  const enemyCombatHexes = new Set<HexId>(
    state.units
      .filter(unit => unit.side !== side && unit.hex && isSupplyBlocker(unit))
      .map(unit => unit.hex!),
  );
  const zocCache = new Map<HexId, boolean>();
  const zocAt = (hex: HexId): boolean => {
    const canonical = canonicalHexId(hex);
    const cached = zocCache.get(canonical);
    if (cached !== undefined) return cached;
    const value = isEnemyZOCAt(state, canonical, side, { map });
    zocCache.set(canonical, value);
    return value;
  };
  return { enemyCombatHexes, zocAt };
}

function hqSourceInfos(
  state: GameState,
  side: Side,
  enemyCombatHexes: ReadonlySet<HexId>,
  zocAt: (hex: HexId) => boolean,
): SupplySourceInfo[] {
  return (state.supplySources[side] ?? []).map(rawHex => {
    let hex: HexId;
    try {
      hex = canonicalHexId(rawHex);
    } catch {
      return {
        id: `hq:${rawHex}`,
        hex: rawHex,
        side,
        kind: "hq" as const,
        movementType: "truck" as MovementType,
        hqUnitId: null,
        valid: false,
        reason: "missing" as const,
      };
    }
    const { movementType, hqUnitId } = sourceMovementType(state, hex, side);
    if (enemyCombatHexes.has(hex)) {
      return {
        id: `hq:${hex}`,
        hex,
        side,
        kind: "hq",
        movementType,
        hqUnitId,
        valid: false,
        reason: "enemy-occupied",
      };
    }
    // OCS 12.6b: a supply source in an uncancelled enemy ZOC is inactive.
    if (zocAt(hex)) {
      return {
        id: `hq:${hex}`,
        hex,
        side,
        kind: "hq",
        movementType,
        hqUnitId,
        valid: false,
        reason: "enemy-zoc",
      };
    }
    return { id: `hq:${hex}`, hex, side, kind: "hq", movementType, hqUnitId, valid: true };
  });
}

/**
 * Abstract supply range for a source. A designated HQ source throws supply
 * using its own printed throw range (12.3b), just like concrete SP delivery;
 * plain map-edge sources keep the generic scenario supply range.
 */
function supplySourceBudget(state: GameState, source: SupplySourceInfo): number {
  if (source.kind === "extender") return source.extendRange ?? 5;
  if (state.supplyModel === "network" && source.kind !== "hq") {
    return Number.POSITIVE_INFINITY;
  }
  if (source.kind !== "hq") return state.railSupplyRange;
  const hq = source.hqUnitId
    ? state.units.find(unit => unit.id === source.hqUnitId)
    : undefined;
  return hq?.throwRange ?? state.supplyRange;
}

function railSourceInfos(
  side: Side,
  rail: RailNetworkInfo,
): SupplySourceInfo[] {
  const sources: SupplySourceInfo[] = [];
  for (const source of rail.sources) {
    sources.push({
      id: `rail-source:${source.hex}`,
      hex: source.hex,
      side,
      kind: "rail-source",
      movementType: "truck",
      hqUnitId: null,
      valid: source.valid,
      reason: source.reason,
      railPath: source.path,
      railSourceHex: source.hex,
    });
  }
  for (const station of rail.stations) {
    sources.push({
      id: `rail-station:${station.hex}`,
      hex: station.hex,
      side,
      kind: "rail-station",
      movementType: "truck",
      hqUnitId: null,
      valid: station.valid,
      reason: station.reason,
      railPath: station.path,
      railSourceHex: station.sourceHex,
    });
  }
  return sources;
}

function traceSources(
  state: GameState,
  map: MapDefinition,
  side: Side,
  sources: HexId[],
  movementType: MovementType,
  budget: number,
  enemyCombatHexes: ReadonlySet<HexId>,
  zocAt: (hex: HexId) => boolean,
): TraceResult {
  const entries = new Map<HexId, TraceEntry>();
  const queue: Array<{ hex: HexId; cost: number }> = [];
  const bridges = bridgeHexesForSide(state, side);

  for (const raw of sources) {
    const hex = canonicalHexId(raw);
    entries.set(hex, { cost: 0, source: hex, prev: null });
    queue.push({ hex, cost: 0 });
  }

  while (queue.length) {
    queue.sort((left, right) => left.cost - right.cost);
    const current = queue.shift()!;
    const currentEntry = entries.get(current.hex);
    if (!currentEntry || Math.abs(currentEntry.cost - current.cost) > EPSILON) continue;
    if (movementType === "truck" && zocAt(current.hex)) continue;

    for (const next of adjacentHexes(map, current.hex)) {
      if (enemyCombatHexes.has(next)) continue;
      if (movementType === "truck" && zocAt(next)) continue;
      const step = entryCost({
        map,
        from: current.hex,
        to: next,
        movementType,
        // OCS 12.3d: supply paths always use normal dry-weather terrain costs.
        weather: "dry",
        bridges,
      });
      if (!Number.isFinite(step)) continue;
      const cost = currentEntry.cost + step;
      if (cost > budget + EPSILON) continue;
      const existing = entries.get(next);
      if (!existing || cost < existing.cost - EPSILON) {
        entries.set(next, {
          cost,
          source: currentEntry.source,
          prev: current.hex,
        });
        queue.push({ hex: next, cost });
      }
    }
  }

  return { movementType, entries };
}

/**
 * OCS 12.7 supply extenders. An extender is a transport-point link: it must
 * itself connect to a supply source (or to another connected extender), and it
 * then becomes a source with its own short MP reach. Enemy combat units and
 * uncancelled ZOC still invalidate a link (12.6b/12.7h).
 */
function extenderSourceInfos(
  state: GameState,
  map: MapDefinition,
  side: Side,
  baseSources: SupplySourceInfo[],
  enemyCombatHexes: ReadonlySet<HexId>,
  zocAt: (hex: HexId) => boolean,
): SupplySourceInfo[] {
  const candidates = state.units.filter(unit =>
    unit.side === side
    && unit.supplyExtender
    && Boolean(unit.hex),
  );
  if (!candidates.length) return [];

  const results: SupplySourceInfo[] = [];
  const connectedHexes = new Set(
    baseSources.filter(source => source.valid).map(source => source.hex),
  );
  let frontier = [...connectedHexes];

  for (let round = 0; round < candidates.length; round += 1) {
    let added = false;
    for (const unit of candidates) {
      if (results.some(source => source.extenderUnitId === unit.id)) continue;
      const hex = canonicalHexId(unit.hex!);
      const movementType = unit.movementType ?? "truck";
      const invalidReason: SupplySourceReason | null = enemyCombatHexes.has(hex)
        ? "enemy-occupied"
        : zocAt(hex)
          ? "enemy-zoc"
          : null;
      if (invalidReason) {
        results.push({
          id: `extender:${unit.id}`,
          hex,
          side,
          kind: "extender",
          movementType,
          hqUnitId: null,
          valid: false,
          reason: invalidReason,
          extenderUnitId: unit.id,
          extendRange: unit.extenderRange ?? 5,
        });
        continue;
      }
      let connected = connectedHexes.has(hex);
      if (!connected && frontier.length) {
        const trace = traceSources(
          state,
          map,
          side,
          frontier,
          movementType,
          state.supplyRange,
          enemyCombatHexes,
          zocAt,
        );
        connected = trace.entries.has(hex);
      }
      if (!connected) continue;
      results.push({
        id: `extender:${unit.id}`,
        hex,
        side,
        kind: "extender",
        movementType,
        hqUnitId: null,
        valid: true,
        extenderUnitId: unit.id,
        extendRange: unit.extenderRange ?? 5,
      });
      connectedHexes.add(hex);
      frontier = [...frontier, hex];
      added = true;
    }
    if (!added) break;
  }

  return results;
}

function pathFor(entryHex: HexId, trace: TraceResult): HexId[] {
  const path: HexId[] = [];
  let cursor: HexId | null = entryHex;
  while (cursor) {
    path.push(cursor);
    const entry: TraceEntry | undefined = trace.entries.get(cursor);
    cursor = entry?.prev ?? null;
  }
  return path.reverse();
}

function bestHit(
  map: MapDefinition,
  trace: TraceResult,
  targetHexes: ReadonlySet<HexId>,
  mayExit?: (hex: HexId) => boolean,
): { target: HexId; hex: HexId; entry: TraceEntry; viaAdjacent: boolean } | null {
  let best: { target: HexId; hex: HexId; entry: TraceEntry; viaAdjacent: boolean } | null = null;
  for (const target of targetHexes) {
    for (const candidate of [target, ...adjacentHexes(map, target)]) {
      const entry = trace.entries.get(candidate);
      if (!entry) continue;
      const viaAdjacent = candidate !== target;
      // OCS 12.3c lets the last "hop" be a hand-carry from an adjacent hex,
      // but the supply path itself must still obey 12.3d. In particular a
      // truck dump inside an enemy ZOC cannot push supply to a neighbor.
      if (viaAdjacent && mayExit && !mayExit(candidate)) continue;
      if (!best
        || entry.cost < best.entry.cost - EPSILON
        || (Math.abs(entry.cost - best.entry.cost) <= EPSILON && !viaAdjacent && best.viaAdjacent)) {
        best = { target, hex: candidate, entry, viaAdjacent };
      }
    }
  }
  return best;
}

function dumpById(state: GameState, dumpId: string): SupplyDump | undefined {
  return state.supplyDumps.find(dump => dump.id === dumpId);
}

function activeHqs(state: GameState, side: Side): UnitInstance[] {
  return state.units.filter(unit =>
    unit.side === side
    && unit.type === "headquarters"
    && Boolean(unit.hex),
  );
}

/**
 * Direct draw / HQ throw distance from a dump (OCS 12.3a-b). The dump may be
 * co-located with the target or within the direct-draw radius; a supplied HQ
 * can then throw to its own range (12.3b).
 *
 * OCS 12.3a/d: direct draw uses truck MP, except an HQ whose throw uses leg or
 * track MP uses that movement type for its own draw. OCS 12.3d/4.5a: truck
 * paths may not enter or leave an uncancelled enemy ZOC, while leg/track do not
 * care about ZOC.
 */
function hqRelayMovementType(hq: UnitInstance): MovementType {
  const raw = hq.movementType ?? hq.moveModeMovementType ?? "leg";
  return raw === "leg" || raw === "track" ? raw : "truck";
}

export function dumpReach(
  state: GameState,
  map: MapDefinition,
  dump: SupplyDump,
  targetHexes: Iterable<HexId>,
  drawMovementType: MovementType = "truck",
): DumpReach | null {
  const targets = new Set([...targetHexes].map(hex => canonicalHexId(hex)));
  if (!targets.size || dump.t <= 0) return null;
  const { enemyCombatHexes, zocAt } = supplyEnemyContext(state, map, dump.side);
  const dumpHex = canonicalHexId(dump.hex);
  if (enemyCombatHexes.has(dumpHex)) return null;

  const traceCache = new Map<MovementType, TraceResult>();
  const feedTrace = (movementType: MovementType): TraceResult => {
    let trace = traceCache.get(movementType);
    if (!trace) {
      trace = traceSources(
        state,
        map,
        dump.side,
        [dumpHex],
        movementType,
        state.directDrawRange,
        enemyCombatHexes,
        zocAt,
      );
      traceCache.set(movementType, trace);
    }
    return trace;
  };

  // A dump in an enemy ZOC can still supply a unit in its own hex: a zero-length
  // path neither enters nor leaves the ZOC.
  const direct = feedTrace(drawMovementType);
  const directHit = bestHit(
    map,
    direct,
    targets,
    hex => direct.movementType !== "truck" || !zocAt(hex),
  );
  let best: DumpReach | null = null;
  if (directHit) {
    const path = pathFor(directHit.hex, direct);
    if (directHit.viaAdjacent) path.push(directHit.target);
    best = { cost: directHit.entry.cost, path, via: "direct" };
  }

  for (const hq of activeHqs(state, dump.side)) {
    const hqHex = canonicalHexId(hq.hex!);
    const relayTrace = feedTrace(hqRelayMovementType(hq));
    const hqEntry = relayTrace.entries.get(hqHex);
    if (!hqEntry) continue;
    if (hq.mode === "reserve") continue;
    const throwRange = hq.throwRange ?? state.supplyRange;
    const movementType = hqRelayMovementType(hq);
    const throwTrace = traceSources(
      state,
      map,
      dump.side,
      [hqHex],
      movementType,
      throwRange,
      enemyCombatHexes,
      zocAt,
    );
    const hit = bestHit(
      map,
      throwTrace,
      targets,
      hex => throwTrace.movementType !== "truck" || !zocAt(hex),
    );
    if (!hit) continue;
    const total = hqEntry.cost + hit.entry.cost;
    if (!best || total < best.cost - EPSILON) {
      const path = [
        ...pathFor(hqHex, relayTrace),
        ...pathFor(hit.hex, throwTrace).slice(1),
      ];
      if (hit.viaAdjacent) path.push(hit.target);
      best = {
        cost: total,
        path,
        via: "hq",
        hqUnitId: hq.id,
      };
    }
  }

  return best;
}

function dumpInfo(dump: SupplyDump): SupplyDumpInfo {
  return {
    id: dump.id,
    side: dump.side,
    hex: dump.hex,
    t: dump.t,
    sp: dump.t / 4,
    kind: dump.kind,
    name: dump.name,
  };
}

function supplyDumpsForSide(state: GameState, side: Side): SupplyDumpInfo[] {
  return state.supplyDumps
    .filter(dump => dump.side === side)
    .map(dumpInfo)
    .sort((left, right) => left.hex.localeCompare(right.hex, undefined, { numeric: true })
      || left.id.localeCompare(right.id));
}

function spOptionsFor(
  state: GameState,
  map: MapDefinition,
  side: Side,
  groups: Array<{ hex: HexId; unitIds: string[]; re: number }>,
): SupplySpOption[] {
  const options: SupplySpOption[] = [];
  for (const group of groups) {
    if (group.re <= 0) continue;
    const costT = Math.ceil(group.re / 2 - EPSILON);
    if (costT <= 0) continue;
    const dumps: SupplyDumpOption[] = [];
    for (const dump of state.supplyDumps) {
      if (dump.side !== side || dump.t <= 0) continue;
      const reach = dumpReach(state, map, dump, [group.hex]);
      if (!reach) continue;
      dumps.push({
        dumpId: dump.id,
        hex: dump.hex,
        t: dump.t,
        sp: dump.t / 4,
        reachCost: reach.cost,
        via: reach.via,
        hqUnitId: reach.hqUnitId,
      });
    }
    dumps.sort((left, right) => right.t - left.t
      || left.reachCost - right.reachCost
      || left.dumpId.localeCompare(right.dumpId));
    const availableT = dumps.reduce((sum, dump) => sum + dump.t, 0);
    options.push({
      hex: group.hex,
      unitIds: [...group.unitIds],
      re: group.re,
      costT,
      dumps,
      availableT,
      canPay: availableT >= costT,
    });
  }
  return options;
}

export function calculateSupplyForSide(
  state: GameState,
  map: MapDefinition,
  side: Side,
): SupplyCalculation {
  const { enemyCombatHexes, zocAt } = supplyEnemyContext(state, map, side);
  const rail = railNetworkForSide(state, map, side);
  const baseSources: SupplySourceInfo[] = [
    ...hqSourceInfos(state, side, enemyCombatHexes, zocAt),
    ...railSourceInfos(side, rail),
  ];
  const extenderSources = extenderSourceInfos(
    state,
    map,
    side,
    baseSources,
    enemyCombatHexes,
    zocAt,
  );
  const sources: SupplySourceInfo[] = [...baseSources, ...extenderSources];
  const validSources = sources.filter(source => source.valid);

  const groups = new Map<string, SourceGroup>();
  const kindByHex = new Map<HexId, SupplySourceKind>();
  const addGroup = (source: SupplySourceInfo): void => {
    const budget = supplySourceBudget(state, source);
    const key = `${source.movementType}:${budget}`;
    const group = groups.get(key) ?? {
      movementType: source.movementType,
      budget,
      hexes: new Set<HexId>(),
    };
    group.hexes.add(source.hex);
    groups.set(key, group);
    if (!kindByHex.has(source.hex)) kindByHex.set(source.hex, source.kind);
  };
  for (const source of validSources) addGroup(source);

  const traces = [...groups.values()].map(group =>
    traceSources(
      state,
      map,
      side,
      [...group.hexes],
      group.movementType,
      group.budget,
      enemyCombatHexes,
      zocAt,
    ),
  );

  const supplied: string[] = [];
  const unsupplied: string[] = [];
  const details: SupplyUnitDetail[] = [];
  const unsuppliedGroups = new Map<HexId, string[]>();

  for (const unit of state.units) {
    if (unit.side !== side) continue;

    if (isNonCombatSupplyUnit(unit)) {
      supplied.push(unit.id);
      details.push({
        unitId: unit.id,
        side,
        supplied: true,
        sourceId: null,
        movementType: null,
        cost: 0,
        path: unit.hex ? [unit.hex] : [],
        viaAdjacent: false,
        reason: "non-combat",
      });
      continue;
    }

    if (!unit.hex) {
      unsupplied.push(unit.id);
      details.push({
        unitId: unit.id,
        side,
        supplied: false,
        sourceId: null,
        movementType: null,
        cost: null,
        path: [],
        viaAdjacent: false,
        reason: "off-map",
      });
      continue;
    }

    const origin = canonicalHexId(unit.hex);
    const candidates = [origin, ...adjacentHexes(map, origin)];
    let best: SupplyUnitDetail | null = null;
    for (const trace of traces) {
      for (const candidate of candidates) {
        const entry = trace.entries.get(candidate);
        if (!entry) continue;
        const viaAdjacent = candidate !== origin;
        const next: SupplyUnitDetail = {
          unitId: unit.id,
          side,
          supplied: true,
          sourceId: entry.source,
          sourceKind: kindByHex.get(entry.source),
          movementType: trace.movementType,
          cost: entry.cost,
          path: viaAdjacent ? [...pathFor(candidate, trace), origin] : pathFor(candidate, trace),
          viaAdjacent,
        };
        if (!best
          || next.cost! < best.cost! - EPSILON
          || (Math.abs(next.cost! - best.cost!) <= EPSILON
            && String(next.sourceId).localeCompare(String(best.sourceId), undefined, { numeric: true }) < 0)) {
          best = next;
        }
      }
    }

    if (best) {
      supplied.push(unit.id);
      details.push(best);
    } else {
      unsupplied.push(unit.id);
      const group = unsuppliedGroups.get(origin) ?? [];
      group.push(unit.id);
      unsuppliedGroups.set(origin, group);
      details.push({
        unitId: unit.id,
        side,
        supplied: false,
        sourceId: null,
        movementType: null,
        cost: null,
        path: [],
        viaAdjacent: false,
        reason: validSources.length ? "out-of-range" : "no-source",
      });
    }
  }

  const spGroups = side === state.currentSide
    ? [...unsuppliedGroups.entries()].map(([hex, unitIds]) => ({
        hex,
        unitIds,
        re: unitIds.reduce((sum, unitId) => {
          const unit = state.units.find(candidate => candidate.id === unitId);
          return sum + (unit?.stackPoints ?? 0);
        }, 0),
      }))
    : [];

  return {
    side,
    supplied,
    unsupplied,
    details,
    sources,
    rail,
    extenders: extenderSources
      .filter(source => source.valid)
      .map(source => ({
        unitId: source.extenderUnitId!,
        hex: source.hex,
        side,
        movementType: source.movementType,
        range: source.extendRange ?? 5,
      })),
    dumps: supplyDumpsForSide(state, side),
    spOptions: spOptionsFor(state, map, side, spGroups),
  };
}

/**
 * OCS 21.12d: units that can obtain supply by direct draw (12.3a) from a
 * non-HQ supply source within the scenario's direct-draw range. HQ throw
 * (12.3b) and on-map SP dumps do not qualify.
 */
export function directDrawUnits(
  state: GameState,
  map: MapDefinition,
  side: Side,
): Set<string> {
  const { enemyCombatHexes, zocAt } = supplyEnemyContext(state, map, side);
  const rail = railNetworkForSide(state, map, side);
  const sources = [
    ...hqSourceInfos(state, side, enemyCombatHexes, zocAt),
    ...railSourceInfos(side, rail),
  ].filter(source => source.valid && !source.hqUnitId);
  if (!sources.length) return new Set();
  const trace = traceSources(
    state,
    map,
    side,
    [...new Set(sources.map(source => source.hex))],
    "truck",
    state.directDrawRange ?? 5,
    enemyCombatHexes,
    zocAt,
  );
  const result = new Set<string>();
  for (const unit of state.units) {
    if (unit.side !== side || !unit.hex || isNonCombatSupplyUnit(unit)) continue;
    const origin = canonicalHexId(unit.hex);
    if ([origin, ...adjacentHexes(map, origin)].some(hex => trace.entries.has(hex))) {
      result.add(unit.id);
    }
  }
  return result;
}

export function applySupply(
  state: GameState,
  map: MapDefinition,
  side: Side,
): GameEvent[] {
  const calculation = calculateSupplyForSide(state, map, side);
  state.supplyExtenders = [
    ...(state.supplyExtenders ?? []).filter(link => link.side !== side),
    ...calculation.extenders,
  ];
  const suppliedSet = new Set(calculation.supplied);

  for (const unit of state.units) {
    if (unit.side !== side) continue;
    const detail = calculation.details.find(candidate => candidate.unitId === unit.id);
    unit.supplied = suppliedSet.has(unit.id);
    unit.supplySourceId = detail?.sourceId ?? (detail?.reason === "non-combat" ? "non-combat" : null);
    unit.supplyMethod = suppliedSet.has(unit.id) && detail?.reason !== "non-combat" ? "line" : null;
  }

  const events: GameEvent[] = [{
    type: "SUPPLY_CALCULATED",
    side,
    supplied: [...calculation.supplied],
    unsupplied: [...calculation.unsupplied],
  }];

  // OCS 12.10e: low/exhausted internal stocks must be restored in the supply
  // phase whenever concrete supply can be drawn. Low costs 2T per RE and
  // exhausted costs twice that.
  for (const unit of state.units) {
    if (unit.side !== side || !unit.internalStock || !unit.hex) continue;
    if (!unit.supplied) continue;
    const re = Math.max(1, Math.ceil(effectiveStackPoints(unit)));
    const costT = (unit.internalStock === "exhausted" ? 4 : 2) * re;
    const quote = combatSupplyQuote(state, map, side, costT, [unit.hex]);
    if (!quote.enabled || !quote.available || !quote.options.length) continue;
    for (const line of planSupplyPayment(state, quote)) {
      line.dump.t -= line.t;
      if (line.dump.t <= 0) {
        state.supplyDumps = state.supplyDumps.filter(dump => dump.id !== line.dump.id);
        events.push({
          type: "SUPPLY_DUMP_EMPTY",
          side,
          dumpId: line.dump.id,
          hex: line.dump.hex,
        });
      }
    }
    unit.internalStock = null;
    events.push({
      type: "INTERNAL_STOCK_RECOVERED",
      side,
      unitId: unit.id,
      hex: unit.hex,
      costT,
    });
  }
  return events;
}

/**
 * OCS 12.6c: an unsupplied stack may eat SP. One T feeds up to 2 RE, rounding
 * fractions up (3 RE = 2T, 6.5 RE = 4T).
 */
export function eatSupply(
  state: GameState,
  map: MapDefinition,
  unitIds: string[],
  dumpId: string,
): GameEvent[] {
  if (state.phase !== "supply") {
    throw new EngineError("WRONG_PHASE", "SP can replace a supply line only in the supply phase (OCS 12.6c)");
  }
  const ids = [...new Set(unitIds)];
  if (!ids.length) throw new EngineError("NO_UNITS", "at least one unit is required to eat SP");
  const units = ids.map(unitId => {
    const unit = state.units.find(candidate => candidate.id === unitId);
    if (!unit) throw new EngineError("UNIT_NOT_FOUND", `unknown unit: ${unitId}`);
    return unit;
  });
  const side = units[0].side;
  if (units.some(unit => unit.side !== side)) {
    throw new EngineError("MIXED_SIDES", "all units eating SP must belong to the same side");
  }
  if (side !== state.currentSide) {
    throw new EngineError("WRONG_SIDE", "only the active side may eat SP");
  }
  const hex = units[0].hex;
  if (!hex) throw new EngineError("UNIT_OFF_MAP", "off-map units cannot eat SP");
  if (units.some(unit => unit.hex !== hex)) {
    throw new EngineError("STACK_NOT_COLOCATED", "all units eating SP must be in the same hex");
  }
  if (units.some(unit => isFormation(unit))) {
    throw new EngineError("NON_COMBAT_UNIT", "non-combat units do not need supply (OCS 12.9a)");
  }
  if (units.some(unit => unit.mode === "strategic")) {
    throw new EngineError("STRATEGIC_CANNOT_EAT_SP", "strategic-mode units cannot eat SP (OCS 5.8)");
  }
  const supplied = units.find(unit => unit.supplied);
  if (supplied) {
    throw new EngineError(
      "ALREADY_SUPPLIED",
      `${supplied.id} already has a supply line; SP can only replace a missing line (OCS 12.6c)`,
    );
  }
  const dump = dumpById(state, dumpId);
  if (!dump) throw new EngineError("DUMP_NOT_FOUND", `unknown supply dump: ${dumpId}`);
  if (dump.side !== side) throw new EngineError("WRONG_DUMP_SIDE", "supply dump belongs to the other side");
  if (dump.t <= 0) throw new EngineError("DUMP_EMPTY", `${dumpId} has no supply left`);
  const reach = dumpReach(state, map, dump, [hex]);
  if (!reach) {
    throw new EngineError(
      "DUMP_OUT_OF_RANGE",
      `${dumpId} is outside direct-draw/HQ-throw range of ${hex}`,
    );
  }

  const re = units.reduce((sum, unit) => sum + unit.stackPoints, 0);
  const costT = Math.ceil(re / 2 - EPSILON);
  if (costT <= 0) throw new EngineError("INVALID_SUPPLY_COST", `invalid RE total for ${hex}`);
  // OCS 12.3a allows drawing required supply from one or more dumps in range.
  const reachableDumps = [dump];
  for (const candidate of state.supplyDumps) {
    if (candidate.id === dump.id || candidate.side !== side || candidate.t <= 0) continue;
    if (dumpReach(state, map, candidate, [hex])) reachableDumps.push(candidate);
  }
  const availableT = reachableDumps.reduce((sum, candidate) => sum + candidate.t, 0);
  if (availableT < costT) {
    throw new EngineError(
      "INSUFFICIENT_SUPPLY",
      `${hex} can draw ${availableT}T but ${costT}T are required for ${re} RE`,
    );
  }

  let remaining = costT;
  const events: GameEvent[] = [];
  const emptied: SupplyDump[] = [];
  const usedDumpIds: string[] = [];
  for (const candidate of reachableDumps) {
    if (remaining <= 0) break;
    const take = Math.min(candidate.t, remaining);
    if (take <= 0) continue;
    candidate.t -= take;
    remaining -= take;
    usedDumpIds.push(candidate.id);
    events.push({
      type: "SUPPLY_EATEN",
      side,
      hex,
      unitIds: ids,
      dumpId: candidate.id,
      re,
      costT: take,
      remainingT: candidate.t,
    });
    if (candidate.t <= 0) emptied.push(candidate);
  }
  for (const unit of units) {
    unit.supplied = true;
    unit.supplySourceId = usedDumpIds.join("+") || dump.id;
    unit.supplyMethod = "sp";
  }

  if (emptied.length) {
    const emptyIds = new Set(emptied.map(candidate => candidate.id));
    state.supplyDumps = state.supplyDumps.filter(candidate => !emptyIds.has(candidate.id));
    for (const candidate of emptied) {
      events.push({ type: "SUPPLY_DUMP_EMPTY", side, dumpId: candidate.id, hex: candidate.hex });
    }
  }
  return events;
}

export interface SupplyOptionsResult {
  hex: HexId;
  unitIds: string[];
  re: number;
  costT: number;
  dumps: SupplyDumpOption[];
  availableT: number;
  canPay: boolean;
}

/** Options for the current side's selected stack, used by the sidebar. */
export function supplyOptionsForUnits(
  state: GameState,
  map: MapDefinition,
  unitIds: string[],
): SupplyOptionsResult | null {
  const units = unitIds
    .map(unitId => state.units.find(unit => unit.id === unitId))
    .filter((unit): unit is UnitInstance => Boolean(unit));
  if (!units.length) return null;
  const hex = units[0].hex;
  if (!hex || units.some(unit => unit.hex !== hex)) return null;
  const re = units
    .filter(unit => !unit.supplied && !isFormation(unit))
    .reduce((sum, unit) => sum + unit.stackPoints, 0);
  const option = spOptionsFor(
    state,
    map,
    units[0].side,
    [{ hex: canonicalHexId(hex), unitIds: units.map(unit => unit.id), re }],
  )[0];
  return option ?? {
    hex,
    unitIds: units.map(unit => unit.id),
    re,
    costT: 0,
    dumps: [],
    availableT: 0,
    canPay: false,
  };
}

export interface CombatSupplyQuote {
  enabled: boolean;
  side: Side;
  costT: number;
  available: boolean;
  availableT: number;
  requestedDumpId?: string;
  options: SupplyDumpOption[];
}

/** Combat-supply availability for OCS 12.4 (attacker strength / defender battle). */
export function combatSupplyQuote(
  state: GameState,
  map: MapDefinition,
  side: Side,
  costT: number,
  hexes: HexId[],
  preferredDumpId?: string,
  drawMovementType: MovementType = "truck",
): CombatSupplyQuote {
  if (!state.supplyDumps.some(dump => dump.side === side)) {
    return { enabled: false, side, costT: 0, available: false, availableT: 0, options: [] };
  }
  if (costT <= 0) {
    return { enabled: true, side, costT: 0, available: true, availableT: 0, options: [] };
  }
  const targets = hexes.map(hex => canonicalHexId(hex));
  const options: SupplyDumpOption[] = [];
  for (const dump of state.supplyDumps) {
    if (dump.side !== side || dump.t <= 0) continue;
    const reach = dumpReach(state, map, dump, targets, drawMovementType);
    if (!reach) continue;
    options.push({
      dumpId: dump.id,
      hex: dump.hex,
      t: dump.t,
      sp: dump.t / 4,
      reachCost: reach.cost,
      via: reach.via,
      hqUnitId: reach.hqUnitId,
    });
  }
  const availableT = options.reduce((sum, option) => sum + option.t, 0);
  if (preferredDumpId) {
    const preferred = options.find(option => option.dumpId === preferredDumpId);
    const ordered = preferred
      ? [preferred, ...options.filter(option => option.dumpId !== preferredDumpId)]
      : options;
    return {
      enabled: true,
      side,
      costT,
      available: availableT >= costT,
      availableT,
      requestedDumpId: preferredDumpId,
      options: ordered,
    };
  }
  options.sort((left, right) => right.t - left.t
    || left.reachCost - right.reachCost
    || left.dumpId.localeCompare(right.dumpId));
  return {
    enabled: true,
    side,
    costT,
    available: availableT >= costT,
    availableT,
    options,
  };
}

export interface CombatSupplyPayment {
  enabled: boolean;
  paid: boolean;
  dumpId: string | null;
  dumpIds: string[];
  costT: number;
}

interface SupplyPaymentLine {
  dump: SupplyDump;
  t: number;
}

function planSupplyPayment(
  state: GameState,
  quote: CombatSupplyQuote,
  allocations?: SupplyAllocation[],
): SupplyPaymentLine[] {
  if (!allocations) {
    const lines: SupplyPaymentLine[] = [];
    let remaining = quote.costT;
    for (const option of quote.options) {
      if (remaining <= 0) break;
      const dump = dumpById(state, option.dumpId);
      if (!dump || dump.t <= 0) continue;
      const take = Math.min(dump.t, remaining);
      remaining -= take;
      lines.push({ dump, t: take });
    }
    if (remaining > 0) {
      throw new EngineError("NO_COMBAT_SUPPLY", `combat supply short by ${remaining}T (OCS 12.4)`);
    }
    return lines;
  }

  const merged = new Map<string, number>();
  for (const allocation of allocations) {
    if (!allocation || typeof allocation.dumpId !== "string") {
      throw new EngineError("INVALID_ALLOCATION", "supply allocation needs a dumpId");
    }
    if (!Number.isFinite(allocation.t) || allocation.t <= 0 || !Number.isInteger(allocation.t)) {
      throw new EngineError("INVALID_ALLOCATION", `invalid T amount for ${allocation.dumpId}`);
    }
    merged.set(allocation.dumpId, (merged.get(allocation.dumpId) ?? 0) + allocation.t);
  }
  const total = [...merged.values()].reduce((sum, value) => sum + value, 0);
  if (Math.abs(total - quote.costT) > EPSILON) {
    throw new EngineError(
      "INVALID_ALLOCATION",
      `allocations total ${total}T but ${quote.costT}T are required`,
    );
  }

  const options = new Map(quote.options.map(option => [option.dumpId, option]));
  const lines: SupplyPaymentLine[] = [];
  for (const [dumpId, t] of merged) {
    if (t <= 0) continue;
    if (!options.has(dumpId)) {
      throw new EngineError("DUMP_OUT_OF_RANGE", `${dumpId} is not a reachable supply dump`);
    }
    const dump = dumpById(state, dumpId);
    if (!dump) throw new EngineError("DUMP_NOT_FOUND", `unknown supply dump: ${dumpId}`);
    if (t > dump.t) {
      throw new EngineError(
        "INSUFFICIENT_SUPPLY",
        `${dumpId} has ${dump.t}T but ${t}T were allocated`,
      );
    }
    lines.push({ dump, t });
  }
  return lines;
}

export function payCombatSupply(
  state: GameState,
  map: MapDefinition,
  side: Side,
  costT: number,
  hexes: HexId[],
  unitIds: string[],
  role: "attacker" | "defender",
  combatId: string,
  events: GameEvent[],
  preferredDumpId?: string,
  allocations?: SupplyAllocation[],
): CombatSupplyPayment {
  const quote = combatSupplyQuote(state, map, side, costT, hexes, preferredDumpId);
  if (!quote.enabled) return { enabled: false, paid: false, dumpId: null, dumpIds: [], costT: 0 };
  if (costT <= 0) return { enabled: true, paid: true, dumpId: null, dumpIds: [], costT: 0 };
  if (!quote.available) {
    throw new EngineError(
      "NO_COMBAT_SUPPLY",
      `${side} has ${quote.availableT}T of reachable SP but needs ${costT}T for combat supply (OCS 12.4)`,
    );
  }

  const used: string[] = [];
  for (const line of planSupplyPayment(state, quote, allocations)) {
    const dump = line.dump;
    dump.t -= line.t;
    used.push(dump.id);
    events.push({
      type: "COMBAT_SUPPLY_PAID",
      combatId,
      side,
      role,
      dumpId: dump.id,
      hex: dump.hex,
      costT: line.t,
      remainingT: dump.t,
      unitIds: [...unitIds],
    });
    if (dump.t <= 0) {
      state.supplyDumps = state.supplyDumps.filter(candidate => candidate.id !== dump.id);
      events.push({ type: "SUPPLY_DUMP_EMPTY", side, dumpId: dump.id, hex: dump.hex });
    }
  }
  return { enabled: true, paid: true, dumpId: used[0] ?? null, dumpIds: used, costT };
}

export interface FuelStatus {
  unitId: string;
  needsFuel: boolean;
  fueled: boolean;
  method: "single" | "hq" | "formation" | null;
  sourceId: string | null;
  hqUnitId?: string | null;
}

export interface SideFuelStatus {
  side: Side;
  units: FuelStatus[];
  hqs: Array<{ unitId: string; fueled: boolean; throwRange: number }>;
}

function movementTypeForFuel(unit: UnitInstance): MovementType | undefined {
  if (unit.mode === "movement" && unit.moveModeMovementType) return unit.moveModeMovementType;
  return unit.movementType;
}

function hqThrowCoverage(
  state: GameState,
  map: MapDefinition,
  hq: UnitInstance,
): Set<HexId> {
  if (!hq.hex) return new Set<HexId>();
  const { enemyCombatHexes, zocAt } = supplyEnemyContext(state, map, hq.side);
  const movementType = hq.movementType ?? hq.moveModeMovementType ?? "leg";
  const trace = traceSources(
    state,
    map,
    hq.side,
    [hq.hex],
    movementType,
    hq.throwRange ?? state.supplyRange,
    enemyCombatHexes,
    zocAt,
  );
  const covered = new Set(trace.entries.keys());
  // OCS 12.3c: a unit may receive supply in a hex adjacent to the traced path.
  for (const hex of [...covered]) {
    for (const neighbor of adjacentHexes(map, hex)) {
      if (map.hexes[neighbor] && !enemyCombatHexes.has(neighbor)) covered.add(neighbor);
    }
  }
  return covered;
}

function fuelStatusForUnitWithCache(
  state: GameState,
  map: MapDefinition,
  unit: UnitInstance,
  hqCoverage: Map<string, Set<HexId>>,
): FuelStatus {
  const movementType = movementTypeForFuel(unit);
  const needsFuel = unit.type !== "formation"
    && unit.movementAllowance > 0
    && (movementType === "track" || movementType === "truck");
  const isHq = unit.type === "headquarters";
  if (unit.type === "formation") {
    const formationFueled = Boolean(unit.fueled && unit.fuelMethod === "formation");
    return {
      unitId: unit.id,
      needsFuel: false,
      fueled: formationFueled,
      method: formationFueled ? "formation" : null,
      sourceId: unit.fuelSourceId,
    };
  }
  if (unit.fueled && unit.fuelMethod === "formation") {
    return {
      unitId: unit.id,
      needsFuel,
      fueled: true,
      method: "formation",
      sourceId: unit.fuelSourceId,
    };
  }
  if (unit.fueled && (isHq || unit.fuelMethod === "hq")) {
    return {
      unitId: unit.id,
      needsFuel,
      fueled: true,
      method: "hq",
      sourceId: unit.fuelSourceId,
      hqUnitId: isHq ? unit.id : unit.fuelSourceId,
    };
  }
  if (!needsFuel) {
    return { unitId: unit.id, needsFuel: false, fueled: false, method: null, sourceId: null };
  }
  if (unit.fueled) {
    return {
      unitId: unit.id,
      needsFuel: true,
      fueled: true,
      method: unit.fuelMethod === "hq" ? "hq" : "single",
      sourceId: unit.fuelSourceId,
      hqUnitId: unit.fuelMethod === "hq" ? unit.fuelSourceId : null,
    };
  }
  // OCS 12.5e: a fueled HQ covers itself and independent units in throw range.
  if (unit.hex && (isHq || !unit.formation)) {
    for (const hq of state.units) {
      if (hq.side !== unit.side || hq.type !== "headquarters" || !hq.hex) continue;
      if (!hq.fueled || hq.fuelMethod !== "hq") continue;
      let coverage = hqCoverage.get(hq.id);
      if (!coverage) {
        coverage = hqThrowCoverage(state, map, hq);
        hqCoverage.set(hq.id, coverage);
      }
      if (coverage.has(canonicalHexId(unit.hex))) {
        return {
          unitId: unit.id,
          needsFuel: true,
          fueled: true,
          method: "hq",
          sourceId: hq.id,
          hqUnitId: hq.id,
        };
      }
    }
  }
  return { unitId: unit.id, needsFuel: true, fueled: false, method: null, sourceId: null };
}

export function fuelStatusForUnit(
  state: GameState,
  map: MapDefinition,
  unit: UnitInstance,
): FuelStatus {
  return fuelStatusForUnitWithCache(state, map, unit, new Map());
}

export function fuelStatusForSide(
  state: GameState,
  map: MapDefinition,
  side: Side,
): SideFuelStatus {
  const hqCoverage = new Map<string, Set<HexId>>();
  const units = state.units
    .filter(unit => unit.side === side)
    .map(unit => fuelStatusForUnitWithCache(state, map, unit, hqCoverage));
  const hqs = state.units
    .filter(unit => unit.side === side && unit.type === "headquarters")
    .map(unit => ({
      unitId: unit.id,
      fueled: Boolean(unit.fueled && unit.fuelMethod === "hq"),
      throwRange: unit.throwRange ?? state.supplyRange,
    }));
  return { side, units, hqs };
}

export interface FuelQuoteResult {
  hex: HexId;
  unitIds: string[];
  fuelUnitIds: string[];
  costT: number;
  options: SupplyDumpOption[];
  availableT: number;
  canPay: boolean;
}

export function fuelQuoteForUnits(
  state: GameState,
  map: MapDefinition,
  unitIds: string[],
): FuelQuoteResult | null {
  const units = unitIds
    .map(unitId => state.units.find(unit => unit.id === unitId))
    .filter((unit): unit is UnitInstance => Boolean(unit));
  if (!units.length) return null;
  const hex = units[0].hex;
  if (!hex || units.some(unit => unit.hex !== hex)) return null;
  const hqCoverage = new Map<string, Set<HexId>>();
  const fuelUnitIds = units
    .filter(unit => {
      const status = fuelStatusForUnitWithCache(state, map, unit, hqCoverage);
      return status.needsFuel && !status.fueled;
    })
    .map(unit => unit.id);
  const costT = fuelUnitIds.length;
  if (costT === 0) {
    return { hex, unitIds: units.map(unit => unit.id), fuelUnitIds, costT: 0, options: [], availableT: 0, canPay: true };
  }
  const drawMovementType = units.every(unit => unit.type === "headquarters")
    ? hqRelayMovementType(units[0])
    : "truck";
  const quote = combatSupplyQuote(state, map, units[0].side, costT, [hex], undefined, drawMovementType);
  return {
    hex,
    unitIds: units.map(unit => unit.id),
    fuelUnitIds,
    costT,
    options: quote.options,
    availableT: quote.availableT,
    canPay: quote.enabled && quote.available,
  };
}

export interface FormationFuelQuote {
  markerId: string;
  formation: string;
  fuelUnitIds: string[];
  skippedUnitIds: string[];
  costT: number;
  dumpId: string | null;
  via: "direct" | "hq" | null;
  hqUnitId: string | null;
  availableT: number;
  canPay: boolean;
  reason?: "already-fueled" | "no-fuelable-units" | "no-common-source";
}

/**
 * OCS 12.5a / 13.7a: 1 SP fuels a multi-unit formation. Every fueled unit must
 * draw from the same dump directly, or through the same HQ. When only part of
 * the formation can share a source, that part is fueled in formation mode and
 * the rest must use single-unit mode.
 */
export function formationFuelQuote(
  state: GameState,
  map: MapDefinition,
  markerId: string,
): FormationFuelQuote | null {
  const marker = state.units.find(unit => unit.id === markerId);
  if (!marker || marker.type !== "formation" || !marker.formation) return null;
  const side = marker.side;
  const hqCoverage = new Map<string, Set<HexId>>();
  const candidates = state.units
    .filter(unit => {
      if (unit.side !== side || unit.formation !== marker.formation || unit.type === "formation" || !unit.hex) {
        return false;
      }
      const status = fuelStatusForUnitWithCache(state, map, unit, hqCoverage);
      return status.needsFuel && !status.fueled;
    })
    .sort((left, right) => left.id.localeCompare(right.id, undefined, { numeric: true }));

  if (marker.fueled && marker.fuelMethod === "formation") {
    return {
      markerId: marker.id,
      formation: marker.formation,
      fuelUnitIds: [],
      skippedUnitIds: candidates.map(unit => unit.id),
      costT: 0,
      dumpId: null,
      via: null,
      hqUnitId: null,
      availableT: 0,
      canPay: false,
      reason: "already-fueled",
    };
  }
  if (!candidates.length) {
    return {
      markerId: marker.id,
      formation: marker.formation,
      fuelUnitIds: [],
      skippedUnitIds: [],
      costT: 0,
      dumpId: null,
      via: null,
      hqUnitId: null,
      availableT: 0,
      canPay: false,
      reason: "no-fuelable-units",
    };
  }

  interface CommonSource {
    dump: SupplyDump;
    via: "direct" | "hq";
    hqUnitId: string | null;
    unitIds: Set<string>;
    worstReach: number;
  }
  const common = new Map<string, CommonSource>();
  for (const unit of candidates) {
    const quote = combatSupplyQuote(state, map, side, 1, [unit.hex!]);
    for (const option of quote.options) {
      if (option.t < 4) continue;
      const dump = dumpById(state, option.dumpId);
      if (!dump) continue;
      const key = `${dump.id}|${option.via}|${option.hqUnitId ?? ""}`;
      const entry = common.get(key) ?? {
        dump,
        via: option.via,
        hqUnitId: option.hqUnitId ?? null,
        unitIds: new Set<string>(),
        worstReach: 0,
      };
      entry.unitIds.add(unit.id);
      entry.worstReach = Math.max(entry.worstReach, option.reachCost);
      common.set(key, entry);
    }
  }

  const best = [...common.values()]
    .sort((left, right) =>
      right.unitIds.size - left.unitIds.size
      || right.dump.t - left.dump.t
      || left.worstReach - right.worstReach
      || left.dump.id.localeCompare(right.dump.id),
    )[0];
  if (!best) {
    return {
      markerId: marker.id,
      formation: marker.formation,
      fuelUnitIds: [],
      skippedUnitIds: candidates.map(unit => unit.id),
      costT: 4,
      dumpId: null,
      via: null,
      hqUnitId: null,
      availableT: 0,
      canPay: false,
      reason: "no-common-source",
    };
  }

  const fuelUnitIds = candidates
    .filter(unit => best.unitIds.has(unit.id))
    .map(unit => unit.id);
  return {
    markerId: marker.id,
    formation: marker.formation,
    fuelUnitIds,
    skippedUnitIds: candidates
      .filter(unit => !best.unitIds.has(unit.id))
      .map(unit => unit.id),
    costT: 4,
    dumpId: best.dump.id,
    via: best.via,
    hqUnitId: best.hqUnitId,
    availableT: best.dump.t,
    canPay: true,
  };
}

function payFuel(
  state: GameState,
  quote: CombatSupplyQuote,
  side: Side,
  role: "unit" | "hq" | "formation",
  unitIds: string[],
  allocations: SupplyAllocation[] | undefined,
  events: GameEvent[],
): string[] {
  const used: string[] = [];
  for (const line of planSupplyPayment(state, quote, allocations)) {
    const dump = line.dump;
    dump.t -= line.t;
    used.push(dump.id);
    events.push({
      type: "FUEL_SUPPLY_PAID",
      side,
      role,
      unitIds: [...unitIds],
      dumpId: dump.id,
      hex: dump.hex,
      costT: line.t,
      remainingT: dump.t,
    });
    if (dump.t <= 0) {
      state.supplyDumps = state.supplyDumps.filter(candidate => candidate.id !== dump.id);
      events.push({ type: "SUPPLY_DUMP_EMPTY", side, dumpId: dump.id, hex: dump.hex });
    }
  }
  return used;
}

/** OCS 12.5a / 13.7a: 1 SP (4T) fuels a formation and flips its marker. */
export function refuelFormation(
  state: GameState,
  map: MapDefinition,
  markerId: string,
): GameEvent[] {
  const marker = state.units.find(unit => unit.id === markerId);
  if (!marker) throw new EngineError("UNIT_NOT_FOUND", `unknown unit: ${markerId}`);
  if (marker.type !== "formation") {
    throw new EngineError("NOT_FORMATION_MARKER", `${markerId} is not a formation marker`);
  }
  if (state.phase !== "movement" && state.phase !== "reaction" && state.phase !== "exploit") {
    throw new EngineError("WRONG_PHASE", "formations can be fueled only in a movement, reaction, or exploitation phase (OCS 12.5c)");
  }
  if (marker.side !== state.currentSide) {
    throw new EngineError("WRONG_SIDE", "only the active side may fuel a formation");
  }
  const quote = formationFuelQuote(state, map, markerId);
  if (!quote) throw new EngineError("NOT_FORMATION_MARKER", `${markerId} has no formation`);
  if (quote.reason === "already-fueled") {
    throw new EngineError("ALREADY_FUELED", `${marker.formation} was already fueled this turn`);
  }
  if (!quote.fuelUnitIds.length || !quote.dumpId) {
    throw new EngineError(
      "NO_COMMON_FUEL_SOURCE",
      "no single dump can reach the formation's fuel-needing units; fuel them one by one instead",
    );
  }
  const dump = dumpById(state, quote.dumpId);
  if (!dump || dump.t < 4) {
    throw new EngineError("INSUFFICIENT_FUEL_SUPPLY", "formation fuel needs 1 SP (4T) in one dump");
  }

  const events: GameEvent[] = [];
  const paymentQuote: CombatSupplyQuote = {
    enabled: true,
    side: marker.side,
    costT: 4,
    available: true,
    availableT: dump.t,
    options: [{
      dumpId: dump.id,
      hex: dump.hex,
      t: dump.t,
      sp: dump.t / 4,
      reachCost: 0,
      via: quote.via ?? "direct",
      hqUnitId: quote.hqUnitId ?? undefined,
    }],
  };
  payFuel(state, paymentQuote, marker.side, "formation", quote.fuelUnitIds, undefined, events);
  for (const unitId of quote.fuelUnitIds) {
    const unit = state.units.find(candidate => candidate.id === unitId);
    if (!unit) continue;
    unit.fueled = true;
    unit.fuelMethod = "formation";
    unit.fuelSourceId = marker.id;
  }
  marker.fueled = true;
  marker.fuelMethod = "formation";
  marker.fuelSourceId = marker.id;
  events.push({
    type: "FORMATION_FUELED",
    side: marker.side,
    markerId: marker.id,
    formation: marker.formation!,
    unitIds: [...quote.fuelUnitIds],
    skippedUnitIds: [...quote.skippedUnitIds],
    dumpId: dump.id,
    costT: 4,
    remainingT: dump.t,
    sourceId: marker.id,
  });
  return events;
}

/** OCS 12.5a/c: spend 1T per track/truck unit to fuel it through the phase. */
export function refuelUnits(
  state: GameState,
  map: MapDefinition,
  unitIds: string[],
  allocations?: SupplyAllocation[],
): GameEvent[] {
  if (state.phase !== "movement" && state.phase !== "reaction" && state.phase !== "exploit") {
    throw new EngineError("WRONG_PHASE", "units can be fueled only in a movement, reaction, or exploitation phase (OCS 12.5c)");
  }
  const ids = [...new Set(unitIds)];
  if (!ids.length) throw new EngineError("NO_UNITS", "at least one unit is required for fuel");
  const units = ids.map(unitId => {
    const unit = state.units.find(candidate => candidate.id === unitId);
    if (!unit) throw new EngineError("UNIT_NOT_FOUND", `unknown unit: ${unitId}`);
    return unit;
  });
  const side = units[0].side;
  if (units.some(unit => unit.side !== side)) {
    throw new EngineError("MIXED_SIDES", "all fueled units must belong to the same side");
  }
  if (side !== state.currentSide) {
    throw new EngineError("WRONG_SIDE", "only the active side may fuel units");
  }
  const hex = units[0].hex;
  if (!hex || units.some(unit => unit.hex !== hex)) {
    throw new EngineError("STACK_NOT_COLOCATED", "fueled units must be in the same hex");
  }
  if (units.some(unit => unit.type === "headquarters")) {
    throw new EngineError("HQ_USE_HQ_FUEL", "fuel an HQ with the HQ fuel action (1 SP)");
  }

  const quote = fuelQuoteForUnits(state, map, ids);
  if (!quote) throw new EngineError("NO_UNITS", "no fuelable units were selected");
  if (!quote.fuelUnitIds.length) {
    throw new EngineError("ALREADY_FUELED", "selected units do not need fuel this phase");
  }
  const fuelQuote = combatSupplyQuote(state, map, side, quote.costT, [hex]);
  if (!fuelQuote.enabled) {
    throw new EngineError("NO_FUEL_SUPPLY", "no supply dump can reach the fueled stack (OCS 12.5c)");
  }
  if (!fuelQuote.available) {
    throw new EngineError(
      "INSUFFICIENT_FUEL_SUPPLY",
      `${hex} needs ${quote.costT}T of fuel but only ${fuelQuote.availableT}T are reachable`,
    );
  }
  const events: GameEvent[] = [];
  const used = payFuel(state, fuelQuote, side, "unit", quote.fuelUnitIds, allocations, events);
  for (const unit of units) {
    if (!quote.fuelUnitIds.includes(unit.id)) continue;
    unit.fueled = true;
    unit.fuelMethod = "single";
    unit.fuelSourceId = used.join("+") || null;
  }
  events.push({
    type: "UNIT_FUELED",
    side,
    unitIds: [...quote.fuelUnitIds],
    method: "single",
    sourceId: used.join("+") || null,
  });
  return events;
}

/** OCS 12.5c/e: 1 SP fuels an HQ and covers independent units in its throw range. */
export function refuelHq(
  state: GameState,
  map: MapDefinition,
  hqUnitId: string,
  allocations?: SupplyAllocation[],
): GameEvent[] {
  if (state.phase !== "movement" && state.phase !== "reaction" && state.phase !== "exploit") {
    throw new EngineError("WRONG_PHASE", "HQs can be fueled only in a movement, reaction, or exploitation phase (OCS 12.5c)");
  }
  const hq = state.units.find(unit => unit.id === hqUnitId);
  if (!hq) throw new EngineError("UNIT_NOT_FOUND", `unknown unit: ${hqUnitId}`);
  if (hq.type !== "headquarters") throw new EngineError("NOT_HQ", `${hqUnitId} is not a headquarters`);
  if (hq.side !== state.currentSide) throw new EngineError("WRONG_SIDE", "only the active side may fuel an HQ");
  if (!hq.hex) throw new EngineError("UNIT_OFF_MAP", "off-map HQs cannot be fueled");
  if (hq.fueled && hq.fuelMethod === "hq") {
    throw new EngineError("ALREADY_FUELED", `${hqUnitId} is already fueled this turn`);
  }
  const costT = 4;
  const quote = combatSupplyQuote(
    state,
    map,
    hq.side,
    costT,
    [hq.hex],
    undefined,
    hqRelayMovementType(hq),
  );
  if (!quote.enabled) {
    throw new EngineError("NO_FUEL_SUPPLY", "no supply dump can reach the HQ (OCS 12.5c)");
  }
  if (!quote.available) {
    throw new EngineError(
      "INSUFFICIENT_FUEL_SUPPLY",
      `HQ fuel needs 1 SP (4T) but only ${quote.availableT}T are reachable`,
    );
  }
  const events: GameEvent[] = [];
  const used = payFuel(state, quote, hq.side, "hq", [hq.id], allocations, events);
  hq.fueled = true;
  hq.fuelMethod = "hq";
  hq.fuelSourceId = used.join("+") || null;
  events.push({
    type: "HQ_FUELED",
    side: hq.side,
    unitId: hq.id,
    costT,
    sourceId: hq.fuelSourceId,
  });
  return events;
}

export interface SupplyCoverageResult {
  side: Side;
  core: HexId[];
  hexes: HexId[];
  sources: SupplySourceInfo[];
  extenders: SupplyExtenderLink[];
}

/** Abstract supply coverage: every hex a unit can trace to for 12.3 supply. */
export function supplyCoverageForSide(
  state: GameState,
  map: MapDefinition,
  side: Side,
): SupplyCoverageResult {
  const { enemyCombatHexes, zocAt } = supplyEnemyContext(state, map, side);
  const rail = railNetworkForSide(state, map, side);
  const baseSources: SupplySourceInfo[] = [
    ...hqSourceInfos(state, side, enemyCombatHexes, zocAt),
    ...railSourceInfos(side, rail),
  ];
  const extenderSources = extenderSourceInfos(
    state,
    map,
    side,
    baseSources,
    enemyCombatHexes,
    zocAt,
  );
  const sources: SupplySourceInfo[] = [...baseSources, ...extenderSources];
  const groups = new Map<string, SourceGroup>();
  for (const source of sources) {
    if (!source.valid) continue;
    const budget = supplySourceBudget(state, source);
    const key = `${source.movementType}:${budget}`;
    const group = groups.get(key) ?? { movementType: source.movementType, budget, hexes: new Set() };
    group.hexes.add(source.hex);
    groups.set(key, group);
  }
  const core = new Set<HexId>();
  for (const group of groups.values()) {
    const trace = traceSources(
      state,
      map,
      side,
      [...group.hexes],
      group.movementType,
      group.budget,
      enemyCombatHexes,
      zocAt,
    );
    for (const hex of trace.entries.keys()) {
      if (map.hexes[hex] && !enemyCombatHexes.has(hex)) core.add(hex);
    }
  }
  const covered = new Set(core);
  for (const hex of [...core]) {
    for (const neighbor of adjacentHexes(map, hex)) {
      if (map.hexes[neighbor] && !enemyCombatHexes.has(neighbor)) covered.add(neighbor);
    }
  }
  const order = (left: HexId, right: HexId) =>
    left.localeCompare(right, undefined, { numeric: true });
  return {
    side,
    core: [...core].sort(order),
    hexes: [...covered].sort(order),
    sources: sources.filter(source => source.valid),
    extenders: extenderSources
      .filter(source => source.valid)
      .map(source => ({
        unitId: source.extenderUnitId!,
        hex: source.hex,
        side,
        movementType: source.movementType,
        range: source.extendRange ?? 5,
      })),
  };
}

const ATTRITION_TABLE: Record<number, Array<number | "all">> = {
  5: [0, 1, 2, 4],
  4: [0, 1, 2, 4],
  3: [0, 2, 3, 4],
  2: [1, 2, 3, 4],
  1: [1, 3, 4, "all"],
  0: [2, 4, 4, "all"],
};

function attritionRow(roll: number): number {
  if (roll <= 8) return 0;
  if (roll <= 10) return 1;
  if (roll <= 12) return 2;
  return 3;
}

function attritionColumn(actionRating: number): number {
  return Math.max(0, Math.min(5, Math.floor(actionRating)));
}

function nextRandom(state: GameState): number {
  state.rngSeed = (state.rngSeed + 0x6d2b79f5) | 0;
  let value = state.rngSeed;
  value = Math.imul(value ^ (value >>> 15), value | 1);
  value ^= value + Math.imul(value ^ (value >>> 7), value | 61);
  state.rngCalls += 1;
  return ((value ^ (value >>> 14)) >>> 0) / 4294967296;
}

function die(state: GameState): number {
  return Math.floor(nextRandom(state) * 6) + 1;
}

function applyAttritionLoss(
  state: GameState,
  units: UnitInstance[],
  loss: number | "all",
  events: GameEvent[],
): { lost: string[]; removed: string[] } {
  const lost: string[] = [];
  const removed: string[] = [];
  const ratingUnit = [...units]
    .sort((left, right) => right.actionRating - left.actionRating || left.id.localeCompare(right.id))[0];

  const loseStep = (unit: UnitInstance): void => {
    unit.stepLosses += 1;
    if (!lost.includes(unit.id)) lost.push(unit.id);
    events.push({
      type: "UNIT_STEP_LOSS",
      unitId: unit.id,
      stepLosses: unit.stepLosses,
      steps: unit.steps,
      source: "attrition",
    });
    if (unit.stepLosses >= unit.steps) {
      removed.push(unit.id);
      events.push({ type: "UNIT_REMOVED", unitId: unit.id, hex: unit.hex!, reason: "attrition" });
    }
  };

  if (loss === "all") {
    for (const unit of units) {
      while (unit.stepLosses < unit.steps) loseStep(unit);
    }
  } else {
    let remaining = loss;
    while (remaining > 0) {
      const pool = units.filter(unit => unit.stepLosses < unit.steps);
      if (!pool.length) break;
      // OCS 12.8b: the best-AR unit may avoid the loss if another unit can take it.
      const protectedUnit = ratingUnit && ratingUnit.stepLosses < ratingUnit.steps ? ratingUnit : null;
      const candidates = pool.filter(unit => unit !== protectedUnit);
      const unit = (candidates.length ? candidates : pool)
        .sort((left, right) =>
          right.steps - left.steps
          || right.actionRating - left.actionRating
          || left.id.localeCompare(right.id))[0];
      loseStep(unit);
      remaining -= 1;
    }
  }

  if (removed.length) {
    const removedSet = new Set(removed);
    state.units = state.units.filter(unit => !removedSet.has(unit.id));
  }
  return { lost, removed };
}

export interface AttritionOptions {
  side?: Side;
  /** Deterministic dice for tests/replays. */
  dice?: [number, number];
}

/** OCS 12.8: one attrition check per unsupplied stack in the supply phase. */
export function runSupplyAttrition(
  state: GameState,
  events: GameEvent[],
  options: AttritionOptions = {},
): GameEvent[] {
  const side = options.side ?? state.currentSide;
  const byHex = new Map<HexId, UnitInstance[]>();
  for (const unit of state.units) {
    if (unit.side !== side || !unit.hex || unit.supplied || isFormation(unit)) continue;
    const group = byHex.get(unit.hex) ?? [];
    group.push(unit);
    byHex.set(unit.hex, group);
  }

  const result: GameEvent[] = [];
  for (const [hex, units] of [...byHex.entries()].sort(([left], [right]) =>
    left.localeCompare(right, undefined, { numeric: true }))) {
    const steps = units.reduce((sum, unit) => sum + Math.max(0, unit.steps - unit.stepLosses), 0);
    const bestAr = Math.max(...units.map(unit => unit.mode === "reserve" ? 0 : unit.actionRating));
    const column = attritionColumn(bestAr);
    const drm = steps >= 5 ? 3 : 0;
    const dice = options.dice ?? [die(state), die(state)];
    const roll = Math.max(2, Math.min(12, dice[0] + dice[1] + drm));
    const row = attritionRow(roll);
    const loss = ATTRITION_TABLE[column][row];
    const outcome = applyAttritionLoss(state, units, loss, events);
    const event: GameEvent = {
      type: "SUPPLY_ATTRITION",
      side,
      hex,
      dice,
      drm,
      roll,
      column,
      row,
      loss,
      unitIds: units.map(unit => unit.id),
      lost: outcome.lost,
      removed: outcome.removed,
    };
    events.push(event);
    result.push(event);
  }

  return result;
}
