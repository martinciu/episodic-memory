import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'fs';
import { dirname, join } from 'path';
import { tmpdir } from 'os';
import { parseConversation } from '../src/parser.js';
import { getExcludedPromptsPath } from '../src/paths.js';
import { addExcludedPrompt, loadExcludedPrompts, promptPrefixError } from '../src/prompt-rules.js';
import { syncConversations } from '../src/sync.js';

const line = (role: 'user' | 'assistant', content: string, second: number) =>
  JSON.stringify({
    type: role,
    message: { role, content },
    timestamp: `2026-01-01T00:00:0${second}Z`,
  });

describe('excluded prompts', () => {
  let testDir: string;
  let previousConfigDir: string | undefined;

  beforeEach(() => {
    testDir = mkdtempSync(join(tmpdir(), 'em-prompt-rules-'));
    // The rule file lives in the config dir, so a shared one would leak rules into other tests.
    previousConfigDir = process.env.EPISODIC_MEMORY_CONFIG_DIR;
    process.env.EPISODIC_MEMORY_CONFIG_DIR = join(testDir, 'config');
  });

  afterEach(() => {
    process.env.EPISODIC_MEMORY_CONFIG_DIR = previousConfigDir;
    rmSync(testDir, { recursive: true, force: true });
  });

  function writeRules(content: string): void {
    mkdirSync(dirname(getExcludedPromptsPath()), { recursive: true });
    writeFileSync(getExcludedPromptsPath(), content);
  }

  describe('rule file', () => {
    it('is empty when the file does not exist', () => {
      expect(loadExcludedPrompts()).toEqual([]);
    });

    it('round-trips a prefix exactly, including a leading # and a trailing space', () => {
      expect(addExcludedPrompt('# Task: do the thing ')).toBe(true);
      expect(loadExcludedPrompts()).toEqual(['# Task: do the thing ']);
    });

    it('does not store the same prefix twice', () => {
      expect(addExcludedPrompt('Review this change')).toBe(true);
      expect(addExcludedPrompt('Review this change')).toBe(false);
      expect(readFileSync(getExcludedPromptsPath(), 'utf-8')).toBe('Review this change\n');
    });

    it('appends on a line of its own when the file has no final newline', () => {
      writeRules('First prompt prefix');
      addExcludedPrompt('Second prompt prefix');
      expect(loadExcludedPrompts()).toEqual(['First prompt prefix', 'Second prompt prefix']);
    });

    it('reads CRLF files', () => {
      writeRules('First prompt prefix\r\nSecond prompt prefix\r\n');
      expect(loadExcludedPrompts()).toEqual(['First prompt prefix', 'Second prompt prefix']);
    });

    it('ignores blank lines and lines too short to be a safe rule', () => {
      writeRules('\n   \nHi\nFirst prompt prefix\n');
      expect(loadExcludedPrompts()).toEqual(['First prompt prefix']);
    });

    it('leaves no temp file behind', () => {
      addExcludedPrompt('Review this change');
      expect(readdirSync(dirname(getExcludedPromptsPath()))).toEqual(['exclude-prompts.txt']);
    });

    it.skipIf(process.platform === 'win32')('writes through a symlink, and throws once its target is gone', () => {
      const target = join(testDir, 'synced-rules.txt');
      writeFileSync(target, 'First prompt prefix\n');
      mkdirSync(dirname(getExcludedPromptsPath()), { recursive: true });
      symlinkSync(target, getExcludedPromptsPath());

      addExcludedPrompt('Second prompt prefix');
      expect(lstatSync(getExcludedPromptsPath()).isSymbolicLink()).toBe(true);
      expect(readFileSync(target, 'utf-8')).toBe('First prompt prefix\nSecond prompt prefix\n');

      rmSync(target);
      expect(() => loadExcludedPrompts()).toThrow(/exclude-prompts\.txt/);
    });

    it('throws an error that names the file when it cannot be read', () => {
      mkdirSync(getExcludedPromptsPath(), { recursive: true });
      expect(() => loadExcludedPrompts()).toThrow(/exclude-prompts\.txt/);
    });
  });

  describe('promptPrefixError', () => {
    it.each([
      ['too short', 'Review it'],
      ['only spaces', '              '],
      ['several lines', 'Review this change\nfor bugs'],
    ])('rejects a prefix that is %s', (_name, prefix) => {
      expect(promptPrefixError(prefix)).not.toBeNull();
      expect(() => addExcludedPrompt(prefix)).toThrow();
    });

    it('accepts 10 characters', () => {
      expect(promptPrefixError('Review me!')).toBeNull();
    });
  });

  describe('parseConversation', () => {
    function transcript(): string {
      const file = join(testDir, 'session.jsonl');
      writeFileSync(file, [
        line('user', 'Review this change for security vulnerabilities.\n\nChanged files: a.ts', 0),
        line('assistant', 'No findings', 1),
        line('user', 'What does "Review this change for security" do?', 2),
        line('assistant', 'It starts a review', 3),
      ].join('\n') + '\n');
      return file;
    }

    it('drops only the exchanges that start with a rule and keeps the ids of the rest', async () => {
      const file = transcript();
      const before = await parseConversation(file, 'project', file);
      expect(before).toHaveLength(2);

      addExcludedPrompt('Review this change for security');

      const after = await parseConversation(file, 'project', file);
      expect(after.map(e => e.id)).toEqual([before[1].id]);
    });

    it('is case-sensitive', async () => {
      const file = transcript();
      addExcludedPrompt('review this change for security');
      expect(await parseConversation(file, 'project', file)).toHaveLength(2);
    });
  });

  it('stops sync before it copies anything when the rule file cannot be read', async () => {
    const source = join(testDir, 'projects');
    const archive = join(testDir, 'archive');
    mkdirSync(join(source, 'project'), { recursive: true });
    writeFileSync(join(source, 'project', 'session.jsonl'), line('user', 'Hello there', 0) + '\n');
    mkdirSync(getExcludedPromptsPath(), { recursive: true });

    // A copy without indexing would never be retried: the next sync skips an up-to-date copy.
    await expect(syncConversations(source, archive, { skipSummaries: true })).rejects.toThrow(/exclude-prompts\.txt/);
    expect(() => readFileSync(join(archive, 'project', 'session.jsonl'))).toThrow();
  });
});
