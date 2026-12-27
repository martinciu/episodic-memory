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
import { dropTextIndex } from '../src/text-index.js';
import { EMBEDDING_DIM } from '../src/embedding-migration.js';

interface Row {
  id: string;
  /** Angle to the query vector in radians: the larger, the farther away. */
  angle: number;
  userMessage?: string;
  isSidechain?: boolean;
}

/** Near the query by meaning, without the word the tests look for. */
const nearRows = (count: number): Row[] =>
  Array.from({ length: count }, (_, i) => ({ id: `near-${i + 1}`, angle: 0.1 * (i + 1) }));

/** Far from the query by meaning, full of the word. */
const wordRows = (count: number): Row[] =>
  Array.from({ length: count }, (_, i) => ({
    id: `word-${i + 1}`,
    angle: 2 + 0.01 * i,
    userMessage: 'needle needle needle',
  }));

let testDir: string;

beforeEach(() => {
  testDir = mkdtempSync(join(tmpdir(), 'episodic-memory-fusion-'));
  process.env.TEST_DB_PATH = join(testDir, 'test.db');
});

afterEach(() => {
  vi.restoreAllMocks();
  delete process.env.TEST_DB_PATH;
  rmSync(testDir, { recursive: true, force: true });
});

function seed(rows: Row[]): void {
  const db = initDatabase();
  for (const { id, angle, userMessage = 'question', isSidechain } of rows) {
    const embedding = new Array(EMBEDDING_DIM).fill(0);
    embedding[0] = Math.cos(angle);
    embedding[1] = Math.sin(angle);
    insertExchange(db, {
      id,
      project: 'proj',
      timestamp: '2026-01-15T12:00:00.000Z',
      userMessage,
      assistantMessage: 'answer',
      archivePath: join(testDir, 'archive', `${id}.jsonl`),
      lineStart: 1,
      lineEnd: 2,
      isSidechain,
    }, embedding);
  }
  db.close();
}

/** As after the vector table was rebuilt, before the rows are embedded again. */
function dropVectors(...ids: string[]): void {
  const db = initDatabase();
  for (const id of ids) db.prepare('DELETE FROM vec_exchanges WHERE id = ?').run(id);
  db.close();
}

const search = (options: SearchOptions = {}, query = 'needle') =>
  searchConversations(query, { mode: 'both', ...options });

const searchIds = async (options: SearchOptions = {}, query = 'needle') =>
  (await search(options, query)).map(result => result.exchange.id);

describe('both mode: the two lists fused by rank', () => {
  it('returns at most limit rows', async () => {
    seed([...nearRows(12), ...wordRows(12)]);

    const ids = await searchIds({ limit: 5 });

    expect(ids).toHaveLength(5);
    expect(new Set(ids).size).toBe(5);
  });

  it('a row that matches by meaning and by words comes first', async () => {
    // Fourth in each list: behind the first `limit` of both, among the first `limit * 3`.
    seed([
      ...nearRows(6),
      { id: 'both', angle: 0.35, userMessage: 'one needle among many other words' },
      ...wordRows(3),
    ]);

    const results = await search({ limit: 2 });

    expect(results[0].exchange.id).toBe('both');
    expect(typeof results[0].similarity).toBe('number');
  });

  it('a row without a vector is found by its words', async () => {
    seed([...nearRows(2), ...wordRows(1)]);
    dropVectors('word-1');

    const results = await search({ limit: 3 });

    const found = results.find(result => result.exchange.id === 'word-1');
    expect(found).toBeDefined();
    expect(found!.similarity).toBeUndefined();
  });

  it('is the mode of a search that names none', async () => {
    seed([...nearRows(2), ...wordRows(1)]);
    dropVectors('word-1');

    const results = await searchConversations('needle', { limit: 3 });

    // Only its words can bring this row.
    expect(results.map(result => result.exchange.id)).toContain('word-1');
  });

  it('puts the main thread before a sidechain with the same text', async () => {
    // Without their penalties both lists would put the sidechain first: it is a hair closer by
    // meaning, and of two equal word scores the id that sorts first wins.
    seed([
      { id: 'a-side', angle: 0.1, userMessage: 'needle', isSidechain: true },
      { id: 'b-main', angle: 0.11, userMessage: 'needle' },
    ]);

    expect(await searchIds()).toEqual(['b-main', 'a-side']);
  });

  it('the same search returns the same order twice, the vector row first on equal scores', async () => {
    // Each row is in one list only, so rows of the same rank score the same.
    seed([...wordRows(2), ...nearRows(2)]);
    dropVectors('word-1', 'word-2');

    const ids = await searchIds({ limit: 4 });

    expect(ids).toEqual(['near-1', 'word-1', 'near-2', 'word-2']);
    expect(await searchIds({ limit: 4 })).toEqual(ids);
  });

  it('a query without words returns the vector results', async () => {
    seed([...nearRows(3), ...wordRows(2)]);

    const ids = await searchIds({ limit: 3 }, '?!');

    expect(ids).toEqual(['near-1', 'near-2', 'near-3']);
    expect(ids).toEqual(await searchIds({ limit: 3, mode: 'vector' }, '?!'));
  });

  it('works without the text index', async () => {
    seed([...nearRows(9), ...wordRows(2)]);
    // A view where a table belongs: the build can't drop it, so it fails.
    const db = initDatabase();
    dropTextIndex(db);
    db.exec('CREATE VIEW text_index_rows AS SELECT 1 AS entry');
    db.close();
    vi.spyOn(console, 'error').mockImplementation(() => {});

    const ids = await searchIds({ limit: 3 });

    expect(ids).toEqual(['near-1', 'near-2', 'near-3']);
    expect(ids).toEqual(await searchIds({ limit: 3, mode: 'vector' }));
  });
});
