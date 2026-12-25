import { deleteExchange, insertExchange } from './db.js';
import { capExchangeForIndex, getMaxMessageBytes, isOversizeExchange } from './message-size.js';
/**
 * The rows of every transcript, by archive path. One query for the whole index:
 * archive_path has no database index, so a lookup per transcript is a full scan each.
 */
export function loadIndexedTranscripts(db) {
    const rows = db
        .prepare('SELECT id, archive_path AS archivePath, line_end AS lineEnd, last_indexed AS lastIndexed FROM exchanges')
        .iterate();
    const transcripts = new Map();
    for (const { id, archivePath, lineEnd, lastIndexed } of rows) {
        const transcript = transcripts.get(archivePath);
        if (!transcript) {
            transcripts.set(archivePath, { ids: new Set([id]), maxLineEnd: lineEnd, lastIndexed });
            continue;
        }
        transcript.ids.add(id);
        transcript.maxLineEnd = Math.max(transcript.maxLineEnd, lineEnd);
        if (lastIndexed !== null)
            transcript.lastIndexed = Math.max(transcript.lastIndexed ?? lastIndexed, lastIndexed);
    }
    return transcripts;
}
export function diffRows(rowIds, exchanges) {
    // An empty parse says nothing about the rows, so it never makes them stale.
    if (exchanges.length === 0)
        return { toInsert: [], staleIds: [], unchanged: 0 };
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
export async function reconcileConversation(db, archivePath, exchanges, embed) {
    // Nothing gets written, so don't pay for a lookup on the unindexed archive_path.
    if (exchanges.length === 0)
        return { inserted: 0, removed: 0, unchanged: 0, truncated: 0 };
    const rows = db
        .prepare('SELECT id FROM exchanges WHERE archive_path = ?')
        .all(archivePath);
    const { toInsert, staleIds, unchanged } = diffRows(new Set(rows.map(r => r.id)), exchanges);
    const maxMessageBytes = getMaxMessageBytes();
    let truncated = 0;
    const replacements = [];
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
        for (const id of staleIds)
            deleteExchange(db, id);
        for (const { exchange, embedding } of replacements)
            insertExchange(db, exchange, embedding);
        // Also stamps unchanged rows: with nothing to insert, verify would otherwise still call the file outdated.
        db.prepare('UPDATE exchanges SET last_indexed = ? WHERE archive_path = ?').run(Date.now(), archivePath);
    })();
    return { inserted: toInsert.length, removed: staleIds.length, unchanged, truncated };
}
