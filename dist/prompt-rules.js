/**
 * Prompts kept out of the index by how they begin.
 *
 * `index prune --match` deletes rows, but the transcripts stay, so a later `index`,
 * `--cleanup` or `--rebuild` (from the originals), `--repair` (from the archive) or a
 * sync of a conversation that grew would index them again. So it also saves the
 * prefix here, and parseConversation() leaves out every exchange whose user message
 * starts with a saved one. This is a file and not a table because `--rebuild` deletes
 * the database.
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
        // Going on without the rules would index what the user removed, so only a file that
        // was never made counts as "no rules"; a symlink to an unmounted disk doesn't.
        const missing = error.code === 'ENOENT';
        if (missing && !fs.lstatSync(file, { throwIfNoEntry: false }))
            return '';
        throw new Error(`Can't read the excluded prompts in ${file} (${error instanceof Error ? error.message : String(error)}). ` +
            'Make the file readable, or remove it to drop all its rules.');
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
    // Temp file and rename, not an append: on a full disk an append can leave the start of
    // the line behind, which is a rule that matches more than the user asked for.
    const file = getExcludedPromptsPath();
    const target = fs.existsSync(file) ? fs.realpathSync(file) : file;
    const temp = `${target}.tmp.${process.pid}`;
    fs.mkdirSync(path.dirname(target), { recursive: true });
    try {
        fs.writeFileSync(temp, `${content}${separator}${prefix}\n`, 'utf-8');
        fs.renameSync(temp, target);
    }
    finally {
        fs.rmSync(temp, { force: true });
    }
    return true;
}
