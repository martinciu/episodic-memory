import { ConversationExchange } from './types.js';
/**
 * Every exchange of a transcript, except those whose user message starts with a
 * prompt saved in exclude-prompts.txt. Indexing, sync, verify and repair all parse
 * through here, so none of them can bring an excluded prompt back. When every exchange
 * is left out, the empty result makes reconcile and verify leave existing rows alone:
 * a rule keeps prompts out, but only `index prune --match` reliably removes them.
 *
 * Pass the first folder under the archive (projectFromArchivePath()) as `projectName`, not the
 * transcript's own folder: that is `subagents` or `wf_…` for a subagent (#39). Claude Code
 * exchanges get it as their project. For Codex, Cursor, opencode and Oh My Pi it is only
 * the fallback for a session whose working directory isn't known.
 */
export declare function parseConversation(filePath: string, projectName: string, archivePath: string): Promise<ConversationExchange[]>;
/**
 * Cursor transcripts carry no workspace field; recover the working directory
 * from tool-call inputs: explicit cwd/working_directory values when present,
 * otherwise (with `useFilePathFallback`) the longest common directory prefix
 * of absolute paths the tools touched. The fallback is for the legacy vscdb
 * importer, which has no other signal; live transcripts have the project slug
 * in their path, which beats prefix guessing when no explicit cwd exists.
 */
export declare function detectCursorCwd(toolInputs: unknown[], useFilePathFallback?: boolean): string | undefined;
/**
 * Convenience function to parse a conversation file
 * Extracts project name from the file path and returns exchanges with metadata
 */
export declare function parseConversationFile(filePath: string): Promise<{
    project: string;
    exchanges: ConversationExchange[];
}>;
