import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { appendFileSync, mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from 'fs';
import { join } from 'path';
import { tmpdir } from 'os';

// No model loads and no Claude calls.
vi.mock('../src/embeddings.js', () => ({
  initEmbeddings: vi.fn(async () => {}),
  generateExchangeEmbedding: vi.fn(async () => new Array(1024).fill(0)),
  generateQueryEmbedding: vi.fn(),
  generateEmbedding: vi.fn(),
}));
vi.mock('../src/summarizer.js', () => ({
  summarizeConversation: vi.fn(async () => 'Mock summary'),
  isAuthFailure: () => false,
}));

import { initDatabase } from '../src/db.js';
import { generateExchangeEmbedding } from '../src/embeddings.js';
import { indexConversations, indexSession, indexUnprocessed } from '../src/indexer.js';
import { addExcludedPrompt } from '../src/prompt-rules.js';
import { pruneMatching } from '../src/prune.js';
import { summarizeConversation } from '../src/summarizer.js';
import { syncConversations } from '../src/sync.js';
import { repairIndex, verifyIndex } from '../src/verify.js';
import { suppressConsole } from './test-utils.js';

const PROMPT = 'Review this change for security vulnerabilities.';
const AUTOMATED = '11111111-1111-4111-8111-111111111111';
const MIXED = '22222222-2222-4222-8222-222222222222';

/**
 * `prune --match` leaves the transcripts in place, so every path that indexes them has
 * to leave the pruned prompts out. In MIXED the prompt comes last: pruning it lowers the
 * last indexed line, so `--cleanup` sees those lines as new again.
 */
describe('pruned prompts stay out of the index', () => {
  let testDir: string;
  let projectsDir: string;
  let archiveDir: string;
  let restoreConsole: () => void;
  let previousConfigDir: string | undefined;

  const source = (session: string) => join(projectsDir, 'project', `${session}.jsonl`);

  const exchange = (session: string, question: string) =>
    [
      { type: 'user', sessionId: session, timestamp: '2026-01-01T00:00:00Z', message: { role: 'user', content: question } },
      { type: 'assistant', sessionId: session, timestamp: '2026-01-01T00:00:01Z', message: { role: 'assistant', content: 'Reply' } },
    ].map(line => JSON.stringify(line) + '\n').join('');

  function indexedPrompts(): string[] {
    const db = initDatabase();
    const rows = db.prepare('SELECT user_message AS prompt FROM exchanges ORDER BY user_message').all();
    db.close();
    return (rows as Array<{ prompt: string }>).map(row => row.prompt);
  }

  const embeddedPrompts = () => vi.mocked(generateExchangeEmbedding).mock.calls.map(([prompt]) => prompt);

  beforeEach(async () => {
    restoreConsole = suppressConsole();
    testDir = mkdtempSync(join(tmpdir(), 'em-excluded-prompts-'));
    projectsDir = join(testDir, 'projects');
    archiveDir = join(testDir, 'archive');
    mkdirSync(join(projectsDir, 'project'), { recursive: true });
    previousConfigDir = process.env.EPISODIC_MEMORY_CONFIG_DIR;
    process.env.EPISODIC_MEMORY_CONFIG_DIR = join(testDir, 'config');
    process.env.TEST_PROJECTS_DIR = projectsDir;
    process.env.TEST_ARCHIVE_DIR = archiveDir;
    process.env.TEST_DB_PATH = join(testDir, 'test.db');

    writeFileSync(source(AUTOMATED), exchange(AUTOMATED, PROMPT));
    writeFileSync(source(MIXED), exchange(MIXED, 'A real question') + exchange(MIXED, PROMPT));
    await indexUnprocessed(1, true);
    expect(indexedPrompts()).toEqual(['A real question', PROMPT, PROMPT]);

    addExcludedPrompt(PROMPT);
    const db = initDatabase();
    pruneMatching(db, PROMPT);
    db.close();
    vi.mocked(generateExchangeEmbedding).mockClear();
    vi.mocked(summarizeConversation).mockClear();
  });

  afterEach(() => {
    delete process.env.TEST_PROJECTS_DIR;
    delete process.env.TEST_ARCHIVE_DIR;
    delete process.env.TEST_DB_PATH;
    process.env.EPISODIC_MEMORY_CONFIG_DIR = previousConfigDir;
    restoreConsole();
    rmSync(testDir, { recursive: true, force: true });
  });

  it.each([
    ['index --cleanup', () => indexUnprocessed(1, true)],
    ['index and --rebuild', () => indexConversations(undefined, undefined, 1, true)],
    ['index --session', async () => { await indexSession(AUTOMATED, 1, true); await indexSession(MIXED, 1, true); }],
  ])('through %s', async (_name, index) => {
    await index();
    expect(indexedPrompts()).toEqual(['A real question']);
    expect(embeddedPrompts()).not.toContain(PROMPT);
  });

  it('through a sync of conversations that changed, which also asks for no summary of them', async () => {
    appendFileSync(source(MIXED), exchange(MIXED, 'Another real question'));
    const later = new Date(Date.now() + 60_000);
    for (const session of [AUTOMATED, MIXED]) utimesSync(source(session), later, later);

    const result = await syncConversations(projectsDir, archiveDir);

    expect(result.errors).toEqual([]);
    expect(result.copied).toBe(2);
    expect(indexedPrompts()).toEqual(['A real question', 'Another real question']);
    expect(embeddedPrompts()).toEqual(['Another real question']);
    const summarized = vi.mocked(summarizeConversation).mock.calls.map(([exchanges]) => exchanges.map(e => e.userMessage));
    expect(summarized).toEqual([['A real question', 'Another real question']]);
  });

  it('through index --repair of a conversation that needs one', async () => {
    const db = initDatabase();
    db.prepare('DELETE FROM exchanges').run();
    db.close();

    const issues = await verifyIndex({ noSummaries: true });
    expect(issues.unindexed).toHaveLength(1);
    await repairIndex(issues, { noSummaries: true });

    expect(indexedPrompts()).toEqual(['A real question']);
    expect(embeddedPrompts()).toEqual(['A real question']);
  });
});
