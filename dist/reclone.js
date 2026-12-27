import fs from 'fs';
import path from 'path';
import { cloneOrCopyFile } from './clone-file.js';
import { findJsonlFiles, statIfExists } from './paths.js';
const COMPARE_CHUNK_BYTES = 1 << 20; // 1 MiB
/** Fill the buffer from the file's current position. Returns fewer bytes only at the end of the file. */
function readChunk(fd, buffer) {
    let filled = 0;
    while (filled < buffer.length) {
        const bytesRead = fs.readSync(fd, buffer, filled, buffer.length - filled, null);
        if (bytesRead === 0)
            break;
        filled += bytesRead;
    }
    return filled;
}
/** Compares in chunks: transcripts can be too large to hold in memory. */
function haveSameContent(pathA, pathB) {
    const fdA = fs.openSync(pathA, 'r');
    try {
        const fdB = fs.openSync(pathB, 'r');
        try {
            const bufferA = Buffer.allocUnsafe(COMPARE_CHUNK_BYTES);
            const bufferB = Buffer.allocUnsafe(COMPARE_CHUNK_BYTES);
            for (;;) {
                const lengthA = readChunk(fdA, bufferA);
                const lengthB = readChunk(fdB, bufferB);
                if (!bufferA.subarray(0, lengthA).equals(bufferB.subarray(0, lengthB)))
                    return false;
                if (lengthA < COMPARE_CHUNK_BYTES)
                    return true;
            }
        }
        finally {
            fs.closeSync(fdB);
        }
    }
    finally {
        fs.closeSync(fdA);
    }
}
/**
 * Replace an archived file with a clone of `original` if the two have the same content.
 * Returns whether it did. Throws if it got a full copy instead of a clone.
 *
 * It compares the clone, not the original: a live session can append to the original at any
 * moment, while the clone is a fixed snapshot, and it's the clone that ends up in the archive.
 */
function replaceWithClone(original, archived, archivedStat, clone) {
    const temp = `${archived}.tmp.${process.pid}`;
    try {
        clone(original.file, temp);
        if (!haveSameContent(temp, archived))
            return false;
        // A clone keeps the mtime of its source. `cp` can fail for one file, or a linked project
        // folder can be on a volume that can't clone, and then this is a full copy.
        if (fs.statSync(temp).mtimeMs !== original.stat.mtimeMs) {
            throw new Error('could not be cloned, only copied in full');
        }
        // Before the rename, so that the archive never shows the original's mtime. Rounded up like
        // in sync's copyIfNewer(): a rounded-down mtime could be older than the original's, and
        // sync would copy the file again.
        fs.utimesSync(temp, archivedStat.atimeMs / 1000, Math.ceil(archivedStat.mtimeMs) / 1000);
        fs.renameSync(temp, archived);
        return true;
    }
    finally {
        fs.rmSync(temp, { force: true });
    }
}
const errorMessage = (error) => (error instanceof Error ? error.message : String(error));
function recloneFile(archived, archivedStat, candidates, dryRun, clone) {
    const originals = candidates
        .map(file => ({ file, stat: statIfExists(file) }))
        .filter((candidate) => candidate.stat?.isFile() ?? false);
    // An archive folder can be a link to the folder with the originals. Replacing the "archived"
    // file would then replace the original, whatever the other source folders hold.
    const isOriginalItself = originals.some(({ stat }) => stat.dev === archivedStat.dev && stat.ino === archivedStat.ino);
    if (originals.length === 0 || isOriginalItself)
        return 'noOriginal';
    const sameVolume = originals.filter(({ stat }) => stat.dev === archivedStat.dev);
    if (sameVolume.length === 0)
        return 'otherVolume';
    const sameSize = sameVolume.filter(({ stat }) => stat.size === archivedStat.size);
    const replaced = sameSize.some(original => dryRun ? haveSameContent(original.file, archived) : replaceWithClone(original, archived, archivedStat, clone));
    return replaced ? 'recloned' : 'different';
}
/**
 * Replace the full copies in the archive with clones of their originals, so that the two share
 * disk space. Only a file that is byte for byte the same as its original is replaced: the
 * archive may hold the only copy of a text. Excluded projects are included, because this is
 * about disk space and not about indexing. Never writes to an original, a summary or the
 * database.
 *
 * Doesn't check first whether the archive's volume can clone. The caller has to, with
 * canCloneIn(): on one that can't, this would copy every file in full only to report it as
 * failed.
 */
export async function recloneArchive(archiveDir, sourceDirs, { dryRun = false, clone = cloneOrCopyFile, onProgress } = {}) {
    const result = {
        recloned: 0, recloneBytes: 0, noOriginal: 0, different: 0, otherVolume: 0, errors: [],
    };
    let done = 0;
    for (const project of fs.readdirSync(archiveDir)) {
        const projectPath = path.join(archiveDir, project);
        let files;
        try {
            if (!statIfExists(projectPath)?.isDirectory())
                continue;
            fs.readdirSync(projectPath); // findJsonlFiles() finds nothing in a folder it can't read
            files = findJsonlFiles(projectPath);
        }
        catch (error) {
            result.errors.push({ file: projectPath, error: errorMessage(error) });
            continue;
        }
        for (const file of files) {
            const archived = path.join(projectPath, file);
            try {
                const archivedStat = fs.statSync(archived);
                const candidates = sourceDirs.map(sourceDir => path.join(sourceDir, project, file));
                const outcome = recloneFile(archived, archivedStat, candidates, dryRun, clone);
                result[outcome]++;
                if (outcome === 'recloned')
                    result.recloneBytes += archivedStat.size;
            }
            catch (error) {
                result.errors.push({ file: archived, error: errorMessage(error) });
            }
            onProgress?.(++done);
            // The work above is synchronous, and the CLI's signal handlers run only when the event
            // loop turns: without this, Ctrl+C would do nothing until the end.
            await new Promise(resolve => setImmediate(resolve));
        }
    }
    return result;
}
