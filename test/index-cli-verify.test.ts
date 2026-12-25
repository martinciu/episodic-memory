import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { spawnSync } from 'child_process';
import { createHash } from 'crypto';
import { chmodSync, existsSync, mkdtempSync, mkdirSync, rmSync, utimesSync, writeFileSync } from 'fs';
import { fileURLToPath } from 'url';
import { dirname, join } from 'path';
import { tmpdir } from 'os';
import { initDatabase, insertExchange } from '../src/db.js';
import { countRepairable, type VerificationResult } from '../src/verify.js';

/**
 * Output and exit codes of `index-cli verify` and `repair`, on the built CLI.
 * None of these cases gets as far as loading the embedding model.
 */

const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const INDEX_CLI = join(REPO_ROOT, 'dist', 'index-cli.js');

const TRANSCRIPT = [
  { type: 'user', message: { role: 'user', content: 'Question' }, timestamp: '2024-01-01T00:00:00Z' },
  { type: 'assistant', message: { role: 'assistant', content: 'Part one' }, timestamp: '2024-01-01T00:00:01Z' },
  { type: 'assistant', message: { role: 'assistant', content: 'Part two' }, timestamp: '2024-01-01T00:00:02Z' },
].map(line => JSON.stringify(line)).join('\n') + '\n';

describe('index-cli verify and repair', () => {
  let testDir: string;
  let envOverrides: Record<string, string>;

  function runIndexCli(...args: string[]): { status: number | null; stdout: string; stderr: string } {
    const env = { ...process.env, ...envOverrides };
    delete env.EPISODIC_MEMORY_DB_PATH;
    const result = spawnSync(process.execPath, [INDEX_CLI, ...args], { env, timeout: 120_000, encoding: 'utf-8' });
    return { status: result.status, stdout: result.stdout ?? '', stderr: result.stderr ?? '' };
  }

  beforeEach(() => {
    testDir = mkdtempSync(join(tmpdir(), 'episodic-memory-index-verify-'));
    envOverrides = {
      TEST_PROJECTS_DIR: join(testDir, 'projects'),
      TEST_ARCHIVE_DIR: join(testDir, 'archive'),
      TEST_DB_PATH: join(testDir, 'test.db'),
      EPISODIC_MEMORY_CONFIG_DIR: join(testDir, 'config'),
      // If repair ever ignores --no-summaries, the call must fail here instead of reaching Claude.
      EPISODIC_MEMORY_API_BASE_URL: 'http://127.0.0.1:9',
      EPISODIC_MEMORY_API_TOKEN: 'unused',
    };
    mkdirSync(envOverrides.TEST_PROJECTS_DIR, { recursive: true });
    mkdirSync(join(envOverrides.TEST_ARCHIVE_DIR, 'project'), { recursive: true });
    mkdirSync(join(envOverrides.EPISODIC_MEMORY_CONFIG_DIR, 'logs'), { recursive: true });
    process.env.TEST_DB_PATH = envOverrides.TEST_DB_PATH;
  });

  afterEach(() => {
    delete process.env.TEST_DB_PATH;
    rmSync(testDir, { recursive: true, force: true });
  });

  const summaryPathOf = (conversationPath: string) => conversationPath.replace('.jsonl', '-summary.txt');

  /** Archive a transcript whose fresh parse is one exchange on lines 1-3, with rows for `ranges`. */
  function archive(name: string, ranges: Array<[number, number]>, summary?: string): string {
    const archivePath = join(envOverrides.TEST_ARCHIVE_DIR, 'project', name);
    writeFileSync(archivePath, TRANSCRIPT);
    const longAgo = new Date('2024-01-01T00:00:00Z');
    utimesSync(archivePath, longAgo, longAgo);
    if (summary !== undefined) writeFileSync(summaryPathOf(archivePath), summary);

    const db = initDatabase();
    for (const [lineStart, lineEnd] of ranges) {
      insertExchange(db, {
        id: createHash('md5').update(`${archivePath}:${lineStart}-${lineEnd}`).digest('hex'),
        project: 'project',
        timestamp: '2024-01-01T00:00:00Z',
        userMessage: 'Question',
        assistantMessage: 'Part one',
        archivePath,
        lineStart,
        lineEnd,
      }, new Array(1024).fill(0));
    }
    db.close();
    return archivePath;
  }

  it('verify exits 1 and prints the counts when only stale rows exist', () => {
    archive('one.jsonl', [[1, 2]], 'A real summary');
    archive('two.jsonl', [[1, 1], [2, 2]], 'A real summary');

    const result = runIndexCli('verify');

    expect(result.stdout).toContain('Out of step with the archive: 2 conversations (3 rows to remove, 2 rows to index)');
    expect(result.stdout).toContain('Run with --repair to fix these issues.');
    expect(result.status).toBe(1);
  });

  it('verify --no-summaries exits 0 when the only issue is a missing summary', () => {
    archive('one.jsonl', [[1, 3]]);

    expect(runIndexCli('verify').status).toBe(1);

    const result = runIndexCli('verify', '--no-summaries');
    expect(result.stdout).toContain('Index is healthy');
    expect(result.status).toBe(0);
  });

  it('verify --no-summaries suggests a repair that makes no summaries either', () => {
    archive('one.jsonl', [[1, 2]]);

    const result = runIndexCli('verify', '--no-summaries');

    expect(result.stdout).toContain('Run with --repair --no-summaries to fix these issues.');
    expect(result.status).toBe(1);
  });

  it('verify prints conversations whose archive is behind the index without treating them as an issue', () => {
    archive('one.jsonl', [[1, 9]], 'A real summary');

    const result = runIndexCli('verify');

    expect(result.stdout).toContain('Archive behind the index: 1');
    expect(result.stdout).toContain('Index is healthy');
    expect(result.status).toBe(0);
  });

  it('repair --no-summaries leaves a missing summary alone', () => {
    const archivePath = archive('one.jsonl', [[1, 3]]);

    const result = runIndexCli('repair', '--no-summaries');

    expect(result.stdout).toContain('No issues to repair');
    expect(result.status).toBe(0);
    expect(existsSync(summaryPathOf(archivePath))).toBe(false);
  });

  // Root can read everything, so there the file isn't corrupted.
  it.skipIf(process.platform === 'win32' || process.getuid?.() === 0)('verify and repair name a corrupted file, and neither promises to repair it', () => {
    const archivePath = archive('one.jsonl', [[1, 3]], 'A real summary');
    chmodSync(archivePath, 0o000);

    const verify = runIndexCli('verify');
    expect(verify.stdout).toContain(`Corrupted files (manual review needed):\n  ${archivePath}: `);
    expect(verify.stdout).not.toContain('Run with --repair');
    expect(verify.stdout).not.toContain('Index is healthy');
    expect(verify.status).toBe(1);

    const repair = runIndexCli('repair');
    expect(repair.stdout).toContain(`Corrupted files (manual review needed):\n  ${archivePath}: `);
    expect(repair.stdout).not.toContain('No issues to repair');
    expect(repair.status).toBe(0);
  });

  // `repair` prints "No issues to repair" exactly when countRepairable is 0. Anything
  // above 0 loads the embedding model, so the count is tested instead of the command.
  describe('countRepairable, which decides whether repair says "No issues to repair"', () => {
    const none: VerificationResult = {
      missing: [], orphaned: [], outdated: [], corrupted: [], unindexed: [], stale: [], archiveBehind: [],
    };

    it.each<[keyof VerificationResult, Partial<VerificationResult>, number]>([
      ['missing', { missing: [{ path: 'a', reason: 'No summary file' }] }, 1],
      ['orphaned', { orphaned: [{ uuid: 'id', path: 'a' }] }, 1],
      ['outdated', { outdated: [{ path: 'a', fileTime: 2, dbTime: 1 }] }, 1],
      ['unindexed', { unindexed: [{ path: 'a' }] }, 1],
      ['stale', { stale: [{ path: 'a', rowsToRemove: 2, rowsToIndex: 1 }] }, 1],
      ['corrupted', { corrupted: [{ path: 'a', error: 'boom' }] }, 0],
      ['archiveBehind', { archiveBehind: [{ path: 'a' }] }, 0],
    ])('countRepairable with only %s entries', (_category, issues, expected) => {
      expect(countRepairable({ ...none, ...issues })).toBe(expected);
    });
  });
});
