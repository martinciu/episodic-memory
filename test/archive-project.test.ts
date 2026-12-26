import { describe, it, expect } from 'vitest';
import { join } from 'path';
import { archiveFolders, isInExcludedFolder, projectFromArchivePath } from '../src/paths.js';

const A = join('/', 'archive');

describe('projectFromArchivePath', () => {
  it('is the first folder under the archive, at any depth', () => {
    expect(projectFromArchivePath(A, join(A, 'proj', 's.jsonl'))).toBe('proj');
    expect(projectFromArchivePath(A, join(A, 'proj', 'sid', 'subagents', 'agent-1.jsonl'))).toBe('proj');
    expect(projectFromArchivePath(A, join(A, 'proj', 'sid', 'subagents', 'workflows', 'wf_1', 'agent-1.jsonl'))).toBe('proj');
  });

  it('throws for a file that is in no folder of the archive', () => {
    expect(() => projectFromArchivePath(A, join(A, 's.jsonl'))).toThrow(/Not in a project folder/);
    expect(() => projectFromArchivePath(A, join('/', 'elsewhere', 'proj', 's.jsonl'))).toThrow(/Not in a project folder/);
  });
});

describe('archiveFolders', () => {
  it('keeps a folder whose name only starts with two dots', () => {
    expect(archiveFolders(A, join(A, '..proj', 'sid', 's.jsonl'))).toEqual(['..proj', 'sid']);
  });
});

describe('isInExcludedFolder', () => {
  it('matches a folder at any depth, but not the file name', () => {
    expect(isInExcludedFolder(A, join(A, 'proj', 'sid', 'subagents', 'agent-1.jsonl'), new Set(['subagents']))).toBe(true);
    expect(isInExcludedFolder(A, join(A, 'proj', 'subagents.jsonl'), new Set(['subagents.jsonl']))).toBe(false);
  });

  it('matches nothing outside the archive, or with an empty excluded name', () => {
    expect(isInExcludedFolder(A, join('/', 'elsewhere', 'proj', 's.jsonl'), new Set(['proj']))).toBe(false);
    expect(isInExcludedFolder(A, join(A, 'proj', 's.jsonl'), new Set(['']))).toBe(false);
  });
});
