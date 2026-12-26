import Database from 'better-sqlite3';
interface PruneCounts {
    exchangesDeleted: number;
    toolCallsDeleted: number;
    vectorsDeleted: number;
    /** Size of the user+assistant text removed. Not the on-disk saving — that needs VACUUM. */
    bytesFreed: number;
    dryRun: boolean;
}
export interface PruneResult extends PruneCounts {
    /** The names that were matched. From pruneExcluded() some may be folders, not projects. */
    projects: string[];
}
export interface PruneMatchResult extends PruneCounts {
    prefix: string;
    /** Transcripts with at least one matching exchange. */
    conversations: number;
    /** Matching exchanges per project, largest first. */
    projects: Array<{
        project: string;
        exchanges: number;
    }>;
}
export interface PruneOptions {
    /** Count what would be removed without touching the database. */
    dryRun?: boolean;
}
/**
 * Remove every indexed row belonging to a set of projects. It matches project names only,
 * not the folders a transcript lies in.
 */
export declare function pruneProjects(db: Database.Database, projects: string[], options?: PruneOptions): PruneResult;
/**
 * Remove every indexed row the exclude list (`exclude.txt` /
 * CONVERSATION_SEARCH_EXCLUDE_PROJECTS) covers: rows of a transcript under an archive
 * folder with a listed name, at any depth, which is what sync skips, and rows of a project
 * with a listed name, which may come from a session's working directory and not a folder.
 *
 * For a folder name, sync and the indexing commands only stop new rows appearing.
 * Everything already indexed stays in place and searchable, until `index --repair` removes
 * it as orphaned. In practice users only reach for the exclude list *after* something has
 * flooded the index, which is exactly the point at which it can no longer help — so there
 * needs to be a way to remove what is already there.
 *
 * Sync, indexing and repair go by folder names only. A row matched by its project name
 * alone isn't kept out by them: removed here, it can be indexed again.
 */
export declare function pruneExcluded(db: Database.Database, excluded: string[], options?: PruneOptions): PruneResult;
/**
 * Remove every indexed exchange whose user message starts with `prefix`.
 *
 * For automated prompts that share a project with real conversations, which the
 * project list can't tell apart. This only deletes rows: save the prefix with
 * addExcludedPrompt() first, or a later `index`, `index --repair` or sync indexes the
 * prompts again.
 */
export declare function pruneMatching(db: Database.Database, prefix: string, options?: PruneOptions): PruneMatchResult;
export {};
