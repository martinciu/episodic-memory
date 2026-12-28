// The full input of every tool call (whole written files, long commands,
// subagent prompts) took 28% of a real index, and nothing reads it back: `show`
// and `read` take inputs from the archived transcript, and embeddings use only
// the tool name. The start of each text is kept for queries over the database.

/** Most characters (UTF-16 units) that a text inside a stored tool input may have. */
export const MAX_TOOL_TEXT_LENGTH = 300;

const ELLIPSIS = '…';

function shortenText(text: string): string {
  if (text.length <= MAX_TOOL_TEXT_LENGTH) return text;
  let end = MAX_TOOL_TEXT_LENGTH - ELLIPSIS.length;
  // Don't keep the first half of a surrogate pair.
  if (/[\uD800-\uDBFF]/.test(text[end - 1])) end--;
  return text.slice(0, end) + ELLIPSIS;
}

/** The JSON to store for a tool input: the same value, with every long text in it shortened. */
export function serializeToolInput(input: unknown): string {
  return JSON.stringify(input, (_key, value) => (typeof value === 'string' ? shortenText(value) : value));
}
