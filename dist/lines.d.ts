/**
 * Yield the lines of a JSONL file, split on \n only, with a trailing \r removed.
 *
 * Not readline: on Node 24 and 26 (but not 22) it also breaks lines on U+2028 and
 * U+2029, which JSON leaves raw inside strings. One record then becomes two invalid
 * halves, its message is lost, and every later line number moves. Row ids are derived
 * from line numbers, so they have to come out the same on every Node version.
 */
export declare function readLines(filePath: string): AsyncGenerator<string>;
