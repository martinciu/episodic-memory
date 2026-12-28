#!/usr/bin/env node
import { verifyIndex, repairIndex, countRepairable, printCorrupted } from './verify.js';
import { indexSession, indexUnprocessed, indexConversations } from './indexer.js';
import { findMisnamedSubagentRows, initDatabase } from './db.js';
import { getDbPath, getArchiveDir, getConversationSourceDirs, statIfExists, getExcludedProjects, getExcludedPromptsPath, } from './paths.js';
import { canCloneIn } from './clone-file.js';
import { recloneArchive } from './reclone.js';
import { pruneExcluded, pruneMatching, pruneProjects } from './prune.js';
import { hasTextIndex, purgeDeletedWords } from './text-index.js';
import { shortenStoredToolInputs } from './tool-input.js';
import { addExcludedPrompt, loadExcludedPrompts, promptPrefixError } from './prompt-rules.js';
import fs from 'fs';
import path from 'path';
import { getSyncLockPath } from './logging.js';
import { acquireFileLock, readLockHolder, releaseFileLock } from './file-lock.js';
const command = process.argv[2];
// Serialize the whole CLI with `sync-cli`: almost every command can initialize or
// migrate the database, rebuild also deletes the database and summaries, and reclone
// replaces archive files that sync writes.
const syncLockPath = getSyncLockPath();
const syncLock = acquireFileLock(syncLockPath);
if (!syncLock) {
    const holder = readLockHolder(syncLockPath);
    const holderLabel = holder !== null ? `pid ${holder}` : 'another process';
    // stderr keeps this out of stdout consumers; status 0 so hooks don't fail.
    console.error(`episodic-memory: sync already running (${holderLabel}); skipping`);
    process.exit(0);
}
const releaseSyncLockOnce = () => {
    if (releaseSyncLockOnce.done)
        return;
    releaseSyncLockOnce.done = true;
    releaseFileLock(syncLock);
};
process.on('exit', releaseSyncLockOnce);
process.on('SIGINT', () => { releaseSyncLockOnce(); process.exit(130); });
process.on('SIGTERM', () => { releaseSyncLockOnce(); process.exit(143); });
process.on('SIGHUP', () => { releaseSyncLockOnce(); process.exit(129); });
// Parse --concurrency flag from remaining args
function getConcurrency() {
    const concurrencyIndex = process.argv.findIndex(arg => arg === '--concurrency' || arg === '-c');
    if (concurrencyIndex !== -1 && process.argv[concurrencyIndex + 1]) {
        const value = parseInt(process.argv[concurrencyIndex + 1], 10);
        if (value >= 1 && value <= 16)
            return value;
    }
    return 1; // default
}
// Parse --no-summaries flag
function getNoSummaries() {
    return process.argv.includes('--no-summaries');
}
const concurrency = getConcurrency();
const noSummaries = getNoSummaries();
const PRUNE_USAGE = 'Usage: index-cli prune (--excluded | --project <name> | --match <prompt beginning>) [--dry-run]';
/** What `prune` says after deleting rows. */
const ROWS_REMOVED = '\nRows removed. Run `index vacuum` to return the freed pages to disk. ' +
    "It also shortens long texts in old tool inputs, which can't be undone.";
/** How many projects `prune --match` lists; worktrees each count as one. */
const MAX_LISTED_PROJECTS = 10;
const errorMessage = (error) => (error instanceof Error ? error.message : String(error));
function fail(message) {
    console.error(message);
    process.exit(1);
}
/** `prune --match`: delete the prompts that begin with a text, and keep them out from now on. */
function pruneByPrompt(args) {
    const dryRun = args.includes('--dry-run');
    const rest = args.filter(arg => arg !== '--dry-run');
    // Only this exact shape: with the quotes forgotten, the first word alone would become
    // the prefix, and a mistyped --dry-run would delete.
    if (rest.length !== 2 || rest[0] !== '--match' || rest[1].startsWith('--')) {
        fail(`${PRUNE_USAGE}\nPut the prompt beginning in quotes, and don't combine --match with --project or --excluded.`);
    }
    const prefix = rest[1];
    const problem = promptPrefixError(prefix);
    if (problem)
        fail(`Nothing pruned: ${problem}.`);
    console.log(`Pruning prompts that start with: ${prefix}`);
    const db = initDatabase();
    try {
        const preview = pruneMatching(db, prefix, { dryRun: true });
        if (preview.exchangesDeleted === 0) {
            console.log('No indexed prompt starts with this text. Nothing was changed.');
            return;
        }
        let res = preview;
        if (!dryRun) {
            // Save the rule first: rows deleted without it would come back with the next repair.
            try {
                addExcludedPrompt(prefix);
            }
            catch (error) {
                fail(`Nothing was deleted: can't save the text to ${getExcludedPromptsPath()}: ${errorMessage(error)}`);
            }
            try {
                res = pruneMatching(db, prefix);
            }
            catch (error) {
                fail(`The text was saved to ${getExcludedPromptsPath()}, but nothing was deleted: ${errorMessage(error)}\n` +
                    'Run the same command again to finish.');
            }
        }
        console.log(`  exchanges     : ${res.exchangesDeleted}`);
        console.log(`  conversations : ${res.conversations}`);
        console.log(`  tool_calls    : ${res.toolCallsDeleted}`);
        console.log(`  vectors       : ${res.vectorsDeleted}`);
        console.log(`  text freed    : ${(res.bytesFreed / 1024 ** 2).toFixed(1)} MB`);
        console.log('  by project    :');
        for (const { project, exchanges } of res.projects.slice(0, MAX_LISTED_PROJECTS)) {
            console.log(`    ${exchanges}  ${project}`);
        }
        const others = res.projects.slice(MAX_LISTED_PROJECTS);
        if (others.length > 0) {
            const exchanges = others.reduce((sum, p) => sum + p.exchanges, 0);
            console.log(`    ${exchanges}  in ${others.length} more project(s)`);
        }
        if (dryRun) {
            console.log('\nDry run — nothing was deleted. Re-run without --dry-run to apply.');
        }
        else {
            console.log(ROWS_REMOVED);
            console.log('Prompts that start this way stay out of the index from now on. To bring them back, ' +
                `remove the line from ${getExcludedPromptsPath()} and run \`index --repair\`.`);
        }
    }
    finally {
        db.close();
    }
}
const RECLONE_USAGE = 'Usage: index-cli reclone [--dry-run]';
/** How often `reclone` says how far it is. */
const RECLONE_PROGRESS_FILES = 1000;
/** `reclone`: replace the full copies in the archive with clones of their originals. */
async function reclone(args) {
    const dryRun = args[0] === '--dry-run';
    // Only these two shapes: a mistyped --dry-run would replace files.
    if (args.length > (dryRun ? 1 : 0))
        fail(RECLONE_USAGE);
    const archiveDir = getArchiveDir();
    let canClone;
    try {
        canClone = canCloneIn(archiveDir);
    }
    catch (error) {
        fail(`Nothing was changed: the archive folder can't be written to.\n${errorMessage(error)}`);
    }
    if (!canClone) {
        fail("Nothing was changed: files can't be cloned in the archive folder. That needs macOS and an APFS volume.\n" +
            `The archive is ${archiveDir}`);
    }
    console.log('Comparing archived transcripts with their originals...');
    const res = await recloneArchive(archiveDir, getConversationSourceDirs(), {
        dryRun,
        onProgress: done => {
            if (done % RECLONE_PROGRESS_FILES === 0)
                console.log(`  ${done} files checked`);
        },
    });
    const size = `${(res.recloneBytes / 1e9).toFixed(2)} GB`;
    console.log(dryRun
        ? `\nWould share disk space with their originals: ${res.recloned} file(s), at most ${size}`
        : `\nNow share disk space with their originals: ${res.recloned} file(s), ${size}`);
    if (res.recloned > 0)
        console.log('Files that share it already are counted too.');
    console.log('Left alone:');
    console.log(`  no original       : ${res.noOriginal}`);
    console.log(`  differ from it    : ${res.different} (the next sync refreshes those whose original is newer, except in excluded projects)`);
    console.log(`  on another volume : ${res.otherVolume}`);
    if (dryRun) {
        console.log('\nDry run — nothing was replaced. Re-run without --dry-run to apply.');
    }
    else if (res.recloned > 0) {
        console.log("\nFree space may show up only after Time Machine's local snapshots expire. " +
            'Running this again is safe, but it does the same work again.');
    }
    if (res.errors.length > 0) {
        console.error(`\nFailed, left as they were: ${res.errors.length}`);
        for (const { file, error } of res.errors)
            console.error(`  ${file}: ${error}`);
        process.exitCode = 1;
    }
}
async function main() {
    try {
        // Fail once and up front: the commands that parse would otherwise report the same
        // unreadable file for each conversation. It stops the other commands too.
        try {
            loadExcludedPrompts();
        }
        catch (error) {
            fail(errorMessage(error));
        }
        switch (command) {
            case 'index-session':
                const sessionId = process.argv[3];
                if (!sessionId) {
                    console.error('Usage: index-cli index-session <session-id>');
                    process.exit(1);
                }
                await indexSession(sessionId, concurrency, noSummaries);
                break;
            case 'index-cleanup':
                await indexUnprocessed(concurrency, noSummaries);
                break;
            case 'verify':
                console.log('Verifying conversation index...');
                const issues = await verifyIndex({ noSummaries });
                console.log('\n=== Verification Results ===');
                console.log(`Missing summaries: ${noSummaries ? 'not checked (--no-summaries)' : issues.missing.length}`);
                console.log(`Orphaned entries: ${issues.orphaned.length}`);
                console.log(`Outdated files: ${issues.outdated.length}`);
                console.log(`Corrupted files: ${issues.corrupted.length}`);
                console.log(`Not in index: ${issues.unindexed.length}`);
                const rowsToRemove = issues.stale.reduce((sum, s) => sum + s.rowsToRemove, 0);
                const rowsToIndex = issues.stale.reduce((sum, s) => sum + s.rowsToIndex, 0);
                console.log(`Out of step with the archive: ${issues.stale.length} conversations (${rowsToRemove} rows to remove, ${rowsToIndex} rows to index)`);
                console.log(`Archive behind the index: ${issues.archiveBehind.length} (not an issue: left alone; the next sync updates them if the source still exists)`);
                if (issues.missing.length > 0) {
                    console.log('\nMissing summaries:');
                    issues.missing.forEach(m => console.log(`  ${m.path}`));
                }
                printCorrupted(issues);
                const repairable = countRepairable(issues);
                if (repairable > 0) {
                    console.log(`\nRun with --repair${noSummaries ? ' --no-summaries' : ''} to fix these issues.`);
                }
                if (repairable + issues.corrupted.length > 0) {
                    process.exit(1);
                }
                else {
                    console.log('\n✅ Index is healthy!');
                }
                break;
            case 'repair':
                console.log('Verifying conversation index...');
                const repairIssues = await verifyIndex({ noSummaries });
                if (countRepairable(repairIssues) > 0) {
                    await repairIndex(repairIssues, { noSummaries });
                }
                else {
                    printCorrupted(repairIssues);
                    console.log(repairIssues.corrupted.length > 0 ? '\nNothing else to repair.' : '✅ No issues to repair!');
                }
                break;
            case 'rebuild':
                console.log('Rebuilding entire index...');
                // Delete database
                const dbPath = getDbPath();
                if (fs.existsSync(dbPath)) {
                    fs.unlinkSync(dbPath);
                    console.log('Deleted existing database');
                }
                // Delete all summary files
                const archiveDir = getArchiveDir();
                if (fs.existsSync(archiveDir)) {
                    const projects = fs.readdirSync(archiveDir);
                    for (const project of projects) {
                        const projectPath = path.join(archiveDir, project);
                        if (!statIfExists(projectPath)?.isDirectory())
                            continue;
                        const summaries = fs.readdirSync(projectPath).filter(f => f.endsWith('-summary.txt'));
                        for (const summary of summaries) {
                            fs.unlinkSync(path.join(projectPath, summary));
                        }
                    }
                    console.log('Deleted all summary files');
                }
                // Re-index everything
                console.log('Re-indexing all conversations...');
                await indexConversations(undefined, undefined, concurrency, noSummaries);
                break;
            case 'prune': {
                // The exclude list only stops new rows; this removes the ones already there
                // (see pruneExcluded() in prune.ts, upstream obra#141).
                const dryRun = process.argv.includes('--dry-run');
                if (process.argv.includes('--match')) {
                    pruneByPrompt(process.argv.slice(3));
                    break;
                }
                const projectIdx = process.argv.findIndex(a => a === '--project');
                const fromExcludeList = process.argv.includes('--excluded');
                let targets;
                if (fromExcludeList) {
                    targets = getExcludedProjects();
                    if (targets.length === 0) {
                        console.log('The exclude list is empty — nothing to prune.');
                        console.log('Set CONVERSATION_SEARCH_EXCLUDE_PROJECTS or add entries to exclude.txt.');
                        break;
                    }
                }
                else if (projectIdx !== -1 && process.argv[projectIdx + 1]) {
                    targets = [process.argv[projectIdx + 1]];
                }
                else {
                    console.error(PRUNE_USAGE);
                    process.exit(1);
                }
                console.log(fromExcludeList
                    ? `Pruning rows whose project or folder is on the exclude list: ${targets.join(', ')}`
                    : `Pruning project: ${targets[0]}`);
                const pdb = initDatabase();
                // Opening the database corrects the project of old subagent rows, and goes on when it
                // can't. A match by name would then miss them and still report success.
                if (!fromExcludeList) {
                    const misnamed = findMisnamedSubagentRows(pdb).length;
                    if (misnamed > 0) {
                        fail(`Nothing was pruned: ${misnamed} subagent row(s) still have the wrong project name, ` +
                            'and this prune could miss them. Run the same command again.');
                    }
                }
                // The exclude list names folders too, as it does for sync; --project names a project.
                const prune = fromExcludeList ? pruneExcluded : pruneProjects;
                const res = prune(pdb, targets, { dryRun });
                pdb.close();
                console.log(`  exchanges  : ${res.exchangesDeleted}`);
                console.log(`  tool_calls : ${res.toolCallsDeleted}`);
                console.log(`  vectors    : ${res.vectorsDeleted}`);
                console.log(`  text freed : ${(res.bytesFreed / 1024 ** 2).toFixed(1)} MB`);
                if (dryRun) {
                    console.log('\nDry run — nothing was deleted. Re-run without --dry-run to apply.');
                }
                else if (res.exchangesDeleted > 0) {
                    // Deleting rows alone reclaims no disk space; SQLite keeps the freed pages.
                    console.log(ROWS_REMOVED);
                    const excluded = getExcludedProjects();
                    const unexcluded = targets.filter(t => !excluded.includes(t));
                    if (unexcluded.length > 0) {
                        // The archives are untouched, so the next `index` run finds this project's
                        // conversations without rows and re-inserts everything, and `index --repair`
                        // does too, unless the project is also excluded from future indexing.
                        console.log('This prune is permanent only if you also add the project to `exclude.txt` ' +
                            'or `CONVERSATION_SEARCH_EXCLUDE_PROJECTS` — otherwise the next `index` or ' +
                            '`index --repair` run will re-index it from the archives.');
                    }
                    console.log('The exclude list works by folder name. Sessions named after their working directory ' +
                        '(Codex, Cursor, opencode, Oh My Pi) can be indexed again even when that name is on it.');
                }
                break;
            }
            case 'reclone':
                await reclone(process.argv.slice(3));
                break;
            case 'vacuum': {
                // SQLite never returns freed pages to the filesystem on its own, and nothing
                // else in this codebase runs VACUUM. Deleting rows therefore reclaims no disk
                // space, which reads to users as "deleting didn't work". See upstream obra#140.
                const dbPath = getDbPath();
                // Open first: initDatabase() creates the file and runs migrations, so measuring
                // before that reports 0 on a fresh DB and a negative "reclaimed" figure.
                const db = initDatabase();
                const before = fs.existsSync(dbPath) ? fs.statSync(dbPath).size : 0;
                console.log(`Database: ${dbPath}`);
                console.log(`  size before : ${(before / 1024 ** 2).toFixed(1)} MB`);
                // Before VACUUM, which returns the space this frees. An error stops the
                // command: the batches already written stay, and the next run does the rest.
                console.log('Shortening long texts in stored tool inputs...');
                console.log(`  tool inputs : ${shortenStoredToolInputs(db)} shortened`);
                const freePages = db.prepare('PRAGMA freelist_count').get()
                    .freelist_count;
                const pageSize = db.prepare('PRAGMA page_size').get().page_size;
                console.log(`  free pages  : ${freePages} (~${((freePages * pageSize) / 1024 ** 2).toFixed(1)} MB reclaimable)`);
                console.log('Running VACUUM (needs temporary free space ~= database size)...');
                const started = Date.now();
                if (hasTextIndex(db)) {
                    try {
                        purgeDeletedWords(db);
                    }
                    catch (error) {
                        console.error('Words of deleted conversations may stay in the text index: ' +
                            (error instanceof Error ? error.message : error));
                    }
                }
                db.exec('VACUUM');
                db.close();
                const after = fs.statSync(dbPath).size;
                const freed = before - after;
                const elapsed = ((Date.now() - started) / 1000).toFixed(1);
                console.log(`  size after  : ${(after / 1024 ** 2).toFixed(1)} MB`);
                if (freed > 0) {
                    console.log(`  reclaimed   : ${(freed / 1024 ** 2).toFixed(1)} MB` +
                        (before > 0 ? ` (${((freed / before) * 100).toFixed(1)}%)` : '') +
                        ` in ${elapsed}s`);
                }
                else if (freed === 0) {
                    console.log(`  nothing to reclaim (${elapsed}s)`);
                }
                else {
                    // VACUUM also checkpoints the WAL into the main file, so a database with
                    // little or no free space can legitimately end up slightly larger. Reporting
                    // that as a negative "reclaimed" figure reads like a failure; it isn't.
                    console.log(`  nothing to reclaim — file grew ${(Math.abs(freed) / 1024 ** 2).toFixed(1)} MB ` +
                        `as VACUUM checkpointed the WAL into it (${elapsed}s)`);
                }
                break;
            }
            case 'index-all':
            case undefined:
                await indexConversations(undefined, undefined, concurrency, noSummaries);
                break;
            // Not a full index run: that can pay for summaries.
            default:
                fail(`Unknown command: ${command}`);
        }
    }
    catch (error) {
        console.error('Error:', error);
        process.exit(1);
    }
}
main();
