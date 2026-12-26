import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { mkdtempSync, mkdirSync, writeFileSync, appendFileSync, rmSync, utimesSync } from 'fs';
import { dirname, join } from 'path';
import { tmpdir } from 'os';
import Database from 'better-sqlite3';

// No model loads. sync.ts imports the backend dynamically, which vi.mock
// intercepts when registered before sync is imported.
vi.mock('../src/embeddings.js', () => ({
  initEmbeddings: vi.fn(async () => {}),
  generateExchangeEmbedding: vi.fn(async () => new Array(1024).fill(0)),
  generateQueryEmbedding: vi.fn(),
  generateEmbedding: vi.fn(),
  initEmbeddingsFailed: false,
}));

import { syncConversations } from '../src/sync.js';
import { initDatabase, insertExchange, correctSubagentProjects } from '../src/db.js';
import { EMBEDDING_DIM } from '../src/embedding-migration.js';
import type { ConversationExchange, ConversationHarness } from '../src/types.js';

const SESSION = '019aff97-5651-71e0-80ec-b4f2c51095c3';
const MAIN = join('proj', `${SESSION}.jsonl`);
const SUBAGENT = join('proj', SESSION, 'subagents', 'agent-abc123.jsonl');
const WORKFLOW = join('proj', SESSION, 'subagents', 'workflows', 'wf_12ab-34c', 'agent-def456.jsonl');

function exchangeLines(seq: number): string {
  const timestamp = new Date(2026, 0, seq).toISOString();
  return [
    { type: 'user', message: { role: 'user', content: `question ${seq}` }, timestamp, sessionId: SESSION },
    { type: 'assistant', message: { role: 'assistant', content: `answer ${seq}` }, timestamp, sessionId: SESSION },
  ].map(line => JSON.stringify(line) + '\n').join('');
}

let testDir: string;
let sourceDir: string;
let archiveDir: string;
let previousConfigDir: string | undefined;

beforeEach(() => {
  testDir = mkdtempSync(join(tmpdir(), 'episodic-memory-subagent-project-'));
  sourceDir = join(testDir, 'source');
  archiveDir = join(testDir, 'archive');
  process.env.TEST_DB_PATH = join(testDir, 'test.db');
  process.env.TEST_ARCHIVE_DIR = archiveDir;
  previousConfigDir = process.env.EPISODIC_MEMORY_CONFIG_DIR;
  process.env.EPISODIC_MEMORY_CONFIG_DIR = join(testDir, 'config');
});

afterEach(() => {
  vi.restoreAllMocks();
  delete process.env.TEST_DB_PATH;
  delete process.env.TEST_ARCHIVE_DIR;
  process.env.EPISODIC_MEMORY_CONFIG_DIR = previousConfigDir;
  rmSync(testDir, { recursive: true, force: true });
});

describe('sync: the project of a subagent transcript', () => {
  function writeSource(relativePath: string): void {
    const file = join(sourceDir, relativePath);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, exchangeLines(1));
  }

  async function sync(): Promise<void> {
    const result = await syncConversations(sourceDir, archiveDir, { skipSummaries: true });
    expect(result.errors).toEqual([]);
  }

  /** Read without initDatabase(), which would correct a wrong project before the assertion sees it. */
  function query(sql: string, ...params: string[]): unknown[] {
    const db = new Database(process.env.TEST_DB_PATH!, { readonly: true });
    try {
      return db.prepare(sql).all(...params);
    } finally {
      db.close();
    }
  }

  it('stores the project for subagent and workflow transcripts', async () => {
    [MAIN, SUBAGENT, WORKFLOW].forEach(writeSource);

    await sync();

    expect(query('SELECT DISTINCT project FROM exchanges')).toEqual([{ project: 'proj' }]);
    expect(query('SELECT COUNT(*) AS n FROM exchanges')).toEqual([{ n: 3 }]);
  });

  it('keeps one project when a subagent transcript grows', async () => {
    writeSource(SUBAGENT);
    await sync();

    const source = join(sourceDir, SUBAGENT);
    appendFileSync(source, exchangeLines(2));
    const newer = new Date(Date.now() + 5000);
    utimesSync(source, newer, newer);
    await sync();

    expect(query(
      'SELECT project FROM exchanges WHERE archive_path = ? ORDER BY line_start',
      join(archiveDir, SUBAGENT)
    )).toEqual([{ project: 'proj' }, { project: 'proj' }]);
  });
});

describe('initDatabase: rows stored under a subagent folder', () => {
  interface Row {
    id: string;
    project: string;
    archivePath: string;
    harness?: ConversationHarness;
  }

  function wrongRow(id: string, project = 'subagents', relativePath = SUBAGENT): Row {
    return { id, project, archivePath: join(archiveDir, relativePath) };
  }

  /** Inserts rows the way an older plugin version did: on a database that is already open. */
  function seed(...rows: Row[]): void {
    const db = initDatabase();
    try {
      for (const row of rows) {
        const exchange: ConversationExchange = {
          ...row,
          timestamp: '2026-01-01T00:00:00.000Z',
          userMessage: 'question',
          assistantMessage: 'answer',
          lineStart: 1,
          lineEnd: 2,
        };
        insertExchange(db, exchange, new Array(EMBEDDING_DIM).fill(0));
      }
    } finally {
      db.close();
    }
  }

  /** A connection that does not go through initDatabase(), so it corrects nothing. */
  function withPlainConnection<T>(use: (db: Database.Database) => T): T {
    const db = new Database(process.env.TEST_DB_PATH!);
    try {
      return use(db);
    } finally {
      db.close();
    }
  }

  /** Opens the database, which is when rows are corrected, and reads each row's project. */
  function projectsAfterOpen(): Record<string, string> {
    const db = initDatabase();
    try {
      const rows = db.prepare('SELECT id, project FROM exchanges').all() as Row[];
      return Object.fromEntries(rows.map(row => [row.id, row.project]));
    } finally {
      db.close();
    }
  }

  function captureStderr() {
    return vi.spyOn(console, 'error').mockImplementation(() => {});
  }

  const notCorrected = (rows: string, reason: string) =>
    `episodic-memory: could not correct the project of ${rows}, ` +
    `will retry the next time the database is opened: ${reason}`;

  it('corrects both nested shapes and nothing else about the row', () => {
    seed(wrongRow('agent'), wrongRow('workflow', 'wf_12ab-34c', WORKFLOW));
    const everyColumn = 'SELECT * FROM exchanges ORDER BY id';
    const before = withPlainConnection(db => {
      db.prepare('UPDATE exchanges SET last_indexed = 1000, embedding_version = 1').run();
      return db.prepare(everyColumn).all() as object[];
    });
    const stderr = captureStderr();

    const db = initDatabase();
    try {
      expect(db.prepare(everyColumn).all()).toEqual(before.map(row => ({ ...row, project: 'proj' })));
      expect(db.prepare('SELECT id FROM vec_exchanges ORDER BY id').all())
        .toEqual([{ id: 'agent' }, { id: 'workflow' }]);
    } finally {
      db.close();
    }
    expect(stderr.mock.calls).toEqual([['episodic-memory: corrected the project of 2 subagent row(s)']]);
  });

  it('leaves the other rows alone', () => {
    seed(
      wrongRow('wrong'),
      { id: 'main', project: 'proj', archivePath: join(archiveDir, MAIN) },
      {
        id: 'codex',
        project: 'subagents',
        harness: 'codex',
        archivePath: join(archiveDir, '2026', '09', '12', 'rollout-x.jsonl'),
      },
      wrongRow('project-folder', 'subagents', join('subagents', 's.jsonl')),
      { id: 'outside', project: 'subagents', archivePath: '/elsewhere/proj/sid/subagents/agent-1.jsonl' },
    );
    captureStderr();

    expect(projectsAfterOpen()).toEqual({
      wrong: 'proj',
      main: 'proj',
      codex: 'subagents',
      'project-folder': 'subagents',
      outside: 'subagents',
    });
  });

  it('takes no write lock when no row is wrong', () => {
    seed(wrongRow('project-folder', 'subagents', join('subagents', 's.jsonl')));
    const stderr = captureStderr();

    withPlainConnection(other => {
      other.exec('BEGIN IMMEDIATE');
      initDatabase().close();
      other.exec('ROLLBACK');
    });

    expect(stderr).not.toHaveBeenCalled();
  });

  it('corrects rows written after the first open', () => {
    captureStderr();
    seed(wrongRow('first'));
    expect(projectsAfterOpen()).toEqual({ first: 'proj' });

    seed(wrongRow('later'));

    expect(projectsAfterOpen()).toEqual({ first: 'proj', later: 'proj' });
  });

  it('returns the number of rows it corrected', () => {
    captureStderr();
    const db = initDatabase();
    try {
      seed(wrongRow('agent'), wrongRow('workflow', 'wf_12ab-34c', WORKFLOW));

      expect(correctSubagentProjects(db)).toBe(2);
      expect(correctSubagentProjects(db)).toBe(0);
    } finally {
      db.close();
    }
  });

  it('goes on when the database is busy, and corrects on the next open', () => {
    seed(wrongRow('agent'));
    const stderr = captureStderr();

    withPlainConnection(other => {
      other.exec('BEGIN IMMEDIATE');
      const db = initDatabase();
      try {
        expect(db.prepare('SELECT project FROM exchanges').all()).toEqual([{ project: 'subagents' }]);
      } finally {
        db.close();
      }
      other.exec('ROLLBACK');
    });

    expect(stderr.mock.calls).toEqual([[notCorrected('1 subagent row(s)', 'database is locked')]]);
    expect(projectsAfterOpen()).toEqual({ agent: 'proj' });
  });

  it('goes on when the write fails for another reason', () => {
    seed(wrongRow('agent'));
    withPlainConnection(db => db.exec(`
      CREATE TRIGGER refuse_project_update BEFORE UPDATE OF project ON exchanges
      BEGIN SELECT RAISE(ABORT, 'no'); END
    `));
    const stderr = captureStderr();

    const db = initDatabase();
    try {
      expect(db.prepare('SELECT COUNT(*) AS n FROM exchanges').get()).toEqual({ n: 1 });
    } finally {
      db.close();
    }
    expect(stderr.mock.calls).toEqual([[notCorrected('1 subagent row(s)', 'no')]]);
  });

  it('goes on when it fails before it knows how many rows are wrong', () => {
    seed(wrongRow('agent'));
    const notADirectory = join(testDir, 'file');
    writeFileSync(notADirectory, '');
    process.env.TEST_ARCHIVE_DIR = join(notADirectory, 'archive');
    const stderr = captureStderr();

    expect(projectsAfterOpen()).toEqual({ agent: 'subagents' });

    expect(stderr.mock.calls).toEqual([
      [expect.stringContaining(notCorrected('subagent rows', 'ENOTDIR'))],
    ]);
  });

  it('writes nothing to stdout', () => {
    seed(wrongRow('agent'));
    captureStderr();
    const stdout = vi.spyOn(console, 'log');

    expect(projectsAfterOpen()).toEqual({ agent: 'proj' });

    expect(stdout).not.toHaveBeenCalled();
  });
});
