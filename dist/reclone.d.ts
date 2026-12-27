export interface RecloneResult {
    /** Files that now share disk space with their original; with dryRun, how many would. */
    recloned: number;
    /** Their total size. Files that were clones already count too: they can't be told apart. */
    recloneBytes: number;
    noOriginal: number;
    /** Size or content differs from every original found. */
    different: number;
    otherVolume: number;
    errors: Array<{
        file: string;
        error: string;
    }>;
}
export interface RecloneOptions {
    dryRun?: boolean;
    /** For tests. Defaults to cloneOrCopyFile. */
    clone?: (src: string, dest: string) => void;
    /** Called after each file with the number of files handled so far. */
    onProgress?: (done: number) => void;
}
/**
 * Replace the full copies in the archive with clones of their originals, so that the two share
 * disk space. Only a file that is byte for byte the same as its original is replaced: the
 * archive may hold the only copy of a text. Excluded projects are included, because this is
 * about disk space and not about indexing. Never writes to an original, a summary or the
 * database.
 *
 * Doesn't check whether the volume can clone. The caller has to, with canCloneIn(): on one
 * that can't, this would replace full copies with full copies.
 */
export declare function recloneArchive(archiveDir: string, sourceDirs: string[], { dryRun, clone, onProgress }?: RecloneOptions): Promise<RecloneResult>;
