import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
// proper-lockfile hooks the exit signals when first loaded. Loading it here keeps its
// listeners out of the ones that afterEach takes for index-cli's.
import '../src/file-lock.js';
import type { RecloneResult } from '../src/reclone.js';

/**
 * What `index-cli reclone` does with the answer of canCloneIn() and passes on to
 * recloneArchive(). Stubbed and in-process, so that it runs on every platform: files are
 * cloned on macOS only.
 */

const { canCloneIn, recloneArchive } = vi.hoisted(() => ({ canCloneIn: vi.fn(), recloneArchive: vi.fn() }));

vi.mock('../src/clone-file.js', async importOriginal => ({
  ...(await importOriginal<typeof import('../src/clone-file.js')>()),
  canCloneIn,
}));
vi.mock('../src/reclone.js', () => ({ recloneArchive }));

const NOTHING: RecloneResult = {
  recloned: 0, recloneBytes: 0, noOriginal: 0, different: 0, otherVolume: 0, errors: [],
};

const EXIT_EVENTS = ['exit', 'SIGINT', 'SIGTERM', 'SIGHUP'];

describe('index-cli reclone, stubbed', () => {
  const emitter: NodeJS.EventEmitter = process;
  let testDir: string;
  let archive: string;
  let argv: string[];
  let configDir: string | undefined;
  let listenersBefore: Map<string, Function[]>;
  let stderr: string[];

  beforeEach(() => {
    // index-cli runs on import and keeps the sync lock until the process exits, so every
    // case needs a fresh copy of the module and a lock of its own.
    vi.resetModules();
    testDir = mkdtempSync(join(tmpdir(), 'em-index-cli-reclone-'));
    archive = join(testDir, 'archive');
    argv = process.argv;
    configDir = process.env.EPISODIC_MEMORY_CONFIG_DIR;
    process.env.EPISODIC_MEMORY_CONFIG_DIR = testDir;
    process.env.TEST_ARCHIVE_DIR = archive;
    process.env.TEST_PROJECTS_DIR = join(testDir, 'projects');
    listenersBefore = new Map(EXIT_EVENTS.map(event => [event, emitter.listeners(event)]));
    stderr = [];
    vi.spyOn(console, 'log').mockImplementation(() => {});
    vi.spyOn(console, 'error').mockImplementation(message => { stderr.push(String(message)); });
    canCloneIn.mockReset().mockReturnValue(true);
    recloneArchive.mockReset().mockResolvedValue(NOTHING);
  });

  afterEach(() => {
    for (const event of EXIT_EVENTS) {
      for (const listener of emitter.listeners(event)) {
        if (listenersBefore.get(event)!.includes(listener)) continue;
        // index-cli's exit listener releases the sync lock.
        if (event === 'exit') listener();
        emitter.removeListener(event, listener as () => void);
      }
    }
    process.argv = argv;
    process.exitCode = undefined;
    if (configDir === undefined) delete process.env.EPISODIC_MEMORY_CONFIG_DIR;
    else process.env.EPISODIC_MEMORY_CONFIG_DIR = configDir;
    delete process.env.TEST_ARCHIVE_DIR;
    delete process.env.TEST_PROJECTS_DIR;
    vi.restoreAllMocks();
    rmSync(testDir, { recursive: true, force: true });
  });

  async function runReclone(...args: string[]): Promise<void> {
    process.argv = [process.execPath, 'index-cli', 'reclone', ...args];
    await import('../src/index-cli.js');
  }

  it.each([
    ['files cannot be cloned in the archive folder', () => false, [], "files can't be cloned"],
    ['files cannot be cloned there, in a dry run', () => false, ['--dry-run'], "files can't be cloned"],
    ['the archive folder cannot be written to', () => { throw new Error('EACCES: denied'); }, [], "can't be written to.\nEACCES: denied"],
  ])('refuses when %s', async (_name, answer, args, message) => {
    canCloneIn.mockImplementation(answer);
    // The first exit has to stop the command, as the real one does. main() catches this and exits again.
    const exit = vi.spyOn(process, 'exit').mockImplementation((() => {}) as never);
    exit.mockImplementationOnce((() => { throw new Error('exit'); }) as never);
    await runReclone(...args);
    await vi.waitFor(() => expect(exit).toHaveBeenCalledTimes(2));

    expect(exit.mock.calls[0]).toEqual([1]);
    expect(canCloneIn).toHaveBeenCalledWith(archive);
    expect(stderr[0]).toContain('Nothing was changed');
    expect(stderr[0]).toContain(message);
    expect(recloneArchive).not.toHaveBeenCalled();
  });

  it.each([[false, []], [true, ['--dry-run']]])('passes dryRun: %s on', async (dryRun, args) => {
    await runReclone(...args);
    await vi.waitFor(() => expect(recloneArchive).toHaveBeenCalledTimes(1));
    expect(recloneArchive).toHaveBeenCalledWith(archive, [join(testDir, 'projects')], expect.objectContaining({ dryRun }));
  });

  it('lists what failed and exits 1', async () => {
    recloneArchive.mockResolvedValue({ ...NOTHING, errors: [{ file: 'a.jsonl', error: 'disk trouble' }] });
    await runReclone();
    await vi.waitFor(() => expect(process.exitCode).toBe(1));
    expect(stderr.join('\n')).toContain('a.jsonl: disk trouble');
  });
});
