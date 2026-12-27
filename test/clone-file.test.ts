import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import {
  copyFileSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync,
} from 'fs';
import { join } from 'path';
import { tmpdir } from 'os';
import { canCloneIn, cloneOrCopyFile } from '../src/clone-file.js';

const LONG_AGO = new Date('2001-01-01T00:00:00Z');

let dir: string;
let src: string;
let dest: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'em-clone-test-'));
  src = join(dir, 'a.jsonl');
  dest = join(dir, 'b.jsonl');
});
afterEach(() => { rmSync(dir, { recursive: true, force: true }); });

// The first six tests come from obra/episodic-memory#225.
describe('cloneOrCopyFile', () => {
  it('copies content to a new destination', () => {
    writeFileSync(src, '{"line":1}\n');
    cloneOrCopyFile(src, dest);
    expect(readFileSync(dest, 'utf8')).toBe('{"line":1}\n');
  });

  it('replaces an existing destination (archive refresh after the source grew)', () => {
    writeFileSync(src, '{"line":1}\n');
    cloneOrCopyFile(src, dest);
    writeFileSync(src, '{"line":1}\n{"line":2}\n');
    cloneOrCopyFile(src, dest);
    expect(readFileSync(dest, 'utf8')).toBe('{"line":1}\n{"line":2}\n');
  });

  it('gives an independent file: later writes to the source do not reach the copy', () => {
    writeFileSync(src, 'one\n');
    cloneOrCopyFile(src, dest);
    writeFileSync(src, 'two\n');
    expect(readFileSync(dest, 'utf8')).toBe('one\n');
  });

  it('on darwin runs cp -c', () => {
    const calls: Array<[string, string[]]> = [];
    writeFileSync(src, 'x');
    cloneOrCopyFile(src, dest, {
      platform: 'darwin',
      run: (file, args) => { calls.push([file, args]); },
    });
    expect(calls).toEqual([['/bin/cp', ['-c', src, dest]]]);
  });

  it('on darwin falls back to a plain copy when cp fails', () => {
    writeFileSync(src, 'fallback');
    cloneOrCopyFile(src, dest, { platform: 'darwin', run: () => { throw new Error('cp failed'); } });
    expect(readFileSync(dest, 'utf8')).toBe('fallback');
  });

  it.each(['win32', 'linux'] as const)('starts no process on %s', platform => {
    let ran = false;
    writeFileSync(src, 'plain');
    cloneOrCopyFile(src, dest, { platform, run: () => { ran = true; } });
    expect(ran).toBe(false);
    expect(readFileSync(dest, 'utf8')).toBe('plain');
  });

  // A clone keeps the source's mtime, a full copy gets the current time.
  it.runIf(process.platform === 'darwin')('makes a real clone on this Mac', () => {
    writeFileSync(src, 'x'.repeat(100_000));
    utimesSync(src, LONG_AGO, LONG_AGO);
    cloneOrCopyFile(src, dest);
    expect(statSync(dest).mtimeMs).toBe(LONG_AGO.getTime());
  });
});

describe('canCloneIn', () => {
  it('is false when cp reports success but made a full copy', () => {
    const run = (_file: string, args: string[]) => copyFileSync(args[1], args[2]); // fresh mtime
    expect(canCloneIn(dir, { platform: 'darwin', run })).toBe(false);
    expect(readdirSync(dir)).toEqual([]);
  });

  it('is true when the copy kept the mtime of the probe', () => {
    const run = (_file: string, args: string[]) => {
      copyFileSync(args[1], args[2]);
      const { atime, mtime } = statSync(args[1]);
      utimesSync(args[2], atime, mtime);
    };
    expect(canCloneIn(dir, { platform: 'darwin', run })).toBe(true);
    expect(readdirSync(dir)).toEqual([]);
  });

  it('is false when cp fails', () => {
    const run = () => { throw new Error('cp failed'); };
    expect(canCloneIn(dir, { platform: 'darwin', run })).toBe(false);
    expect(readdirSync(dir)).toEqual([]);
  });

  it.each(['win32', 'linux'] as const)('is false on %s, without starting a process', platform => {
    let ran = false;
    expect(canCloneIn(dir, { platform, run: () => { ran = true; } })).toBe(false);
    expect(ran).toBe(false);
    expect(readdirSync(dir)).toEqual([]);
  });

  it('throws when the probe itself cannot be written', () => {
    expect(() => canCloneIn(join(dir, 'missing'), { platform: 'darwin', run: () => {} })).toThrow(/ENOENT/);
  });

  it.runIf(process.platform === 'darwin')('is true on this Mac, and leaves no probe behind', () => {
    expect(canCloneIn(dir)).toBe(true);
    expect(readdirSync(dir)).toEqual([]);
  });
});
