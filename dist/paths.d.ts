import fs from 'fs';
/**
 * Get the Claude Code configuration directory.
 * Supports CLAUDE_CONFIG_DIR for multiple profiles.
 * Falls back to ~/.claude when not set.
 */
export declare function getClaudeDir(): string;
/**
 * Get the Codex configuration directory.
 * Supports CODEX_HOME for alternate profiles.
 * Falls back to ~/.codex when not set.
 */
export declare function getCodexDir(): string;
/**
 * Get the Cursor configuration directory.
 * Supports CURSOR_HOME for alternate profiles.
 * Falls back to ~/.cursor when not set.
 */
export declare function getCursorDir(): string;
/**
 * Get the staging directory where `import-cursor-history` exports legacy
 * Cursor conversations (extracted from state.vscdb) as JSONL. Scanned as a
 * conversation source so sync picks the exports up like any other harness.
 */
export declare function getCursorLegacyExportDir(): string;
/**
 * Get the Oh My Pi (OMP) configuration directory.
 * Supports OMP_HOME for alternate profiles.
 * Falls back to ~/.omp when not set.
 */
export declare function getOmpDir(): string;
/**
 * Get the opencode data directory.
 * opencode stores its SQLite database under XDG data by default.
 */
export declare function getOpencodeDataDir(): string;
/**
 * Get the opencode SQLite database path.
 */
export declare function getOpencodeDbPath(): string;
/**
 * Get the generated opencode transcript directory used as a sync source.
 */
export declare function getOpencodeTranscriptDir(): string;
export type ConversationSourceHarness = 'claude' | 'codex' | 'cursor' | 'opencode' | 'omp';
/**
 * Get all directories where supported harnesses store conversation files.
 * Checks Claude Code legacy (projects/) and current (transcripts/) locations,
 * Codex sessions, Cursor agent transcripts (live and legacy exports), and
 * generated opencode transcripts.
 * Returns only directories that exist.
 */
export declare function getConversationSourceDirs(only?: ConversationSourceHarness[]): string[];
/**
 * Recursively find all .jsonl files under a directory.
 * Returns paths relative to the given directory.
 *
 * `excludedDirNames` skips any subdirectory whose name matches an entry in
 * the set, at any depth. Top-level project skipping at the caller is the
 * usual case; this parameter handles nested directories like `subagents/`
 * inside session UUIDs (#80).
 */
export declare function findJsonlFiles(dir: string, excludedDirNames?: ReadonlySet<string>): string[];
/**
 * statSync that follows symlinks but returns null instead of throwing when
 * the entry is gone (ENOENT/ENOTDIR — a dangling symlink left behind by a
 * storage migration, or an entry deleted between readdir and stat). Any
 * other stat failure (e.g. EACCES, ELOOP, EIO) is rethrown so callers fail
 * loudly instead of silently dropping existing data.
 * Callers treat null as "skip this entry".
 */
export declare function statIfExists(target: string): fs.Stats | null;
/**
 * Get the personal superpowers directory
 *
 * Precedence:
 * 1. EPISODIC_MEMORY_CONFIG_DIR env var (if set, for testing)
 * 2. PERSONAL_SUPERPOWERS_DIR env var (if set)
 * 3. XDG_CONFIG_HOME/superpowers (if XDG_CONFIG_HOME is set)
 * 4. ~/.config/superpowers (default)
 */
export declare function getSuperpowersDir(): string;
/**
 * Get conversation archive directory
 */
export declare function getArchiveDir(): string;
/**
 * The folders between the archive root and a file under it, outermost first, without the
 * file name. Null when the path isn't under the archive.
 */
export declare function archiveFolders(archiveDir: string, archivePath: string): string[] | null;
/**
 * The project name an archived transcript's path gives: the first folder under the archive.
 * A subagent transcript lies deeper, in folders that belong to its session (#39).
 *
 * That is the project of a Claude Code transcript. Codex, Cursor, opencode and Oh My Pi
 * sessions are named after their working directory, and the parser falls back to this name
 * when it finds none.
 *
 * Throws when the path is in no folder of the archive: any other folder's name would be a
 * wrong project, stored without a trace.
 */
export declare function projectFromArchivePath(archiveDir: string, archivePath: string): string;
/** Whether any folder of an archived transcript's path is excluded. False outside the archive. */
export declare function isInExcludedFolder(archiveDir: string, archivePath: string, excluded: ReadonlySet<string>): boolean;
/**
 * Get conversation index directory
 */
export declare function getIndexDir(): string;
/**
 * Get database path
 */
export declare function getDbPath(): string;
/**
 * Get exclude config path
 */
export declare function getExcludeConfigPath(): string;
/**
 * Get the path of the file with excluded prompt beginnings (see prompt-rules.ts)
 */
export declare function getExcludedPromptsPath(): string;
/**
 * Get the names on the exclude list, from the env var or else the config file.
 * Indexing skips the folders with these names, at any depth; `prune --excluded` also
 * matches them against project names.
 */
export declare function getExcludedProjects(): string[];
