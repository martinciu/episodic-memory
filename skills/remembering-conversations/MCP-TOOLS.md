# Episodic Memory MCP Tools Reference

The episodic-memory plugin exposes two MCP tools for searching and displaying past Claude Code, Codex, and opencode conversations.

## search

Search your episodic memory of past Claude Code, Codex, and opencode conversations using semantic or text search.

**Tool name:** `mcp__plugin_episodic-memory_episodic-memory__search`

### Parameters

| Parameter | Type | Required | Description |
|-----------|------|----------|-------------|
| `query` | `string` or `string[]` | Yes | Search query. String for single-concept search, array of 2-5 strings for multi-concept AND search |
| `mode` | `"vector"` \| `"text"` \| `"both"` | No | Search mode (default: `"both"`). Only used for single-concept searches |
| `limit` | `number` | No | Maximum results to return, 1-50 (default: 10) |
| `after` | `string` | No | Only return conversations after this date (YYYY-MM-DD) |
| `before` | `string` | No | Only return conversations before this date (YYYY-MM-DD) |
| `project` | `string` | No | Only return this project, by the exact name shown in results. Includes its subagent runs |
| `session_id` | `string` | No | Only return this session (exact match) |
| `git_branch` | `string` | No | Only return this git branch (exact match) |
| `include_sidechains` | `boolean` | No | Include subagent and workflow conversations, ranked just below equally relevant main-thread matches (default: `true`) |
| `response_format` | `"markdown"` \| `"json"` | No | Output format (default: `"markdown"`) |

### Search Modes

- **`vector`** - By meaning: semantic similarity search using embeddings
- **`text`** - By words: exchanges that have some of the words, best matches first, ignoring case and diacritics. A result doesn't prove that all the words are there
- **`both`** - Meaning and words together, merged by rank (default, recommended). Returns at most `limit` results. The percentage covers meaning only, so percentages aren't in descending order, and results found only by words have none

How words match, in `text` and in the word half of `both`:

- An exact name such as `better-sqlite3` also counts as a whole, so text that has it as written usually ranks first
- A word of 5 or more characters without a digit also finds words that begin like it (`cache` also finds `caching`)
- Other words find only themselves: a short git SHA doesn't find the full one
- A word isn't found in the middle of a longer one

### Single-Concept Search

```typescript
{
  query: "React Router authentication errors",
  mode: "both",
  limit: 10
}
```

### Multi-Concept Search (AND)

Search for conversations containing ALL concepts:

```typescript
{
  query: ["authentication", "React Router", "error handling"],
  limit: 10
}
```

Note: `mode` is ignored for multi-concept searches (always uses vector similarity).

### Date Filtering

```typescript
{
  query: "refactoring patterns",
  after: "2025-09-01",
  before: "2025-10-01"
}
```

### Response Format

#### Markdown (default)

Human-readable format with:
- Project name and date
- Conversation summary
- Matched exchange snippet
- Similarity score (vector hits only — text-only matches in `both`/`text` mode carry none)
- File path and line numbers

#### JSON

Machine-readable format:
```json
{
  "results": [...],
  "count": 5,
  "mode": "both"
}
```

## read

Display a full conversation from episodic memory as markdown.

**Tool name:** `mcp__plugin_episodic-memory_episodic-memory__read`

### Parameters

| Parameter | Type | Required | Description |
|-----------|------|----------|-------------|
| `path` | `string` | Yes | Absolute path to the JSONL conversation file |
| `startLine` | `number` | No | Starting line number (1-indexed, inclusive) |
| `endLine` | `number` | No | Ending line number (1-indexed, inclusive) |

### Usage

**Read entire conversation:**
```typescript
{
  path: "/Users/name/.config/superpowers/conversation-archive/project/uuid.jsonl"
}
```

**Read specific range:**
```typescript
{
  path: "/Users/name/.config/superpowers/conversation-archive/project/uuid.jsonl",
  startLine: 100,
  endLine: 200
}
```

### Response Format

Markdown-formatted conversation with:
- Message roles (user/assistant)
- Content (including tool uses and results)
- Line numbers for reference

## Error Handling

Both tools return errors as text content with `isError: true`:
- Invalid parameters (validation errors)
- File not found
- Date parsing errors
- Search failures

## Performance Notes

- **Search** is fast (typically under 100 ms, up to about 0.25 s with a broad filter on a large index)
- **Read** can be slow for large conversations
  - Use `startLine`/`endLine` to paginate
  - Conversations can be 1000+ lines
- Vector search uses sqlite-vec with cached embeddings
- Text search uses an FTS5 full-text index, kept current by triggers in the database
