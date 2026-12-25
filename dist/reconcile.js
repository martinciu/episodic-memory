import { deleteExchange, insertExchange } from './db.js';
import { capExchangeForIndex, getMaxMessageBytes, isOversizeExchange } from './message-size.js';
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
