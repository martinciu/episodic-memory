import type Database from 'better-sqlite3';
/** Most characters (UTF-16 units) that a text inside a stored tool input may have. */
export declare const MAX_TOOL_TEXT_LENGTH = 300;
/** The JSON to store for a tool input: the same value, with every long text in it shortened. */
export declare function serializeToolInput(input: unknown): string;
/** Shorten the long texts in the tool inputs already stored. Returns the number of rows changed. */
export declare function shortenStoredToolInputs(db: Database.Database, batchSize?: number): number;
