import type { UnitInstance, UnitSetup, UnitTemplate } from "../types.ts";
import { EngineError } from "../types.ts";
import { canonicalHexId } from "../hex-model.ts";
import { unitClassOf } from "./unit-values.ts";

function initialMovementAllowance(template: UnitTemplate, mode: UnitSetup["mode"]): number {
  if (mode === "strategic") return 0;
  const face = mode === "reserve" ? "combat" : mode;
  const base = face === "movement"
    ? (template.moveModeMA ?? template.movementAllowance)
    : (template.moveModeMA === undefined
      ? Math.floor(template.movementAllowance / 2)
      : template.movementAllowance);
  if (mode === "reserve") return Math.max(0, Math.floor(base / 4));
  return base;
}

export function defaultActionRating(template: UnitTemplate): number {
  if (typeof template.actionRating === "number") return template.actionRating;
  if (template.type === "armor") return 5;
  if (template.type === "mech" || template.type === "cavalry") return 4;
  if (template.type === "infantry" || template.type === "paratroop" || template.type === "ski") return 3;
  return 0;
}

/**
 * Build one runtime unit from a template/setup pair. This is shared by the
 * initial setup, reinforcements, rebuilds and breakdown, so large scenarios
 * never duplicate counter-instantiation logic.
 */
export function createUnitInstance(setup: UnitSetup, template: UnitTemplate): UnitInstance {
  if (setup.hex !== null) canonicalHexId(setup.hex);
  const initialStepLosses = typeof setup.stepLosses === "number" && Number.isFinite(setup.stepLosses)
    ? Math.trunc(setup.stepLosses)
    : 0;
  const unitClass = template.unitClass ?? unitClassOf(template.type);
  const hex = setup.hex === null ? null : canonicalHexId(setup.hex);

  return {
    id: setup.unitId,
    templateId: template.id,
    name: template.name,
    side: template.side,
    image: template.image,
    backImage: template.backImage,
    type: template.type,
    unitClass,
    attack: template.attack,
    defense: template.defense,
    movementAllowance: template.movementAllowance,
    remainingMA: unitClass === "air" ? 0 : initialMovementAllowance(template, setup.mode),
    steps: template.steps,
    stepLosses: Math.max(0, Math.min(template.steps - 1, initialStepLosses)),
    actionRating: defaultActionRating(template),
    stackPoints: template.stackPoints,
    nationality: template.nationality,
    symbol: template.symbol,
    movementType: template.movementType,
    moveModeMA: template.moveModeMA,
    moveModeMovementType: template.moveModeMovementType,
    moveModeAttack: template.moveModeAttack,
    moveModeDefense: template.moveModeDefense,
    formation: template.formation,
    barrage: template.barrage,
    barrageRange: template.barrageRange,
    throwRange: template.throwRange,
    transportPoints: template.transportPoints,
    mode: setup.mode,
    disrupted: false,
    moved: false,
    zocStopped: false,
    hex,
    supplied: unitClass === "air",
    supplySourceId: null,
    supplyMethod: null,
    fueled: false,
    fuelSourceId: null,
    fuelMethod: null,
    formationAnchorUnitId: null,
    cargoSpT: 0,
    reserveFace: setup.mode === "reserve" ? "combat" : null,
    releasedReserve: false,
    exploitMode: false,
    engineer: template.engineer,
    railRepair: template.railRepair,
    supplyExtender: template.supplyExtender,
    extenderRange: template.extenderRange,
    aircraftClass: template.aircraftClass,
    airCombat: template.airCombat,
    airCombatParenthesized: template.airCombatParenthesized,
    airCombatBack: template.airCombatBack,
    airBarrageBack: template.airBarrageBack,
    airBarrage: template.airBarrage,
    airRange: template.airRange,
    airTransportCapacity: template.airTransportCapacity,
    lowAltitudeCapable: template.lowAltitudeCapable,
    tankBuster: template.tankBuster,
    strategicBomber: template.strategicBomber,
    airdropCapable: template.airdropCapable,
    airdropPlanned: setup.airdropPlanned ?? template.airdropPlanned ?? false,
    flak: template.flak,
    airHQCommand: template.airHQCommand,
    airHQRange: template.airHQRange,
    airHQDropAvailable: template.airHQDropAvailable,
    airArmy: template.airArmy,
    frontReorganizing: template.frontReorganizing ?? false,
    frontStatusSinceTurn: template.frontStatusSinceTurn ?? 0,
    active: unitClass === "air" ? (setup.active ?? true) : undefined,
    baseHex: unitClass === "air" ? hex : undefined,
    missionType: unitClass === "air" ? null : undefined,
    antiTank: template.antiTank,
    airHQStandoff: template.airHQStandoff,
    internalStock: null,
  };
}

export function assertTemplateExists(
  templates: Map<string, UnitTemplate>,
  templateId: string,
  unitId: string,
): UnitTemplate {
  const template = templates.get(templateId);
  if (!template) {
    throw new EngineError(
      "TEMPLATE_NOT_FOUND",
      `unit ${unitId} references missing template ${templateId}`,
    );
  }
  return template;
}

