import fs from 'fs';
import path from 'path';
import { parseConversation } from './parser.js';
import { initDatabase } from './db.js';
import { readLines } from './lines.js';
import {
  archiveFolders,
  findJsonlFiles,
  getArchiveDir,
  getExcludedProjects,
  isInExcludedFolder,
  projectFromArchivePath,
  statIfExists,
} from './paths.js';
import { diffRows, loadIndexedTranscripts, reconcileConversation } from './reconcile.js';
import { formatErrorSentinel, hasRealSummary, isErroredSentinel, isSubagentTranscript } from './summary-sentinel.js';
import { shouldSkipConversation } from './sync.js';
import type { ConversationExchange } from './types.js';

export interface VerificationResult {
  missing: Array<{ path: string; reason: string }>;
  orphaned: Array<{ uuid: string; path: string }>;
  outdated: Array<{ path: string; fileTime: number; dbTime: number }>;
  corrupted: Array<{ path: string; error: string }>;
  /** Archived conversations with at least one exchange but no rows in the index. */
  unindexed: Array<{ path: string }>;
  /** Conversations whose rows differ from a fresh parse of the archive file. */
  stale: Array<{ path: string; rowsToRemove: number; rowsToIndex: number }>;
  /**
   * Conversations with a row past the last line of their archive file: they were
   * indexed from a source newer than the archive copy. Not an issue, and their
   * rows are left alone; the next sync refreshes the copy and reconciles them, as
   * long as the source still exists.
   */
  archiveBehind: Array<{ path: string }>;
}

export interface VerifyOptions {
  /** Neither report nor make summaries. */
  noSummaries?: boolean;
}

/** The number of entries `repairIndex` can act on. */
export function countRepairable(issues: VerificationResult): number {
  return (
    issues.missing.length +
    issues.orphaned.length +
    issues.outdated.length +
    issues.unindexed.length +
    issues.stale.length
  );
}

/**
 * The most lines any reader has seen in the file. Rows written on Node 24 and later, before
 * readLines, were numbered with an extra line break at every U+2028 and U+2029. Counting
 * those too keeps such rows from looking as if they lay past the end of the file.
 */
async function countLinesAtMost(filePath: string): Promise<number> {
  let count = 0;
  for await (const line of readLines(filePath)) {
    count += 1 + (line.match(/[\u2028\u2029]/g)?.length ?? 0);
  }
  return count;
}

/** List the files that can't be read or parsed. Repair can do nothing for them. */
export function printCorrupted(issues: VerificationResult): void {
  if (issues.corrupted.length === 0) return;
  console.log('\n⚠️  Corrupted files (manual review needed):');
  issues.corrupted.forEach(c => console.log(`  ${c.path}: ${c.error}`));
}

/**
 * Whether the rows of a path that wasn't found in the archive may be deleted: its file is
 * gone, one of its folders is excluded, or it lies outside the archive.
 */
function isOrphaned(archivePath: string, archiveDir: string, excludedDirs: ReadonlySet<string>): boolean {
  const outsideArchive = archiveFolders(archiveDir, archivePath) === null;
  if (outsideArchive || isInExcludedFolder(archiveDir, archivePath, excludedDirs)) return true;
  // Listing the archive skips folders it can't read, so ask for the file itself. Any
  // error other than "gone" is thrown, which stops before repair deletes anything.
  return statIfExists(archivePath) === null;
}

/** Why a main transcript needs a (new) summary, or null when it has one or is a deliberate skip. */
function missingSummaryReason(conversationPath: string): string | null {
  const summaryPath = conversationPath.replace('.jsonl', '-summary.txt');
  if (!fs.existsSync(summaryPath)) return 'No summary file';
  // An error sentinel (#96) means a previous summarization failed. Verify treats it as
  // "missing" so repair re-attempts it rather than reporting the conversation as healthy.
  if (isErroredSentinel(fs.readFileSync(summaryPath, 'utf-8'))) {
    return 'Previous summarization failed (error sentinel)';
  }
  return null;
}

export async function verifyIndex(options: VerifyOptions = {}): Promise<VerificationResult> {
  const result: VerificationResult = {
    missing: [],
    orphaned: [],
    outdated: [],
    corrupted: [],
    unindexed: [],
    stale: [],
    archiveBehind: []
  };

  const archiveDir = getArchiveDir();

  // Track all files we find
  const foundFiles = new Set<string>();

  // Find all conversation files
  if (!fs.existsSync(archiveDir)) {
    return result;
  }

  // Load every row id once; nothing below queries the database per file.
  const db = initDatabase();
  const indexed = loadIndexedTranscripts(db);
  db.close();

  const projects = fs.readdirSync(archiveDir);
  const excludedProjects = getExcludedProjects();
  const excludedDirSet = new Set(excludedProjects);
  let totalChecked = 0;
  let marked = 0;

  for (const project of projects) {
    if (excludedProjects.includes(project)) {
      console.log("\nSkipping excluded project: " + project);
      continue;
    }

    const projectPath = path.join(archiveDir, project);
    const stat = statIfExists(projectPath);

    if (!stat?.isDirectory()) continue;

    const files = findJsonlFiles(projectPath, excludedDirSet);

    for (const file of files) {
      totalChecked++;

      if (totalChecked % 100 === 0) {
        console.log(`  Checked ${totalChecked} conversations...`);
      }

      const conversationPath = path.join(projectPath, file);
      foundFiles.add(conversationPath);

      // A file that can't be read or parsed is only ever corrupted: repair can do nothing
      // for it, and the marker check below would take an unreadable file for a marked one.
      let exchanges: ConversationExchange[];
      try {
        exchanges = await parseConversation(conversationPath, project, conversationPath);
      } catch (error) {
        result.corrupted.push({
          path: conversationPath,
          error: error instanceof Error ? error.message : String(error)
        });
        continue;
      }

      // Subagent and workflow transcripts are never summarized (#31), so they
      // are never "missing" a summary. Neither is one without exchanges.
      const missingReason =
        options.noSummaries || exchanges.length === 0 || isSubagentTranscript(file)
          ? null
          : missingSummaryReason(conversationPath);

      const rows = indexed.get(conversationPath);
      const unindexed = !rows && exchanges.length > 0;

      const lastParsedLine = exchanges.reduce((last, e) => Math.max(last, e.lineEnd), 0);
      const archiveBehind =
        rows !== undefined && rows.maxLineEnd > lastParsedLine && rows.maxLineEnd > (await countLinesAtMost(conversationPath));

      const diff = rows && !archiveBehind ? diffRows(rows.ids, exchanges) : null;
      const stale = diff !== null && diff.staleIds.length + diff.toInsert.length > 0;

      // Modified after it was last indexed
      const dbTime = rows?.lastIndexed ?? null;
      const fileTime = dbTime === null ? 0 : fs.statSync(conversationPath).mtimeMs;
      const outdated = dbTime !== null && fileTime > dbTime;

      if (missingReason === null && !unindexed && !archiveBehind && !stale && !outdated) continue;

      // Marked DO NOT INDEX: leave it and any rows it has alone. Checked last, because
      // this streams the whole file.
      if (shouldSkipConversation(conversationPath)) {
        marked++;
        continue;
      }

      if (missingReason !== null) result.missing.push({ path: conversationPath, reason: missingReason });
      if (unindexed) result.unindexed.push({ path: conversationPath });
      if (archiveBehind) result.archiveBehind.push({ path: conversationPath });
      if (stale) {
        result.stale.push({
          path: conversationPath,
          rowsToRemove: diff.staleIds.length,
          rowsToIndex: diff.toInsert.length
        });
      }
      if (outdated) result.outdated.push({ path: conversationPath, fileTime, dbTime });
    }
  }

  console.log(`Verified ${totalChecked} conversations.`);
  console.log(`Marked DO NOT INDEX, so not reported: ${marked}`);

  // Check for orphaned database entries
  for (const [archivePath, { ids }] of indexed) {
    if (foundFiles.has(archivePath) || !isOrphaned(archivePath, archiveDir, excludedDirSet)) continue;
    for (const uuid of ids) result.orphaned.push({ uuid, path: archivePath });
  }

  return result;
}

export async function repairIndex(issues: VerificationResult, options: VerifyOptions = {}): Promise<void> {
  console.log('Repairing index...');

  // To avoid circular dependencies, we import the indexer functions dynamically
  const { initDatabase, deleteExchange } = await import('./db.js');
  const { parseConversation } = await import('./parser.js');
  const { initEmbeddings, generateExchangeEmbedding } = await import('./embeddings.js');
  const { summarizeConversation } = await import('./summarizer.js');

  const db = initDatabase();
  await initEmbeddings();

  // Remove orphaned entries first
  for (const orphan of issues.orphaned) {
    console.log(`Removing orphaned entry: ${orphan.uuid}`);
    deleteExchange(db, orphan.uuid);
  }

  // One work item per conversation, whatever categories it is in. Only a missing or
  // outdated one gets a summary: being unindexed or stale says nothing about its summary.
  const needsSummary = new Set([...issues.missing, ...issues.outdated].map(issue => issue.path));
  const toRepair = new Set([
    ...needsSummary,
    ...(issues.unindexed ?? []).map(issue => issue.path),
    ...(issues.stale ?? []).map(issue => issue.path)
  ]);
  const archiveBehind = new Set((issues.archiveBehind ?? []).map(issue => issue.path));

  let summaryFailures = 0;
  let keptPreviousSummary = 0;
  let indexFailures = 0;

  const archiveDir = getArchiveDir();

  for (const conversationPath of toRepair) {
    console.log(`Re-indexing: ${conversationPath}`);
    try {
      // The same project value as sync stores.
      const project = projectFromArchivePath(archiveDir, conversationPath)
        ?? path.basename(path.dirname(conversationPath));
      const exchanges = await parseConversation(conversationPath, project, conversationPath);

      if (exchanges.length === 0) {
        console.log(`  Skipped (no exchanges)`);
        continue;
      }

      // Generate/update summary. Subagent and workflow transcripts are never
      // summarized (#31), even if one reaches here via `outdated`.
      const [, ...projectRelative] = path.relative(archiveDir, conversationPath).split(path.sep);
      const summarize =
        !options.noSummaries &&
        needsSummary.has(conversationPath) &&
        !isSubagentTranscript(projectRelative.join(path.sep));
      // A summary failure never stops indexing (#20). It writes an error
      // sentinel so a later run retries (#96), but only when no real summary
      // exists: a failed refresh of an `outdated` conversation keeps the older
      // summary instead of replacing it with __ERRORED__.
      if (summarize) {
        const summaryPath = conversationPath.replace('.jsonl', '-summary.txt');
        try {
          const summary = await summarizeConversation(exchanges);
          fs.writeFileSync(summaryPath, summary, 'utf-8');
          console.log(`  Created summary: ${summary.split(/\s+/).length} words`);
        } catch (error) {
          summaryFailures++;
          if (hasRealSummary(summaryPath)) {
            keptPreviousSummary++;
          } else {
            try { fs.writeFileSync(summaryPath, formatErrorSentinel(error), 'utf-8'); } catch {}
          }
          console.error(`  Summary failed for ${conversationPath}:`, error);
        }
      }

      // Reconciling would delete the rows that the archive copy doesn't reach.
      if (archiveBehind.has(conversationPath)) {
        console.log('  Rows left alone: the archive copy is older than the index');
        continue;
      }

      const { inserted, removed, unchanged } =
        await reconcileConversation(db, conversationPath, exchanges, generateExchangeEmbedding);
      console.log(`  Indexed ${inserted} exchanges, removed ${removed} rows, ${unchanged} unchanged`);
    } catch (error) {
      indexFailures++;
      console.error(`Failed to re-index ${conversationPath}:`, error);
    }
  }

  db.close();

  printCorrupted(issues);

  if (summaryFailures > 0) {
    // Indexing stamps last_indexed, so once it succeeds, a failed refresh that kept
    // the previous summary no longer shows up as outdated and isn't retried; surface
    // it here instead of claiming success. The rest got an error sentinel: the next
    // --repair retries those at once, sync after the retry threshold (1 h by default).
    const noun = summaryFailures === 1 ? 'summary' : 'summaries';
    const retried = summaryFailures - keptPreviousSummary;
    console.log(
      `⚠️  ${summaryFailures} ${noun} failed: ${retried} will be retried by the next --repair, or by sync after an hour; ` +
      `${keptPreviousSummary} kept the previous summary, which isn't retried once the conversation is indexed.`
    );
  }

  if (indexFailures > 0) {
    const subject = indexFailures === 1
      ? '1 conversation failed to index and keeps the rows it had'
      : `${indexFailures} conversations failed to index and keep the rows they had`;
    console.log(`⚠️  ${subject}. Run --repair again to retry.`);
  }

  if (summaryFailures === 0 && indexFailures === 0) {
    console.log('✅ Repair complete.');
  }
}
