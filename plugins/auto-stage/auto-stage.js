#!/usr/bin/env node
/**
 * Auto Stage - PostToolUse Hook for Edit|Write
 * Runs `git add` on each file after Claude Code modifies it.
 * Logs to: ~/.claude/hooks-logs/
 *
 * Benefit: review starts from the index, where the files Claude modified
 * normally already are. For an ignored file, or an index that stays locked,
 * the edit is not staged and the log says so.
 *
 * `git add` stages the whole file, including edits of your own that were
 * already in it. Review `git diff --cached` before committing.
 *
 * Note: Relies on .gitignore to exclude sensitive files (.env, keys, etc.)
 *
 * Install as a plugin: /plugin install auto-stage@claude-code-hooks
 *
 * Or wire it up the classic way (copy the script somewhere, then in
 * .claude/settings.json):
 * {
 *   "hooks": {
 *     "PostToolUse": [{
 *       "matcher": "Edit|Write",
 *       "hooks": [{ "type": "command", "command": "node /path/to/auto-stage.js" }]
 *     }]
 *   }
 * }
 *
 * Keep the hook synchronous (no "async": true): staging must complete before
 * any later `git commit` in the same turn sees the index.
 *
 * Git lets one process write the index at a time. While another one holds
 * index.lock, staging is retried for up to 2 seconds. The lock is never removed.
 */

const fs = require('fs');
const path = require('path');
const { execSync, execFileSync } = require('child_process');

const LOG_DIR = path.join(process.env.HOME || process.env.USERPROFILE || require('os').homedir(), '.claude', 'hooks-logs');

function log(data) {
  try {
    if (!fs.existsSync(LOG_DIR)) fs.mkdirSync(LOG_DIR, { recursive: true });
    const file = path.join(LOG_DIR, `${new Date().toISOString().slice(0, 10)}.jsonl`);
    fs.appendFileSync(file, JSON.stringify({ ts: new Date().toISOString(), hook: 'auto-stage', ...data }) + '\n');
  } catch {}
}

function isInGitRepo(filePath) {
  try {
    const dir = path.dirname(filePath);
    execSync('git rev-parse --git-dir', { cwd: dir, stdio: 'pipe' });
    return true;
  } catch {
    return false;
  }
}

const LOCK_WAIT_MS = 2000;

// The same locale with git's messages in English, so that isLockHeld can read
// them. LC_ALL would override LC_MESSAGES, so its value moves to LANG. A clean
// filter that git starts keeps its character encoding.
function gitEnv(env = process.env) {
  const out = { ...env };
  if (out.LC_ALL) {
    for (const key of Object.keys(out)) if (key.startsWith('LC_')) delete out[key];
    out.LANG = env.LC_ALL;
  }
  delete out.LC_ALL;
  out.LC_MESSAGES = 'C';
  return out;
}

function refuseDirectory(file) {
  if (fs.existsSync(file) && fs.lstatSync(file).isDirectory()) throw new Error('Refusing to stage a directory');
}

// True when the last thing git said is that its index lock exists. A missing
// folder or a denied permission names the lock too, and waiting cannot help.
// After a clean filter's own output, git ends with another fatal line.
// Plain searches: the text can be long, and the path can hold line breaks.
function isLockHeld(error) {
  const text = '\n' + String(error.stderr || '');
  const last = text.lastIndexOf('fatal: ');
  return error.status === 128
    && text.startsWith("\nfatal: Unable to create '", last - 1)
    && text.includes(".lock': File exists.\n", last);
}

const CLOCK = {
  now: () => performance.now(),
  // Synchronous, because the hook must not end before the file is staged.
  pause: (ms) => { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms); },
};

// Runs tryOnce until it returns, fails for another reason than the index lock,
// or waitMs is used up. tryOnce is everything the hook does for one file, from
// its first look at the repository to `git add`, and must keep nothing from an
// earlier try: the repository can change during the wait. It calls beforeAdd()
// right before `git add`.
// codex.js uses it too. It lives here so that this file still works when copied alone.
function retryWhileLocked(tryOnce, { waitMs = LOCK_WAIT_MS, clock = CLOCK } = {}) {
  let attempts = 0, firstFailure, lockError;
  const waitedMs = () => (firstFailure === undefined ? 0 : clock.now() - firstFailure);
  const beforeAdd = () => {
    if (attempts && waitedMs() >= waitMs) throw lockError;
    attempts++;
  };
  for (;;) {
    try {
      return { success: true, ...tryOnce(beforeAdd), attempts, waitedMs: waitedMs() };
    } catch (error) {
      firstFailure ??= clock.now();
      const left = waitMs - waitedMs();
      if (left <= 0 || !isLockHeld(error)) {
        return { success: false, error: error.message, attempts, waitedMs: waitedMs() };
      }
      lockError = error;
      // Random, so that hooks which met the lock together do not meet it again.
      clock.pause(Math.min(left, 10 + Math.random() * Math.min(150, 20 * 2 ** attempts)));
    }
  }
}

function stageFile(filePath, options) {
  return retryWhileLocked((beforeAdd) => {
    if (!isInGitRepo(filePath)) return { success: false, skipped: 'not in git repo' };
    refuseDirectory(filePath);
    beforeAdd();
    // No shell: the path is passed as an argv element, so quotes, $(), and
    // backticks in a filename cannot break out. `--` stops a leading dash
    // from being read as a git option.
    execFileSync('git', ['--literal-pathspecs', 'add', '--', filePath], { cwd: path.dirname(filePath), stdio: 'pipe', env: gitEnv() });
  }, options);
}

async function main(clock) {
  let input = '';
  for await (const chunk of process.stdin) input += chunk;

  try {
    const data = JSON.parse(input);
    const { tool_name, tool_input, session_id, cwd } = data;

    if (!['Edit', 'Write'].includes(tool_name)) {
      return console.log('{}');
    }

    const filePath = tool_input?.file_path;
    if (!filePath) {
      log({ level: 'SKIP', reason: 'no file_path', tool: tool_name, session_id });
      return console.log('{}');
    }

    // Resolve to absolute path if relative
    const absPath = path.isAbsolute(filePath) ? filePath : path.join(cwd || process.cwd(), filePath);

    const { success, skipped, error, attempts } = stageFile(absPath, { clock });
    if (skipped) {
      log({ level: 'SKIP', reason: skipped, file: absPath, session_id });
    } else if (success) {
      log({ level: 'STAGED', file: absPath, tool: tool_name, attempts, session_id });
    } else {
      log({ level: 'ERROR', file: absPath, error, attempts, session_id });
    }

    console.log('{}');
  } catch (e) {
    log({ level: 'ERROR', error: e.message });
    console.log('{}');
  }
}

if (require.main === module) {
  main();
} else {
  module.exports = { LOCK_WAIT_MS, gitEnv, isInGitRepo, isLockHeld, log, main, refuseDirectory, retryWhileLocked, stageFile };
}
