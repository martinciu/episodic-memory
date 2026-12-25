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
import { deleteExchange, insertExchange } from './db.js';
import { capExchangeForIndex, getMaxMessageBytes, isOversizeExchange } from './message-size.js';
import type { ConversationExchange } from './types.js';

/**
 * The embedder is passed in so that this module never imports embeddings.js:
 * sync has to keep working when that backend fails to load (#135).
 */
export type EmbedExchange = (
  userMessage: string,
  assistantMessage: string,
  toolNames?: string[]
) => Promise<number[]>;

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
export function loadIndexedTranscripts(db: Database.Database): Map<string, IndexedTranscript> {
  const rows = db
    .prepare('SELECT id, archive_path AS archivePath, line_end AS lineEnd, last_indexed AS lastIndexed FROM exchanges')
    .iterate() as IterableIterator<{ id: string; archivePath: string; lineEnd: number; lastIndexed: number | null }>;

  const transcripts = new Map<string, IndexedTranscript>();
  for (const { id, archivePath, lineEnd, lastIndexed } of rows) {
    const transcript = transcripts.get(archivePath);
    if (!transcript) {
      transcripts.set(archivePath, { ids: new Set([id]), maxLineEnd: lineEnd, lastIndexed });
      continue;
    }
    transcript.ids.add(id);
    transcript.maxLineEnd = Math.max(transcript.maxLineEnd, lineEnd);
    if (lastIndexed !== null) transcript.lastIndexed = Math.max(transcript.lastIndexed ?? lastIndexed, lastIndexed);
  }
  return transcripts;
}

export function diffRows(rowIds: ReadonlySet<string>, exchanges: ConversationExchange[]): RowDiff {
  // An empty parse says nothing about the rows, so it never makes them stale.
  if (exchanges.length === 0) return { toInsert: [], staleIds: [], unchanged: 0 };

  const parsedIds = new Set(exchanges.map(e => e.id));
  const staleIds = [...rowIds].filter(id => !parsedIds.has(id));
  return {
    toInsert: exchanges.filter(e => !rowIds.has(e.id)),
    staleIds,
    unchanged: rowIds.size - staleIds.length,
  };
}

/**
 * Make the rows of `archivePath` match `exchanges`, a full parse of that transcript.
 *
 * The parse must be at least as new as the rows: a row it doesn't contain is
 * deleted, so parsing an archive copy that is older than the indexed source
 * would lose rows. Callers keep such transcripts away, and the ones marked
 * DO NOT INDEX; neither is checked here.
 */
export async function reconcileConversation(
  db: Database.Database,
  archivePath: string,
  exchanges: ConversationExchange[],
  embed: EmbedExchange
): Promise<ReconcileResult> {
  // An empty parse says nothing about the rows, so leave them and their last_indexed alone.
  if (exchanges.length === 0) return { inserted: 0, removed: 0, unchanged: 0, truncated: 0 };

  const rows = db
    .prepare('SELECT id FROM exchanges WHERE archive_path = ?')
    .all(archivePath) as Array<{ id: string }>;
  const { toInsert, staleIds, unchanged } = diffRows(new Set(rows.map(r => r.id)), exchanges);

  const maxMessageBytes = getMaxMessageBytes();
  let truncated = 0;
  const replacements: Array<{ exchange: ConversationExchange; embedding: number[] }> = [];
  for (let exchange of toInsert) {
    if (isOversizeExchange(exchange, maxMessageBytes)) {
      truncated++;
      exchange = capExchangeForIndex(exchange, maxMessageBytes);
    }
    const toolNames = exchange.toolCalls?.map(tc => tc.toolName);
    const embedding = await embed(exchange.userMessage, exchange.assistantMessage, toolNames);
    replacements.push({ exchange, embedding });
  }

  db.transaction(() => {
    for (const id of staleIds) deleteExchange(db, id);
    for (const { exchange, embedding } of replacements) insertExchange(db, exchange, embedding);
    // Also stamps unchanged rows: with nothing to insert, verify would otherwise still call the file outdated.
    db.prepare('UPDATE exchanges SET last_indexed = ? WHERE archive_path = ?').run(Date.now(), archivePath);
  })();

  return { inserted: toInsert.length, removed: staleIds.length, unchanged, truncated };
}
