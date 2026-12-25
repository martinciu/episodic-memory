/**
 * Bring a transcript's index rows in line with a fresh parse of it, touching
 * only the difference.
 *
 * Comparing ids is enough: a row's id is derived from the transcript path and
 * the exchange's line range, and transcripts are append-only, so an id that is
 * still in the parse stands for the same lines of the file. An exchange that
 * grew, or that is now split differently, has a new id.
 *
 * All embeddings are computed before the transaction: embedding is async, which
 * a better-sqlite3 transaction can't span, and it can fail. No row may be
 * deleted unless its replacement is written in the same transaction.
 */
import type Database from 'better-sqlite3';
import type { ConversationExchange } from './types.js';
/**
 * The embedder is passed in so that this module never imports embeddings.js:
 * sync has to keep working when that backend fails to load (#135).
 */
export type EmbedExchange = (userMessage: string, assistantMessage: string, toolNames?: string[]) => Promise<number[]>;
export interface RowDiff {
    toInsert: ConversationExchange[];
    staleIds: string[];
    unchanged: number;
}
export interface ReconcileResult {
    inserted: number;
    removed: number;
    unchanged: number;
    truncated: number;
}
export declare function diffRows(rowIds: ReadonlySet<string>, exchanges: ConversationExchange[]): RowDiff;
export declare function reconcileConversation(db: Database.Database, archivePath: string, exchanges: ConversationExchange[], embed: EmbedExchange): Promise<ReconcileResult>;
