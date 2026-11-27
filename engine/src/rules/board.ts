import type { MapDefinition, ScenarioDefinition, SheetGridDefinition } from "../types.ts";
import { EngineError } from "../types.ts";
import { sheetGrid } from "../hex-model.ts";

export type MapInput = MapDefinition | MapDefinition[];

export function mapsForScenario(scenario: ScenarioDefinition, registry: MapDefinition[]): MapDefinition[] {
  const ids = scenario.mapIds?.length ? scenario.mapIds : [scenario.mapId];
  const byId = new Map(registry.map(map => [map.id, map]));
  return ids.map(id => {
    const map = byId.get(id);
    if (!map) throw new EngineError("MAP_NOT_FOUND", `scenario ${scenario.id} references missing map ${id}`);
    return map;
  });
}

function mergeTec(maps: MapDefinition[]): MapDefinition["tec"] {
  const withTec = maps.filter(map => map.tec);
  if (!withTec.length) return undefined;
  if (withTec.length === 1) return structuredClone(withTec[0].tec);
  const movement: Record<string, NonNullable<MapDefinition["tec"]>["movement"][string]> = {};
  const combat: Record<string, NonNullable<MapDefinition["tec"]>["combat"][string]> = {};
  for (const map of withTec) {
    Object.assign(movement, map.tec?.movement ?? {});
    Object.assign(combat, map.tec?.combat ?? {});
  }
  return { movement, combat };
}

/**
 * Merge one or more sheet maps into a single logical board. Sheet calibration
 * comes from `grid.sheets` when present; otherwise each map's legacy grid is
 * converted into one sheet definition. Adjacency and distance then work
 * across sheet boundaries through the shared global coordinate system.
 */
export function composeMaps(maps: MapDefinition[], id?: string): MapDefinition {
  if (!maps.length) throw new EngineError("MAP_NOT_FOUND", "at least one map is required");
  if (maps.length === 1) return maps[0];
  const orientation = maps[0].orientation;
  if (maps.some(map => map.orientation !== orientation)) {
    throw new EngineError("MAP_ORIENTATION", "all maps in a scenario must use the same orientation");
  }

  const sheets: Record<string, SheetGridDefinition> = {};
  for (const map of maps) {
    const configured = map.grid.sheets;
    if (configured) {
      for (const [key, value] of Object.entries(configured)) {
        const normalized = key.toUpperCase();
        if (sheets[normalized]) {
          throw new EngineError("DUPLICATE_SHEET", `sheet ${normalized} is defined by more than one map`);
        }
        sheets[normalized] = { ...value, sheet: normalized, rowInvert: value.rowInvert ?? true };
      }
      continue;
    }
    const sheet = map.grid.sheet.toUpperCase();
    if (sheets[sheet]) {
      throw new EngineError("DUPLICATE_SHEET", `sheet ${sheet} is defined by more than one map`);
    }
    sheets[sheet] = sheetGrid(map, sheet);
  }

  const hexes: MapDefinition["hexes"] = {};
  const hexAliases: NonNullable<MapDefinition["hexAliases"]> = {};
  for (const map of maps) {
    for (const [hex, definition] of Object.entries(map.hexes)) {
      if (hexes[hex]) {
        throw new EngineError("DUPLICATE_HEX", `hex ${hex} is defined by more than one map`);
      }
      hexes[hex] = structuredClone(definition);
    }
    for (const [alias, target] of Object.entries(map.hexAliases ?? {})) {
      if (hexAliases[alias] && hexAliases[alias] !== target) {
        throw new EngineError("DUPLICATE_HEX_ALIAS", `hex alias ${alias} is defined twice`);
      }
      hexAliases[alias] = target;
    }
  }

  const images = maps.flatMap(map => {
    const offsetX = Number(map.offsetX) || 0;
    const offsetY = Number(map.offsetY) || 0;
    if (map.images?.length) {
      return map.images.map(image => ({
        ...image,
        x: offsetX + (Number(image.x) || 0),
        y: offsetY + (Number(image.y) || 0),
      }));
    }
    if (map.image) {
      return [{
        sheet: map.grid.sheet,
        src: map.image,
        x: offsetX,
        y: offsetY,
        width: map.width,
        height: map.height,
      }];
    }
    return [];
  });

  return {
    id: id ?? `composite-${maps.map(map => map.id).join("-")}`,
    title: maps[0].title,
    image: maps[0].image,
    images,
    width: Math.max(...maps.map(map => (Number(map.offsetX) || 0) + map.width)),
    height: Math.max(...maps.map(map => (Number(map.offsetY) || 0) + map.height)),
    orientation,
    stagger: maps[0].stagger ?? "odd",
    grid: {
      sheet: maps[0].grid.sheet,
      dx: maps[0].grid.dx,
      dy: maps[0].grid.dy,
      originX: Math.min(...maps.map(map => map.grid.originX)),
      originY: Math.min(...maps.map(map => map.grid.originY)),
      bounds: {
        x1: Math.min(...maps.map(map => map.grid.bounds.x1)),
        y1: Math.min(...maps.map(map => map.grid.bounds.y1)),
        x2: Math.max(...maps.map(map => map.grid.bounds.x2)),
        y2: Math.max(...maps.map(map => map.grid.bounds.y2)),
      },
      minColumn: Math.min(...Object.values(sheets).map(sheet =>
        sheet.columnOffset + sheet.minColumn)),
      maxColumn: Math.max(...Object.values(sheets).map(sheet =>
        sheet.columnOffset + sheet.maxColumn)),
      minRow: Math.min(...Object.values(sheets).map(sheet =>
        sheet.rowInvert === false ? sheet.rowOffset + sheet.minRow : sheet.rowOffset - sheet.maxRow)),
      maxRow: Math.max(...Object.values(sheets).map(sheet =>
        sheet.rowInvert === false ? sheet.rowOffset + sheet.maxRow : sheet.rowOffset - sheet.minRow)),
      sheets,
    },
    hexes,
    hexAliases,
    tec: mergeTec(maps),
    titleId: maps[0].titleId,
    sheets: Object.keys(sheets),
  };
}

export function normalizeMap(input: MapInput): MapDefinition {
  return Array.isArray(input) ? composeMaps(input) : input;
}
