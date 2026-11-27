import type { GameState } from "../types.ts";

/** Deterministic engine RNG; tests can also supply explicit dice. */
export function nextRandom(state: GameState): number {
  state.rngSeed = (state.rngSeed + 0x6d2b79f5) | 0;
  let value = state.rngSeed;
  value = Math.imul(value ^ (value >>> 15), value | 1);
  value ^= value + Math.imul(value ^ (value >>> 7), value | 61);
  state.rngCalls += 1;
  return ((value ^ (value >>> 14)) >>> 0) / 4294967296;
}

export function die(state: GameState): number {
  return Math.floor(nextRandom(state) * 6) + 1;
}

export function rollTwo(state: GameState): [number, number] {
  return [die(state), die(state)];
}
