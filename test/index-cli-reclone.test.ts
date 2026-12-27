import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { spawnSync } from 'child_process';
import { chmodSync, mkdirSync, mkdtempSync, rmSync, statSync, utimesSync, writeFileSync } from 'fs';
import { fileURLToPath } from 'url';
import { dirname, join } from 'path';
import { tmpdir } from 'os';
import { initDatabase, insertExchange } from '../src/db.js';
import { parseConversation } from '../src/parser.js';

/**
 * `index --reclone` on the built CLIs. What is replaced and what is left alone is covered
 * in reclone.test.ts; this is about the arguments, the check of the volume, the report,
 * and `verify` staying clean.
 */

const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const INDEX_CLI = join(REPO_ROOT, 'dist', 'index-cli.js');
const INDEX_CONVERSATIONS = join(REPO_ROOT, 'cli', 'index-conversations.js');
const ORIGINAL_TIME = new Date('2023-01-01T00:00:00Z');
const ARCHIVE_TIME = new Date('2024-01-01T00:00:00Z');
const onMac = process.platform === 'darwin';
// chmod doesn't block reads when running as root.
const chmodWorks = process.getuid?.() !== 0;

describe('index --reclone', () => {
  let testDir: string;
  let env: Record<string, string>;
  let archived: string;
  let previousConfigDir: string | undefined;

  beforeEach(async () => {
    testDir = mkdtempSync(join(tmpdir(), 'episodic-memory-reclone-'));
    env = {
      TEST_PROJECTS_DIR: join(testDir, 'projects'),
      TEST_ARCHIVE_DIR: join(testDir, 'archive'),
      TEST_DB_PATH: join(testDir, 'test.db'),
      EPISODIC_MEMORY_CONFIG_DIR: join(testDir, 'config'),
      // A summary call must fail here instead of reaching Claude.
      EPISODIC_MEMORY_API_BASE_URL: 'http://127.0.0.1:9',
      EPISODIC_MEMORY_API_TOKEN: 'unused',
    };
    mkdirSync(join(env.TEST_PROJECTS_DIR, 'project'), { recursive: true });
    mkdirSync(join(env.TEST_ARCHIVE_DIR, 'project'), { recursive: true });
    mkdirSync(join(env.EPISODIC_MEMORY_CONFIG_DIR, 'logs'), { recursive: true });
    process.env.TEST_DB_PATH = env.TEST_DB_PATH;
    previousConfigDir = process.env.EPISODIC_MEMORY_CONFIG_DIR;
    process.env.EPISODIC_MEMORY_CONFIG_DIR = env.EPISODIC_MEMORY_CONFIG_DIR;

    archived = await archiveWithOriginal('conv.jsonl');
  });

  afterEach(() => {
    delete process.env.TEST_DB_PATH;
    if (previousConfigDir === undefined) delete process.env.EPISODIC_MEMORY_CONFIG_DIR;
    else process.env.EPISODIC_MEMORY_CONFIG_DIR = previousConfigDir;
    rmSync(testDir, { recursive: true, force: true });
  });

  function runScript(script: string, args: string[]): { status: number | null; stdout: string; stderr: string } {
    const childEnv = { ...process.env, ...env };
    delete childEnv.EPISODIC_MEMORY_DB_PATH;
    const result = spawnSync(process.execPath, [script, ...args], { env: childEnv, timeout: 120_000, encoding: 'utf-8' });
    return { status: result.status, stdout: result.stdout ?? '', stderr: result.stderr ?? '' };
  }
  const run = (...args: string[]) => runScript(INDEX_CLI, args);
  const runIndexConversations = (...args: string[]) => runScript(INDEX_CONVERSATIONS, args);

  /** An indexed conversation in the archive, and an identical original with an older mtime. */
  async function archiveWithOriginal(name: string): Promise<string> {
    const lines = [
      { type: 'user', message: { role: 'user', content: 'A question' }, timestamp: '2023-01-01T00:00:00Z' },
      { type: 'assistant', message: { role: 'assistant', content: 'Reply' }, timestamp: '2023-01-01T00:00:01Z' },
    ];
    const content = lines.map(line => JSON.stringify(line)).join('\n') + '\n';
    const original = join(env.TEST_PROJECTS_DIR, 'project', name);
    writeFileSync(original, content);
    utimesSync(original, ORIGINAL_TIME, ORIGINAL_TIME);
    const archivePath = join(env.TEST_ARCHIVE_DIR, 'project', name);
    writeFileSync(archivePath, content);
    utimesSync(archivePath, ARCHIVE_TIME, ARCHIVE_TIME);

    const db = initDatabase();
    for (const exchange of await parseConversation(archivePath, 'project', archivePath)) {
      insertExchange(db, exchange, new Array(1024).fill(0));
    }
    db.close();
    return archivePath;
  }

  const inode = (path: string) => statSync(path).ino;

  it.each([
    ['a mistyped --dry-run', ['--dryrun']],
    ['an extra argument', ['--dry-run', 'extra']],
    ['an option of another command', ['--project', 'x']],
  ])('refuses %s and changes nothing', (_name, args) => {
    const before = inode(archived);
    const { status, stderr } = run('reclone', ...args);

    expect(status).toBe(1);
    expect(stderr).toContain('Usage: index-cli reclone [--dry-run]');
    expect(inode(archived)).toBe(before);
  });

  // On every platform: an unknown command would start a full index run.
  it.each(['--reclone', 'reclone'])('index-conversations passes %s and its arguments on', command => {
    const before = inode(archived);
    const { status, stderr } = runIndexConversations(command, '--dryrun');

    expect(status).toBe(1);
    expect(stderr).toContain('Usage: index-cli reclone [--dry-run]');
    expect(inode(archived)).toBe(before);
  });

  it.skipIf(onMac)('refuses to run off macOS', () => {
    const before = inode(archived);
    const { status, stderr } = run('reclone');

    expect(status).toBe(1);
    expect(stderr).toContain('needs macOS');
    expect(stderr).toContain('APFS');
    expect(inode(archived)).toBe(before);
  });

  describe.runIf(onMac)('on this Mac', () => {
    it('replaces the copy, and verify finds nothing new', () => {
      const before = inode(archived);
      expect(run('verify', '--no-summaries').status).toBe(0);

      const dryRun = run('reclone', '--dry-run');
      expect(dryRun).toMatchObject({ status: 0, stderr: '' });
      expect(dryRun.stdout).toMatch(/Would share disk space with their originals: 1 file\(s\), at most 0\.00 GB\n/);
      expect(dryRun.stdout).toContain('Dry run');
      expect(inode(archived)).toBe(before);

      const real = run('reclone');
      expect(real).toMatchObject({ status: 0, stderr: '' });
      expect(real.stdout).toMatch(/Now share disk space with their originals: 1 file\(s\), 0\.00 GB\n/);
      expect(real.stdout).not.toMatch(/freed/i);
      expect(inode(archived)).not.toBe(before);
      expect(statSync(archived).mtimeMs).toBe(ARCHIVE_TIME.getTime());

      const verify = run('verify', '--no-summaries');
      expect(verify.status).toBe(0);
      expect(verify.stdout).toContain('Outdated files: 0\n');
      expect(verify.stdout).toContain('Out of step with the archive: 0 ');
    });

    it.each(['--reclone', 'reclone'])('index-conversations knows %s', command => {
      const before = inode(archived);
      const { status, stdout } = runIndexConversations(command, '--dry-run');

      expect(status).toBe(0);
      expect(stdout).toContain('Would share disk space with their originals: 1 file(s)');
      expect(stdout).not.toContain('Processing project:');
      expect(inode(archived)).toBe(before);
    });

    it('says what it left alone', () => {
      writeFileSync(join(env.TEST_ARCHIVE_DIR, 'project', 'alone.jsonl'), 'text\n');
      writeFileSync(join(env.TEST_ARCHIVE_DIR, 'project', 'grown.jsonl'), 'text\n');
      writeFileSync(join(env.TEST_PROJECTS_DIR, 'project', 'grown.jsonl'), 'text\nmore\n');

      const { status, stdout } = run('reclone');

      expect(status).toBe(0);
      expect(stdout).toMatch(/no original +: 1\n/);
      expect(stdout).toMatch(/differ from it +: 1 /);
      expect(stdout).toMatch(/on another volume +: 0\n/);
    });

    it.skipIf(!chmodWorks)('lists a file it cannot read, replaces the others and exits 1', async () => {
      const other = await archiveWithOriginal('other.jsonl');
      const before = [inode(archived), inode(other)];
      chmodSync(archived, 0o000);

      const { status, stdout, stderr } = run('reclone');

      expect(status).toBe(1);
      expect(stderr).toContain(archived);
      expect(stdout).toContain('Now share disk space with their originals: 1 file(s)');
      expect(inode(archived)).toBe(before[0]);
      expect(inode(other)).not.toBe(before[1]);
    });
  });
});
