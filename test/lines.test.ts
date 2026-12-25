import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, rmSync, writeFileSync } from 'fs';
import { join } from 'path';
import { tmpdir } from 'os';
import { readLines } from '../src/lines.js';

describe('readLines', () => {
  let testDir: string;

  beforeEach(() => {
    testDir = mkdtempSync(join(tmpdir(), 'em-lines-test-'));
  });

  afterEach(() => {
    rmSync(testDir, { recursive: true, force: true });
  });

  async function linesOf(content: string): Promise<string[]> {
    const file = join(testDir, 'file.jsonl');
    writeFileSync(file, content);
    const lines: string[] = [];
    for await (const line of readLines(file)) lines.push(line);
    return lines;
  }

  it('splits on LF and CRLF, and keeps empty lines', async () => {
    expect(await linesOf('a\n\nb\r\nc\n')).toEqual(['a', '', 'b', 'c']);
  });

  it('returns a last line that has no newline', async () => {
    expect(await linesOf('a\nb')).toEqual(['a', 'b']);
  });

  it('returns nothing for an empty file', async () => {
    expect(await linesOf('')).toEqual([]);
  });

  // readline breaks here on Node 24 and 26, which cuts one JSON line into two invalid halves.
  it('does not break on U+2028 and U+2029, on any Node version', async () => {
    const line = JSON.stringify({ text: 'x\u2028y\u2029z' });
    expect(await linesOf(line + '\n' + line + '\n')).toEqual([line, line]);
  });

  it('joins a line that spans several read chunks, multi-byte characters included', async () => {
    // The stream reads 64 KiB at a time; the odd prefix makes a chunk end inside a character.
    const long = 'a' + 'ż'.repeat(150_000);
    expect(await linesOf(long + '\r\nshort\n')).toEqual([long, 'short']);
  });

  it('rejects when the file cannot be read', async () => {
    await expect(readLines(join(testDir, 'missing.jsonl')).next()).rejects.toThrow(/ENOENT/);
  });
});
