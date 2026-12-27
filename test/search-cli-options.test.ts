import { describe, expect, it } from 'vitest';
import { spawnSync } from 'child_process';
import { fileURLToPath } from 'url';

const SEARCH_CLI = fileURLToPath(new URL('../dist/search-cli.js', import.meta.url));

describe('search-cli options', () => {
  it.each([['abc'], ['0'], ['1.5'], []])('rejects --limit %s', (...value) => {
    const result = spawnSync(process.execPath, [SEARCH_CLI, 'query', '--text', '--limit', ...value], {
      timeout: 10_000,
      encoding: 'utf-8',
    });

    expect(result.status).toBe(1);
    expect(result.stderr).toContain('Invalid --limit value');
  });
});
