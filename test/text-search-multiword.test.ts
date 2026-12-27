import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync, writeFileSync, mkdirSync } from 'fs';
import { join } from 'path';
import { tmpdir } from 'os';
import Database from 'better-sqlite3';

// No model loads: only `both` mode embeds a query, and any vector will do.
vi.mock('../src/embeddings.js', () => ({
  initEmbeddings: vi.fn(async () => {}),
  generateQueryEmbedding: vi.fn(async () => new Array(1024).fill(0.1)),
}));

import { initDatabase, insertExchange } from '../src/db.js';
import { dropTextIndex } from '../src/text-index.js';
import { searchConversations, type SearchOptions } from '../src/search.js';
import { ConversationExchange } from '../src/types.js';

type Seed = Partial<ConversationExchange> & Pick<ConversationExchange, 'id' | 'userMessage'>;

describe('text search: some of the words, best first (#127, #5)', () => {
  let testDir: string;
  const originalDbPath = process.env.TEST_DB_PATH;

  beforeEach(() => {
    testDir = mkdtempSync(join(tmpdir(), 'em-text-multiword-'));
    process.env.TEST_DB_PATH = join(testDir, 'index.sqlite');
  });

  afterEach(() => {
    vi.restoreAllMocks();
    if (originalDbPath === undefined) delete process.env.TEST_DB_PATH;
    else process.env.TEST_DB_PATH = originalDbPath;
    rmSync(testDir, { recursive: true, force: true });
  });

  function seed(...rows: Seed[]): void {
    const archiveDir = join(testDir, 'archive');
    mkdirSync(archiveDir, { recursive: true });
    const db = initDatabase();
    for (const row of rows) {
      const archivePath = join(archiveDir, `${row.id}.jsonl`);
      writeFileSync(archivePath, '{}\n', 'utf-8');
      insertExchange(db, {
        project: 'test-project',
        timestamp: '2026-05-12T20:00:00.000Z',
        assistantMessage: 'ok',
        lineStart: 1,
        lineEnd: 2,
        archivePath,
        harness: 'claude',
        sessionId: `session-${row.id}`,
        ...row,
      }, new Array(1024).fill(0.1));
    }
    db.close();
  }

  /** Rows with none of the words the tests look for: bm25 weighs a word that most rows have at almost nothing. */
  function seedUnrelated(): void {
    seed(...Array.from({ length: 10 }, (_, i) => ({ id: `unrelated-${i}`, userMessage: 'lorem ipsum dolor' })));
  }

  async function searchIds(query: string, options: SearchOptions = {}): Promise<string[]> {
    const results = await searchConversations(query, { mode: 'text', limit: 10, ...options });
    return results.map(result => result.exchange.id);
  }

  it('matches multi-word queries when terms appear non-contiguously', async () => {
    // Repro from #127: words present but not as one contiguous substring.
    seed(
      { id: 'auth-login', userMessage: 'I fixed the authentication bug in the login flow' },
      { id: 'unrelated', userMessage: 'How do I configure logging only?' },
    );

    expect(await searchIds('authentication login')).toEqual(['auth-login']);
  });

  it('still matches a single-word query', async () => {
    seed({ id: 'single-hit', userMessage: 'Discussing authentication strategies' });

    expect(await searchIds('authentication')).toEqual(['single-hit']);
  });

  it('finds an exchange that has only some of the words', async () => {
    seed({ id: 'partial', userMessage: 'authentication only, no other keywords' });

    expect(await searchIds('authentication login')).toEqual(['partial']);
  });

  it('matches terms split across user and assistant messages', async () => {
    seed({
      id: 'split-fields',
      userMessage: 'Please review the authentication changes',
      assistantMessage: 'The login path looks solid.',
    });

    expect(await searchIds('authentication login')).toEqual(['split-fields']);
  });

  it('finds "100%" by its number', async () => {
    seed({ id: 'percent', userMessage: 'Coverage is now 100% for the module' });

    expect(await searchIds('100%')).toEqual(['percent']);
  });

  it('ranks by relevance, not by date', async () => {
    seedUnrelated();
    seed(
      { id: 'both-words', userMessage: 'the authentication of a login', timestamp: '2026-01-01T00:00:00.000Z' },
      { id: 'one-word', userMessage: 'the authentication of a token', timestamp: '2026-03-01T00:00:00.000Z' },
    );

    expect(await searchIds('authentication login')).toEqual(['both-words', 'one-word']);
  });

  it('a rare word outweighs a common one', async () => {
    seed(
      { id: 'rare', userMessage: 'kotlet', timestamp: '2026-01-01T00:00:00.000Z' },
      ...Array.from({ length: 20 }, (_, i) => ({ id: `common-${i}`, userMessage: 'deploy' })),
    );

    const ids = await searchIds('deploy kotlet');

    expect(ids[0]).toBe('rare');
    expect(ids).toHaveLength(10);
  });

  it('newest first on equal scores', async () => {
    seed(
      { id: 'a-older', userMessage: 'rotate the keys', timestamp: '2026-01-01T00:00:00.000Z' },
      { id: 'z-newer', userMessage: 'rotate the keys', timestamp: '2026-03-01T00:00:00.000Z' },
    );

    expect(await searchIds('rotate')).toEqual(['z-newer', 'a-older']);
    // It also decides which of them survives the cut.
    expect(await searchIds('rotate', { limit: 1 })).toEqual(['z-newer']);
  });

  it('by id when the time is equal too', async () => {
    seed(
      { id: 'b-second', userMessage: 'rotate the keys' },
      { id: 'a-first', userMessage: 'rotate the keys' },
    );

    expect(await searchIds('rotate')).toEqual(['a-first', 'b-second']);
    // It also decides which of them survives the cut.
    expect(await searchIds('rotate', { limit: 1 })).toEqual(['a-first']);
  });

  it('case and Polish diacritics don\'t matter', async () => {
    seed(
      { id: 'polish', userMessage: 'ŁÓDŹ księgowania' },
      { id: 'plain', userMessage: 'lodz' },
    );

    expect((await searchIds('lodz')).sort()).toEqual(['plain', 'polish']);
    expect((await searchIds('Łódź')).sort()).toEqual(['plain', 'polish']);
    expect(await searchIds('KSIEGOWANIA')).toEqual(['polish']);
  });

  it('a decomposed query finds composed text, and the other way round', async () => {
    // The compound phrase finds these rows even without NFC; test/text-query.test.ts covers NFC itself.
    seed(
      { id: 'composed', userMessage: 'księgowania'.normalize('NFC') },
      { id: 'decomposed', userMessage: 'żółte'.normalize('NFD') },
    );

    expect(await searchIds('księgowania'.normalize('NFD'))).toEqual(['composed']);
    expect(await searchIds('żółte'.normalize('NFC'))).toEqual(['decomposed']);
  });

  it('an exact compound name outranks its parts', async () => {
    seedUnrelated();
    seed(
      { id: 'compound', userMessage: 'import charm.land now', timestamp: '2026-01-01T00:00:00.000Z' },
      { id: 'apart', userMessage: 'charm of land', timestamp: '2026-03-01T00:00:00.000Z' },
      { id: 'reversed', userMessage: 'land of charm', timestamp: '2026-04-01T00:00:00.000Z' },
    );

    const ids = await searchIds('charm.land');

    expect(ids).toHaveLength(3);
    expect(ids[0]).toBe('compound');
  });

  it('an exact word outranks a shared beginning', async () => {
    seedUnrelated();
    seed(
      { id: 'redis', userMessage: 'restart redis', timestamp: '2026-01-01T00:00:00.000Z' },
      { id: 'redirect', userMessage: 'restart redirect', timestamp: '2026-03-01T00:00:00.000Z' },
    );

    expect(await searchIds('redis')).toEqual(['redis', 'redirect']);
  });

  it('operators and quotes in a query are harmless', async () => {
    seed(
      { id: 'rocket', userMessage: '🚀deploy went out' },
      { id: 'quoted', userMessage: 'the a"b marker' },
    );

    for (const query of ['foo" OR (NEAR *', '-x', 'user_message:foo', 'nul\0byte', '"', '*']) {
      await expect(searchIds(query), query).resolves.toEqual([]);
    }
    expect(await searchIds('🚀deploy')).toEqual(['rocket']);
    expect(await searchIds('a"b')).toEqual(['quoted']);
  });

  it('a query without words finds nothing in text mode', async () => {
    seed({ id: 'punctuation', userMessage: 'what?! really' });

    expect(await searchIds('?!')).toEqual([]);
    expect(await searchIds('   ')).toEqual([]);
  });

  it.each<[string, SearchOptions, Partial<Seed>, Partial<Seed>]>([
    ['project', { project: 'wanted' }, {}, { project: 'wanted' }],
    ['session_id', { session_id: 'wanted' }, {}, { sessionId: 'wanted' }],
    ['git_branch', { git_branch: 'wanted' }, {}, { gitBranch: 'wanted' }],
    ['after', { after: '2026-06-01' }, {}, { timestamp: '2026-07-01T12:00:00.000Z' }],
    ['before', { before: '2026-04-01' }, {}, { timestamp: '2026-03-01T12:00:00.000Z' }],
    ['include_sidechains: false', { include_sidechains: false }, { isSidechain: true }, {}],
  ])('filters apply before the list is cut: %s', async (_name, options, betterFields, targetFields) => {
    seed(
      ...Array.from({ length: 15 }, (_, i) => ({ id: `better-${i}`, userMessage: 'vacuum vacuum vacuum', ...betterFields })),
      { id: 'target', userMessage: 'one vacuum among many other words here', ...targetFields },
    );

    expect(await searchIds('vacuum', { ...options, limit: 1 })).toEqual(['target']);
  });

  describe('without a text index', () => {
    /** A view where a table belongs: the build can't drop it, so it fails. */
    function unbuildableIndex(): void {
      seed({ id: 'row', userMessage: 'authentication' });
      const db = initDatabase();
      dropTextIndex(db);
      db.exec('CREATE VIEW text_index_rows AS SELECT 1 AS entry');
      db.close();
    }

    it('text mode says why the index isn\'t built', async () => {
      unbuildableIndex();
      vi.spyOn(console, 'error').mockImplementation(() => {});
      const close = vi.spyOn(Database.prototype, 'close');

      const error = await searchIds('authentication').catch(thrown => thrown);

      expect(error.message).toMatch(/the text index couldn't be built \(use DROP VIEW .*\)/);
      expect(error.cause).toMatchObject({ code: 'SQLITE_ERROR' });
      expect(close).toHaveBeenCalledTimes(1);
    });

    it('both mode says so once and returns the vector results', async () => {
      unbuildableIndex();
      const stderr = vi.spyOn(console, 'error').mockImplementation(() => {});

      expect(await searchIds('authentication', { mode: 'both' })).toEqual(['row']);

      const lines = stderr.mock.calls.map(args => args.join(' '));
      expect(lines.filter(line => line.includes('went by meaning only'))).toHaveLength(1);
    });

    it('both mode tells the caller instead, when it asks', async () => {
      unbuildableIndex();
      const stderr = vi.spyOn(console, 'error').mockImplementation(() => {});
      const onWarning = vi.fn();

      expect(await searchIds('authentication', { mode: 'both', onWarning })).toEqual(['row']);

      expect(onWarning.mock.calls).toEqual([[
        expect.stringMatching(/couldn't be built \(use DROP VIEW .*\), so this search went by meaning only/),
      ]]);
      expect(stderr.mock.calls.map(args => args.join(' ')).join()).not.toContain('meaning only');
    });
  });

  describe('with a damaged text index', () => {
    /** The words themselves are zeroed: the counts still agree, so the check on open passes. */
    function damagedIndex(): void {
      seed({ id: 'row', userMessage: 'authentication' });
      const db = initDatabase();
      // Shadow tables are read-only to an ordinary connection.
      db.unsafeMode(true);
      db.exec('UPDATE text_index_data SET block = zeroblob(length(block)) WHERE id > 10');
      db.close();
    }

    it('text mode says so, and the next search works again', async () => {
      damagedIndex();
      vi.spyOn(console, 'error').mockImplementation(() => {});
      const close = vi.spyOn(Database.prototype, 'close');

      const error = await searchIds('authentication').catch(thrown => thrown);

      expect(error.message).toMatch(/the text index is damaged \(.*\)\. The next search tries to build it again/);
      expect(error.cause).toMatchObject({ code: expect.stringMatching(/^SQLITE_CORRUPT/) });
      expect(close).toHaveBeenCalledTimes(1);
      expect(await searchIds('authentication')).toEqual(['row']);
    });

    it('new exchanges can still be written after a search found the damage', async () => {
      damagedIndex();
      vi.spyOn(console, 'error').mockImplementation(() => {});
      await searchIds('authentication').catch(() => {});

      seed({ id: 'later', userMessage: 'authentication again' });

      expect((await searchIds('authentication')).sort()).toEqual(['later', 'row']);
    });

    it('both mode says so once and returns the vector results', async () => {
      damagedIndex();
      const stderr = vi.spyOn(console, 'error').mockImplementation(() => {});

      expect(await searchIds('authentication', { mode: 'both' })).toEqual(['row']);

      expect(stderr.mock.calls.map(args => args.join(' '))).toEqual([
        expect.stringMatching(/the text index is damaged \(.*\), so this search went by meaning only/),
      ]);
    });

    it('does not blame the index for another error', async () => {
      seed({ id: 'row', userMessage: 'authentication' });

      const error = await searchIds('authentication', { limit: NaN }).catch(thrown => thrown);

      expect(error.message).toBe('datatype mismatch');
      expect(await searchIds('authentication')).toEqual(['row']);
    });
  });
});
