/**
 * Bring a transcript's index rows in line with a fresh parse of it, rewriting
 * only the difference.
 *
 * Comparing ids is enough: a row's id is derived from the transcript path and
 * the exchange's line range, and transcripts are append-only, so an id that is
 * still in the parse stands for the same lines of the file. An exchange that
 * grew, or that is now split differently, has a new id. Text that changes within
 * the same lines goes unnoticed here: opencode's export and
 * `import-cursor-history --force` rewrite whole files, one message per line, and a
 * parser change can read the same lines differently.
 *
 * All embeddings are computed before the transaction: embedding is async, which
 * a better-sqlite3 transaction can't span, and it can fail. Stale rows are deleted
 * only in the transaction that writes whatever replaces them.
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
export interface IndexedTranscript {
    ids: Set<string>;
    maxLineEnd: number;
    /** When a row of the transcript was last written; null when no row has a timestamp. */
    lastIndexed: number | null;
}
/** The rows of every transcript, by archive path, read in one query. */
export declare function loadIndexedTranscripts(db: Database.Database): Map<string, IndexedTranscript>;
export declare function diffRows(rowIds: ReadonlySet<string>, exchanges: ConversationExchange[]): RowDiff;
/**
 * Make the rows of `archivePath` match `exchanges`, a full parse of that transcript.
 *
 * The parse must be at least as new as the rows: a row it doesn't contain is
 * deleted, so parsing an archive copy that is older than the indexed source
 * would lose rows. Callers keep such transcripts away, and the ones marked
 * DO NOT INDEX; neither is checked here.
 */
export declare function reconcileConversation(db: Database.Database, archivePath: string, exchanges: ConversationExchange[], embed: EmbedExchange): Promise<ReconcileResult>;
