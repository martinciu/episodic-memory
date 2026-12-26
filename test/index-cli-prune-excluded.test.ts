import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import Database from 'better-sqlite3';
import { spawnSync } from 'child_process';
import { mkdirSync, mkdtempSync, rmSync } from 'fs';
import { fileURLToPath } from 'url';
import { dirname, join } from 'path';
import { tmpdir } from 'os';
import { initDatabase, insertExchange } from '../src/db.js';
import { EMBEDDING_DIM } from '../src/embedding-migration.js';

/**
 * `index-cli prune --excluded` on the built CLI removes what sync skips, subagent
 * transcripts included. `prune --project` also removes the subagent rows that were stored
 * under their folder's name, because opening the database corrects them first (#39).
 */

const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const INDEX_CLI = join(REPO_ROOT, 'dist', 'index-cli.js');
const SESSION = '0b7e2a52-3f0e-4b1a-9c55-6d1f0f1e2a34';
const MAIN = [SESSION + '.jsonl'];
const SUBAGENT = [SESSION, 'subagents', 'agent-abc123.jsonl'];
const WORKFLOW = [SESSION, 'subagents', 'workflows', 'wf_12ab-34c', 'agent-def456.jsonl'];

interface Row {
  id: string;
  project: string;
  /** Relative to the archive. */
  file: string;
}

describe('index-cli prune of subagent rows', () => {
  let testDir: string;
  let env: Record<string, string>;

  beforeEach(() => {
    testDir = mkdtempSync(join(tmpdir(), 'episodic-memory-prune-excluded-'));
    env = {
      TEST_PROJECTS_DIR: join(testDir, 'projects'),
      TEST_ARCHIVE_DIR: join(testDir, 'archive'),
      TEST_DB_PATH: join(testDir, 'test.db'),
      EPISODIC_MEMORY_CONFIG_DIR: join(testDir, 'config'),
    };
    mkdirSync(env.TEST_PROJECTS_DIR, { recursive: true });
    mkdirSync(env.TEST_ARCHIVE_DIR, { recursive: true });
    mkdirSync(join(env.EPISODIC_MEMORY_CONFIG_DIR, 'logs'), { recursive: true });
    process.env.TEST_DB_PATH = env.TEST_DB_PATH;
    process.env.TEST_ARCHIVE_DIR = env.TEST_ARCHIVE_DIR;
  });

  afterEach(() => {
    delete process.env.TEST_DB_PATH;
    delete process.env.TEST_ARCHIVE_DIR;
    rmSync(testDir, { recursive: true, force: true });
  });

  function run(
    extraEnv: Record<string, string>,
    ...args: string[]
  ): { status: number | null; stdout: string; stderr: string } {
    const childEnv: NodeJS.ProcessEnv = { ...process.env, ...env };
    delete childEnv.EPISODIC_MEMORY_DB_PATH;
    delete childEnv.CONVERSATION_SEARCH_EXCLUDE_PROJECTS;
    const result = spawnSync(process.execPath, [INDEX_CLI, ...args], {
      env: { ...childEnv, ...extraEnv },
      timeout: 120_000,
      encoding: 'utf-8',
    });
    return { status: result.status, stdout: result.stdout ?? '', stderr: result.stderr ?? '' };
  }

  /**
   * Opening the database corrects wrong projects, so the rows go in after the only open
   * here and stay as written until the CLI opens it.
   */
  function seed(...rows: Row[]): void {
    const db = initDatabase();
    for (const { id, project, file } of rows) {
      insertExchange(db, {
        id,
        project,
        timestamp: '2026-07-29T00:00:00.000Z',
        userMessage: `msg ${id}`,
        assistantMessage: 'reply',
        archivePath: join(env.TEST_ARCHIVE_DIR, file),
        lineStart: 1,
        lineEnd: 2,
      }, new Array(EMBEDDING_DIM).fill(0));
    }
    db.close();
  }

  /** Read without initDatabase(), which would correct the rows the prune left behind. */
  function remaining(): Array<{ id: string; project: string }> {
    const db = new Database(env.TEST_DB_PATH, { readonly: true });
    const rows = db.prepare('SELECT id, project FROM exchanges ORDER BY id').all();
    db.close();
    return rows as Array<{ id: string; project: string }>;
  }

  it('prune --excluded removes the rows of an excluded subfolder', () => {
    seed(
      { id: 'main', project: 'proj', file: join('proj', ...MAIN) },
      { id: 'subagent', project: 'proj', file: join('proj', ...SUBAGENT) },
      { id: 'workflow', project: 'proj', file: join('proj', ...WORKFLOW) },
    );

    const { status, stdout } = run({ CONVERSATION_SEARCH_EXCLUDE_PROJECTS: 'subagents' }, 'prune', '--excluded');

    expect(status).toBe(0);
    expect(stdout).toMatch(/exchanges +: 2\n/);
    expect(remaining()).toEqual([{ id: 'main', project: 'proj' }]);
  });

  it('prune --excluded --dry-run counts those rows and deletes nothing', () => {
    seed(
      { id: 'main', project: 'proj', file: join('proj', ...MAIN) },
      { id: 'subagent', project: 'proj', file: join('proj', ...SUBAGENT) },
      { id: 'workflow', project: 'proj', file: join('proj', ...WORKFLOW) },
    );

    const { status, stdout } = run(
      { CONVERSATION_SEARCH_EXCLUDE_PROJECTS: 'subagents' },
      'prune', '--excluded', '--dry-run',
    );

    expect(status).toBe(0);
    expect(stdout).toMatch(/exchanges +: 2\n/);
    expect(remaining()).toEqual([
      { id: 'main', project: 'proj' },
      { id: 'subagent', project: 'proj' },
      { id: 'workflow', project: 'proj' },
    ]);
  });

  it('prune --project matches project names only, not the folders of a transcript', () => {
    seed({ id: 'subagent', project: 'proj', file: join('proj', ...SUBAGENT) });

    const { status, stdout } = run({}, 'prune', '--project', 'subagents');

    expect(status).toBe(0);
    expect(stdout).toMatch(/exchanges +: 0\n/);
    expect(remaining()).toEqual([{ id: 'subagent', project: 'proj' }]);
  });

  it('prune --project proj as the first command after the upgrade removes its subagent rows', () => {
    seed(
      { id: 'main', project: 'proj', file: join('proj', ...MAIN) },
      { id: 'subagent', project: 'subagents', file: join('proj', ...SUBAGENT) },
      { id: 'workflow', project: 'wf_12ab-34c', file: join('proj', ...WORKFLOW) },
      { id: 'other', project: 'subagents', file: join('other', ...SUBAGENT) },
    );

    const { status, stdout } = run({}, 'prune', '--project', 'proj');

    expect(status).toBe(0);
    expect(stdout).toMatch(/exchanges +: 3\n/);
    expect(remaining()).toEqual([{ id: 'other', project: 'other' }]);
  });

  // A row left under the old name isn't matched by project, so the prune would miss it.
  it.each([[[]], [['--dry-run']]])('prune --project refuses when the rows could not be corrected %j', (flags) => {
    const rows = [
      { id: 'main', project: 'proj', file: join('proj', ...MAIN) },
      { id: 'subagent', project: 'subagents', file: join('proj', ...SUBAGENT) },
    ];
    seed(...rows);
    const db = new Database(env.TEST_DB_PATH);
    db.exec(`
      CREATE TRIGGER refuse_project_update BEFORE UPDATE OF project ON exchanges
      BEGIN SELECT RAISE(ABORT, 'no'); END
    `);
    db.close();

    const { status, stdout, stderr } = run({}, 'prune', '--project', 'proj', ...flags);

    expect(status).toBe(1);
    expect(stderr).toContain('Nothing was pruned: 1 subagent row(s)');
    expect(stdout).not.toContain('exchanges');
    expect(remaining()).toEqual(rows.map(({ id, project }) => ({ id, project })));
  });

  it('says that a session named after its working directory can be indexed again', () => {
    const codex = { id: 'codex', project: 'app', file: join('2026', '09', '12', 'rollout-x.jsonl') };
    const note = 'Sessions named after their working directory';

    seed(codex);
    expect(run({ CONVERSATION_SEARCH_EXCLUDE_PROJECTS: 'app' }, 'prune', '--excluded').stdout).toContain(note);
    seed(codex);
    expect(run({}, 'prune', '--project', 'app').stdout).toContain(note);
    expect(remaining()).toEqual([]);
  });

  it('prune --excluded leaves out empty names, and says when no name is left', () => {
    seed({ id: 'main', project: 'proj', file: join('proj', ...MAIN) });

    const mixed = run({ CONVERSATION_SEARCH_EXCLUDE_PROJECTS: 'a,,b' }, 'prune', '--excluded', '--dry-run');
    const empty = run({ CONVERSATION_SEARCH_EXCLUDE_PROJECTS: ',' }, 'prune', '--excluded');

    expect(mixed.stdout).toContain('on the exclude list: a, b\n');
    expect(empty.stdout).toContain('The exclude list is empty');
    expect(remaining()).toHaveLength(1);
  });
});
