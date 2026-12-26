import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { verifyIndex, repairIndex, VerificationResult } from '../src/verify.js';
import { formatErrorSentinel } from '../src/summary-sentinel.js';
import { suppressConsole } from './test-utils.js';
import fs from 'fs';
import path from 'path';
import os from 'os';
import Database from 'better-sqlite3';
import { initDatabase, insertExchange } from '../src/db.js';
import { ConversationExchange } from '../src/types.js';
import { summarizeConversation } from '../src/summarizer.js';
import { generateExchangeEmbedding } from '../src/embeddings.js';
import { shouldSkipConversation } from '../src/sync.js';
import { createHash } from 'crypto';

vi.mock('../src/embeddings.js', () => ({
  initEmbeddings: vi.fn(async () => {}),
  generateExchangeEmbedding: vi.fn(async () => new Array(1024).fill(0.1))
}));

vi.mock('../src/summarizer.js', () => ({
  summarizeConversation: vi.fn(async () => 'Mock summary')
}));

// The real marker check, wrapped so that tests can count its calls: it streams a whole file.
vi.mock('../src/sync.js', async importOriginal => {
  const actual = await importOriginal<typeof import('../src/sync.js')>();
  return { ...actual, shouldSkipConversation: vi.fn(actual.shouldSkipConversation) };
});

// Suppress console output for clean test runs
const restoreConsole = suppressConsole();

// A minimal transcript with one user/assistant exchange.
function userAssistantLines(user = 'Hi', assistant = 'Hello'): string {
  return [
    JSON.stringify({ type: 'user', message: { role: 'user', content: user }, timestamp: '2024-01-01T00:00:00Z' }),
    JSON.stringify({ type: 'assistant', message: { role: 'assistant', content: assistant }, timestamp: '2024-01-01T00:00:01Z' })
  ].join('\n');
}

describe('verifyIndex', () => {
  const testDir = path.join(os.tmpdir(), 'conversation-search-test-' + Date.now());
  const projectsDir = path.join(testDir, '.claude', 'projects');
  const archiveDir = path.join(testDir, '.config', 'superpowers', 'conversation-archive');
  const dbPath = path.join(testDir, '.config', 'superpowers', 'conversation-index', 'db.sqlite');

  beforeEach(() => {
    // Create test directories
    fs.mkdirSync(path.join(testDir, '.config', 'superpowers', 'conversation-index'), { recursive: true });
    fs.mkdirSync(projectsDir, { recursive: true });
    fs.mkdirSync(archiveDir, { recursive: true });

    // Override environment paths for testing
    process.env.TEST_PROJECTS_DIR = projectsDir;
    process.env.TEST_ARCHIVE_DIR = archiveDir;
    process.env.TEST_DB_PATH = dbPath;
  });

  afterEach(() => {
    // Clean up test directory
    fs.rmSync(testDir, { recursive: true, force: true });
    delete process.env.TEST_PROJECTS_DIR;
    delete process.env.TEST_ARCHIVE_DIR;
    delete process.env.TEST_DB_PATH;
  });

  it('should skip excluded projects', async () => {
    // Create two projects in archive
    const projectA = path.join(archiveDir, 'project-a');
    const projectB = path.join(archiveDir, 'project-b');
    fs.mkdirSync(projectA, { recursive: true });
    fs.mkdirSync(projectB, { recursive: true });

    // Create conversations (missing summaries to trigger detection)
    const messages = [
      JSON.stringify({ type: 'user', message: { role: 'user', content: 'Hello' }, timestamp: '2024-01-01T00:00:00Z' }),
      JSON.stringify({ type: 'assistant', message: { role: 'assistant', content: 'Hi' }, timestamp: '2024-01-01T00:00:01Z' })
    ];
    fs.writeFileSync(path.join(projectA, 'conv1.jsonl'), messages.join('\n'));
    fs.writeFileSync(path.join(projectB, 'conv2.jsonl'), messages.join('\n'));

    // Exclude project-a
    process.env.CONVERSATION_SEARCH_EXCLUDE_PROJECTS = 'project-a';
    const result = await verifyIndex();
    delete process.env.CONVERSATION_SEARCH_EXCLUDE_PROJECTS;

    // Only project-b should be checked (missing summary)
    expect(result.missing.length).toBe(1);
    expect(result.missing[0].path).toContain('project-b');
  });

  it('detects missing summaries', async () => {
    // Create a test conversation file without a summary
    const projectArchive = path.join(archiveDir, 'test-project');
    fs.mkdirSync(projectArchive, { recursive: true });

    const conversationPath = path.join(projectArchive, 'test-conversation.jsonl');

    // Create proper JSONL format (one JSON object per line)
    const messages = [
      JSON.stringify({ type: 'user', message: { role: 'user', content: 'Hello' }, timestamp: '2024-01-01T00:00:00Z' }),
      JSON.stringify({ type: 'assistant', message: { role: 'assistant', content: 'Hi there!' }, timestamp: '2024-01-01T00:00:01Z' })
    ];
    fs.writeFileSync(conversationPath, messages.join('\n'));

    const result = await verifyIndex();

    expect(result.missing.length).toBe(1);
    expect(result.missing[0].path).toBe(conversationPath);
    expect(result.missing[0].reason).toBe('No summary file');
  });

  it('flags conversations with an error sentinel as missing so repair re-attempts them (#96)', async () => {
    const { formatErrorSentinel } = await import('../src/summary-sentinel.js');
    const projectArchive = path.join(archiveDir, 'test-project');
    fs.mkdirSync(projectArchive, { recursive: true });

    const conversationPath = path.join(projectArchive, 'errored-conversation.jsonl');
    const summaryPath = conversationPath.replace('.jsonl', '-summary.txt');
    const messages = [
      JSON.stringify({ type: 'user', message: { role: 'user', content: 'Hi' }, timestamp: '2024-01-01T00:00:00Z' }),
      JSON.stringify({ type: 'assistant', message: { role: 'assistant', content: 'Hello' }, timestamp: '2024-01-01T00:00:01Z' })
    ];
    fs.writeFileSync(conversationPath, messages.join('\n'));
    fs.writeFileSync(summaryPath, formatErrorSentinel(new Error('Transient outage')), 'utf-8');

    const result = await verifyIndex();
    expect(result.missing.length).toBe(1);
    expect(result.missing[0].path).toBe(conversationPath);
    expect(result.missing[0].reason).toMatch(/error sentinel/i);
  });

  it('does not flag conversations with real summaries as missing', async () => {
    const projectArchive = path.join(archiveDir, 'test-project');
    fs.mkdirSync(projectArchive, { recursive: true });

    const conversationPath = path.join(projectArchive, 'summarized.jsonl');
    const summaryPath = conversationPath.replace('.jsonl', '-summary.txt');
    const messages = [
      JSON.stringify({ type: 'user', message: { role: 'user', content: 'Hi' }, timestamp: '2024-01-01T00:00:00Z' }),
      JSON.stringify({ type: 'assistant', message: { role: 'assistant', content: 'Hello' }, timestamp: '2024-01-01T00:00:01Z' })
    ];
    fs.writeFileSync(conversationPath, messages.join('\n'));
    fs.writeFileSync(summaryPath, 'A real summary of the conversation.', 'utf-8');

    const result = await verifyIndex();
    expect(result.missing.length).toBe(0);
  });

  it('does not report unsummarized subagent transcripts as missing (#31)', async () => {
    const projectArchive = path.join(archiveDir, 'test-project');
    const subagentDir = path.join(projectArchive, 'a8868824-cd73-4ec9-92e5-a3fb4e827c61', 'subagents');
    fs.mkdirSync(subagentDir, { recursive: true });
    fs.writeFileSync(path.join(projectArchive, 'main.jsonl'), userAssistantLines());
    fs.writeFileSync(path.join(subagentDir, 'agent-abc123.jsonl'), userAssistantLines());

    const result = await verifyIndex();
    expect(result.missing.length).toBe(1);
    expect(result.missing[0].path.endsWith('main.jsonl')).toBe(true);
  });

  it('does not report a subagent transcript with an error sentinel as missing', async () => {
    const { formatErrorSentinel } = await import('../src/summary-sentinel.js');
    const subagentDir = path.join(archiveDir, 'test-project', 'a8868824-cd73-4ec9-92e5-a3fb4e827c61', 'subagents');
    fs.mkdirSync(subagentDir, { recursive: true });
    const subagentPath = path.join(subagentDir, 'agent-abc123.jsonl');
    fs.writeFileSync(subagentPath, userAssistantLines());
    fs.writeFileSync(subagentPath.replace('.jsonl', '-summary.txt'), formatErrorSentinel(new Error('old failure')), 'utf-8');

    const result = await verifyIndex();
    expect(result.missing.length).toBe(0);
  });

  it('detects orphaned database entries', async () => {
    // Initialize database
    const db = initDatabase();

    // Create an exchange in the database
    const exchange: ConversationExchange = {
      id: 'orphan-id-1',
      project: 'deleted-project',
      timestamp: '2024-01-01T00:00:00Z',
      userMessage: 'This conversation was deleted',
      assistantMessage: 'But still in database',
      archivePath: path.join(archiveDir, 'deleted-project', 'deleted.jsonl'),
      lineStart: 1,
      lineEnd: 2
    };

    const embedding = new Array(1024).fill(0.1);
    insertExchange(db, exchange, embedding);
    db.close();

    // Verify detects orphaned entry (file doesn't exist)
    const result = await verifyIndex();

    expect(result.orphaned.length).toBe(1);
    expect(result.orphaned[0].uuid).toBe('orphan-id-1');
    expect(result.orphaned[0].path).toBe(exchange.archivePath);
  });

  it('detects outdated files (file modified after last_indexed)', async () => {
    // Create conversation file with summary
    const projectArchive = path.join(archiveDir, 'test-project');
    fs.mkdirSync(projectArchive, { recursive: true });

    const conversationPath = path.join(projectArchive, 'updated-conversation.jsonl');
    const summaryPath = conversationPath.replace('.jsonl', '-summary.txt');

    // Create initial conversation
    const messages = [
      JSON.stringify({ type: 'user', message: { role: 'user', content: 'Hello' }, timestamp: '2024-01-01T00:00:00Z' }),
      JSON.stringify({ type: 'assistant', message: { role: 'assistant', content: 'Hi there!' }, timestamp: '2024-01-01T00:00:01Z' })
    ];
    fs.writeFileSync(conversationPath, messages.join('\n'));
    fs.writeFileSync(summaryPath, 'Test summary');

    // Index it
    const db = initDatabase();
    const exchange: ConversationExchange = {
      id: 'updated-id-1',
      project: 'test-project',
      timestamp: '2024-01-01T00:00:00Z',
      userMessage: 'Hello',
      assistantMessage: 'Hi there!',
      archivePath: conversationPath,
      lineStart: 1,
      lineEnd: 2
    };

    const embedding = new Array(1024).fill(0.1);
    insertExchange(db, exchange, embedding);

    // Get the last_indexed timestamp
    const row = db.prepare(`SELECT last_indexed FROM exchanges WHERE id = ?`).get('updated-id-1') as any;
    const lastIndexed = row.last_indexed;
    db.close();

    // Wait a bit, then modify the file
    await new Promise(resolve => setTimeout(resolve, 10));

    // Update the conversation file
    const updatedMessages = [
      ...messages,
      JSON.stringify({ type: 'user', message: { role: 'user', content: 'New message' }, timestamp: '2024-01-01T00:00:02Z' })
    ];
    fs.writeFileSync(conversationPath, updatedMessages.join('\n'));

    // Verify detects outdated file
    const result = await verifyIndex();

    expect(result.outdated.length).toBe(1);
    expect(result.outdated[0].path).toBe(conversationPath);
    expect(result.outdated[0].dbTime).toBe(lastIndexed);
    expect(result.outdated[0].fileTime).toBeGreaterThan(lastIndexed);
  });

  it('still reports an outdated subagent transcript as outdated, not missing (#31)', async () => {
    const subagentDir = path.join(archiveDir, 'test-project', 'a8868824-cd73-4ec9-92e5-a3fb4e827c61', 'subagents');
    fs.mkdirSync(subagentDir, { recursive: true });
    const subagentPath = path.join(subagentDir, 'agent-abc123.jsonl');
    fs.writeFileSync(subagentPath, userAssistantLines());

    const db = initDatabase();
    insertExchange(db, {
      id: 'subagent-outdated-1',
      project: 'test-project',
      timestamp: '2024-01-01T00:00:00Z',
      userMessage: 'Hi',
      assistantMessage: 'Hello',
      archivePath: subagentPath,
      lineStart: 1,
      lineEnd: 2
    }, new Array(1024).fill(0.1));
    const row = db.prepare(`SELECT last_indexed FROM exchanges WHERE id = ?`).get('subagent-outdated-1') as any;
    db.close();

    // Make the file newer than its last_indexed stamp.
    const newer = new Date(row.last_indexed + 60_000);
    fs.utimesSync(subagentPath, newer, newer);

    const result = await verifyIndex();

    expect(result.missing).toEqual([]);
    expect(result.outdated.map(o => o.path)).toEqual([subagentPath]);
  });

  // Note: Parser is resilient to malformed JSON - it skips bad lines
  // Corruption detection would require file system errors or permission issues
  // which are harder to test. Skipping for now as missing summaries is the
  // primary use case for verification.
});

describe('repairIndex', () => {
  const testDir = path.join(os.tmpdir(), 'conversation-repair-test-' + Date.now());
  const projectsDir = path.join(testDir, '.claude', 'projects');
  const archiveDir = path.join(testDir, '.config', 'superpowers', 'conversation-archive');
  const dbPath = path.join(testDir, '.config', 'superpowers', 'conversation-index', 'db.sqlite');

  beforeEach(() => {
    // Create test directories
    fs.mkdirSync(path.join(testDir, '.config', 'superpowers', 'conversation-index'), { recursive: true });
    fs.mkdirSync(projectsDir, { recursive: true });
    fs.mkdirSync(archiveDir, { recursive: true });

    // Override environment paths for testing
    process.env.TEST_PROJECTS_DIR = projectsDir;
    process.env.TEST_ARCHIVE_DIR = archiveDir;
    process.env.TEST_DB_PATH = dbPath;
    vi.mocked(summarizeConversation).mockReset();
    vi.mocked(summarizeConversation).mockResolvedValue('Mock summary');
  });

  afterEach(() => {
    // Clean up test directory
    fs.rmSync(testDir, { recursive: true, force: true });
    delete process.env.TEST_PROJECTS_DIR;
    delete process.env.TEST_ARCHIVE_DIR;
    delete process.env.TEST_DB_PATH;
  });

  it('deletes orphaned database entries during repair', async () => {
    // Initialize database with orphaned entry
    const db = initDatabase();

    const exchange: ConversationExchange = {
      id: 'orphan-repair-1',
      project: 'deleted-project',
      timestamp: '2024-01-01T00:00:00Z',
      userMessage: 'This conversation was deleted',
      assistantMessage: 'But still in database',
      archivePath: path.join(archiveDir, 'deleted-project', 'deleted.jsonl'),
      lineStart: 1,
      lineEnd: 2
    };

    const embedding = new Array(1024).fill(0.1);
    insertExchange(db, exchange, embedding);
    db.close();

    // Verify it's there
    const dbBefore = initDatabase();
    const beforeCount = dbBefore.prepare(`SELECT COUNT(*) as count FROM exchanges WHERE id = ?`).get('orphan-repair-1') as { count: number };
    expect(beforeCount.count).toBe(1);
    dbBefore.close();

    // Run repair
    const issues = await verifyIndex();
    expect(issues.orphaned.length).toBe(1);
    await repairIndex(issues);

    // Verify it's gone
    const dbAfter = initDatabase();
    const afterCount = dbAfter.prepare(`SELECT COUNT(*) as count FROM exchanges WHERE id = ?`).get('orphan-repair-1') as { count: number };
    expect(afterCount.count).toBe(0);
    dbAfter.close();
  });

  it('re-indexes outdated files during repair', { timeout: 30000 }, async () => {
    // Create conversation file with summary
    const projectArchive = path.join(archiveDir, 'test-project');
    fs.mkdirSync(projectArchive, { recursive: true });

    const conversationPath = path.join(projectArchive, 'outdated-repair.jsonl');
    const summaryPath = conversationPath.replace('.jsonl', '-summary.txt');

    // Create initial conversation
    const messages = [
      JSON.stringify({ type: 'user', message: { role: 'user', content: 'Hello' }, timestamp: '2024-01-01T00:00:00Z' }),
      JSON.stringify({ type: 'assistant', message: { role: 'assistant', content: 'Hi there!' }, timestamp: '2024-01-01T00:00:01Z' })
    ];
    fs.writeFileSync(conversationPath, messages.join('\n'));
    fs.writeFileSync(summaryPath, 'Old summary');

    // Index it
    const db = initDatabase();
    const exchange: ConversationExchange = {
      id: 'outdated-repair-1',
      project: 'test-project',
      timestamp: '2024-01-01T00:00:00Z',
      userMessage: 'Hello',
      assistantMessage: 'Hi there!',
      archivePath: conversationPath,
      lineStart: 1,
      lineEnd: 2
    };

    const embedding = new Array(1024).fill(0.1);
    insertExchange(db, exchange, embedding);

    // Get the last_indexed timestamp
    const beforeRow = db.prepare(`SELECT last_indexed FROM exchanges WHERE id = ?`).get('outdated-repair-1') as any;
    const beforeIndexed = beforeRow.last_indexed;
    db.close();

    // Wait a bit, then modify the file
    await new Promise(resolve => setTimeout(resolve, 10));

    // Update the conversation file (add new exchange)
    const updatedMessages = [
      ...messages,
      JSON.stringify({ type: 'user', message: { role: 'user', content: 'New message' }, timestamp: '2024-01-01T00:00:02Z' }),
      JSON.stringify({ type: 'assistant', message: { role: 'assistant', content: 'New response' }, timestamp: '2024-01-01T00:00:03Z' })
    ];
    fs.writeFileSync(conversationPath, updatedMessages.join('\n'));

    // Verify detects outdated
    const issues = await verifyIndex();
    expect(issues.outdated.length).toBe(1);

    // Wait a bit to ensure different timestamp
    await new Promise(resolve => setTimeout(resolve, 10));

    // Run repair
    await repairIndex(issues);

    // Verify it was re-indexed with new timestamp
    const dbAfter = initDatabase();
    const afterRow = dbAfter.prepare(`SELECT MAX(last_indexed) as last_indexed FROM exchanges WHERE archive_path = ?`).get(conversationPath) as any;
    expect(afterRow.last_indexed).toBeGreaterThan(beforeIndexed);

    // Verify no longer outdated
    const verifyAfter = await verifyIndex();
    expect(verifyAfter.outdated.length).toBe(0);

    dbAfter.close();
  });

  it('repair never summarizes a subagent transcript', async () => {
    const subagentDir = path.join(archiveDir, 'test-project', 'a8868824-cd73-4ec9-92e5-a3fb4e827c61', 'subagents');
    fs.mkdirSync(subagentDir, { recursive: true });
    const subagentPath = path.join(subagentDir, 'agent-abc123.jsonl');
    fs.writeFileSync(subagentPath, userAssistantLines('Subagent task', 'Subagent result'));

    const issues: VerificationResult = {
      missing: [],
      orphaned: [],
      outdated: [{ path: subagentPath, fileTime: 1, dbTime: 0 }],
      corrupted: []
    };
    await repairIndex(issues);

    expect(vi.mocked(summarizeConversation)).not.toHaveBeenCalled();
    const db = initDatabase();
    const row = db.prepare(`SELECT COUNT(*) as count FROM exchanges WHERE archive_path = ?`).get(subagentPath) as { count: number };
    db.close();
    expect(row.count).toBeGreaterThan(0);
  });

  it('repair writes an error sentinel for a missing summary that fails, and still indexes (#20)', async () => {
    const projectArchive = path.join(archiveDir, 'test-project');
    fs.mkdirSync(projectArchive, { recursive: true });
    const conversationPath = path.join(projectArchive, 'fails.jsonl');
    const summaryPath = conversationPath.replace('.jsonl', '-summary.txt');
    fs.writeFileSync(conversationPath, userAssistantLines('Will fail', 'Indeed'));
    vi.mocked(summarizeConversation).mockRejectedValueOnce(new Error('boom'));

    await repairIndex({
      missing: [{ path: conversationPath, reason: 'No summary file' }],
      orphaned: [],
      outdated: [],
      corrupted: []
    });

    const content = fs.readFileSync(summaryPath, 'utf-8');
    expect(content.startsWith('__ERRORED__\n')).toBe(true);
    expect(content).toContain('boom');
    const db = initDatabase();
    const row = db.prepare(`SELECT COUNT(*) as count FROM exchanges WHERE archive_path = ?`).get(conversationPath) as { count: number };
    db.close();
    expect(row.count).toBeGreaterThanOrEqual(1);
  });

  it('repair keeps the old summary of an outdated conversation when re-summarizing fails', async () => {
    const projectArchive = path.join(archiveDir, 'test-project');
    fs.mkdirSync(projectArchive, { recursive: true });
    const conversationPath = path.join(projectArchive, 'old.jsonl');
    const summaryPath = conversationPath.replace('.jsonl', '-summary.txt');
    fs.writeFileSync(conversationPath, userAssistantLines('Old question', 'Old answer'));
    fs.writeFileSync(summaryPath, 'Old summary', 'utf-8');
    vi.mocked(summarizeConversation).mockRejectedValueOnce(new Error('boom'));

    await repairIndex({
      missing: [],
      orphaned: [],
      outdated: [{ path: conversationPath, fileTime: 2, dbTime: 1 }],
      corrupted: []
    });

    expect(fs.readFileSync(summaryPath, 'utf-8')).toBe('Old summary');
    // A summary failure must not stop indexing.
    const db = initDatabase();
    const row = db.prepare(`SELECT COUNT(*) as count FROM exchanges WHERE archive_path = ?`).get(conversationPath) as { count: number };
    db.close();
    expect(row.count).toBeGreaterThanOrEqual(1);
  });

  it('repair reports failed summaries instead of an unqualified success line (#20)', async () => {
    const projectArchive = path.join(archiveDir, 'test-project');
    fs.mkdirSync(projectArchive, { recursive: true });
    const failedMissing = path.join(projectArchive, 'failed-missing.jsonl');
    const failedOutdated = path.join(projectArchive, 'failed-outdated.jsonl');
    fs.writeFileSync(failedMissing, userAssistantLines('Q1', 'A1'));
    fs.writeFileSync(failedOutdated, userAssistantLines('Q2', 'A2'));
    fs.writeFileSync(failedOutdated.replace('.jsonl', '-summary.txt'), 'Old summary', 'utf-8');
    vi.mocked(summarizeConversation).mockRejectedValueOnce(new Error('boom1'));
    vi.mocked(summarizeConversation).mockRejectedValueOnce(new Error('boom2'));

    const logSpy = vi.spyOn(console, 'log');
    try {
      await repairIndex({
        missing: [{ path: failedMissing, reason: 'No summary file' }],
        orphaned: [],
        outdated: [{ path: failedOutdated, fileTime: 2, dbTime: 1 }],
        corrupted: []
      });
      const lines = logSpy.mock.calls.map(c => String(c[0]));
      expect(lines).toContain(
        "⚠️  2 summaries failed: 1 will be retried by the next --repair, or by sync after an hour; 1 kept the previous summary, which isn't retried once the conversation is indexed."
      );
      expect(lines).not.toContain('✅ Repair complete.');
    } finally {
      logSpy.mockRestore();
    }
  });

  it('repair prints the success line when no summary failed', async () => {
    const projectArchive = path.join(archiveDir, 'test-project');
    fs.mkdirSync(projectArchive, { recursive: true });
    const conversationPath = path.join(projectArchive, 'fine.jsonl');
    fs.writeFileSync(conversationPath, userAssistantLines());

    const logSpy = vi.spyOn(console, 'log');
    try {
      await repairIndex({
        missing: [{ path: conversationPath, reason: 'No summary file' }],
        orphaned: [],
        outdated: [],
        corrupted: []
      });
      const lines = logSpy.mock.calls.map(c => String(c[0]));
      expect(lines).toContain('✅ Repair complete.');
      expect(lines.some(l => l.includes('failed'))).toBe(false);
    } finally {
      logSpy.mockRestore();
    }
  });

  it.each([
    ['an empty sentinel', () => ''],
    ['a stale __ERRORED__ file', () => formatErrorSentinel(new Error('old failure'))]
  ])('repair overwrites %s with a fresh error sentinel when an outdated re-summarize fails', async (_label, makeContent) => {
    const projectArchive = path.join(archiveDir, 'test-project');
    fs.mkdirSync(projectArchive, { recursive: true });
    const conversationPath = path.join(projectArchive, 'sentinel.jsonl');
    const summaryPath = conversationPath.replace('.jsonl', '-summary.txt');
    fs.writeFileSync(conversationPath, userAssistantLines());
    fs.writeFileSync(summaryPath, makeContent(), 'utf-8');
    vi.mocked(summarizeConversation).mockRejectedValueOnce(new Error('boom'));

    await repairIndex({
      missing: [],
      orphaned: [],
      outdated: [{ path: conversationPath, fileTime: 2, dbTime: 1 }],
      corrupted: []
    });

    const content = fs.readFileSync(summaryPath, 'utf-8');
    expect(content.startsWith('__ERRORED__\n')).toBe(true);
    expect(content).toContain('boom');
    expect(content).not.toContain('old failure');
  });

  it('repair summarizes a main transcript even when the archive root is under a "subagents" directory', async () => {
    const rootedArchive = path.join(testDir, 'subagents', 'archive');
    fs.mkdirSync(path.join(rootedArchive, 'test-project'), { recursive: true });
    process.env.TEST_ARCHIVE_DIR = rootedArchive;
    const conversationPath = path.join(rootedArchive, 'test-project', 'main-convo.jsonl');
    fs.writeFileSync(conversationPath, userAssistantLines());

    await repairIndex({
      missing: [{ path: conversationPath, reason: 'No summary file' }],
      orphaned: [],
      outdated: [],
      corrupted: []
    });

    expect(vi.mocked(summarizeConversation)).toHaveBeenCalledTimes(1);
  });
});

describe('transcripts out of step with the index', () => {
  const MARKER = '<INSTRUCTIONS-TO-EPISODIC-MEMORY>DO NOT INDEX THIS CHAT</INSTRUCTIONS-TO-EPISODIC-MEMORY>';
  const LONG_AGO = new Date('2024-01-01T00:00:00Z');

  let testDir: string;
  let archiveDir: string;

  beforeEach(() => {
    testDir = fs.mkdtempSync(path.join(os.tmpdir(), 'em-verify-reconcile-test-'));
    archiveDir = path.join(testDir, 'archive');
    fs.mkdirSync(path.join(testDir, 'projects'), { recursive: true });
    fs.mkdirSync(archiveDir, { recursive: true });
    process.env.TEST_PROJECTS_DIR = path.join(testDir, 'projects');
    process.env.TEST_ARCHIVE_DIR = archiveDir;
    process.env.TEST_DB_PATH = path.join(testDir, 'db.sqlite');
    vi.mocked(summarizeConversation).mockReset().mockResolvedValue('Mock summary');
    vi.mocked(generateExchangeEmbedding).mockReset().mockResolvedValue(new Array(1024).fill(0.1));
    vi.mocked(shouldSkipConversation).mockClear();
  });

  afterEach(() => {
    fs.rmSync(testDir, { recursive: true, force: true });
    delete process.env.TEST_PROJECTS_DIR;
    delete process.env.TEST_ARCHIVE_DIR;
    delete process.env.TEST_DB_PATH;
  });

  const user = (content: string, extra: object = {}) =>
    JSON.stringify({ type: 'user', message: { role: 'user', content }, timestamp: '2024-01-01T00:00:00Z', ...extra });
  const assistant = (text: string, ...blocks: object[]) =>
    JSON.stringify({
      type: 'assistant',
      message: { role: 'assistant', content: [{ type: 'text', text }, ...blocks] },
      timestamp: '2024-01-01T00:00:01Z'
    });

  const summaryPathOf = (conversationPath: string) => conversationPath.replace('.jsonl', '-summary.txt');

  /** Write an archived transcript, older than any row seeded for it so that it isn't outdated. */
  function archive(relativePath: string, content: string, summary?: string): string {
    const conversationPath = path.join(archiveDir, relativePath);
    fs.mkdirSync(path.dirname(conversationPath), { recursive: true });
    fs.writeFileSync(conversationPath, content);
    fs.utimesSync(conversationPath, LONG_AGO, LONG_AGO);
    if (summary !== undefined) fs.writeFileSync(summaryPathOf(conversationPath), summary);
    return conversationPath;
  }

  /** Seed rows for the given line ranges, with the ids the parser derives for them. */
  function seedRows(archivePath: string, ...ranges: Array<[number, number]>): void {
    const db = initDatabase();
    for (const [lineStart, lineEnd] of ranges) {
      insertExchange(db, {
        id: createHash('md5').update(`${archivePath}:${lineStart}-${lineEnd}`).digest('hex'),
        project: 'project',
        timestamp: '2024-01-01T00:00:00Z',
        userMessage: `old prompt at ${lineStart}`,
        assistantMessage: `old answer to ${lineEnd}`,
        archivePath,
        lineStart,
        lineEnd
      }, new Array(1024).fill(0.1));
    }
    db.close();
  }

  /** Read without initDatabase(), which would correct a wrong project before the assertion sees it. */
  function rowsOf(archivePath: string): Array<{ project: string; user_message: string; line_start: number; line_end: number }> {
    const db = new Database(process.env.TEST_DB_PATH!, { readonly: true });
    const rows = db
      .prepare('SELECT project, user_message, line_start, line_end FROM exchanges WHERE archive_path = ? ORDER BY line_start')
      .all(archivePath) as ReturnType<typeof rowsOf>;
    db.close();
    return rows;
  }

  const rangesOf = (archivePath: string) => rowsOf(archivePath).map(r => [r.line_start, r.line_end]);

  async function captureLog(run: () => Promise<unknown>): Promise<string[]> {
    const spy = vi.spyOn(console, 'log');
    try {
      await run();
      return spy.mock.calls.map(c => String(c[0]));
    } finally {
      spy.mockRestore();
    }
  }

  const NO_ISSUES: VerificationResult = {
    missing: [], orphaned: [], outdated: [], corrupted: [], unindexed: [], stale: [], archiveBehind: []
  };

  /** One question answered through a skill; the old parser split it at the injected skill body. */
  function skillTranscript(question = 'Review my branch'): string {
    return [
      user(question),
      assistant('Loading the skill.', { type: 'tool_use', id: 'toolu_1', name: 'Skill', input: { skill: 'review' } }),
      user('Base directory for this skill: /skills/review', { isMeta: true }),
      assistant('The branch looks good.')
    ].join('\n') + '\n';
  }

  function staleTranscript(name = 'stale.jsonl', question?: string): string {
    const conversationPath = archive(`project/${name}`, skillTranscript(question), 'A real summary');
    seedRows(conversationPath, [1, 2], [3, 4]);
    return conversationPath;
  }

  it('reports a transcript whose rows differ from a fresh parse as stale', async () => {
    const conversationPath = staleTranscript();

    expect(await verifyIndex()).toEqual({
      ...NO_ISSUES,
      stale: [{ path: conversationPath, rowsToRemove: 2, rowsToIndex: 1 }]
    });
  });

  it('repairs a stale transcript without summarizing', async () => {
    const conversationPath = staleTranscript();

    await repairIndex(await verifyIndex());

    expect(rowsOf(conversationPath)).toEqual([
      { project: 'project', user_message: 'Review my branch', line_start: 1, line_end: 4 }
    ]);
    expect(summarizeConversation).not.toHaveBeenCalled();
    expect(fs.readFileSync(summaryPathOf(conversationPath), 'utf-8')).toBe('A real summary');
    expect(await verifyIndex()).toEqual(NO_ISSUES);
  });

  it.each([
    ['subagent', 'subagents/agent-abc123.jsonl'],
    ['workflow', 'subagents/workflows/wf_12ab-34c/agent-def456.jsonl']
  ])('reports and indexes a %s transcript with no rows, without summarizing (#34)', async (_kind, sessionFile) => {
    const conversationPath = archive(
      `project/a8868824-cd73-4ec9-92e5-a3fb4e827c61/${sessionFile}`,
      userAssistantLines('Subagent task', 'Subagent result')
    );

    const issues = await verifyIndex();
    expect(issues).toEqual({ ...NO_ISSUES, unindexed: [{ path: conversationPath }] });

    await repairIndex(issues);

    // The project is the first folder under the archive, as sync stores it.
    expect(rowsOf(conversationPath)).toEqual([
      { project: 'project', user_message: 'Subagent task', line_start: 1, line_end: 2 }
    ]);
    expect(summarizeConversation).not.toHaveBeenCalled();
    expect(fs.existsSync(summaryPathOf(conversationPath))).toBe(false);
    expect(await verifyIndex()).toEqual(NO_ISSUES);
  });

  it('reports a transcript with an empty summary file and real exchanges as unindexed', async () => {
    const conversationPath = archive('project/empty-summary.jsonl', userAssistantLines(), '');

    expect(await verifyIndex()).toEqual({ ...NO_ISSUES, unindexed: [{ path: conversationPath }] });
  });

  it('never reports or repairs a marked transcript', async () => {
    const neverIndexed = archive('project/marked-new.jsonl', userAssistantLines(MARKER, 'Understood'));
    const indexedBefore = archive('project/marked-old.jsonl', userAssistantLines(MARKER, 'Understood'), 'A real summary');
    seedRows(indexedBefore, [1, 1]);

    let issues = NO_ISSUES;
    const lines = await captureLog(async () => { issues = await verifyIndex(); });
    expect(issues).toEqual(NO_ISSUES);
    expect(lines).toContain('Marked DO NOT INDEX, so not reported: 2');

    await repairIndex(issues);

    expect(summarizeConversation).not.toHaveBeenCalled();
    expect(fs.existsSync(summaryPathOf(neverIndexed))).toBe(false);
    expect(rowsOf(neverIndexed)).toEqual([]);
    expect(rangesOf(indexedBefore)).toEqual([[1, 1]]);
  });

  it('checks the marker once per transcript, and only when it is about to be reported', async () => {
    const healthy = archive('project/healthy.jsonl', userAssistantLines(), 'A real summary');
    seedRows(healthy, [1, 2]);
    const missingAndUnindexed = archive('project/new.jsonl', userAssistantLines());

    const issues = await verifyIndex();

    expect(issues).toEqual({
      ...NO_ISSUES,
      missing: [{ path: missingAndUnindexed, reason: 'No summary file' }],
      unindexed: [{ path: missingAndUnindexed }]
    });
    expect(vi.mocked(shouldSkipConversation).mock.calls).toEqual([[missingAndUnindexed]]);
  });

  it('processes a transcript that is both missing and unindexed once', async () => {
    const conversationPath = archive('project/new.jsonl', userAssistantLines());

    await repairIndex(await verifyIndex());

    expect(summarizeConversation).toHaveBeenCalledTimes(1);
    expect(generateExchangeEmbedding).toHaveBeenCalledTimes(1);
    expect(rangesOf(conversationPath)).toEqual([[1, 2]]);
    expect(await verifyIndex()).toEqual(NO_ISSUES);
  });

  it('--no-summaries hides missing and writes no summary or sentinel', async () => {
    const conversationPath = archive('project/new.jsonl', userAssistantLines());

    const issues = await verifyIndex({ noSummaries: true });
    expect(issues).toEqual({ ...NO_ISSUES, unindexed: [{ path: conversationPath }] });

    await repairIndex(issues, { noSummaries: true });

    expect(rangesOf(conversationPath)).toEqual([[1, 2]]);
    expect(summarizeConversation).not.toHaveBeenCalled();
    expect(fs.existsSync(summaryPathOf(conversationPath))).toBe(false);
    expect(await verifyIndex({ noSummaries: true })).toEqual(NO_ISSUES);
  });

  it('--no-summaries re-indexes an outdated transcript without refreshing its summary', async () => {
    const conversationPath = archive('project/outdated.jsonl', userAssistantLines(), 'A real summary');
    seedRows(conversationPath, [1, 2]);
    // The file keeps its old mtime, so only a new last_indexed makes the row current again.
    const db = initDatabase();
    db.prepare('UPDATE exchanges SET last_indexed = ?').run(LONG_AGO.getTime() - 1000);
    db.close();

    const issues = await verifyIndex({ noSummaries: true });
    expect(issues.outdated.map(o => o.path)).toEqual([conversationPath]);
    await repairIndex(issues, { noSummaries: true });

    expect(summarizeConversation).not.toHaveBeenCalled();
    expect(fs.readFileSync(summaryPathOf(conversationPath), 'utf-8')).toBe('A real summary');
    expect(await verifyIndex({ noSummaries: true })).toEqual(NO_ISSUES);
  });

  it('keeps rows past the end of the archive file', async () => {
    const conversationPath = archive('project/behind.jsonl', userAssistantLines(), 'A real summary');
    // The row past the end comes second, so every row has to be looked at.
    seedRows(conversationPath, [1, 2], [3, 9]);

    const issues = await verifyIndex();
    expect(issues).toEqual({ ...NO_ISSUES, archiveBehind: [{ path: conversationPath }] });

    await repairIndex(issues);

    expect(rangesOf(conversationPath)).toEqual([[1, 2], [3, 9]]);
  });

  it('summarizes a missing transcript whose archive is behind, but keeps its rows', async () => {
    const conversationPath = archive('project/behind.jsonl', userAssistantLines());
    seedRows(conversationPath, [1, 2], [3, 9]);

    const issues = await verifyIndex();
    expect(issues).toEqual({
      ...NO_ISSUES,
      missing: [{ path: conversationPath, reason: 'No summary file' }],
      archiveBehind: [{ path: conversationPath }]
    });

    await repairIndex(issues);

    expect(fs.readFileSync(summaryPathOf(conversationPath), 'utf-8')).toBe('Mock summary');
    expect(generateExchangeEmbedding).not.toHaveBeenCalled();
    expect(rangesOf(conversationPath)).toEqual([[1, 2], [3, 9]]);
  });

  it('does not treat the last row of a file without a trailing newline as past the end', async () => {
    const conversationPath = archive('project/no-newline.jsonl', userAssistantLines(), 'A real summary');
    seedRows(conversationPath, [1, 2]);

    expect(await verifyIndex()).toEqual(NO_ISSUES);
  });

  // The row ends on a line the parse ignores, so the file's lines do get counted.
  it('counts a last line without a trailing newline when looking for rows past the end', async () => {
    const extra = JSON.stringify({ type: 'summary', summary: 'x' });
    const conversationPath = archive('project/extra.jsonl', userAssistantLines() + '\n' + extra, 'A real summary');
    seedRows(conversationPath, [1, 3]);

    expect(await verifyIndex()).toEqual({
      ...NO_ISSUES,
      stale: [{ path: conversationPath, rowsToRemove: 1, rowsToIndex: 1 }]
    });
  });

  /** Three exchanges on lines 1-6; the second answer holds the given separator, which JSON leaves raw. */
  function transcriptWith(separator: string): string {
    return [
      user('First'), assistant('One'),
      user('Second'), assistant(`Two${separator}and a half`),
      user('Third'), assistant('Three')
    ].join('\n') + '\n';
  }

  it.each([['U+2028', '\u2028'], ['U+2029', '\u2029']])('keeps the rows of a transcript with %s in a message', async (_name, separator) => {
    const conversationPath = archive('project/separator.jsonl', transcriptWith(separator), 'A real summary');
    seedRows(conversationPath, [1, 2], [3, 4], [5, 6]);

    expect(await verifyIndex()).toEqual(NO_ISSUES);
  });

  it('repairs rows numbered by a reader that broke lines on U+2028, instead of calling the archive behind', async () => {
    const conversationPath = archive('project/separator.jsonl', transcriptWith('\u2028'), 'A real summary');
    // On Node 24 and later the second exchange was dropped and the third moved a line down.
    seedRows(conversationPath, [1, 2], [6, 7]);

    const issues = await verifyIndex();
    expect(issues).toEqual({
      ...NO_ISSUES,
      stale: [{ path: conversationPath, rowsToRemove: 1, rowsToIndex: 2 }]
    });

    await repairIndex(issues);

    expect(rangesOf(conversationPath)).toEqual([[1, 2], [3, 4], [5, 6]]);
    expect(rowsOf(conversationPath)[1].user_message).toBe('Second');
    expect(await verifyIndex()).toEqual(NO_ISSUES);
  });

  it('keeps finished repairs when one transcript fails, and a second run completes', async () => {
    const repaired = staleTranscript('one.jsonl', 'First question');
    const failing = staleTranscript('two.jsonl', 'Second question');
    // Transcripts are repaired in name order, so this one comes after the failure.
    const afterFailure = staleTranscript('z-three.jsonl', 'Third question');
    vi.mocked(generateExchangeEmbedding).mockImplementation(async userMessage => {
      if (userMessage === 'Second question') throw new Error('embedder down');
      return new Array(1024).fill(0.1);
    });

    const issues = await verifyIndex();
    const lines = await captureLog(() => repairIndex(issues));

    expect(rangesOf(repaired)).toEqual([[1, 4]]);
    expect(rangesOf(failing)).toEqual([[1, 2], [3, 4]]);
    expect(rangesOf(afterFailure)).toEqual([[1, 4]]);
    expect(lines.at(-1)).toBe('⚠️  1 conversation failed to index and keeps the rows it had. Run --repair again to retry.');
    expect(lines).not.toContain('✅ Repair complete.');

    vi.mocked(generateExchangeEmbedding).mockResolvedValue(new Array(1024).fill(0.1));
    const second = await verifyIndex();
    expect(second.stale.map(s => s.path)).toEqual([failing]);
    const secondLines = await captureLog(() => repairIndex(second));

    expect(secondLines.at(-1)).toBe('✅ Repair complete.');
    expect(await verifyIndex()).toEqual(NO_ISSUES);
  });

  it('reports an unreadable transcript as corrupted, not as marked', async () => {
    const conversationPath = archive('project/unreadable.jsonl', userAssistantLines());
    const denied = (real: (...args: any[]) => any) => (...args: any[]) => {
      if (args[0] === conversationPath) throw new Error('EACCES: permission denied');
      return real(...args);
    };
    const spies = [
      vi.spyOn(fs, 'createReadStream').mockImplementation(denied(fs.createReadStream) as any),
      vi.spyOn(fs, 'openSync').mockImplementation(denied(fs.openSync) as any)
    ];
    try {
      let issues = NO_ISSUES;
      const lines = await captureLog(async () => { issues = await verifyIndex(); });
      expect(issues).toEqual({
        ...NO_ISSUES,
        corrupted: [{ path: conversationPath, error: 'EACCES: permission denied' }]
      });
      expect(lines).toContain('Marked DO NOT INDEX, so not reported: 0');
    } finally {
      spies.forEach(spy => spy.mockRestore());
    }
  });

  it('does not report a transcript without exchanges as missing a summary', async () => {
    archive('project/no-exchanges.jsonl', user('A question nobody answered') + '\n');

    expect(await verifyIndex()).toEqual(NO_ISSUES);
  });

  // Root can read everything, so there the folder isn't unreadable.
  it.skipIf(process.platform === 'win32' || process.getuid?.() === 0)(
    'fails instead of calling the rows of an unreadable project folder orphaned',
    async () => {
      const conversationPath = archive('project/locked.jsonl', userAssistantLines(), 'A real summary');
      seedRows(conversationPath, [1, 2]);
      const project = path.dirname(conversationPath);
      fs.chmodSync(project, 0o000);
      try {
        await expect(verifyIndex()).rejects.toThrow(/EACCES/);
      } finally {
        fs.chmodSync(project, 0o755);
      }
      expect(await verifyIndex()).toEqual(NO_ISSUES);
    }
  );

  it('reports the rows of an excluded project as orphaned, although its files exist', async () => {
    const main = archive('excluded/main.jsonl', userAssistantLines(), 'A real summary');
    seedRows(main, [1, 2]);

    process.env.CONVERSATION_SEARCH_EXCLUDE_PROJECTS = 'excluded';
    try {
      const issues = await verifyIndex();
      expect(issues.orphaned.map(o => o.path)).toEqual([main]);
    } finally {
      delete process.env.CONVERSATION_SEARCH_EXCLUDE_PROJECTS;
    }
  });

  it('reports one orphaned entry per row', async () => {
    const gone = path.join(archiveDir, 'project', 'gone.jsonl');
    seedRows(gone, [1, 2], [3, 4]);

    const issues = await verifyIndex();
    expect(issues.orphaned.map(o => o.path)).toEqual([gone, gone]);
    expect(new Set(issues.orphaned.map(o => o.uuid)).size).toBe(2);

    await repairIndex(issues);
    expect(rowsOf(gone)).toEqual([]);
  });
});
