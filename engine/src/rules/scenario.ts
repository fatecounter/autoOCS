import type {
  MapDefinition,
  Phase,
  ScenarioDefinition,
  Side,
  UnitSetup,
  UnitTemplate,
} from "../types.ts";
import { EngineError } from "../types.ts";
import { canonicalHexId, canonicalMapHex } from "../hex-model.ts";
import { unitClassOf } from "./unit-values.ts";

const DEFAULT_PHASES: Phase[] = [
  "supply",
  "reinforcement",
  "reaction",
  "movement",
  "combat",
  "exploit",
  "end",
];

const ENGINEER_TEXT = /\bengineer\b|\bpionier\b|\bsapper\b|工兵|架桥/i;
const RAIL_REPAIR_TEXT = /(^|[^a-z])rr([^a-z]|$)|rail|railway|eisenbahn|铁道|铁路/i;
const EXTENDER_TEXT = /extender|supply extender|延补|延伸补给/i;
const AIRDROP_TEXT = /fallschirm|paratroop|airborne|伞降|空降/i;

function canonicalOrOriginal(
  hex: string,
  map?: MapDefinition,
): string {
  try {
    return map ? canonicalMapHex(map, hex) : canonicalHexId(hex);
  } catch {
    return hex;
  }
}

function normalizeSetup(setup: UnitSetup, map?: MapDefinition): UnitSetup {
  return {
    ...setup,
    hex: setup.hex === null ? null : canonicalOrOriginal(setup.hex, map),
    stepLosses: setup.stepLosses === undefined
      ? undefined
      : Math.max(0, Math.trunc(setup.stepLosses)),
  };
}

/**
 * Fill capability flags that are conventionally encoded on an OCS counter.
 * Scenario importers normally provide `symbol`/`name` but not every boolean,
 * so the core rules receive a consistent unit model regardless of the title.
 */
export function inferUnitCapabilities(template: UnitTemplate): UnitTemplate {
  const next = { ...template };
  const text = `${next.name ?? ""} ${next.symbol ?? ""}`;
  const engineeringSymbol = ENGINEER_TEXT.test(text) || next.symbol === "engineer";
  const railText = RAIL_REPAIR_TEXT.test(text);
  const engineer = next.engineer ?? (engineeringSymbol || next.type === "engineer" || railText);
  const railRepair = next.railRepair
    ?? (railText && (engineer || engineeringSymbol || next.type === "engineer"));

  next.unitClass = next.unitClass ?? unitClassOf(next.type);
  next.engineer = Boolean(engineer || railRepair);
  next.railRepair = Boolean(railRepair);
  next.airdropCapable = next.airdropCapable
    ?? (next.type === "paratroop" || next.symbol === "paratroop" || AIRDROP_TEXT.test(text));
  next.supplyExtender = next.supplyExtender ?? EXTENDER_TEXT.test(text);
  // Movement class is printed data, not a reliable consequence of unit type:
  // cavalry, ski, towed guns and leg infantry can all appear on the same OCS
  // counter form. Importers should provide `movementType`; legacy and
  // hand-authored scenarios retain the historical leg-movement default.
  if (!next.movementType) {
    next.movementType = "leg";
  }
  if (next.moveModeMovementType === undefined) {
    next.moveModeMovementType = next.movementType;
  }
  return next;
}

function normalizeRailGauge(
  scenario: ScenarioDefinition,
  sides: Side[],
  map?: MapDefinition,
): void {
  if (!scenario.railGauge) return;
  const hexes: Record<string, string> = {};
  for (const [hex, gauge] of Object.entries(scenario.railGauge.hexes ?? {})) {
    hexes[canonicalOrOriginal(hex, map)] = String(gauge);
  }
  const bySide: Partial<Record<Side, string>> = {};
  for (const side of sides) {
    const gauge = scenario.railGauge.bySide?.[side];
    if (gauge) bySide[side] = String(gauge);
  }
  scenario.railGauge = {
    default: scenario.railGauge.default ? String(scenario.railGauge.default) : "standard",
    bySide,
    hexes,
  };
}

/**
 * Scenario schema normalisation shared by the server, importer and tests.
 * It is deliberately IO-free and does not depend on the active title rules.
 */
export function prepareScenario(
  scenario: ScenarioDefinition,
  map?: MapDefinition,
): ScenarioDefinition {
  const next = structuredClone(scenario);
  next.schemaVersion = next.schemaVersion ?? 2;
  next.mapIds = next.mapIds?.length ? [...next.mapIds] : [next.mapId];
  next.templates = (next.templates ?? []).map(inferUnitCapabilities);
  next.setup = (next.setup ?? []).map(setup => normalizeSetup(setup, map));

  const sideIds = next.sides?.length
    ? next.sides.map(side => side.id)
    : [...new Set([
      ...Object.keys(next.supplySources ?? {}),
      ...next.templates.map(template => template.side),
      ...next.setup.map(setup => {
        const template = next.templates.find(candidate => candidate.id === setup.templateId);
        return template?.side;
      }).filter((side): side is Side => Boolean(side)),
    ])];
  next.sides = next.sides?.length
    ? next.sides.map(side => ({ ...side }))
    : sideIds.map((id, index) => ({ id, name: id, order: index + 1 }));
  next.firstSide = next.firstSide ?? next.sides[0]?.id ?? "side-1";
  next.supplySources = next.supplySources ?? {};
  next.supplyRange = next.supplyRange ?? 6;

  next.phaseSequence = next.phaseSequence?.length
    ? [...next.phaseSequence]
    : [...DEFAULT_PHASES];
  next.startPhase = next.startPhase ?? next.phaseSequence[0] ?? "supply";

  for (const side of sideIdsForScenario(next)) {
    next.supplySources[side] = (next.supplySources[side] ?? []).map(hex => canonicalOrOriginal(hex, map));
    if (next.railSources) next.railSources[side] = (next.railSources[side] ?? []).map(hex => canonicalOrOriginal(hex, map));
    if (next.railControl) next.railControl[side] = (next.railControl[side] ?? []).map(hex => canonicalOrOriginal(hex, map));
  }
  normalizeRailGauge(next, sideIdsForScenario(next), map);
  next.fortControl = next.fortControl
    ? Object.fromEntries(Object.entries(next.fortControl).map(([hex, side]) => [canonicalOrOriginal(hex, map), side]))
    : next.fortControl;
  next.portControl = next.portControl
    ? Object.fromEntries(Object.entries(next.portControl).map(([hex, side]) => [canonicalOrOriginal(hex, map), side]))
    : next.portControl;
  next.supplyDumps = (next.supplyDumps ?? []).map(dump => ({
    ...dump,
    hex: canonicalOrOriginal(dump.hex, map),
  }));
  next.airbases = (next.airbases ?? []).map(base => ({
    ...base,
    hex: canonicalOrOriginal(base.hex, map),
  }));
  next.offboardAreas = (next.offboardAreas ?? []).map(area => ({
    ...area,
    entryHexes: (area.entryHexes ?? []).map(hex => canonicalOrOriginal(hex, map)),
  }));
  if (next.victory?.objectives) {
    next.victory.objectives = next.victory.objectives.map(objective => ({
      ...objective,
      hex: canonicalOrOriginal(objective.hex, map),
      hexes: objective.hexes?.map(hex => canonicalOrOriginal(hex, map)),
    }));
    if (next.victory.conditions) {
      next.victory.conditions = next.victory.conditions.map(condition => ({
        ...condition,
        hexes: condition.hexes?.map(hex => canonicalOrOriginal(hex, map)),
      }));
    }
  }
  next.reinforcements = (next.reinforcements ?? []).map(group => ({
    ...group,
    hex: group.hex ? canonicalOrOriginal(group.hex, map) : group.hex,
    units: (group.units ?? []).map(setup => normalizeSetup(setup, map)),
  }));
  return next;
}

export interface ScenarioValidationIssue {
  code: string;
  message: string;
  path?: string;
}

function sideIdsForScenario(scenario: ScenarioDefinition): Side[] {
  return scenario.sides?.map(side => side.id)
    ?? Object.keys(scenario.supplySources ?? {});
}

function hexExists(maps: MapDefinition[] | undefined, hex: string): boolean {
  if (!maps?.length) return true;
  return maps.some(map => Boolean(map.hexes[hex]));
}

function validateHex(
  issues: ScenarioValidationIssue[],
  maps: MapDefinition[] | undefined,
  hex: string | null | undefined,
  path: string,
): void {
  if (hex === null || hex === undefined) return;
  try {
    canonicalHexId(hex);
  } catch {
    issues.push({ code: "INVALID_HEX", message: `invalid hex id: ${hex}`, path });
    return;
  }
  if (!hexExists(maps, hex)) {
    issues.push({ code: "HEX_NOT_ON_MAP", message: `${hex} is not on the scenario map`, path });
  }
}

/**
 * Reference-integrity and map-bound checks for large imported scenarios.
 * Passing maps enables hex existence checks; without maps only syntax is
 * checked, which is useful for offline OOB editors.
 */
export function validateScenario(
  scenario: ScenarioDefinition,
  maps?: MapDefinition[],
): ScenarioValidationIssue[] {
  const issues: ScenarioValidationIssue[] = [];
  const sides = sideIdsForScenario(scenario);
  if (sides.length !== 2) {
    issues.push({ code: "SIDES_REQUIRED", message: "an OCS scenario must define exactly two sides" });
  }
  if (!sides.includes(scenario.firstSide)) {
    issues.push({
      code: "FIRST_SIDE_UNKNOWN",
      message: `${scenario.firstSide} is not one of ${sides.join(", ")}`,
      path: "firstSide",
    });
  }
  if (!scenario.phaseSequence?.includes(scenario.startPhase as Phase)) {
    issues.push({
      code: "START_PHASE_UNKNOWN",
      message: `${scenario.startPhase} is not in the scenario phase sequence`,
      path: "startPhase",
    });
  }
  const duplicatePhases = (scenario.phaseSequence ?? []).filter((phase, index, list) =>
    list.indexOf(phase) !== index);
  if (duplicatePhases.length) {
    issues.push({
      code: "DUPLICATE_PHASE",
      message: `duplicate phase(s): ${[...new Set(duplicatePhases)].join(", ")}`,
      path: "phaseSequence",
    });
  }

  const templates = new Set<string>();
  for (const [index, template] of (scenario.templates ?? []).entries()) {
    if (templates.has(template.id)) {
      issues.push({
        code: "DUPLICATE_TEMPLATE",
        message: `duplicate template id: ${template.id}`,
        path: `templates[${index}].id`,
      });
    }
    templates.add(template.id);
    if (!sides.includes(template.side)) {
      issues.push({
        code: "UNKNOWN_SIDE",
        message: `template ${template.id} belongs to unknown side ${template.side}`,
        path: `templates[${index}].side`,
      });
    }
  }

  const unitIds = new Set<string>();
  const checkSetup = (setup: UnitSetup, path: string, requireMapHex: boolean): void => {
    if (unitIds.has(setup.unitId)) {
      issues.push({
        code: "DUPLICATE_UNIT",
        message: `duplicate unit id: ${setup.unitId}`,
        path: `${path}.unitId`,
      });
    }
    unitIds.add(setup.unitId);
    if (!templates.has(setup.templateId)) {
      issues.push({
        code: "TEMPLATE_NOT_FOUND",
        message: `unit ${setup.unitId} references missing template ${setup.templateId}`,
        path: `${path}.templateId`,
      });
    }
    if (requireMapHex) validateHex(issues, maps, setup.hex, `${path}.hex`);
  };
  for (const [index, setup] of (scenario.setup ?? []).entries()) {
    checkSetup(setup, `setup[${index}]`, setup.hex !== null);
  }
  for (const [groupIndex, group] of (scenario.reinforcements ?? []).entries()) {
    if (!sides.includes(group.side)) {
      issues.push({
        code: "UNKNOWN_SIDE",
        message: `reinforcement ${group.id} belongs to unknown side ${group.side}`,
        path: `reinforcements[${groupIndex}].side`,
      });
    }
    if (group.hex) validateHex(issues, maps, group.hex, `reinforcements[${groupIndex}].hex`);
    for (const [unitIndex, setup] of (group.units ?? []).entries()) {
      checkSetup(setup, `reinforcements[${groupIndex}].units[${unitIndex}]`, false);
      if (setup.hex) {
        validateHex(issues, maps, setup.hex, `reinforcements[${groupIndex}].units[${unitIndex}].hex`);
      }
    }
  }

  for (const side of sides) {
    for (const [index, hex] of (scenario.supplySources[side] ?? []).entries()) {
      validateHex(issues, maps, hex, `supplySources.${side}[${index}]`);
    }
    for (const [index, hex] of (scenario.railSources?.[side] ?? []).entries()) {
      validateHex(issues, maps, hex, `railSources.${side}[${index}]`);
    }
    for (const [index, hex] of (scenario.railControl?.[side] ?? []).entries()) {
      validateHex(issues, maps, hex, `railControl.${side}[${index}]`);
    }
  }
  for (const [index, dump] of (scenario.supplyDumps ?? []).entries()) {
    if (!sides.includes(dump.side)) {
      issues.push({
        code: "UNKNOWN_SIDE",
        message: `dump ${dump.id} belongs to unknown side ${dump.side}`,
        path: `supplyDumps[${index}].side`,
      });
    }
    validateHex(issues, maps, dump.hex, `supplyDumps[${index}].hex`);
  }
  for (const [index, base] of (scenario.airbases ?? []).entries()) {
    if (!sides.includes(base.side)) {
      issues.push({
        code: "UNKNOWN_SIDE",
        message: `airbase ${base.hex} belongs to unknown side ${base.side}`,
        path: `airbases[${index}].side`,
      });
    }
    validateHex(issues, maps, base.hex, `airbases[${index}].hex`);
  }
  for (const [index, area] of (scenario.offboardAreas ?? []).entries()) {
    for (const [hexIndex, hex] of (area.entryHexes ?? []).entries()) {
      validateHex(issues, maps, hex, `offboardAreas[${index}].entryHexes[${hexIndex}]`);
    }
  }
  for (const [index, objective] of (scenario.victory?.objectives ?? []).entries()) {
    validateHex(issues, maps, objective.hex, `victory.objectives[${index}].hex`);
    for (const [hexIndex, hex] of (objective.hexes ?? []).entries()) {
      validateHex(issues, maps, hex, `victory.objectives[${index}].hexes[${hexIndex}]`);
    }
  }
  for (const [hex, side] of Object.entries(scenario.fortControl ?? {})) {
    validateHex(issues, maps, hex, `fortControl.${hex}`);
    if (!sides.includes(side)) {
      issues.push({
        code: "UNKNOWN_SIDE",
        message: `fort at ${hex} belongs to unknown side ${side}`,
        path: `fortControl.${hex}`,
      });
    }
  }
  for (const [hex, side] of Object.entries(scenario.portControl ?? {})) {
    validateHex(issues, maps, hex, `portControl.${hex}`);
    if (!sides.includes(side)) {
      issues.push({
        code: "UNKNOWN_SIDE",
        message: `port at ${hex} belongs to unknown side ${side}`,
        path: `portControl.${hex}`,
      });
    }
  }
  for (const [hex, gauge] of Object.entries(scenario.railGauge?.hexes ?? {})) {
    validateHex(issues, maps, hex, `railGauge.hexes.${hex}`);
    if (!gauge) {
      issues.push({ code: "EMPTY_RAIL_GAUGE", message: `rail gauge at ${hex} is empty` });
    }
  }
  for (const [side, gauge] of Object.entries(scenario.railGauge?.bySide ?? {})) {
    if (!sides.includes(side)) {
      issues.push({
        code: "UNKNOWN_SIDE",
        message: `rail gauge assigned to unknown side ${side}`,
        path: `railGauge.bySide.${side}`,
      });
    }
    if (!gauge) {
      issues.push({ code: "EMPTY_RAIL_GAUGE", message: `side ${side} has an empty rail gauge` });
    }
  }
  return issues;
}

export function assertScenarioValid(
  scenario: ScenarioDefinition,
  maps?: MapDefinition[],
): void {
  const issues = validateScenario(scenario, maps);
  if (!issues.length) return;
  const preview = issues.slice(0, 8)
    .map(issue => `${issue.path ? `${issue.path}: ` : ""}${issue.message}`)
    .join("; ");
  const suffix = issues.length > 8 ? `; +${issues.length - 8} more` : "";
  throw new EngineError("SCENARIO_INVALID", `${preview}${suffix}`);
}

/** Fill capability fields on units/templates from a save written before they existed. */
export function hydrateUnitCapabilities(scenario: {
  unitTemplates?: Record<string, UnitTemplate>;
  units?: Array<{ engineer?: boolean; railRepair?: boolean; unitClass?: string }>;
}): void {
  for (const template of Object.values(scenario.unitTemplates ?? {})) {
    Object.assign(template, inferUnitCapabilities(template));
  }
  for (const unit of scenario.units ?? []) {
    const template = scenario.unitTemplates?.[(unit as { templateId?: string }).templateId ?? ""];
    if (template) {
      unit.engineer = template.engineer;
      unit.railRepair = template.railRepair;
      unit.unitClass = template.unitClass;
    }
  }
}
