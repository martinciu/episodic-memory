import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { mkdtempSync, mkdirSync, writeFileSync, appendFileSync, rmSync, utimesSync } from 'fs';
import { dirname, join } from 'path';
import { tmpdir } from 'os';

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
import { initDatabase } from '../src/db.js';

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

describe('sync: the project of a subagent transcript', () => {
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
    delete process.env.TEST_DB_PATH;
    delete process.env.TEST_ARCHIVE_DIR;
    process.env.EPISODIC_MEMORY_CONFIG_DIR = previousConfigDir;
    rmSync(testDir, { recursive: true, force: true });
  });

  function writeSource(relativePath: string): void {
    const file = join(sourceDir, relativePath);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, exchangeLines(1));
  }

  async function sync(): Promise<void> {
    const result = await syncConversations(sourceDir, archiveDir, { skipSummaries: true });
    expect(result.errors).toEqual([]);
  }

  function query(sql: string, ...params: string[]): unknown[] {
    const db = initDatabase();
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
