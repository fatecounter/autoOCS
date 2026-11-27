import { readFile, readdir } from "node:fs/promises";
import {
  composeMaps,
  hydrateUnitCapabilities,
  prepareScenario,
  resolveAssets,
  resolveTitleRules,
  validateScenario,
} from "../engine/src/index.ts";
import type {
  GameState,
  HexDefinition,
  MapDefinition,
  ScenarioDefinition,
  Side,
  TecDefinition,
  TitleDefinition,
} from "../engine/src/types.ts";

const DATA_ROOT = new URL("../data/", import.meta.url);
const SCENARIO_ROOT = new URL("scenarios/", DATA_ROOT);
const MAP_ROOT = new URL("maps/", DATA_ROOT);
const TITLE_ROOT = new URL("titles/", DATA_ROOT);

export interface ScenarioSummary {
  id: string;
  title: string;
  mapId: string;
  mapIds: string[];
  titleId?: string;
  firstSide: string;
  startTurn: number;
  units: number;
  setupUnitIds: string[];
  description?: string;
  assets?: Record<string, unknown>;
  /** Static raw-piece file under web/data used to render the counters. */
  webUnits?: string;
}

export interface ScenarioBundle {
  scenario: ScenarioDefinition;
  maps: MapDefinition[];
  map: MapDefinition;
  title: TitleDefinition | null;
  summary: ScenarioSummary;
}

async function readJson<T>(url: URL): Promise<T | null> {
  try {
    return JSON.parse(await readFile(url, "utf8")) as T;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
}

async function listJsonFiles(dir: URL): Promise<URL[]> {
  let entries;
  try {
    entries = await readdir(dir, { withFileTypes: true });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw error;
  }
  const files: URL[] = [];
  for (const entry of entries) {
    const child = new URL(`${entry.name}${entry.isDirectory() ? "/" : ""}`, dir);
    if (entry.isDirectory()) files.push(...await listJsonFiles(child));
    else if (entry.name.toLowerCase().endsWith(".json")) files.push(child);
  }
  return files;
}

function scenarioMapIds(scenario: ScenarioDefinition): string[] {
  return scenario.mapIds?.length ? [...scenario.mapIds] : [scenario.mapId];
}

function summarizeScenario(scenario: ScenarioDefinition): ScenarioSummary {
  const sideLabel = scenario.sides?.find(side => side.id === scenario.firstSide)?.name;
  return {
    id: scenario.id,
    title: scenario.title,
    mapId: scenario.mapId,
    mapIds: scenarioMapIds(scenario),
    titleId: scenario.titleId,
    firstSide: scenario.firstSide,
    startTurn: scenario.startTurn,
    units: scenario.setup.length,
    setupUnitIds: scenario.setup.map(setup => setup.unitId),
    description: `${scenario.setup.length} 个初始算子 · ${sideLabel ?? scenario.firstSide} 先手 · 起始回合 ${scenario.startTurn}`,
    webUnits: scenario.webUnits,
  };
}

export async function discoverScenarios(): Promise<{
  summaries: ScenarioSummary[];
  byId: Map<string, { summary: ScenarioSummary; url: URL; scenario: ScenarioDefinition }>;
}> {
  const byId = new Map<
    string,
    { summary: ScenarioSummary; url: URL; scenario: ScenarioDefinition }
  >();
  for (const url of await listJsonFiles(SCENARIO_ROOT)) {
    const scenario = await readJson<ScenarioDefinition>(url);
    if (!scenario?.id || !scenario?.title || !Array.isArray(scenario.setup)) continue;
    byId.set(scenario.id, { summary: summarizeScenario(scenario), url, scenario });
  }
  const summaries = [...byId.values()]
    .map(entry => entry.summary)
    .sort((left, right) => right.units - left.units || left.title.localeCompare(right.title, "zh-CN"));
  return { summaries, byId };
}

let mapRegistry: Promise<Map<string, MapDefinition>> | null = null;

async function readMapDirectory(dir: URL): Promise<MapDefinition | null> {
  const meta = await readJson<MapDefinition>(new URL("meta.json", dir));
  if (!meta?.id) return null;
  const hexes = meta.hexes ?? await readJson<Record<string, HexDefinition>>(new URL("hexes.json", dir)) ?? {};
  const tec = meta.tec ?? await readJson<TecDefinition>(new URL("tec.json", dir)) ?? undefined;
  const overrides = await readJson<Record<string, Partial<HexDefinition>>>(new URL("terrain-overrides.json", dir));
  if (overrides) {
    for (const [hex, patch] of Object.entries(overrides)) {
      hexes[hex] = { ...(hexes[hex] ?? { terrain: [] }), ...patch } as HexDefinition;
    }
  }
  return { ...meta, hexes, tec };
}

export async function mapRegistryById(): Promise<Map<string, MapDefinition>> {
  if (!mapRegistry) {
    mapRegistry = (async () => {
      const registry = new Map<string, MapDefinition>();
      let entries;
      try {
        entries = await readdir(MAP_ROOT, { withFileTypes: true });
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") return registry;
        throw error;
      }
      for (const entry of entries) {
        if (!entry.isDirectory()) continue;
        const map = await readMapDirectory(new URL(`${entry.name}/`, MAP_ROOT));
        if (map) registry.set(map.id, map);
      }
      return registry;
    })();
  }
  return mapRegistry;
}

export async function loadMaps(ids: string[]): Promise<MapDefinition[]> {
  const registry = await mapRegistryById();
  return ids.map(id => {
    const map = registry.get(id);
    if (!map) {
      const error = new Error(`map ${id} was not found under data/maps`);
      (error as any).code = "MAP_NOT_FOUND";
      throw error;
    }
    return map;
  });
}

export async function loadTitle(titleId: string | undefined): Promise<TitleDefinition | null> {
  if (!titleId) return null;
  return readJson<TitleDefinition>(new URL(`${titleId}/title.json`, TITLE_ROOT));
}

export async function loadScenarioBundle(scenarioId: string): Promise<ScenarioBundle> {
  const { byId } = await discoverScenarios();
  const entry = byId.get(scenarioId);
  if (!entry) {
    const error = new Error(`unknown scenario: ${scenarioId}`);
    (error as any).code = "SCENARIO_NOT_FOUND";
    throw error;
  }
  const maps = await loadMaps(scenarioMapIds(entry.scenario));
  const title = await loadTitle(entry.scenario.titleId);
  const map = composeMaps(maps, entry.scenario.mapId);
  const scenario = prepareScenario(entry.scenario, map);
  const issues = validateScenario(scenario, [map]);
  if (issues.length) {
    const error = new Error(
      `scenario ${scenario.id} failed validation: ${issues.slice(0, 6).map(issue => issue.message).join("; ")}`,
    );
    (error as any).code = "SCENARIO_INVALID";
    throw error;
  }
  return {
    scenario,
    maps,
    map,
    title,
    summary: entry.summary,
  };
}

export interface SaveFile {
  version?: number;
  savedAt?: string;
  scenarioId: string;
  scenarioTitle?: string;
  titleId?: string;
  state: GameState;
}

/**
 * Fill fields introduced after a save was written. Old saves do not carry the
 * resolved title rules or multi-map ids, so recompute them from the scenario
 * and title package on load.
 */
export function hydrateState(state: GameState, bundle: ScenarioBundle): GameState {
  const next = structuredClone(state);
  // Older saves stored the composed board id; the logical scenario map id is
  // stable and is what the server/UI must use to resolve artwork and sheets.
  next.mapId = bundle.scenario.mapId;
  next.mapIds = next.mapIds?.length ? next.mapIds : bundle.maps.map(map => map.id);
  next.titleId = next.titleId ?? bundle.scenario.titleId ?? bundle.title?.id;
  if (!next.phaseSequence?.length) {
    next.phaseSequence = bundle.scenario.phaseSequence?.length
      ? [...bundle.scenario.phaseSequence]
      : ["supply", "reinforcement", "reaction", "movement", "combat", "exploit", "end"];
  }
  if (!next.assets) {
    next.assets = resolveAssets(bundle.title, bundle.scenario.assets);
  }
  if (!next.titleRules) {
    const sides: Side[] = next.sides?.length
      ? next.sides
      : Object.keys(next.supplySources ?? {});
    next.titleRules = resolveTitleRules(
      next.titleId,
      sides,
      bundle.title,
      bundle.scenario.rules,
    );
  }
  if (!next.railGauge) {
    const fallback = bundle.scenario.railGauge?.default ?? "standard";
    const sides: Side[] = next.sides?.length
      ? next.sides
      : Object.keys(next.supplySources ?? {});
    next.railGauge = {
      default: fallback,
      bySide: Object.fromEntries(sides.map(side => [
        side,
        bundle.scenario.railGauge?.bySide?.[side] ?? fallback,
      ])),
      hexes: Object.fromEntries(Object.entries(bundle.scenario.railGauge?.hexes ?? {})),
    };
  }
  next.railRepairs = next.railRepairs ?? [];
  next.airbaseReductions = next.airbaseReductions ?? [];
  next.portDamage = next.portDamage ?? {};
  next.dumpDestructionAttempts = next.dumpDestructionAttempts ?? [];
  next.pendingTransportDisplacements = next.pendingTransportDisplacements ?? [];
  next.pendingReinforcements = next.pendingReinforcements ?? [];
  hydrateUnitCapabilities(next);
  return next;
}
