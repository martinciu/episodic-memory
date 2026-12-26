import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'fs';
import { join } from 'path';
import { tmpdir } from 'os';

// No model loads: every query embeds to the unit vector [1, 0, 0, …].
vi.mock('../src/embeddings.js', () => ({
  initEmbeddings: vi.fn(async () => {}),
  generateQueryEmbedding: vi.fn(async () => [1, ...new Array(1023).fill(0)]),
}));

import { searchConversations, type SearchOptions } from '../src/search.js';
import { initDatabase, insertExchange } from '../src/db.js';
import { EMBEDDING_DIM } from '../src/embedding-migration.js';
import type { ConversationExchange } from '../src/types.js';

interface Row extends Partial<ConversationExchange> {
  id: string;
  /** Angle to the query vector in radians: the larger, the farther away. */
  angle: number;
}

/** Nearer to the query than any row the tests look for, and more than `limit: 1` fetches. */
const NEARER_ROWS: Row[] = [0.1, 0.2, 0.3, 0.4].map((angle, i) => ({ id: `nearer-${i + 1}`, angle }));

let testDir: string;
let previousConfigDir: string | undefined;

beforeEach(() => {
  testDir = mkdtempSync(join(tmpdir(), 'episodic-memory-filter-first-'));
  process.env.TEST_DB_PATH = join(testDir, 'test.db');
  process.env.TEST_ARCHIVE_DIR = join(testDir, 'archive');
  previousConfigDir = process.env.EPISODIC_MEMORY_CONFIG_DIR;
  process.env.EPISODIC_MEMORY_CONFIG_DIR = join(testDir, 'config');
});

afterEach(() => {
  delete process.env.TEST_DB_PATH;
  delete process.env.TEST_ARCHIVE_DIR;
  process.env.EPISODIC_MEMORY_CONFIG_DIR = previousConfigDir;
  rmSync(testDir, { recursive: true, force: true });
});

function seed(rows: Row[]): void {
  const db = initDatabase();
  for (const { angle, ...fields } of rows) {
    const embedding = new Array(EMBEDDING_DIM).fill(0);
    embedding[0] = Math.cos(angle);
    embedding[1] = Math.sin(angle);
    insertExchange(db, {
      project: 'other-project',
      sessionId: 'other-session',
      gitBranch: 'other-branch',
      timestamp: '2026-01-15T12:00:00.000Z',
      userMessage: 'question',
      assistantMessage: 'answer',
      archivePath: join(testDir, 'archive', `${fields.id}.jsonl`),
      lineStart: 1,
      lineEnd: 2,
      ...fields,
    }, embedding);
  }
  db.close();
}

async function searchIds(options: SearchOptions): Promise<string[]> {
  const results = await searchConversations('query', { mode: 'vector', ...options });
  return results.map(result => result.exchange.id);
}

describe('vector search: filters apply before the nearest rows are picked', () => {
  it.each<[string, SearchOptions, Partial<Row>, Partial<Row>]>([
    ['project', { project: 'wanted' }, {}, { project: 'wanted' }],
    ['session_id', { session_id: 'wanted' }, {}, { sessionId: 'wanted' }],
    ['git_branch', { git_branch: 'wanted' }, {}, { gitBranch: 'wanted' }],
    ['after', { after: '2026-02-01' }, {}, { timestamp: '2026-03-01T12:00:00.000Z' }],
    ['before', { before: '2025-12-31' }, {}, { timestamp: '2025-12-01T12:00:00.000Z' }],
    ['include_sidechains: false', { include_sidechains: false }, { isSidechain: true }, {}],
  ])('finds a matching row behind nearer ones: %s', async (_name, options, nearerFields, targetFields) => {
    seed([
      ...NEARER_ROWS.map(row => ({ ...row, ...nearerFields })),
      { id: 'target', angle: 1, ...targetFields },
    ]);

    expect(await searchIds({ ...options, limit: 1 })).toEqual(['target']);
  });

  it('returns only the matching rows when there are fewer than the limit', async () => {
    seed([
      ...NEARER_ROWS,
      { id: 'farther', angle: 1.2, project: 'wanted' },
      { id: 'nearer-match', angle: 1, project: 'wanted' },
    ]);

    expect(await searchIds({ project: 'wanted', limit: 5 })).toEqual(['nearer-match', 'farther']);
  });

  it('returns nothing when no row matches', async () => {
    seed(NEARER_ROWS);

    expect(await searchIds({ project: 'wanted', limit: 1 })).toEqual([]);
  });

  // Rows have no vector while the vector table is being rebuilt for a new dimension.
  it('passes over a matching row that has no vector', async () => {
    seed([
      { id: 'no-vector', angle: 1, project: 'wanted' },
      { id: 'target', angle: 1, project: 'wanted' },
    ]);
    const db = initDatabase();
    db.prepare('DELETE FROM vec_exchanges WHERE id = ?').run('no-vector');
    db.close();

    expect(await searchIds({ project: 'wanted', limit: 5 })).toEqual(['target']);
  });

  it('finds subagent rows with a project filter, below an equally near main row', async () => {
    seed([
      ...NEARER_ROWS,
      { id: 'subagent', angle: 1, project: 'proj', isSidechain: true },
      { id: 'main', angle: 1, project: 'proj' },
    ]);

    expect(await searchIds({ project: 'proj', limit: 5 })).toEqual(['main', 'subagent']);
    expect(await searchIds({ project: 'proj', limit: 5, include_sidechains: false })).toEqual(['main']);
  });

  it('leaves an unfiltered search as it was', async () => {
    seed([...NEARER_ROWS, { id: 'target', angle: 1 }]);

    expect(await searchIds({ limit: 1 })).toEqual(['nearer-1']);
  });
});
