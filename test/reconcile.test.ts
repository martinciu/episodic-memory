import { describe, it, expect, beforeEach, afterEach, vi, type Mock } from 'vitest';
import { createHash } from 'crypto';
import { mkdtempSync, rmSync } from 'fs';
import { join } from 'path';
import { tmpdir } from 'os';
import type Database from 'better-sqlite3';

import { initDatabase, insertExchange } from '../src/db.js';
import {
  diffRows,
  loadIndexedTranscripts,
  reconcileConversation,
  type EmbedExchange,
} from '../src/reconcile.js';
import type { ConversationExchange, ToolCall } from '../src/types.js';

const ARCHIVE_PATH = '/archive/project/session.jsonl';
const OTHER_PATH = '/archive/project/other.jsonl';
const LONG_AGO = 1000;

function exchange(
  start: number,
  end: number,
  overrides: Partial<ConversationExchange> = {}
): ConversationExchange {
  const archivePath = overrides.archivePath ?? ARCHIVE_PATH;
  return {
    id: createHash('md5').update(`${archivePath}:${start}-${end}`).digest('hex'),
    project: 'project',
    timestamp: '2026-01-01T00:00:00Z',
    userMessage: `prompt at line ${start}`,
    assistantMessage: `answer ending at line ${end}`,
    archivePath,
    lineStart: start,
    lineEnd: end,
    ...overrides,
  };
}

/** The exchange with tool calls of the given ids attached to it, as the parser builds them. */
function withToolCalls(base: ConversationExchange, ...ids: string[]): ConversationExchange {
  const toolCalls: ToolCall[] = ids.map(id => ({
    id,
    exchangeId: base.id,
    toolName: 'Bash',
    isError: false,
    timestamp: base.timestamp,
  }));
  return { ...base, toolCalls };
}

const vector = () => new Array(1024).fill(0);

describe('diffRows', () => {
  it('diffRows splits rows into insert, stale and unchanged', () => {
    const [a, b, c] = [exchange(1, 2), exchange(3, 4), exchange(5, 6)];

    expect(diffRows(new Set([a.id, b.id]), [b, c])).toEqual({
      toInsert: [c],
      staleIds: [a.id],
      unchanged: 1,
    });
  });

  it('diffRows never marks rows stale when the parse is empty', () => {
    expect(diffRows(new Set([exchange(1, 2).id]), [])).toEqual({
      toInsert: [],
      staleIds: [],
      unchanged: 0,
    });
  });
});

describe('loadIndexedTranscripts', () => {
  let testDir: string;
  let db: Database.Database;

  beforeEach(() => {
    testDir = mkdtempSync(join(tmpdir(), 'em-reconcile-test-'));
    process.env.TEST_DB_PATH = join(testDir, 'test.db');
    db = initDatabase();
  });

  afterEach(() => {
    db.close();
    delete process.env.TEST_DB_PATH;
    rmSync(testDir, { recursive: true, force: true });
  });

  function seed(e: ConversationExchange, lastIndexed: number | null): string {
    insertExchange(db, e, vector());
    db.prepare('UPDATE exchanges SET last_indexed = ? WHERE id = ?').run(lastIndexed, e.id);
    return e.id;
  }

  it('gives all ids, the highest line end and the newest last_indexed of each transcript', () => {
    const ids = [
      seed(exchange(5, 6), null),
      seed(exchange(7, 9), 2000),
      seed(exchange(1, 2), 3000),
      seed(exchange(3, 4), 1000),
    ];
    const otherIds = [
      seed(exchange(1, 2, { archivePath: OTHER_PATH }), null),
      seed(exchange(3, 4, { archivePath: OTHER_PATH }), null),
    ];

    expect(loadIndexedTranscripts(db)).toEqual(new Map([
      [ARCHIVE_PATH, { ids: new Set(ids), maxLineEnd: 9, lastIndexed: 3000 }],
      [OTHER_PATH, { ids: new Set(otherIds), maxLineEnd: 4, lastIndexed: null }],
    ]));
  });
});

describe('reconcileConversation', () => {
  let testDir: string;
  let db: Database.Database;
  let embed: Mock<EmbedExchange>;

  beforeEach(() => {
    testDir = mkdtempSync(join(tmpdir(), 'em-reconcile-test-'));
    process.env.TEST_DB_PATH = join(testDir, 'test.db');
    db = initDatabase();
    embed = vi.fn<EmbedExchange>(async () => vector());
  });

  afterEach(() => {
    db.close();
    delete process.env.TEST_DB_PATH;
    delete process.env.EPISODIC_MEMORY_MAX_MESSAGE_BYTES;
    rmSync(testDir, { recursive: true, force: true });
  });

  /** Index exchanges as an earlier run would have, with an old last_indexed. */
  function seed(...exchanges: ConversationExchange[]): void {
    for (const e of exchanges) insertExchange(db, e, vector());
    db.prepare('UPDATE exchanges SET last_indexed = ?').run(LONG_AGO);
  }

  function reconcile(exchanges: ConversationExchange[]) {
    return reconcileConversation(db, ARCHIVE_PATH, exchanges, embed);
  }

  function rows(archivePath = ARCHIVE_PATH): Array<Record<string, any>> {
    return db
      .prepare('SELECT * FROM exchanges WHERE archive_path = ? ORDER BY line_start')
      .all(archivePath) as Array<Record<string, any>>;
  }

  function vectors(): Array<{ id: string; embedding: Buffer }> {
    return db
      .prepare('SELECT id, embedding FROM vec_exchanges ORDER BY id')
      .all() as Array<{ id: string; embedding: Buffer }>;
  }

  const vectorIds = () => vectors().map(v => v.id);

  function toolCallRows(): unknown[] {
    return db.prepare('SELECT id, exchange_id FROM tool_calls ORDER BY id').all();
  }

  it('replaces a cut exchange', async () => {
    seed(exchange(1, 4));
    const grown = exchange(1, 9);

    const result = await reconcile([grown]);

    expect(result).toEqual({ inserted: 1, removed: 1, unchanged: 0, truncated: 0 });
    expect(rows().map(r => [r.id, r.line_end])).toEqual([[grown.id, 9]]);
    expect(vectorIds()).toEqual([grown.id]);
  });

  it('merges an old prompt + skill-body split into one row', async () => {
    seed(
      exchange(1, 3, { userMessage: 'run the skill' }),
      exchange(4, 9, { userMessage: 'the skill body' })
    );
    const merged = exchange(1, 9, { userMessage: 'run the skill' });

    const result = await reconcile([merged]);

    expect(result).toEqual({ inserted: 1, removed: 2, unchanged: 0, truncated: 0 });
    expect(rows().map(r => [r.id, r.user_message])).toEqual([[merged.id, 'run the skill']]);
    expect(vectorIds()).toEqual([merged.id]);
  });

  it('does not re-embed unchanged rows', async () => {
    const [first, second, added] = [exchange(1, 2), exchange(3, 4), exchange(5, 6)];
    seed(first, second);
    db.prepare('UPDATE exchanges SET embedding_version = 1 WHERE id = ?').run(first.id);
    // Unlike the seeded zeros, so that vec_exchanges shows which rows were written.
    embed.mockResolvedValue(new Array(1024).fill(0.5));

    const result = await reconcile([first, second, added]);

    expect(result).toEqual({ inserted: 1, removed: 0, unchanged: 2, truncated: 0 });
    expect(embed.mock.calls).toEqual([[added.userMessage, added.assistantMessage, undefined]]);
    expect(rows()[0].embedding_version).toBe(1);
    expect(rows()[0].last_indexed).toBeGreaterThan(LONG_AGO);
    expect(rows()[1].last_indexed).toBeGreaterThan(LONG_AGO);
    expect(Object.fromEntries(vectors().map(v => [v.id, v.embedding.readFloatLE(0)]))).toEqual({
      [first.id]: 0,
      [second.id]: 0,
      [added.id]: 0.5,
    });
  });

  it('changes nothing when the parse is empty', async () => {
    seed(exchange(1, 2), exchange(3, 4));
    const before = { rows: rows(), vectors: vectors() };

    const result = await reconcile([]);

    expect(result).toEqual({ inserted: 0, removed: 0, unchanged: 0, truncated: 0 });
    expect(embed).not.toHaveBeenCalled();
    expect({ rows: rows(), vectors: vectors() }).toEqual(before);
  });

  it('changes nothing when an embedding fails', async () => {
    seed(exchange(1, 3));
    const before = { rows: rows(), vectors: vectors() };
    embed.mockResolvedValueOnce(vector()).mockRejectedValueOnce(new Error('embedder down'));

    await expect(reconcile([exchange(1, 5), exchange(6, 9)])).rejects.toThrow('embedder down');

    expect(embed).toHaveBeenCalledTimes(2);
    expect({ rows: rows(), vectors: vectors() }).toEqual(before);
  });

  it('changes nothing when a write fails partway through the swap', async () => {
    seed(exchange(1, 3));
    const before = { rows: rows(), vectors: vectors() };
    // A wrong-sized vector makes the second insert throw, after the delete and the first insert.
    embed.mockResolvedValueOnce(vector()).mockResolvedValueOnce([0, 0, 0]);

    await expect(reconcile([exchange(1, 5), exchange(6, 9)])).rejects.toThrow(/dimension/i);

    expect({ rows: rows(), vectors: vectors() }).toEqual(before);
  });

  it('drops tool calls of removed rows and keeps reused ids on the replacement', async () => {
    seed(withToolCalls(exchange(1, 4), 'call_1', 'call_old'));
    const grown = withToolCalls(exchange(1, 9), 'call_1');

    await reconcile([grown]);

    expect(toolCallRows()).toEqual([{ id: 'call_1', exchange_id: grown.id }]);
    expect(embed.mock.calls[0][2]).toEqual(['Bash']);
  });

  it('truncates an oversize message once and is a no-op on the second run', async () => {
    process.env.EPISODIC_MEMORY_MAX_MESSAGE_BYTES = '1000';
    seed(exchange(1, 4));
    const oversize = exchange(1, 9, { userMessage: 'x'.repeat(5000) });
    const notices = () => rows()[0].user_message.split('[truncated by episodic-memory:').length - 1;

    const first = await reconcile([oversize]);

    expect(first).toEqual({ inserted: 1, removed: 1, unchanged: 0, truncated: 1 });
    expect(notices()).toBe(1);
    // The embedder sees the capped text, the same as the row holds.
    expect(embed.mock.calls[0][0]).toBe(rows()[0].user_message);

    const second = await reconcile([oversize]);

    expect(second).toEqual({ inserted: 0, removed: 0, unchanged: 1, truncated: 0 });
    expect(embed).toHaveBeenCalledTimes(1);
    expect(notices()).toBe(1);
  });

  it('finds the rows of a transcript through an index, not by scanning the table', () => {
    const plan = db
      .prepare('EXPLAIN QUERY PLAN SELECT id FROM exchanges WHERE archive_path = ?')
      .all(ARCHIVE_PATH) as Array<{ detail: string }>;

    expect(plan.map(step => step.detail).join()).toContain('idx_archive_path');
  });

  it('leaves other transcripts alone', async () => {
    const other = exchange(1, 4, { archivePath: OTHER_PATH });
    seed(other, exchange(1, 4));
    const before = rows(OTHER_PATH);
    const grown = exchange(1, 9);

    await reconcile([grown]);

    expect(rows(OTHER_PATH)).toEqual(before);
    expect(vectorIds()).toEqual([other.id, grown.id].sort());
  });
});
