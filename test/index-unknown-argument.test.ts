import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { spawnSync } from 'child_process';
import { existsSync, mkdirSync, mkdtempSync, rmSync } from 'fs';
import { fileURLToPath } from 'url';
import { dirname, join } from 'path';
import { tmpdir } from 'os';

/**
 * A mistyped or misplaced argument must not start a full index run: that can pay for
 * summaries, and a user who typed --dry-run expects no writes.
 */

const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const INDEX_CLI = join(REPO_ROOT, 'dist', 'index-cli.js');
const INDEX_CONVERSATIONS = join(REPO_ROOT, 'cli', 'index-conversations.js');

describe('index with an unknown argument', () => {
  let testDir: string;
  let dbPath: string;
  let env: NodeJS.ProcessEnv;

  beforeEach(() => {
    testDir = mkdtempSync(join(tmpdir(), 'em-index-unknown-'));
    dbPath = join(testDir, 'test.db');
    env = {
      ...process.env,
      TEST_PROJECTS_DIR: join(testDir, 'projects'),
      TEST_ARCHIVE_DIR: join(testDir, 'archive'),
      TEST_DB_PATH: dbPath,
      EPISODIC_MEMORY_CONFIG_DIR: join(testDir, 'config'),
      // A summary call must fail here instead of reaching Claude.
      EPISODIC_MEMORY_API_BASE_URL: 'http://127.0.0.1:9',
      EPISODIC_MEMORY_API_TOKEN: 'unused',
    };
    delete env.EPISODIC_MEMORY_DB_PATH;
    mkdirSync(join(testDir, 'projects'));
    mkdirSync(join(testDir, 'config', 'logs'), { recursive: true });
  });

  afterEach(() => { rmSync(testDir, { recursive: true, force: true }); });

  function run(script: string, args: string[]) {
    return spawnSync(process.execPath, [script, ...args], { env, timeout: 120_000, encoding: 'utf-8' });
  }

  it.each([
    ['--dry-run', ['--dry-run', '--reclone']],
    ['--dry-run', ['--dry-run', '--prune', '--excluded']],
    ['--re-clone', ['--re-clone', '--dry-run']],
    ['verify', ['verify']],
    ['--cleanup', ['--no-summaries', '--cleanup']],
    ['--reclone', ['--concurrency', '--reclone']],
  ])('index-conversations names %s in %j and indexes nothing', (unknown, args) => {
    const { status, stdout, stderr } = run(INDEX_CONVERSATIONS, args);

    expect(status).toBe(1);
    expect(stderr).toContain(`Unknown or misplaced argument: ${unknown}\n`);
    expect(stdout).toBe('');
    expect(existsSync(dbPath)).toBe(false);
  });

  it('index-cli refuses an unknown command', () => {
    const { status, stderr } = run(INDEX_CLI, ['re-clone', '--dry-run']);

    expect(status).toBe(1);
    expect(stderr).toContain('Unknown command: re-clone');
    expect(existsSync(dbPath)).toBe(false);
  });
});
