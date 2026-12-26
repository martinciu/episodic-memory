import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { spawnSync } from 'child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'fs';
import { fileURLToPath } from 'url';
import { dirname, join } from 'path';
import { tmpdir } from 'os';
import { initDatabase, insertExchange } from '../src/db.js';
import { parseConversation } from '../src/parser.js';

/**
 * `index-cli prune --match` on the built CLI, together with the `verify` that follows
 * it: the archived transcripts stay, so without the saved rule `verify` would report
 * the deleted prompts and `repair` would index them again.
 */

const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const INDEX_CLI = join(REPO_ROOT, 'dist', 'index-cli.js');
const PROMPT = 'Review this change for security vulnerabilities.';

describe('index-cli prune --match', () => {
  let testDir: string;
  let env: Record<string, string>;
  let rulesFile: string;
  let previousConfigDir: string | undefined;

  beforeEach(async () => {
    testDir = mkdtempSync(join(tmpdir(), 'episodic-memory-prune-match-'));
    env = {
      TEST_PROJECTS_DIR: join(testDir, 'projects'),
      TEST_ARCHIVE_DIR: join(testDir, 'archive'),
      TEST_DB_PATH: join(testDir, 'test.db'),
      EPISODIC_MEMORY_CONFIG_DIR: join(testDir, 'config'),
      // A summary call must fail here instead of reaching Claude.
      EPISODIC_MEMORY_API_BASE_URL: 'http://127.0.0.1:9',
      EPISODIC_MEMORY_API_TOKEN: 'unused',
    };
    rulesFile = join(testDir, 'config', 'conversation-index', 'exclude-prompts.txt');
    mkdirSync(env.TEST_PROJECTS_DIR, { recursive: true });
    mkdirSync(join(env.TEST_ARCHIVE_DIR, 'project'), { recursive: true });
    mkdirSync(join(env.EPISODIC_MEMORY_CONFIG_DIR, 'logs'), { recursive: true });
    process.env.TEST_DB_PATH = env.TEST_DB_PATH;
    previousConfigDir = process.env.EPISODIC_MEMORY_CONFIG_DIR;
    process.env.EPISODIC_MEMORY_CONFIG_DIR = env.EPISODIC_MEMORY_CONFIG_DIR;

    await archive('automated.jsonl', [`${PROMPT}\n\nChanged files: a.ts`]);
    await archive('mixed.jsonl', [`${PROMPT}\n\nChanged files: b.ts`, 'Now explain the first finding']);
    await archive('real.jsonl', [`What does "${PROMPT}" do?`]);
  });

  afterEach(() => {
    delete process.env.TEST_DB_PATH;
    process.env.EPISODIC_MEMORY_CONFIG_DIR = previousConfigDir;
    rmSync(testDir, { recursive: true, force: true });
  });

  function run(...args: string[]): { status: number | null; stdout: string; stderr: string } {
    const childEnv = { ...process.env, ...env };
    delete childEnv.EPISODIC_MEMORY_DB_PATH;
    const result = spawnSync(process.execPath, [INDEX_CLI, ...args], { env: childEnv, timeout: 120_000, encoding: 'utf-8' });
    return { status: result.status, stdout: result.stdout ?? '', stderr: result.stderr ?? '' };
  }

  /** Archive a transcript with one exchange per question, and index it the way sync would. */
  async function archive(name: string, questions: string[]): Promise<void> {
    const archivePath = join(env.TEST_ARCHIVE_DIR, 'project', name);
    const lines = questions.flatMap((question, i) => [
      { type: 'user', message: { role: 'user', content: question }, timestamp: `2024-01-01T00:0${i}:00Z` },
      { type: 'assistant', message: { role: 'assistant', content: 'Reply' }, timestamp: `2024-01-01T00:0${i}:01Z` },
    ]);
    writeFileSync(archivePath, lines.map(line => JSON.stringify(line)).join('\n') + '\n');
    const longAgo = new Date('2024-01-01T00:00:00Z');
    utimesSync(archivePath, longAgo, longAgo);

    const db = initDatabase();
    for (const exchange of await parseConversation(archivePath, 'project', archivePath)) {
      insertExchange(db, exchange, new Array(1024).fill(0));
    }
    db.close();
  }

  function indexedPrompts(): string[] {
    const db = initDatabase();
    const rows = db.prepare('SELECT user_message AS prompt FROM exchanges ORDER BY archive_path, line_start').all();
    db.close();
    return (rows as Array<{ prompt: string }>).map(row => row.prompt.split('\n')[0]);
  }

  const ALL_PROMPTS = [PROMPT, PROMPT, 'Now explain the first finding', `What does "${PROMPT}" do?`];
  const KEPT_PROMPTS = ALL_PROMPTS.slice(2);

  it('dry run reports the matches and writes nothing', () => {
    const { status, stdout } = run('prune', '--match', PROMPT, '--dry-run');

    expect(status).toBe(0);
    expect(stdout).toMatch(/exchanges +: 2\n/);
    expect(stdout).toMatch(/conversations +: 2\n/);
    expect(stdout).toMatch(/2 {2}project\n/);
    expect(stdout).toContain('Dry run');
    expect(existsSync(rulesFile)).toBe(false);
    expect(indexedPrompts()).toEqual(ALL_PROMPTS);
  });

  it('deletes the matches, keeps the other exchanges, and verify stays clean because of the saved rule', () => {
    expect(run('prune', '--match', PROMPT).status).toBe(0);

    expect(indexedPrompts()).toEqual(KEPT_PROMPTS);
    expect(readFileSync(rulesFile, 'utf-8')).toBe(`${PROMPT}\n`);
    expect(run('verify', '--no-summaries')).toMatchObject({ status: 0 });

    rmSync(rulesFile);
    const withoutRule = run('verify', '--no-summaries');
    expect(withoutRule.status).toBe(1);
    expect(withoutRule.stdout).toContain('Not in index: 1\n');
    expect(withoutRule.stdout).toContain('1 conversations (0 rows to remove, 1 rows to index)');
  });

  it('finishes a prune that was interrupted after saving the rule', () => {
    mkdirSync(dirname(rulesFile), { recursive: true });
    writeFileSync(rulesFile, `${PROMPT}\n`);

    expect(run('prune', '--match', PROMPT).status).toBe(0);

    expect(indexedPrompts()).toEqual(KEPT_PROMPTS);
    expect(readFileSync(rulesFile, 'utf-8')).toBe(`${PROMPT}\n`);
  });

  it('a rule added by hand is not a prune: only the conversation with other exchanges is out of step', () => {
    mkdirSync(dirname(rulesFile), { recursive: true });
    writeFileSync(rulesFile, `${PROMPT}\n`);

    const { status, stdout } = run('verify', '--no-summaries');

    expect(status).toBe(1);
    expect(stdout).toContain('Not in index: 0\n');
    expect(stdout).toContain('1 conversations (1 rows to remove, 0 rows to index)');
    expect(indexedPrompts()).toEqual(ALL_PROMPTS);
  });

  it('saves no rule when nothing matches', () => {
    const { status, stdout } = run('prune', '--match', 'Reveiw this change for security');

    expect(status).toBe(0);
    expect(stdout).toContain('Nothing was changed');
    expect(existsSync(rulesFile)).toBe(false);
  });

  it.each([
    ['a prefix that is too short', ['--match', 'Review']],
    ['a missing value', ['--match']],
    ['another option as the value', ['--match', '--dry-run']],
    ['--match together with --project', ['--match', PROMPT, '--project', 'project']],
    ['--match together with --excluded', ['--match', PROMPT, '--excluded']],
  ])('refuses %s and deletes nothing', (_name, args) => {
    const { status, stderr } = run('prune', ...args);

    expect(status).toBe(1);
    expect(stderr).not.toBe('');
    expect(existsSync(rulesFile)).toBe(false);
    expect(indexedPrompts()).toEqual(ALL_PROMPTS);
  });

  it('stops with one error when the rule file cannot be read', () => {
    mkdirSync(rulesFile, { recursive: true });

    const { status, stdout, stderr } = run('verify', '--no-summaries');

    expect(status).toBe(1);
    expect(stderr).toContain('exclude-prompts.txt');
    expect(stdout).not.toContain('Corrupted files');
  });
});
