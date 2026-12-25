import fs from 'fs';
import path from 'path';
import { parseConversation } from './parser.js';
import { initDatabase, getAllExchanges, getFileLastIndexed } from './db.js';
import { getArchiveDir, getExcludedProjects, findJsonlFiles, statIfExists } from './paths.js';
import { formatErrorSentinel, hasRealSummary, isErroredSentinel, isSubagentTranscript } from './summary-sentinel.js';
export async function verifyIndex() {
    const result = {
        missing: [],
        orphaned: [],
        outdated: [],
        corrupted: [],
        unindexed: []
    };
    const archiveDir = getArchiveDir();
    // Track all files we find
    const foundFiles = new Set();
    // Find all conversation files
    if (!fs.existsSync(archiveDir)) {
        return result;
    }
    // Initialize database once for all checks
    const db = initDatabase();
    const projects = fs.readdirSync(archiveDir);
    const excludedProjects = getExcludedProjects();
    const excludedDirSet = new Set(excludedProjects);
    let totalChecked = 0;
    for (const project of projects) {
        if (excludedProjects.includes(project)) {
            console.log("\nSkipping excluded project: " + project);
            continue;
        }
        const projectPath = path.join(archiveDir, project);
        const stat = statIfExists(projectPath);
        if (!stat?.isDirectory())
            continue;
        const files = findJsonlFiles(projectPath, excludedDirSet);
        for (const file of files) {
            totalChecked++;
            if (totalChecked % 100 === 0) {
                console.log(`  Checked ${totalChecked} conversations...`);
            }
            const conversationPath = path.join(projectPath, file);
            foundFiles.add(conversationPath);
            const summaryPath = conversationPath.replace('.jsonl', '-summary.txt');
            // Check for missing or errored summary. An error sentinel (#96) means a
            // previous summarization failed — verify treats it as "missing" so repair
            // re-attempts it rather than reporting the conversation as healthy.
            // Subagent and workflow transcripts are never summarized (#31), so they
            // are never "missing" a summary; the outdated/corrupted checks below
            // still run for them. Their summaryContent stays empty, so they are not
            // reported as unindexed either.
            let summaryContent = '';
            if (!isSubagentTranscript(file)) {
                if (!fs.existsSync(summaryPath)) {
                    result.missing.push({ path: conversationPath, reason: 'No summary file' });
                    continue;
                }
                summaryContent = fs.readFileSync(summaryPath, 'utf-8');
                if (isErroredSentinel(summaryContent)) {
                    result.missing.push({ path: conversationPath, reason: 'Previous summarization failed (error sentinel)' });
                    continue;
                }
            }
            // Check if file is outdated (modified after last_indexed), or never indexed at all.
            // An empty summary is the permanent-skip sentinel (#91): nothing to index there.
            const lastIndexed = getFileLastIndexed(db, conversationPath);
            if (lastIndexed === null && summaryContent.length > 0) {
                result.unindexed.push({ path: conversationPath });
            }
            else if (lastIndexed !== null) {
                const fileStat = fs.statSync(conversationPath);
                if (fileStat.mtimeMs > lastIndexed) {
                    result.outdated.push({
                        path: conversationPath,
                        fileTime: fileStat.mtimeMs,
                        dbTime: lastIndexed
                    });
                }
            }
            // Try parsing to detect corruption
            try {
                await parseConversation(conversationPath, project, conversationPath);
            }
            catch (error) {
                result.corrupted.push({
                    path: conversationPath,
                    error: error instanceof Error ? error.message : String(error)
                });
            }
        }
    }
    console.log(`Verified ${totalChecked} conversations.`);
    // Check for orphaned database entries
    const dbExchanges = getAllExchanges(db);
    db.close();
    for (const exchange of dbExchanges) {
        if (!foundFiles.has(exchange.archivePath)) {
            result.orphaned.push({
                uuid: exchange.id,
                path: exchange.archivePath
            });
        }
    }
    return result;
}
export async function repairIndex(issues) {
    console.log('Repairing index...');
    // To avoid circular dependencies, we import the indexer functions dynamically
    const { initDatabase, insertExchange, deleteExchange } = await import('./db.js');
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
    // Re-index missing and outdated conversations, and index the unindexed ones. An unindexed
    // conversation already has its summary, so it is not summarized again.
    const toReindex = [
        ...issues.missing.map(m => ({ conversationPath: m.path, summarize: true })),
        ...issues.outdated.map(o => ({ conversationPath: o.path, summarize: true })),
        ...(issues.unindexed ?? []).map(u => ({ conversationPath: u.path, summarize: false }))
    ];
    let summaryFailures = 0;
    let keptPreviousSummary = 0;
    for (const { conversationPath, summarize } of toReindex) {
        console.log(`Re-indexing: ${conversationPath}`);
        try {
            // Extract project name from path
            const archiveDir = getArchiveDir();
            const relativePath = conversationPath.replace(archiveDir + path.sep, '');
            const project = relativePath.split(path.sep)[0];
            // Parse conversation
            const exchanges = await parseConversation(conversationPath, project, conversationPath);
            if (exchanges.length === 0) {
                console.log(`  Skipped (no exchanges)`);
                continue;
            }
            // Generate/update summary. Subagent and workflow transcripts are never
            // summarized (#31), even if one reaches here via `outdated`.
            const projectRelative = path.relative(path.join(archiveDir, project), conversationPath);
            // A summary failure never stops indexing (#20). It writes an error
            // sentinel so a later run retries (#96), but only when no real summary
            // exists: a failed refresh of an `outdated` conversation keeps the older
            // summary instead of replacing it with __ERRORED__.
            if (summarize && !isSubagentTranscript(projectRelative)) {
                const summaryPath = conversationPath.replace('.jsonl', '-summary.txt');
                try {
                    const summary = await summarizeConversation(exchanges);
                    fs.writeFileSync(summaryPath, summary, 'utf-8');
                    console.log(`  Created summary: ${summary.split(/\s+/).length} words`);
                }
                catch (error) {
                    summaryFailures++;
                    if (hasRealSummary(summaryPath)) {
                        keptPreviousSummary++;
                    }
                    else {
                        try {
                            fs.writeFileSync(summaryPath, formatErrorSentinel(error), 'utf-8');
                        }
                        catch { }
                    }
                    console.error(`  Summary failed for ${conversationPath}:`, error);
                }
            }
            // Index exchanges
            for (const exchange of exchanges) {
                const toolNames = exchange.toolCalls?.map(tc => tc.toolName);
                const embedding = await generateExchangeEmbedding(exchange.userMessage, exchange.assistantMessage, toolNames);
                insertExchange(db, exchange, embedding, toolNames);
            }
            console.log(`  Indexed ${exchanges.length} exchanges`);
        }
        catch (error) {
            console.error(`Failed to re-index ${conversationPath}:`, error);
        }
    }
    db.close();
    // Report corrupted files (manual intervention needed)
    if (issues.corrupted.length > 0) {
        console.log('\n⚠️  Corrupted files (manual review needed):');
        issues.corrupted.forEach(c => console.log(`  ${c.path}: ${c.error}`));
    }
    if (summaryFailures > 0) {
        // Indexing stamps last_indexed, so a failed refresh that kept the previous
        // summary is no longer visible to verifyIndex as outdated and is not
        // retried automatically; surface it here instead of claiming success. The
        // rest got an error sentinel, which the next verify --fix or sync retries.
        const noun = summaryFailures === 1 ? 'summary' : 'summaries';
        const retried = summaryFailures - keptPreviousSummary;
        console.log(`⚠️  ${summaryFailures} ${noun} failed: ${retried} marked for retry by the next verify --fix or sync; ` +
            `${keptPreviousSummary} kept the previous summary and won't be retried automatically.`);
    }
    else {
        console.log('✅ Repair complete.');
    }
}
