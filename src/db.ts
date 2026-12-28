import Database from 'better-sqlite3';
import { ConversationExchange } from './types.js';
import path from 'path';
import fs from 'fs';
import * as sqliteVec from 'sqlite-vec';
import { getDbPath, getArchiveDir, archiveFolders } from './paths.js';
import { EMBEDDING_VERSION, EMBEDDING_DIM } from './embedding-migration.js';
import { truncateForIndex } from './message-size.js';
import { ensureTextIndex } from './text-index.js';
import { serializeToolInput } from './tool-input.js';

export function migrateSchema(db: Database.Database): void {
  const columns = db.prepare(`SELECT name FROM pragma_table_info('exchanges')`).all() as Array<{ name: string }>;
  const columnNames = new Set(columns.map(c => c.name));

  const migrations: Array<{ name: string; sql: string }> = [
    { name: 'last_indexed', sql: 'ALTER TABLE exchanges ADD COLUMN last_indexed INTEGER' },
    { name: 'parent_uuid', sql: 'ALTER TABLE exchanges ADD COLUMN parent_uuid TEXT' },
    { name: 'is_sidechain', sql: 'ALTER TABLE exchanges ADD COLUMN is_sidechain BOOLEAN DEFAULT 0' },
    { name: 'harness', sql: "ALTER TABLE exchanges ADD COLUMN harness TEXT NOT NULL DEFAULT 'claude'" },
    { name: 'session_id', sql: 'ALTER TABLE exchanges ADD COLUMN session_id TEXT' },
    { name: 'cwd', sql: 'ALTER TABLE exchanges ADD COLUMN cwd TEXT' },
    { name: 'git_branch', sql: 'ALTER TABLE exchanges ADD COLUMN git_branch TEXT' },
    { name: 'claude_version', sql: 'ALTER TABLE exchanges ADD COLUMN claude_version TEXT' },
    { name: 'agent_version', sql: 'ALTER TABLE exchanges ADD COLUMN agent_version TEXT' },
    { name: 'model', sql: 'ALTER TABLE exchanges ADD COLUMN model TEXT' },
    { name: 'model_provider', sql: 'ALTER TABLE exchanges ADD COLUMN model_provider TEXT' },
    { name: 'thinking_level', sql: 'ALTER TABLE exchanges ADD COLUMN thinking_level TEXT' },
    { name: 'thinking_disabled', sql: 'ALTER TABLE exchanges ADD COLUMN thinking_disabled BOOLEAN' },
    { name: 'thinking_triggers', sql: 'ALTER TABLE exchanges ADD COLUMN thinking_triggers TEXT' },
    { name: 'embedding_version', sql: 'ALTER TABLE exchanges ADD COLUMN embedding_version INTEGER NOT NULL DEFAULT 0' },
  ];

  let migrated = false;
  for (const migration of migrations) {
    if (!columnNames.has(migration.name)) {
      console.log(`Migrating schema: adding ${migration.name} column...`);
      db.prepare(migration.sql).run();
      migrated = true;
    }
  }

  if (migrated) {
    console.log('Migration complete.');
  }

  migrateToolCallsCascade(db);
}

/**
 * Earlier versions created `tool_calls` with a plain
 * `FOREIGN KEY (exchange_id) REFERENCES exchanges(id)`.
 * Without ON DELETE CASCADE, deleting an exchange that had tool calls
 * raised SQLITE_CONSTRAINT_FOREIGNKEY (#81), and orphans accumulated.
 *
 * This migration:
 *   1. Detects the legacy schema by inspecting sqlite_master.sql.
 *   2. Drops orphaned tool_calls rows.
 *   3. Recreates the table with ON DELETE CASCADE and copies surviving rows.
 */
export function migrateToolCallsCascade(db: Database.Database): void {
  const row = db.prepare(
    `SELECT sql FROM sqlite_master WHERE type='table' AND name='tool_calls'`
  ).get() as { sql: string } | undefined;
  if (!row) return; // table doesn't exist yet (caller will create it)
  if (row.sql.toUpperCase().includes('ON DELETE CASCADE')) return; // already migrated

  console.log('Migrating tool_calls to ON DELETE CASCADE schema...');

  const orphanCount = (db.prepare(
    `SELECT COUNT(*) AS c FROM tool_calls
     WHERE exchange_id NOT IN (SELECT id FROM exchanges)`
  ).get() as { c: number }).c;
  if (orphanCount > 0) {
    console.log(`  Removing ${orphanCount} orphaned tool_calls row(s)`);
  }

  // FK is enforced by default in better-sqlite3, but ALTER ... RENAME of a
  // table that other objects reference can trip checks during the rebuild.
  // Disable temporarily; the post-migration FK_check verifies integrity.
  db.pragma('foreign_keys = OFF');
  const tx = db.transaction(() => {
    db.exec(`
      CREATE TABLE tool_calls_new (
        id TEXT PRIMARY KEY,
        exchange_id TEXT NOT NULL,
        tool_name TEXT NOT NULL,
        tool_input TEXT,
        tool_result TEXT,
        is_error BOOLEAN DEFAULT 0,
        timestamp TEXT NOT NULL,
        FOREIGN KEY (exchange_id) REFERENCES exchanges(id) ON DELETE CASCADE
      )
    `);
    db.exec(`
      INSERT INTO tool_calls_new
      SELECT id, exchange_id, tool_name, tool_input, tool_result, is_error, timestamp
      FROM tool_calls
      WHERE exchange_id IN (SELECT id FROM exchanges)
    `);
    db.exec(`DROP TABLE tool_calls`);
    db.exec(`ALTER TABLE tool_calls_new RENAME TO tool_calls`);
  });
  tx();
  db.pragma('foreign_keys = ON');

  console.log('  tool_calls migration complete.');
}

/**
 * The bge-m3 encoder upgrade changed the embedding dimension (384 → 1024).
 * vec0 virtual tables have a fixed per-column dimension, so a vec_exchanges
 * table built for an older encoder must be dropped and recreated at the
 * current EMBEDDING_DIM; initDatabase's CREATE VIRTUAL TABLE then rebuilds it
 * empty. The dropped vectors are regenerated by the standard
 * embedding_version background migration — after an EMBEDDING_VERSION bump
 * every existing row is already marked stale, so no rows are lost, only
 * their (obsolete) vectors. Until re-embedding completes, vector search
 * returns no hits for not-yet-migrated rows; text search is unaffected.
 */
export function migrateVecDimension(db: Database.Database): void {
  const row = db.prepare(
    `SELECT sql FROM sqlite_master WHERE type='table' AND name='vec_exchanges'`
  ).get() as { sql: string } | undefined;
  if (!row) return; // fresh database — initDatabase creates the table at the current dim
  if (row.sql.includes(`FLOAT[${EMBEDDING_DIM}]`)) return; // already current
  console.log(`Migrating vec_exchanges to ${EMBEDDING_DIM}-dim embeddings (stale vectors will be re-embedded in the background)...`);
  db.exec('DROP TABLE vec_exchanges');
}

interface MisnamedRow {
  id: string;
  /** The project the row has now: the name of the transcript's nearest folder. */
  stored: string;
  /** The project it should have. */
  project: string;
}

/**
 * Subagent transcripts lie in folders below their project's, and their rows used to be
 * stored under the nearest folder's name, `subagents` or `wf_…`, not the project's (#39).
 * Find the rows that still are.
 *
 * The name alone doesn't decide: a Codex session in a directory called `subagents` has that
 * project rightly. A row is wrong only when its project is the name of its nearest folder
 * and the first folder under the archive is another one.
 */
export function findMisnamedSubagentRows(db: Database.Database): MisnamedRow[] {
  const candidates = db.prepare(
    `SELECT id, project, archive_path AS archivePath FROM exchanges
     WHERE project = 'subagents' OR project GLOB 'wf_*'`
  ).all() as Array<{ id: string; project: string; archivePath: string }>;
  if (candidates.length === 0) return []; // getArchiveDir() would create the directory

  const archiveDir = getArchiveDir();
  return candidates.flatMap(({ id, project: stored, archivePath }) => {
    const folders = archiveFolders(archiveDir, archivePath);
    return folders && folders.at(-1) === stored && folders[0] !== stored
      ? [{ id, stored, project: folders[0] }]
      : [];
  });
}

/**
 * Correct the project of the rows findMisnamedSubagentRows() finds, in place.
 *
 * It runs on every initDatabase(), because an older plugin version may still be writing
 * such rows. `stats` opens the file read-only, without it.
 *
 * Returns the number of rows corrected. Never throws: a database that can't be corrected
 * now (busy, full, …) must stay usable, and a later open tries again. A caller that can't
 * work with rows left under the old name has to look for them itself.
 */
export function correctSubagentProjects(db: Database.Database): number {
  let wrong: MisnamedRow[] = [];
  try {
    wrong = findMisnamedSubagentRows(db);
    if (wrong.length === 0) return 0;

    const update = db.prepare('UPDATE exchanges SET project = ? WHERE id = ? AND project = ?');
    // Counts what changed: another process may have corrected rows since they were read.
    const corrected = db.transaction(() => wrong.reduce(
      (changes, row) => changes + update.run(row.project, row.id, row.stored).changes, 0
    )).immediate();

    if (corrected > 0) {
      console.error(`episodic-memory: corrected the project of ${corrected} subagent row(s)`);
    }
    return corrected;
  } catch (error) {
    const rows = wrong.length > 0 ? `${wrong.length} subagent row(s)` : 'subagent rows';
    console.error(
      `episodic-memory: could not correct the project of ${rows}, ` +
      `will retry the next time the database is opened: ${error instanceof Error ? error.message : error}`
    );
    return 0;
  }
}

export function initDatabase(): Database.Database {
  const dbPath = getDbPath();

  // Ensure directory exists
  const dbDir = path.dirname(dbPath);
  if (!fs.existsSync(dbDir)) {
    fs.mkdirSync(dbDir, { recursive: true });
  }

  const db = new Database(dbPath);

  // Load sqlite-vec extension
  sqliteVec.load(db);

  // Enable WAL mode for better concurrency
  db.pragma('journal_mode = WAL');
  db.pragma('busy_timeout = 5000');
  db.pragma('foreign_keys = ON');

  // Create exchanges table
  db.exec(`
    CREATE TABLE IF NOT EXISTS exchanges (
      id TEXT PRIMARY KEY,
      project TEXT NOT NULL,
      timestamp TEXT NOT NULL,
      user_message TEXT NOT NULL,
      assistant_message TEXT NOT NULL,
      archive_path TEXT NOT NULL,
      line_start INTEGER NOT NULL,
      line_end INTEGER NOT NULL,
      embedding BLOB,
      last_indexed INTEGER,
      parent_uuid TEXT,
      is_sidechain BOOLEAN DEFAULT 0,
      harness TEXT NOT NULL DEFAULT 'claude',
      session_id TEXT,
      cwd TEXT,
      git_branch TEXT,
      claude_version TEXT,
      agent_version TEXT,
      model TEXT,
      model_provider TEXT,
      thinking_level TEXT,
      thinking_disabled BOOLEAN,
      thinking_triggers TEXT,
      embedding_version INTEGER NOT NULL DEFAULT 0
    )
  `);

  // Create tool_calls table.
  // ON DELETE CASCADE keeps the table consistent when exchanges go away
  // (search reindex, repair, etc.) without callers having to remember to
  // delete dependents first.
  db.exec(`
    CREATE TABLE IF NOT EXISTS tool_calls (
      id TEXT PRIMARY KEY,
      exchange_id TEXT NOT NULL,
      tool_name TEXT NOT NULL,
      tool_input TEXT,
      tool_result TEXT,
      is_error BOOLEAN DEFAULT 0,
      timestamp TEXT NOT NULL,
      FOREIGN KEY (exchange_id) REFERENCES exchanges(id) ON DELETE CASCADE
    )
  `);

  // Create vector search index. If an existing table was built for an older
  // encoder's dimension, drop it first so it is recreated at the current one.
  migrateVecDimension(db);
  db.exec(`
    CREATE VIRTUAL TABLE IF NOT EXISTS vec_exchanges USING vec0(
      id TEXT PRIMARY KEY,
      embedding FLOAT[${EMBEDDING_DIM}]
    )
  `);

  // Run migrations first
  migrateSchema(db);

  // Create indexes (after migrations ensure columns exist)
  db.exec(`
    CREATE INDEX IF NOT EXISTS idx_timestamp ON exchanges(timestamp DESC)
  `);
  db.exec(`
    CREATE INDEX IF NOT EXISTS idx_session_id ON exchanges(session_id)
  `);
  db.exec(`
    CREATE INDEX IF NOT EXISTS idx_project ON exchanges(project)
  `);
  db.exec(`
    CREATE INDEX IF NOT EXISTS idx_archive_path ON exchanges(archive_path)
  `);
  db.exec(`
    CREATE INDEX IF NOT EXISTS idx_harness ON exchanges(harness)
  `);
  db.exec(`
    CREATE INDEX IF NOT EXISTS idx_sidechain ON exchanges(is_sidechain)
  `);
  db.exec(`
    CREATE INDEX IF NOT EXISTS idx_git_branch ON exchanges(git_branch)
  `);
  db.exec(`
    CREATE INDEX IF NOT EXISTS idx_tool_name ON tool_calls(tool_name)
  `);
  db.exec(`
    CREATE INDEX IF NOT EXISTS idx_tool_exchange ON tool_calls(exchange_id)
  `);

  correctSubagentProjects(db);
  ensureTextIndex(db);

  return db;
}

export function insertExchange(
  db: Database.Database,
  exchange: ConversationExchange,
  embedding: number[],
  toolNames?: string[]
): void {
  const now = Date.now();

  const stmt = db.prepare(`
    INSERT OR REPLACE INTO exchanges
    (id, project, timestamp, user_message, assistant_message, archive_path, line_start, line_end, last_indexed,
     parent_uuid, is_sidechain, harness, session_id, cwd, git_branch, claude_version, agent_version, model, model_provider,
     thinking_level, thinking_disabled, thinking_triggers, embedding_version)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);

  stmt.run(
    exchange.id,
    exchange.project,
    exchange.timestamp,
    // Cap machine-generated prompt payload. This is the single choke point every
    // indexer path goes through, so the DB-size invariant holds regardless of caller.
    truncateForIndex(exchange.userMessage),
    truncateForIndex(exchange.assistantMessage),
    exchange.archivePath,
    exchange.lineStart,
    exchange.lineEnd,
    now,
    exchange.parentUuid || null,
    exchange.isSidechain ? 1 : 0,
    exchange.harness || 'claude',
    exchange.sessionId || null,
    exchange.cwd || null,
    exchange.gitBranch || null,
    exchange.claudeVersion || null,
    exchange.agentVersion || exchange.claudeVersion || null,
    exchange.model || null,
    exchange.modelProvider || null,
    exchange.thinkingLevel || null,
    exchange.thinkingDisabled ? 1 : 0,
    exchange.thinkingTriggers || null,
    EMBEDDING_VERSION
  );

  // Insert into vector table (delete first since virtual tables don't support REPLACE)
  const delStmt = db.prepare(`DELETE FROM vec_exchanges WHERE id = ?`);
  delStmt.run(exchange.id);

  const vecStmt = db.prepare(`
    INSERT INTO vec_exchanges (id, embedding)
    VALUES (?, ?)
  `);

  vecStmt.run(exchange.id, Buffer.from(new Float32Array(embedding).buffer));

  // Insert tool calls if present
  if (exchange.toolCalls && exchange.toolCalls.length > 0) {
    const toolStmt = db.prepare(`
      INSERT OR REPLACE INTO tool_calls
      (id, exchange_id, tool_name, tool_input, tool_result, is_error, timestamp)
      VALUES (?, ?, ?, ?, ?, ?, ?)
    `);

    for (const toolCall of exchange.toolCalls) {
      toolStmt.run(
        toolCall.id,
        toolCall.exchangeId,
        toolCall.toolName,
        // Shortened: nothing reads this column back, and the transcript has the full input.
        toolCall.toolInput ? serializeToolInput(toolCall.toolInput) : null,
        toolCall.toolResult || null,
        toolCall.isError ? 1 : 0,
        toolCall.timestamp
      );
    }
  }
}

export function getAllExchanges(db: Database.Database): Array<{ id: string; archivePath: string }> {
  const stmt = db.prepare(`SELECT id, archive_path as archivePath FROM exchanges`);
  return stmt.all() as Array<{ id: string; archivePath: string }>;
}

export function getFileLastIndexed(db: Database.Database, archivePath: string): number | null {
  const stmt = db.prepare(`
    SELECT MAX(last_indexed) as lastIndexed
    FROM exchanges
    WHERE archive_path = ?
  `);
  const row = stmt.get(archivePath) as { lastIndexed: number | null };
  return row.lastIndexed;
}

export function deleteExchange(db: Database.Database, id: string): void {
  // Delete from vector table
  db.prepare(`DELETE FROM vec_exchanges WHERE id = ?`).run(id);

  // Delete from main table
  db.prepare(`DELETE FROM exchanges WHERE id = ?`).run(id);
}
