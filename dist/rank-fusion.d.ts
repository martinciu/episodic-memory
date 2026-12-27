/**
 * Reciprocal rank fusion of the two lists of `both` mode: a row scores weight / (60 + rank)
 * in each list that has it. Distances and bm25 scores can't be added up, ranks can.
 */
/**
 * The weight of the word list, against 1 for the vector list. Measured on 300 real queries (#5):
 * 0.5 and 0.25 ranked worse.
 */
export declare const TEXT_WEIGHT = 1;
/** Both lists come best first. A row in both is returned as the vector list has it. */
export declare function fuseByRank<T extends {
    id: string;
    is_sidechain: number;
}>(vectorRows: T[], textRows: T[], textWeight?: number): T[];
