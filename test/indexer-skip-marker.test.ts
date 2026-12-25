import { describe, it, expect, beforeEach, afterEach, vi, type MockInstance } from 'vitest';
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'fs';
import { randomUUID } from 'crypto';
import { join } from 'path';
import { tmpdir } from 'os';
import Database from 'better-sqlite3';

// No model loads and no Claude calls: mock the embedding backend and the
// summarizer. indexer.ts imports both statically, so vi.mock registered here
// intercepts them.
vi.mock('../src/embeddings.js', () => ({
  initEmbeddings: vi.fn(async () => {}),
  generateExchangeEmbedding: vi.fn(async () => new Array(1024).fill(0)),
  generateQueryEmbedding: vi.fn(),
  generateEmbedding: vi.fn(),
  initEmbeddingsFailed: false,
}));
vi.mock('../src/summarizer.js', () => ({
  summarizeConversation: vi.fn(async () => 'Mock summary'),
}));

// The real marker check, wrapped so that tests can count its calls: it streams a whole file.
vi.mock('../src/sync.js', async importOriginal => {
  const actual = await importOriginal<typeof import('../src/sync.js')>();
  return { ...actual, shouldSkipConversation: vi.fn(actual.shouldSkipConversation) };
});

import { generateExchangeEmbedding } from '../src/embeddings.js';
import { indexConversations, indexSession, indexUnprocessed } from '../src/indexer.js';
import { summarizeConversation } from '../src/summarizer.js';
import { shouldSkipConversation } from '../src/sync.js';
import { suppressConsole } from './test-utils.js';

const MARKER = '<INSTRUCTIONS-TO-EPISODIC-MEMORY>DO NOT INDEX THIS CHAT</INSTRUCTIONS-TO-EPISODIC-MEMORY>';
const MARKED_SID = '11111111-1111-4111-8111-111111111111';
const PLAIN_SID = '22222222-2222-4222-8222-222222222222';

// One exchange. The reply matters: without it the parser yields no exchange, and a marked
// transcript would stay out of the index whether or not its marker is honored.
function exchangeLines(sessionId: string, question: string): string {
  const userUuid = randomUUID();
  const user = {
    type: 'user',
    uuid: userUuid,
    parentUuid: null,
    sessionId,
    isSidechain: false,
    timestamp: '2026-01-01T00:00:00.000Z',
    message: { role: 'user', content: question },
  };
  const assistant = {
    type: 'assistant',
    uuid: randomUUID(),
    parentUuid: userUuid,
    sessionId,
    isSidechain: false,
    timestamp: '2026-01-01T00:00:01.000Z',
    message: { role: 'assistant', content: [{ type: 'text', text: 'the answer' }] },
  };
  return JSON.stringify(user) + '\n' + JSON.stringify(assistant) + '\n';
}

describe('indexer: transcripts marked DO NOT INDEX are archived but not indexed (#38)', () => {
  let testDir: string;
  let dbPath: string;
  let markedSource: string;
  let plainSource: string;
  let markedArchive: string;
  let plainArchive: string;
  let restoreConsole: () => void;
  let log: MockInstance<typeof console.log>;

  beforeEach(() => {
    testDir = mkdtempSync(join(tmpdir(), 'em-indexer-marker-'));
    const projectsDir = join(testDir, 'projects');
    const archiveDir = join(testDir, 'archive');
    dbPath = join(testDir, 'test.db');
    mkdirSync(join(projectsDir, 'project-a'), { recursive: true });
    mkdirSync(join(testDir, 'config'), { recursive: true });

    markedSource = join(projectsDir, 'project-a', `${MARKED_SID}.jsonl`);
    plainSource = join(projectsDir, 'project-a', `${PLAIN_SID}.jsonl`);
    markedArchive = join(archiveDir, 'project-a', `${MARKED_SID}.jsonl`);
    plainArchive = join(archiveDir, 'project-a', `${PLAIN_SID}.jsonl`);

    process.env.TEST_PROJECTS_DIR = projectsDir;
    process.env.TEST_ARCHIVE_DIR = archiveDir;
    process.env.TEST_DB_PATH = dbPath;
    process.env.EPISODIC_MEMORY_CONFIG_DIR = join(testDir, 'config');

    vi.mocked(summarizeConversation).mockClear();
    vi.mocked(generateExchangeEmbedding).mockClear();
    vi.mocked(shouldSkipConversation).mockClear();
    restoreConsole = suppressConsole();
    log = vi.spyOn(console, 'log');
  });

  afterEach(() => {
    log.mockRestore();
    restoreConsole();
    delete process.env.TEST_PROJECTS_DIR;
    delete process.env.TEST_ARCHIVE_DIR;
    delete process.env.TEST_DB_PATH;
    delete process.env.EPISODIC_MEMORY_CONFIG_DIR;
    try { rmSync(testDir, { recursive: true, force: true }); } catch {}
  });

  function writeMarked(): void {
    writeFileSync(markedSource, exchangeLines(MARKED_SID, MARKER), 'utf-8');
  }

  function writePlain(): void {
    writeFileSync(plainSource, exchangeLines(PLAIN_SID, 'a plain question'), 'utf-8');
  }

  function rowCount(archivePath: string): number {
    const db = new Database(dbPath);
    const row = db.prepare('SELECT COUNT(*) as count FROM exchanges WHERE archive_path = ?').get(archivePath) as { count: number };
    db.close();
    return row.count;
  }

  const printed = () => log.mock.calls.map(call => String(call[0]));

  function expectOnlyPlainIndexed(): void {
    expect(rowCount(markedArchive)).toBe(0);
    expect(existsSync(markedArchive)).toBe(true);
    expect(existsSync(markedArchive.replace('.jsonl', '-summary.txt'))).toBe(false);
    expect(rowCount(plainArchive)).toBe(1);
    expect(summarizeConversation).toHaveBeenCalledTimes(1);
  }

  it('indexConversations skips a marked transcript', async () => {
    writeMarked();
    writePlain();
    await indexConversations(undefined, undefined, 1, false);
    expectOnlyPlainIndexed();
    expect(printed()).toContain(`  Skipped ${MARKED_SID}.jsonl (marked DO NOT INDEX)`);
  });

  it('indexUnprocessed skips a marked transcript', async () => {
    writeMarked();
    writePlain();
    await indexUnprocessed(1, false);
    expectOnlyPlainIndexed();
    expect(printed()).toContain('Marked DO NOT INDEX, so not indexed: 1');
  });

  it('indexSession skips a marked transcript', async () => {
    writeMarked();
    writePlain();
    await indexSession(MARKED_SID, 1, false);
    expect(rowCount(markedArchive)).toBe(0);
    expect(rowCount(plainArchive)).toBe(0);
    expect(existsSync(markedArchive)).toBe(true);
    expect(summarizeConversation).not.toHaveBeenCalled();
    expect(generateExchangeEmbedding).not.toHaveBeenCalled();
    expect(printed()).toContain(`Skipped ${MARKED_SID}.jsonl (marked DO NOT INDEX)`);
    expect(printed().filter(line => line.startsWith('✅ Indexed session'))).toEqual([]);
  });

  it('indexSession checks the marked session itself, not the transcript of one of its subagents', async () => {
    writeMarked();
    const subagent = join('project-a', MARKED_SID, 'subagents', 'agent-abc123.jsonl');
    mkdirSync(join(testDir, 'projects', 'project-a', MARKED_SID, 'subagents'), { recursive: true });
    writeFileSync(join(testDir, 'projects', subagent), exchangeLines(MARKED_SID, 'a delegated question'), 'utf-8');
    await indexSession(MARKED_SID, 1, false);
    expect(rowCount(markedArchive)).toBe(0);
    expect(rowCount(join(testDir, 'archive', subagent))).toBe(0);
    expect(printed()).toContain(`Skipped ${MARKED_SID}.jsonl (marked DO NOT INDEX)`);
  });

  it.each([
    ['indexConversations', () => indexConversations(undefined, undefined, 1, false)],
    ['indexSession', () => indexSession(MARKED_SID, 1, false)],
  ])('%s checks the source, not an older archive copy', async (_name, run) => {
    writeMarked();
    mkdirSync(join(testDir, 'archive', 'project-a'), { recursive: true });
    writeFileSync(markedArchive, exchangeLines(MARKED_SID, 'asked before the marker was added'), 'utf-8');
    await run();
    expect(rowCount(markedArchive)).toBe(0);
    expect(summarizeConversation).not.toHaveBeenCalled();
  });

  it('indexUnprocessed keeps the rows of a transcript marked later and adds none', async () => {
    writePlain();
    await indexUnprocessed(1, true);
    expect(rowCount(plainArchive)).toBe(1);

    appendFileSync(plainSource, exchangeLines(PLAIN_SID, MARKER), 'utf-8');
    await indexUnprocessed(1, true);
    expect(rowCount(plainArchive)).toBe(1);
  });

  it('indexUnprocessed checks only transcripts with something to index', async () => {
    writeMarked();
    writePlain();
    await indexUnprocessed(1, true);
    vi.mocked(shouldSkipConversation).mockClear();

    await indexUnprocessed(1, true);
    expect(vi.mocked(shouldSkipConversation).mock.calls).toEqual([[markedSource]]);
  });
});
