import type Database from 'better-sqlite3';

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

function hasLongText(value: unknown): boolean {
  if (typeof value === 'string') return value.length > MAX_TOOL_TEXT_LENGTH;
  return typeof value === 'object' && value !== null && Object.values(value).some(hasLongText);
}

/** The shortened JSON for a stored tool input, or null if the row should stay as it is. */
function shortenStored(json: string): string | null {
  let input: unknown;
  try {
    input = JSON.parse(json);
  } catch {
    return null;
  }
  return hasLongText(input) ? serializeToolInput(input) : null;
}

/** Shorten the long texts in the tool inputs already stored. Returns the number of rows changed. */
export function shortenStoredToolInputs(db: Database.Database, batchSize = 1000): number {
  // Bytes, not length(): that counts an emoji as one character, JavaScript as two.
  const select = db.prepare(`
    SELECT rowid, tool_input AS toolInput FROM tool_calls
    WHERE rowid > ? AND octet_length(tool_input) > ${MAX_TOOL_TEXT_LENGTH}
    ORDER BY rowid LIMIT ?
  `);
  const update = db.prepare('UPDATE tool_calls SET tool_input = ? WHERE rowid = ?');

  let lastRowid = 0;
  let changed = 0;
  // Read and written under one write lock, so that no other process can change
  // a row in between, and released after each batch, so that others can write.
  const shortenBatch = db.transaction((): number => {
    const rows = select.all(lastRowid, batchSize) as Array<{ rowid: number; toolInput: string }>;
    for (const { rowid, toolInput } of rows) {
      const shortened = shortenStored(toolInput);
      if (shortened !== null) {
        update.run(shortened, rowid);
        changed++;
      }
      // Rows that stay as they are count too, or the next batch would read them again.
      lastRowid = rowid;
    }
    return rows.length;
  });
  while (shortenBatch.immediate() > 0);
  return changed;
}
