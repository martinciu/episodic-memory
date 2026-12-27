import Database from 'better-sqlite3';
/** Fold a query the way the indexed text is folded. */
export declare function foldForIndex(text: string): string;
/**
 * The FTS5 expression for a query: any of its terms will do, and bm25() puts the rows with more
 * and rarer ones first. All of it is quoted, so nothing in a query is read as FTS5 syntax.
 * null when the query has no terms.
 */
export declare function buildTextQuery(query: string): string | null;
export declare function hasTextIndex(db: Database.Database): boolean;
/** An error of a word search that means the index can't be read. */
export declare const isIndexDamage: (error: unknown) => boolean;
export declare function dropTextIndex(db: Database.Database): void;
/**
 * Put an index that can't be used out of the way, so that writes to exchanges work again and
 * the next open builds a new one. text_index itself stays: it can be too damaged to drop.
 */
export declare function discardTextIndex(db: Database.Database): void;
/**
 * Merge the index into one piece. Until FTS5 does that on its own, the words of deleted rows
 * stay in the file, and VACUUM doesn't remove them.
 */
export declare function purgeDeletedWords(db: Database.Database): void;
/** Why ensureTextIndex() couldn't build the index of this connection, if it couldn't. */
export declare function textIndexError(db: Database.Database): unknown;
/**
 * Build the text index when it isn't there, and again when one of its tables or triggers is
 * gone, it can't be read, or its counts differ from the number of exchanges. It runs on every
 * initDatabase().
 *
 * Never throws: a database whose index can't be built now (busy, full, …) must stay usable,
 * and a later open tries again. hasTextIndex() tells whether there is one to search.
 */
export declare function ensureTextIndex(db: Database.Database): void;
