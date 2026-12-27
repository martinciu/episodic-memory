import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import {
  appendFileSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync,
} from 'fs';
import { join } from 'path';
import { tmpdir } from 'os';
import { execFileSync } from 'child_process';
import Database from 'better-sqlite3';

// No model loads and no Claude calls.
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

// The real function, wrapped so that a test can see its calls.
vi.mock('../src/clone-file.js', async importOriginal => {
  const actual = await importOriginal<typeof import('../src/clone-file.js')>();
  return { ...actual, cloneOrCopyFile: vi.fn(actual.cloneOrCopyFile) };
});

import { cloneOrCopyFile } from '../src/clone-file.js';
import { indexConversations, indexSession, indexUnprocessed } from '../src/indexer.js';
import { syncConversations } from '../src/sync.js';
import { suppressConsole } from './test-utils.js';

const SID = '33333333-3333-4333-8333-333333333333';
const LONG_AGO = new Date('2001-01-01T00:00:00Z');

function exchangeLines(question: string): string {
  return [
    { type: 'user', message: { role: 'user', content: question }, timestamp: '2001-01-01T00:00:00Z' },
    { type: 'assistant', message: { role: 'assistant', content: 'Reply' }, timestamp: '2001-01-01T00:00:01Z' },
  ].map(line => JSON.stringify(line) + '\n').join('');
}

describe('transcripts are cloned into the archive (#25)', () => {
  let testDir: string;
  let projectsDir: string;
  let archiveDir: string;
  let original: string;
  let archived: string;
  let previousConfigDir: string | undefined;
  let restoreConsole: () => void;

  beforeEach(() => {
    testDir = mkdtempSync(join(tmpdir(), 'em-archive-clone-'));
    projectsDir = join(testDir, 'projects');
    archiveDir = join(testDir, 'archive');
    original = join(projectsDir, 'project', `${SID}.jsonl`);
    archived = join(archiveDir, 'project', `${SID}.jsonl`);
    mkdirSync(join(projectsDir, 'project'), { recursive: true });
    writeFileSync(original, exchangeLines('a question'));
    utimesSync(original, LONG_AGO, LONG_AGO);

    process.env.TEST_PROJECTS_DIR = projectsDir;
    process.env.TEST_ARCHIVE_DIR = archiveDir;
    process.env.TEST_DB_PATH = join(testDir, 'test.db');
    previousConfigDir = process.env.EPISODIC_MEMORY_CONFIG_DIR;
    process.env.EPISODIC_MEMORY_CONFIG_DIR = join(testDir, 'config');
    vi.mocked(cloneOrCopyFile).mockClear();
    restoreConsole = suppressConsole();
  });

  afterEach(() => {
    restoreConsole();
    delete process.env.TEST_PROJECTS_DIR;
    delete process.env.TEST_ARCHIVE_DIR;
    delete process.env.TEST_DB_PATH;
    if (previousConfigDir === undefined) delete process.env.EPISODIC_MEMORY_CONFIG_DIR;
    else process.env.EPISODIC_MEMORY_CONFIG_DIR = previousConfigDir;
    if (process.platform === 'darwin') execFileSync('/usr/bin/chflags', ['-R', 'nouchg', testDir]);
    rmSync(testDir, { recursive: true, force: true });
  });

  const indexCommands: Array<[string, () => Promise<void>]> = [
    ['indexConversations', () => indexConversations(undefined, undefined, 1, true)],
    ['indexSession', () => indexSession(SID, 1, true)],
    ['indexUnprocessed', () => indexUnprocessed(1, true)],
  ];
  const syncOnly = () => syncConversations(projectsDir, archiveDir, { skipIndex: true, skipSummaries: true });

  it.each(indexCommands)('%s copies with cloneOrCopyFile', async (_name, run) => {
    await run();
    expect(vi.mocked(cloneOrCopyFile).mock.calls).toEqual([[original, archived]]);
  });

  // A clone keeps the mtime of its source, a full copy gets the current time.
  describe.runIf(process.platform === 'darwin')('on this Mac', () => {
    it.each(indexCommands)('%s makes a clone', async (_name, run) => {
      await run();
      expect(readFileSync(archived)).toEqual(readFileSync(original));
      expect(statSync(archived).mtimeMs).toBe(LONG_AGO.getTime());
    });

    it('indexUnprocessed replaces an older archive copy with a clone', async () => {
      await indexUnprocessed(1, true);
      appendFileSync(original, exchangeLines('a second question'));
      const later = new Date('2002-01-01T00:00:00Z');
      utimesSync(original, later, later);

      await indexUnprocessed(1, true);
      expect(readFileSync(archived)).toEqual(readFileSync(original));
      expect(statSync(archived).mtimeMs).toBe(later.getTime());
    });

    // Locked in Finder, for example to keep Claude Code from deleting it.
    it('sync archives and indexes a locked transcript', async () => {
      execFileSync('/usr/bin/chflags', ['uchg', original]);
      const result = await syncConversations(projectsDir, archiveDir, { skipSummaries: true });

      expect(result).toMatchObject({ copied: 1, indexed: 1, errors: [] });
      expect(readdirSync(join(archiveDir, 'project'))).toEqual([`${SID}.jsonl`]);
      const db = new Database(process.env.TEST_DB_PATH!, { readonly: true });
      expect(db.prepare('SELECT COUNT(*) AS rows FROM exchanges').get()).toEqual({ rows: 1 });
      db.close();
    });

    it('sync refreshes an archived file whose original was locked when `index` copied it', async () => {
      execFileSync('/usr/bin/chflags', ['uchg', original]);
      await indexConversations(undefined, undefined, 1, true);
      execFileSync('/usr/bin/chflags', ['nouchg', original]);
      appendFileSync(original, exchangeLines('a second question'));

      expect(await syncOnly()).toMatchObject({ copied: 1, errors: [] });
      expect(readFileSync(archived)).toEqual(readFileSync(original));
    });
  });

  it('sync copies again when the original grew during the copy', async () => {
    const real = vi.mocked(cloneOrCopyFile).getMockImplementation()!;
    vi.mocked(cloneOrCopyFile).mockImplementationOnce((src, dest) => {
      real(src, dest);
      appendFileSync(src, exchangeLines('asked during the copy'));
    });
    expect(await syncOnly()).toMatchObject({ copied: 1, errors: [] });
    expect(readFileSync(archived)).not.toEqual(readFileSync(original));

    expect(await syncOnly()).toMatchObject({ copied: 1, errors: [] });
    expect(readFileSync(archived)).toEqual(readFileSync(original));
  });

  // sync sets the mtime itself, so it can't show whether the copy is a clone.
  it('syncConversations clones into its temp file', async () => {
    const result = await syncOnly();
    expect(result.copied).toBe(1);
    expect(vi.mocked(cloneOrCopyFile).mock.calls).toEqual([
      [original, expect.stringMatching(/\.jsonl\.tmp\.\d+$/)],
    ]);
  });

  it('sync has nothing to copy after indexConversations', async () => {
    await indexConversations(undefined, undefined, 1, true);
    // What a clone has. A plain copy is newer than the original, which would prove less.
    utimesSync(archived, LONG_AGO, LONG_AGO);
    expect(await syncOnly()).toMatchObject({ copied: 0, skipped: 1, errors: [] });
  });
});
