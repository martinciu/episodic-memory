# Project Instructions: episodic-memory

A Claude Code plugin that gives semantic search across past Claude Code conversations. This file holds the conventions an AI assistant needs to work on this codebase safely.

## Quick orientation

- **TypeScript source** in `src/`, compiled to `dist/` by `tsc && esbuild`. Both are committed.
- **CLI entry points** in `cli/` (Node.js wrappers — no bash).
- **MCP server** is `dist/mcp-server.js`, launched by `cli/mcp-server-wrapper.js` from the plugin manifest.
- **Tests** live in `test/`, run via `vitest`.
- **Generated files** live in `dist/` and `src/version.ts`. The latter is gitignored; never edit it.

## Fork branch layout and workflow

- **`main`** — the fork's product line and default branch. All PRs target `main`.
- **`obra`** — pristine mirror of upstream `obra/episodic-memory`'s `main`. Never commit to it directly; it only advances via fetching upstream.

All changes go through a feature branch → PR to `main`; never commit directly to `main`. Commits and CHANGELOG entries are written in English. PR titles get exactly one contextually-relevant emoji.

## Build and test

```
npm test          # full suite, runs prebuild step that generates src/version.ts
npm run build     # tsc + esbuild bundle
npm run generate-version   # writes src/version.ts from package.json
```

The `prebuild` and `pretest` hooks both regenerate `src/version.ts`. After source changes that touch the MCP server or any imported module, run `npm run build` so `dist/` reflects source. Commit `dist/` alongside `src/`.

## Version management

**Fork version scheme:** `<upstream-base>-martinciu.N` — the upstream release the fork is based on, plus a fork release counter on that base (e.g. `1.4.2-martinciu.2`). Never bump the base version yourself; it only changes when an upstream release is merged in, which resets the counter (`1.4.3-martinciu.1`). Historical exception: `1.5.0-pl.1` predates this scheme (it was overlay #1 on upstream 1.4.2).

Four files hold the plugin version, all kept in lockstep:

- `package.json`
- `.claude-plugin/plugin.json`
- `.claude-plugin/marketplace.json` (plugins[0].version)
- `.codex-plugin/plugin.json`

Plus a fourth thing outside this repo:

- `../superpowers-marketplace/.claude-plugin/marketplace.json` (the user-visible install registry)

To bump in this repo:

```
./scripts/bump-version.sh X.Y.Z         # updates all four local files
./scripts/bump-version.sh --check       # report current versions
./scripts/bump-version.sh --audit       # scan for stale references
```

The script reads `.version-bump.json` for the file list and audit excludes. `MCP server identity` (the `version` field in `new Server({...})` in `src/mcp-server.ts`) is derived from `src/version.ts`, which the prebuild script generates from `package.json` — keep that pipeline in place; never hardcode the version.

## Release engineering

Follow this every time:

1. **Test:** `npm test` (full suite must pass)
2. **Build:** `npm run build` (commits `dist/` need to be fresh)
3. **Bump:** `./scripts/bump-version.sh X.Y.Z` and verify clean audit
4. **Changelog:** add an entry to `CHANGELOG.md`. Write for end users, not engineers — concrete numbers, plain English, active voice. Lead with the user-visible benefit.
5. **Commit and tag:**
   ```
   git commit -m "Release vX.Y.Z: <one-line>"
   git tag -a vX.Y.Z -m "Release vX.Y.Z"
   git push origin main && git push origin vX.Y.Z
   ```
6. **GitHub release:**
   ```
   awk '/^## \[X\.Y\.Z\]/{f=1;next} /^## \[/{f=0} f' CHANGELOG.md > /tmp/notes.md
   gh release create vX.Y.Z --title "vX.Y.Z" --notes-file /tmp/notes.md
   ```
7. **Bump the marketplace registry** (the load-bearing step that's easy to forget):
   ```
   cd ../superpowers-marketplace
   git pull
   # edit .claude-plugin/marketplace.json, set the episodic-memory entry's
   # "version" to X.Y.Z
   git commit -m "Update episodic-memory to vX.Y.Z" && git push
   ```
   Without this, `/plugin install episodic-memory@superpowers-marketplace` continues serving the previous version. **Users install from the marketplace, not from this repo's tags.**
8. **Smoke test from the published release:** clone the new tag into a tmp dir, `npm install && npm run build && npm test`, then run a synthetic sync + search end-to-end. The full suite covers most paths but doesn't exercise first-install model download or MCP boot.

## Upstream sync

Upstream (`obra/episodic-memory`) revived in September 2026 after a freeze since 2026-05-21. The fork was last synced at upstream a432bcb, 14 commits after v1.6.0. Pull changes in like this:

1. `git fetch upstream` then `git merge upstream/main` — into a branch created off `main`
2. Run the full test suite: `npm test`
3. Version bump, per Version management above
4. Push the branch and land it via PR **with a merge commit — never squash or rebase**. The merge commit is what makes `upstream/main` an ancestor of `main`; without it, the next sync re-conflicts on every upstream commit since the last real merge. Verify after landing: `git merge-base --is-ancestor upstream/main origin/main`.
5. Fast-forward the mirror: `git push origin upstream/main:refs/heads/obra`

## Things to be careful with

### The summarizer recursion guard (#87)

`summarizer.ts` calls the Claude Agent SDK's `query()`, which spawns a Claude subprocess that fires `SessionStart` hooks. Our own `SessionStart` hook runs `sync --background`, which calls the summarizer. That loop fans out hundreds of processes within seconds.

The fix:
- `getApiEnv()` always sets `EPISODIC_MEMORY_SUMMARIZER_GUARD=1` in the env it returns to the SDK
- `sync-cli.ts` checks `shouldSkipReentrantSync()` at startup and exits silently when the guard is set

**Anything new that spawns a Claude subprocess via the SDK must inherit this guard.** And nothing should run `sync --background` without checking the guard first. Test with `test/sync-cli-reentrancy.test.ts` style integration if you change the spawn path.

### Embedding migration (1.2.0+)

The `exchanges.embedding_version` column tracks which encoder produced each row's vector. New code stamps `EMBEDDING_VERSION` (in `src/embedding-migration.ts`); old rows from earlier installs default to 0. The sync flow re-embeds stale rows in batches behind a lock at `~/.config/superpowers/conversation-index/.embedding-migration.lock`.

If you change anything in the embedding pipeline (model, dtype, prefix, pooling, normalization, truncation), **bump `EMBEDDING_VERSION`**. That triggers automatic re-embedding for everyone on upgrade. Don't change pipeline behavior silently — search results would degrade against indexed vectors from the old pipeline.

### The text index

`src/text-index.ts` keeps an FTS5 index over `exchanges` current with triggers that live in the database. `initDatabase()` checks it on every open, by the names of its tables and triggers and by row counts, and never by their definitions. So **a change to a trigger body, `folded()` or the tokenizer doesn't reach databases that already have the index**, and the tests don't notice, because they start from fresh ones. Such a change needs a version number stored in the database and a rebuild when the stored one is lower. Don't compare the SQL text: two plugin versions open side by side would keep rebuilding each other's index. Keep the `text_index_` prefix for every trigger, because a rebuild drops them by it.

The index is derived data. Damage to it must never stop writes to `exchanges`: an index that can't be used loses its triggers, and the next open builds a new one.

### Cloning into the archive

Transcripts are copied into the archive with `cloneOrCopyFile()`; the one exception is the fallback after a failed rename in `copyIfNewer()`, which is a plain copy on purpose. On macOS that is `/bin/cp -c`, and **`cp -c` exits 0 even when it made a full copy**, for example on a volume that can't clone or from one volume to another. Never report that a file was cloned, or space freed, because `cp` succeeded. What proves a clone is its mtime: a clone keeps the one of its source, a full copy gets the current time. `canCloneIn()` uses that to test a folder before a run, but it answers only for that folder's volume: a project folder can be a link to another one, so `reclone.ts` checks each file too.

`cp -c` also copies file flags, so the clone of a locked file is locked, and can't be renamed, refreshed or removed. `cloneOrCopyFile()` unlocks it.

Before you replace an archived file with a copy that should have the same content, compare the clone with it, not the original: a live session can append to the original at any moment, and the archive may hold the only copy of a text. Then set the archived file's mtime on the clone, rounded up to a whole millisecond, and rename it into place, as `reclone.ts` does. For the same reason `copyIfNewer()` reads the original's mtime before the copy, not after it.

CI runs on Ubuntu only, so the tests that make real clones run only on a Mac.

### `dist/` is committed

Hand-edits to `dist/` get clobbered by `npm run build`. Always edit `src/`, then build, then commit both together. CI doesn't rebuild for you.

### Test isolation

Tests use `mkdtempSync`, set `TEST_DB_PATH`/`TEST_PROJECTS_DIR`/`EPISODIC_MEMORY_CONFIG_DIR` per-test, and clean up in `afterEach`. Don't reach for the real `~/.config/superpowers/`. The `test-utils.ts` helpers cover the common patterns.

## File layout

```
src/
  embeddings.ts          # encoder pipeline; query and exchange embedders
  embedding-migration.ts # version constant + lock + batch migration
  search.ts              # vector + text search, fused in `both`; multi-concept aggregation
  text-index.ts          # FTS5 index over exchanges, its triggers (built and repaired on open) and the query builder
  tool-input.ts          # shortens long texts in tool inputs: on insert, and in stored rows for index --vacuum
  rank-fusion.ts         # reciprocal rank fusion of the two lists of `both`
  indexer.ts             # incremental index from sources to vec_exchanges
  sync.ts / sync-cli.ts  # source→archive copy + index, with reentrancy guard
  clone-file.ts          # copy-on-write clone or plain copy; the check whether a folder's volume can clone
  reclone.ts             # index --reclone: swaps full archive copies for clones of their originals
  summarizer.ts          # Claude Agent SDK calls; persistSession: false guard
  reconcile.ts           # swaps a transcript's rows for a fresh parse; embeds first, then one transaction
  verify.ts              # index --verify / --repair
  db.ts                  # schema + migrations (incl. cascade + embedding_version); corrects old subagent rows' project on open
  paths.ts               # config/index/archive directory resolution; project and excluded folders of an archive path
  parser.ts              # JSONL transcript → exchanges
  mcp-server.ts          # MCP tool surface (search, read)
  version.ts             # GENERATED — do not edit

cli/
  episodic-memory.js     # umbrella CLI dispatcher
  mcp-server-wrapper.js  # ensures deps are installed before launching the server
  *.js                   # subcommand entry points

scripts/
  bump-version.sh        # version bumper with drift audit
  generate-version.js    # writes src/version.ts from package.json
```

## When in doubt

Read the relevant test file. Tests in this repo are the executable spec — particularly `test/embedding-migration.test.ts`, `test/sync-cli-reentrancy.test.ts`, and `test/tool-calls-cascade.test.ts`. They cover the load-bearing invariants (lock contention, recursion-guard, schema migrations) and exercise the real subsystems rather than mocking them.
