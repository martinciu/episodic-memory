# Changelog

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.0.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [1.6.0-martinciu.9] - 2026-12-28 (fork: martinciu/episodic-memory)

The index takes less disk space: it no longer keeps a second full copy of everything Claude passed to its tools, such as whole written files, long commands and subagent prompts. Your index needs no repair or re-embedding after the upgrade.

### Changed
- **Tool inputs are stored with long texts shortened.** A text of more than 300 characters inside an input is cut to its first 299 and `…`; file paths, short commands and everything else stay as they are. Nothing in the plugin reads stored inputs back, so search, `show` and `read` work as before, and an up-to-date archive still has every input in full (#47).
- **`index --vacuum` also shortens the inputs that older versions stored.** It does that first, prints how many tool calls it changed, and then shrinks the database file. A second run finds nothing left to shorten (#47).

### How much space
In one 854 MB index, tool inputs take 238 MB, 28% of the file. By our calculation about 94 MB of that would be left, so the file would shrink by about 145 MB, and 67% of the tool calls would stay exactly as they are. This is a projection from the stored data: we haven't shortened a real index yet.

### After upgrading
Run `episodic-memory index --vacuum` once. Until then only new tool calls are stored shortened. It needs temporary free space of about the size of the database. If it prints `sync already running`, it did nothing: run it again once that sync has finished. If you run your own SQL over `tool_input`, back up the database first: shortening can't be undone in the index, and the full inputs are then only in the archive, which gets the latest tool calls with the next sync.

## [1.6.0-martinciu.8] - 2026-12-27 (fork: martinciu/episodic-memory)

On a Mac, the archive no longer needs a second full copy of every conversation. Archived transcripts now share disk space with the originals, and one command does the same for the copies you already have.

### Changed
- **New archive copies take almost no extra disk space on macOS (APFS).** Sync and the `index` commands now clone a transcript instead of copying it: the two files share their disk blocks, and only the parts that change later take space of their own. In a test, the clone of a 300 MB file took no extra space. An archived conversation is still a complete file of its own: when Claude Code deletes the original, it stays, and from then on it takes its full size. Where the disk can't do that, you get a plain copy as before (#25; based on obra/episodic-memory#225).
- **A mistyped or misplaced argument of `index` no longer starts a full index run.** `index --dry-run --prune` and `index verify`, for example, now name the argument and exit 1. Before, they indexed everything new, Claude summaries included. The command comes first, then its options; `--no-summaries`, `--concurrency` and `-c` still work without a command (#25).

### Added
- **`index --reclone` makes the copies already in your archive share disk space with their originals.** It replaces only files that are identical to their original, byte for byte, and leaves everything else alone: conversations whose original is gone or has changed, summaries, and the index. Run it with `--dry-run` first to see how many files that concerns. It needs macOS, with the archive and the originals on the same APFS volume. You can interrupt it and run it again (#25).

### Fixed
- **Sync no longer misses lines that a session writes while its transcript is being copied.** The copy could count as current without them, and if the session wrote nothing more, they never reached the archive or the index. Now the next sync copies the file again (#25).

### After upgrading
On a Mac, run `episodic-memory index --reclone --dry-run`, then `episodic-memory index --reclone`, once. If it prints `sync already running`, it did nothing: run it again once that sync has finished. On one Mac, 13,872 of 14,170 archived transcripts, 17.6 GB in total, had an original of the same size, and that is the most that could be shared there. Compare `df` before and after to see what it gave you; the free space can take a while to show, because Time Machine's local snapshots can still hold the old blocks. Your index needs no repair or re-embedding.

## [1.6.0-martinciu.7] - 2026-12-27 (fork: martinciu/episodic-memory)

Search now puts the conversation you're after closer to the top: it ranks by meaning and words together, and it no longer needs every word of your query to match. Your index needs no repair or re-embedding after the upgrade.

### Changed
- **The default search (`both`) merges meaning and words into one ranked list.** A result that matches both ways comes higher. Before, word matches needed every word of the query in one exchange and were added after the semantic ones, newest first (#5).
- **Word search matches on some of the words and ranks by relevance.** More and rarer words count for more, case and Latin diacritics don't matter (`lodz` finds `Łódź`; Greek and Cyrillic letters must be typed as written), and an exact name such as `better-sqlite3` usually ranks first. A word of 5 or more characters without a digit also finds words that begin like it (`cache` also finds `caching`). This applies to `text` and to the word half of `both` (#5).
- **`both` returns at most `limit` results.** Before, it could return up to twice as many (#5).
- **Percentages in `both` are no longer in descending order.** They show similarity in meaning only, and results found only by words have none. Keep the order you get (#5).
- **A `text` result no longer proves that all your words are there,** and "No results found." is rarer. Results come best first instead of newest first, and punctuation only separates words: `100%` searches for `100` (#5).
- **A word is no longer found in the middle of a longer one:** `query` doesn't find `useQuery`. Words shorter than 5 characters or with a digit find only themselves, so `log` doesn't find `logging`, and a short git SHA doesn't find the full one. In languages written without spaces, such as Chinese and Japanese, a whole run of characters counts as one word, so `検索` no longer finds `データベース検索が遅い` in `text` mode. Use `both` or `vector` there (#5).
- **A subagent result that matches your words clearly better can now come above a main-conversation one.** On equal and nearly equal matches, the main conversation still comes first (#5).

`vector` mode and searches for several concepts at once return what they did before.

### How much better
We replayed 300 real searches in the default mode, each against only the conversations from before it was asked, on the previous version and on this one. Claude graded 5,481 results, pooled from these two versions and the variants we tried, without seeing which version had found what. The score (nDCG@10, from 0 to 1) says how close to the top the relevant conversations are. It covers the 253 searches that had any relevant result: 56 short (up to 4 words) and 197 long.

| | before | now |
| --- | ---: | ---: |
| Score, all searches | 0.68 | 0.77 |
| Score, short queries | 0.57 | 0.74 |
| Score, long queries | 0.71 | 0.78 |
| Searches that scored better / worse, of 253 | – | 147 / 47 |
| Long queries with a fully relevant conversation in the results, of 219 | 149 | 158 |
| Short queries with a fully relevant conversation in the results, of 81 | 39 | 38 |

The last row is a loss. The previous version returned up to 20 results for a `limit` of 10, this one returns at most 10, and on balance one short query fewer shows its relevant conversation: two lost it, one of them had it only past the tenth result, and one gained it.

### After upgrading
The first sync, search or index command builds the word index, once. On a 786 MB index with 35,348 exchanges it took 4.4 s and about 63 MB more disk space. If it can't be built, for example on a full disk, `both` searches by meaning only and says so (on stderr, or in the MCP result), `text` returns an error that gives the reason, and the next command tries again.

## [1.6.0-martinciu.6] - 2026-12-26 (fork: martinciu/episodic-memory)

A project filter now finds the work of subagents, and filtered searches no longer come up short. Your index needs no repair or re-embedding after the upgrade.

### Fixed
- **Subagent runs belong to their project.** A project filter finds them, and results name the real project instead of `subagents` or `wf_…`. On one machine this concerned 3,725 rows. Existing rows are corrected the first time a sync, search or index command runs, in under a second, with no repair or re-embedding (#39).
- **`index prune --project` and `--excluded` no longer leave the text of subagent runs behind.** `--excluded` removes what is already indexed for the names on the exclude list, matched by project or folder name, so `subagents` in `exclude.txt` covers workflow runs too. Both now say when the sessions they removed can be indexed again (#39).
- **Searches with a filter (project, dates, session, branch, main thread only) no longer come up short.** Before, semantic search took the rows nearest to your query from the whole index, 30 at the default limit, and only then applied the filter: in a test, 66 of 200 project searches returned fewer than 10 semantic matches, now none. A filtered search now returns the nearest matches within the filter, up to the limit, so weaker ones can appear at the end. A search for several concepts at once can list weak matches too when the filter is narrow, so check the percentages. Filtered searches take a little longer: on 38,000 test rows, about 0.07 s with a filter that matches 1% of them and 0.15–0.25 s with one that covers most of them, against 0.04 s without a filter (#39).
- **`stats` counts subagent transcripts under their real project** once the rows are corrected, so its project list changes (#39).

## [1.6.0-martinciu.5] - 2026-12-26 (fork: martinciu/episodic-memory)

You can now clear automated prompts out of your search results and keep them out. Your index needs no repair or re-embedding after the upgrade.

### Added
- **`index prune --match "<text>"` removes prompts, and Claude's replies to them, by how the prompt begins.** Scripts that call Claude can fill the index with near-identical prompts that crowd out real conversations: on one machine 2,769 of 37,845 exchanges were automated security reviews and fact-extraction prompts. Until now `prune` could only remove whole projects, which doesn't help when such prompts share a project with real work. Run it with `--dry-run` first to see how many prompts, conversations and projects it would touch. The transcript files stay. The text is saved in `exclude-prompts.txt`, so sync, `--cleanup`, `--repair` and `--rebuild` don't bring the prompts back (#2).

### Fixed
- **`index`, `--rebuild`, `--session` and `--cleanup` now leave `DO NOT INDEX` conversations out.** Only sync, `--verify` and `--repair` respected the marker, so running one of these commands could make a conversation you had excluded searchable. Conversations they had already indexed stay searchable: upgrading doesn't remove those rows, and neither does `--repair` (#38).
- **`index --session` indexes the session you name.** If the session had used subagents, it could index one of their transcripts instead (#38).

## [1.6.0-martinciu.4] - 2026-12-25 (fork: martinciu/episodic-memory)

Search results pair your question with the work that answered it. This release also brings in 11 upstream commits that upstream hasn't released yet. The embedding model is unchanged, but rows already in your index need a one-off repair, described below.

### Fixed
- **Skill instructions and image placeholders no longer replace your question.** Claude Code writes lines of its own into a transcript, such as the text of a skill that was called or `[Image: source: …]` after a pasted screenshot, and each one was indexed as if you had typed it. Your real question looked unanswered. On one machine about 10% of exchanges had a skill's instructions where the question should be. The context Codex injects between your prompt and the reply did the same and is fixed too. Such a line still opens an exchange of its own when it arrives before any question, for example at the start of a session (upstream #168; #26).
- **Long answers are no longer cut off by a sync that ran midway.** If a sync read a conversation while an answer was still being written, the index kept only the first part, for good. On one machine this had cut short 2,152 exchanges in 1,322 conversations. Sync now replaces the partial exchange with the full one when the conversation grows; exchanges cut short earlier in conversations that have since finished need the repair below. Two exceptions remain. `index --cleanup` still skips an answer that grew; `index --repair` fixes it. An opencode answer that grows within one line of its export goes unnoticed by sync, `--verify` and `--repair`; only a full `index` run updates it.
- **Switching Node versions no longer breaks the database module.** Native database installs now use the N-API-based `better-sqlite3` 13.x line, so switching Node versions no longer leaves an ABI-specific binding behind. This also avoids a Node 24.19-24.21 cleanup-hook crash caused by rebuilding the old 12.x addon from source. Install verification now performs a real sqlite-vec write and nearest-neighbor query, and the MCP integration test covers text search, vector search, and reading the returned archive (upstream #172; #24).
- **Messages that contain a Unicode line separator (U+2028 or U+2029) are no longer lost.** On Node 24 and 26 such a message was left out of the index without an error, and the rows after it got other line numbers than on Node 22. Transcripts now read the same on every Node version, and the repair below adds the missing messages.
- **A reply that isn't a summary is never saved as one.** The summarizer could carry out, or refuse, a task it found in the transcript, and that reply was stored as the summary for good. The transcript is now marked as a record to summarize, and a reply with no summary in it, including an empty one, counts as a failure and is retried later. Summaries already stored this way stay as they are (upstream #207; #33).
- **`import-cursor-history` installs missing dependencies first,** like the other commands that open the database.

### Changed
- **`index --verify` finds more of what is wrong.** It now also reports conversations that are out of step with the archive, and conversations missing from the index altogether, subagent transcripts included. On one machine 65 conversations and 18 subagent transcripts were archived but not searchable (upstream #201; #26, #34).
- **`index --repair` replaces only what changed.** It used to re-embed whole conversations and leave outdated rows next to the new ones. You can stop it and run it again: finished conversations stay repaired. Conversations that fail to index are now counted at the end, instead of being followed by "✅ Repair complete." It no longer deletes the rows of a project folder it can't read, and it finds a conversation's rows through a new database index instead of scanning the whole table.
- **Corrupted files are listed by name.** `--verify` printed only how many there were, and suggested a repair that can't fix them.
- **`--no-summaries` now works with `--verify` and `--repair`.** Missing summaries aren't reported and no Claude calls are made. Before, both ignored it, so a repair made summaries for conversations that had none.
- **Both leave `DO NOT INDEX` conversations alone.** They are not reported, summarized or indexed, and rows they already have stay. Before, `repair` summarized and indexed the ones without a summary.

### After upgrading: repair the rows already in your index
The upgrade doesn't re-embed your index by itself: background sync corrects only conversations that change. For the older ones, run the repair once.

Update the plugin to 1.6.0-martinciu.4 first, because older versions ignore `--no-summaries` here. The plugin puts no `episodic-memory` command on your PATH, so run its script with `node`. If you set `CLAUDE_CONFIG_DIR`, use that folder in place of `~/.claude`.

If `--verify` or `--repair` prints `sync already running`, it did nothing: run it again once that sync has finished.

1. Back up the database and check the index. The database path below is the default location; if you moved yours, use its path, because for a wrong one `sqlite3` can back up an empty database without an error. The copy lands in the current directory.

   ```
   sqlite3 ~/.config/superpowers/conversation-index/db.sqlite ".backup db-backup.sqlite"
   node ~/.claude/plugins/cache/martinciu-forks/episodic-memory/1.6.0-martinciu.4/cli/episodic-memory.js index --verify --no-summaries
   ```

2. Read the report before going on. `--verify` changes no rows. When it finds something, it ends with `Error: Command failed with exit code 1`, twice; that is expected. Look at "Orphaned entries": as before, repair deletes those rows, whose archive file is gone or whose project is now excluded.

3. Repair:

   ```
   node ~/.claude/plugins/cache/martinciu-forks/episodic-memory/1.6.0-martinciu.4/cli/episodic-memory.js index --repair --no-summaries
   ```

On one machine with 43,000 rows there were about 14,800 rows to remove and 8,400 to index, an estimated 20 minutes to 3 hours of work. You can stop the repair and run it again. Background syncs skip while it runs and catch up afterwards.

### Also from upstream
- Sessions from current Oh My Pi versions are indexed and displayed in full. They used to be left out of the index, or indexed with only their last part; the repair above picks up the old ones (upstream #175).
- The first-run dependency install skips development tools, so a crash while installing `esbuild` can no longer fail it (upstream #209).
- On Windows, background sync no longer opens terminal windows (upstream #211).
- On Windows, a failed copy into the archive no longer leaves a `.jsonl.tmp.<pid>` file behind (upstream #201).
- A sync that skips because another one is running no longer reads your whole opencode database first, which could take gigabytes of memory (upstream #213).
- Upstream's changes that make its test suite pass on Windows are included (upstream #186).
- Two upstream fixes change nothing here: the fork already installed missing dependencies from the CLI (#17), and it doesn't summarize subagent transcripts (#31) (upstream #171, #208).

## [1.6.0-martinciu.3] - 2026-11-17 (fork: martinciu/episodic-memory)

### Fixed
- **Summaries no longer leave fake sessions in `/resume`.** Every summary written without resuming a session left a one-line, title-only session file in `~/.claude/projects/`, and `/resume` listed each one as a session. On one machine 3,581 of them had piled up, pushing real sessions below the fold. The summarizer's own subprocess now runs with title generation turned off; your own sessions keep their titles. Existing stubs aren't removed automatically: [PR #32](https://github.com/martinciu/episodic-memory/pull/32) has a cleanup recipe (run the dry run first) (#31).
- **An API error can no longer be saved as a conversation's summary.** A raw `API Error: …` result, or a long conversation where every part failed to summarize, used to be stored as the summary for good. Both now count as failures and are retried later (#20).
- **An expired login stops the summary batch for long conversations too.** An authentication failure partway through a long conversation now stops the batch at once instead of trying every remaining part (#20).
- **`verify --fix` tells you when a summary couldn't be refreshed.** It used to print "✅ Repair complete." even when re-summarizing failed. It now counts the failures and says which will be retried, and a failed summary no longer stops the conversation from being re-indexed (#20).

### Changed
- **Subagent and workflow transcripts are no longer summarized.** They are still archived, indexed and searchable; they just don't get an LLM summary, which only appears next to search results. They made up about two thirds of the summary backlog, so background syncs make far fewer summarizer calls (#31).

### Removed
- **`EPISODIC_MEMORY_API_MODEL_FALLBACK`.** The haiku→sonnet fallback it configured could never trigger on the current Claude SDK. If you set it, it's now ignored and you can remove it (#20).

## [1.6.0-martinciu.2] - 2026-10-03 (fork: martinciu/episodic-memory)

### Changed
- **The session-start sync tells you which process it started.** The hook line now reads `Sync started in background (pid N). Log: …`, so a long-running or stuck background sync can be found and stopped without hunting through `ps` (#29).

### Fixed
- **Running the test suite can no longer touch your real conversations.** The test setup isolated the Claude and Codex folders but not the Cursor, opencode and Oh My Pi sources added in upstream 1.5/1.6. One test's background sync read the real opencode database and exported 84 real sessions into a temp folder. It came close to summarizing them through the Claude API, on your account. Every source is now redirected to a throwaway folder, and a test enforces that (#29).
- **`npm test` no longer leaves ~70 folders in your temp directory per run.** The per-file test setup never removed its temp folder, and one test deleted a folder that a still-running background sync then recreated. Both are now cleaned up; a full run leaves nothing behind (#29).

## [1.6.0-martinciu.1] - 2026-10-03 (fork: martinciu/episodic-memory)

The fork now sits on upstream v1.6.0. Everything in the upstream 1.5.0 and 1.6.0 entries below applies, plus three post-release upstream fixes: npm 12 install-script allowlist (#167), Codex `excludeTurns` (#166), and a timezone-proof `show` test (#169). Fork-specific differences:

### Changed
- **Oversized messages are truncated before embedding, not skipped.** Upstream 1.6.0 drops any exchange whose message exceeds 256 KB, and the assistant's reply goes with it. On a real fork install those messages were injected skill bodies and genuine pastes (one was a 1 MB bank statement with a question), each paired with a reply worth finding again. The fork keeps the first 256 KB plus a `[truncated by episodic-memory: …]` notice, so the exchange stays searchable. The cap now applies before the embedding call rather than at insert time (#13), and it counts UTF-8 bytes, so Polish text is measured honestly. `EPISODIC_MEMORY_MAX_MESSAGE_BYTES` keeps the fork's semantics: `0` disables the cap, and a value like `256K` falls back to the default instead of silently becoming a 256-byte cap.

### Kept through the merge
- **Multilingual bge-m3 embeddings.** `EMBEDDING_VERSION` is unchanged, so upgrading triggers no re-embed.
- **Summarizer resume fallback (#16)** now runs on upstream's consolidated error handling. An HTTP 400 on resume (the "invalid thinking signature" case) still falls back to transcript summarization. Rate limits and overloads (429/529) no longer trigger a pointless second, non-resume attempt, and auth failures stop the batch immediately.
- **Self-healing CLI dependencies (#17)** now install through upstream's tracked npm runner. A hook or MCP wrapper killed mid-install takes the npm process tree down with it instead of leaving it running orphaned.
- **`index prune` / `index vacuum`** are serialized with background sync by upstream's lock (#156). While a sync is running, they print `sync already running` and exit without touching the database.

### Upstream behavior changes worth knowing
- Conversation timestamps in `show` and search output render in UTC (en-US format) regardless of your local timezone (#130).
- Subagent and Workflow conversations are now searchable, ranked just below equally relevant main-thread matches. `--exclude-sidechains` restores main-thread-only search.
- A wedged summarizer call is aborted after 120 s (`EPISODIC_MEMORY_SUMMARY_TIMEOUT_MS`). `EPISODIC_MEMORY_DISABLE_AUTO_SYNC=1` and `EPISODIC_MEMORY_SKIP_SUMMARIES=1` pause automatic indexing or just the summary pass.

## [1.6.0] - 2026-09-08

Adds a fifth conversation source, an off switch for automatic syncing, and two fixes for real-world resource problems.

### Added

- Oh My Pi (OMP) conversations are now indexed and searchable, alongside Claude Code, Codex, Cursor, and opencode. Sessions in `~/.omp/agent/sessions` are picked up automatically; the parser follows the active branch of a session's message tree. Built to the format reported in the issue — if your OMP transcripts index oddly, please open an issue. Thanks to @rhlsthrm for the request and format details (#148).
- `EPISODIC_MEMORY_DISABLE_AUTO_SYNC=1` fully turns off the automatic background sync that runs on session start, for anyone who prefers to sync on a schedule (cron or a scheduled task) or pause indexing entirely. Unlike `EPISODIC_MEMORY_SKIP_SUMMARIES`, this stops the copy and index work too. A manual `sync` you run yourself is unaffected. Thanks to @Nogalj (#163).
- AWS Bedrock is a supported summarization backend. Set `CLAUDE_CODE_USE_BEDROCK=1` with your AWS credentials and region in the plugin's environment and summaries route through Bedrock; the metered-billing warning correctly stays quiet since no `ANTHROPIC_API_KEY` is involved. The credential passthrough is tested; the live Bedrock call depends on your AWS setup. Thanks to @daniel-butler (#44).

### Fixed

- Syncing no longer re-embeds work it has already indexed. The background sync had its own indexing loop that re-embedded every message of every file it copied, on every run — so a long-lived session's transcript was re-processed in full each time, and the cost grew with the file. It now embeds only new messages, matching the incremental indexer. On large corpora this turns minutes of repeated work per sync into seconds. Thanks to @dkindlund (#152).
- A `DO NOT INDEX` marker is now honored even in very large transcripts. Files above the ~512 MB string limit were scanned only partially and, on the error path, indexed anyway — so the marker could be silently missed. The check now fails closed: if a large file can't be fully verified as marked, it is not indexed. Thanks to @dkindlund (#152).
- Foreign summarizer payloads can no longer bloat the index. Some third-party tools embed an entire conversation transcript into a single prompt, which was then stored as one multi-megabyte "message" — in one report, 97% of a 3 GB index. Messages above a size cap (256 KB by default, `EPISODIC_MEMORY_MAX_MESSAGE_BYTES` to change) are now skipped before embedding, with a count logged per run. Normal turns are thousands of times smaller and are unaffected. Thanks to @danielsimonjr (#139).
- Failed dependency installs no longer pile up. When the MCP server wrapper had to run `npm install` and the connection timed out, the install child was orphaned and kept running, and each retry started another — several could end up competing and starving each other so none finished. The wrapper now kills its install child when it exits and holds a single-install lock so retries can't stack. Thanks to @chernobylx (#161).

## [1.5.0] - 2026-09-08

This release closes a summarizer security hole, adds two new coding tools to what you can search, makes search itself return the results it used to miss, and hardens install and summarization against a long list of real-world failures.

### Security

- The background summarizer can no longer act inside your live session. It used to resume the session with your tools, your MCP servers, and your settings all loaded, so a summarize pass could execute pending work and, in at least one report, commit to a working repo. It now runs with no tools, no user MCP servers, and no user settings — it can only write a summary. If you saw a background agent modify files, launch extra MCP windows per conversation, or fire "task finished" notifications for old sessions, that is fixed (#108, #149, #106, #136).

### Added

- Search now covers Cursor conversations. Live Cursor transcripts are indexed automatically, and a one-time `import-cursor-history` command backfills your existing history from Cursor's local database (#113).
- Search now covers opencode conversations, including AI summaries for them (#117).
- Work done inside subagents and `Workflow` runs is searchable at last. These "sidechain" conversations were indexed but hidden from every search — in orchestration-heavy sessions that was most of the content. They now appear in results, ranked just below equally-relevant main-thread matches. Pass `include_sidechains: false` (or `--exclude-sidechains`) to restore the old main-thread-only behavior (#128).
- Three new environment switches: `EPISODIC_MEMORY_SKIP_SUMMARIES=1` turns off the summarization pass while still indexing (#159); `EPISODIC_MEMORY_SUMMARY_TIMEOUT_MS` caps how long one summary may run before it is abandoned (#160); `EPISODIC_MEMORY_ALLOW_METERED_API=1` acknowledges and silences the new metered-billing warning below (#104).

### Changed

- Sidechain conversations now surface in search by default (see Added). If you prefer the previous behavior, opt out per query.

### Fixed

- Multi-word text searches return results again. A `text`-mode query used to match only as one exact contiguous string, so almost any multi-word search came back empty. It now matches when every word appears, in any order (#144, #127).
- Date-filtered searches no longer come back empty. A search narrowed with `after`/`before` in vector mode could return nothing even when matches existed, because the date filter was applied after the nearest-neighbor cutoff. It now over-fetches so the date window is honored (#126).
- Summarization is far more robust. It now recovers instead of failing permanently when a conversation's original project is gone (#122), when the resume subprocess exits nonzero (#147), or when a conversation ends on an extended-thinking turn (#110); it reports the real error text and stops a whole batch fast on an expired login instead of burning ~32 minutes on doomed calls (#145, #138); and a single wedged summary can no longer stall every later sync, thanks to a timeout (#160).
- The summarizer warns before spending real money. If a global `ANTHROPIC_API_KEY` is set, background summaries bill the metered API instead of your Claude subscription; it now prints a one-time warning so the cost is visible. Set `EPISODIC_MEMORY_ALLOW_METERED_API=1` to acknowledge it (#104).
- Install fails loudly and clearly when the native database binding cannot load, instead of exiting clean and then crashing on first use with a confusing error (#150, #100).
- A host that cannot load the embedding backend no longer crashes at session start. Copying and summarization keep working; only semantic indexing is skipped, with a clear message (#135, #137).
- A single dangling symlink in your projects folder no longer crashes sync, index, verify, and rebuild (#142).
- A transcript that disappears mid-run no longer aborts the whole index; the run skips it and continues (#121).
- On Apple Silicon, embedding no longer pegs every CPU core during indexing; thread use is capped, with an env override, and no effect on other platforms (#124).
- Displayed conversation timestamps are pinned to a fixed format, so they no longer show a day-shifted or reordered date on non-US locales (#120, #130).
- Concurrent workers are safer: the index command now shares the single-instance lock with background sync, and a busy-timeout absorbs brief write overlaps (#156, #101).
- The bundled search agent's description was invalid YAML; it is now valid (#153).
- The test suite no longer writes into your real configuration directory (#119).

### Internal

- Continuous integration builds and tests every pull request, including from forks, on Node 22 and 24 (#164). Added isolated MCP server integration tests (#157). The committed build output is now regenerated reproducibly from source.

## [1.4.2-martinciu.4] - 2026-08-28 (fork: martinciu/episodic-memory)

### Fixed
- **Summarization no longer retries the same conversation forever.** Resuming a transcript old enough that its thinking-block signatures no longer verify returns `400 Invalid signature in thinking block` — and the SDK reports that as a result message with subtype `success`, which the resume-failure check didn't recognize. The non-resume fallback never fired, so the file failed, wrote an error sentinel, and re-attempted every hour indefinitely: one conversation on the author's install accumulated 686 failed attempts, two more 289 each. Such results now count as resume failures, and the log and sentinel carry the real API error instead of the opaque `SDK error: success` (#16).
- **Text matches stop masquerading as perfect vector hits.** In the default `both` mode, keyword (LIKE) matches were appended with a fabricated distance of 0, so they rendered as `100% match` — sorted below genuinely scored 50% results, which read as a ranking bug and inflated trust in the wrong sources. Text-origin rows now carry no similarity at all (exactly like pure `text` mode) and print no percentage. The search-agent templates previously required a percentage on every source, leaving the model no legal way to render a score-less hit; both copies now say to omit it and never invent one (#18).
- **Background sync survives a plugin update.** Updating the plugin wipes `node_modules`, and the SessionStart hook's `sync --background` imported `dist/` modules with no dependency check — every session-start sync died with a raw `ERR_MODULE_NOT_FOUND` until the MCP wrapper happened to reinstall the dependencies. The CLI now heals missing dependencies before any `dist/` import, serialized with the MCP wrapper by an atomic lock (heartbeat while npm runs, ownership-checked release, 2-minute stale threshold) so the two never run `npm install` concurrently, and install failures surface as one clear line instead of a module-resolution stack trace. The hook gets a 300s timeout so a cold install isn't killed at the 60s default (#17).
- **`index prune` no longer leaves orphaned vectors.** The exchange-id snapshot was taken outside the write transaction, so a row committed by a concurrent background sync in between kept its vector after its exchange was deleted. The snapshot is now taken inside an immediate-mode transaction, and reported counts come from the deletes themselves rather than the estimate.
- **Prune and vacuum tell the truth about what they did.** `prune --project` leaves the archives in place, so the next index run re-inserts everything — the success message now says the prune is permanent only with a matching exclude entry, and warns only when the target really is absent from the exclude list. `vacuum` no longer claims the file "grew 0.0 MB as VACUUM checkpointed the WAL" when nothing was reclaimed.
- **The message size cap can no longer be talked out of truncating.** A message merely quoting the truncation notice anywhere in its body was treated as already-truncated and stored at full size — re-admitting the exact multi-megabyte payload class the cap exists to stop. The check now requires the notice to begin exactly at the cap position. `EPISODIC_MEMORY_MAX_MESSAGE_BYTES` also accepts only fully-numeric values: partial parsing turned `256K` into a 256-character cap that silently stubbed every indexed message. Malformed values fall back to the 262,144 default; `0` and negatives still disable the cap.
- **Tests can't reach the real index.** `getDbPath()` preferred the user-facing `EPISODIC_MEMORY_DB_PATH` over the test-only `TEST_DB_PATH`, so a dev shell exporting the former pointed every isolated test — including the row-deleting prune tests — at the production database. `TEST_DB_PATH` now wins, and the vitest setup strips an inherited `EPISODIC_MEMORY_DB_PATH` with a warning (#14).

## [1.4.2-martinciu.3] - 2026-08-13 (fork: martinciu/episodic-memory)

### Added (ported from danielsimonjr/episodic-memory — same lineage, authorship preserved)
- **`index prune`** removes already-indexed projects from the database — `--excluded` prunes every project on the exclude list, `--project <name>` prunes one, `--dry-run` reports row counts and reclaimable text bytes without writing. Until now, `exclude.txt` only stopped *future* indexing; rows already indexed stayed searchable forever, and removing them meant hand-written SQL that silently orphans vector rows when run without the sqlite-vec extension loaded (addresses upstream #141).
- **`index vacuum`** shrinks the database file. SQLite never returns freed pages to the filesystem on its own, so deletions reclaimed no disk space — a 3 GB database stayed 3 GB no matter what was deleted. Reports reclaimable pages before running and needs temporary free space roughly equal to the database size (addresses upstream #140).
- **Oversized messages are capped at index time.** Third-party summarizer agents embed whole conversations in their prompts; indexed verbatim, a single "user message" could be megabytes (97.2% of one real 3 GB database). Messages are now capped at 256 KB with a truncation notice recording the original length; override with `EPISODIC_MEMORY_MAX_MESSAGE_BYTES`, `0` disables (addresses upstream #139).

## [1.4.2-martinciu.2] - 2026-08-13 (fork: martinciu/episodic-memory)

### Changed
- **New fork versioning scheme: `<upstream-base>-martinciu.N`.** The version now states exactly which upstream release the fork sits on, plus the fork's release counter on that base (Debian-style downstream versioning). Earlier fork releases self-bumped the base (`1.5.0-pl.1`), squatting version numbers upstream never shipped. Retroactively, `1.5.0-pl.1` was overlay #1 on upstream 1.4.2 — so this release is `1.4.2-martinciu.2`. When an upstream release is merged in, the base follows it and the counter resets (e.g. `1.4.3-martinciu.1`).

### Fixed (cherry-picked open upstream PRs)
- Summarizer subprocesses no longer launch your MCP servers, plugins, or hooks. Each background summarization used to inherit the full Claude configuration — on MCP-heavy installs a single sync fanned out to hundreds of node processes, and phantom notifications appeared mid-session (upstream #149, also ends upstream #136).
- Every SQLite connection now pins `busy_timeout = 5000` and `foreign_keys = ON` explicitly instead of relying on driver defaults — defense-in-depth for multi-writer safety if a future better-sqlite3 release changes those defaults (upstream #101).
- A dangling project symlink — for example left behind by a removed worktree — no longer takes sync and indexing down. All six directory walks skip entries whose target is gone while still following healthy symlinks (upstream #143, fixes upstream #142).
- Transcripts that vanish or become unreadable mid-run no longer abort indexing: the file is skipped with a `Skipped <file> (read failed: …)` log line and the run continues (upstream #132, fixes upstream #121; regression test added in this fork).

## [1.5.0-pl.1] - 2026-08-13 (fork: martinciu/episodic-memory)

### Changed
- **Embedding model swapped to multilingual `Xenova/bge-m3`** (was English-only `Xenova/bge-small-en-v1.5`). Motivation: on a mixed Polish/English archive the EN-only encoder handles Polish only as a fuzzy lexical match — a Polish paraphrase query with no token overlap scored 0/5 relevant results despite 85 matching exchanges in the index, and cross-lingual PL↔EN retrieval failed entirely (measured 2026-08-13). Consequences handled: 1024-dim dense vectors (`EMBEDDING_DIM`; `vec_exchanges` is dropped and rebuilt by `migrateVecDimension` on first open), CLS pooling, no query prefix (`BGE_QUERY_PREFIX`/`withQueryPrefix` removed), `EMBEDDING_VERSION` bumped to 2 so the existing background migration re-embeds all rows.
- Embedding input truncation raised from 2000 to 4000 chars (bge-m3 accepts 8192 tokens, so bge-small's 512-token ceiling no longer applies); override with `EPISODIC_MEMORY_EMBED_MAX_CHARS`.
- Test timeouts raised (30s/10s → 60s/60s) — the larger encoder embeds fixtures slower on CPU.

### Fixed (cherry-picked open upstream PRs)
- Summarizer runs tool-less (`tools: []`) so a resumed live session can't execute the session's pending work (upstream #108, fixes #116/#134).
- onnxruntime intra-op threads capped on Apple Silicon to stop the CPU peg during bulk embedding (upstream #124); override with `EPISODIC_MEMORY_EMBED_THREADS`.
- Date filters (`after`/`before`) work with vector search — `hasMetadataFilters()` now includes them (upstream #133, fixes #126).
- Multi-word text search matches as AND of token LIKEs instead of one literal substring (upstream #144, fixes #127).

## [1.4.2] - 2026-05-21

### Fixed
- Summarization no longer crashes for conversations archived from a different project than the one running sync. Before, every short (≤15 exchange) conversation whose recorded project cwd differed from sync's cwd would silently fail with `Cannot read properties of undefined (reading 'match')`, and the failed file would re-queue forever. The summarizer now passes the recorded cwd through to the Claude Agent SDK and falls back to a non-resume summary when the project directory no longer exists on disk. Multi-project users were the most affected. Thanks to @minyek for the fix (#93).
- Codex summarization works again for ChatGPT-subscription users. The summarizer used to forward whatever model id was baked into the historical exchange data, including pre-deprecation values like `gpt-5.2-codex`. Codex's `app-server` returns a 400 for any `-codex` suffix variant when authenticating via a ChatGPT account, so older Codex sessions silently fell through to the transcript-text fallback (hurting recall quality). The summarizer now lets Codex pick the default from `~/.codex/config.toml#model`. Operators who need a specific model id can set `EPISODIC_MEMORY_CODEX_MODEL`. Thanks to @monsterxz9 for the fix (#99).
- Failed summaries no longer pin the head of the sync queue forever. Any transient summarization error (network blip, API rate limit, SDK shape change) used to leave no sentinel on disk, so the same file would re-attempt on every sync run indefinitely. Ten persistent failures at the head of the queue would block every conversation behind them from being summarized. Sync now writes a structured error sentinel and re-attempts after a configurable threshold (default 1 hour, via `EPISODIC_MEMORY_SUMMARY_ERROR_RETRY_HOURS`); verify, stats, and the indexer all distinguish real summaries from error sentinels (#96).
- Concurrent sync workers no longer race when multiple Claude Code sessions fire SessionStart at the same time. Multi-worktree setups previously spawned one background sync process per session, each trying to write to the same SQLite database (which crashes with `SQLITE_BUSY` on macOS/Linux) and each spawning Claude subprocesses (which exhausts the desktop heap on Windows, crashing workers with `STATUS_DLL_INIT_FAILED`). A single-instance file lock now serializes sync workers; competing workers print `sync already running (pid X); skipping` and exit cleanly (#97).
- The MCP server wrapper detects partial `node_modules` extractions. An interrupted plugin install could leave a package as just an empty folder (no manifest, no library code), and the previous wrapper declared deps healthy because `node_modules/` itself existed. First launch then crashed with a confusing `ERR_MODULE_NOT_FOUND`. The wrapper now probes each required package's manifest and reruns `npm install` if any are missing, logging which ones (#95 Bug 1).
- `npm install` exits 0 on Windows. The postinstall step previously used unix-only shell syntax (`2>/dev/null || true`) that fails on cmd.exe, so `npm install` exited non-zero even when every package installed correctly. Now uses a cross-platform Node script. The reporter on #95 saw this and started troubleshooting what they assumed was a broken install — those follow-on diagnostics led to the misidentified Bug 2 (`onnxruntime-common`-not-hoisted), which on reproduction turns out to be a misread of `npm ls`'s logical-tree output (the package is hoisted in practice).

## [1.4.1] - 2026-05-17

### Fixed
- Sync no longer gets stuck on conversations with no real content. Previously, files with only metadata or stub records re-queued for summarization on every run. Once ten of them piled up at the head of the queue, real conversations behind them stopped getting summarized at all. Now those files are marked as done the first time they're skipped, and the backlog drains. Thanks to @minyek for the fix.

## [1.4.0] - 2026-05-13

### Changed
- The `remembering-conversations` skill now triggers reliably for personal-fact lookups and other small questions that previously slipped past it. Tested against fresh sessions asking a personal-fact question, the previous description fired the skill 0/5 trials; the new description fires 3/5.

### Removed
- The `/search-conversations` slash command. Reference past work in natural conversation instead — the `remembering-conversations` skill dispatches the `search-conversations` agent automatically when recall is needed.

## [1.3.1] - 2026-05-13

### Fixed
- Recall skills now trigger when an agent needs to remember anything learned from prior Claude Code or Codex conversations, including decisions, patterns, solutions, pitfalls, workflows, project context, and lessons from similar work.
- Search-agent and slash-command descriptions now describe broad recall situations instead of narrowing discovery to explicit user requests or personal facts.

## [1.3.0] - 2026-05-13

### Added
- Native Codex plugin support with `.codex-plugin/plugin.json`, Codex MCP configuration, plugin hook packaging, and a local development marketplace entry.
- Codex rollout transcript parsing, display, archiving, indexing, and cross-harness search across Claude Code and Codex conversations.
- Codex-native summarization through `codex app-server` ephemeral `thread/fork`, with transcript-text fallback when Codex summarization is unavailable.
- `episodic-memory doctor codex` for checking Codex version, plugin features, MCP registration, hook trust, transcript directory, database, and sync log paths.
- Opt-in live Codex and Claude E2E scripts that verify archive, summary, index, and MCP recall behavior.

### Changed
- Recall skill instructions and MCP tool documentation now describe Claude Code and Codex usage, including direct MCP search/read guidance in Codex.
- CLI help, README setup, and architecture documentation now describe Claude Code plus Codex support.

### Fixed
- Codex hook trust diagnostics now report when the Episodic Memory hook is already trusted instead of always suggesting `/hooks`.
- Codex HTML transcript rendering now escapes raw HTML from transcript content before rendering.
- Codex `local_shell_call_output` items are now paired with local shell tool calls during parsing and included in rendered transcript output.

## [1.2.0] - 2026-05-03

### Better search results

This release upgrades the embedding model used for semantic search. On a 17,000-exchange retrieval test built from real production data, the new model puts the right answer at rank 1 about **53% of the time, up from 47%**. Top-10 accuracy improves from 68% to 75%.

The new model is `bge-small-en-v1.5` (BAAI), replacing `all-MiniLM-L6-v2`. Both produce 384-dimensional embeddings, so storage is unchanged.

### Automatic migration

Existing indexes upgrade themselves in the background. After you install 1.2.0, each `episodic-memory sync` re-embeds up to 500 stored exchanges with the new model. Claude Code triggers a sync at every session start, so most indexes finish migrating after roughly 60 sync runs — a few days of normal use.

During sync you'll see a line like this on stderr:

    episodic-memory: re-embedding batch of 500 (29569 stale total)...

Search keeps working throughout. The index holds a mix of old and new embeddings until migration finishes; ranking is slightly noisier but never broken.

To finish faster, run a sync with a larger batch:

    EPISODIC_MEMORY_MIGRATION_BATCH=5000 episodic-memory sync

That takes about a minute per call on a recent Mac.

If two syncs run at once, only one re-embeds; the other skips its migration step. A crash mid-batch leaves the unfinished rows tagged for migration, and the next sync picks up where the previous one stopped.

### Other notes

- **First sync after upgrade** downloads a new 34 MB model file.
- **Rollback to 1.1.x is safe.** Search still works against a partially-migrated index.
- **Resolves #82** (ONNX runtime crash on Node 23 and earlier) as a side effect of the underlying library upgrade.

## [1.1.2] - 2026-05-03

### Fixed
- **Critical: recursive process explosion from auto-sync** (#87, #88, thanks @kaankoken and @materemias for the diagnosis):
  - The `persistSession: false` fix in 1.1.0 (#83) prevented the SDK-spawned Claude subprocess from *saving* its session JSONL, but did not stop the subprocess from *firing the SessionStart hook*. That re-ran `episodic-memory sync --background`, which re-summarized, which spawned another Claude subprocess, which fired the hook again — fanning out hundreds of detached processes, saturating CPU, and burning API quota.
  - Added a reentrancy guard env var `EPISODIC_MEMORY_SUMMARIZER_GUARD`, set when calling the SDK's `query()` and inherited by the spawned subprocess. The `sync-cli` entry point checks the guard at startup and exits silently when it's set, breaking the recursive cascade at its only feasible point.
  - Coverage: unit tests for `getApiEnv()` (always sets the guard) and `shouldSkipReentrantSync()`, plus an integration test that spawns `dist/sync-cli.js` with the guard env and asserts a clean exit without doing work.
  - Anyone affected by the cascade should update to 1.1.2 immediately. If 1.1.0 or 1.1.1 had been spawning processes, kill any lingering `episodic-memory` and `claude-agent-sdk` children before restarting Claude Code.

## [1.1.1] - 2026-05-03

### Fixed
- **MCP server now reports the actual plugin version** in its protocol handshake instead of the long-stale hardcoded `1.0.0`. Inspector tools and any client logging the server identity will now see the real version.

### Changed
- **Single source of truth for version numbers.** `package.json` is the source; `src/version.ts` is generated from it at prebuild/pretest time and is referenced by `mcp-server.ts`. Source code can no longer drift from the declared package version.
- **Drift test for manifest files.** A new `test/version-consistency.test.ts` asserts `package.json`, `.claude-plugin/plugin.json`, and `.claude-plugin/marketplace.json` all agree. CI fails if anyone bumps one without the others.
- **`scripts/bump-version.sh` + `.version-bump.json`** for one-command version bumps with built-in audit (greps the repo for stale version strings in undeclared files). Run `./scripts/bump-version.sh X.Y.Z` to update all declared files; `--check` reports current state, `--audit` scans for stragglers.

## [1.1.0] - 2026-05-02

### Added
- **Search metadata filters** (#63, thanks @jwk2601 for the design): `--project`, `--session-id`, and `--git-branch` flags scope results by exact-match project name, session ID, or git branch. Available on the CLI and the MCP `search` tool. Filter values bind as positional SQL parameters; the existing `--after`/`--before` time filters were converted from string interpolation to bound parameters in the same change.
- **API configuration env vars for summarization** (#37, thanks @techjoec):
  - `EPISODIC_MEMORY_API_MODEL` — override the summarizer model (default: haiku)
  - `EPISODIC_MEMORY_API_MODEL_FALLBACK` — fallback model on errors (default: sonnet)
  - `EPISODIC_MEMORY_API_BASE_URL` — custom Anthropic endpoint
  - `EPISODIC_MEMORY_API_TOKEN` — auth token for custom endpoint
  - `EPISODIC_MEMORY_API_TIMEOUT_MS` — request timeout

### Changed
- **Bumped `@anthropic-ai/claude-agent-sdk` to 0.2.x** (transitively requires zod 4). Required for the `persistSession` option used by the #83 fix.
- **`tool_calls` schema now uses `ON DELETE CASCADE`** (#81). Fresh databases create the table with cascade; existing databases get a one-time migration that recreates `tool_calls` with cascade and drops any orphaned rows. The migration is idempotent and runs only when the schema lacks `ON DELETE CASCADE`.
- **`exclude.txt` matches nested directory names** (#80, thanks @rohitgehe05 for the diagnosis): adding `subagents` now also skips `<project>/<session>/subagents/agent-*.jsonl` instead of only matching top-level project directories.

### Fixed
- **Indexer skipped appended exchanges** (#84, thanks @jamster for the diagnosis and detection script): the `COUNT(*) > 0` skip was replaced with a `MAX(line_end)` high-water mark, so transcripts that grow after their first index pass now pick up their tail. Resumed sessions and SessionStart syncs that race the still-running session no longer silently lose the trailing content.
- **Search similarity scores were wrong** (#55, thanks @gmax111): `1 - row.distance` was treating L2 distance as cosine distance. For unit-normalized embeddings the correct conversion is `1 - d²/2`. Result ordering was already correct (the formula was monotonic in distance), so this is a display/aggregation correction, not a ranking change.
- **Summarizer session pollution** (#83, thanks @benseeley for the detailed reproduction): `persistSession: false` is now passed to the SDK, so summarization no longer creates fake session JSONLs in `~/.claude/projects/<cwd-slug>/`.
- **`deleteExchange` FK crash** (#81, thanks @rohitgehe05): `index --repair` no longer fails with `SQLITE_CONSTRAINT_FOREIGNKEY` on exchanges that have associated tool_calls.
- **Windows hook fails on home directories with spaces** (#75, thanks @phantomsecurityandfire and @officialasishkumar): the SessionStart hook command now quotes `${CLAUDE_PLUGIN_ROOT}`.
- **MCP install fails with `ETARGET` on stale npm cache** (#76, thanks @DarkbyteAT and @mvanhorn): removed `--prefer-offline` from the wrapper's `npm install` invocation.
- **MCP protocol corruption from embedding model output** (#48): the embedding model's stdout is now redirected to stderr.
- **Orphaned MCP processes** (#54): added SIGHUP handler and stdin-close detection to the wrapper.
- **`exclude.txt` ignored at sync time** (#38): now honored by sync and verify commands.
- **Bundled file-discovery and path fixes** (#42, #50, #57, #62, #68, #70, #72): sidechain filtering in search, SessionStart `clear` matcher, `CLAUDE_CONFIG_DIR` support, recursive subagent file discovery, support for both `~/.claude/projects` and `~/.claude/transcripts`, and explicit surfacing of summarization failures.

### Documentation
- Fix npm install instructions to use the GitHub source (#71).

## [1.0.15] - 2025-12-17

### Changed
- **Stop shipping package-lock.json**: Removed from git tracking so npm generates platform-appropriate lockfile on install
- **Remove file deletion from MCP wrapper**: No longer deletes package-lock.json on first run (unnecessary without shipped lockfile)

## [1.0.14] - 2025-12-16

### Fixed
- **Windows spawn ENOENT error**: Add `shell` option for npx commands on Windows (#36, thanks @andrewcchoi!)
  - On Windows, npx is a .cmd file requiring `shell: true` for spawn() to work
  - Applied fix to `cli/episodic-memory.js` and `cli/index-conversations.js`
  - Resolves plugin initialization failures and silent SessionStart hook failures on Windows
- **Agent conversations polluting search index**: Add exclusion marker to summarizer prompts (#15, thanks @one1zero1one!)
  - Summarizer agent conversations are now properly excluded from indexing
  - Extracted marker to shared constant (`SUMMARIZER_CONTEXT_MARKER`) for maintainability
- **Background sync silently failing**: CLI now uses compiled JS instead of tsx at runtime (#25 root cause, thanks @stromseth for identifying!)
  - `--background` flag on sync command now works correctly
  - Fixes SessionStart hook auto-sync that was silently failing
- **Directory auto-creation**: Config directories are now created automatically (inspired by #18, thanks @gingerbeardman!)
  - `getSuperpowersDir()`, `getArchiveDir()`, `getIndexDir()` now ensure directories exist
  - Prevents errors on fresh installs where directories don't exist yet

### Changed
- **CLI uses compiled JavaScript**: Remove tsx from runtime path
  - All CLI commands now route through `dist/*.js` instead of `npx tsx src/*.ts`
  - Faster startup, lighter runtime dependencies
  - tsx is now dev-only (for tests and development)
  - Obsoletes PR #25 (background sync fix) by fixing root cause
- **CLI architecture cleanup**: Replace bash scripts with Node.js wrappers
  - All CLI entry points (`episodic-memory`, `index-conversations`, `search-conversations`, `mcp-server`) are now Node.js scripts
  - Eliminates bash dependency entirely for full cross-platform support (Windows, NixOS, etc.)
  - SessionStart hook now calls `node cli/episodic-memory.js` directly
  - Added `search-conversations.js` to complete Node.js CLI coverage
  - Obsoletes PRs #29 (pnpm workspace), #11 (env bash), and #17 (shebang fix)

## [1.0.13] - 2025-11-22

### Fixed
- **MCP server startup error**: Fix "Invalid or unexpected token" error when starting MCP server
  - Changed plugin.json to use `cli/mcp-server-wrapper.js` instead of bash script `cli/mcp-server`
  - MCP server configuration was pointing to bash script which was being executed with `node` command
  - Wrapper script properly handles Node.js execution and runs bundled `dist/mcp-server.js`

## [1.0.12] - 2025-11-22

### Changed
- **Skill triggering behavior**: Improved episodic memory skill to trigger at appropriate times
  - Changed from "ALWAYS USE THIS SKILL WHEN STARTING ANY KIND OF WORK" to contextual triggers
  - Now triggers when user asks for approach/decision after exploring code
  - Now triggers when stuck on complex problems after investigating
  - Now triggers for unfamiliar workflows or explicit historical references
  - Prevents premature memory searches before understanding current codebase
  - Empirically tested with subagents: 5/5 scenarios passed vs 3/5 with previous description

## [1.0.11] - 2025-11-20

### Fixed
- **Plugin Configuration**: Fix duplicate hooks file error in Claude Code
  - Remove duplicate `"hooks": "./hooks/hooks.json"` reference from plugin.json
  - Claude Code automatically loads hooks/hooks.json, so manifest should only reference additional hook files
  - Update MCP server reference from obsolete `mcp-server-wrapper.js` to direct `mcp-server` script

### Changed
- Simplified plugin.json configuration for cleaner Claude Code integration

## [1.0.10] - 2025-11-20

### Fixed
- **Search result formatting**: Prevent Claude's Read tool 256KB limit failures
  - Search results now include file metadata (size in KB, total line count)
  - Changed from verbose 3-line format to clean 1-line: "Lines 10-25 in /path/file.jsonl (295.7KB, 1247 lines)"
  - Removes prescriptive MCP tool instructions, trusting Claude to choose correct tool based on file size
  - Eliminates issue where episodic memory search triggered built-in Read tool instead of specialized MCP read tool

### Changed
- Enhanced `formatResults()` and `formatMultiConceptResults()` with async file metadata collection
- Added efficient streaming line counting and file size utilities
- Updated MCP server and CLI callers to handle async formatting functions

## [1.0.9] - 2025-10-31

### Removed
- **Dead code cleanup**: Removed obsolete bash script `cli/mcp-server-wrapper`
  - Eliminates duplicate wrapper implementations
  - Only Node.js cross-platform wrapper `mcp-server-wrapper.js` remains
  - Prevents confusion about which wrapper to use
  - Cleaner codebase with single MCP server entry point

### Changed
- Simplified MCP server architecture with single wrapper implementation
- Improved maintainability by removing redundant bash script

## [1.0.8] - 2025-10-31

### Fixed
- **Issue #7**: Fixed Windows support for MCP server provided in plugin
  - Replaced bash script `mcp-server-wrapper` with cross-platform Node.js version
  - MCP server now works on Windows with Claude Code native install
  - Resolves "No such file or directory" errors on Windows when using `/bin/bash`

### Changed
- MCP server wrapper now uses `node cli/mcp-server-wrapper.js` instead of bash script
- Cross-platform dependency installation with proper Windows npm.cmd handling
- Improved signal forwarding and process management in wrapper

### Added
- Cross-platform Node.js wrapper script for MCP server initialization
- Better error handling and messaging for missing dependencies
- Windows-compatible npm command detection (`npm.cmd` vs `npm`)

## [1.0.7] - 2025-10-31

### Fixed
- **Issue #10**: Fixed SessionStart hook configuration that prevented memory sync from running
  - Removed invalid `args` property from hook configuration
  - Added `async: true` and `--background` flag to prevent blocking Claude startup
- **Issue #5**: Fixed summary generation failure during sync command
  - Resolved confusion between archived conversation IDs and active session IDs
  - Sync now properly generates summaries for archived conversations
- **Issue #9**: Fixed better-sqlite3 Node.js version compatibility issues
  - Added postinstall script to automatically rebuild native modules
  - Resolves NODE_MODULE_VERSION mismatch errors on Node.js v25+
- **Issue #8**: Fixed version mismatch between git tags and marketplace.json
  - Synchronized plugin version metadata with release tags

### Added
- Background sync mode with `--background` flag for non-blocking operation
- Automatic native module rebuilding for cross-Node.js version compatibility
- Enhanced CLI help documentation with background mode usage examples

### Changed
- SessionStart hook now uses `episodic-memory sync --background` for instant startup
- Sync command forks to background process when `--background` flag is used
- Improved hook configuration follows Claude Code hook specification exactly
- Updated marketplace.json versions in both embedded and superpowers-marketplace locations

### Security
- Fixed potential process blocking during Claude Code startup
- Improved process detachment for background operations

## [1.0.6] - 2025-10-27

### Fixed
- **Issue #1**: Fixed Windows CLI execution failure by replacing bash scripts with cross-platform Node.js implementation
- **Issue #4**: Fixed sqlite-vec extension loading error on macOS ARM64 and Linux by adding `--external:sqlite-vec` to esbuild configuration
- Resolved "Loadable extension for sqlite-vec not found" error on affected platforms

### Added
- Cross-platform CLI support using Node.js instead of bash scripts
- Enhanced error handling with clear error messages and troubleshooting guidance
- Automatic dependency validation (npx, tsx) in CLI tools
- Proper symlink resolution for npm link and global installations

### Changed
- CLI entry points now use `.js` extension for universal compatibility
- Replaced `shell: true` spawn calls with direct spawn for improved security
- Updated build configuration to externalize sqlite-vec native module
- Improved process execution without shell interpretation to prevent command injection

### Security
- Removed shell dependencies from CLI execution
- Added input validation and protection against command injection vulnerabilities
- Safer process execution using direct spawn calls

## [1.0.5] - 2025-10-25

### Fixed
- MCP server wrapper now deletes package-lock.json before npm install to ensure platform-specific sqlite-vec packages are installed
- Resolves "Loadable extension for sqlite-vec not found" error on fresh plugin installs

### Changed
- Add package-lock.json to .gitignore to prevent cross-platform optional dependency issues
- Improve wrapper script to handle npm's platform-specific optional dependency installation behavior

## [1.0.4] - 2025-10-23

### Changed
- Strengthen agent and MCP tool descriptions to emphasize memory restoration
- Use empowering "this restores it" framing instead of deficit-focused language
- Make it crystal clear the tool provides cross-session memory and should be used before every task

## [1.0.3] - 2025-10-23

### Fixed
- MCP server now automatically installs npm dependencies on first startup via wrapper script
- Resolves "Cannot find module" errors for @modelcontextprotocol/sdk and native dependencies

### Added
- MCP server wrapper script (`cli/mcp-server-wrapper`) that auto-installs dependencies before starting
- esbuild bundling for MCP server to reduce dependency load time

### Changed
- MCP server now uses wrapper script instead of direct node execution
- Removed SessionStart ensure-dependencies hook (no longer needed)

### Removed
- `cli/ensure-dependencies` script (replaced by MCP server wrapper)

## [1.0.2] - 2025-10-23

### Fixed
- Pre-build and commit dist/ directory to avoid MCP server startup errors
- Remove dist/ from .gitignore to ensure built files are available after plugin install

### Changed
- Built JavaScript files now tracked in git for immediate plugin availability

## [1.0.1] - 2025-10-23

### Added
- Automatic dependency installation on plugin install via SessionStart hook
- `ensure-dependencies` script that checks and installs npm dependencies when needed

### Changed
- Plugin installation now automatically runs `npm install` if `node_modules` is missing
- Improved first-time plugin installation experience

### Fixed
- Plugin dependencies not being installed automatically after plugin installation

## [1.0.0] - 2025-10-14

### Added
- Initial release of episodic-memory
- Semantic search for Claude Code conversations
- MCP server integration for Claude Code
- Automatic session-end indexing via plugin hooks
- Multi-concept AND search for finding conversations matching all terms
- Unified CLI with commands: sync, search, show, stats, index
- Support for excluding conversations from indexing via DO NOT INDEX marker
- Comprehensive metadata tracking (session ID, git branch, thinking level, etc.)
- Both vector (semantic) and text (exact match) search modes
- Conversation display with markdown and HTML output formats
- Database verification and repair tools
- Full test suite with 71 tests

### Features
- **Search Modes**: Vector search, text search, or combined
- **Automatic Indexing**: SessionStart hook runs sync automatically
- **Privacy**: Exclude sensitive conversations from search index
- **Offline**: Uses local Transformers.js for embeddings (no API calls)
- **Fast**: SQLite with sqlite-vec for efficient similarity search
- **Rich Metadata**: Tracks project, date, git branch, Claude version, and more

### Components
- Core TypeScript library for indexing and searching
- CLI tools for manual operations
- MCP server for Claude Code integration
- Automatic search agent that triggers on relevant queries
- SessionStart hook for dependency installation and sync
