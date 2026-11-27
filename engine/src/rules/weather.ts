import type { AirMissionType, GameState, Phase } from "../types.ts";

export function currentGroundWeather(state: GameState): NonNullable<GameState["weather"]> {
  return state.weather ?? "dry";
}

export function currentFlightWeather(state: GameState): NonNullable<GameState["flightWeather"]> {
  return state.flightWeather ?? "normal";
}

export function weatherZeroesGroundMA(state: GameState): boolean {
  return (state.titleRules?.weather.ground.zeroMA ?? []).includes(currentGroundWeather(state));
}

export function weatherProhibitsConstruction(state: GameState): boolean {
  return (state.titleRules?.weather.ground.noConstruction ?? []).includes(currentGroundWeather(state));
}

export function weatherHalvesAirRefit(state: GameState): boolean {
  return (state.titleRules?.weather.ground.airRefitHalf ?? []).includes(currentGroundWeather(state));
}

/**
 * OCS 14.1f / TTW 1.8. Returns null when the mission may fly, otherwise the
 * player-facing reason. Ground refit/service actions are not air missions and
 * therefore bypass this check.
 */
export function flightConditionRejection(
  state: GameState,
  missionType: AirMissionType,
  phase: Phase = state.phase,
): string | null {
  const weather = currentFlightWeather(state);
  if (weather === "noFlight") {
    return "当前飞行条件为禁飞（No Flight），任何阶段都不能执行空中任务。";
  }
  if (weather !== "limited") return null;
  const rules = state.titleRules?.weather.flight;
  const phases = rules?.limitedPhases ?? ["movement"];
  if (!phases.includes(phase)) {
    return "当前飞行条件为受限（Limited），只能在移动阶段执行空中任务。";
  }
  if (missionType === "hipShoot" && (rules?.limitedForbidsHipShoot ?? true)) {
    return "当前飞行条件为受限（Limited），不能执行低空扫射。";
  }
  return null;
}
