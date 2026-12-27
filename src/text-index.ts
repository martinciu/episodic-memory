import Database from 'better-sqlite3';

/**
 * A full-text index over `exchanges`, kept current by triggers in the database itself: older
 * plugin versions in other open sessions write to the same file.
 */

const TABLES = ['text_index', 'text_index_rows'];

/**
 * What FTS5 keeps text_index in. With one of them gone, reading `text_index` may still work
 * while every write to `exchanges` fails.
 */
const SHADOW_TABLES = ['text_index_data', 'text_index_idx', 'text_index_docsize', 'text_index_config'];

// The tokenizer's remove_diacritics leaves ł alone: it has no Unicode decomposition. Nested
// replace() and not a function of ours, which an older version running a trigger wouldn't have.
const folded = (column: string) => `replace(replace(${column}, 'ł', 'l'), 'Ł', 'L')`;

/** Fold a query the way the indexed text is folded. */
export function foldForIndex(text: string): string {
  return text.replaceAll('ł', 'l').replaceAll('Ł', 'L');
}

// The runs unicode61 keeps together: letters, digits and private-use characters.
const TERM = /[\p{L}\p{N}\p{Co}]+/gu;

// A pasted paragraph as the query would otherwise take seconds. The compound names of a query
// may hold this many terms between them, too.
const MAX_QUERY_TERMS = 64;

const quoted = (text: string) => `"${text.replaceAll('"', '""')}"`;

/**
 * The FTS5 expression for a query: any of its terms will do, and bm25() puts the rows with more
 * and rarer ones first. All of it is quoted, so nothing in a query is read as FTS5 syntax.
 * null when the query has no terms.
 */
export function buildTextQuery(query: string): string | null {
  const text = foldForIndex(query.normalize('NFC').toLowerCase());
  const terms = new Set([...new Set(text.match(TERM))].slice(0, MAX_QUERY_TERMS));
  if (terms.size === 0) return null;

  const alternatives = new Set<string>();
  for (const term of terms) {
    alternatives.add(quoted(term));
    const characters = [...term];
    // Without its ending, to find the word's other forms too.
    if (characters.length >= 5 && !/\p{N}/u.test(term)) {
      alternatives.add(`${quoted(characters.slice(0, Math.max(4, characters.length - 2)).join(''))}*`);
    }
  }

  // A compound name (better-sqlite3, charm.land, a path) also as it stands, so that it usually
  // ranks above rows that only have its terms. A NUL would end the expression early.
  // A phrase costs by its length, and a pasted word without spaces can hold thousands of terms,
  // so one that doesn't fit what is left of the budget is left out.
  let budget = MAX_QUERY_TERMS;
  for (const word of new Set(text.split(/[\s\0]+/))) {
    const inWord = word.match(TERM) ?? [];
    if (inWord.length > 1 && inWord.length <= budget && inWord.every(term => terms.has(term))) {
      alternatives.add(quoted(word));
      budget -= inWord.length;
    }
  }

  return [...alternatives].join(' OR ');
}

const removeEntry = (id: string) => `
  DELETE FROM text_index WHERE rowid IN (SELECT entry FROM text_index_rows WHERE exchange_id = ${id});
  DELETE FROM text_index_rows WHERE exchange_id = ${id};`;

const ADD_ENTRY = `
  INSERT INTO text_index_rows (exchange_id) VALUES (new.id);
  INSERT INTO text_index (rowid, user_message, assistant_message)
  SELECT entry, ${folded('new.user_message')}, ${folded('new.assistant_message')}
  FROM text_index_rows WHERE exchange_id = new.id;`;

// Changing a trigger, `folded` or the tokenizer doesn't reach databases that have the index
// already: see "The text index" in CLAUDE.md.
const TRIGGERS = {
  // A REPLACE doesn't fire delete triggers, so the entry of a replaced row has to go here.
  text_index_before_insert: `BEFORE INSERT ON exchanges BEGIN ${removeEntry('new.id')} END`,
  text_index_after_insert: `AFTER INSERT ON exchanges BEGIN ${ADD_ENTRY} END`,
  text_index_after_delete: `AFTER DELETE ON exchanges BEGIN ${removeEntry('old.id')} END`,
  text_index_after_update:
    `AFTER UPDATE OF id, user_message, assistant_message ON exchanges BEGIN ${removeEntry('old.id')} ${ADD_ENTRY} END`,
};

/** Which of the named tables and triggers the database has. */
function inSchema(db: Database.Database, names: string[]): Set<string> {
  const rows = db.prepare(
    `SELECT name FROM sqlite_master
     WHERE type IN ('table', 'trigger') AND name IN (${names.map(() => '?').join(', ')})`
  ).all(...names) as { name: string }[];
  return new Set(rows.map(row => row.name));
}

export function hasTextIndex(db: Database.Database): boolean {
  return inSchema(db, TABLES).size === TABLES.length;
}

const messageOf = (error: unknown) => (error instanceof Error ? error.message : String(error));

const hasCode = (error: unknown, code: RegExp) => code.test((error as { code?: string } | null)?.code ?? '');

/** Someone else holding the database, which says nothing about the index. */
const isBusy = (error: unknown) => hasCode(error, /^SQLITE_(BUSY|LOCKED)/);

/** An error of a word search that means the index can't be read. */
export const isIndexDamage = (error: unknown) => hasCode(error, /^SQLITE_CORRUPT/);

/**
 * `damaged`: something of the index is there, but it can't be trusted. `unusable`: it can't
 * be read either, and then its triggers can make every write to exchanges fail.
 */
type IndexState =
  | { state: 'missing' | 'current' }
  | { state: 'damaged'; reason: string; unusable: boolean };

function indexState(db: Database.Database): IndexState {
  const tables = [...TABLES, ...SHADOW_TABLES];
  const triggers = Object.keys(TRIGGERS);
  const found = inSchema(db, [...tables, ...triggers]);
  if (found.size === 0) return { state: 'missing' };

  const missing = (names: string[]) => names.filter(name => !found.has(name));
  const isGone = (names: string[]) => `${names.join(', ')} missing`;
  const goneTables = missing(tables);
  if (goneTables.length > 0) return { state: 'damaged', reason: isGone(goneTables), unusable: true };

  let counts: { exchanges: number; mapped: number; entries: number };
  try {
    counts = db.prepare(
      `SELECT (SELECT count(*) FROM exchanges) AS exchanges,
              (SELECT count(*) FROM text_index_rows) AS mapped,
              (SELECT count(*) FROM text_index) AS entries`
    ).get() as typeof counts;
  } catch (error) {
    if (isBusy(error)) throw error;
    return { state: 'damaged', reason: messageOf(error), unusable: true };
  }

  const goneTriggers = missing(triggers);
  if (goneTriggers.length > 0) return { state: 'damaged', reason: isGone(goneTriggers), unusable: false };
  if (counts.mapped !== counts.exchanges || counts.entries !== counts.exchanges) {
    const reason = `${counts.mapped} mapped and ${counts.entries} indexed for ${counts.exchanges} exchange(s)`;
    return { state: 'damaged', reason, unusable: false };
  }
  return { state: 'current' };
}

/** Create the index and fill it from the rows that are there. Returns their number. */
function buildTextIndex(db: Database.Database): number {
  // Its own integer key: exchanges has a TEXT primary key, and VACUUM may change its rowids.
  db.exec(`
    CREATE TABLE text_index_rows (entry INTEGER PRIMARY KEY, exchange_id TEXT NOT NULL UNIQUE);
    CREATE VIRTUAL TABLE text_index USING fts5(
      user_message, assistant_message,
      content='', contentless_delete=1, tokenize="unicode61 remove_diacritics 2"
    );
  `);
  for (const [name, body] of Object.entries(TRIGGERS)) {
    db.exec(`CREATE TRIGGER ${name} ${body}`);
  }

  const { changes } = db.prepare('INSERT INTO text_index_rows (exchange_id) SELECT id FROM exchanges').run();
  // In ascending entry order, which CROSS JOIN keeps cheap: FTS5 writes a new segment
  // every time the rowid goes back.
  db.exec(`
    INSERT INTO text_index (rowid, user_message, assistant_message)
    SELECT r.entry, ${folded('e.user_message')}, ${folded('e.assistant_message')}
    FROM text_index_rows r CROSS JOIN exchanges e ON e.id = r.exchange_id
    ORDER BY r.entry
  `);
  return changes;
}

/**
 * Every trigger of the index, not only the ones this version knows: a later version that
 * renames or adds one writes to the same database, and one left behind would index rows twice.
 */
function dropTriggers(db: Database.Database): void {
  const triggers = db.prepare(
    `SELECT name FROM sqlite_master
     WHERE type = 'trigger' AND tbl_name = 'exchanges' AND name GLOB 'text_index_*'`
  ).all() as { name: string }[];
  for (const { name } of triggers) db.exec(`DROP TRIGGER "${name}"`);
}

export function dropTextIndex(db: Database.Database): void {
  // The triggers first: without the tables they would make every write fail.
  dropTriggers(db);
  // The shadow tables go with text_index. Any still there were left without it.
  for (const name of [...TABLES, ...SHADOW_TABLES]) db.exec(`DROP TABLE IF EXISTS ${name}`);
}

/**
 * Put an index that can't be used out of the way, so that writes to exchanges work again and
 * the next open builds a new one. text_index itself stays: it can be too damaged to drop.
 */
export function discardTextIndex(db: Database.Database): void {
  db.transaction(() => {
    dropTriggers(db);
    db.exec('DROP TABLE IF EXISTS text_index_rows');
  }).immediate();
}

/**
 * Merge the index into one piece. Until FTS5 does that on its own, the words of deleted rows
 * stay in the file, and VACUUM doesn't remove them.
 */
export function purgeDeletedWords(db: Database.Database): void {
  db.exec(`INSERT INTO text_index(text_index) VALUES ('optimize')`);
}

const buildErrors = new WeakMap<Database.Database, unknown>();

/** Why ensureTextIndex() couldn't build the index of this connection, if it couldn't. */
export function textIndexError(db: Database.Database): unknown {
  return buildErrors.get(db);
}

/**
 * Build the text index when it isn't there, and again when one of its tables or triggers is
 * gone, it can't be read, or its counts differ from the number of exchanges. It runs on every
 * initDatabase().
 *
 * Never throws: a database whose index can't be built now (busy, full, …) must stay usable,
 * and a later open tries again. hasTextIndex() tells whether there is one to search.
 */
export function ensureTextIndex(db: Database.Database): void {
  let found: IndexState | undefined;
  try {
    found = indexState(db);
    if (found.state === 'current') return;

    // Another process may be building it: wait for that one instead of failing.
    db.pragma('busy_timeout = 60000');
    const report = db.transaction(() => {
      // Again, under the write lock: the other process may have finished.
      const before = indexState(db);
      found = before;
      if (before.state === 'current') return null;

      dropTextIndex(db);
      const exchanges = buildTextIndex(db);
      if (before.state !== 'damaged') {
        return exchanges > 0 ? `built the text index over ${exchanges} exchange(s)` : null;
      }
      const after = indexState(db);
      return `rebuilt the text index over ${exchanges} exchange(s) (${before.reason})` +
        (after.state === 'damaged' ? `, but it is still wrong: ${after.reason}` : '');
    }).immediate();

    if (report) console.error(`episodic-memory: ${report}`);
  } catch (error) {
    buildErrors.set(db, error);
    console.error(
      'episodic-memory: could not build the text index, ' +
      `will try again the next time the database is opened: ${messageOf(error)}`
    );
    // The rollback brought the old triggers back. An index that has merely drifted still
    // serves; with one that can't be used they would make every write to exchanges fail.
    if (found?.state === 'damaged' && found.unusable && !isBusy(error)) {
      try {
        discardTextIndex(db);
      } catch (discardError) {
        console.error(`episodic-memory: could not switch the damaged text index off: ${messageOf(discardError)}`);
      }
    }
  } finally {
    db.pragma('busy_timeout = 5000');
  }
}
