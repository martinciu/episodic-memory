import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import fs, {
  appendFileSync, chmodSync, copyFileSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync,
  utimesSync, writeFileSync,
} from 'fs';
import { dirname, join } from 'path';
import { tmpdir } from 'os';
import { execFileSync } from 'child_process';

// The real function, wrapped so that a test can see its calls.
vi.mock('../src/clone-file.js', async importOriginal => {
  const actual = await importOriginal<typeof import('../src/clone-file.js')>();
  return { ...actual, cloneOrCopyFile: vi.fn(actual.cloneOrCopyFile) };
});

import { cloneOrCopyFile } from '../src/clone-file.js';
import { recloneArchive, type RecloneResult } from '../src/reclone.js';
import { syncConversations } from '../src/sync.js';
import { suppressConsole } from './test-utils.js';

const ORIGINAL_TIME = new Date('2024-01-01T00:00:00Z');
const ARCHIVE_TIME = new Date('2024-06-01T00:00:00Z');
const TRANSCRIPT = JSON.stringify({ type: 'user', message: { role: 'user', content: 'a question' } }) + '\n';
const MIB = 1 << 20;
// chmod doesn't block reads on Windows or when running as root.
const chmodWorks = process.platform !== 'win32' && process.getuid?.() !== 0;

const NOTHING: RecloneResult = {
  recloned: 0, recloneBytes: 0, noOriginal: 0, different: 0, otherVolume: 0, errors: [],
};

/** Looks like a clone, on every platform: the same content and mtime, down to the nanosecond. */
function fakeClone(src: string, dest: string): void {
  copyFileSync(src, dest);
  execFileSync('touch', ['-r', src, dest]);
}

describe('recloneArchive', () => {
  let testDir: string;
  let projects: string;
  let archive: string;

  beforeEach(() => {
    testDir = mkdtempSync(join(tmpdir(), 'em-reclone-'));
    projects = join(testDir, 'projects');
    archive = join(testDir, 'archive');
    mkdirSync(projects);
    mkdirSync(archive);
    vi.mocked(cloneOrCopyFile).mockClear();
  });

  afterEach(() => {
    vi.restoreAllMocks();
    delete process.env.CONVERSATION_SEARCH_EXCLUDE_PROJECTS;
    rmSync(testDir, { recursive: true, force: true });
  });

  function write(path: string, content: string | Buffer, time: Date): string {
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, content);
    utimesSync(path, time, time);
    return path;
  }
  const writeOriginal = (name: string, content: string | Buffer) => write(join(projects, name), content, ORIGINAL_TIME);
  const writeArchived = (name: string, content: string | Buffer) => write(join(archive, name), content, ARCHIVE_TIME);

  /** What shows whether a file was replaced or written to. */
  function state(path: string) {
    const { ino, mtimeMs } = statSync(path);
    return { ino, mtimeMs, content: readFileSync(path, 'base64') };
  }

  const tempFiles = () => (readdirSync(testDir, { recursive: true }) as string[]).filter(name => name.includes('.tmp.'));

  const reclone = (options = {}) => recloneArchive(archive, [projects], { clone: fakeClone, ...options });

  it('replaces an identical copy and keeps the archived mtime', async () => {
    writeOriginal('project/conv.jsonl', TRANSCRIPT);
    const archived = writeArchived('project/conv.jsonl', TRANSCRIPT);
    const before = state(archived);

    expect(await reclone()).toEqual({ ...NOTHING, recloned: 1, recloneBytes: TRANSCRIPT.length });

    const after = state(archived);
    expect(after.ino).not.toBe(before.ino);
    expect(after.content).toBe(before.content);
    expect(after.mtimeMs).toBe(ARCHIVE_TIME.getTime());
    expect(tempFiles()).toEqual([]);
  });

  it('clones with cloneOrCopyFile, into a temp file that no reader takes for a transcript', async () => {
    const original = writeOriginal('project/conv.jsonl', TRANSCRIPT);
    const archived = writeArchived('project/conv.jsonl', TRANSCRIPT);

    await recloneArchive(archive, [projects]);
    expect(vi.mocked(cloneOrCopyFile).mock.calls).toEqual([[original, `${archived}.tmp.${process.pid}`]]);
  });

  // `cp` failed for this one file, or a linked project folder is on a volume that can't clone.
  it('leaves the archived file alone when it got a full copy instead of a clone', async () => {
    writeOriginal('project/conv.jsonl', TRANSCRIPT);
    const archived = writeArchived('project/conv.jsonl', TRANSCRIPT);
    const before = state(archived);

    expect(await reclone({ clone: copyFileSync })).toEqual({
      ...NOTHING, errors: [{ file: archived, error: 'could not be cloned, only copied in full' }],
    });
    expect(state(archived)).toEqual(before);
    expect(tempFiles()).toEqual([]);
  });

  it.each(['utimesSync', 'renameSync'] as const)('leaves the archived file as it was when %s fails', async method => {
    writeOriginal('project/conv.jsonl', TRANSCRIPT);
    const archived = writeArchived('project/conv.jsonl', TRANSCRIPT);
    const before = state(archived);
    let duringTheCall: unknown;
    vi.spyOn(fs, method).mockImplementation(() => {
      duringTheCall = state(archived);
      throw new Error('disk trouble');
    });

    expect(await reclone()).toEqual({ ...NOTHING, errors: [{ file: archived, error: 'disk trouble' }] });
    expect(duringTheCall).toEqual(before);
    expect(state(archived)).toEqual(before);
    expect(tempFiles()).toEqual([]);
  });

  it('sets the archived mtime before the rename', async () => {
    writeOriginal('project/conv.jsonl', TRANSCRIPT);
    writeArchived('project/conv.jsonl', TRANSCRIPT);
    const renameSync = fs.renameSync;
    let renamed: number | undefined;
    vi.spyOn(fs, 'renameSync').mockImplementation((from, to) => {
      renamed = statSync(from).mtimeMs;
      renameSync(from, to);
    });

    expect((await reclone()).recloned).toBe(1);
    expect(renamed).toBe(ARCHIVE_TIME.getTime());
  });

  // As sync does: a rounded-down mtime could be older than the original's.
  it('rounds the archived mtime up to a whole millisecond', async () => {
    writeOriginal('project/conv.jsonl', TRANSCRIPT);
    const archived = writeArchived('project/conv.jsonl', TRANSCRIPT);
    utimesSync(archived, 1700000000.1234, 1700000000.1234);

    expect((await reclone()).recloned).toBe(1);
    expect(statSync(archived).mtimeMs).toBeCloseTo(1700000000124, 1);
  });

  it('leaves the original alone', async () => {
    const original = writeOriginal('project/conv.jsonl', TRANSCRIPT);
    writeArchived('project/conv.jsonl', TRANSCRIPT);
    const before = state(original);

    expect((await reclone()).recloned).toBe(1);
    expect(state(original)).toEqual(before);
  });

  it('leaves a file without an original alone', async () => {
    const archived = writeArchived('project/conv.jsonl', TRANSCRIPT);
    const before = state(archived);

    expect(await reclone()).toEqual({ ...NOTHING, noOriginal: 1 });
    expect(state(archived)).toEqual(before);
  });

  it('leaves a file of another size alone, and one with other bytes of the same size', async () => {
    writeOriginal('project/longer.jsonl', TRANSCRIPT);
    writeOriginal('project/rewritten.jsonl', 'new text\n');
    const files = [
      writeArchived('project/longer.jsonl', TRANSCRIPT + TRANSCRIPT),
      writeArchived('project/rewritten.jsonl', 'old text\n'),
    ];
    const before = files.map(state);

    expect(await reclone()).toEqual({ ...NOTHING, different: 2 });
    expect(files.map(state)).toEqual(before);
    expect(tempFiles()).toEqual([]);
  });

  it('leaves the archived file alone when the original grows while it is cloned', async () => {
    writeOriginal('project/conv.jsonl', TRANSCRIPT);
    const archived = writeArchived('project/conv.jsonl', TRANSCRIPT);
    const before = state(archived);

    const clone = (src: string, dest: string) => {
      appendFileSync(src, TRANSCRIPT);
      fakeClone(src, dest);
    };
    expect(await reclone({ clone })).toEqual({ ...NOTHING, different: 1 });
    expect(state(archived)).toEqual(before);
    expect(tempFiles()).toEqual([]);
  });

  // The clone is the snapshot that ends up in the archive, so what the original holds afterwards doesn't matter.
  it('compares the clone, not the original', async () => {
    writeOriginal('project/conv.jsonl', TRANSCRIPT);
    const archived = writeArchived('project/conv.jsonl', TRANSCRIPT);

    const clone = (src: string, dest: string) => {
      fakeClone(src, dest);
      appendFileSync(src, TRANSCRIPT);
    };
    expect((await reclone({ clone })).recloned).toBe(1);
    expect(readFileSync(archived, 'utf-8')).toBe(TRANSCRIPT);
  });

  it('handles subagent files and excluded folders', async () => {
    process.env.CONVERSATION_SEARCH_EXCLUDE_PROJECTS = 'project';
    const name = 'project/33333333-3333-4333-8333-333333333333/subagents/agent-1.jsonl';
    writeOriginal(name, TRANSCRIPT);
    const archived = writeArchived(name, TRANSCRIPT);
    const before = state(archived);

    expect((await reclone()).recloned).toBe(1);
    expect(state(archived).ino).not.toBe(before.ino);
  });

  it('leaves a file alone when its original is on another volume', async () => {
    const original = writeOriginal('project/conv.jsonl', TRANSCRIPT);
    const archived = writeArchived('project/conv.jsonl', TRANSCRIPT);
    const before = state(archived);
    const realStatSync = fs.statSync;
    vi.spyOn(fs, 'statSync').mockImplementation(((path: string) => {
      const stat = realStatSync(path);
      if (path === original) stat.dev += 1;
      return stat;
    }) as typeof fs.statSync);

    expect(await reclone()).toEqual({ ...NOTHING, otherVolume: 1 });
    expect(state(archived)).toEqual(before);
  });

  it('uses the original on this volume when another one is elsewhere', async () => {
    const far = writeOriginal('project/conv.jsonl', TRANSCRIPT);
    const other = join(testDir, 'transcripts');
    write(join(other, 'project/conv.jsonl'), TRANSCRIPT, ORIGINAL_TIME);
    writeArchived('project/conv.jsonl', TRANSCRIPT);
    const realStatSync = fs.statSync;
    vi.spyOn(fs, 'statSync').mockImplementation(((path: string) => {
      const stat = realStatSync(path);
      if (path === far) stat.dev += 1;
      return stat;
    }) as typeof fs.statSync);

    expect(await recloneArchive(archive, [projects, other], { clone: fakeClone })).toEqual({
      ...NOTHING, recloned: 1, recloneBytes: TRANSCRIPT.length,
    });
  });

  it('looks in every source folder', async () => {
    const other = join(testDir, 'transcripts');
    write(join(projects, 'project/conv.jsonl'), 'new text\n', ORIGINAL_TIME);
    write(join(other, 'project/conv.jsonl'), 'old text\n', ORIGINAL_TIME);
    const archived = writeArchived('project/conv.jsonl', 'old text\n');

    const result = await recloneArchive(archive, [projects, other], { clone: fakeClone });

    expect(result).toEqual({ ...NOTHING, recloned: 1, recloneBytes: 9 });
    expect(readFileSync(archived, 'utf-8')).toBe('old text\n');
    expect(tempFiles()).toEqual([]);
  });

  it('leaves summaries alone', async () => {
    writeOriginal('project/conv-summary.txt', 'summary');
    const summary = writeArchived('project/conv-summary.txt', 'summary');
    const before = state(summary);

    expect(await reclone()).toEqual(NOTHING);
    expect(state(summary)).toEqual(before);
  });

  // Replacing the file would replace the original, which a live session may have open.
  it('leaves a file alone when the archive folder is a link to the original one', async () => {
    const original = writeOriginal('project/conv.jsonl', TRANSCRIPT);
    symlinkSync(join(projects, 'project'), join(archive, 'project'));
    const before = state(original);

    expect(await reclone()).toEqual({ ...NOTHING, noOriginal: 1 });
    expect(state(original)).toEqual(before);
  });

  it('leaves the original alone when another source folder has an identical file', async () => {
    const original = writeOriginal('project/conv.jsonl', TRANSCRIPT);
    symlinkSync(join(projects, 'project'), join(archive, 'project'));
    const other = join(testDir, 'transcripts');
    write(join(other, 'project/conv.jsonl'), TRANSCRIPT, ORIGINAL_TIME);
    const before = state(original);

    expect(await recloneArchive(archive, [projects, other], { clone: fakeClone })).toEqual({ ...NOTHING, noOriginal: 1 });
    expect(state(original)).toEqual(before);
  });

  it('skips a dangling link in the archive', async () => {
    symlinkSync(join(testDir, 'gone'), join(archive, 'a-dangling'));
    writeOriginal('project/conv.jsonl', TRANSCRIPT);
    writeArchived('project/conv.jsonl', TRANSCRIPT);

    expect(await reclone()).toEqual({ ...NOTHING, recloned: 1, recloneBytes: TRANSCRIPT.length });
  });

  it('lists a link that points to itself, and goes on', async () => {
    const loop = join(archive, 'a-loop');
    symlinkSync(loop, loop);
    writeOriginal('project/conv.jsonl', TRANSCRIPT);
    writeArchived('project/conv.jsonl', TRANSCRIPT);

    const result = await reclone();
    expect(result).toMatchObject({ recloned: 1, errors: [{ file: loop, error: expect.stringContaining('ELOOP') }] });
    expect(result.errors).toHaveLength(1);
  });

  it.skipIf(!chmodWorks)('lists a project folder that it cannot read, and goes on', async () => {
    writeArchived('a-locked/conv.jsonl', TRANSCRIPT);
    writeOriginal('project/conv.jsonl', TRANSCRIPT);
    writeArchived('project/conv.jsonl', TRANSCRIPT);
    const locked = join(archive, 'a-locked');
    chmodSync(locked, 0o000);
    try {
      const result = await reclone();
      expect(result).toMatchObject({ recloned: 1, errors: [{ file: locked, error: expect.stringContaining('EACCES') }] });
      expect(result.errors).toHaveLength(1);
    } finally {
      chmodSync(locked, 0o755);
    }
  });

  it('goes on after an error', async () => {
    for (const name of ['project-a/conv.jsonl', 'project-b/conv.jsonl']) {
      writeOriginal(name, TRANSCRIPT);
      writeArchived(name, TRANSCRIPT);
    }
    const failing = join(archive, 'project-a/conv.jsonl');
    const before = state(failing);

    const clone = (src: string, dest: string) => {
      fakeClone(src, dest);
      if (src.includes('project-a')) throw new Error('disk trouble');
    };
    expect(await reclone({ clone })).toEqual({
      ...NOTHING,
      recloned: 1,
      recloneBytes: TRANSCRIPT.length,
      errors: [{ file: failing, error: 'disk trouble' }],
    });
    expect(state(failing)).toEqual(before);
    expect(tempFiles()).toEqual([]);
  });

  it('dry run counts and changes nothing', async () => {
    writeOriginal('project/same.jsonl', TRANSCRIPT);
    writeOriginal('project/rewritten.jsonl', 'new text\n');
    const files = [
      writeArchived('project/same.jsonl', TRANSCRIPT),
      writeArchived('project/rewritten.jsonl', 'old text\n'),
      writeArchived('project/alone.jsonl', TRANSCRIPT),
    ];
    const before = files.map(state);

    const clone = () => { throw new Error('must not clone'); };
    expect(await reclone({ dryRun: true, clone })).toEqual({
      ...NOTHING, recloned: 1, recloneBytes: TRANSCRIPT.length, different: 1, noOriginal: 1,
    });
    expect(files.map(state)).toEqual(before);
  });

  it('lets signal handlers run between files', async () => {
    for (const name of ['project/1.jsonl', 'project/2.jsonl', 'project/3.jsonl']) {
      writeOriginal(name, TRANSCRIPT);
      writeArchived(name, TRANSCRIPT);
    }
    const events: string[] = [];
    let next: NodeJS.Immediate;
    const tick = () => { events.push('tick'); next = setImmediate(tick); };
    next = setImmediate(tick);
    try {
      await reclone({ clone: (src: string, dest: string) => { events.push('clone'); fakeClone(src, dest); } });
    } finally {
      clearImmediate(next);
    }

    expect(events.filter(event => event === 'clone')).toHaveLength(3);
    expect(events.join(' ')).not.toContain('clone clone');
  });

  it('reports progress after each file', async () => {
    writeOriginal('project/1.jsonl', TRANSCRIPT);
    writeArchived('project/1.jsonl', TRANSCRIPT);
    writeArchived('project/2.jsonl', TRANSCRIPT);

    const progress: number[] = [];
    await reclone({ onProgress: (done: number) => progress.push(done) });
    expect(progress).toEqual([1, 2]);
  });

  it('compares files larger than one read chunk', async () => {
    const content = Buffer.alloc(3 * MIB, 'x');
    const lastByteDiffers = Buffer.from(content);
    lastByteDiffers[content.length - 1] = 'y'.charCodeAt(0);
    writeOriginal('project/different.jsonl', content);
    writeArchived('project/different.jsonl', lastByteDiffers);
    writeOriginal('project/same.jsonl', content);
    writeArchived('project/same.jsonl', content);

    expect(await reclone()).toEqual({ ...NOTHING, recloned: 1, recloneBytes: 3 * MIB, different: 1 });
  });

  it('compares correctly when a read returns fewer bytes than asked for', async () => {
    writeOriginal('project/different.jsonl', 'text one\n');
    writeArchived('project/different.jsonl', 'text two\n');
    writeOriginal('project/same.jsonl', TRANSCRIPT);
    writeArchived('project/same.jsonl', TRANSCRIPT);

    // Between 1 and 3 bytes at a time, so the two files of a pair get out of step.
    const readSync = fs.readSync as (fd: number, buffer: Buffer, offset: number, length: number, position: null) => number;
    let calls = 0;
    vi.spyOn(fs, 'readSync').mockImplementation(((
      fd: number, buffer: Buffer, offset: number, length: number, position: null
    ) => readSync(fd, buffer, offset, Math.min(length, 1 + (calls++ % 3)), position)) as typeof fs.readSync);

    expect(await reclone()).toEqual({ ...NOTHING, recloned: 1, recloneBytes: TRANSCRIPT.length, different: 1 });
    expect(calls).toBeGreaterThan(4);
  });

  describe('after a re-clone, sync copies nothing', () => {
    let restoreConsole: () => void;
    beforeEach(() => { restoreConsole = suppressConsole(); });
    afterEach(() => { restoreConsole(); });

    const sync = () => syncConversations(projects, archive, { skipIndex: true, skipSummaries: true });

    it('when an earlier sync made the archived file', async () => {
      const original = writeOriginal('project/conv.jsonl', TRANSCRIPT);
      utimesSync(original, 1700000000.1234, 1700000000.1234);
      expect(statSync(original).mtimeMs % 1).not.toBe(0);
      expect((await sync()).copied).toBe(1);

      expect((await reclone()).recloned).toBe(1);
      expect(await sync()).toMatchObject({ copied: 0, skipped: 1, errors: [] });
    });

    // Not from utimesSync(), which can only set mtimes that it can also write back exactly. A
    // fixed value, because on Node 22 a few in 10,000 still end up older after the rounding.
    it('when the archived file has the mtime of its original, down to the nanosecond', async () => {
      const files = [
        writeOriginal('project/conv.jsonl', TRANSCRIPT),
        writeArchived('project/conv.jsonl', TRANSCRIPT),
      ];
      for (const file of files) execFileSync('touch', ['-d', '2023-11-14T22:13:20.123456789Z', file]);
      expect(statSync(files[0], { bigint: true }).mtimeNs % 1000n).toBe(789n);

      expect((await reclone()).recloned).toBe(1);
      expect(await sync()).toMatchObject({ copied: 0, skipped: 1, errors: [] });
    });

    it.runIf(process.platform === 'darwin')('when `index` made it, as a clone with the mtime of its original', async () => {
      const original = writeOriginal('project/conv.jsonl', TRANSCRIPT);
      utimesSync(original, 1700000000.1234, 1700000000.1234);
      mkdirSync(join(archive, 'project'));
      cloneOrCopyFile(original, join(archive, 'project/conv.jsonl'));

      expect((await recloneArchive(archive, [projects])).recloned).toBe(1);
      expect(await sync()).toMatchObject({ copied: 0, skipped: 1, errors: [] });
    });
  });
});
