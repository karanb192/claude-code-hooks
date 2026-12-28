#!/usr/bin/env node
/**
 * Auto Stage - PostToolUse Hook for Edit|Write
 * Automatically stages files after Claude Code modifies them.
 * Logs to: ~/.claude/hooks-logs/
 *
 * Benefits:
 *   - `git status` shows exactly what Claude modified
 *   - Easy to review changes before committing
 *   - No manual staging needed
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
 * index.lock, staging is retried for up to 2 seconds. The lock is never removed,
 * and a path that changed during the wait is not staged.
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

// The same locale with git's messages in English, so that lockInError can read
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

function git(dir, args) {
  return execFileSync('git', args, { cwd: dir, encoding: 'utf8', stdio: 'pipe', env: gitEnv() });
}

// The closest folder that exists. Deleting the last file can also remove its folder.
function existingDir(file) {
  let dir = path.dirname(file);
  while (!fs.existsSync(dir) && path.dirname(dir) !== dir) dir = path.dirname(dir);
  return dir;
}

function refuseDirectory(file) {
  if (fs.existsSync(file) && fs.lstatSync(file).isDirectory()) throw new Error('Refusing to stage a directory');
}

// The index lock of the repository that holds the file.
function indexLock(file, runGit) {
  const dir = fs.realpathSync.native(existingDir(file));
  const index = path.resolve(dir, runGit(dir, ['rev-parse', '--git-path', 'index']).replace(/\r?\n$/, ''));
  return path.join(fs.realpathSync.native(path.dirname(index)), path.basename(index)) + '.lock';
}

// The lock that git names when "File exists" is what ended it, else undefined.
// A missing folder or a denied permission names the lock too, and waiting cannot
// help. After a clean filter's own output, git ends with another fatal line.
// Plain searches: the text can be long, and the path can hold line breaks.
function lockInError(error) {
  if (error.status !== 128) return undefined;
  const text = '\n' + String(error.stderr || '');
  const start = "\nfatal: Unable to create '", end = "': File exists.\n";
  const from = text.indexOf(start), to = text.lastIndexOf(end);
  if (from < 0 || to < from + start.length || text.includes('\nfatal: ', to)) return undefined;
  return text.slice(from + start.length, to);
}

function sameLock(named, lock) {
  // Git prints control characters other than tab and line feed as "?".
  if (named === lock.replace(/[\x00-\x08\x0b-\x1f\x7f]/g, '?')) return true;
  try {
    return path.join(fs.realpathSync.native(path.dirname(named)), path.basename(named)) === lock;
  } catch {
    return false;
  }
}

// Calls add() until it returns, fails for another reason than the index lock of
// the file's own repository, or waitMs is used up. The wait must not widen what
// is staged: before each new try the path has to lead to the same repository,
// and recheck() throws when the file may no longer be staged.
// Synchronous, because the hook must not end before the file is staged.
// codex.js uses it too. It lives here so that this file still works when copied alone.
function retryWhileLocked({ file, git: runGit, recheck, add, waitMs = LOCK_WAIT_MS }) {
  let attempts = 0, firstFailure, lastError, lock;
  const waitedMs = () => (firstFailure === undefined ? 0 : performance.now() - firstFailure);
  const failed = () => ({ success: false, error: lastError.message, attempts, waitedMs: waitedMs() });
  for (;;) {
    try {
      if (attempts) {
        if (indexLock(file, runGit) !== lock) throw new Error('The path leads to another repository since the index was locked');
        recheck();
        // These checks run git, so they can use up the time that was left.
        if (waitedMs() >= waitMs) return failed();
      }
      attempts++;
      add();
      return { success: true, attempts, waitedMs: waitedMs() };
    } catch (error) {
      lastError = error;
      firstFailure ??= performance.now();
      const named = waitedMs() < waitMs ? lockInError(error) : undefined;
      if (named !== undefined && !lock) {
        try { lock = indexLock(file, runGit); } catch {}
      }
      if (named === undefined || !lock || !sameLock(named, lock)) return failed();
      // Random, so that hooks which met the lock together do not meet it again.
      const pause = 10 + Math.random() * Math.min(150, 20 * 2 ** attempts);
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, Math.min(pause, waitMs - waitedMs()));
    }
  }
}

function stageFile(filePath, waitMs) {
  return retryWhileLocked({
    file: filePath,
    git,
    waitMs,
    recheck: () => refuseDirectory(filePath),
    // No shell: the path is passed as an argv element, so quotes, $(), and
    // backticks in a filename cannot break out. `--` stops a leading dash
    // from being read as a git option.
    add: () => git(path.dirname(filePath), ['--literal-pathspecs', 'add', '--', filePath]),
  });
}

async function main() {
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

    if (!isInGitRepo(absPath)) {
      log({ level: 'SKIP', reason: 'not in git repo', file: absPath, session_id });
      return console.log('{}');
    }

    const { success, error, attempts } = stageFile(absPath);
    if (success) {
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
  module.exports = { LOCK_WAIT_MS, existingDir, gitEnv, isInGitRepo, lockInError, refuseDirectory, retryWhileLocked, stageFile, log };
}
