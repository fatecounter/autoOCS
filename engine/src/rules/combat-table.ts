export type CombatTerrainClass = "open" | "close" | "veryClose" | "extremelyClose";

export interface CombatColumn {
  label: string;
  odds: number;
}

export interface CombatResultParts {
  raw: string;
  attackerLoss: number;
  attackerOptions: number;
  attackerExploitRating: number | null;
  defenderLoss: number;
  defenderOptions: number;
  defenderExploitRating: number | null;
  defenderDisrupted: boolean;
}

const OPEN_COLUMNS = ["1:5", "1:4", "1:3", "1:2", "1:1", "2:1", "3:1", "4:1", "5:1", "7:1", "9:1", "11:1", "13:1"];
const CLOSE_COLUMNS = ["1:4", "1:3", "1:2", "1:1", "2:1", "3:1", "4:1", "6:1", "8:1", "10:1", "12:1", "15:1", "18:1"];
const VERY_CLOSE_COLUMNS = ["1:3", "1:2", "1:1", "2:1", "3:1", "4:1", "6:1", "9:1", "12:1", "15:1", "18:1", "21:1", "24:1"];
const EXTREMELY_CLOSE_COLUMNS = ["1:2", "1:1", "2:1", "3:1", "4:1", "8:1", "12:1", "16:1", "20:1", "28:1", "36:1", "44:1", "52:1"];

/** OCS 4.3 Combat Table (9.9), transcribed from the local v4.3 chart. */
const RESULT_ROWS: string[][] = [
  ["AL2", "AL2", "AL2", "AL2", "AL2", "AL2", "AL2", "AL1o1", "AL1o1 Do1", "AL1o1 Do1", "AL1 Do1", "AL1 Do1", "AL1 DL1o1"],
  ["AL2", "AL2", "AL2", "AL2", "AL2", "AL2", "AL1o1", "AL1o1 Do1", "AL1o1 Do1", "AL1 Do1", "AL1 Do1", "Ao1 DL1o1", "Ao1 DL1o1"],
  ["AL2", "AL2", "AL2", "AL2", "AL2", "AL1o1", "AL1o1 Do1", "AL1o1 Do1", "AL1 Do1", "AL1 Do1", "Ao1 DL1o1", "Ao1 DL1o1", "Ao1 DL1o1"],
  ["AL2", "AL2", "AL2", "AL2", "AL1o1", "AL1o1 Do1", "AL1o1 Do1", "AL1 Do1", "AL1 Do1", "Ao1 Do1", "Ao1 DL1o1", "Ao1 DL1o1", "Ao1 e4 DL1o2"],
  ["AL2", "AL2", "AL2", "AL1o1", "AL1o1 Do1", "AL1o1 Do1", "AL1 Do1", "AL1 Do1", "Ao1 Do1", "Ao1 DL1o1", "Ao1 DL1o1", "Ao1 e4 DL1o2", "Ae4 DL1o2"],
  ["AL2", "AL2", "AL1o1", "AL1o1 Do1", "AL1o1 Do1", "AL1 Do1", "AL1 Do1", "Ao1 Do1", "Ao1 DL1o1", "Ao1 DL1o1", "Ao1 DL1o1", "Ae4 DL1o2", "Ae4 DL1o2"],
  ["AL1o1", "AL1o1", "AL1o1 Do1", "AL1o1 Do1", "AL1o1 Do1", "AL1 Do1", "Ao1 Do1", "Ao1 DL1o1", "Ao1 DL1o1", "Ao1 DL1o1", "Ao1 e4 DL1o2", "Ae4 DL1o2", "Ae3 DL2o2DG"],
  ["AL1o1 Do1", "AL1o1 Do1", "AL1o1 Do1", "AL1o1 Do1", "AL1 Do1", "Ao1 Do1", "Ao1 DL1o1", "Ao1 DL1o1", "Ao1 DL1o1", "Ao1 e4 DL1o2", "Ae4 DL1o2", "Ae4 DL1o2", "Ae3 DL2o2DG"],
  ["AL1o1 Do1", "AL1o1 Do1", "AL1o1 Do1", "AL1 Do1", "Ao1 Do1", "Ao1 Do1", "Ao1 DL1o1", "Ao1 DL1o1", "Ao1 e4 DL1o2", "Ae4 DL1o2", "Ae4 DL1o2", "Ae3 DL2o2DG", "Ae3 DL2o2DG"],
  ["AL1o1 Do1", "AL1o1 Do1", "AL1 Do1", "Ao1 Do1", "Ao1 Do1", "Ao1 DL1o1", "Ao1 DL1o1", "Ao1 e4 DL1o2", "Ae4 DL1o2", "Ae4 DL1o2", "Ae3 DL2o2DG", "Ae3 DL2o2DG", "Ae2 DL2o3DG"],
  ["AL1o1 Do1", "AL1 Do1", "Ao1 Do1", "Ao1 Do1", "Ao1 DL1o1", "Ao1 DL1o1", "Ao1 DL1o1", "Ae4 DL1o2", "Ae4 DL1o2", "Ae3 DL2o2DG", "Ae3 DL2o2DG", "Ae3 DL2o2DG", "Ae2 DL2o3DG"],
  ["AL1o1 Do1", "Ao1 Do1", "Ao1 Do1", "Ao1 DL1o1", "Ao1 DL1o1", "Ao1 DL1o1", "Ao1 e4 DL1o2", "Ae4 DL1o2", "Ae3 DL2o2DG", "Ae3 DL2o2DG", "Ae3 DL2o2DG", "Ae2 DL2o3DG", "Ae2 DL2o3DG"],
  ["Ao1 Do1", "Ao1 Do1", "Ao1 DL1o1", "Ao1 DL1o1", "Ao1 DL1o2", "Ao1 e4 DL1o2", "Ae4 DL1o2", "Ae3 DL2o2DG", "Ae3 DL2o2DG", "Ae3 DL2o2DG", "Ae2 DL2o3DG", "Ae2 DL2o3DG", "Ae2 DL2o3DG"],
  ["Ao1 Do1", "Ao1 DL1o1", "Ao1 DL1o1", "Ao1 e4 DL1o2", "Ao1 e4 DL1o2", "Ae4 DL1o2", "Ae3 DL2o2DG", "Ae3 DL2o2DG", "Ae3 DL2o2DG", "Ae2 DL2o3DG", "Ae2 DL2o3DG", "Ae2 DL2o3DG", "Ae2 DL2o3DG"],
  ["Ao1 DL1o1", "Ao1 DL1o1", "Ao1 e4 DL1o2", "Ae4 DL1o2", "Ae4 DL1o2", "Ae3 DL2o2DG", "Ae3 DL2o2DG", "Ae2 DL2o3DG", "Ae2 DL2o3DG", "Ae2 DL2o3DG", "Ae2 DL2o3DG", "Ae2 DL2o3DG", "Ae2 DL2o3DG"],
];

export function combatColumns(terrain: CombatTerrainClass): CombatColumn[] {
  const labels = terrain === "open" ? OPEN_COLUMNS
    : terrain === "close" ? CLOSE_COLUMNS
    : terrain === "veryClose" ? VERY_CLOSE_COLUMNS
    : EXTREMELY_CLOSE_COLUMNS;
  return labels.map(label => {
    const [attack, defense] = label.split(":").map(Number);
    return { label, odds: attack / defense };
  });
}

export function combatRowIndex(roll: number): number {
  if (roll <= 1) return 0;
  if (roll >= 15) return 14;
  return roll - 1;
}

export function chooseCombatColumn(odds: number, terrain: CombatTerrainClass): CombatColumn {
  const columns = combatColumns(terrain);
  let selected = columns[0];
  for (const column of columns) {
    if (column.odds <= odds) selected = column;
  }
  return selected;
}

export function combatResult(
  terrain: CombatTerrainClass,
  rowIndex: number,
  columnIndex: number,
): CombatResultParts {
  const table = RESULT_ROWS;
  const clampedRow = Math.max(0, Math.min(table.length - 1, rowIndex));
  const clampedColumn = Math.max(0, Math.min(12, columnIndex));
  return parseCombatResult(table[clampedRow][clampedColumn]);
}

export function parseCombatResult(raw: string): CombatResultParts {
  const normalized = raw.replace(/\s+/g, " ").trim();
  const result: CombatResultParts = {
    raw: normalized,
    attackerLoss: 0,
    attackerOptions: 0,
    attackerExploitRating: null,
    defenderLoss: 0,
    defenderOptions: 0,
    defenderExploitRating: null,
    defenderDisrupted: false,
  };

  let side: "attacker" | "defender" = normalized.startsWith("D") ? "defender" : "attacker";
  const tokenRe = /(?:([AD])\s*)?(L|o|e)(\d+)|(?:([AD])\s*)?DG/g;
  let match: RegExpExecArray | null;
  while ((match = tokenRe.exec(normalized)) !== null) {
    const prefix = match[1] ?? match[4];
    if (prefix) side = prefix === "D" ? "defender" : "attacker";

    if (match[0] === "DG" || (match[3] === undefined && prefix && match[0].endsWith("DG"))) {
      result.defenderDisrupted = true;
      continue;
    }
    const value = Number(match[3]);
    const kind = match[2];
    if (kind === "L") {
      if (side === "attacker") result.attackerLoss += value;
      else result.defenderLoss += value;
    } else if (kind === "o") {
      if (side === "attacker") result.attackerOptions += value;
      else result.defenderOptions += value;
    } else if (kind === "e") {
      if (side === "attacker") result.attackerExploitRating = value;
      else result.defenderExploitRating = value;
    }
  }
  return result;
}
