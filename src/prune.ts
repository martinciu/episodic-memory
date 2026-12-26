import Database from 'better-sqlite3';
import { getArchiveDir, isInExcludedFolder } from './paths.js';
import { promptPrefixError } from './prompt-rules.js';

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
  projects: Array<{ project: string; exchanges: number }>;
}

export interface PruneOptions {
  /** Count what would be removed without touching the database. */
  dryRun?: boolean;
}

/** Remove, or on a dry run count, the exchanges that `where` selects and everything attached to them. */
function pruneWhere(
  db: Database.Database,
  where: string,
  params: string[],
  { dryRun = false }: PruneOptions
): PruneCounts {
  const idsStmt = db.prepare(`SELECT id FROM exchanges WHERE ${where}`);
  const ids = (idsStmt.all(...params) as { id: string }[]).map((r) => r.id);

  const sizeRow = db
    .prepare(
      `SELECT COALESCE(SUM(LENGTH(user_message) + LENGTH(assistant_message)), 0) AS bytes
       FROM exchanges WHERE ${where}`
    )
    .get(...params) as { bytes: number };
  const toolRow = db
    .prepare(
      `SELECT COUNT(*) AS n FROM tool_calls
       WHERE exchange_id IN (SELECT id FROM exchanges WHERE ${where})`
    )
    .get(...params) as { n: number };

  // Not every row has a vector: some wait for one after the vector table was rebuilt.
  const vectorRow = db
    .prepare(`SELECT COUNT(*) AS n FROM exchanges WHERE id IN (SELECT id FROM vec_exchanges) AND (${where})`)
    .get(...params) as { n: number };

  const result: PruneCounts = {
    exchangesDeleted: ids.length,
    toolCallsDeleted: toolRow.n,
    vectorsDeleted: vectorRow.n,
    bytesFreed: sizeRow.bytes,
    dryRun,
  };
  if (dryRun || ids.length === 0) return result;

  const delTools = db.prepare(
    `DELETE FROM tool_calls
     WHERE exchange_id IN (SELECT id FROM exchanges WHERE ${where})`
  );
  // The loop below deletes vec0 rows one id at a time rather than via a subquery DELETE.
  // On the sqlite-vec version installed here a subquery DELETE does work, but the loop is
  // kept for port fidelity / compatibility with older sqlite-vec versions that don't
  // support it. This requires the sqlite-vec extension to be loaded on the connection —
  // initDatabase() does that. A client without it doesn't silently skip the vec table: it
  // raises "no such module: vec0" the moment it touches vec_exchanges. The real orphaning
  // mechanism is hand-written cleanup SQL that never references the vec table at all.
  const delVec = db.prepare('DELETE FROM vec_exchanges WHERE id = ?');
  const delExchanges = db.prepare(`DELETE FROM exchanges WHERE ${where}`);

  // tool_calls first: it carries an FK to exchanges (see #81).
  // The id snapshot is retaken inside the transaction so it and the deletes observe one
  // consistent state — a row committed by a concurrent writer (e.g. background sync)
  // between the pre-transaction estimate above and this callback must not be able to
  // leave a vector orphaned by working off a stale id list.
  // Run in immediate mode: the callback reads before it writes, and a deferred (read-first)
  // transaction that loses a race to a concurrent writer fails with un-retryable
  // SQLITE_BUSY_SNAPSHOT instead of waiting on busy_timeout.
  const run = db.transaction(() => {
    const txIds = (idsStmt.all(...params) as { id: string }[]).map((r) => r.id);
    result.toolCallsDeleted = delTools.run(...params).changes;
    result.vectorsDeleted = 0;
    for (const id of txIds) result.vectorsDeleted += delVec.run(id).changes;
    result.exchangesDeleted = delExchanges.run(...params).changes;
  });
  run.immediate();

  return result;
}

/**
 * Remove every indexed row belonging to a set of projects. It matches project names only,
 * not the folders a transcript lies in.
 */
export function pruneProjects(
  db: Database.Database,
  projects: string[],
  options: PruneOptions = {}
): PruneResult {
  // An empty list must be a no-op. Building an `IN ()` clause from it would either be a
  // syntax error or, worse, match everything — deleting the entire index on a caller's
  // typo. Bail before any SQL is constructed.
  if (projects.length === 0) {
    return {
      projects,
      exchangesDeleted: 0,
      toolCallsDeleted: 0,
      vectorsDeleted: 0,
      bytesFreed: 0,
      dryRun: options.dryRun === true,
    };
  }

  const placeholders = projects.map(() => '?').join(',');
  return { projects, ...pruneWhere(db, `project IN (${placeholders})`, projects, options) };
}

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
export function pruneExcluded(
  db: Database.Database,
  excluded: string[],
  options: PruneOptions = {}
): PruneResult {
  // An empty name must not select anything.
  const names = excluded.filter(name => name !== '');
  if (names.length === 0) return pruneProjects(db, names, options);

  const archiveDir = getArchiveDir();
  const folders = new Set(names);
  db.function('in_excluded_folder', (archivePath: string) =>
    isInExcludedFolder(archiveDir, archivePath, folders) ? 1 : 0
  );

  const placeholders = names.map(() => '?').join(',');
  const where = `(project IN (${placeholders}) OR in_excluded_folder(archive_path))`;
  return { projects: names, ...pruneWhere(db, where, names, options) };
}

/**
 * Remove every indexed exchange whose user message starts with `prefix`.
 *
 * For automated prompts that share a project with real conversations, which the
 * project list can't tell apart. This only deletes rows: save the prefix with
 * addExcludedPrompt() first, or a later `index`, `index --repair` or sync indexes the
 * prompts again.
 */
export function pruneMatching(
  db: Database.Database,
  prefix: string,
  options: PruneOptions = {}
): PruneMatchResult {
  const problem = promptPrefixError(prefix);
  if (problem) throw new Error(problem);

  // Not LIKE: it ignores ASCII case and gives % and _ a meaning.
  const where = 'substr(user_message, 1, length(?)) = ?';
  const params = [prefix, prefix];

  const projects = db
    .prepare(
      `SELECT project, COUNT(*) AS exchanges FROM exchanges WHERE ${where}
       GROUP BY project ORDER BY exchanges DESC, project`
    )
    .all(...params) as Array<{ project: string; exchanges: number }>;
  const { conversations } = db
    .prepare(`SELECT COUNT(DISTINCT archive_path) AS conversations FROM exchanges WHERE ${where}`)
    .get(...params) as { conversations: number };

  return { prefix, conversations, projects, ...pruneWhere(db, where, params, options) };
}
