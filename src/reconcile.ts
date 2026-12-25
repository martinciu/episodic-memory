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

export async function reconcileConversation(
  db: Database.Database,
  archivePath: string,
  exchanges: ConversationExchange[],
  embed: EmbedExchange
): Promise<ReconcileResult> {
  // Nothing gets written, so don't pay for a lookup on the unindexed archive_path.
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
