import fs from 'fs';

/**
 * Yield the lines of a JSONL file, split on \n only, with a trailing \r removed.
 *
 * Not readline: on Node 24 and 26 (but not 22) it also breaks lines on U+2028 and
 * U+2029, which JSON leaves raw inside strings. One record then becomes two invalid
 * halves, its message is lost, and every later line number moves. Row ids are derived
 * from line numbers, so they have to come out the same on every Node version.
 */
export async function* readLines(filePath: string): AsyncGenerator<string> {
  let pending = '';
  for await (const chunk of fs.createReadStream(filePath, { encoding: 'utf8' }) as AsyncIterable<string>) {
    // Only the new chunk is searched: a transcript line can be many megabytes long.
    let start = 0;
    for (let end = chunk.indexOf('\n'); end !== -1; end = chunk.indexOf('\n', start)) {
      yield withoutCarriageReturn(pending + chunk.slice(start, end));
      pending = '';
      start = end + 1;
    }
    pending += chunk.slice(start);
  }
  if (pending) yield withoutCarriageReturn(pending);
}

function withoutCarriageReturn(line: string): string {
  return line.endsWith('\r') ? line.slice(0, -1) : line;
}
