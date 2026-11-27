import type {
  GameState,
  HexDefinition,
  HexId,
  MapDefinition,
  SheetGridDefinition,
  UnitInstance,
} from "./types.ts";
import { EngineError } from "./types.ts";

const HEX_ID_RE = /^([A-Za-z]+)(\d{1,3})\.(\d{1,3})$/;

export interface HexIdParts {
  id: HexId;
  sheet: string;
  sheetColumn: number;
  sheetRow: number;
}

export interface HexCoordinate extends HexIdParts {
  /** Global column on the composite board. */
  globalColumn: number;
  /** Global row on the composite board. */
  globalRow: number;
}

/**
 * Legacy TTW D-sheet coordinate, retained for old tools and save imports.
 * New board code should use the map-aware helpers below.
 */
export interface DHexCoordinate extends HexCoordinate {
  col: number;
  row: number;
}

export function parseHexId(hex: HexId): HexIdParts {
  const match = HEX_ID_RE.exec(String(hex).trim());
  if (!match) throw new EngineError("INVALID_HEX_ID", `invalid hex id: ${hex}`);
  const sheet = match[1].toUpperCase();
  const sheetColumn = Number(match[2]);
  const sheetRow = Number(match[3]);
  if (!Number.isInteger(sheetColumn) || !Number.isInteger(sheetRow)
    || sheetColumn < 1 || sheetRow < 1) {
    throw new EngineError("HEX_OUT_OF_SHEET", `invalid hex column/row: ${hex}`);
  }
  return { id: `${sheet}${sheetColumn}.${sheetRow}`, sheet, sheetColumn, sheetRow };
}

export function canonicalHexId(hex: HexId): HexId {
  return parseHexId(hex).id;
}

/** Resolve a printed seam id to the single canonical id used by the board. */
export function canonicalMapHex(map: MapDefinition, hex: HexId): HexId {
  let canonical = canonicalHexId(hex);
  const seen = new Set<string>();
  while (map.hexAliases?.[canonical] && !seen.has(canonical)) {
    seen.add(canonical);
    canonical = canonicalHexId(map.hexAliases[canonical]);
  }
  return canonical;
}

/** Legacy alias used by import tools. */
export const canonicalHex = canonicalHexId;

function legacySheet(map: MapDefinition): SheetGridDefinition {
  const grid = map.grid;
  return {
    sheet: grid.sheet.toUpperCase(),
    columnOffset: grid.minColumn - 1,
    rowOffset: grid.maxRow + 1,
    rowInvert: true,
    minColumn: 1,
    maxColumn: Math.max(1, grid.maxColumn - grid.minColumn + 1),
    minRow: 1,
    maxRow: Math.max(1, grid.maxRow - grid.minRow + 1),
  };
}

export function sheetGrid(map: MapDefinition, sheet: string): SheetGridDefinition {
  const key = sheet.toUpperCase();
  const configured = map.grid.sheets?.[key];
  if (configured) return { ...configured, sheet: key, rowInvert: configured.rowInvert ?? true };
  if (key === map.grid.sheet.toUpperCase()) return legacySheet(map);
  throw new EngineError(
    "SHEET_NOT_CONFIGURED",
    `map ${map.id} has no calibration for sheet ${key}`,
  );
}

export function parseHex(map: MapDefinition, hex: HexId): HexCoordinate {
  const parts = parseHexId(hex);
  const def = sheetGrid(map, parts.sheet);
  if (parts.sheetColumn < def.minColumn || parts.sheetColumn > def.maxColumn) {
    throw new EngineError(
      "HEX_OUT_OF_SHEET",
      `${parts.sheet} column out of range: ${parts.sheetColumn}`,
    );
  }
  if (parts.sheetRow < def.minRow || parts.sheetRow > def.maxRow) {
    throw new EngineError(
      "HEX_OUT_OF_SHEET",
      `${parts.sheet} row out of range: ${parts.sheetRow}`,
    );
  }
  const globalColumn = def.columnOffset + parts.sheetColumn;
  const globalRow = def.rowInvert === false
    ? def.rowOffset + parts.sheetRow
    : def.rowOffset - parts.sheetRow;
  return { ...parts, globalColumn, globalRow };
}

export function makeHex(
  map: MapDefinition,
  sheet: string,
  sheetColumn: number,
  sheetRow: number,
): HexId {
  return parseHex(map, `${sheet.toUpperCase()}${sheetColumn}.${sheetRow}`).id;
}

/** Convert a global board coordinate back to the sheet-local OCS hex id. */
export function makeHexFromGlobal(
  map: MapDefinition,
  globalColumn: number,
  globalRow: number,
): HexId | null {
  const sheets = new Map<string, SheetGridDefinition>();
  if (map.grid.sheets) {
    for (const [key, value] of Object.entries(map.grid.sheets)) {
      sheets.set(key.toUpperCase(), {
        ...value,
        sheet: key.toUpperCase(),
        rowInvert: value.rowInvert ?? true,
      });
    }
  }
  const legacy = legacySheet(map);
  if (!sheets.has(legacy.sheet)) sheets.set(legacy.sheet, legacy);

  for (const def of sheets.values()) {
    const sheetColumn = globalColumn - def.columnOffset;
    const sheetRow = def.rowInvert === false
      ? globalRow - def.rowOffset
      : def.rowOffset - globalRow;
    if (sheetColumn < def.minColumn || sheetColumn > def.maxColumn) continue;
    if (sheetRow < def.minRow || sheetRow > def.maxRow) continue;
    return `${def.sheet}${sheetColumn}.${sheetRow}`;
  }
  return null;
}

function neighborOffsets(map: MapDefinition, coordinate: HexCoordinate): Array<[number, number]> {
  const odd = (map.stagger ?? "odd") === "odd";
  if (map.orientation === "pointy-top") {
    const oddRow = coordinate.globalRow % 2 !== 0;
    const useOffsetRow = odd ? oddRow : !oddRow;
    return useOffsetRow
      ? [[1, 0], [1, 1], [0, 1], [-1, 0], [0, -1], [1, -1]]
      : [[1, 0], [0, 1], [-1, 1], [-1, 0], [-1, -1], [0, -1]];
  }
  const oddColumn = coordinate.globalColumn % 2 !== 0;
  const useOffsetColumn = odd ? !oddColumn : oddColumn;
  return useOffsetColumn
    ? [[0, -1], [1, -1], [1, 0], [0, 1], [-1, 0], [-1, -1]]
    : [[0, -1], [1, 0], [1, 1], [0, 1], [-1, 1], [-1, 0]];
}

export function adjacentHexes(map: MapDefinition, hex: HexId): HexId[] {
  const source = parseHex(map, hex);
  return neighborOffsets(map, source)
    .map(([dc, dr]) => makeHexFromGlobal(map, source.globalColumn + dc, source.globalRow + dr))
    .filter((value): value is HexId => Boolean(value));
}

export function isAdjacentHex(map: MapDefinition, from: HexId, to: HexId): boolean {
  return adjacentHexes(map, from).includes(canonicalHexId(to));
}

function cubeCoordinate(
  map: MapDefinition,
  hex: HexCoordinate,
): { x: number; y: number; z: number } {
  const odd = (map.stagger ?? "odd") === "odd";
  if (map.orientation === "pointy-top") {
    const row = hex.globalRow;
    const x = odd
      ? hex.globalColumn - (row - (row % 2)) / 2
      : hex.globalColumn - (row + (row % 2)) / 2;
    const z = row;
    return { x, y: -x - z, z };
  }
  const column = hex.globalColumn;
  const z = odd
    ? hex.globalRow - (column - (column % 2)) / 2
    : hex.globalRow - (column + (column % 2)) / 2;
  return { x: column, y: -column - z, z };
}

export function hexDistance(map: MapDefinition, from: HexId, to: HexId): number {
  const a = cubeCoordinate(map, parseHex(map, from));
  const b = cubeCoordinate(map, parseHex(map, to));
  return Math.max(Math.abs(a.x - b.x), Math.abs(a.y - b.y), Math.abs(a.z - b.z));
}

export function getHexDefinition(map: MapDefinition, hex: HexId): HexDefinition {
  return map.hexes[canonicalHexId(hex)] ?? { terrain: ["clear"] };
}

export function unitsInHex(state: GameState, hex: HexId): UnitInstance[] {
  const canonical = canonicalHexId(hex);
  return state.units.filter(unit => unit.hex === canonical);
}

export function terrainCost(map: MapDefinition, hex: HexId): number {
  const definition = getHexDefinition(map, hex);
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

  if (!hasTerrain) return 1;
  return cost;
}

// ---------------------------------------------------------------------------
// Legacy TTW D-sheet helpers. These deliberately keep the old fixed geometry
// so existing saves, tools, and tests remain readable. New code must use the
// map-aware functions above.
// ---------------------------------------------------------------------------

const D_COLUMN_OFFSET = 61;
const D_ROW_OFFSET = 69;

const LEGACY_D_MAP: MapDefinition = {
  id: "legacy-d",
  title: "Legacy D sheet",
  width: 0,
  height: 0,
  orientation: "flat-top",
  stagger: "odd",
  grid: {
    sheet: "D",
    dx: 0,
    dy: 0,
    originX: 0,
    originY: 0,
    bounds: { x1: 0, y1: 0, x2: 0, y2: 0 },
    minColumn: 0,
    maxColumn: 0,
    minRow: 0,
    maxRow: 0,
  },
  hexes: {},
};

export function parseDHex(hex: HexId): DHexCoordinate {
  const parsed = parseHexId(hex);
  if (parsed.sheet !== "D"
    || parsed.sheetColumn < 1 || parsed.sheetColumn > 62
    || parsed.sheetRow < 1 || parsed.sheetRow > 35) {
    throw new EngineError("HEX_OUT_OF_SHEET", `invalid D-sheet hex id: ${hex}`);
  }
  const globalColumn = parsed.sheetColumn + D_COLUMN_OFFSET;
  const globalRow = D_ROW_OFFSET - parsed.sheetRow;
  return {
    ...parsed,
    col: parsed.sheetColumn,
    row: parsed.sheetRow,
    globalColumn,
    globalRow,
  };
}

export function makeDHex(globalColumn: number, globalRow: number): HexId {
  const sheetColumn = globalColumn - D_COLUMN_OFFSET;
  const sheetRow = D_ROW_OFFSET - globalRow;
  return `D${sheetColumn}.${sheetRow}`;
}

export function adjacentDHexes(hex: HexId): HexId[] {
  const source = parseDHex(hex);
  const even = source.globalColumn % 2 === 0;
  const offsets: Array<[number, number]> = even
    ? [[0, -1], [1, -1], [1, 0], [0, 1], [-1, 0], [-1, -1]]
    : [[0, -1], [1, 0], [1, 1], [0, 1], [-1, 1], [-1, 0]];
  return offsets
    .map(([dc, dr]) => [source.globalColumn + dc, source.globalRow + dr] as const)
    .filter(([column, row]) => column >= 62 && column <= 123 && row >= 34 && row <= 68)
    .map(([column, row]) => makeDHex(column, row));
}

export function isAdjacentDHex(from: HexId, to: HexId): boolean {
  return adjacentDHexes(from).includes(parseDHex(to).id);
}

export function hexDistanceD(from: HexId, to: HexId): number {
  const a = cubeCoordinate(LEGACY_D_MAP, parseDHex(from));
  const b = cubeCoordinate(LEGACY_D_MAP, parseDHex(to));
  return Math.max(Math.abs(a.x - b.x), Math.abs(a.y - b.y), Math.abs(a.z - b.z));
}
