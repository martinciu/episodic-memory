/**
 * Prompts kept out of the index by how they begin.
 *
 * `index prune --match` deletes rows, but their archived transcripts stay, and any
 * later `index`, `--cleanup`, `--rebuild` or `--repair` would index them again. So it
 * also saves the prefix here, and parseConversation() leaves out every exchange
 * whose user message starts with a saved one. The file sits next to the database
 * rather than in it, because `--rebuild` deletes the database.
 *
 * One prefix per line, taken literally: there is no comment syntax, since a prompt
 * can itself start with `#`.
 */
import fs from 'fs';
import path from 'path';
import { getExcludedPromptsPath } from './paths.js';
/** Shorter prefixes match too much to be a rule. */
export const MIN_PROMPT_PREFIX_LENGTH = 10;
/** Why `prefix` can't be a rule, or null when it can. */
export function promptPrefixError(prefix) {
    if (/[\r\n]/.test(prefix))
        return 'the prompt beginning must fit on one line';
    if (prefix.trim().length < MIN_PROMPT_PREFIX_LENGTH) {
        return `the prompt beginning must have at least ${MIN_PROMPT_PREFIX_LENGTH} characters`;
    }
    return null;
}
function readRuleFile() {
    const file = getExcludedPromptsPath();
    try {
        return fs.readFileSync(file, 'utf-8');
    }
    catch (error) {
        if (error.code === 'ENOENT')
            return '';
        // Going on without the rules would index what the user removed.
        throw new Error(`Can't read ${file}: ${error instanceof Error ? error.message : String(error)}`);
    }
}
/** The saved prefixes. Lines that can't be a rule are ignored. */
export function loadExcludedPrompts() {
    return readRuleFile()
        .split(/\r?\n/)
        .filter(line => promptPrefixError(line) === null);
}
/** Save a prefix. Returns false when it was already there. */
export function addExcludedPrompt(prefix) {
    const problem = promptPrefixError(prefix);
    if (problem)
        throw new Error(problem);
    if (loadExcludedPrompts().includes(prefix))
        return false;
    const content = readRuleFile();
    const separator = content === '' || content.endsWith('\n') ? '' : '\n';
    const file = getExcludedPromptsPath();
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.appendFileSync(file, `${separator}${prefix}\n`, 'utf-8');
    return true;
}
