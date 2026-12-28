#!/usr/bin/env node
import { fileURLToPath } from 'url';
import { dirname, join } from 'path';
import { spawn } from 'child_process';
import { realpathSync } from 'fs';
import { createInterface } from 'readline';

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(realpathSync(__filename));

function runScript(command, args) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [join(__dirname, '../dist/index-cli.js'), command, ...args], {
      stdio: 'inherit'
    });

    child.on('exit', (code) => {
      if (code === 0) {
        resolve();
      } else {
        reject(new Error(`Command failed with exit code ${code}`));
      }
    });

    child.on('error', (err) => {
      reject(new Error(`Failed to run command: ${err.message}`));
    });
  });
}

/** The first argument that an index run without a command doesn't take, if any. */
function findUnknownArg(args) {
  for (let i = 0; i < args.length; i++) {
    if (args[i] === '--no-summaries') continue;
    if (args[i] === '--concurrency' || args[i] === '-c') {
      if (/^\d+$/.test(args[i + 1] ?? '')) i++;
      continue;
    }
    return args[i];
  }
  return undefined;
}

function askConfirmation(question) {
  return new Promise((resolve) => {
    const rl = createInterface({
      input: process.stdin,
      output: process.stdout
    });

    rl.question(question, (answer) => {
      rl.close();
      resolve(answer.toLowerCase() === 'yes');
    });
  });
}

function showHelp() {
  console.log(`index-conversations - Index and manage conversation archives

USAGE:
  index-conversations [COMMAND] [OPTIONS]

COMMANDS:
  (default)      Index all conversations
  --cleanup      Process only unindexed conversations (fast, cheap)
  --session ID   Index specific session (used by hook)
  --verify       Check index health, including conversations that are out of
                 step with the archive or missing from the index
  --repair       Fix detected issues. Replaces only the changed rows; safe to
                 interrupt and run again
  --rebuild      Delete DB and re-index everything (requires confirmation)
  --prune        Remove what is already indexed: by the exclude list (--excluded), one
                 project (--project <name>), or prompts that start with a text
                 (--match "<text>") [--dry-run].
                 --excluded removes what is indexed for the names on the exclude
                 list, matched by project or folder name (subagents covers workflow
                 runs too). --project <name> removes one project with its subagent
                 runs. If any match, --match also keeps such prompts out from now on
  --vacuum       Shrink the database file: shorten long texts in stored tool inputs
                 to 300 characters (an up-to-date archive has them in full), then
                 reclaim freed pages
  --reclone      Make archived transcripts share disk space with their originals
                 (macOS, APFS only) [--dry-run]. Replaces only files that are
                 identical to their original; safe to interrupt and run again

OPTIONS (put them after the command):
  --concurrency N    Parallel summarization (1-16, default: 1)
  -c N               Short form of --concurrency
  --no-summaries     Skip AI summary generation (free, but no summaries in results).
                     With --verify or --repair: no Claude calls, and missing
                     summaries aren't reported
  --help, -h         Show this help

EXAMPLES:
  # Index all unprocessed (recommended for backfill)
  index-conversations --cleanup

  # Index with 8 parallel summarizations (8x faster)
  index-conversations --cleanup --concurrency 8

  # Index without AI summaries (free, fast)
  index-conversations --cleanup --no-summaries

  # Check index health
  index-conversations --verify

  # Fix any issues found
  index-conversations --repair

  # Check and fix without making summaries (no Claude calls)
  index-conversations --verify --no-summaries
  index-conversations --repair --no-summaries

  # Nuclear option (deletes everything, re-indexes)
  index-conversations --rebuild

  # See what pruning excluded projects would remove (no writes)
  index-conversations --prune --excluded --dry-run

  # See what pruning an automated prompt would remove (no writes)
  index-conversations --prune --match "Review this change for security" --dry-run

  # Reclaim disk space after pruning (also shortens old tool inputs)
  index-conversations --vacuum

  # See how many archived files could share disk space with their originals (replaces nothing)
  index-conversations --reclone --dry-run

WORKFLOW:
  1. Initial setup: index-conversations --cleanup
  2. Ongoing: Auto-indexed by sessionEnd hook
  3. Health check: index-conversations --verify (weekly)
  4. Recovery: index-conversations --repair (if issues found)

SEE ALSO:
  INDEXING.md - Setup and maintenance guide
  DEPLOYMENT.md - Production runbook`);
}

async function main() {
  const command = process.argv[2];
  const args = process.argv.slice(3);

  try {
    switch (command) {
      case '--help':
      case '-h':
        showHelp();
        process.exit(0);
        break;

      case undefined:
        await runScript('index-all', args);
        break;

      case '--session':
        await runScript('index-session', args);
        break;

      case '--cleanup':
        await runScript('index-cleanup', args);
        break;

      case '--verify':
        await runScript('verify', args);
        break;

      case '--repair':
        await runScript('repair', args);
        break;

      case '--rebuild':
        console.log('⚠️  This will DELETE the entire database and re-index everything.');
        const confirmed = await askConfirmation('Are you sure? [yes/NO]: ');
        if (confirmed) {
          await runScript('rebuild', args);
        } else {
          console.log('Cancelled');
        }
        break;

      case 'prune':
      case '--prune':
        await runScript('prune', args);
        break;

      case 'vacuum':
      case '--vacuum':
        await runScript('vacuum', args);
        break;

      case 'reclone':
      case '--reclone':
        await runScript('reclone', args);
        break;

      default: {
        // A mistyped or misplaced command must not start a full index run, which can pay for summaries.
        const unknown = findUnknownArg([command, ...args]);
        if (unknown !== undefined) {
          console.error(`Unknown or misplaced argument: ${unknown}`);
          console.error('The command comes first, then its options. --help lists them.');
          process.exit(1);
        }
        await runScript('index-all', [command, ...args]);
        break;
      }
    }
  } catch (error) {
    console.error(`Error: ${error.message}`);
    process.exit(1);
  }
}

main().catch((error) => {
  console.error(`Unexpected error: ${error.message}`);
  process.exit(1);
});
