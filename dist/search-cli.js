import { searchConversations, formatResults, searchMultipleConcepts, formatMultiConceptResults } from './search.js';
const args = process.argv.slice(2);
// Parse arguments
let mode = 'both';
let after;
let before;
let project;
let sessionId;
let gitBranch;
let includeSidechains = true;
let limit = 10;
const queries = [];
for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === '--help' || arg === '-h') {
        console.log(`
Usage: episodic-memory search [OPTIONS] <query>

Search indexed conversations by meaning, by words, or both.

MODES:
  (default)      Meaning and words together, merged into one list of at most
                 --limit results. The percentage covers meaning only, so it isn't
                 in descending order; results found only by words have none.
  --vector       Meaning only (vector similarity)
  --text         Words only: exchanges that have some of the words, best matches
                 first, ignoring case and Latin diacritics. A result doesn't prove
                 that all the words are there. An exact name such as better-sqlite3
                 usually ranks first. A word of 5 or more characters without a
                 digit also finds words that begin like it. A word isn't found in
                 the middle of a longer one, and a short git SHA doesn't find the
                 full one.

OPTIONS:
  --after DATE          Only conversations after YYYY-MM-DD
  --before DATE         Only conversations before YYYY-MM-DD
  --project NAME        Filter by project name (exact match)
  --session-id ID       Filter by session ID (exact match)
  --git-branch BRANCH   Filter by git branch name (exact match)
  --exclude-sidechains  Search only the main thread; omit subagent/workflow
                        conversations (by default included, ranked just below
                        equally relevant main-thread matches)
  --limit N             Max results (default: 10)
  --help, -h            Show this help

EXAMPLES:
  # By meaning and words (default)
  episodic-memory search "React Router authentication errors"

  # Find an exact name
  episodic-memory search --text "better-sqlite3"

  # Time filtering
  episodic-memory search --after 2025-09-01 "refactoring"

  # Filter to one project
  episodic-memory search --project my-app "auth flow"

  # Filter to one git branch
  episodic-memory search --git-branch feature/login "validation"

  # By meaning only
  episodic-memory search --vector "React Router data loading"

  # Multi-concept search (AND - all concepts must match)
  episodic-memory search "React Router" "authentication" "JWT"
`);
        process.exit(0);
    }
    else if (arg === '--vector') {
        mode = 'vector';
    }
    else if (arg === '--text') {
        mode = 'text';
    }
    else if (arg === '--after') {
        after = args[++i];
    }
    else if (arg === '--before') {
        before = args[++i];
    }
    else if (arg === '--project') {
        project = args[++i];
    }
    else if (arg === '--session-id') {
        sessionId = args[++i];
    }
    else if (arg === '--git-branch') {
        gitBranch = args[++i];
    }
    else if (arg === '--exclude-sidechains') {
        includeSidechains = false;
    }
    else if (arg === '--limit') {
        const value = args[++i];
        limit = Number(value);
        if (!Number.isInteger(limit) || limit < 1) {
            console.error(`Invalid --limit value: ${value ?? '(missing)'}. Expected a whole number of at least 1.`);
            process.exit(1);
        }
    }
    else {
        // All non-flag args are query terms
        queries.push(arg);
    }
}
if (queries.length === 0) {
    console.error('Usage: episodic-memory search [OPTIONS] <query> [query2] [query3]...');
    console.error('Try: episodic-memory search --help');
    process.exit(1);
}
// Multi-concept search if multiple queries provided
if (queries.length > 1) {
    const options = { limit, after, before, project, session_id: sessionId, git_branch: gitBranch, include_sidechains: includeSidechains };
    searchMultipleConcepts(queries, options)
        .then(async (results) => {
        console.log(await formatMultiConceptResults(results, queries));
    })
        .catch(error => {
        console.error('Error searching:', error);
        process.exit(1);
    });
}
else {
    // Single query - use regular search
    const options = {
        mode,
        limit,
        after,
        before,
        project,
        session_id: sessionId,
        git_branch: gitBranch,
        include_sidechains: includeSidechains,
    };
    searchConversations(queries[0], options)
        .then(async (results) => {
        console.log(await formatResults(results));
    })
        .catch(error => {
        console.error('Error searching:', error);
        process.exit(1);
    });
}
