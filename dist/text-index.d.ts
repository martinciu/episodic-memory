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
export declare function dropTextIndex(db: Database.Database): void;
/**
 * Build the text index when it isn't there, and again when a trigger is gone or it doesn't
 * have one entry per exchange. It runs on every initDatabase().
 *
 * Never throws: a database whose index can't be built now (busy, full, …) must stay usable,
 * and a later open tries again. hasTextIndex() tells whether there is one to search.
 */
export declare function ensureTextIndex(db: Database.Database): void;
