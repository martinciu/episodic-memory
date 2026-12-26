import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import Database from 'better-sqlite3';
import { mkdtempSync, rmSync } from 'fs';
import { isAbsolute, join } from 'path';
import { tmpdir } from 'os';
import { initDatabase, insertExchange } from '../src/db.js';
import { pruneExcluded, pruneMatching, pruneProjects } from '../src/prune.js';
import type { ConversationExchange } from '../src/types.js';
import { EMBEDDING_DIM } from '../src/embedding-migration.js';

/** vec_exchanges is declared FLOAT[EMBEDDING_DIM] and vec0 rejects zero-length vectors. */
const EMBEDDING = new Array(EMBEDDING_DIM).fill(0.1);

/**
 * exclude.txt / CONVERSATION_SEARCH_EXCLUDE_PROJECTS are applied at index time only
 * (getExcludedProjects() in indexer.ts / sync.ts). Adding a project to the exclude list
 * stops new rows appearing but leaves everything already indexed in place, searchable,
 * forever — and users only ever discover the exclude list *after* something has flooded
 * the index.
 *
 * Two traps this must respect:
 *   - tool_calls has an FK to exchanges, so deletion order matters (see #81).
 *   - vec_exchanges is a vec0 virtual table. A client without the extension loaded
 *     silently skips it, leaving orphaned vectors. initDatabase() loads sqlite-vec.
 */
describe('pruneProjects', () => {
  let testDir: string;
  let db: Database.Database;

  beforeEach(() => {
    testDir = mkdtempSync(join(tmpdir(), 'em-prune-'));
    process.env.TEST_DB_PATH = join(testDir, 'test.db');
    db = initDatabase();
  });

  afterEach(() => {
    delete process.env.TEST_DB_PATH;
    delete process.env.TEST_ARCHIVE_DIR;
    try {
      db.close();
      rmSync(testDir, { recursive: true, force: true });
    } catch {}
  });

  function seed(id: string, project: string, tools: string[] = [], archivePath = `/archive/${id}.jsonl`): void {
    // insertExchange reads exchange.toolCalls; its 4th `toolNames` param is unused.
    const exchange: ConversationExchange = {
      id,
      project,
      timestamp: '2026-07-29T00:00:00.000Z',
      userMessage: `msg ${id}`,
      assistantMessage: 'reply',
      archivePath,
      lineStart: 1,
      lineEnd: 2,
      toolCalls: tools.map((toolName, i) => ({
        id: `${id}-tc${i}`,
        exchangeId: id,
        toolName,
        isError: false,
        timestamp: '2026-07-29T00:00:00.000Z',
      })),
    } as ConversationExchange;
    insertExchange(db, exchange, EMBEDDING);
  }

  function counts() {
    return {
      exchanges: (db.prepare('SELECT COUNT(*) n FROM exchanges').get() as { n: number }).n,
      toolCalls: (db.prepare('SELECT COUNT(*) n FROM tool_calls').get() as { n: number }).n,
      vectors: (db.prepare('SELECT COUNT(*) n FROM vec_exchanges_rowids').get() as { n: number }).n,
    };
  }

  it('removes only the named project, leaving others intact', () => {
    seed('a1', 'noisy');
    seed('a2', 'noisy');
    seed('b1', 'keep');

    const result = pruneProjects(db, ['noisy']);

    expect(result.exchangesDeleted).toBe(2);
    const after = counts();
    expect(after.exchanges).toBe(1);
    const remaining = db.prepare('SELECT project FROM exchanges').all() as { project: string }[];
    expect(remaining.map((r) => r.project)).toEqual(['keep']);
  });

  it('deletes dependent tool_calls rather than tripping the FK constraint (#81)', () => {
    seed('a1', 'noisy', ['Read', 'Bash']);
    seed('b1', 'keep', ['Grep']);

    expect(counts().toolCalls).toBe(3);
    const result = pruneProjects(db, ['noisy']);

    expect(result.toolCallsDeleted).toBe(2);
    expect(counts().toolCalls).toBe(1);
  });

  it('deletes the vec0 vectors too, leaving no orphans', () => {
    seed('a1', 'noisy');
    seed('a2', 'noisy');
    seed('b1', 'keep');

    const result = pruneProjects(db, ['noisy']);

    expect(result.vectorsDeleted).toBe(2);
    const after = counts();
    // the invariant that matters: one vector per exchange, always
    expect(after.vectors).toBe(after.exchanges);
    expect(after.vectors).toBe(1);
  });

  it('dry-run reports what would go without deleting anything', () => {
    seed('a1', 'noisy', ['Read']);
    seed('a2', 'noisy');
    seed('b1', 'keep');

    const before = counts();
    const result = pruneProjects(db, ['noisy'], { dryRun: true });

    expect(result.dryRun).toBe(true);
    expect(result.exchangesDeleted).toBe(2);
    expect(result.toolCallsDeleted).toBe(1);
    expect(counts()).toEqual(before);
  });

  it('reports reclaimable bytes so the benefit is visible before committing', () => {
    seed('a1', 'noisy');
    seed('a2', 'noisy');

    const result = pruneProjects(db, ['noisy'], { dryRun: true });
    expect(result.bytesFreed).toBeGreaterThan(0);
  });

  it('handles several projects in one call', () => {
    seed('a1', 'noisy');
    seed('b1', 'alsoNoisy');
    seed('c1', 'keep');

    const result = pruneProjects(db, ['noisy', 'alsoNoisy']);

    expect(result.exchangesDeleted).toBe(2);
    expect(counts().exchanges).toBe(1);
  });

  it('is a no-op for an unknown project', () => {
    seed('a1', 'keep');
    const before = counts();

    const result = pruneProjects(db, ['neverIndexed']);

    expect(result.exchangesDeleted).toBe(0);
    expect(counts()).toEqual(before);
  });

  it('is a no-op for an empty project list rather than deleting everything', () => {
    seed('a1', 'keep');
    seed('b1', 'noisy');
    const before = counts();

    const result = pruneProjects(db, []);

    expect(result.exchangesDeleted).toBe(0);
    expect(counts()).toEqual(before);
  });

  it('matches the project name only', () => {
    process.env.TEST_ARCHIVE_DIR = join(testDir, 'archive');
    seed('codex', 'app', [], join(testDir, 'archive', '2026', '09', '12', 'rollout-x.jsonl'));

    expect(pruneProjects(db, ['2026']).exchangesDeleted).toBe(0);
    expect(counts().exchanges).toBe(1);
  });
});

describe('pruneExcluded', () => {
  const SESSION = '0b7e2a52-3f0e-4b1a-9c55-6d1f0f1e2a34';
  const MAIN = join('proj', `${SESSION}.jsonl`);
  const SUBAGENT = join('proj', SESSION, 'subagents', 'agent-abc123.jsonl');
  const WORKFLOW = join('proj', SESSION, 'subagents', 'workflows', 'wf_12ab-34c', 'agent-def456.jsonl');
  const CODEX = join('2026', '09', '12', 'rollout-x.jsonl');
  let testDir: string;
  let archiveDir: string;
  let db: Database.Database;

  beforeEach(() => {
    testDir = mkdtempSync(join(tmpdir(), 'em-prune-excluded-'));
    archiveDir = join(testDir, 'archive');
    process.env.TEST_DB_PATH = join(testDir, 'test.db');
    process.env.TEST_ARCHIVE_DIR = archiveDir;
    db = initDatabase();
  });

  afterEach(() => {
    delete process.env.TEST_DB_PATH;
    delete process.env.TEST_ARCHIVE_DIR;
    db.close();
    rmSync(testDir, { recursive: true, force: true });
  });

  /** `file` is relative to the archive unless it is absolute. */
  function seed(id: string, project: string, file: string, tools = 0): void {
    insertExchange(db, {
      id,
      project,
      timestamp: '2026-07-29T00:00:00.000Z',
      userMessage: `msg ${id}`,
      assistantMessage: 'reply',
      archivePath: isAbsolute(file) ? file : join(archiveDir, file),
      lineStart: 1,
      lineEnd: 2,
      toolCalls: Array.from({ length: tools }, (_, i) => ({
        id: `${id}-tc${i}`,
        exchangeId: id,
        toolName: 'Read',
        isError: false,
        timestamp: '2026-07-29T00:00:00.000Z',
      })),
    } as ConversationExchange, EMBEDDING);
  }

  const ids = (table: string, column = 'id') =>
    (db.prepare(`SELECT DISTINCT ${column} AS id FROM ${table} ORDER BY 1`).all() as { id: string }[]).map(r => r.id);

  it('removes rows under an excluded folder at any depth', () => {
    seed('main', 'proj', MAIN, 1);
    seed('subagent', 'proj', SUBAGENT, 2);
    seed('workflow', 'proj', WORKFLOW, 1);

    const result = pruneExcluded(db, ['subagents']);

    expect(result).toMatchObject({ exchangesDeleted: 2, toolCallsDeleted: 3, vectorsDeleted: 2, dryRun: false });
    expect(ids('exchanges')).toEqual(['main']);
    expect(ids('tool_calls', 'exchange_id')).toEqual(['main']);
    expect(ids('vec_exchanges')).toEqual(['main']);
  });

  it('removes rows whose project has an excluded name', () => {
    seed('codex', 'app', CODEX);
    seed('other', 'proj', MAIN);

    expect(pruneExcluded(db, ['app']).exchangesDeleted).toBe(1);
    expect(ids('exchanges')).toEqual(['other']);
  });

  it('matches whole names, case included', () => {
    seed('wildcard', 'projXa', join('projXa', 's.jsonl'));
    seed('case', 'PROJ_A', join('PROJ_A', 's.jsonl'));
    seed('longer', 'proj_a-old', join('proj_a-old', 's.jsonl'));
    seed('exact', 'proj_a', join('proj_a', 's.jsonl'));

    pruneExcluded(db, ['proj_a']);

    expect(ids('exchanges')).toEqual(['case', 'longer', 'wildcard']);
  });

  it('ignores empty names', () => {
    seed('unnamed', '', MAIN);
    seed('named', 'app', CODEX);

    expect(pruneExcluded(db, [''])).toMatchObject({ projects: [], exchangesDeleted: 0 });
    expect(pruneExcluded(db, [])).toMatchObject({ projects: [], exchangesDeleted: 0 });
    expect(ids('exchanges')).toEqual(['named', 'unnamed']);

    expect(pruneExcluded(db, ['', 'app', ''])).toMatchObject({ projects: ['app'], exchangesDeleted: 1 });
    expect(ids('exchanges')).toEqual(['unnamed']);
  });

  it('does not match folders outside the archive', () => {
    seed('outside', 'other', '/elsewhere/secret/s.jsonl');
    seed('inside', 'proj', MAIN);

    expect(pruneExcluded(db, ['secret']).exchangesDeleted).toBe(0);
    // The archive's own folder is above its root, not a folder of any transcript in it.
    expect(pruneExcluded(db, ['archive']).exchangesDeleted).toBe(0);
    expect(ids('exchanges')).toEqual(['inside', 'outside']);
  });

  it('dry run counts the same rows and deletes nothing', () => {
    seed('main', 'proj', MAIN, 1);
    seed('subagent', 'proj', SUBAGENT, 2);
    seed('workflow', 'proj', WORKFLOW, 1);

    const dry = pruneExcluded(db, ['subagents'], { dryRun: true });

    expect(dry.dryRun).toBe(true);
    expect(ids('exchanges')).toEqual(['main', 'subagent', 'workflow']);
    expect(ids('vec_exchanges')).toEqual(['main', 'subagent', 'workflow']);
    expect(ids('tool_calls', 'exchange_id')).toEqual(['main', 'subagent', 'workflow']);
    expect(pruneExcluded(db, ['subagents'])).toEqual({ ...dry, dryRun: false });
    expect(dry).toMatchObject({ exchangesDeleted: 2, toolCallsDeleted: 3, vectorsDeleted: 2 });
  });

  // Rows have no vector while the vector table is being rebuilt for a new dimension.
  it('dry run counts only the vectors that exist', () => {
    seed('subagent', 'proj', SUBAGENT);
    seed('workflow', 'proj', WORKFLOW);
    db.prepare('DELETE FROM vec_exchanges WHERE id = ?').run('workflow');

    const dry = pruneExcluded(db, ['subagents'], { dryRun: true });

    expect(dry).toMatchObject({ exchangesDeleted: 2, vectorsDeleted: 1 });
    expect(pruneExcluded(db, ['subagents'])).toEqual({ ...dry, dryRun: false });
  });
});

describe('pruneMatching', () => {
  const PROMPT = 'Review this change for security vulnerabilities.';
  let testDir: string;
  let db: Database.Database;

  beforeEach(() => {
    testDir = mkdtempSync(join(tmpdir(), 'em-prune-match-'));
    process.env.TEST_DB_PATH = join(testDir, 'test.db');
    db = initDatabase();
  });

  afterEach(() => {
    delete process.env.TEST_DB_PATH;
    db.close();
    rmSync(testDir, { recursive: true, force: true });
  });

  function seed(id: string, userMessage: string, { project = 'app', file = id, tools = 0 } = {}): void {
    insertExchange(db, {
      id,
      project,
      timestamp: '2026-07-29T00:00:00.000Z',
      userMessage,
      assistantMessage: 'reply',
      archivePath: `/archive/${file}.jsonl`,
      lineStart: 1,
      lineEnd: 2,
      toolCalls: Array.from({ length: tools }, (_, i) => ({
        id: `${id}-tc${i}`,
        exchangeId: id,
        toolName: 'Read',
        isError: false,
        timestamp: '2026-07-29T00:00:00.000Z',
      })),
    } as ConversationExchange, EMBEDDING);
  }

  const ids = (table: string, column = 'id') =>
    (db.prepare(`SELECT ${column} AS id FROM ${table} ORDER BY 1`).all() as { id: string }[]).map(r => r.id);

  it('deletes only the exchanges that start with the prefix, with their tool calls and vectors', () => {
    seed('a', `${PROMPT}\n\nChanged files: a.ts`, { tools: 2 });
    seed('b', `What does "${PROMPT}" do?`, { tools: 1 });

    const result = pruneMatching(db, PROMPT);

    expect(result).toMatchObject({ exchangesDeleted: 1, toolCallsDeleted: 2, vectorsDeleted: 1, dryRun: false });
    expect(ids('exchanges')).toEqual(['b']);
    expect(ids('tool_calls', 'exchange_id')).toEqual(['b']);
    expect(ids('vec_exchanges')).toEqual(['b']);
  });

  it('dry run deletes nothing and reports conversations and projects, largest first', () => {
    seed('a', PROMPT, { project: 'small' });
    seed('b', PROMPT, { project: 'large', file: 'shared', tools: 1 });
    seed('c', PROMPT, { project: 'large', file: 'shared' });

    const result = pruneMatching(db, PROMPT, { dryRun: true });

    expect(result).toMatchObject({
      prefix: PROMPT,
      dryRun: true,
      exchangesDeleted: 3,
      toolCallsDeleted: 1,
      conversations: 2,
      projects: [{ project: 'large', exchanges: 2 }, { project: 'small', exchanges: 1 }],
    });
    expect(result.bytesFreed).toBe(3 * (PROMPT.length + 'reply'.length));
    expect(ids('exchanges')).toEqual(['a', 'b', 'c']);
  });

  it('takes % and _ literally', () => {
    seed('a', '100%_done now');
    seed('b', '100 percent done now');
    pruneMatching(db, '100%_done now');
    expect(ids('exchanges')).toEqual(['b']);
  });

  it('is case-sensitive', () => {
    seed('a', PROMPT);
    expect(pruneMatching(db, PROMPT.toLowerCase()).exchangesDeleted).toBe(0);
    expect(ids('exchanges')).toEqual(['a']);
  });

  it('matches text outside ASCII', () => {
    seed('a', 'Jesteś ekstraktorem 🧲 faktów. Poniżej fragmenty');
    expect(pruneMatching(db, 'Jesteś ekstraktorem 🧲 faktów').exchangesDeleted).toBe(1);
  });

  it('refuses a prefix that is too short to be safe', () => {
    seed('a', PROMPT);
    expect(() => pruneMatching(db, 'Review')).toThrow(/at least 10 characters/);
    expect(ids('exchanges')).toEqual(['a']);
  });
});
