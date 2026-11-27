/**
 * OCS 4.3 Barrage Table (10.0a).
 *
 * Columns are selected by the total printed barrage strength before any
 * shifts. The supply cost is taken from that original column (10.1b), so callers
 * must read `costT` before applying spotter/terrain/RE shifts.
 */

export interface BarrageColumn {
  label: string;
  max: number;
  costT: number;
}

export const BARRAGE_COLUMNS: BarrageColumn[] = [
  { label: "1 or less", max: 1, costT: 1 },
  { label: "2", max: 2, costT: 1 },
  { label: "3-4", max: 4, costT: 2 },
  { label: "5-7", max: 7, costT: 2 },
  { label: "8-11", max: 11, costT: 2 },
  { label: "12-16", max: 16, costT: 3 },
  { label: "17-24", max: 24, costT: 3 },
  { label: "25-40", max: 40, costT: 4 },
  { label: "41-68", max: 68, costT: 6 },
  { label: "69-116", max: 116, costT: 8 },
  { label: "117+", max: Number.POSITIVE_INFINITY, costT: 10 },
];

export type BarrageCell =
  | { kind: "none" }
  | { kind: "dg" }
  | { kind: "loss"; steps: number }
  | { kind: "half"; bracketed: boolean };

function cell(token: string): BarrageCell {
  if (token === "-") return { kind: "none" };
  if (token === "DG") return { kind: "dg" };
  if (token === "1/2") return { kind: "half", bracketed: false };
  if (token === "[1/2]") return { kind: "half", bracketed: true };
  return { kind: "loss", steps: Number.parseInt(token, 10) };
}

const ROWS: Record<number, string[]> = {
  2: ["-", "-", "-", "-", "-", "-", "-", "-", "-", "DG", "DG"],
  3: ["-", "-", "-", "-", "-", "-", "-", "-", "DG", "DG", "DG"],
  4: ["-", "-", "-", "-", "-", "-", "-", "DG", "DG", "DG", "DG"],
  5: ["-", "-", "-", "-", "-", "-", "DG", "DG", "DG", "DG", "[1/2]"],
  6: ["-", "-", "-", "-", "-", "DG", "DG", "DG", "DG", "[1/2]", "[1/2]"],
  7: ["-", "-", "-", "-", "DG", "DG", "DG", "DG", "[1/2]", "[1/2]", "1/2"],
  8: ["-", "-", "-", "DG", "DG", "DG", "DG", "[1/2]", "[1/2]", "1/2", "1/2"],
  9: ["-", "-", "DG", "DG", "DG", "[1/2]", "[1/2]", "[1/2]", "1/2", "1/2", "1/2"],
  10: ["-", "DG", "DG", "DG", "[1/2]", "[1/2]", "1/2", "1/2", "1/2", "1", "1"],
  11: ["DG", "DG", "DG", "1/2", "1/2", "1/2", "1/2", "1/2", "1", "1", "2"],
  12: ["DG", "1/2", "1/2", "1/2", "1/2", "1", "1", "1", "1", "2", "3"],
};

export const BARRAGE_TABLE: Record<number, BarrageCell[]> = Object.fromEntries(
  Object.entries(ROWS).map(([roll, tokens]) => [Number(roll), tokens.map(cell)]),
);

/** Index of the column used for the printed (unshifted) barrage strength. */
export function barrageColumnIndex(strength: number): number {
  const value = Math.max(1, Math.floor(strength));
  const index = BARRAGE_COLUMNS.findIndex(column => value <= column.max);
  return index < 0 ? BARRAGE_COLUMNS.length - 1 : index;
}

export function barrageCostT(strength: number): number {
  return BARRAGE_COLUMNS[barrageColumnIndex(strength)].costT;
}

export function shiftBarrageColumn(index: number, shift: number): number {
  return Math.max(0, Math.min(BARRAGE_COLUMNS.length - 1, index + shift));
}

export function barrageCell(roll: number, columnIndex: number): BarrageCell {
  const row = BARRAGE_TABLE[Math.max(2, Math.min(12, Math.round(roll)))];
  return row[Math.max(0, Math.min(BARRAGE_COLUMNS.length - 1, columnIndex))];
}

export function describeBarrageCell(value: BarrageCell): string {
  switch (value.kind) {
    case "none":
      return "-";
    case "dg":
      return "DG";
    case "loss":
      return String(value.steps);
    case "half":
      return value.bracketed ? "[1/2]" : "1/2";
  }
}
