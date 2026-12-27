import Database from 'better-sqlite3';

/**
 * A full-text index over `exchanges`, kept current by triggers in the database itself: older
 * plugin versions in other open sessions write to the same file.
 */

const TABLES = ['text_index', 'text_index_rows'];

// The tokenizer's remove_diacritics leaves ł alone: it has no Unicode decomposition. Nested
// replace() and not a function of ours, which an older version running a trigger wouldn't have.
const folded = (column: string) => `replace(replace(${column}, 'ł', 'l'), 'Ł', 'L')`;

/** Fold a query the way the indexed text is folded. */
export function foldForIndex(text: string): string {
  return text.replaceAll('ł', 'l').replaceAll('Ł', 'L');
}

/** Whether a word also finds the words that begin as it does. The measurement flips this line. */
export const MATCH_WORD_BEGINNINGS = true;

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
export function buildTextQuery(query: string, wordBeginnings: boolean = MATCH_WORD_BEGINNINGS): string | null {
  const text = foldForIndex(query.normalize('NFC').toLowerCase());
  const terms = new Set([...new Set(text.match(TERM))].slice(0, MAX_QUERY_TERMS));
  if (terms.size === 0) return null;

  const alternatives = new Set<string>();
  for (const term of terms) {
    alternatives.add(quoted(term));
    const characters = [...term];
    // Without its ending, to find the word's other forms too.
    if (wordBeginnings && characters.length >= 5 && !/\p{N}/u.test(term)) {
      alternatives.add(`${quoted(characters.slice(0, Math.max(4, characters.length - 2)).join(''))}*`);
    }
  }

  // A compound name (better-sqlite3, charm.land, a path) also as it stands, so that it ranks
  // above rows that only have its terms. A NUL would end the expression early.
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

const TRIGGERS = {
  // A REPLACE doesn't fire delete triggers, so the entry of a replaced row has to go here.
  text_index_before_insert: `BEFORE INSERT ON exchanges BEGIN ${removeEntry('new.id')} END`,
  text_index_after_insert: `AFTER INSERT ON exchanges BEGIN ${ADD_ENTRY} END`,
  text_index_after_delete: `AFTER DELETE ON exchanges BEGIN ${removeEntry('old.id')} END`,
  text_index_after_update:
    `AFTER UPDATE OF user_message, assistant_message ON exchanges BEGIN ${removeEntry('old.id')} ${ADD_ENTRY} END`,
};

/** How many of the named tables and triggers the database has. */
function countInSchema(db: Database.Database, tables: string[], triggers: string[] = []): number {
  const list = (names: string[]) => names.map(name => `'${name}'`).join(', ');
  const row = db.prepare(
    `SELECT count(*) AS n FROM sqlite_master
     WHERE (type = 'table' AND name IN (${list(tables)}))
        OR (type = 'trigger' AND name IN (${list(triggers)}))`
  ).get() as { n: number };
  return row.n;
}

export function hasTextIndex(db: Database.Database): boolean {
  return countInSchema(db, TABLES) === TABLES.length;
}

/** `damaged`: something of the index is there, but it can't be trusted. */
function indexState(db: Database.Database): 'missing' | 'damaged' | 'current' {
  const triggers = Object.keys(TRIGGERS);
  const found = countInSchema(db, TABLES, triggers);
  if (found === 0) return 'missing';
  if (found < TABLES.length + triggers.length) return 'damaged';

  try {
    const counts = db.prepare(
      `SELECT (SELECT count(*) FROM exchanges) AS exchanges,
              (SELECT count(*) FROM text_index_rows) AS mapped,
              (SELECT count(*) FROM text_index) AS entries`
    ).get() as { exchanges: number; mapped: number; entries: number };
    return counts.mapped === counts.exchanges && counts.entries === counts.exchanges ? 'current' : 'damaged';
  } catch (error) {
    // Someone else holding the database says nothing about the index.
    if (/^SQLITE_(BUSY|LOCKED)/.test((error as { code?: string }).code ?? '')) throw error;
    // Left as it is, an unreadable index would make every insert into exchanges fail.
    return 'damaged';
  }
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

export function dropTextIndex(db: Database.Database): void {
  // The triggers first: without the tables they would make every write fail.
  for (const name of Object.keys(TRIGGERS)) db.exec(`DROP TRIGGER IF EXISTS ${name}`);
  for (const name of TABLES) db.exec(`DROP TABLE IF EXISTS ${name}`);
}

/**
 * Build the text index when it isn't there, and again when a trigger is gone or it doesn't
 * have one entry per exchange. It runs on every initDatabase().
 *
 * Never throws: a database whose index can't be built now (busy, full, …) must stay usable,
 * and a later open tries again. hasTextIndex() tells whether there is one to search.
 */
export function ensureTextIndex(db: Database.Database): void {
  try {
    if (indexState(db) === 'current') return;

    // Another process may be building it: wait for that one instead of failing.
    db.pragma('busy_timeout = 60000');
    const report = db.transaction(() => {
      // Again, under the write lock: the other process may have finished.
      const state = indexState(db);
      if (state === 'current') return null;

      dropTextIndex(db);
      const exchanges = buildTextIndex(db);
      if (state === 'damaged') return `rebuilt the text index over ${exchanges} exchange(s)`;
      return exchanges > 0 ? `built the text index over ${exchanges} exchange(s)` : null;
    }).immediate();

    if (report) console.error(`episodic-memory: ${report}`);
  } catch (error) {
    console.error(
      'episodic-memory: could not build the text index, ' +
      `will try again the next time the database is opened: ${error instanceof Error ? error.message : error}`
    );
  } finally {
    db.pragma('busy_timeout = 5000');
  }
}
