import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
// proper-lockfile hooks the exit signals when first loaded. Loading it here keeps its
// listeners out of the ones that afterEach takes for index-cli's.
import '../src/file-lock.js';
import type { VerificationResult } from '../src/verify.js';

/**
 * What `index-cli repair` passes on to repairIndex. Stubbed and in-process, because the
 * built CLI loads the embedding model as soon as there is something to repair.
 */

const { verifyIndex, repairIndex } = vi.hoisted(() => ({ verifyIndex: vi.fn(), repairIndex: vi.fn() }));

vi.mock('../src/verify.js', async importOriginal => ({
  ...(await importOriginal<typeof import('../src/verify.js')>()),
  verifyIndex,
  repairIndex,
}));

const NO_ISSUES: VerificationResult = {
  missing: [], orphaned: [], outdated: [], corrupted: [], unindexed: [], stale: [], archiveBehind: [],
};

const EXIT_EVENTS = ['exit', 'SIGINT', 'SIGTERM', 'SIGHUP'];

describe('index-cli repair', () => {
  const emitter: NodeJS.EventEmitter = process;
  let testDir: string;
  let argv: string[];
  let configDir: string | undefined;
  let listenersBefore: Map<string, Function[]>;

  beforeEach(() => {
    // index-cli runs on import and keeps the sync lock until the process exits, so every
    // case needs a fresh copy of the module and a lock of its own.
    vi.resetModules();
    testDir = mkdtempSync(join(tmpdir(), 'em-index-cli-repair-'));
    argv = process.argv;
    configDir = process.env.EPISODIC_MEMORY_CONFIG_DIR;
    process.env.EPISODIC_MEMORY_CONFIG_DIR = testDir;
    listenersBefore = new Map(EXIT_EVENTS.map(event => [event, emitter.listeners(event)]));
    vi.spyOn(console, 'log').mockImplementation(() => {});
    verifyIndex.mockReset();
    repairIndex.mockReset();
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
    if (configDir === undefined) delete process.env.EPISODIC_MEMORY_CONFIG_DIR;
    else process.env.EPISODIC_MEMORY_CONFIG_DIR = configDir;
    vi.restoreAllMocks();
    rmSync(testDir, { recursive: true, force: true });
  });

  async function runRepair(...flags: string[]): Promise<void> {
    process.argv = [process.execPath, 'index-cli', 'repair', ...flags];
    await import('../src/index-cli.js');
  }

  it('repairs a stale entry and passes --no-summaries on', async () => {
    const issues = { ...NO_ISSUES, stale: [{ path: 'a', rowsToRemove: 2, rowsToIndex: 1 }] };
    verifyIndex.mockResolvedValue(issues);

    await runRepair('--no-summaries');

    await vi.waitFor(() => expect(repairIndex).toHaveBeenCalledWith(issues, { noSummaries: true }));
    expect(verifyIndex).toHaveBeenCalledWith({ noSummaries: true });
  });

  it('repairs an unindexed entry, with summaries when the flag is absent', async () => {
    const issues = { ...NO_ISSUES, unindexed: [{ path: 'a' }] };
    verifyIndex.mockResolvedValue(issues);

    await runRepair();

    await vi.waitFor(() => expect(repairIndex).toHaveBeenCalledWith(issues, { noSummaries: false }));
  });
});
