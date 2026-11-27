import type {
  HexDefinition,
  HexId,
  MapDefinition,
  MovementType,
  TecDefinition,
  WeatherGround,
} from "../types.ts";
import { canonicalHexId, getHexDefinition } from "../hex-model.ts";

const LEGACY: Record<string, string> = {
  clear: "open",
  forest: "lightWoods",
  marsh: "swamp",
  water: "blocked",
  city: "city",
  mountain: "mountain",
  swamp: "swamp",
};

export function baseTerrainKey(definition: HexDefinition, tec?: TecDefinition): string {
  for (const terrain of definition.terrain) {
    if (terrain === "majorCity") return "majorCity";
    if (terrain === "city") return "city";
    if (terrain === "village") return "village";
  }
  if (tec) {
    for (const terrain of definition.terrain) {
      if (tec.movement[terrain] || tec.combat[terrain]) return terrain;
    }
  }
  for (const terrain of definition.terrain) {
    const key = LEGACY[terrain] ?? terrain;
    if (key !== "open") return key;
  }
  return "open";
}

export function tecMovementCost(
  tec: TecDefinition,
  key: string,
  weather: WeatherGround,
  movementType: MovementType,
): number | "P" | "All" | "OT" {
  const row = tec.movement[key];
  if (!row) return 1;
  const cell = row[weather] ?? row.mud ?? row.dry;
  if (cell === "OT") return "OT";
  const value = cell[movementType];
  return value === undefined ? 1 : value;
}

export interface EntryCostInput {
  map: MapDefinition;
  from: HexId;
  to: HexId;
  movementType: MovementType;
  weather: WeatherGround;
  /** OCS 8.1c: overrun movement may not use road/rail rates. */
  ignoreRoads?: boolean;
  /** OCS 14.8c: entering an enemy Trainbusting Zone costs +1 MP for non-leg units. */
  trainbusting?: boolean;
  /** OCS 13.8b: engineer bridge hexes for the moving side. */
  bridges?: ReadonlySet<HexId>;
}

export function entryCost(input: EntryCostInput): number {
  const { map, from, to, movementType, weather, ignoreRoads, trainbusting, bridges } = input;
  const target = getHexDefinition(map, to);
  const source = getHexDefinition(map, from);
  const tec = map.tec;
  const canonicalTo = canonicalHexId(to);
  const canonicalFrom = canonicalHexId(from);
  const alongRoad = !ignoreRoads && ((source.roadEdges ?? []).includes(canonicalTo)
    || (target.roadEdges ?? []).includes(canonicalFrom));
  const alongRail = !ignoreRoads && ((source.railEdges ?? []).includes(canonicalTo)
    || (target.railEdges ?? []).includes(canonicalFrom));

  let base: number | "P" | "All" | "OT" = 1;
  if (tec) {
    base = tecMovementCost(tec, baseTerrainKey(target, tec), weather, movementType);
    if (base === "OT") base = 1;
    if (alongRail) {
      const rail = tecMovementCost(tec, "rail", weather, movementType);
      if (rail !== "OT") base = rail;
    } else if (alongRoad) {
      const road = tecMovementCost(tec, "road", weather, movementType);
      if (road !== "OT") base = road;
    }
  } else {
    base = legacyCost(target);
  }
  if (base === "P") return Number.POSITIVE_INFINITY;
  if (base === "All") base = 99;
  if (trainbusting && movementType !== "leg") base = (base as number) + 1;

  const river = (source.river ?? {})[canonicalTo] ?? (target.river ?? {})[canonicalFrom];
  if (river && tec) {
    const bridged = Boolean(bridges && (bridges.has(canonicalFrom) || bridges.has(canonicalTo)));
    const riverKey = river === "minor"
      ? (bridged ? null : "minorRiver")
      : bridged
        ? "minorRiver"
        : river === "major" ? "majorRiver" : "dnepr";
    if (!riverKey) return base as number;
    const side = tecMovementCost(tec, riverKey, weather, movementType);
    if (side === "P") return Number.POSITIVE_INFINITY;
    if (side === "All") return 99;
    if (typeof side === "number") return (base as number) + side;
  }
  return base as number;
}

function legacyCost(definition: HexDefinition): number {
  let cost = 0;
  let hasTerrain = false;
  for (const terrain of definition.terrain) {
    hasTerrain = true;
    switch (terrain) {
      case "clear":
        cost = Math.max(cost, 1);
        break;
      case "city":
      case "forest":
      case "swamp":
        cost = Math.max(cost, 2);
        break;
      case "marsh":
      case "mountain":
        cost = Math.max(cost, 3);
        break;
      case "water":
        return Number.POSITIVE_INFINITY;
      case "minorRiver":
        cost += 1;
        break;
      case "majorRiver":
        cost += 2;
        break;
    }
  }
  return hasTerrain ? cost : 1;
}

export function combatTerrainClass(map: MapDefinition, hex: HexId): "open" | "close" | "veryClose" | "extremelyClose" {
  const tec = map.tec;
  const definition = getHexDefinition(map, hex);
  if (tec) {
    const row = tec.combat[baseTerrainKey(definition, tec)];
    if (row && row.class !== "OT") return row.class;
  }
  const terrain = definition.terrain;
  if (terrain.includes("mountain") || terrain.includes("marsh")) return "veryClose";
  if (terrain.includes("city") || terrain.includes("forest") || terrain.includes("swamp")) return "close";
  return "open";
}

export function combatMultiplier(
  map: MapDefinition,
  hex: HexId,
  unitClass: "armor" | "mech" | "other",
  isAttacker: boolean,
): number {
  const tec = map.tec;
  if (!tec) return 1;
  const definition = getHexDefinition(map, hex);
  const row = tec.combat[baseTerrainKey(definition, tec)];
  if (!row) return 1;
  const attackerOnly = unitClass === "armor" ? row.armorAttackerOnly
    : unitClass === "mech" ? row.mechAttackerOnly : row.otherAttackerOnly;
  if (attackerOnly && !isAttacker) return 1;
  return row[unitClass];
}
