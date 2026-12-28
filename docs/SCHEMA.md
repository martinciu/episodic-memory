# Database Schema

## Tables

### `exchanges`

Core conversation exchanges (user-agent pairs).

```sql
CREATE TABLE exchanges (
  id TEXT PRIMARY KEY,

  -- Content
  user_message TEXT NOT NULL,
  assistant_message TEXT NOT NULL,

  -- Location
  project TEXT NOT NULL,      -- Claude Code: the first folder under the archive.
                              -- Codex, Cursor, opencode, Oh My Pi: the name of the working
                              -- directory, or that folder when none is known
  archive_path TEXT NOT NULL,
  line_start INTEGER NOT NULL,
  line_end INTEGER NOT NULL,

  -- Timing
  timestamp TEXT NOT NULL,
  last_indexed INTEGER,

  -- Conversation structure
  parent_uuid TEXT,           -- Links to parent exchange
  is_sidechain BOOLEAN,       -- True if subagent conversation

  -- Session context
  session_id TEXT,
  cwd TEXT,                   -- Working directory
  git_branch TEXT,
  claude_version TEXT,

  -- Thinking metadata
  thinking_level TEXT,        -- "none", "high", etc.
  thinking_disabled BOOLEAN,
  thinking_triggers TEXT      -- JSON array of trigger info
);
```

### `tool_calls`

Tool usage tracking for searchable tool patterns.

```sql
CREATE TABLE tool_calls (
  id TEXT PRIMARY KEY,
  exchange_id TEXT NOT NULL,  -- Foreign key to exchanges.id
  tool_name TEXT NOT NULL,
  tool_input TEXT,            -- JSON of tool parameters; texts over 300 characters are shortened
  tool_result TEXT,           -- Result content
  is_error BOOLEAN,
  timestamp TEXT NOT NULL,

  FOREIGN KEY (exchange_id) REFERENCES exchanges(id)
);

CREATE INDEX idx_tool_name ON tool_calls(tool_name);
CREATE INDEX idx_exchange_id ON tool_calls(exchange_id);
```

Rows indexed by 1.6.0-martinciu.8 or older have their full `tool_input` until `episodic-memory index --vacuum` runs. The archived transcript has the full input, but for the latest tool calls only once a sync has copied them.

### `vec_exchanges`

Vector embeddings for semantic search (sqlite-vec).

```sql
CREATE VIRTUAL TABLE vec_exchanges USING vec0(
  id TEXT PRIMARY KEY,
  embedding FLOAT[1024]
);
```

### `text_index` and `text_index_rows`

Full-text index over the two message columns of `exchanges` (SQLite FTS5), used by text search. Defined in `src/text-index.ts`.

```sql
CREATE TABLE text_index_rows (entry INTEGER PRIMARY KEY, exchange_id TEXT NOT NULL UNIQUE);

CREATE VIRTUAL TABLE text_index USING fts5(
  user_message, assistant_message,
  content='', contentless_delete=1, tokenize="unicode61 remove_diacritics 2"
);
```

- `text_index` is contentless: it indexes the words without storing the text again. Its `rowid` is `text_index_rows.entry`.
- `text_index_rows` maps each entry to its exchange. The index has its own integer key because `exchanges` has a TEXT primary key, and `VACUUM` may change its rowids.
- `ł` and `Ł` are indexed as `l` and `L`, and a query is folded the same way: `remove_diacritics` leaves them alone.

Triggers on `exchanges` keep the index current. They live in the database, so rows written by older plugin versions are indexed too. They use only SQL built into SQLite.

| Trigger | Fires | Does |
| --- | --- | --- |
| `text_index_before_insert` | `BEFORE INSERT` | Removes the entry of a row that is about to be replaced (a `REPLACE` doesn't fire delete triggers) |
| `text_index_after_insert` | `AFTER INSERT` | Adds the entry |
| `text_index_after_delete` | `AFTER DELETE` | Removes the entry |
| `text_index_after_update` | `AFTER UPDATE OF id, user_message, assistant_message` | Replaces the entry |

## Indexes

```sql
-- Time-based sorting
CREATE INDEX idx_timestamp ON exchanges(timestamp DESC);

-- Session lookups
CREATE INDEX idx_session_id ON exchanges(session_id);

-- Project filtering
CREATE INDEX idx_project ON exchanges(project);

-- Rows of one transcript (sync, verify, repair)
CREATE INDEX idx_archive_path ON exchanges(archive_path);

-- Sidechain filtering
CREATE INDEX idx_sidechain ON exchanges(is_sidechain);

-- Branch filtering
CREATE INDEX idx_git_branch ON exchanges(git_branch);
```

## Schema Evolution

Schema changes are applied via migrations in `src/db.ts`:

1. Check for missing columns using `pragma_table_info()`
2. Add new columns with `ALTER TABLE`
3. Populate with data from re-indexing if needed

Migrations are idempotent - safe to run multiple times.

`initDatabase()` also builds the text index when it isn't there, and builds it again when one of its tables (those FTS5 keeps for it included) or triggers is missing, it can't be read, or its number of entries differs from the number of exchanges. If that fails, the database stays usable and the next open tries again. An index that can't be used loses its triggers and `text_index_rows` until then, because the triggers would make every write to `exchanges` fail. The same happens when a search finds the index damaged.

`initDatabase()` also corrects the `project` of subagent rows written by older versions. Those rows held the name of the transcript's own folder (`subagents`, `wf_…`); they get the name of the first folder under the archive.
