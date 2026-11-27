import type {
  AssetConfig,
  ResolvedTitleRules,
  Side,
  TitleDefinition,
  TitleRules,
  UnitMode,
} from "../types.ts";

const ALL_MODES: UnitMode[] = ["combat", "movement", "reserve", "strategic"];

function sideNumber(
  value: number | Partial<Record<Side, number>> | undefined,
  sides: Side[],
  fallback = 0,
): Record<Side, number> {
  return Object.fromEntries(sides.map(side => [
    side,
    typeof value === "number" ? value : (value?.[side] ?? fallback),
  ]));
}

const GENERIC: TitleRules = {
  id: "generic-ocs",
  air: {
    enabled: true,
    commandRequired: false,
    airHqRange: 0,
    airHqStandoff: 0,
    airHqMoveTownsOnly: false,
    airArmyCooperation: false,
    airHqSupplyDrop: { enabled: false },
    frontStatus: { enabled: false },
  },
  weather: {
    flight: {
      dice: 2,
      byGround: {},
      limitedPhases: ["movement"],
      limitedForbidsHipShoot: true,
    },
    ground: {
      zeroMA: [],
      noConstruction: [],
      airRefitHalf: [],
    },
  },
  combat: {
    antiTank: true,
    defenderTerrainChoice: true,
    flakByNationality: null,
    mountainArBonus: 0,
    multiStepBarrageScaling: false,
    artilleryDefenseFromRe: false,
  },
  transport: { displacementChoice: false },
  unitModes: ALL_MODES,
};

/**
 * Built-in title presets. New titles should ship `data/titles/<id>/title.json`
 * and be passed to `createGame`; this table only keeps the current TTW
 * scenarios working without forcing every caller to load a title file.
 */
const PRESETS: Record<string, TitleRules> = {
  ttw: {
    id: "ttw",
    air: {
      enabled: true,
      commandRequired: true,
      airHqRange: { axis: 60, soviet: 15 },
      airHqStandoff: { axis: 10, soviet: 5 },
      airHqMoveTownsOnly: true,
      lowAltitudeSides: ["axis"],
      airdropSides: ["soviet"],
      airdropDrmBySide: { soviet: -2 },
      airArmyCooperation: true,
      airHqSupplyDrop: {
        enabled: true,
        sides: ["axis"],
        spAtAirbase: 2,
        spElsewhere: 1,
      },
      frontStatus: {
        enabled: true,
        sides: ["soviet"],
        phase: "reinforcement",
        minTurns: 3,
      },
    },
    weather: {
      flight: {
        dice: 2,
        byGround: {
          dry: { normal: [2, 9], limited: [10, 11], noFlight: [12, 12] },
          mud: { normal: [2, 7], limited: [8, 9], noFlight: [10, 12] },
          freeze: { normal: [2, 4], limited: [5, 8], noFlight: [9, 12] },
          thaw: { noFlight: [2, 12] },
        },
        limitedPhases: ["movement"],
        limitedForbidsHipShoot: true,
      },
      ground: {
        zeroMA: ["thaw"],
        noConstruction: ["mud"],
        airRefitHalf: ["mud", "freeze"],
      },
    },
    combat: {
      antiTank: true,
      defenderTerrainChoice: true,
      flakByNationality: { German: 1, Soviet: 2 },
      mountainArBonus: 1,
      multiStepBarrageScaling: true,
      artilleryDefenseFromRe: true,
    },
    transport: { displacementChoice: true },
    optionalRules: {},
    unitModes: ALL_MODES,
  },
};

const OPTIONAL_KEYS = [
  "proportionalCombat",
  "independentUnits",
  "longRangeMissions",
  "baseTransferLimit",
  "attackEmptyHex",
  "reactionBarrage",
  "supplyCaches",
  "bigForts",
  "smallPorts",
  "fortDowngradeOnCapture",
  "nightPort",
  "strategicStackLimit",
  "strategicDirectDraw",
  "airTransportTerrainDrm",
] as const;

function mergeAir(base: TitleRules["air"], layer: TitleRules["air"]): TitleRules["air"] {
  if (!base && !layer) return undefined;
  return {
    ...(base ?? {}),
    ...(layer ?? {}),
    airHqSupplyDrop: layer?.airHqSupplyDrop
      ? { ...(base?.airHqSupplyDrop ?? {}), ...layer.airHqSupplyDrop }
      : base?.airHqSupplyDrop,
    frontStatus: layer?.frontStatus
      ? { ...(base?.frontStatus ?? {}), ...layer.frontStatus }
      : base?.frontStatus,
  };
}

function mergeRules(base: TitleRules, layer?: TitleRules): TitleRules {
  if (!layer) return base;
  return {
    ...base,
    ...layer,
    air: mergeAir(base.air, layer.air),
    weather: layer.weather
      ? {
        flight: layer.weather.flight
          ? { ...(base.weather?.flight ?? {}), ...layer.weather.flight }
          : base.weather?.flight,
        ground: layer.weather.ground
          ? { ...(base.weather?.ground ?? {}), ...layer.weather.ground }
          : base.weather?.ground,
      }
      : base.weather,
    combat: { ...(base.combat ?? {}), ...(layer.combat ?? {}) },
    transport: { ...(base.transport ?? {}), ...(layer.transport ?? {}) },
    optionalRules: { ...(base.optionalRules ?? {}), ...(layer.optionalRules ?? {}) },
    unitModes: layer.unitModes ?? base.unitModes,
  };
}

export function resolveTitleRules(
  titleId: string | undefined,
  sides: Side[],
  title?: TitleDefinition | null,
  scenarioRules?: TitleRules,
): ResolvedTitleRules {
  const preset = PRESETS[titleId ?? ""] ?? GENERIC;
  let merged = mergeRules(preset, title?.rules);
  merged = mergeRules(merged, scenarioRules);
  const air = merged.air ?? {};
  const supplyDrop = air.airHqSupplyDrop ?? {};
  const frontStatus = air.frontStatus ?? {};
  const weather = merged.weather ?? {};
  const flight = weather.flight ?? {};
  const ground = weather.ground ?? {};

  return {
    id: title?.id ?? titleId ?? merged.id ?? "generic-ocs",
    air: {
      enabled: air.enabled ?? true,
      commandRequired: air.commandRequired ?? false,
      airHqRange: sideNumber(air.airHqRange, sides, 0),
      airHqStandoff: sideNumber(air.airHqStandoff, sides, 0),
      airHqMoveTownsOnly: air.airHqMoveTownsOnly ?? false,
      lowAltitudeSides: air.lowAltitudeSides ?? null,
      airdropSides: air.airdropSides ?? null,
      airdropDrmBySide: sideNumber(air.airdropDrmBySide, sides, 0),
      airArmyCooperation: air.airArmyCooperation ?? false,
      airHqSupplyDrop: {
        enabled: supplyDrop.enabled ?? false,
        sides: supplyDrop.sides ?? null,
        spAtAirbase: supplyDrop.spAtAirbase ?? 2,
        spElsewhere: supplyDrop.spElsewhere ?? 1,
      },
      frontStatus: {
        enabled: frontStatus.enabled ?? false,
        sides: frontStatus.sides ?? null,
        phase: frontStatus.phase ?? "reinforcement",
        minTurns: frontStatus.minTurns ?? 3,
      },
    },
    combat: {
      antiTank: merged.combat?.antiTank ?? true,
      defenderTerrainChoice: merged.combat?.defenderTerrainChoice ?? true,
      flakByNationality: merged.combat?.flakByNationality ?? null,
      mountainArBonus: merged.combat?.mountainArBonus ?? 0,
      multiStepBarrageScaling: merged.combat?.multiStepBarrageScaling ?? false,
      artilleryDefenseFromRe: merged.combat?.artilleryDefenseFromRe ?? false,
    },
    weather: {
      flight: {
        dice: flight.dice ?? 2,
        byGround: flight.byGround ?? {},
        limitedPhases: flight.limitedPhases ?? ["movement"],
        limitedForbidsHipShoot: flight.limitedForbidsHipShoot ?? true,
      },
      ground: {
        zeroMA: ground.zeroMA ?? [],
        noConstruction: ground.noConstruction ?? [],
        airRefitHalf: ground.airRefitHalf ?? [],
      },
    },
    transport: {
      displacementChoice: merged.transport?.displacementChoice ?? false,
    },
    optionalRules: Object.fromEntries(OPTIONAL_KEYS.map(key => [
      key,
      merged.optionalRules?.[key] ?? false,
    ])) as Required<import("../types.ts").OptionalRuleSet>,
    unitModes: merged.unitModes ?? ALL_MODES,
  };
}

export function sideAllowed(sides: Side[] | null, side: Side): boolean {
  return sides === null || sides.includes(side);
}

/**
 * Presentation assets follow the same layering as rules: title defaults, then
 * scenario overrides. Keeping this merge in the engine means every client
 * (web now, other front ends later) resolves counter scans identically.
 */
export function resolveAssets(
  title?: TitleDefinition | null,
  scenarioAssets?: AssetConfig,
): AssetConfig | undefined {
  const base = title?.assets;
  if (!base && !scenarioAssets) return undefined;
  const merged: AssetConfig = {
    ...(base ?? {}),
    ...(scenarioAssets ?? {}),
  };
  if (base?.unitImages || scenarioAssets?.unitImages) {
    merged.unitImages = {
      ...(base?.unitImages ?? {}),
      ...(scenarioAssets?.unitImages ?? {}),
    };
  }
  if (base?.stepLoss || scenarioAssets?.stepLoss) {
    merged.stepLoss = {
      ...(base?.stepLoss ?? {}),
      ...(scenarioAssets?.stepLoss ?? {}),
      ...(base?.stepLoss?.bySide || scenarioAssets?.stepLoss?.bySide
        ? {
          bySide: {
            ...(base?.stepLoss?.bySide ?? {}),
            ...(scenarioAssets?.stepLoss?.bySide ?? {}),
          },
        }
        : {}),
    };
  }
  if (base?.markers || scenarioAssets?.markers) {
    merged.markers = {
      ...(base?.markers ?? {}),
      ...(scenarioAssets?.markers ?? {}),
    };
  }
  if (base?.supplyFace || scenarioAssets?.supplyFace) {
    merged.supplyFace = {
      ...(base?.supplyFace ?? {}),
      ...(scenarioAssets?.supplyFace ?? {}),
    };
  }
  return merged;
}
