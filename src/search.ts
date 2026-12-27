import Database from 'better-sqlite3';
import { initDatabase } from './db.js';
import { buildTextQuery, discardTextIndex, hasTextIndex, isIndexDamage, textIndexError } from './text-index.js';
import { fuseByRank } from './rank-fusion.js';
import { initEmbeddings, generateQueryEmbedding } from './embeddings.js';
import { SearchResult, ConversationExchange, MultiConceptResult } from './types.js';
import { isErroredSentinel } from './summary-sentinel.js';
import fs from 'fs';
import { readLines } from './lines.js';

export interface SearchOptions {
  limit?: number;
  mode?: 'vector' | 'text' | 'both';
  after?: string;  // ISO date string
  before?: string; // ISO date string
  project?: string;     // exact match against e.project
  session_id?: string;  // exact match against e.session_id
  git_branch?: string;  // exact match against e.git_branch
  include_sidechains?: boolean; // include subagent/workflow rows (default true)
  /** Told when `both` can't search by words and goes by meaning only. Default: a line on stderr. */
  onWarning?: (message: string) => void;
}

/**
 * Distance penalty (L2, in the same units as vec.distance) added to a
 * sidechain row's score so that an equally-relevant main-thread exchange
 * ranks ahead of it. Sidechains (subagent and `Workflow` transcripts) carry
 * the substance of orchestrated sessions, so they must stay reachable; this
 * only de-prioritizes them on ties and near-ties, letting a clearly-more-
 * relevant sidechain still outrank a weaker main-thread match. Chosen small:
 * ~0.05 in L2 distance is a few points of cosine similarity for typical
 * normalized embeddings.
 */
const SIDECHAIN_DISTANCE_PENALTY = 0.05;

/**
 * The same de-rank for word matches (#4). bm25 scores have no fixed scale, so a sidechain
 * row's score loses a share of itself rather than a fixed amount: the main thread comes first
 * on ties and near-ties, and a clearly better sidechain still gets ahead.
 */
const SIDECHAIN_TEXT_PENALTY = 0.1;

/**
 * Build the AND-clause and bound-parameter list that constrains a search
 * by the optional time and metadata filters. Bound parameters keep us
 * safe from SQL injection without regex-based input scrubbing.
 */
function buildSearchFilters(options: SearchOptions): { sql: string; params: unknown[] } {
  const parts: string[] = [];
  const params: unknown[] = [];
  if (options.after) {
    parts.push('e.timestamp >= ?');
    params.push(options.after);
  }
  if (options.before) {
    parts.push('e.timestamp <= ?');
    params.push(options.before);
  }
  if (options.project) {
    parts.push('e.project = ?');
    params.push(options.project);
  }
  if (options.session_id) {
    parts.push('e.session_id = ?');
    params.push(options.session_id);
  }
  if (options.git_branch) {
    parts.push('e.git_branch = ?');
    params.push(options.git_branch);
  }
  return {
    sql: parts.length ? `AND ${parts.join(' AND ')}` : '',
    params,
  };
}

function buildSidechainClause(options: SearchOptions): string {
  return options.include_sidechains === false ? 'AND e.is_sidechain = 0' : '';
}

const EXCHANGE_SELECT_COLUMNS = `
        e.id,
        e.project,
        e.timestamp,
        e.user_message,
        e.assistant_message,
        e.archive_path,
        e.line_start,
        e.line_end,
        e.parent_uuid,
        e.is_sidechain,
        e.harness,
        e.session_id,
        e.cwd,
        e.git_branch,
        e.claude_version,
        e.agent_version,
        e.model,
        e.model_provider,
        e.thinking_level,
        e.thinking_disabled,
        e.thinking_triggers`;

function exchangeFromRow(row: any): ConversationExchange {
  return {
    id: row.id,
    project: row.project,
    timestamp: row.timestamp,
    userMessage: row.user_message,
    assistantMessage: row.assistant_message,
    archivePath: row.archive_path,
    lineStart: row.line_start,
    lineEnd: row.line_end,
    parentUuid: row.parent_uuid || undefined,
    isSidechain: Boolean(row.is_sidechain),
    harness: row.harness,
    sessionId: row.session_id || undefined,
    cwd: row.cwd || undefined,
    gitBranch: row.git_branch || undefined,
    claudeVersion: row.claude_version || undefined,
    agentVersion: row.agent_version || undefined,
    model: row.model || undefined,
    modelProvider: row.model_provider || undefined,
    thinkingLevel: row.thinking_level || undefined,
    thinkingDisabled: row.thinking_disabled === null ? undefined : Boolean(row.thinking_disabled),
    thinkingTriggers: row.thinking_triggers || undefined,
  };
}

/**
 * Convert an L2 (Euclidean) distance between two unit-normalized vectors
 * into a cosine similarity in [-1, 1].
 *
 * For unit vectors u, v:  ||u - v||^2 = 2 - 2 * cos(u, v)
 * Therefore:               cos(u, v) = 1 - d^2 / 2
 *
 * Embeddings written by src/embeddings.ts are normalized at write time, so
 * the L2 distance returned by sqlite-vec satisfies the unit-vector identity.
 */
export function l2DistanceToCosineSimilarity(distance: number): number {
  const similarity = 1 - (distance * distance) / 2;
  return Math.max(-1, Math.min(1, similarity));
}

function validateISODate(dateStr: string, paramName: string): void {
  const isoDateRegex = /^\d{4}-\d{2}-\d{2}$/;
  if (!isoDateRegex.test(dateStr)) {
    throw new Error(`Invalid ${paramName} date: "${dateStr}". Expected YYYY-MM-DD format (e.g., 2025-10-01)`);
  }
  // Verify it's actually a valid date
  const date = new Date(dateStr);
  if (isNaN(date.getTime())) {
    throw new Error(`Invalid ${paramName} date: "${dateStr}". Not a valid calendar date.`);
  }
}

/**
 * The best `count` rows by the query's words, best first. They have no distance: they aren't
 * scored against the query embedding, and must not pass for 100%-similarity vector hits (#18).
 */
function searchByWords(db: Database.Database, query: string, options: SearchOptions, count: number): any[] {
  const match = buildTextQuery(query);
  if (!match) return [];
  const { sql: filterClause, params: filterParams } = buildSearchFilters(options);

  // Ids first, the wide columns only for the rows kept: a common word matches most of them.
  // CROSS JOIN keeps the index outermost, so that no filter's index can lead and run the
  // text query again for every row it lets through.
  return db.prepare(`
    SELECT ${EXCHANGE_SELECT_COLUMNS}
    FROM (
      SELECT e.id, e.timestamp, bm25(text_index) * (1 - ? * e.is_sidechain) AS score
      FROM text_index
      CROSS JOIN text_index_rows AS r ON r.entry = text_index.rowid
      CROSS JOIN exchanges AS e ON e.id = r.exchange_id
      WHERE text_index MATCH ?
        ${buildSidechainClause(options)}
        ${filterClause}
      ORDER BY score, e.timestamp DESC, e.id
      LIMIT ?
    ) AS ranked
    JOIN exchanges AS e ON e.id = ranked.id
    ORDER BY ranked.score, ranked.timestamp DESC, ranked.id
  `).all(SIDECHAIN_TEXT_PENALTY, match, ...filterParams, count);
}

/** The rows of searchByWords(), or why this database can't be searched by words now. */
function tryWords(
  db: Database.Database,
  query: string,
  options: SearchOptions,
  count: number
): { rows: any[] } | { problem: string; cause: unknown } {
  const withReason = (problem: string, cause: unknown) =>
    ({ problem: cause instanceof Error ? `${problem} (${cause.message})` : problem, cause });

  if (!hasTextIndex(db)) return withReason("the text index couldn't be built", textIndexError(db));
  try {
    return { rows: searchByWords(db, query, options, count) };
  } catch (error) {
    if (!isIndexDamage(error)) throw error;
    // The check on open didn't notice, so it wouldn't the next time either.
    try {
      discardTextIndex(db);
    } catch {
      // Busy or read-only: the next search comes back here.
    }
    return withReason('the text index is damaged', error);
  }
}

/** The best rows for a query, best first. A row found only by its words has no `distance`. */
async function findRows(db: Database.Database, query: string, options: SearchOptions): Promise<any[]> {
  const { limit = 10, mode = 'both' } = options;
  const sidechainClause = buildSidechainClause(options);

  let results: any[] = [];

  const { sql: filterClause, params: filterParams } = buildSearchFilters(options);

  if (mode === 'vector' || mode === 'both') {
    // Vector similarity search.
    // vec0 picks the k nearest rows before an ordinary WHERE clause runs, so a
    // narrow filter could leave none of them. Handing it the ids that pass the
    // filters makes it pick the nearest among those. Only ids that have a vector
    // may be among them: in sqlite-vec 0.1.9, one that has none (a row not yet
    // re-embedded after the vector table was rebuilt for a new dimension) makes
    // the whole search return nothing.
    // We still over-fetch and trim after the final ordering, because the
    // sidechain de-rank can move a main-thread row from outside the nearest
    // `limit` into them, and because `both` fuses more rows than it returns.
    await initEmbeddings();
    const queryEmbedding = await generateQueryEmbedding(query);
    const k = limit * 3;
    const candidateClause = sidechainClause || filterClause
      ? `AND vec.id IN (
          SELECT e.id FROM exchanges AS e
          WHERE e.id IN (SELECT id FROM vec_exchanges) ${sidechainClause} ${filterClause}
        )`
      : '';

    const stmt = db.prepare(`
      SELECT
        ${EXCHANGE_SELECT_COLUMNS},
        vec.distance
      FROM vec_exchanges AS vec
      JOIN exchanges AS e ON vec.id = e.id
      WHERE vec.embedding MATCH ?
        AND k = ?
        ${candidateClause}
      ORDER BY (vec.distance + e.is_sidechain * ?) ASC
    `);

    results = stmt.all(
      Buffer.from(new Float32Array(queryEmbedding).buffer),
      k,
      ...filterParams,
      SIDECHAIN_DISTANCE_PENALTY
    );
    // `both` fuses all of them and cuts afterwards.
    if (mode === 'vector') {
      results = results.slice(0, limit);
    }
  }

  if (mode === 'text' || mode === 'both') {
    const words = tryWords(db, query, options, mode === 'both' ? limit * 3 : limit);
    if ('rows' in words) {
      results = mode === 'both' ? fuseByRank(results, words.rows).slice(0, limit) : words.rows;
    } else if (mode === 'text') {
      // No options without a cause: `{ cause: undefined }` still makes the property, and the
      // CLI would print it.
      throw new Error(
        `Text search isn't available: ${words.problem}. The next search tries to build it again.`,
        words.cause === undefined ? undefined : { cause: words.cause }
      );
    } else {
      const warn = options.onWarning ?? (message => console.error(`episodic-memory: ${message}`));
      warn(`${words.problem}, so this search went by meaning only`);
      results = results.slice(0, limit);
    }
  }

  return results;
}

export async function searchConversations(
  query: string,
  options: SearchOptions = {}
): Promise<SearchResult[]> {
  const { after, before } = options;

  // Validate date parameters
  if (after) validateISODate(after, '--after');
  if (before) validateISODate(before, '--before');

  const db = initDatabase();
  let results: any[];
  try {
    results = await findRows(db, query, options);
  } finally {
    db.close();
  }

  return results.map((row: any) => {
    const exchange = exchangeFromRow(row);

    // Try to load summary if available. Skip error sentinels (#96) so failed
    // summarizations don't surface as the conversation's summary in results.
    const summaryPath = row.archive_path.replace('.jsonl', '-summary.txt');
    let summary: string | undefined;
    if (fs.existsSync(summaryPath)) {
      const raw = fs.readFileSync(summaryPath, 'utf-8');
      if (!isErroredSentinel(raw)) {
        summary = raw.trim();
      }
    }

    // Create snippet (first 200 chars, collapse newlines)
    const snippetText = exchange.userMessage.substring(0, 200).replace(/\s+/g, ' ').trim();
    const snippet = snippetText + (exchange.userMessage.length > 200 ? '...' : '');

    const result: SearchResult & { summary?: string } = {
      exchange,
      similarity: typeof row.distance === 'number' ? l2DistanceToCosineSimilarity(row.distance) : undefined,
      snippet,
      summary
    };
    return result;
  });
}

// Helper function to count lines in a file efficiently
async function countLines(filePath: string): Promise<number> {
  try {
    let count = 0;
    for await (const line of readLines(filePath)) {
      if (line.trim()) count++;
    }
    return count;
  } catch (error) {
    return 0; // Return 0 if file can't be read
  }
}

// Helper function to get file size in KB
function getFileSizeInKB(filePath: string): number {
  try {
    const stats = fs.statSync(filePath);
    return Math.round(stats.size / 1024 * 10) / 10; // Round to 1 decimal place
  } catch (error) {
    return 0;
  }
}

export async function formatResults(results: Array<SearchResult & { summary?: string }>): Promise<string> {
  if (results.length === 0) {
    return 'No results found.';
  }

  let output = `Found ${results.length} relevant conversation${results.length > 1 ? 's' : ''}:\n\n`;

  // Process results sequentially to get file metadata
  for (let index = 0; index < results.length; index++) {
    const result = results[index];
    const date = new Date(result.exchange.timestamp).toISOString().split('T')[0];
    const simPct = result.similarity !== undefined ? Math.round(result.similarity * 100) : null;

    // Header with match percentage
    output += `${index + 1}. [${result.exchange.project}, ${date}]`;
    if (simPct !== null) {
      output += ` - ${simPct}% match`;
    }
    output += '\n';

    // Show summary only if it's concise (< 300 chars)
    if (result.summary && result.summary.length < 300) {
      output += `   ${result.summary}\n`;
    }

    // Show snippet
    output += `   "${result.snippet}"\n`;

    // Show tool usage if available
    if (result.exchange.toolCalls && result.exchange.toolCalls.length > 0) {
      const toolCounts = new Map<string, number>();
      result.exchange.toolCalls.forEach(tc => {
        toolCounts.set(tc.toolName, (toolCounts.get(tc.toolName) || 0) + 1);
      });
      const toolSummary = Array.from(toolCounts.entries())
        .map(([name, count]) => `${name}(${count})`)
        .join(', ');
      output += `   Tools: ${toolSummary}\n`;
    }

    // Get file metadata
    const fileSizeKB = getFileSizeInKB(result.exchange.archivePath);
    const totalLines = await countLines(result.exchange.archivePath);
    const lineRange = `${result.exchange.lineStart}-${result.exchange.lineEnd}`;

    // File information with metadata (clean format for smart tool selection)
    output += `   Lines ${lineRange} in ${result.exchange.archivePath} (${fileSizeKB}KB, ${totalLines} lines)\n\n`;
  }

  return output;
}

export async function searchMultipleConcepts(
  concepts: string[],
  options: Omit<SearchOptions, 'mode'> = {}
): Promise<MultiConceptResult[]> {
  const { limit = 10 } = options;

  if (concepts.length === 0) {
    return [];
  }

  // Search for each concept independently
  const conceptResults = await Promise.all(
    concepts.map(concept => searchConversations(concept, { ...options, limit: limit * 5, mode: 'vector' }))
  );

  // Build map of conversation path -> array of results (one per concept)
  const conversationMap = new Map<string, Array<SearchResult & { conceptIndex: number }>>();

  conceptResults.forEach((results, conceptIndex) => {
    results.forEach(result => {
      const key = result.exchange.archivePath;
      if (!conversationMap.has(key)) {
        conversationMap.set(key, []);
      }
      conversationMap.get(key)!.push({ ...result, conceptIndex });
    });
  });

  // Find conversations that match ALL concepts
  const multiConceptResults: MultiConceptResult[] = [];

  for (const [archivePath, results] of conversationMap.entries()) {
    // Check if all concepts are represented
    const representedConcepts = new Set(results.map(r => r.conceptIndex));
    if (representedConcepts.size === concepts.length) {
      // All concepts found in this conversation
      const conceptSimilarities = concepts.map((_concept, index) => {
        const result = results.find(r => r.conceptIndex === index);
        return result?.similarity || 0;
      });

      const averageSimilarity = conceptSimilarities.reduce((sum, sim) => sum + sim, 0) / conceptSimilarities.length;

      // Use the first result's exchange data (they're all from the same conversation)
      const firstResult = results[0];

      multiConceptResults.push({
        exchange: firstResult.exchange,
        snippet: firstResult.snippet,
        conceptSimilarities,
        averageSimilarity
      });
    }
  }

  // Sort by average similarity (highest first)
  multiConceptResults.sort((a, b) => b.averageSimilarity - a.averageSimilarity);

  // Apply limit
  return multiConceptResults.slice(0, limit);
}

export async function formatMultiConceptResults(
  results: MultiConceptResult[],
  concepts: string[]
): Promise<string> {
  if (results.length === 0) {
    return `No conversations found matching all concepts: ${concepts.join(', ')}`;
  }

  let output = `Found ${results.length} conversation${results.length > 1 ? 's' : ''} matching all concepts [${concepts.join(' + ')}]:\n\n`;

  // Process results sequentially to get file metadata
  for (let index = 0; index < results.length; index++) {
    const result = results[index];
    const date = new Date(result.exchange.timestamp).toISOString().split('T')[0];
    const avgPct = Math.round(result.averageSimilarity * 100);

    // Header with average match percentage
    output += `${index + 1}. [${result.exchange.project}, ${date}] - ${avgPct}% avg match\n`;

    // Show individual concept scores
    const scores = result.conceptSimilarities
      .map((sim, i) => `${concepts[i]}: ${Math.round(sim * 100)}%`)
      .join(', ');
    output += `   Concepts: ${scores}\n`;

    // Show snippet
    output += `   "${result.snippet}"\n`;

    // Show tool usage if available
    if (result.exchange.toolCalls && result.exchange.toolCalls.length > 0) {
      const toolCounts = new Map<string, number>();
      result.exchange.toolCalls.forEach(tc => {
        toolCounts.set(tc.toolName, (toolCounts.get(tc.toolName) || 0) + 1);
      });
      const toolSummary = Array.from(toolCounts.entries())
        .map(([name, count]) => `${name}(${count})`)
        .join(', ');
      output += `   Tools: ${toolSummary}\n`;
    }

    // Get file metadata
    const fileSizeKB = getFileSizeInKB(result.exchange.archivePath);
    const totalLines = await countLines(result.exchange.archivePath);
    const lineRange = `${result.exchange.lineStart}-${result.exchange.lineEnd}`;

    // File information with metadata (clean format for smart tool selection)
    output += `   Lines ${lineRange} in ${result.exchange.archivePath} (${fileSizeKB}KB, ${totalLines} lines)\n\n`;
  }

  return output;
}
