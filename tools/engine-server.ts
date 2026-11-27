import http from "node:http";
import { readFile, stat } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  adjacentHexes,
  aircraftAtBase,
  airMissionHistory,
  airMissionPreview,
  apply,
  barragePreview,
  calculateSupplyForSide,
  combatChoicePreview,
  combatCandidates,
  combatSupplyPreview,
  combatTargets,
  createGame,
  formationFuelQuote,
  fuelQuoteForUnits,
  fuelStatusForSide,
  legalMoves,
  overstackedHexes,
  patrolZonesForSide,
  railNetworkForSide,
  reachableHexes,
  supplyCoverageForSide,
  supplyOptionsForUnits,
  zocHexesExertedBy,
} from "../engine/src/index.ts";
import type { GameState, MapDefinition } from "../engine/src/types.ts";
import type { AirMissionType, GameAction } from "../engine/src/types.ts";
import {
  discoverScenarios,
  hydrateState,
  loadScenarioBundle,
  type ScenarioBundle,
} from "./scenario-loader.ts";

const PORT = Number(process.env.ENGINE_SERVER_PORT ?? 8766);
const PROJECT_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

const STATIC_CONTENT_TYPES: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp",
  ".ico": "image/x-icon",
  ".woff": "font/woff",
  ".woff2": "font/woff2",
  ".ttf": "font/ttf",
  ".map": "application/json; charset=utf-8",
};

/**
 * Serving the page from this process keeps the UI and the rules API on one
 * origin, so the browser never has to make a cross-origin call from a
 * `file://` document (which Chromium rejects as "Failed to fetch").
 */
async function serveStaticFile(
  request: http.IncomingMessage,
  response: http.ServerResponse,
  pathname: string,
): Promise<boolean> {
  let relative: string;
  try {
    relative = decodeURIComponent(pathname).replace(/^\/+/, "");
  } catch {
    return false;
  }
  if (!relative) return false;
  const resolved = path.resolve(PROJECT_ROOT, relative);
  if (!resolved.startsWith(PROJECT_ROOT + path.sep)) return false;
  try {
    const info = await stat(resolved);
    if (!info.isFile()) return false;
    const body = await readFile(resolved);
    response.writeHead(200, {
      "content-type": STATIC_CONTENT_TYPES[path.extname(resolved).toLowerCase()] ?? "application/octet-stream",
      "content-length": String(body.byteLength),
      "access-control-allow-origin": "*",
      "cache-control": "no-cache",
    });
    response.end(request.method === "HEAD" ? undefined : body);
    return true;
  } catch {
    return false;
  }
}

async function main(): Promise<void> {
  const demoBundle: ScenarioBundle = await loadScenarioBundle("ttw-kirovograd-phase1");
  let mainBundle: ScenarioBundle = await loadScenarioBundle(
    process.env.ENGINE_MAIN_SCENARIO ?? "ttw-kirovograd-so11-real",
  );
  const demoScenario = demoBundle.scenario;
  const demoMap = demoBundle.map;
  let mainScenario = mainBundle.scenario;
  let mainMaps: MapDefinition[] = mainBundle.maps;
  let mainMap: MapDefinition = mainBundle.map;

  let state: GameState = createGame(demoScenario, demoBundle.maps, demoBundle.title);
  let mainState: GameState = createGame(mainScenario, mainMaps, mainBundle.title);

  // Move both demo states to the first movement phase so the main index can test
  // engine-backed moves without exposing the full turn UI yet.
  for (let index = 0; index < 3; index += 1) {
    mainState = apply(mainState, mainMaps, { type: "END_PHASE" }).state;
  }

  const mainHealth = () => ({
    ok: true,
    scenario: mainState.scenarioId,
    scenarioTitle: mainScenario.title,
    mapId: mainState.mapId,
    mapIds: mainState.mapIds,
    titleId: mainState.titleId,
    sides: mainState.sides,
    sideLabels: mainState.sideLabels,
    sideColors: mainState.sideColors,
    assets: mainState.assets ?? mainBundle.title?.assets ?? null,
    phase: mainState.phase,
    phaseSequence: mainState.phaseSequence,
    weather: mainState.weather ?? "dry",
    flightWeather: mainState.flightWeather ?? "normal",
    side: mainState.currentSide,
    turnSide: mainState.turnSide,
    turn: mainState.turn,
    units: mainState.units.length,
    dumps: mainState.supplyDumps.length,
  });

  /**
   * Side ids are scenario data. Endpoints must accept every side declared by
   * the scenario instead of assuming the TTW "soviet"/"axis" literals.
   */
  const resolveSide = (requested: string | null, fallback = mainState.currentSide): string => {
    const candidate = requested?.trim();
    if (candidate && mainState.sides.includes(candidate)) return candidate;
    return fallback;
  };

  const json = (res: http.ServerResponse, status: number, payload: unknown): void => {
    res.writeHead(status, {
      "content-type": "application/json; charset=utf-8",
      "access-control-allow-origin": "*",
      "access-control-allow-headers": "content-type",
      "access-control-allow-methods": "GET,POST,OPTIONS",
      "cache-control": "no-store",
    });
    res.end(JSON.stringify(payload, null, 2));
  };

  const bodyJson = async <T>(req: http.IncomingMessage): Promise<T> => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(Buffer.from(chunk));
    return JSON.parse(Buffer.concat(chunks).toString("utf8")) as T;
  };

  const server = http.createServer(async (request, response) => {
    try {
      const url = new URL(request.url ?? "/", `http://127.0.0.1:${PORT}`);
      if (request.method === "OPTIONS") {
        json(response, 204, {});
        return;
      }

      if (request.method === "GET" && url.pathname === "/api/health") {
        json(response, 200, { ok: true, scenario: demoScenario.id, phase: state.phase });
        return;
      }
      if (request.method === "GET" && url.pathname === "/api/state") {
        json(response, 200, state);
        return;
      }
      if (request.method === "GET" && url.pathname.startsWith("/api/legal/")) {
        const unitId = decodeURIComponent(url.pathname.slice("/api/legal/".length));
        json(response, 200, { unitId, hexes: legalMoves(state, demoMap, unitId) });
        return;
      }
      if (request.method === "POST" && url.pathname === "/api/action") {
        const chunks: Buffer[] = [];
        for await (const chunk of request) chunks.push(Buffer.from(chunk));
        const action = JSON.parse(Buffer.concat(chunks).toString("utf8")) as GameAction;
        const result = apply(state, demoMap, action);
        state = result.state;
        json(response, 200, result);
        return;
      }

      // The main Phase 0 index uses this bridge. It keeps all VSAV counter art
      // locally while legality and movement remain owned by the rules engine.
      if (request.method === "GET" && url.pathname === "/api/main/health") {
        json(response, 200, mainHealth());
        return;
      }
      if (request.method === "GET" && url.pathname === "/api/main/scenarios") {
        const { summaries } = await discoverScenarios();
        json(response, 200, { scenarios: summaries });
        return;
      }
      if (request.method === "GET" && url.pathname === "/api/main/scenario") {
        const { byId } = await discoverScenarios();
        const entry = byId.get(mainState.scenarioId);
        if (!entry) {
          json(response, 404, { error: "SCENARIO_NOT_FOUND", message: `unknown scenario: ${mainState.scenarioId}` });
          return;
        }
        json(response, 200, { scenario: entry.summary });
        return;
      }
      if (request.method === "GET" && url.pathname === "/api/main/map") {
        json(response, 200, {
          map: mainMap,
          mapIds: mainMaps.map(map => map.id),
          titleId: mainState.titleId,
        });
        return;
      }
      if (request.method === "GET" && url.pathname === "/api/main/title") {
        json(response, 200, {
          titleId: mainState.titleId,
          title: mainBundle.title,
          rules: mainState.titleRules ?? null,
          assets: mainState.assets ?? mainBundle.title?.assets ?? null,
        });
        return;
      }
      if (request.method === "POST" && url.pathname === "/api/main/new") {
        const body = await bodyJson<{ scenarioId?: string }>(request);
        if (!body.scenarioId) {
          json(response, 404, { error: "SCENARIO_NOT_FOUND", message: `unknown scenario: ${body.scenarioId ?? ""}` });
          return;
        }
        const startedAt = Date.now();
        console.log(`[new] loading scenario ${body.scenarioId} ...`);
        let bundle: ScenarioBundle;
        try {
          bundle = await loadScenarioBundle(body.scenarioId);
        } catch (error) {
          console.error(`[new] ${body.scenarioId} failed:`, error);
          const code = error instanceof Error && "code" in error ? String((error as any).code) : "ENGINE_ERROR";
          json(response, 404, {
            error: code,
            message: error instanceof Error ? error.message : "无法加载剧本",
          });
          return;
        }
        const { summaries } = await discoverScenarios();
        mainBundle = bundle;
        mainScenario = bundle.scenario;
        mainMaps = bundle.maps;
        mainMap = bundle.map;
        mainState = createGame(mainScenario, mainMaps, bundle.title);
        console.log(
          `[new] ${body.scenarioId} ready in ${Date.now() - startedAt}ms`
          + ` (units=${mainState.units.length}, dumps=${mainState.supplyDumps.length})`,
        );
        json(response, 200, {
          ok: true,
          state: mainState,
          scenario: bundle.summary,
          scenarios: summaries,
          health: mainHealth(),
        });
        return;
      }
      if (request.method === "GET" && url.pathname === "/api/main/save") {
        json(response, 200, {
          version: 1,
          savedAt: new Date().toISOString(),
          scenarioId: mainState.scenarioId,
          scenarioTitle: mainScenario.title,
          titleId: mainState.titleId,
          mapIds: mainState.mapIds,
          state: mainState,
        });
        return;
      }
      if (request.method === "POST" && url.pathname === "/api/main/load") {
        const body = await bodyJson<{ state?: GameState }>(request);
        const loaded = body.state;
        if (!loaded || !Array.isArray(loaded.units) || !loaded.scenarioId || !loaded.mapId) {
          json(response, 400, { error: "INVALID_SAVE", message: "save is missing a game state" });
          return;
        }
        let bundle: ScenarioBundle;
        try {
          bundle = await loadScenarioBundle(loaded.scenarioId);
        } catch (error) {
          const code = error instanceof Error && "code" in error ? String((error as any).code) : "ENGINE_ERROR";
          json(response, 404, {
            error: code,
            message: error instanceof Error ? error.message : "无法加载存档对应的剧本",
          });
          return;
        }
        const savedMapIds = loaded.mapIds?.length ? loaded.mapIds : [loaded.mapId];
        const knownMapIds = new Set(bundle.maps.map(map => map.id));
        const missingMap = savedMapIds.find(id => !knownMapIds.has(id));
        if (missingMap) {
          json(response, 422, {
            error: "MAP_NOT_SUPPORTED",
            message: `save uses unsupported map ${missingMap}`,
          });
          return;
        }
        mainBundle = bundle;
        mainScenario = bundle.scenario;
        mainMaps = bundle.maps;
        mainMap = bundle.map;
        mainState = hydrateState(loaded, bundle);
        json(response, 200, {
          ok: true,
          state: mainState,
          scenario: bundle.summary,
          health: mainHealth(),
        });
        return;
      }
      if (request.method === "GET" && url.pathname === "/api/main/overstack") {
        json(response, 200, {
          stackLimit: mainState.stackLimit,
          hexes: overstackedHexes(mainState),
        });
        return;
      }
      if (request.method === "GET" && url.pathname === "/api/main/state") {
        json(response, 200, mainState);
        return;
      }
      if (request.method === "GET" && url.pathname === "/api/main/zoc") {
        const side = resolveSide(url.searchParams.get("side"));
        json(response, 200, { side, hexes: zocHexesExertedBy(mainState, side, mainMap) });
        return;
      }
      if (request.method === "GET" && url.pathname === "/api/main/air") {
        const side = resolveSide(url.searchParams.get("side"));
        const airbases = (mainState.airbases ?? []).map(base => {
          const aircraft = aircraftAtBase(mainState, base.hex, base.side);
          const serviced = (mainState.servicedAirbases ?? []).some(record =>
            record.hex === base.hex
            && record.turn === mainState.turn
            && record.phase === mainState.phase);
          return {
            ...base,
            serviceCapacity: base.airstrip ? 1 : base.level * 2,
            activeCap: base.airstrip ? 4 : 4 + base.level,
            activeCount: aircraft.filter(unit => unit.active).length,
            inactiveCount: aircraft.filter(unit => !unit.active).length,
            servicedThisPhase: serviced,
            aircraft,
          };
        });
        json(response, 200, {
          phase: mainState.phase,
          side,
          airbases,
          patrolZones: Object.fromEntries(mainState.sides.map(candidate => [
            candidate,
            patrolZonesForSide(mainState, mainMap, candidate),
          ])),
          trainbusting: mainState.trainbusting ?? [],
          missions: airMissionHistory(mainState),
          airHqs: mainState.units
            .filter(unit => unit.side === side && Boolean(unit.airHQCommand))
            .map(unit => ({
              id: unit.id,
              name: unit.name,
              hex: unit.hex,
              command: unit.airHQCommand,
              range: unit.airHQRange,
              dropAvailable: Boolean(unit.airHQDropAvailable),
              reorganizing: Boolean(unit.frontReorganizing),
              statusSinceTurn: unit.frontStatusSinceTurn ?? 0,
            })),
          airdropPlans: (mainState.airdropPlans ?? []).filter(plan => plan.side === side),
        });
        return;
      }
      if (request.method === "GET" && url.pathname === "/api/main/air-preview") {
        const unitIds = (url.searchParams.get("units") ?? "")
          .split(",")
          .map(value => value.trim())
          .filter(Boolean);
        const missionType = (url.searchParams.get("mission") ?? "strike") as AirMissionType;
        const targetHex = url.searchParams.get("target") ?? "";
        const cargoSpT = Number(url.searchParams.get("cargoSpT") ?? 0);
        const cargoUnitIds = (url.searchParams.get("cargoUnits") ?? "")
          .split(",")
          .map(value => value.trim())
          .filter(Boolean);
        const interceptor = url.searchParams.get("interceptor");
        const returnBaseHex = url.searchParams.get("returnBase") ?? undefined;
        const action: Extract<GameAction, { type: "AIR_MISSION" }> = {
          type: "AIR_MISSION",
          missionType,
          unitIds,
          targetHex,
          cargoSpT: Number.isFinite(cargoSpT) ? cargoSpT : 0,
          cargoUnitIds,
          returnBaseHex,
        };
        if (interceptor === "null") action.interceptorUnitId = null;
        else if (interceptor && interceptor !== "auto") action.interceptorUnitId = interceptor;
        json(response, 200, airMissionPreview(mainState, mainMap, action));
        return;
      }
      if (request.method === "GET" && url.pathname === "/api/main/supply") {
        const side = resolveSide(url.searchParams.get("side"));
        json(response, 200, calculateSupplyForSide(mainState, mainMap, side));
        return;
      }
      if (request.method === "GET" && url.pathname === "/api/main/supply-range") {
        const side = resolveSide(url.searchParams.get("side"));
        json(response, 200, supplyCoverageForSide(mainState, mainMap, side));
        return;
      }
      if (request.method === "GET" && url.pathname === "/api/main/fuel-status") {
        const side = resolveSide(url.searchParams.get("side"));
        json(response, 200, fuelStatusForSide(mainState, mainMap, side));
        return;
      }
      if (request.method === "GET" && url.pathname === "/api/main/fuel-quote") {
        const unitIds = (url.searchParams.get("units") ?? "")
          .split(",")
          .map(value => value.trim())
          .filter(Boolean);
        json(response, 200, fuelQuoteForUnits(mainState, mainMap, unitIds));
        return;
      }
      if (request.method === "GET" && url.pathname === "/api/main/formation-fuel-quote") {
        const markerId = url.searchParams.get("marker") ?? "";
        json(response, 200, formationFuelQuote(mainState, mainMap, markerId));
        return;
      }
      if (request.method === "GET" && url.pathname === "/api/main/rail") {
        const side = resolveSide(url.searchParams.get("side"));
        json(response, 200, railNetworkForSide(mainState, mainMap, side));
        return;
      }
      if (request.method === "GET" && url.pathname === "/api/main/supply-options") {
        const unitIds = (url.searchParams.get("units") ?? "")
          .split(",")
          .map(value => value.trim())
          .filter(Boolean);
        json(response, 200, supplyOptionsForUnits(mainState, mainMap, unitIds));
        return;
      }
      if (request.method === "GET" && url.pathname === "/api/main/combat-supply") {
        const attackerUnitIds = (url.searchParams.get("attackers") ?? "")
          .split(",")
          .map(value => value.trim())
          .filter(Boolean);
        const defenderHex = url.searchParams.get("defender") ?? "";
        json(response, 200, combatSupplyPreview(mainState, mainMap, attackerUnitIds, defenderHex));
        return;
      }
      if (request.method === "GET" && url.pathname === "/api/main/combat-choice-preview") {
        const combatId = url.searchParams.get("combat") ?? "";
        const side = url.searchParams.get("side") === "defender" ? "defender" : "attacker";
        const lossCount = Number(url.searchParams.get("loss") ?? 0);
        const lossUnitIds = (url.searchParams.get("units") ?? "")
          .split(",")
          .map(value => value.trim())
          .filter(Boolean);
        json(response, 200, combatChoicePreview(
          mainState,
          mainMap,
          combatId,
          side,
          Number.isFinite(lossCount) ? lossCount : 0,
          lossUnitIds,
        ));
        return;
      }
      if (request.method === "GET" && url.pathname === "/api/main/barrage-preview") {
        const unitIds = (url.searchParams.get("units") ?? "")
          .split(",")
          .map(value => value.trim())
          .filter(Boolean);
        const targetHex = url.searchParams.get("target") ?? "";
        const requestedType = url.searchParams.get("targetType");
        const targetType = requestedType === "airbase" || requestedType === "port"
          ? requestedType
          : "combat";
        json(response, 200, barragePreview(mainState, mainMap, unitIds, targetHex, targetType));
        return;
      }
      if (request.method === "GET" && url.pathname === "/api/main/combats") {
        json(response, 200, {
          phase: mainState.phase,
          side: mainState.currentSide,
          combats: mainState.combats,
          pendingCombat: mainState.pendingCombat ?? null,
        });
        return;
      }
      if (request.method === "GET" && url.pathname.startsWith("/api/main/combat-targets/")) {
        const unitId = decodeURIComponent(url.pathname.slice("/api/main/combat-targets/".length));
        json(response, 200, { unitId, targets: combatTargets(mainState, mainMap, unitId) });
        return;
      }
      if (request.method === "POST" && url.pathname === "/api/main/combats/declare-auto") {
        const candidates = combatCandidates(mainState, mainMap);
        const events = [];
        const skipped: Array<{ defenderHex: string; code: string; message: string }> = [];
        for (const candidate of candidates) {
          try {
            const result = apply(mainState, mainMap, {
              type: "DECLARE_COMBAT",
              attackerUnitIds: candidate.attackerUnitIds,
              defenderHex: candidate.defenderHex,
            });
            mainState = result.state;
            events.push(...result.events);
          } catch (error) {
            skipped.push({
              defenderHex: candidate.defenderHex,
              code: error instanceof Error && "code" in error ? String((error as any).code) : "ENGINE_ERROR",
              message: error instanceof Error ? error.message : "Unknown engine error",
            });
          }
        }
        json(response, 200, { state: mainState, events, declared: candidates.length - skipped.length, skipped });
        return;
      }
      if (request.method === "POST" && url.pathname === "/api/main/combats/resolve-auto") {
        const events = [];
        let resolved = 0;
        // Resolve one at a time; later declarations may see units removed by
        // earlier resolutions. The engine owns every legality check and die roll.
        while (mainState.combats.some(combat => combat.status === "declared")) {
          const combat = mainState.combats.find(candidate => candidate.status === "declared")!;
          const result = apply(mainState, mainMap, { type: "RESOLVE_COMBAT", combatId: combat.id });
          mainState = result.state;
          events.push(...result.events);
          resolved += 1;
        }
        json(response, 200, { state: mainState, events, resolved });
        return;
      }
      if (request.method === "GET" && url.pathname.startsWith("/api/main/legal/")) {
        const unitId = decodeURIComponent(url.pathname.slice("/api/main/legal/".length));
        json(response, 200, { unitId, hexes: legalMoves(mainState, mainMap, unitId) });
        return;
      }
      if (request.method === "GET" && url.pathname === "/api/main/reachable") {
        const unitIds = (url.searchParams.get("units") ?? "").split(",").map(value => value.trim()).filter(Boolean);
        const hexes = reachableHexes(mainState, mainMap, unitIds);
        let overrunTargets: string[] = [];
        if (unitIds.length > 0) {
          const moving = unitIds.map(unitId => mainState.units.find(unit => unit.id === unitId)).filter(Boolean);
          const budget = Math.min(...moving.map(unit => unit!.remainingMA));
          const origin = moving[0]?.hex;
          if (origin && budget >= 3) {
            const approach = reachableHexes(mainState, mainMap, unitIds, { ignoreRoads: true });
            const stagingCost = new Map(approach.map(entry => [entry.hex, entry.cost]));
            stagingCost.set(origin, 0);
            const enemyHexes = [...new Set(mainState.units
              .filter(unit => unit.side !== mainState.currentSide && unit.hex)
              .map(unit => unit.hex!))];
            overrunTargets = enemyHexes.filter(hex => {
              const adjacentCosts = adjacentHexes(mainMap, hex)
                .map(neighbor => stagingCost.get(neighbor))
                .filter((cost): cost is number => cost !== undefined);
              return adjacentCosts.length > 0 && Math.min(...adjacentCosts) + 3 <= budget;
            });
          }
        }
        json(response, 200, { unitIds, hexes, overrunTargets });
        return;
      }
      if (request.method === "POST" && url.pathname === "/api/main/action") {
        const chunks: Buffer[] = [];
        for await (const chunk of request) chunks.push(Buffer.from(chunk));
        const action = JSON.parse(Buffer.concat(chunks).toString("utf8")) as GameAction;
        const result = apply(mainState, mainMap, action);
        mainState = result.state;
        json(response, 200, result);
        return;
      }

      if (url.pathname === "/") {
        response.writeHead(302, { location: "/web/index.html" });
        response.end();
        return;
      }
      if (
        (request.method === "GET" || request.method === "HEAD")
        && !url.pathname.startsWith("/api/")
        && await serveStaticFile(request, response, url.pathname)
      ) {
        return;
      }

      json(response, 404, { error: "not_found", path: url.pathname });
    } catch (error) {
      console.error("[engine] request failed:", error);
      const code = error instanceof Error && "code" in error ? String((error as any).code) : "ENGINE_ERROR";
      const message = error instanceof Error ? error.message : "Unknown engine error";
      json(response, 422, { error: code, message });
    }
  });

  server.listen(PORT, "127.0.0.1", () => {
    console.log(`autoOCS engine API listening on http://127.0.0.1:${PORT}`);
    console.log(`web app: http://127.0.0.1:${PORT}/web/index.html`);
    console.log(`demo scenario: ${demoScenario.id}; phase: ${state.phase}; units: ${state.units.length}`);
    console.log(`main index bridge: ${mainState.scenarioId}; phase: ${mainState.phase}; units: ${mainState.units.length}`);
  });
}

await main();
