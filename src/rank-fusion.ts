/**
 * Reciprocal rank fusion of the two lists of `both` mode: a row scores weight / (60 + rank)
 * in each list that has it. Distances and bm25 scores can't be added up, ranks can.
 */

/**
 * The weight of the word list, against 1 for the vector list. Measured on 300 real queries (#5):
 * 0.5 and 0.25 ranked worse.
 */
export const TEXT_WEIGHT = 1;

const RANK_OFFSET = 60;

// The rank in a list that doesn't have the row: behind every row the list does have.
const UNRANKED = Number.MAX_SAFE_INTEGER;

/** Both lists come best first. A row in both is returned as the vector list has it. */
export function fuseByRank<T extends { id: string; is_sidechain: number }>(
  vectorRows: T[],
  textRows: T[],
  textWeight: number = TEXT_WEIGHT
): T[] {
  const fused = new Map<string, { row: T; score: number; vectorRank: number; textRank: number }>();

  vectorRows.forEach((row, index) => {
    const vectorRank = index + 1;
    fused.set(row.id, { row, score: 1 / (RANK_OFFSET + vectorRank), vectorRank, textRank: UNRANKED });
  });
  textRows.forEach((row, index) => {
    const entry = fused.get(row.id) ?? { row, score: 0, vectorRank: UNRANKED, textRank: UNRANKED };
    entry.textRank = index + 1;
    entry.score += textWeight / (RANK_OFFSET + entry.textRank);
    fused.set(row.id, entry);
  });

  return [...fused.values()]
    .sort((a, b) =>
      b.score - a.score ||
      a.row.is_sidechain - b.row.is_sidechain ||
      a.vectorRank - b.vectorRank ||
      a.textRank - b.textRank)
    .map(entry => entry.row);
}
