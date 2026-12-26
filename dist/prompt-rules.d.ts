/** Shorter prefixes match too much to be a rule. */
export declare const MIN_PROMPT_PREFIX_LENGTH = 10;
/** Why `prefix` can't be a rule, or null when it can. */
export declare function promptPrefixError(prefix: string): string | null;
/** The saved prefixes. Lines that can't be a rule are ignored. */
export declare function loadExcludedPrompts(): string[];
/** Save a prefix. Returns false when it was already there. */
export declare function addExcludedPrompt(prefix: string): boolean;
