import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { spawnSync } from 'child_process';
import { mkdtempSync, readFileSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { fileURLToPath } from 'url';
import { deleteExchange, initDatabase, insertExchange } from '../src/db.js';
import { dropTextIndex } from '../src/text-index.js';
import { EMBEDDING_DIM } from '../src/embedding-migration.js';

const INDEX_CLI = fileURLToPath(new URL('../dist/index-cli.js', import.meta.url));

let testDir: string;
let dbPath: string;

beforeEach(() => {
  testDir = mkdtempSync(join(tmpdir(), 'episodic-memory-vacuum-'));
  dbPath = join(testDir, 'test.db');
  process.env.TEST_DB_PATH = dbPath;
});

afterEach(() => {
  delete process.env.TEST_DB_PATH;
  rmSync(testDir, { recursive: true, force: true });
});

/** 50 rows, and one with a word of its own that is deleted again. */
function seedAndDelete({ rebuildIndex }: { rebuildIndex: boolean }): void {
  const insert = (id: string, userMessage: string) => insertExchange(db, {
    id,
    project: 'proj',
    timestamp: '2026-01-01T00:00:00.000Z',
    userMessage,
    assistantMessage: 'reply',
    archivePath: `/archive/proj/${id}.jsonl`,
    lineStart: 1,
    lineEnd: 2,
  }, new Array(EMBEDDING_DIM).fill(0));

  let db = initDatabase();
  for (let i = 0; i < 50; i++) insert(`row-${i}`, `common words ${i}`);
  insert('deleted', 'xylophonist');
  if (rebuildIndex) {
    dropTextIndex(db);
    db.close();
    db = initDatabase();
  }
  deleteExchange(db, 'deleted');
  db.close();
}

const OLD_INPUT = JSON.stringify({ command: 'x'.repeat(5000) + 'xylophonist' });

/** One tool call with its full input, as versions before 1.6.0-martinciu.9 stored it. */
function seedOldToolInput(): void {
  const db = initDatabase();
  insertExchange(db, {
    id: 'old',
    project: 'proj',
    timestamp: '2026-01-01T00:00:00.000Z',
    userMessage: 'question',
    assistantMessage: 'reply',
    archivePath: '/archive/proj/old.jsonl',
    lineStart: 1,
    lineEnd: 2,
    toolCalls: [{
      id: 'call',
      exchangeId: 'old',
      toolName: 'Bash',
      toolInput: { command: 'short' },
      isError: false,
      timestamp: '2026-01-01T00:00:00.000Z',
    }],
  }, new Array(EMBEDDING_DIM).fill(0));
  db.prepare('UPDATE tool_calls SET tool_input = ?').run(OLD_INPUT);
  db.close();
}

function storedToolInput(): unknown {
  const db = initDatabase();
  try {
    return db.prepare('SELECT tool_input FROM tool_calls').pluck().get();
  } finally {
    db.close();
  }
}

const runVacuum = () => spawnSync(process.execPath, [INDEX_CLI, 'vacuum'], {
  env: { ...process.env, TEST_DB_PATH: dbPath, EPISODIC_MEMORY_CONFIG_DIR: join(testDir, 'config') },
  timeout: 30_000,
  encoding: 'utf-8',
});

describe('index vacuum', () => {
  // Written row by row the index is in many pieces, after a build in one.
  it.each([[false], [true]])('removes the words of deleted conversations from the file (rebuilt: %s)', rebuildIndex => {
    seedAndDelete({ rebuildIndex });

    const result = runVacuum();

    expect(result.status, result.stderr).toBe(0);
    expect(readFileSync(dbPath).includes('xylophonist')).toBe(false);
    const db = initDatabase();
    expect(db.prepare(`SELECT count(*) AS n FROM text_index WHERE text_index MATCH 'common'`).get()).toEqual({ n: 50 });
    db.close();
  });

  it('shortens the tool inputs of old rows, and their full text leaves the file', () => {
    seedOldToolInput();
    expect(readFileSync(dbPath).includes('xylophonist')).toBe(true);

    const first = runVacuum();
    expect(first.status, first.stderr).toBe(0);
    expect(first.stdout).toMatch(/tool inputs\s*: 1 shortened/);
    expect(readFileSync(dbPath).includes('xylophonist')).toBe(false);

    const second = runVacuum();
    expect(second.status, second.stderr).toBe(0);
    expect(second.stdout).toMatch(/tool inputs\s*: 0 shortened/);
  });

  it("exits 1 and names the reason when the inputs can't be shortened", () => {
    seedOldToolInput();
    const db = initDatabase();
    db.exec(`
      CREATE TRIGGER no_update BEFORE UPDATE ON tool_calls
      BEGIN SELECT RAISE(ABORT, 'no writes today'); END
    `);
    db.close();

    const result = runVacuum();

    expect(result.status).toBe(1);
    expect(result.stderr).toContain('no writes today');
    expect(result.stdout).not.toContain('Running VACUUM');
    expect(storedToolInput()).toBe(OLD_INPUT);
  });
});
