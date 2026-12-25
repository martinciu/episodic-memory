export interface VerificationResult {
    missing: Array<{
        path: string;
        reason: string;
    }>;
    orphaned: Array<{
        uuid: string;
        path: string;
    }>;
    outdated: Array<{
        path: string;
        fileTime: number;
        dbTime: number;
    }>;
    corrupted: Array<{
        path: string;
        error: string;
    }>;
    /** Archived conversations with at least one exchange but no rows in the index. */
    unindexed: Array<{
        path: string;
    }>;
    /** Conversations whose rows differ from a fresh parse of the archive file. */
    stale: Array<{
        path: string;
        rowsToRemove: number;
        rowsToIndex: number;
    }>;
    /**
     * Conversations with a row past the last line of their archive file: they were
     * indexed from a source newer than the archive copy. Not an issue, and their
     * rows are left alone; the next sync refreshes the copy and reconciles them.
     */
    archiveBehind: Array<{
        path: string;
    }>;
}
export interface VerifyOptions {
    /** Neither report nor make summaries. */
    noSummaries?: boolean;
}
/** The number of entries `repairIndex` can act on. */
export declare function countRepairable(issues: VerificationResult): number;
export declare function verifyIndex(options?: VerifyOptions): Promise<VerificationResult>;
export declare function repairIndex(issues: VerificationResult, options?: VerifyOptions): Promise<void>;
