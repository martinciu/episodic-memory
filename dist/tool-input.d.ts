/** Most characters (UTF-16 units) that a text inside a stored tool input may have. */
export declare const MAX_TOOL_TEXT_LENGTH = 300;
/** The JSON to store for a tool input: the same value, with every long text in it shortened. */
export declare function serializeToolInput(input: unknown): string;
