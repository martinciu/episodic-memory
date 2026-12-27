import { describe, it, expect, beforeEach, afterEach, vi, type MockInstance } from 'vitest';
import { mkdtempSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { spawn } from 'child_process';
import { once } from 'events';
import { createRequire } from 'module';
import Database from 'better-sqlite3';
import { initDatabase, insertExchange, deleteExchange } from '../src/db.js';
import { dropTextIndex, foldForIndex, hasTextIndex } from '../src/text-index.js';
import { pruneProjects } from '../src/prune.js';
import { EMBEDDING_DIM } from '../src/embedding-migration.js';

const TRIGGERS = [
  'text_index_after_delete',
  'text_index_after_insert',
  'text_index_after_update',
  'text_index_before_insert',
];

const count = (db: Database.Database, table: string) =>
  (db.prepare(`SELECT count(*) AS n FROM ${table}`).get() as { n: number }).n;

/** Every exchange has exactly one entry, and nothing else has one. */
function expectInSync(db: Database.Database) {
  const column = (sql: string) => db.prepare(sql).pluck().all();
  expect(column('SELECT exchange_id FROM text_index_rows ORDER BY exchange_id'))
    .toEqual(column('SELECT id FROM exchanges ORDER BY id'));
  expect(column('SELECT rowid FROM text_index ORDER BY rowid'))
    .toEqual(column('SELECT entry FROM text_index_rows ORDER BY entry'));
}

/** Ids of the exchanges whose text matches an FTS5 expression. */
const matching = (db: Database.Database, expression: string) =>
  (db.prepare(`SELECT r.exchange_id AS id FROM text_index
     JOIN text_index_rows r ON r.entry = text_index.rowid
     WHERE text_index MATCH ? ORDER BY id`).all(expression) as { id: string }[]).map(r => r.id);

const triggers = (db: Database.Database) =>
  (db.prepare(`SELECT name FROM sqlite_master WHERE type = 'trigger' ORDER BY name`).all() as { name: string }[])
    .map(r => r.name);

const entries = (db: Database.Database) => db.prepare('SELECT * FROM text_index_rows ORDER BY entry').all();

function insert(
  db: Database.Database,
  id: string,
  userMessage: string,
  assistantMessage = 'reply',
  project = 'proj'
): void {
  insertExchange(
    db,
    {
      id,
      project,
      timestamp: '2026-01-01T00:00:00.000Z',
      userMessage,
      assistantMessage,
      archivePath: `/archive/${project}/${id}.jsonl`,
      lineStart: 1,
      lineEnd: 2,
    },
    new Array(EMBEDDING_DIM).fill(0)
  );
}

/** The insert an older plugin version makes, with no function or setting of ours. */
const PLAIN_INSERT = `
  INSERT OR REPLACE INTO exchanges
  (id, project, timestamp, user_message, assistant_message, archive_path, line_start, line_end)
  VALUES (?, 'proj', '2026-01-01T00:00:00.000Z', ?, ?, '/archive/proj/a.jsonl', 1, 2)`;

let testDir: string;
let dbPath: string;
let stderr: MockInstance;

beforeEach(() => {
  testDir = mkdtempSync(join(tmpdir(), 'episodic-memory-text-index-'));
  dbPath = join(testDir, 'test.db');
  process.env.TEST_DB_PATH = dbPath;
  stderr = vi.spyOn(console, 'error').mockImplementation(() => {});
});

afterEach(() => {
  vi.restoreAllMocks();
  delete process.env.TEST_DB_PATH;
  rmSync(testDir, { recursive: true, force: true });
});

/** The lines written to stderr since the last call. */
function stderrLines(): string[] {
  const lines = stderr.mock.calls.map(args => args.join(' '));
  stderr.mockClear();
  return lines;
}

describe('text index: kept current by triggers', () => {
  let db: Database.Database;

  beforeEach(() => {
    db = initDatabase();
  });

  afterEach(() => {
    db.close();
  });

  it('indexes an inserted exchange', () => {
    insert(db, 'a', 'alpha', 'beta');

    expect(matching(db, 'alpha')).toEqual(['a']);
    expect(matching(db, 'beta')).toEqual(['a']);
    expectInSync(db);
  });

  it('replaces the entry of a replaced exchange', () => {
    insert(db, 'a', 'oldword');
    // Without a later row the new entry takes the old number, and a leftover under it can't be seen.
    insert(db, 'b', 'beta');
    insert(db, 'a', 'newword');

    expect(matching(db, 'oldword')).toEqual([]);
    expect(matching(db, 'newword')).toEqual(['a']);
    expectInSync(db);
  });

  it('removes the entry of a deleted exchange', () => {
    insert(db, 'a', 'alpha');
    insert(db, 'b', 'gamma', 'reply', 'pruned');
    insert(db, 'c', 'delta');

    deleteExchange(db, 'a');
    pruneProjects(db, ['pruned']);

    expect(matching(db, 'alpha')).toEqual([]);
    expect(matching(db, 'gamma')).toEqual([]);
    expect(matching(db, 'delta')).toEqual(['c']);
    expectInSync(db);
  });

  it('follows an UPDATE of either message', () => {
    insert(db, 'a', 'alpha', 'beta');

    db.prepare(`UPDATE exchanges SET user_message = 'gamma' WHERE id = 'a'`).run();
    expect(matching(db, 'alpha')).toEqual([]);
    expect(matching(db, 'gamma')).toEqual(['a']);
    expect(matching(db, 'beta')).toEqual(['a']);

    db.prepare(`UPDATE exchanges SET assistant_message = 'delta' WHERE id = 'a'`).run();
    expect(matching(db, 'beta')).toEqual([]);
    expect(matching(db, 'delta')).toEqual(['a']);
    expect(matching(db, 'gamma')).toEqual(['a']);
    expectInSync(db);
  });

  it('follows a change of id', () => {
    insert(db, 'a', 'alpha');
    insert(db, 'b', 'beta');

    db.prepare(`UPDATE exchanges SET id = 'z' WHERE id = 'a'`).run();

    expect(matching(db, 'alpha')).toEqual(['z']);
    expect(matching(db, 'beta')).toEqual(['b']);
    expectInSync(db);
  });

  it('leaves the entry alone when no indexed column changes', () => {
    insert(db, 'a', 'alpha');
    // With a later row, an entry removed and added again would get another number.
    insert(db, 'b', 'beta');
    const before = entries(db);

    db.prepare(`UPDATE exchanges SET project = 'other' WHERE id = 'a'`).run();

    expect(entries(db)).toEqual(before);
  });

  it('survives VACUUM after deletes', () => {
    // VACUUM doesn't renumber the rowids of exchanges in the bundled SQLite, so this can't
    // fail for its reason here: SQLite only documents that it may.
    for (let i = 0; i < 50; i++) insert(db, `x${i}`, `word${i}`);
    for (let i = 0; i < 10; i++) deleteExchange(db, `x${i}`);

    db.exec('VACUUM');

    expect(matching(db, 'word30')).toEqual(['x30']);
    expectInSync(db);
  });

  it('finds Polish words without their diacritics', () => {
    insert(db, 'a', 'Łódź, księgowania i złoty', 'Wrocław');

    expect(matching(db, 'lodz')).toEqual(['a']);
    expect(matching(db, 'ksiegowania')).toEqual(['a']);
    expect(matching(db, 'zloty')).toEqual(['a']);
    // Each column is folded on its own.
    expect(matching(db, 'wroclaw')).toEqual(['a']);
    // The query side folds ł the same way.
    expect(matching(db, foldForIndex('Łódź złoty'))).toEqual(['a']);
  });
});

describe('text index: built and repaired on open', () => {
  /** A database with three exchanges, as a plugin version without the index left it. */
  function olderDatabase(): void {
    const db = initDatabase();
    insert(db, 'a', 'alpha');
    insert(db, 'b', 'beta', 'złoty');
    insert(db, 'c', 'gamma Wrocław');
    dropTextIndex(db);
    expect(hasTextIndex(db)).toBe(false);
    expect(triggers(db)).toEqual([]);
    db.close();
    stderrLines();
  }

  it('fills the index of an older database on open', () => {
    olderDatabase();

    const db = initDatabase();

    expect(hasTextIndex(db)).toBe(true);
    expectInSync(db);
    expect(matching(db, 'alpha')).toEqual(['a']);
    expect(matching(db, 'zloty')).toEqual(['b']);
    expect(matching(db, 'gamma')).toEqual(['c']);
    expect(matching(db, 'wroclaw')).toEqual(['c']);
    expect(stderrLines()).toEqual([expect.stringMatching(/^episodic-memory: built .*\b3 exchange/)]);
    db.close();
  });

  it('a second open changes nothing', () => {
    let db = initDatabase();
    insert(db, 'a', 'alpha');
    insert(db, 'b', 'beta');
    insert(db, 'c', '', '');
    // Leaves a gap in the numbering, which a rebuild would close.
    deleteExchange(db, 'a');
    const before = entries(db);
    db.close();

    db = initDatabase();

    expect(entries(db)).toEqual(before);
    // Including the first build, on the empty database.
    expect(stderrLines()).toEqual([]);
    db.close();
  });

  it('rebuilds when an entry is missing', () => {
    let db = initDatabase();
    insert(db, 'a', 'alpha');
    insert(db, 'b', 'beta');
    db.prepare(`DELETE FROM text_index_rows WHERE exchange_id = 'a'`).run();
    db.close();

    db = initDatabase();

    expectInSync(db);
    expect(matching(db, 'alpha')).toEqual(['a']);
    expect(stderrLines()).toEqual([expect.stringMatching(/^episodic-memory: rebuilt .*\b2 exchange/)]);
    db.close();
  });

  it('rebuilds when there is an entry too many', () => {
    let db = initDatabase();
    insert(db, 'a', 'alpha');
    // The mapping is right: only counting the entries themselves can notice.
    db.prepare(`INSERT INTO text_index (rowid, user_message, assistant_message) VALUES (999, 'stale', '')`).run();
    db.close();

    db = initDatabase();

    expectInSync(db);
    expect(matching(db, 'alpha')).toEqual(['a']);
    expect(stderrLines()).toEqual([expect.stringMatching(/^episodic-memory: rebuilt .*\b1 exchange/)]);
    db.close();
  });

  it('rebuilds when a trigger is missing', () => {
    let db = initDatabase();
    insert(db, 'a', 'alpha');
    // The counts stay equal without this trigger: only looking for it can notice.
    db.exec('DROP TRIGGER text_index_after_update');
    db.prepare(`UPDATE exchanges SET user_message = 'gamma' WHERE id = 'a'`).run();
    db.close();

    db = initDatabase();

    expect(triggers(db)).toEqual(TRIGGERS);
    expect(matching(db, 'gamma')).toEqual(['a']);
    expectInSync(db);
    expect(stderrLines()).toEqual([expect.stringMatching(/^episodic-memory: rebuilt .*\b1 exchange/)]);
    db.close();
  });

  it('a rebuild replaces a trigger that only a later version has', () => {
    let db = initDatabase();
    insert(db, 'a', 'alpha');
    // As if that version had renamed ours: with both, a row would be indexed twice.
    db.exec(`
      DROP TRIGGER text_index_after_insert;
      CREATE TRIGGER text_index_on_insert AFTER INSERT ON exchanges BEGIN
        INSERT INTO text_index_rows (exchange_id) VALUES (new.id);
      END`);
    db.close();

    db = initDatabase();

    expect(triggers(db)).toEqual(TRIGGERS);
    db.prepare(PLAIN_INSERT).run('b', 'beta', 'reply');
    expect(matching(db, 'beta')).toEqual(['b']);
    expectInSync(db);
    db.close();
  });

  it('says what was wrong with the index it rebuilt', () => {
    let db = initDatabase();
    insert(db, 'a', 'alpha');
    db.exec('DROP TRIGGER text_index_after_update');
    db.close();
    initDatabase().close();
    expect(stderrLines()).toEqual([expect.stringContaining('(text_index_after_update missing)')]);

    db = new Database(dbPath);
    db.prepare(`DELETE FROM text_index_rows WHERE exchange_id = 'a'`).run();
    db.close();
    initDatabase().close();
    expect(stderrLines()).toEqual([expect.stringContaining('(0 mapped and 1 indexed for 1 exchange(s))')]);
  });

  // Every insert would fail without one of these. Reading the counts needs the first two only.
  it.each(['text_index_data', 'text_index_docsize', 'text_index_idx'])('rebuilds an index it can\'t read: %s gone', table => {
    let db = initDatabase();
    insert(db, 'a', 'alpha');
    insert(db, 'b', 'beta');
    // Shadow tables are read-only to an ordinary connection.
    db.unsafeMode(true);
    db.exec(`DROP TABLE ${table}`);
    db.close();

    db = initDatabase();

    expectInSync(db);
    insert(db, 'c', 'gamma');
    expect(matching(db, 'alpha')).toEqual(['a']);
    expect(matching(db, 'gamma')).toEqual(['c']);
    expect(stderrLines()).toEqual([expect.stringMatching(/^episodic-memory: rebuilt .*\b2 exchange/)]);
    db.close();
  });

  it('does not take a locked database for a damaged index', () => {
    let db = initDatabase();
    insert(db, 'a', 'alpha');
    db.close();
    const prepare = Database.prototype.prepare;
    vi.spyOn(Database.prototype, 'prepare').mockImplementation(function (this: Database.Database, sql: string) {
      if (sql.includes('AS mapped')) throw new Database.SqliteError('database is locked', 'SQLITE_BUSY');
      return prepare.call(this, sql);
    } as typeof prepare);

    db = initDatabase();

    expect(stderrLines()).toEqual([expect.stringMatching(/could not build .*database is locked/)]);
    db.close();
  });

  it('waits more than 5 s for another process to let go of the database', async () => {
    olderDatabase();
    const sqlite = createRequire(import.meta.url).resolve('better-sqlite3');
    const holder = spawn(process.execPath, ['-e', `
      const Database = require(${JSON.stringify(sqlite)});
      const db = new Database(${JSON.stringify(dbPath)});
      db.exec('BEGIN IMMEDIATE');
      process.stdout.write('locked');
      setTimeout(() => db.exec('COMMIT'), 6500);
    `], { stdio: ['ignore', 'pipe', 'inherit'] });
    const exited = once(holder, 'exit');
    await once(holder.stdout!, 'data');

    const started = Date.now();
    const db = initDatabase();

    // It was the lock that held it up.
    expect(Date.now() - started).toBeGreaterThan(5000);
    expectInSync(db);
    expect(matching(db, 'alpha')).toEqual(['a']);
    expect(stderrLines()).toEqual([expect.stringMatching(/^episodic-memory: built .*\b3 exchange/)]);
    db.close();
    await exited;
  }, 30_000);

  it('an older plugin version keeps it current', () => {
    initDatabase().close();
    const db = new Database(dbPath);

    db.prepare(PLAIN_INSERT).run('a', 'oldword', 'reply');
    db.prepare(PLAIN_INSERT).run('a', 'newword', 'reply');

    expectInSync(db);
    expect(matching(db, 'oldword')).toEqual([]);
    expect(matching(db, 'newword')).toEqual(['a']);
    db.close();
  });
});

describe('text index: a build that fails', () => {
  /** A view where a table belongs: the build can't drop it, so it fails. */
  function unbuildableDatabase(): void {
    const db = initDatabase();
    dropTextIndex(db);
    db.exec('CREATE VIEW text_index_rows AS SELECT 1 AS entry');
    db.close();
    stderrLines();
  }

  it('a failed build leaves the database usable', () => {
    unbuildableDatabase();

    const db = initDatabase();

    expect(stderrLines()).toEqual([
      expect.stringMatching(/^episodic-memory: .*next time the database is opened/),
    ]);
    expect(hasTextIndex(db)).toBe(false);
    expect(db.inTransaction).toBe(false);
    insert(db, 'a', 'alpha');
    expect(count(db, 'exchanges')).toBe(1);
    db.close();
  });

  it('a first build that fails halfway leaves nothing behind', () => {
    let db = initDatabase();
    dropTextIndex(db);
    // The index can't map a row without an id, so the build fails after it made the tables.
    db.prepare(PLAIN_INSERT).run(null, 'nameless', 'reply');
    db.close();
    stderrLines();

    db = initDatabase();

    expect(stderrLines()).toEqual([expect.stringMatching(/could not build .*NOT NULL/)]);
    expect(db.prepare(`SELECT name FROM sqlite_master WHERE name GLOB 'text_index*'`).all()).toEqual([]);
    db.close();
  });

  /** Without this table FTS5 can't open the index, not even to drop it. */
  function undroppableIndex(): void {
    const db = initDatabase();
    insert(db, 'a', 'alpha');
    db.unsafeMode(true);
    db.exec('DROP TABLE text_index_config');
    db.close();
    stderrLines();
  }

  it('an index that can\'t be rebuilt doesn\'t stop writes', () => {
    undroppableIndex();

    for (const id of ['b', 'c']) {
      const db = initDatabase();
      expect(stderrLines()).toEqual([expect.stringMatching(/could not build the text index/)]);
      expect(hasTextIndex(db)).toBe(false);
      insert(db, id, 'beta');
      insert(db, 'a', 'replaced');
      deleteExchange(db, id);
      expect(count(db, 'exchanges')).toBe(1);
      db.close();
    }
  });

  it('an index that has only drifted stays in use when its rebuild fails', () => {
    let db = initDatabase();
    insert(db, 'a', 'alpha');
    // The index can't map a row without an id, so building it fails halfway.
    db.exec('DROP TRIGGER text_index_after_insert');
    db.prepare(PLAIN_INSERT).run(null, 'nameless', 'reply');
    db.close();

    db = initDatabase();

    expect(stderrLines()).toEqual([expect.stringMatching(/could not build .*NOT NULL/)]);
    expect(hasTextIndex(db)).toBe(true);
    expect(matching(db, 'alpha')).toEqual(['a']);
    db.close();
  });

  it('the busy timeout is 5000 after opening', () => {
    const built = initDatabase();
    expect(built.pragma('busy_timeout', { simple: true })).toBe(5000);
    built.close();

    unbuildableDatabase();

    const failed = initDatabase();
    expect(failed.pragma('busy_timeout', { simple: true })).toBe(5000);
    failed.close();
  });
});

describe('text index: two processes', () => {
  // The children import the built code: run `npm run build` after a change in src/,
  // or this tests the old code.
  const DB_MODULE = new URL('../dist/db.js', import.meta.url).href;

  function openInChild(): Promise<{ code: number | null; stderr: string }> {
    const script = `const { initDatabase } = await import(${JSON.stringify(DB_MODULE)}); initDatabase().close();`;
    return new Promise((resolve, reject) => {
      const child = spawn(process.execPath, ['--input-type=module', '-e', script], {
        stdio: ['ignore', 'ignore', 'pipe'],
      });
      let output = '';
      child.stderr.on('data', chunk => { output += chunk; });
      child.on('error', reject);
      child.on('close', code => resolve({ code, stderr: output }));
    });
  }

  it('two processes can open an older database at once', async () => {
    const db = initDatabase();
    const row = db.prepare(PLAIN_INSERT);
    // Long enough replies that the build takes a while and the two opens overlap.
    db.transaction(() => {
      for (let i = 0; i < 3000; i++) {
        const reply = Array.from({ length: 200 }, (_, j) => `word${(i * 7 + j) % 5000}`).join(' ');
        row.run(`x${i}`, `question ${i}`, reply);
      }
    })();
    dropTextIndex(db);
    db.close();

    const results = await Promise.all([openInChild(), openInChild()]);

    for (const result of results) {
      expect(result.code, result.stderr).toBe(0);
      expect(result.stderr).not.toContain('locked');
    }
    // One of them built it; the other waited or came later and left it alone.
    const output = results.map(result => result.stderr).join('');
    expect(output.match(/built the text index over 3000 exchange/g)).toHaveLength(1);
    // Read without initDatabase(), which would repair the index before the assertion sees it.
    const check = new Database(dbPath, { readonly: true });
    expectInSync(check);
    check.close();
  });
});
