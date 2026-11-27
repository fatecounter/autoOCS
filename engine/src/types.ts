/**
 * OCS is a two-sided game, but the side ids are not fixed across titles or
 * scenarios. Core rules must never branch on the literal "soviet"/"axis"
 * strings; use `GameState.sides` and `oppositeSide()` instead.
 */
export type Side = string;

export interface SideDefinition {
  id: Side;
  name: string;
  /** Initial order when initiative is not used. Lower numbers go first. */
  order?: number;
  color?: string;
  /** Optional title-specific coalition/army tags. */
  tags?: string[];
}

export type UnitMode = "combat" | "movement" | "reserve" | "strategic";

export type UnitClass = "ground" | "air" | "naval" | "marker";

export type UnitType =
  | "infantry"
  | "mech"
  | "armor"
  | "paratroop"
  | "cavalry"
  | "ski"
  | "static"
  | "security"
  | "artillery"
  | "rocket"
  | "engineer"
  | "transport"
  | "headquarters"
  | "formation"
  | "aircraft"
  | "naval"
  | "glider";

export type AircraftClass = "fighter" | "tacticalBomber" | "strategicBomber" | "transport";

export type AirMissionType =
  | "strike"
  | "hipShoot"
  | "sweep"
  | "intercept"
  | "trainbusting"
  | "transport"
  | "drop"
  | "transfer";

export type MovementType = "leg" | "track" | "truck";

/** Nationality is a data tag; titles may add any value. */
export type Nationality = string;

/**
 * Terrain is a data tag. Core rules only require that the tag exists in the
 * map's TEC; titles may add their own terrain names without code changes.
 */
export type TerrainType = string;

export type WeatherGround = "dry" | "freeze" | "mud" | "thaw";

/** OCS 14.1f / TTW 1.8 flight condition derived from the weather table. */
export type FlightWeather = "normal" | "limited" | "noFlight";

export type TecCost = number | "P" | "All" | "OT";

export interface TecMovementRow {
  dry: Partial<Record<MovementType, TecCost>> | "OT";
  freeze: Partial<Record<MovementType, TecCost>> | "OT";
  mud: Partial<Record<MovementType, TecCost>> | "OT";
  /** Titles without a separate thaw column use the mud costs. */
  thaw?: Partial<Record<MovementType, TecCost>> | "OT";
}

export interface TecCombatRow {
  class: "open" | "close" | "veryClose" | "extremelyClose" | "OT";
  armor: number;
  mech: number;
  other: number;
  armorAttackerOnly?: boolean;
  mechAttackerOnly?: boolean;
  otherAttackerOnly?: boolean;
}

export interface TecDefinition {
  movement: Record<string, TecMovementRow>;
  combat: Record<string, TecCombatRow>;
}

export type Phase =
  | "supply"
  | "reinforcement"
  | "reaction"
  | "movement"
  | "combat"
  | "exploit"
  | "end";

/**
 * Title-level rule switches. These are resolved into `GameState.titleRules`
 * once, so rule modules never need to branch on a title or side literal.
 */
export interface AirTitleRules {
  enabled?: boolean;
  /** Require an on-map air HQ for strike/sweep/train-busting missions. */
  commandRequired?: boolean;
  /** Fallback command radius when a unit has no printed `airHQRange`. */
  airHqRange?: number | Partial<Record<Side, number>>;
  /** Minimum distance from supplied enemy ground units for air HQ markers. */
  airHqStandoff?: number | Partial<Record<Side, number>>;
  /** Air HQ markers may stop only in towns or friendly airbases. */
  airHqMoveTownsOnly?: boolean;
  /** Sides allowed to fly low-altitude strafing missions. Omit for all. */
  lowAltitudeSides?: Side[];
  /** Sides allowed to perform combat-unit airdrops. Omit for all. */
  airdropSides?: Side[];
  /** Apply the D6 drop-success DRM listed by side. */
  airdropDrmBySide?: Partial<Record<Side, number>>;
  /** Aircraft of different air armies may not cooperate on one mission. */
  airArmyCooperation?: boolean;
  /** One-time air-HQ supply drop, in SP. */
  airHqSupplyDrop?: {
    enabled?: boolean;
    sides?: Side[];
    spAtAirbase?: number;
    spElsewhere?: number;
  };
  /** Front/HQ reorganisation status window. */
  frontStatus?: {
    enabled?: boolean;
    sides?: Side[];
    phase?: Phase;
    minTurns?: number;
  };
}

export type FlightRollBand = {
  normal?: [number, number];
  limited?: [number, number];
  noFlight?: [number, number];
};

/**
 * Weather effects are data, not code. TTW separates the ground condition
 * (one die) from the flight condition (two dice); other titles may omit the
 * flight table and always fly in normal conditions.
 */
export interface WeatherTitleRules {
  flight?: {
    dice?: 1 | 2;
    /** Bands keyed by the current ground condition. */
    byGround?: Partial<Record<WeatherGround, FlightRollBand>>;
    /** Phases in which a "Limited" flight condition allows missions. */
    limitedPhases?: Phase[];
    /** A "Limited" condition forbids low-altitude strafing (TTW 1.8). */
    limitedForbidsHipShoot?: boolean;
  };
  ground?: {
    /** Ground movement allowance is zero (rail movement still allowed). */
    zeroMA?: WeatherGround[];
    /** Construction/repair actions are prohibited. */
    noConstruction?: WeatherGround[];
    /** Aircraft refit capacity is halved. */
    airRefitHalf?: WeatherGround[];
  };
}

export interface CombatTitleRules {
  /** OCS 9.4e armour/mech anti-tank downgrade. */
  antiTank?: boolean;
  /** Defender may choose a hex/hexside for each attack (OCS 9.4b/c). */
  defenderTerrainChoice?: boolean;
  /**
   * TTW 1.6a: flak/AA units add a printed DRM instead of using their combat
   * value. The map is keyed by counter nationality.
   */
  flakByNationality?: Record<string, number> | null;
  /** TTW 4.4: mountain units gain AR in mountain terrain. */
  mountainArBonus?: number;
  /** TTW 1.6d: barrage strength scales with the current steps of a division. */
  multiStepBarrageScaling?: boolean;
  /** TTW 1.6d: multi-step artillery divisions defend at their current RE. */
  artilleryDefenseFromRe?: boolean;
}

export interface TransportTitleRules {
  /** OCS 9.14c: the owning player chooses where a displaced remainder goes. */
  displacementChoice?: boolean;
}

/** OCS 21.0 optional rules. Every switch is off unless a title/scenario enables it. */
export interface OptionalRuleSet {
  /** 21.2 proportional combat values for multi-step units. */
  proportionalCombat?: boolean;
  /** 21.3 independent units pay double combat supply when attacking alone. */
  independentUnits?: boolean;
  /** 21.4 long-range missions lose 1 air combat and shift barrage one column. */
  longRangeMissions?: boolean;
  /** 21.5 limit how many transferring fighters remain active at a base. */
  baseTransferLimit?: boolean;
  /** 21.8 attacks may be made against empty hexes. */
  attackEmptyHex?: boolean;
  /** 21.9a artillery may barrage in the Reaction Phase without being Reserve. */
  reactionBarrage?: boolean;
  /** 21.10 supply-cache counters may replace SP for barrage/food. */
  supplyCaches?: boolean;
  /** 21.11a only engineers may upgrade a fort above level 1. */
  bigForts?: boolean;
  /** 21.11b small-port repair cost equals the damaged capacity. */
  smallPorts?: boolean;
  /** 21.11c a captured counter fort loses one level. */
  fortDowngradeOnCapture?: boolean;
  /** 21.12b ports inside enemy ZOC may still ship at x4 capacity cost. */
  nightPort?: boolean;
  /** 21.12c at most 3 RE of strategic-mode units per hex. */
  strategicStackLimit?: boolean;
  /** 21.12d strategic-mode units must end movement in direct-draw supply. */
  strategicDirectDraw?: boolean;
  /** 21.12e terrain DRM for air transport. */
  airTransportTerrainDrm?: boolean;
}

export interface TitleRules {
  id?: string;
  air?: AirTitleRules;
  weather?: WeatherTitleRules;
  combat?: CombatTitleRules;
  transport?: TransportTitleRules;
  optionalRules?: OptionalRuleSet;
  /** Unit modes that are legal in this title. */
  unitModes?: UnitMode[];
}

export interface ResolvedTitleRules {
  id: string;
  air: Required<Omit<AirTitleRules, "airHqRange" | "airHqStandoff" | "airdropDrmBySide" | "airHqSupplyDrop" | "frontStatus">> & {
    airHqRange: Record<Side, number>;
    airHqStandoff: Record<Side, number>;
    airdropDrmBySide: Record<Side, number>;
    lowAltitudeSides: Side[] | null;
    airdropSides: Side[] | null;
    airHqSupplyDrop: {
      enabled: boolean;
      sides: Side[] | null;
      spAtAirbase: number;
      spElsewhere: number;
    };
    frontStatus: {
      enabled: boolean;
      sides: Side[] | null;
      phase: Phase;
      minTurns: number;
    };
  };
  combat: {
    antiTank: boolean;
    defenderTerrainChoice: boolean;
    flakByNationality: Record<string, number> | null;
    mountainArBonus: number;
    multiStepBarrageScaling: boolean;
    artilleryDefenseFromRe: boolean;
  };
  weather: {
    flight: {
      dice: 1 | 2;
      byGround: Partial<Record<WeatherGround, FlightRollBand>>;
      limitedPhases: Phase[];
      limitedForbidsHipShoot: boolean;
    };
    ground: {
      zeroMA: WeatherGround[];
      noConstruction: WeatherGround[];
      airRefitHalf: WeatherGround[];
    };
  };
  transport: {
    displacementChoice: boolean;
  };
  optionalRules: Required<OptionalRuleSet>;
  unitModes: UnitMode[];
}

/** Optional title package loaded by the server/scenario kit. */
export interface TitleDefinition {
  id: string;
  name: string;
  rulesetId?: string;
  rules?: TitleRules;
  sideLabels?: Record<Side, string>;
  /** Artwork/marker lookup shared by every scenario in this title. */
  assets?: AssetConfig;
}

/**
 * Presentation data is deliberately kept out of rules code. A title (or an
 * individual scenario) may point at its own counter scans, marker images and
 * step-loss artwork; the web client only needs these resolved paths.
 */
export interface AssetConfig {
  /** Prefix for counter scans, relative to the web client. */
  unitImageRoot?: string;
  /** Suffix used for the movement/back face of a counter image. */
  backFaceSuffix?: string;
  /** Optional per-image overrides keyed by the file name stored on a unit. */
  unitImages?: Record<string, string>;
  /** Step-loss marker artwork. */
  stepLoss?: {
    root?: string;
    /** Supports {level}, {side} and {suffix} placeholders. */
    pattern?: string;
    bySide?: Record<Side, string>;
  };
  /** Status/mode marker artwork. Values may be a string or a per-side map. */
  markers?: Record<string, string | Partial<Record<Side, string>>>;
  /** SP/transport counter faces. Supports {n} and {t} placeholders. */
  supplyFace?: {
    root?: string;
    pattern?: string;
  };
}

export type HexId = string;

export interface HexDefinition {
  terrain: TerrainType[];
  roads?: string[];
  rail?: boolean;
  /** Coastal port; a rail port also qualifies as an OCS 13.3c rail station. */
  port?: boolean;
  /** Printed SP capacity of a port (OCS 19.0); used for damage in barrage. */
  portCapacity?: number;
  /** Printed or scenario airbase (OCS 15.0). */
  airbase?: { level: number; side?: Side; name?: string };
  fort?: number;
  vp?: number;
  river?: Record<HexId, "minor" | "major" | "dnepr">;
  roadEdges?: HexId[];
  railEdges?: HexId[];
}

export interface SheetGridDefinition {
  /** Sheet letter/prefix used in hex ids. */
  sheet: string;
  /** Offset added to the sheet-local column to form the global column. */
  columnOffset: number;
  /** Offset added to the sheet-local row (see `rowInvert`). */
  rowOffset: number;
  /** If true, globalRow = rowOffset - sheetRow; otherwise rowOffset + sheetRow. */
  rowInvert?: boolean;
  minColumn: number;
  maxColumn: number;
  minRow: number;
  maxRow: number;
}

export interface MapGridDefinition {
  sheet: string;
  dx: number;
  dy: number;
  originX: number;
  originY: number;
  bounds: { x1: number; y1: number; x2: number; y2: number };
  minColumn: number;
  maxColumn: number;
  minRow: number;
  maxRow: number;
  /** Optional multi-sheet calibration; defaults to the legacy D-sheet model. */
  sheets?: Record<string, SheetGridDefinition>;
}

export interface MapDefinition {
  id: string;
  title: string;
  image?: string;
  /** Placement of this sheet's artwork on a composed multi-sheet board. */
  offsetX?: number;
  offsetY?: number;
  /** Optional per-sheet artwork for large multi-sheet games. */
  images?: MapImageDefinition[];
  width: number;
  height: number;
  orientation: "flat-top" | "pointy-top";
  /** Offset parity for the selected orientation; defaults to odd. */
  stagger?: "odd" | "even";
  grid: MapGridDefinition;
  hexes: Record<HexId, HexDefinition>;
  /** Printed seam ids that share one physical cell with a canonical hex. */
  hexAliases?: Record<HexId, HexId>;
  tec?: TecDefinition;
  /** Optional title/scenario metadata; rules must not rely on map ids. */
  titleId?: string;
  sheets?: string[];
}

export interface MapImageDefinition {
  /** Sheet id when this image is one map sheet; omitted for a composite image. */
  sheet?: string;
  src: string;
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface UnitTemplate {
  id: string;
  name: string;
  side: Side;
  /** Counter scan file name/relative path supplied by the title assets. */
  image?: string;
  /** Optional explicit back-face scan; otherwise `backFaceSuffix` applies. */
  backImage?: string;
  type: UnitType;
  /** Ground/air/naval/marker classification. Defaults from `type`. */
  unitClass?: UnitClass;
  attack: number;
  defense: number;
  movementAllowance: number;
  steps: number;
  /** Provisional OCS Action Rating until per-counter values are imported. */
  actionRating?: number;
  /** Phase 2 stacking size in RE. */
  stackPoints: number;
  nationality?: Nationality;
  movementType?: MovementType;
  /** Printed move-mode face MA; when present, faces drive MA instead of halving. */
  moveModeMA?: number;
  moveModeMovementType?: MovementType;
  /** Printed move-mode face combat strength. */
  moveModeAttack?: number;
  moveModeDefense?: number;
  re?: number;
  symbol?: string;
  formation?: string;
  barrage?: number;
  barrageRange?: number;
  throwRange?: number;
  transportPoints?: number;
  /** OCS 13.8a engineer-capable HQ (can create a rail station in its hex). */
  engineer?: boolean;
  /** OCS 13.3g railroad repair unit (may convert rail gauge). */
  railRepair?: boolean;
  /** OCS 12.7 supply extender link (transport points on their extender face). */
  supplyExtender?: boolean;
  /** MP reach of an extender link; defaults to 5. */
  extenderRange?: number;
  /** OCS 14.0 aircraft data. */
  aircraftClass?: AircraftClass;
  airCombat?: number;
  airCombatParenthesized?: boolean;
  /** Printed values on the damaged/steps-lost face. */
  airCombatBack?: number;
  airBarrageBack?: number;
  airBarrage?: number;
  airRange?: number;
  airTransportCapacity?: number;
  lowAltitudeCapable?: boolean;
  tankBuster?: boolean;
  strategicBomber?: boolean;
  /** OCS 14.10a: may be air-dropped (units with a parachute symbol). */
  airdropCapable?: boolean;
  /** OCS 14.10b: a combat-unit drop plan exists for this unit. */
  airdropPlanned?: boolean;
  /** OCS 14.4 flak value printed on the counter. */
  flak?: number;
  /**
   * TTW 2.2b/3.2b air headquarters marker. `airHQCommand` names the air army
   * (for example "5th Air Army" or "Luftflotte 4").
   */
  airHQCommand?: string;
  /** Maximum mission distance from this air HQ (60 Axis / 15 Soviet). */
  airHQRange?: number;
  /** TTW 2.2b: the Axis air HQ may fly one 2SP supply drop per game. */
  airHQDropAvailable?: boolean;
  /** TTW 3.2b air-army assignment; empty/undefined means independent air. */
  airArmy?: string;
  /** TTW 3.3d: a reorganizing front may not sweep or fire on the tables. */
  frontReorganizing?: boolean;
  /** Turn when the current front status was adopted (3.3e three-turn rule). */
  frontStatusSinceTurn?: number;
  /** OCS 9.4e anti-tank effect; title data supplies the exact rating. */
  antiTank?: number | "light" | "heavy";
  /** TTW air-HQ minimum distance from supplied enemy ground units. */
  airHQStandoff?: number;
}

export interface UnitSetup {
  unitId: string;
  templateId: string;
  hex: HexId | null;
  mode: UnitMode;
  /** Steps already lost when the scenario begins (VSAV step-loss markers). */
  stepLosses?: number;
  /** Aircraft may begin inactive (OCS 14.1a). */
  active?: boolean;
  /** OCS 14.10b: combat-unit air drop has been pre-planned. */
  airdropPlanned?: boolean;
}

export interface ReinforcementDefinition {
  id: string;
  side: Side;
  /** First turn the group is eligible to arrive. */
  turn: number;
  units: UnitSetup[];
  /** Supply dumps arriving with this group (OCS 13.6/12.1). */
  supplies?: ReinforcementSupply[];
  /** Fixed arrival hex; alternative to `entry`. */
  hex?: HexId | null;
  /** Off-board entry area id. */
  entry?: string;
  /** Units may be held until this turn even after the group arrives. */
  releaseTurn?: number;
  /**
   * Variable arrival (OCS 13.6): roll `dice` (default 2d6); on a result at
   * least `on`, the group arrives now, otherwise it is delayed `delay` turns.
   */
  variable?: { on: number; delay: number; dice?: 1 | 2 };
  notes?: string;
}

export interface ReinforcementSupply {
  id?: string;
  sp: number;
  name?: string;
}

export interface ReplacementPool {
  side: Side;
  repl: number;
  pax?: number;
  eq?: number;
}

export interface ReplacementUnitDefinition {
  side: Side;
  templateId: string;
  cost: number;
  type?: "repl" | "pax" | "eq";
}

export interface BreakdownDefinition {
  parentTemplateId: string;
  childTemplateIds: string[];
}

export interface ObjectiveDefinition {
  /** Stable key used for once-only scoring; defaults to the first hex. */
  id?: string;
  hex: HexId;
  /** Additional hexes belonging to the same objective (city area). */
  hexes?: HexId[];
  vp: number;
  name?: string;
  /** If set, only this side can score the objective. */
  side?: Side;
  /** Award VP once and keep it even if the objective is later lost. */
  once?: boolean;
}

export interface VictoryCondition {
  side: Side;
  type: "vp" | "vpAtMost" | "objectives" | "suddenDeath";
  /** VP side being tested; defaults to `side`. */
  subject?: Side;
  /** `final` conditions are evaluated only after the scenario's last turn. */
  timing?: "any" | "final";
  /** VP threshold for `vp`, or objective count for `objectives`. */
  target?: number;
  byTurn?: number;
  hexes?: HexId[];
}

export interface ScenarioVictory {
  objectives?: ObjectiveDefinition[];
  conditions?: VictoryCondition[];
}

export interface OffboardArea {
  id: string;
  name: string;
  side?: Side;
  entryHexes?: HexId[];
}

export interface WeatherTableEntry {
  fromTurn?: number;
  toTurn?: number;
  /** Inclusive 2d6 range for this row; omit for a fixed weather turn. */
  roll?: [number, number];
  weather: WeatherGround;
  drm?: number;
}

export interface WeatherTable {
  dice?: 1 | 2;
  entries: WeatherTableEntry[];
}

export interface SupplyDumpDefinition {
  id: string;
  side: Side;
  hex: HexId;
  /** Printed SP value; 1 SP = 4T. */
  sp: number;
  kind?: "dump" | "railhead" | "truck";
  name?: string;
}

export interface AirbaseDefinition {
  hex: HexId;
  side: Side;
  level: number;
  name?: string;
}

export interface ScenarioDefinition {
  /** Version of the scenario/title data schema. */
  schemaVersion?: number;
  id: string;
  title: string;
  description?: string;
  titleId?: string;
  rulesetId?: string;
  mapId: string;
  /** Additional map ids for multi-sheet/large scenarios. */
  mapIds?: string[];
  /** Static counter-art catalogue under web/data for the browser client. */
  webUnits?: string;
  firstSide: Side;
  startTurn: number;
  /** Last game turn; exceeding it ends the campaign. */
  lastTurn?: number;
  /** Optional side definitions; defaults to the keys of `supplySources`. */
  sides?: SideDefinition[];
  /** Optional phase sequence; defaults to the OCS 4.3 seven-phase order. */
  phaseSequence?: Phase[];
  /** First phase of a side turn; defaults to the first phase in the sequence. */
  startPhase?: Phase;
  templates: UnitTemplate[];
  setup: UnitSetup[];
  supplySources: Record<Side, HexId[]>;
  supplyRange: number;
  /** OCS 12.6: fixed MP budget (legacy) or full network trace. */
  supplyModel?: "budget" | "network";
  /**
   * OCS 12.6a rail sources: map-edge rail hexes and scenario railheads.
   * These are supply sources, not merely rail-network seeds.
   */
  railSources?: Record<Side, HexId[]>;
  /**
   * Initial OCS 13.3h rail control. Stations in this list can be used by the
   * side when they are connected to one of its rail sources.
   */
  railControl?: Record<Side, HexId[]>;
  /**
   * OCS 13.3f rail gauges. A side may use rail only in hexes whose gauge
   * matches `bySide[side]`; unspecified hexes use `default`. Omitting the
   * whole block keeps all rail compatible (legacy scenarios).
   */
  railGauge?: {
    default?: string;
    bySide?: Partial<Record<Side, string>>;
    hexes?: Record<HexId, string>;
  };
  /** Supply-line MP budget for rail sources/stations; defaults to supplyRange. */
  railSupplyRange?: number;
  /** OCS 12.1 on-map supply points. */
  supplyDumps?: SupplyDumpDefinition[];
  /** Direct-draw radius in truck MP (OCS 12.3a); defaults to 5. */
  directDrawRange?: number;
  /** OCS general default is 10 RE per hex. */
  stackLimit?: number;
  /** Permit a historical setup to start above the stacking limit. */
  allowInitialOverstack?: boolean;
  /** OCS 15.0 airbases placed by the scenario. */
  airbases?: AirbaseDefinition[];
  /** OCS 9.14e/16.0: ownership of printed or scenario forts. */
  fortControl?: Record<HexId, Side>;
  /** OCS 9.14h/19.0: ownership of port facilities. */
  portControl?: Record<HexId, Side>;
  /** Campaign weather table (OCS 17.0). */
  weatherTable?: WeatherTable;
  /** If true, roll initiative at the start of each game turn. */
  initiative?: boolean;
  /** OCS 13.6 reinforcement schedule. */
  reinforcements?: ReinforcementDefinition[];
  /** OCS 13.5 replacement pools. */
  replacementPools?: Record<Side, ReplacementPool>;
  /** Units that may be rebuilt from the replacement pools. */
  replacementUnits?: ReplacementUnitDefinition[];
  /** OCS 20.0 breakdown/merge definitions. */
  breakdowns?: BreakdownDefinition[];
  /** VP objectives and victory conditions. */
  victory?: ScenarioVictory;
  /** Off-board areas and entry points. */
  offboardAreas?: OffboardArea[];
  /** OCS 13.3 rail transport capacity per side per turn, in RE. */
  railCapacity?: Record<Side, number>;
  /** OCS 12.10 internal stocks, in T-equivalents. */
  internalStocks?: Record<Side, number>;
  /** Title rule overrides; merged over the title/default profile. */
  rules?: TitleRules;
  /** Scenario-specific artwork overrides, merged over the title assets. */
  assets?: AssetConfig;
}

export interface UnitInstance {
  id: string;
  templateId: string;
  name: string;
  side: Side;
  image?: string;
  backImage?: string;
  type: UnitType;
  unitClass: UnitClass;
  attack: number;
  defense: number;
  movementAllowance: number;
  remainingMA: number;
  steps: number;
  stepLosses: number;
  actionRating: number;
  stackPoints: number;
  nationality?: Nationality;
  movementType?: MovementType;
  moveModeMA?: number;
  moveModeMovementType?: MovementType;
  moveModeAttack?: number;
  moveModeDefense?: number;
  formation?: string;
  /** OCS 10.0 artillery barrage strength and range in hexes. */
  barrage?: number;
  barrageRange?: number;
  throwRange?: number;
  transportPoints?: number;
  mode: UnitMode;
  disrupted: boolean;
  /** True once the unit has spent MP / retreated / advanced this turn. */
  moved: boolean;
  /** Truck-MP unit stopped by an uncancelled enemy ZOC this phase. */
  zocStopped: boolean;
  hex: HexId | null;
  supplied: boolean;
  supplySourceId: string | null;
  /** How the current supplied state was obtained. */
  supplyMethod?: "line" | "sp" | null;
  /** OCS 12.5: track/truck units must be fueled before spending MP. */
  fueled: boolean;
  fuelSourceId: string | null;
  fuelMethod?: "single" | "hq" | "formation" | null;
  /** OCS 13.7: formation markers follow one unit of their formation. */
  formationAnchorUnitId?: string | null;
  /** Face saved when the unit adopts Reserve mode (OCS 5.7a). */
  reserveFace?: "combat" | "movement" | null;
  /** A Reserve marker was released in the Reaction or Exploitation phase. */
  releasedReserve?: boolean;
  /** OCS 5.9: Exploitation marker gained as a combat result. */
  exploitMode?: boolean;
  engineer?: boolean;
  /** OCS 13.3g railroad repair unit. */
  railRepair?: boolean;
  /** OCS 12.7 supply extender face. */
  supplyExtender?: boolean;
  extenderRange?: number;
  /** Aircraft (OCS 14.0). */
  aircraftClass?: AircraftClass;
  airCombat?: number;
  airCombatParenthesized?: boolean;
  airCombatBack?: number;
  airBarrageBack?: number;
  airBarrage?: number;
  airRange?: number;
  airTransportCapacity?: number;
  lowAltitudeCapable?: boolean;
  tankBuster?: boolean;
  strategicBomber?: boolean;
  airdropCapable?: boolean;
  airdropPlanned?: boolean;
  flak?: number;
  airHQCommand?: string;
  airHQRange?: number;
  airHQDropAvailable?: boolean;
  airArmy?: string;
  frontReorganizing?: boolean;
  frontStatusSinceTurn?: number;
  /** Active aircraft may fly; inactive aircraft need servicing (14.1a). */
  active?: boolean;
  /** Friendly airbase the aircraft is based at. */
  baseHex?: HexId | null;
  /** Mission being flown this phase, if any. */
  missionType?: AirMissionType | null;
  /** OCS 9.4e anti-tank effect. */
  antiTank?: number | "light" | "heavy";
  /** TTW air-HQ standoff distance. */
  airHQStandoff?: number;
  /** OCS 12.10 internal-stock marker; cleared by spending SP in the supply phase. */
  internalStock?: "low" | "exhausted" | null;
  /** Ground transport points currently carrying these unit ids. */
  cargoUnitIds?: string[];
  /** Transport unit carrying this unit, if any. */
  carriedBy?: string | null;
  /** OCS 13.2: supply tonnage loaded on this transport-point unit. */
  cargoSpT?: number;
}

export interface SupplyAllocation {
  dumpId: string;
  t: number;
}

export interface SupplyDump {
  id: string;
  side: Side;
  hex: HexId;
  /** Remaining supply in T; 1 SP = 4T. */
  t: number;
  kind: "dump" | "railhead" | "truck";
  name?: string;
}

export type CombatTerrainClass = "open" | "close" | "veryClose" | "extremelyClose";

export interface Airbase {
  hex: HexId;
  side: Side;
  level: number;
  name?: string;
  /** Airstrips are level 0 for service/stacking but count as a base (15.2). */
  airstrip?: boolean;
}

export interface TrainbustingMarker {
  hex: HexId;
  /** Side that flew the mission; the marker is removed in that side's enemy cleanup. */
  owner: Side;
  turn: number;
}

export interface AirCombatRound {
  attackerUnitId: string;
  defenderUnitId: string;
  roll: number;
  drm: number;
  result: "attackerAborts" | "bothAbort" | "defenderAborts" | "none";
  lossDie: number;
  lossUnitId: string | null;
}

export interface AirMissionRecord {
  id: string;
  side: Side;
  type: AirMissionType;
  unitIds: string[];
  targetHex: HexId;
  baseHexes: HexId[];
  turn: number;
  phase: Phase;
  airCombat: AirCombatRound[];
  flakRoll: number | null;
  flakModifier: number;
  flakLossUnitId: string | null;
  interceptedBy?: string | null;
  interceptionWon?: boolean | null;
  barrageStrength: number;
  barrageColumn: string | null;
  barrageRoll: number | null;
  barrageResult: string | null;
  trainbustingPlaced: boolean;
  transportT: number;
  dropUnitIds: string[];
  aborted: boolean;
  notes: string[];
}

/**
 * OCS 14.10b/c air-drop plan. A combat-unit drop needs a written plan made at
 * least two turns ahead; it may later be delayed or cancelled.
 */
export interface AirdropPlan {
  id: string;
  side: Side;
  unitId: string;
  targetHex: HexId;
  plannedTurn: number;
  dropTurn: number;
  status: "planned" | "completed" | "cancelled";
  history: Array<{ turn: number; action: "planned" | "delayed" | "cancelled" }>;
}

export interface CombatDeclaration {
  id: string;
  attackerUnitIds: string[];
  defenderHex: HexId;
  attackerHexes: HexId[];
  attackerStrength: number;
  defenderStrength: number;
  terrainClass: CombatTerrainClass;
  /** Terrain hex/hexside chosen by the defender for this combat (OCS 9.4b/c). */
  terrainHex?: HexId;
  /** Terrain chosen for each attacking stack, keyed by source hex (OCS 9.4b). */
  attackerTerrainHexes?: Record<HexId, HexId>;
  status: "declared" | "resolved";
  kind?: "regular" | "overrun";
  phase: Phase;
  side: Side;
  /** Combat supply actually paid when the combat was declared/resolved. */
  attackerCombatSupplyT?: number;
  defenderCombatSupplyT?: number;
  attackerCombatSupplyDumpId?: string | null;
  defenderCombatSupplyDumpId?: string | null;
  attackerCombatSupplyDumpIds?: string[];
  defenderCombatSupplyDumpIds?: string[];
  attackerCombatSupplyAllocations?: SupplyAllocation[];
  defenderCombatSupplyAllocations?: SupplyAllocation[];
  attackerHasCombatSupply?: boolean;
  defenderHasCombatSupply?: boolean;
  /** OCS 9.12f: retreats may not pass through hexes occupied when combat began. */
  enemyHexesAtStart?: HexId[];
  /**
   * Same list from the defender's point of view. `enemyHexesAtStart` holds the
   * defender's hexes (enemy of the attacker); a defender retreat must instead
   * treat the attacker's start hexes as forbidden.
   */
  defenderEnemyHexesAtStart?: HexId[];
  /** OCS 9.13: exploit result is granted only after attacker options are known. */
  exploitEligibleUnitIds?: string[];
  exploitRating?: number | null;
  attackerRetreated?: boolean;
}

export interface RetreatPath {
  hex: HexId;
  path: HexId[];
}

export interface PendingCombat {
  combatId: string;
  stage: "options" | "advance";
  defenderHex: HexId;
  attackerUnitIds: string[];
  defenderUnitIds: string[];
  rawResult: string;
  attackerOptions: number;
  defenderOptions: number;
  attackerCanLoss: boolean;
  defenderCanLoss: boolean;
  attackerRetreats: RetreatPath[];
  defenderRetreats: RetreatPath[];
  /** OCS 9.12c: independent destination sets for each retreating unit. */
  attackerUnitRetreats?: Record<string, RetreatPath[]>;
  defenderUnitRetreats?: Record<string, RetreatPath[]>;
  advanceAvailable: boolean;
  autoAdvance: boolean;
  /** Living attackers that may advance into the now-empty defender hex. */
  advanceEligibleUnitIds?: string[];
}

/** OCS 12.8e: a unit that successfully broke out returns as a reinforcement. */
export interface BreakoutReturn {
  unitId: string;
  templateId: string;
  side: Side;
  /** Game turn in which the unit re-enters as a reinforcement. */
  returnTurn: number;
  stepLosses: number;
  /** Entry hex; normally a friendly supply source nearest the breakout hex. */
  hex: HexId;
  breakoutHex: HexId;
}

/** OCS 12.7: one connected supply-extender link in the current trace. */
export interface SupplyExtenderLink {
  unitId: string;
  hex: HexId;
  side: Side;
  movementType: MovementType;
  range: number;
}

/** One resolved artillery barrage (OCS 10.0). Used for once-per-phase limits. */
export interface BarrageRecord {
  id: string;
  side: Side;
  turn: number;
  phase: Phase;
  unitIds: string[];
  targetHex: HexId;
  strength: number;
  column: string;
  columnIndex: number;
  roll: number;
  result: string;
  spotter: boolean;
  shift: number;
  supplyCostT: number;
  supplyDumpId: string | null;
  supplyDumpIds?: string[];
  /** OCS 10.0d target type selected for a mixed-target hex. */
  targetType?: "combat" | "airbase" | "port";
}

/** OCS 9.14c: a displaced transport remainder waits for its owner's hex choice. */
export interface PendingTransportDisplacement {
  id: string;
  unitId: string;
  side: Side;
  fromHex: HexId;
  maxDistance: number;
  candidates: HexId[];
}

/**
 * OCS 13.6: a due reinforcement group waits for its owner to click one of its
 * legal entry hexes. Keeping the setup here means the group is not placed by
 * the engine until the player makes that choice.
 */
export interface PendingReinforcement {
  id: string;
  reinforcementId: string;
  kind: "schedule" | "breakout";
  side: Side;
  turn: number;
  units: UnitSetup[];
  supplies?: ReinforcementSupply[];
  candidateHexes: HexId[];
}

export interface GameState {
  scenarioId: string;
  titleId?: string;
  titleName?: string;
  rulesetId?: string;
  mapId: string;
  mapIds?: string[];
  firstSide: Side;
  /** Ordered side ids for this scenario. Always exactly two for OCS. */
  sides: Side[];
  /** Human-readable side names supplied by the scenario/title. */
  sideLabels?: Record<Side, string>;
  /** Side colours supplied by the scenario definition. */
  sideColors?: Record<Side, string | undefined>;
  /** Resolved counter/marker artwork paths for this game. */
  assets?: AssetConfig;
  turn: number;
  lastTurn?: number;
  /** Side whose player turn this is; Reaction swaps currentSide temporarily. */
  turnSide: Side;
  /** Sides that have completed their player turn in the current game turn. */
  turnSidesPlayed?: Side[];
  currentSide: Side;
  phase: Phase;
  /** Phase order used by this scenario/title. */
  phaseSequence: Phase[];
  stackLimit: number;
  units: UnitInstance[];
  combats: CombatDeclaration[];
  eventLog: GameEvent[];
  supplySources: Record<Side, HexId[]>;
  supplyRange: number;
  supplyModel?: "budget" | "network";
  railSources: Record<Side, HexId[]>;
  railControl: Record<Side, HexId[]>;
  railSupplyRange: number;
  supplyDumps: SupplyDump[];
  directDrawRange: number;
  rngSeed: number;
  rngCalls: number;
  /** Completed supply phases; the scenario's opening supply phase is pre-game. */
  supplyPhasesCompleted: number;
  weather?: WeatherGround;
  /** TTW 1.8 flight condition; distinct from the ground condition. */
  flightWeather?: FlightWeather;
  weatherTable?: WeatherTable;
  initiativeEnabled?: boolean;
  initiativeSide?: Side | null;
  initiativeRoll?: { [side: string]: number };
  pendingCombat?: PendingCombat | null;
  pendingTransportDisplacements?: PendingTransportDisplacement[];
  pendingReinforcements?: PendingReinforcement[];
  barrages?: BarrageRecord[];
  airbases?: Airbase[];
  trainbusting?: TrainbustingMarker[];
  airMissions?: AirMissionRecord[];
  /** OCS 21.5: transfer-and-remain-active uses per airbase per turn. */
  airTransferActive?: Array<{ hex: HexId; turn: number; count: number }>;
  /** Unit positions when the current phase began (OCS 8.1a). */
  phaseStartHexes?: Record<string, HexId | null>;
  /** Air-transport tonnage unloaded at each base during one movement phase (OCS 14.9f/15.0c). */
  airUnloadByBase?: Array<{ hex: HexId; side: Side; turn: number; phase: Phase; t: number }>;
  /** One service per airbase per aircraft-refit/supply phase (OCS 15.1a). */
  servicedAirbases?: Array<{ hex: HexId; turn: number; phase: Phase }>;
  /** One airbase construction/upgrade per hex per turn (OCS 15.3). */
  airbaseBuilds?: Array<{ hex: HexId; turn: number; side: Side }>;
  /** OCS 14.10b/c scheduled combat-unit air drops. */
  airdropPlans?: AirdropPlan[];
  /** TTW 2.2b one-time Axis air-HQ supply drops. */
  airHQDrops?: Array<{ hqUnitId: string; side: Side; hex: HexId; sp: number; turn: number }>;
  /** OCS 12.8e breakout units waiting to return as reinforcements. */
  breakoutReturns?: BreakoutReturn[];
  /** OCS 13.3f current gauge of each rail hex. */
  railGauge?: {
    default: string;
    bySide: Record<Side, string>;
    hexes: Record<HexId, string>;
  };
  /** OCS 13.3g rail conversions performed this phase. */
  railRepairs?: Array<{
    hex: HexId;
    turn: number;
    phase: Phase;
    side: Side;
    unitId: string;
  }>;
  /** OCS 15.4 airbase reductions performed this phase. */
  airbaseReductions?: Array<{
    hex: HexId;
    turn: number;
    phase: Phase;
    side: Side;
    unitId: string;
  }>;
  /** OCS 19.0b cumulative port damage (0-4). */
  portDamage?: Record<HexId, number>;
  /** OCS 12.11a one dump-destruction attempt per friendly movement segment. */
  dumpDestructionAttempts?: Array<{
    dumpId: string;
    turn: number;
    phase: Phase;
    side: Side;
  }>;
  /** OCS 12.7 extender links resolved during the last supply trace. */
  supplyExtenders?: SupplyExtenderLink[];
  /** Campaign template registry, used by rebuild/breakdown actions. */
  unitTemplates?: Record<string, UnitTemplate>;
  /** Pending/arrived OCS 13.6 reinforcements. */
  reinforcements?: ReinforcementDefinition[];
  arrivedReinforcementIds?: string[];
  /** OCS 13.5 replacement resources and rebuildable units. */
  replacementPools?: Record<Side, ReplacementPool>;
  replacementUnits?: ReplacementUnitDefinition[];
  /** OCS 20.0 breakdown definitions. */
  breakdowns?: BreakdownDefinition[];
  /** Units destroyed during the game, retained for rebuild/VP history. */
  destroyedUnits?: Array<{ unit: UnitInstance; turn: number; side: Side; reason: string }>;
  /** OCS 13.3 rail transport capacity and usage this turn. */
  railCapacity?: Record<Side, number>;
  railUsed?: Record<Side, number>;
  /** OCS 12.10 internal stocks, in T-equivalents. */
  internalStocks?: Record<Side, number>;
  /** Resolved title switches; rules read this instead of `titleId`. */
  titleRules?: ResolvedTitleRules;
  /** Scenario VP objectives and current control. */
  objectives?: ObjectiveDefinition[];
  vpControl?: Record<HexId, Side>;
  /** Objectives already scored under a once-only rule. */
  scoredObjectives?: Record<string, Side>;
  vp?: Record<Side, number>;
  victoryConditions?: VictoryCondition[];
  offboardAreas?: OffboardArea[];
  /** Built/printed fort levels, keyed by canonical hex. */
  fortLevels?: Record<HexId, number>;
  /** OCS 9.14e/16.0: current fort ownership, keyed by canonical hex. */
  fortControl?: Record<HexId, Side>;
  /** OCS 9.14h/19.0: current port ownership, keyed by canonical hex. */
  portControl?: Record<HexId, Side>;
  /** OCS 16.0b/c one construction/demolition task per engineer per turn. */
  fortProjects?: Array<{
    hex: HexId;
    turn: number;
    side: Side;
    unitId: string;
    action: "build" | "demolish";
  }>;
  /** OCS 19.0d: one repair point per port per phase. */
  portRepairProjects?: Array<{
    hex: HexId;
    turn: number;
    phase: Phase;
    side: Side;
    unitId: string;
  }>;
  gameOver?: { winner: Side | null; reason: string; turn: number } | null;
}

export type GameEvent =
  | { type: "GAME_CREATED"; scenarioId: string; turn: number; side: Side }
  | { type: "PHASE_START"; side: Side; phase: Phase }
  | { type: "SUPPLY_CALCULATED"; side: Side; supplied: string[]; unsupplied: string[] }
  | {
      type: "SUPPLY_EATEN";
      side: Side;
      hex: HexId;
      unitIds: string[];
      dumpId: string;
      re: number;
      costT: number;
      remainingT: number;
    }
  | {
      type: "SUPPLY_DUMP_EMPTY";
      side: Side;
      dumpId: string;
      hex: HexId;
    }
  | {
      type: "COMBAT_SUPPLY_PAID";
      combatId: string;
      side: Side;
      role: "attacker" | "defender";
      dumpId: string;
      hex: HexId;
      costT: number;
      remainingT: number;
      unitIds: string[];
    }
  | {
      type: "INTERNAL_STOCK_USED";
      side: Side;
      role: "attacker" | "defender";
      combatId: string;
      unitIds: string[];
      levels: Record<string, "low" | "exhausted">;
      costT: number;
    }
  | {
      type: "INTERNAL_STOCK_RECOVERED";
      side: Side;
      unitId: string;
      hex: HexId;
      costT: number;
    }
  | {
      type: "FUEL_SUPPLY_PAID";
      side: Side;
      role: "unit" | "hq" | "formation";
      unitIds: string[];
      dumpId: string;
      hex: HexId;
      costT: number;
      remainingT: number;
    }
  | {
      type: "UNIT_FUELED";
      side: Side;
      unitIds: string[];
      method: "single" | "hq" | "formation";
      sourceId: string | null;
    }
  | {
      type: "HQ_FUELED";
      side: Side;
      unitId: string;
      costT: number;
      sourceId: string | null;
    }
  | {
      type: "FORMATION_FUELED";
      side: Side;
      markerId: string;
      formation: string;
      unitIds: string[];
      skippedUnitIds: string[];
      dumpId: string;
      costT: number;
      remainingT: number;
      sourceId: string | null;
    }
  | {
      type: "SUPPLY_ATTRITION";
      side: Side;
      hex: HexId;
      dice: [number, number];
      drm: number;
      roll: number;
      column: number;
      row: number;
      loss: number | "all";
      unitIds: string[];
      lost: string[];
      removed: string[];
    }
  | { type: "MODE_CHANGED"; unitId: string; from: UnitMode; to: UnitMode }
  | {
      type: "HEX_RESERVED";
      hex: HexId;
      unitIds: string[];
      skipped: Array<{ unitId: string; reason: string }>;
    }
  | { type: "RESERVE_RELEASED"; side: Side; unitIds: string[]; phase: Phase; movementAllowance: number }
  | { type: "RESERVE_BROKEN"; side: Side; unitIds: string[]; combatId: string }
  | { type: "EXPLOIT_GAINED"; side: Side; combatId: string; unitIds: string[]; rating: number }
  | { type: "EXPLOIT_CLEARED"; side: Side; unitIds: string[] }
  | {
      type: "AIR_MISSION_DECLARED";
      missionId: string;
      side: Side;
      missionType: AirMissionType;
      unitIds: string[];
      targetHex: HexId;
    }
  | {
      type: "AIR_COMBAT_ROUND";
      missionId: string;
      round: AirCombatRound;
    }
  | {
      type: "FLAK_RESOLVED";
      missionId: string;
      targetHex: HexId;
      roll: number;
      modifier: number;
      lossUnitId: string | null;
    }
  | {
      type: "AIR_MISSION_RESOLVED";
      missionId: string;
      side: Side;
      missionType: AirMissionType;
      unitIds: string[];
      targetHex: HexId;
      result: string;
      aborted: boolean;
      trainbustingPlaced: boolean;
      transportT: number;
    }
  | {
      type: "AIRDROP_PLANNED";
      side: Side;
      planId: string;
      unitId: string;
      targetHex: HexId;
      dropTurn: number;
    }
  | { type: "AIRDROP_DELAYED"; side: Side; planId: string; dropTurn: number }
  | { type: "AIRDROP_CANCELLED"; side: Side; planId: string }
  | { type: "AIRDROP_COMPLETED"; side: Side; planId: string; unitId: string }
  | {
      type: "AIR_HQ_SUPPLY_DROPPED";
      side: Side;
      hqUnitId: string;
      hex: HexId;
      sp: number;
    }
  | { type: "FRONT_STATUS_CHANGED"; side: Side; hqUnitId: string; reorganizing: boolean }
    | {
        type: "AIR_INTERCEPTED";
        missionId: string;
        interceptorUnitId: string;
        survived: boolean;
      }
  | {
      type: "AIRCRAFT_STEP_LOSS";
      unitId: string;
      stepLosses: number;
      steps: number;
      reason: string;
    }
  | {
      type: "AIRCRAFT_SERVICED";
      side: Side;
      airbaseHex: HexId;
      unitIds: string[];
      capacity: number;
    }
  | {
      type: "AIRBASE_CAPTURED";
      hex: HexId;
      fromSide: Side;
      toSide: Side;
      damagedUnitIds: string[];
      displacedUnitIds: string[];
    }
  | {
      type: "TRAINBUSTING_PLACED";
      hex: HexId;
      owner: Side;
    }
  | { type: "MOVE_HEX"; unitId: string; from: HexId; to: HexId; cost: number; enteredZOC: boolean }
  | { type: "MOVE_PATH"; unitIds: string[]; from: HexId; to: HexId; path: HexId[]; costs: Record<string, number>; totalCosts: Record<string, number> }
  | { type: "OVERRUN_DECLARED"; combatId: string; attackerUnitIds: string[]; defenderHex: HexId; attackerStrength: number; defenderStrength: number; terrainClass: CombatTerrainClass }
  | { type: "OVERRUN_ADVANCE"; unitIds: string[]; from: HexId; to: HexId }
  | { type: "PHASE_ADVANCED"; side: Side; from: Phase; to: Phase }
  | { type: "TURN_ADVANCED"; fromTurn: number; toTurn: number; side: Side }
  | {
      type: "WEATHER_DETERMINED";
      turn: number;
      weather: WeatherGround;
      flightWeather?: FlightWeather;
      flightDice?: number[];
      dice: number[];
      drm: number;
    }
  | {
      type: "INITIATIVE_DETERMINED";
      turn: number;
      side: Side;
      rolls: Record<Side, number>;
    }
  | { type: "INITIATIVE_CHOSEN"; turn: number; side: Side }
  | {
      type: "REINFORCEMENT_ARRIVED";
      reinforcementId: string;
      side: Side;
      unitIds: string[];
      hex: HexId | null;
    }
  | {
      type: "REINFORCEMENT_ARRIVAL_REQUIRED";
      reinforcementId: string;
      pendingId: string;
      side: Side;
      unitIds: string[];
      supplySp?: number;
      candidateHexes: HexId[];
    }
  | {
      type: "REINFORCEMENT_PLACED";
      reinforcementId: string;
      pendingId: string;
      side: Side;
      unitIds: string[];
      supplyDumpIds?: string[];
      supplySp?: number;
      hex: HexId;
    }
  | {
      type: "REINFORCEMENT_DELAYED";
      reinforcementId: string;
      side: Side;
      untilTurn: number;
      roll: number;
    }
  | {
      type: "REPLACEMENT_BUILT";
      side: Side;
      unitId: string;
      templateId: string;
      hex: HexId;
      cost: number;
      pool: "repl" | "pax" | "eq";
    }
  | { type: "UNIT_SPLIT"; parentUnitId: string; childUnitIds: string[]; hex: HexId }
  | { type: "UNIT_MERGED"; childUnitIds: string[]; parentUnitId: string; hex: HexId }
  | {
      type: "TRANSPORT_LOADED";
      transportId: string;
      unitIds: string[];
      hex: HexId;
      capacity: number;
      used: number;
    }
  | {
      type: "TRANSPORT_SP_LOADED";
      transportId: string;
      hex: HexId;
      dumpId: string;
      t: number;
      cargoSpT: number;
      remainingT: number;
    }
  | { type: "TRANSPORT_UNLOADED"; transportId: string; unitIds: string[]; hex: HexId }
  | {
      type: "TRANSPORT_SP_UNLOADED";
      transportId: string;
      hex: HexId;
      t: number;
      dumpId: string;
      cargoSpT: number;
    }
  | { type: "TRANSPORT_MOVED"; transportId: string; unitIds: string[]; from: HexId; to: HexId }
  | {
      type: "TRANSPORT_CAPTURED";
      transportId: string;
      hex: HexId;
      fromSide: Side;
      toSide: Side;
      roll: number;
      percent: number;
      capturedPoints: number;
      displacedPoints: number;
      capturedCargoT: number;
      displacedCargoT: number;
      /** Null when the remainder was destroyed or no legal displacement existed. */
      displacedTo: HexId | null;
      /** Set when the owning player must choose the remainder's destination. */
      displacementPendingId?: string;
    }
  | {
      type: "TRANSPORT_DISPLACED";
      pendingId: string;
      transportId: string;
      side: Side;
      from: HexId;
      to: HexId;
    }
  | {
      type: "VP_UPDATED";
      side: Side;
      vp: number;
      control: Record<HexId, Side>;
    }
  | { type: "GAME_OVER"; winner: Side | null; reason: string; turn: number }
  | {
      type: "RAIL_TRANSPORT";
      side: Side;
      unitIds: string[];
      from: HexId;
      to: HexId;
      costRe: number;
      remainingCapacity: number;
    }
  | {
      type: "SUPPLY_DUMP_CAPTURED";
      dumpId: string;
      hex: HexId;
      fromSide: Side;
      toSide: Side;
      /** OCS 9.14b capture-table roll and the resulting tonnage. */
      roll?: number;
      percent?: number;
      capturedT?: number;
      destroyedT?: number;
    }
  | {
      type: "SUPPLY_DUMP_DESTROYED";
      dumpId: string;
      hex: HexId;
      side: Side;
      /** OCS 12.11a destruction roll and tonnage removed. */
      roll?: number;
      percent?: number;
      /** Tonnage selected for this attempt before applying the percentage. */
      attemptedT?: number;
      destroyedT?: number;
    }
  | {
      type: "RAIL_GAUGE_CHANGED";
      hex: HexId;
      side: Side;
      fromGauge: string;
      toGauge: string;
      unitId: string;
    }
  | {
      type: "AIRBASE_REDUCED";
      hex: HexId;
      side: Side;
      fromLevel: number;
      toLevel: number;
      unitId: string;
    }
  | {
      type: "AIRBASE_DAMAGED";
      hex: HexId;
      side: Side;
      fromLevel: number;
      toLevel: number;
      hits: number;
    }
  | {
      type: "PORT_DAMAGED";
      hex: HexId;
      side: Side;
      fromDamage: number;
      toDamage: number;
      capacity: number;
    }
  | {
      type: "PORT_REPAIRED";
      hex: HexId;
      side: Side;
      fromDamage: number;
      toDamage: number;
      costT: number;
      unitId: string;
    }
  | { type: "FORT_LEVEL_CHANGED"; hex: HexId; fromLevel: number; toLevel: number; side: Side }
  | {
      type: "FORT_CAPTURED";
      hex: HexId;
      fromSide: Side;
      toSide: Side;
      level: number;
      fromLevel?: number;
      toLevel?: number;
    }
  | { type: "PORT_CAPTURED"; hex: HexId; fromSide: Side; toSide: Side }
  | {
      type: "STRATEGIC_OVERSTACK";
      hex: HexId;
      side: Side;
      re: number;
      unitIds: string[];
    }
  | {
      type: "STRATEGIC_UNITS_DISCARDED";
      hex: HexId;
      side: Side;
      unitIds: string[];
    }
  | {
      type: "CONSTRUCTION_SUPPLY_PAID";
      side: Side;
      unitId: string;
      hex: HexId;
      dumpId: string;
      costT: number;
      remainingT: number;
      project: "fort" | "port";
    }
  | { type: "RULE_NOT_IMPLEMENTED"; rule: string; phase: Phase }
  | {
      type: "COMBAT_DECLARED";
      combatId: string;
      attackerUnitIds: string[];
      defenderHex: HexId;
      attackerStrength: number;
      defenderStrength: number;
      terrainClass: CombatTerrainClass;
    }
  | {
      type: "COMBAT_RESOLVED";
      combatId: string;
      rawResult: string;
      terrainClass: CombatTerrainClass;
      attackerStrength: number;
      defenderStrength: number;
      odds: number;
      column: string;
      surprise: "attacker" | "defender" | "none";
      combatRoll: number;
      drm: number;
      attackerOption: "loss" | "retreat" | "none" | "pending";
      defenderOption: "loss" | "retreat" | "none" | "pending";
      attackerLosses: string[];
      defenderLosses: string[];
    }
  | { type: "UNIT_STEP_LOSS"; unitId: string; stepLosses: number; steps: number; source: "combat" | "attrition" | "barrage" }
  | {
      type: "UNIT_REMOVED";
      unitId: string;
      hex: HexId;
      reason: "overstack" | "combat" | "attrition" | "barrage" | "breakout";
    }
  | {
      type: "BREAKOUT_RESOLVED";
      side: Side;
      unitId: string;
      hex: HexId;
      roll: number;
      success: boolean;
      returnTurn?: number;
    }
  | {
      type: "COMBAT_SUPPLY_DECLINED";
      side: Side;
      combatId: string;
      role: "attacker" | "defender";
    }
  | { type: "OVERSTACK_DISMISSED"; hex: HexId; removedUnitIds: string[]; pointsAfter: number }
  | { type: "COMBAT_CHOICE_REQUIRED"; combatId: string; stage: "options" | "advance"; attackerOptions: number; defenderOptions: number }
  | { type: "COMBAT_CHOICE_MADE"; combatId: string; attackerOption?: "loss" | "retreat"; defenderOption?: "loss" | "retreat" }
  | { type: "UNIT_RETREAT"; unitIds: string[]; from: HexId; to: HexId }
  | { type: "UNIT_ADVANCE"; unitIds: string[]; from: HexId; to: HexId }
  | {
      type: "UNIT_DISRUPTED";
      unitId: string;
      hex: HexId;
      reason: "retreat-zoc" | "retreat-distance" | "barrage" | "air" | "combat";
    }
  | { type: "UNIT_RECOVERED"; unitId: string; hex: HexId }
  | {
      type: "BARRAGE_RESOLVED";
      side: Side;
      unitIds: string[];
      targetHex: HexId;
      strength: number;
      column: string;
      columnIndex: number;
      roll: number;
      result: string;
      spotter: boolean;
      shift: number;
      dgUnitIds: string[];
      stepLosses: Array<{ unitId: string; stepLosses: number; steps: number }>;
      supplyCostT: number;
      supplyDumpId: string | null;
      supplyDumpIds?: string[];
      /** OCS 10.0d target type selected for a mixed-target hex. */
      targetType?: "combat" | "airbase" | "port";
    };

export type GameAction =
  | { type: "CHANGE_MODE"; unitId: string; mode: UnitMode }
  | { type: "RESERVE_HEX"; hex: HexId }
  | { type: "RELEASE_RESERVE"; unitIds: string[] }
  | { type: "MOVE_UNIT"; unitId: string; to: HexId }
  | { type: "MOVE_STACK"; unitIds: string[]; to: HexId }
  | {
      type: "OVERRUN";
      attackerUnitIds: string[];
      defenderHex: HexId;
      /** OCS 9.4b/c: defender-chosen terrain hex/hexside. */
      defenderTerrainHex?: HexId;
      /** OCS 9.4b: defender-chosen terrain for each attacking source hex. */
      attackerTerrainHexes?: Record<HexId, HexId>;
      attackerRatingUnitId?: string;
      defenderRatingUnitId?: string;
      attackerSupplyDumpId?: string;
      defenderSupplyDumpId?: string;
      attackerSupplyAllocations?: SupplyAllocation[];
      defenderSupplyAllocations?: SupplyAllocation[];
      attackerUseInternalStock?: boolean;
      defenderUseInternalStock?: boolean;
      /** OCS 12.4: the defender may decline combat supply before the dice. */
      defenderRefusesSupply?: boolean;
      dice?: { surprise?: [number, number]; shift?: number; combat?: [number, number] };
    }
  | { type: "DISMISS_OVERSTACK"; hex: HexId; unitIds: string[] }
  | {
      type: "DECLARE_COMBAT";
      attackerUnitIds: string[];
      defenderHex: HexId;
      defenderTerrainHex?: HexId;
      attackerTerrainHexes?: Record<HexId, HexId>;
      attackerSupplyDumpId?: string;
      defenderSupplyDumpId?: string;
      attackerSupplyAllocations?: SupplyAllocation[];
      defenderSupplyAllocations?: SupplyAllocation[];
      attackerUseInternalStock?: boolean;
      defenderUseInternalStock?: boolean;
      /** OCS 12.4: the defender may decline combat supply before the dice. */
      defenderRefusesSupply?: boolean;
    }
  | {
      type: "RESOLVE_COMBAT";
      combatId: string;
      attackerRatingUnitId?: string;
      defenderRatingUnitId?: string;
      /** Explicit dice are useful for tests/replay; normal play uses the deterministic engine RNG. */
      dice?: { surprise?: [number, number]; shift?: number; combat?: [number, number] };
    }
  | {
      type: "ATTACK";
      attackerUnitIds: string[];
      defenderHex: HexId;
      defenderTerrainHex?: HexId;
      attackerTerrainHexes?: Record<HexId, HexId>;
      attackerRatingUnitId?: string;
      defenderRatingUnitId?: string;
      attackerSupplyDumpId?: string;
      defenderSupplyDumpId?: string;
      attackerSupplyAllocations?: SupplyAllocation[];
      defenderSupplyAllocations?: SupplyAllocation[];
      attackerUseInternalStock?: boolean;
      defenderUseInternalStock?: boolean;
      /** OCS 12.4: the defender may decline combat supply before the dice. */
      defenderRefusesSupply?: boolean;
      dice?: { surprise?: [number, number]; shift?: number; combat?: [number, number] };
    }
  | { type: "EAT_SUPPLY"; unitIds: string[]; dumpId: string }
  | { type: "REFUEL_UNIT"; unitIds: string[]; allocations?: SupplyAllocation[] }
  | { type: "REFUEL_HQ"; hqUnitId: string; allocations?: SupplyAllocation[] }
  | { type: "REFUEL_FORMATION"; formationMarkerId: string }
  | { type: "SET_FORMATION_ANCHOR"; formationMarkerId: string; anchorUnitId: string }
  | {
      type: "BARRAGE";
      unitIds: string[];
      targetHex: HexId;
      /** OCS 10.0d: choose one class of target in a mixed-target hex. */
      targetType?: "combat" | "airbase" | "port";
      /** Optional explicit d6 (tests/replay); otherwise the engine RNG rolls. */
      roll?: number;
      /** Single dump paying the barrage combat supply (OCS 10.1b). */
      supplyDumpId?: string;
    }
  | {
      type: "COMBAT_CHOICE";
      combatId: string;
      attackerOption?: "loss" | "retreat";
      defenderOption?: "loss" | "retreat";
      /** Mixed optional result: number of option points taken as losses. */
      attackerLossCount?: number;
      defenderLossCount?: number;
      /** Preferred units to take the loss (OCS 9.11a). */
      attackerLossUnitIds?: string[];
      defenderLossUnitIds?: string[];
      attackerRetreatTo?: HexId;
      defenderRetreatTo?: HexId;
      /** OCS 9.12c: per-unit retreat destinations (unitId -> destination hex). */
      attackerUnitRetreats?: Record<string, HexId>;
      defenderUnitRetreats?: Record<string, HexId>;
      advance?: boolean;
      /** Units the player chose to advance; [] means nobody advances. */
      advanceUnitIds?: string[];
    }
  | {
      type: "AIR_MISSION";
      missionType: AirMissionType;
      unitIds: string[];
      targetHex: HexId;
      /** Base to return to; defaults to each aircraft's own base. */
      returnBaseHex?: HexId;
      /** Cargo for transport/drop missions. */
      cargoSpT?: number;
      cargoUnitIds?: string[];
      /**
       * Defender's interception choice. Omit/"auto" lets the engine pick the
       * best eligible fighter; null explicitly declines interception.
       */
      interceptorUnitId?: string | null;
      dice?: {
        airCombat?: Array<{ attacker: number; defender: number; loss: number }>;
        flak?: [number, number];
        barrage?: [number, number];
        transport?: number[];
        lossSelect?: number[];
      };
      /** Player order used to break W/S ties on the four-aircraft loss table. */
      lossPreference?: string[];
    }
  | {
      type: "SERVICE_AIRCRAFT";
      airbaseHex: HexId;
      unitIds?: string[];
    }
  | {
      type: "PLAN_AIRDROP";
      unitId: string;
      targetHex: HexId;
      /** Turn the drop will be executed; must be at least two turns ahead. */
      dropTurn?: number;
    }
  | { type: "DELAY_AIRDROP"; planId: string }
  | { type: "CANCEL_AIRDROP"; planId: string }
  | {
      type: "AIR_HQ_SUPPLY";
      hqUnitId: string;
      targetHex: HexId;
      /** 1SP outside an airbase, 2SP at an airbase (TTW 2.2b). */
      sp: number;
    }
  | { type: "SET_FRONT_STATUS"; hqUnitId: string; reorganizing: boolean }
  | {
      type: "BUILD_AIRSTRIP";
      hex: HexId;
    }
  | { type: "CHOOSE_INITIATIVE"; side: Side }
  | {
      type: "REBUILD_UNIT";
      templateId: string;
      unitId?: string;
      hex: HexId;
      pool?: "repl" | "pax" | "eq";
    }
  | { type: "SPLIT_UNIT"; unitId: string; childTemplateIds?: string[] }
  | { type: "MERGE_UNITS"; unitIds: string[]; parentTemplateId?: string }
  | {
      type: "LOAD_TRANSPORT";
      transportId: string;
      unitIds: string[];
      /** OCS 13.2: tonnage loaded from a dump in the transport's hex. */
      spT?: number;
      supplyDumpId?: string;
    }
  | {
      type: "UNLOAD_TRANSPORT";
      transportId: string;
      unitIds?: string[];
      spT?: number;
    }
  | { type: "MOVE_TRANSPORT"; transportId: string; to: HexId }
  | {
      type: "CHOOSE_TRANSPORT_DISPLACEMENT";
      pendingId: string;
      toHex: HexId;
    }
  | {
      type: "PLACE_REINFORCEMENT";
      pendingId: string;
      hex: HexId;
    }
  | {
      type: "RAIL_TRANSPORT";
      unitIds: string[];
      to: HexId;
    }
  | {
      type: "DESTROY_SUPPLY_DUMP";
      dumpId: string;
      /** Tonnage to attempt to destroy; defaults to the whole dump (12.11a). */
      t?: number;
      /** OCS 12.11a explicit d6 for replay/tests. */
      dice?: number;
    }
  | {
      type: "BUILD_FORT";
      hex: HexId;
      level?: number;
      unitId?: string;
      supplyDumpId?: string;
      supplyAllocations?: SupplyAllocation[];
    }
  | {
      type: "REPAIR_PORT";
      hex: HexId;
      unitId?: string;
      supplyDumpId?: string;
      supplyAllocations?: SupplyAllocation[];
    }
  | {
      type: "DEMOLISH_FORT";
      hex: HexId;
      unitId?: string;
    }
  | {
      type: "RAIL_REPAIR";
      unitId: string;
      /** Target rail hex; defaults to the unit's current hex. */
      hex?: HexId;
    }
  | {
      type: "DOWNGRADE_AIRBASE";
      hex: HexId;
      unitId?: string;
    }
  | {
      type: "BREAKOUT";
      unitId: string;
      /** Optional explicit d6 values for replay/tests: first success, then return delay. */
      dice?: [number] | [number, number];
    }
  | {
      type: "DISCARD_STRATEGIC_UNITS";
      hex: HexId;
      unitIds: string[];
    }
  | { type: "END_PHASE" };

export interface ActionResult {
  state: GameState;
  events: GameEvent[];
}

export class EngineError extends Error {
  readonly code: string;

  constructor(code: string, message: string) {
    super(message);
    this.name = "EngineError";
    this.code = code;
  }
}
