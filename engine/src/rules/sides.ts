import type { GameState, Side } from "../types.ts";

/** OCS is two-sided; scenario/title data supplies the two side ids. */
export function oppositeSide(state: Pick<GameState, "sides">, side: Side): Side {
  const other = state.sides.find(candidate => candidate !== side);
  if (!other) {
    throw new Error(`scenario has no opposing side for ${side}`);
  }
  return other;
}

/** The side that moves first when no initiative/weather special rule applies. */
export function defaultFirstSide(state: Pick<GameState, "sides" | "firstSide">): Side {
  return state.firstSide ?? state.sides[0];
}

