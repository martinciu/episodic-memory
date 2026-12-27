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

describe('index vacuum', () => {
  // Written row by row the index is in many pieces, after a build in one.
  it.each([[false], [true]])('removes the words of deleted conversations from the file (rebuilt: %s)', rebuildIndex => {
    seedAndDelete({ rebuildIndex });

    const result = spawnSync(process.execPath, [INDEX_CLI, 'vacuum'], {
      env: { ...process.env, TEST_DB_PATH: dbPath, EPISODIC_MEMORY_CONFIG_DIR: join(testDir, 'config') },
      timeout: 30_000,
      encoding: 'utf-8',
    });

    expect(result.status, result.stderr).toBe(0);
    expect(readFileSync(dbPath).includes('xylophonist')).toBe(false);
    const db = initDatabase();
    expect(db.prepare(`SELECT count(*) AS n FROM text_index WHERE text_index MATCH 'common'`).get()).toEqual({ n: 50 });
    db.close();
  });
});
