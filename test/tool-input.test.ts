import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type Database from 'better-sqlite3';
import { mkdtempSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { initDatabase, insertExchange } from '../src/db.js';
import { EMBEDDING_DIM } from '../src/embedding-migration.js';
import { serializeToolInput } from '../src/tool-input.js';
import type { ConversationExchange, ToolCall } from '../src/types.js';

const stored = (input: unknown): unknown => JSON.parse(serializeToolInput(input));

describe('serializeToolInput', () => {
  it('keeps a text of 300 characters and shortens one of 301', () => {
    expect(stored({ a: 'x'.repeat(300) })).toEqual({ a: 'x'.repeat(300) });
    expect(stored({ a: 'x'.repeat(301) })).toEqual({ a: 'x'.repeat(299) + '…' });
  });

  it('changes nothing when it runs again', () => {
    const once = serializeToolInput({ a: 'x'.repeat(1000), b: ['🚀'.repeat(400), 'x' + '🚀'.repeat(400)] });
    expect(serializeToolInput(JSON.parse(once))).toBe(once);
  });

  it('shortens texts at any depth and keeps the keys, their order and the other values', () => {
    const long = 'y'.repeat(1000);
    const short = 'y'.repeat(299) + '…';
    const longKey = 'k'.repeat(400);
    const input = { edits: [{ old: long, n: 1.5, ok: true, none: null }, [long]], [longKey]: 'short' };

    const result = stored(input) as typeof input;

    expect(result).toEqual({ edits: [{ old: short, n: 1.5, ok: true, none: null }, [short]], [longKey]: 'short' });
    expect(Object.keys(result)).toEqual(['edits', longKey]);
    expect(Object.keys(result.edits[0])).toEqual(['old', 'n', 'ok', 'none']);
  });

  it('does not leave half an emoji at the cut', () => {
    // The first emoji sits on units 299 and 300.
    expect(stored('x'.repeat(298) + '🚀🚀')).toBe('x'.repeat(298) + '…');
    // The first emoji ends at unit 299.
    expect(stored('x'.repeat(297) + '🚀🚀')).toBe('x'.repeat(297) + '🚀…');
  });

  it.each([
    ['a bare string', 'x'.repeat(301), 'x'.repeat(299) + '…'],
    ['an array', ['x'.repeat(301), 'short'], ['x'.repeat(299) + '…', 'short']],
  ])('shortens an input that is not an object: %s', (_name, input, expected) => {
    expect(stored(input)).toEqual(expected);
  });
});

describe('on a database', () => {
  let testDir: string;
  let db: Database.Database;

  beforeEach(() => {
    testDir = mkdtempSync(join(tmpdir(), 'episodic-memory-tool-input-'));
    process.env.TEST_DB_PATH = join(testDir, 'test.db');
    db = initDatabase();
  });

  afterEach(() => {
    db.close();
    delete process.env.TEST_DB_PATH;
    rmSync(testDir, { recursive: true, force: true });
  });

  const toolCall = (id: string, toolInput: unknown): ToolCall => ({
    id,
    exchangeId: 'e1',
    toolName: 'Write',
    toolInput,
    toolResult: 'r'.repeat(1000),
    isError: false,
    timestamp: '2026-01-01T00:00:00.000Z',
  });

  const exchangeWith = (toolCalls: ToolCall[]): ConversationExchange => ({
    id: 'e1',
    project: 'proj',
    timestamp: '2026-01-01T00:00:00.000Z',
    userMessage: 'question',
    assistantMessage: 'answer',
    archivePath: '/archive/proj/e1.jsonl',
    lineStart: 1,
    lineEnd: 2,
    toolCalls,
  });

  const insert = (exchange: ConversationExchange) =>
    insertExchange(db, exchange, new Array(EMBEDDING_DIM).fill(0));

  const inputOf = (id: string): string | null =>
    db.prepare('SELECT tool_input FROM tool_calls WHERE id = ?').pluck().get(id) as string | null;

  describe('insertExchange', () => {
    it('stores the input of a tool call shortened', () => {
      insert(exchangeWith([toolCall('t1', { file_path: '/a.ts', content: 'z'.repeat(5000) })]));

      expect(JSON.parse(inputOf('t1')!)).toEqual({ file_path: '/a.ts', content: 'z'.repeat(299) + '…' });
    });

    it('leaves the exchange it was given unchanged', () => {
      const exchange = exchangeWith([toolCall('t1', { edits: [{ content: 'z'.repeat(5000) }] })]);
      const before = structuredClone(exchange);

      insert(exchange);

      expect(exchange).toEqual(before);
    });

    it('still stores NULL when a tool call has no input', () => {
      insert(exchangeWith([toolCall('t1', undefined)]));

      expect(inputOf('t1')).toBeNull();
    });
  });
});
